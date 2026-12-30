//! Internal background supervisor loops for [`crate::DriveRuntime`]
//! (Spec #1629 / Ticket #1641 / ADR-0039).
//!
//! Coordinates:
//! - Crash-resume verification of persisted `pending_revocation` and
//!   `revocation_verification_pending` before mounting or syncing (failing closed on
//!   SQLite read errors and retrying failed revocation teardown with backoff).
//! - Initial + delta sync and always-on Server-Sent Events (SSE) stream even while
//!   sync is paused so `auth.revoked` triggers immediate mount denial, offline switch,
//!   in-flight sync/replay abort, unmount, and real [`RevocationCoordinator`] execution.
//! - Serialized offline replay + `Available Offline` reconciliation with storage-busy
//!   backoff streak tracking (progress reset, pause/clean-pass cancellation, and
//!   post-resume `delta_pull_requested` preservation on error/cancel).
//! - Non-destructive HTTP `426 app_too_old` pause surfacing compatibility status.
//! - Independent daily [`crate::UpdateCheckPort`] refreshes (running even while blocked
//!   by `426 app_too_old`) emitting deduplicated [`RuntimeEvent::UpdatesChanged`].

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use outpost_drive_core::adapter::OsSyncAdapter;
use outpost_drive_core::offline::{compute_storage_busy_backoff, ReplayReport};
use outpost_drive_core::protocol::{RevocationAction, DRIVE_PROTOCOL_REVISION};
use outpost_drive_core::revocation::{
    RevocationCoordinator, RevocationOutcome, RevocationVerification,
};
use outpost_drive_core::sse::SseEvent;
use outpost_drive_core::sync::SseEventOutcome;
use outpost_drive_core::updates::{
    CompatibilityState, CompatibilityStatus, UpdateAndCompatibilityStatus, UpdateStatus,
    UpdateStatusKind, DEFAULT_UPDATE_CHECK_INTERVAL_SECS,
};
use outpost_drive_core::DriveError;
use tokio_util::sync::CancellationToken;

use crate::error::RuntimeError;
use crate::event::RuntimeEvent;
use crate::ports::UpdateCheckInput;
use crate::runtime::{
    run_cancellable, ActiveAccountContext, ActiveTransferGuard, DriveRuntimeInner,
    RuntimeOsSyncAdapter,
};

const INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const DAILY_UPDATE_INTERVAL: Duration = Duration::from_secs(DEFAULT_UPDATE_CHECK_INTERVAL_SECS);
/// Minimum healthy SSE session duration (seconds on `Clock`) after which repeated
/// auth-triggered reconnect backoff resets.
const HEALTHY_SSE_RESET_SECS: i64 = 30;

impl DriveRuntimeInner {
    /// Ensures one background supervisor task is running for `acct` (never spawning
    /// duplicates for the same account context, and cancelling any stale task from
    /// a previous account context).
    pub(crate) fn ensure_supervisor_running(self: &Arc<Self>, acct: &Arc<ActiveAccountContext>) {
        if self.shutdown.is_cancelled()
            || acct.logout_cancel.is_cancelled()
            || !self.is_active_account(acct)
        {
            return;
        }

        let mut guard = self
            .supervisor_task
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some((ctx_id, handle)) = guard.as_ref() {
            if *ctx_id == acct.context_id && !handle.is_finished() {
                return;
            }
        }
        if let Some((_, prev)) = guard.take() {
            prev.abort();
        }

        let rt = Arc::clone(self);
        let account = Arc::clone(acct);
        let handle = tokio::spawn(async move {
            run_sync_supervisor(rt, account).await;
        });
        *guard = Some((acct.context_id, handle));
    }

    /// Cancels/awaits any active background supervisor task within `timeout`, awaiting
    /// the aborted handle if `timeout` elapses so its stack & Drop guards finish cleanly.
    pub(crate) async fn stop_supervisor_task(&self, timeout: Duration) {
        let task_opt = self
            .supervisor_task
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some((_, mut task)) = task_opt {
            if tokio::time::timeout(timeout, &mut task).await.is_err() {
                task.abort();
                let _ = task.await;
            }
        }
    }

    /// Schedules or clears the follow-up wake timer after a replay pass, tracking
    /// consecutive no-progress storage-busy backoff streaks and resetting on progress
    /// or clean pass. Serialized under `pause_lock` so pause never races with timer
    /// arming or streak increments.
    pub(crate) fn handle_replay_busy_wake(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountContext>,
        report: &ReplayReport,
    ) {
        let _pause_guard = self.pause_lock.lock().unwrap_or_else(|p| p.into_inner());

        let rev_cancel = acct.current_revocation_cancel();
        let bg_cancel = acct.current_bg_replay_cancel();
        let paused_or_blocked = {
            let c = self.counters.read().unwrap_or_else(|p| p.into_inner());
            c.paused || c.locked || !c.signed_in
        } || self.shutdown.is_cancelled()
            || acct.logout_cancel.is_cancelled()
            || rev_cancel.is_cancelled()
            || bg_cancel.is_cancelled()
            || self.mount_lifecycle.is_mount_denied()
            || self.mount_lifecycle.is_verifying_revocation();

        if paused_or_blocked || report.skipped_busy.is_empty() {
            self.cancel_busy_retry_wake();
            return;
        }

        let made_progress = !report.completed.is_empty() || !report.self_healed.is_empty();
        let attempt = if made_progress {
            self.busy_retry_streak.store(0, Ordering::SeqCst);
            0usize
        } else {
            self.busy_retry_streak.fetch_add(1, Ordering::SeqCst) as usize
        };
        let delay = compute_storage_busy_backoff(
            acct.offline_engine.config().storage_busy_retry_delay,
            attempt,
        );
        self.schedule_busy_retry_wake_locked(delay, bg_cancel);
    }

    fn schedule_busy_retry_wake_locked(
        self: &Arc<Self>,
        delay: Duration,
        cancel: CancellationToken,
    ) {
        let mut guard = self
            .busy_retry_wake
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(prev) = guard.take() {
            prev.abort();
        }
        if delay.is_zero() {
            if self.should_fire_busy_wake(&cancel) {
                self.sync_wake.notify_one();
            }
            return;
        }

        let runtime = Arc::clone(self);
        let shutdown = self.shutdown.clone();
        let handle = tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => return,
                _ = cancel.cancelled() => return,
                _ = runtime.timer.sleep(delay) => {}
            }
            if runtime.should_fire_busy_wake(&cancel) {
                runtime.sync_wake.notify_one();
            }
        });
        *guard = Some(handle);
    }

    fn should_fire_busy_wake(&self, cancel: &CancellationToken) -> bool {
        if self.shutdown.is_cancelled()
            || cancel.is_cancelled()
            || self.mount_lifecycle.is_mount_denied()
            || self.mount_lifecycle.is_verifying_revocation()
        {
            return false;
        }
        let c = self.counters.read().unwrap_or_else(|p| p.into_inner());
        c.signed_in && !c.paused && !c.locked
    }

    /// Denies future mounts and unmounts any active session immediately for revocation,
    /// emitting `MountChanged(false)` and `StatusChanged` when an active mount unmounts.
    pub(crate) async fn ensure_unmounted_for_revocation(&self, verifying_revocation: bool) {
        self.cancel_busy_retry_wake();
        if verifying_revocation {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.verifying_revocation = true;
        }
        match self
            .mount_lifecycle
            .unmount(true, verifying_revocation)
            .await
        {
            Ok(true) => {
                let state_token = self.bump_state_token();
                self.emit_event(RuntimeEvent::MountChanged {
                    mountpoint: self.mountpoint.clone(),
                    mounted: false,
                    state_token,
                });
                self.emit_status_changed();
            }
            Ok(false) => {
                if verifying_revocation {
                    self.emit_status_changed();
                }
            }
            Err(_) => {
                // `mount_denied` was already flipped atomically before unmount attempted;
                // retain the session handle so teardown/shutdown can retry.
                self.emit_status_changed();
            }
        }
    }

    /// Non-destructively pauses sync on HTTP `426 app_too_old`, preserving credentials,
    /// caches, `Pending Changes`, and any active mount while surfacing compatibility
    /// status in `status().updates` and emitting deduplicated `UpdatesChanged`.
    pub(crate) fn apply_protocol_too_old_for_account(
        &self,
        acct: &ActiveAccountContext,
        min_revision: u32,
        detail: Option<&str>,
    ) {
        let local_enabled = acct
            .updates_config
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .check_enabled;
        self.apply_protocol_too_old_inner(min_revision, detail, local_enabled);
    }

    /// Records background replay/reconcile errors without flagging transient
    /// `skipped_busy` (`409 storage_job_conflict`) items as a sync error and without
    /// wiping an active mount error.
    pub(crate) fn record_background_replay_last_error(
        &self,
        replay: Option<&ReplayReport>,
        offline: Option<&outpost_drive_core::content::OfflineSyncReport>,
        delta_err: Option<String>,
    ) {
        let first_err = replay
            .and_then(|r| {
                r.stopped_transient_error
                    .clone()
                    .or_else(|| r.failed.first().map(|(id, msg)| format!("{id}: {msg}")))
            })
            .or_else(|| {
                offline.and_then(|o| {
                    o.failed_items
                        .first()
                        .map(|f| format!("{}: {}", f.path, f.error))
                })
            })
            .or(delta_err);

        let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
        c.last_error = first_err.or_else(|| c.mount_error.clone());
    }
}

/// RAII guard restoring `delta_pull_requested = true` if a post-resume delta pull is
/// aborted, cancelled, or fails so missed remote changes are never dropped.
struct DeltaPullRestoreGuard {
    runtime: Arc<DriveRuntimeInner>,
    succeeded: bool,
}

impl Drop for DeltaPullRestoreGuard {
    fn drop(&mut self) {
        if !self.succeeded {
            self.runtime
                .delta_pull_requested
                .store(true, Ordering::SeqCst);
        }
    }
}

async fn run_sync_supervisor(runtime: Arc<DriveRuntimeInner>, acct: Arc<ActiveAccountContext>) {
    let cancel = acct.logout_cancel.clone();
    let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
        runtime: Arc::downgrade(&runtime),
    });

    // Run daily compatibility + passive update checks independently of SSE connection
    // lifetime (triggered on first SSE connect OR `426 app_too_old`) so clients blocked
    // by `426 app_too_old` still discover newer releases on the 24h cadence.
    let updates_cancel = cancel.child_token();
    let mut updates_task = Some(spawn_daily_compat_and_updates_task(
        Arc::clone(&runtime),
        Arc::clone(&acct),
        updates_cancel.clone(),
    ));

    let mut backoff = INITIAL_BACKOFF;
    let mut consecutive_401_refreshes: u32 = 0;
    let mut consecutive_auth_reconnects: u32 = 0;

    loop {
        if cancel.is_cancelled() || !runtime.is_active_account(&acct) {
            break;
        }

        // Security gate 0: Retry any persisted `pending_revocation` (e.g. after a
        // previous teardown failure or crash) BEFORE syncing, SSE, or mounting.
        match acct.storage.pending_revocation() {
            Ok(Some(pending)) => {
                runtime.mount_lifecycle.deny_mounts(false);
                runtime.set_account_offline(&acct);
                acct.cancel_for_revocation();
                runtime.ensure_unmounted_for_revocation(false).await;
                let _op_guard = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    guard = acct.sync_op_lock.lock() => guard,
                };
                drop(_op_guard);

                let refresh_port = acct.session.token_refresh_port();
                let coord = RevocationCoordinator::new(
                    refresh_port.as_ref(),
                    runtime.credential_store.as_ref(),
                    &acct.account_key,
                    &acct.storage,
                    &acct.content_store,
                    &os_adapter,
                );
                match coord.resume_pending_revocation() {
                    Ok(Some(RevocationOutcome::Executed {
                        decision,
                        trigger_reason,
                    })) => {
                        finish_revocation_teardown(
                            &runtime,
                            &acct,
                            decision.action,
                            trigger_reason,
                        )
                        .await;
                        break;
                    }
                    Ok(Some(RevocationOutcome::TokenStillValid(_))) | Ok(None) => {}
                    Err(err) => {
                        record_revocation_retry_error(
                            &runtime,
                            &acct,
                            pending.action,
                            pending.reason.as_deref(),
                            &err.to_string(),
                        )
                        .await;
                        if !sleep_or_wake(&runtime, &cancel, backoff).await {
                            break;
                        }
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                }
            }
            Ok(None) => {}
            Err(err) => {
                // Fail closed on SQLite read error: deny mounts and retry with backoff.
                runtime.mount_lifecycle.deny_mounts(true);
                runtime.set_account_offline(&acct);
                mark_offline_backoff(&runtime, &acct, &err.to_string());
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        }

        // Security gate 1: Crash-resume or retry persisted `revocation_verification_pending`
        // (and fail closed on SQLite read errors or active `is_verifying_revocation()`).
        let pending_verify = match acct.storage.revocation_verification_pending() {
            Ok(Some(reason)) => Some(Some(reason)),
            Ok(None) => {
                if runtime.mount_lifecycle.is_verifying_revocation() {
                    Some(None)
                } else {
                    None
                }
            }
            Err(err) => {
                runtime.mount_lifecycle.deny_mounts(true);
                runtime.set_account_offline(&acct);
                mark_offline_backoff(&runtime, &acct, &err.to_string());
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        };

        if let Some(pending_reason_opt) = pending_verify {
            runtime.mount_lifecycle.deny_mounts(true);
            runtime.set_account_offline(&acct);
            acct.cancel_for_revocation();
            runtime.ensure_unmounted_for_revocation(true).await;

            // Wait for any in-flight `sync_now()` to release `sync_op_lock` before
            // running verification / destructive lock or wipe.
            let _op_guard = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                guard = acct.sync_op_lock.lock() => guard,
            };
            drop(_op_guard);

            let refresh_port = acct.session.token_refresh_port();
            let coord = RevocationCoordinator::new(
                refresh_port.as_ref(),
                runtime.credential_store.as_ref(),
                &acct.account_key,
                &acct.storage,
                &acct.content_store,
                &os_adapter,
            );
            let verify_res = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                res = coord.verify_with_token_endpoint() => res,
            };
            match verify_res {
                Ok(RevocationVerification::Confirmed(decision)) => {
                    let reason_opt = pending_reason_opt
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    match coord.execute_action(decision.action, reason_opt) {
                        Ok(()) => {
                            finish_revocation_teardown(
                                &runtime,
                                &acct,
                                decision.action,
                                reason_opt.map(str::to_string),
                            )
                            .await;
                            break;
                        }
                        Err(err) => {
                            record_revocation_retry_error(
                                &runtime,
                                &acct,
                                decision.action,
                                reason_opt,
                                &err.to_string(),
                            )
                            .await;
                            if !sleep_or_wake(&runtime, &cancel, backoff).await {
                                break;
                            }
                            backoff = (backoff * 2).min(MAX_BACKOFF);
                            continue;
                        }
                    }
                }
                Ok(RevocationVerification::StillValid(rotated)) => {
                    let _ = acct.storage.clear_revocation_verification_pending();
                    let _ = os_adapter.on_revocation_aborted();
                    let new_token = rotated.access_token.expose_secret().to_string();
                    let _ = runtime.set_account_online_if_permitted(&acct, &new_token, false);
                    if !runtime.user_unmounted.load(Ordering::SeqCst) {
                        if let Err(err) = runtime.mount_active_account(&acct).await {
                            let msg = err.to_string();
                            let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                            c.mount_error = Some(msg.clone());
                            c.last_error = Some(msg);
                        }
                    }
                    runtime.emit_status_changed();
                    backoff = INITIAL_BACKOFF;
                }
                Err(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                }) => {
                    let detail = (!message.trim().is_empty()).then_some(message.as_str());
                    runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
                    if !sleep_or_wake(&runtime, &cancel, backoff).await {
                        break;
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                    continue;
                }
                Err(err) => {
                    mark_offline_backoff(&runtime, &acct, &err.to_string());
                    if !sleep_or_wake(&runtime, &cancel, backoff).await {
                        break;
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                    continue;
                }
            }
        }

        // Load credentials; distinguish Ok(None) (signed out/wiped) from transient Err.
        let creds = match runtime.credential_store.load(&acct.account_key) {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(err) => {
                mark_offline_backoff(&runtime, &acct, &err.to_string());
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        };

        let mut access_token = creds.access_token.expose_secret().to_string();
        let _ = runtime.set_account_online_if_permitted(&acct, &access_token, false);

        let is_paused = runtime
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;

        // Always connect SSE (even while paused) so `auth.revoked` fires immediately.
        // While paused, open SSE directly without running delta/snapshot tree mutations.
        let sse_result = if is_paused {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                res = acct.session.open_events_stream(&access_token, None) => res,
            }
        } else {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                res = acct.session.sync_and_open_sse(&access_token, Arc::clone(&os_adapter)) => {
                    res.map(|(_, stream)| stream)
                }
            }
        };

        let mut sse_stream = match sse_result {
            Ok(stream) => {
                backoff = INITIAL_BACKOFF;
                consecutive_401_refreshes = 0;
                if !is_paused {
                    acct.tree_cache.invalidate();
                    acct.hydration.invalidate_hydration_snapshot();
                }
                let marked_online =
                    runtime.set_account_online_if_permitted(&acct, &access_token, true);
                if !marked_online {
                    continue;
                }
                {
                    let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                    let is_client_too_old = c
                        .updates
                        .as_ref()
                        .is_some_and(|u| u.compatibility.state == CompatibilityState::ClientTooOld);
                    if !c.paused {
                        c.last_error = c.mount_error.clone();
                        c.protocol_too_old = None;
                        if is_client_too_old {
                            c.updates = None;
                        }
                    } else if !is_client_too_old {
                        c.last_error = c.mount_error.clone();
                    }
                }
                runtime.updates_trigger.notify_one();
                runtime.emit_status_changed();
                stream
            }
            Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision,
                message,
            })) => {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
            Err(RuntimeError::Core(DriveError::ApiError { status: 401, .. })) => {
                let refresh_port = acct.session.token_refresh_port();
                let coord = RevocationCoordinator::new(
                    refresh_port.as_ref(),
                    runtime.credential_store.as_ref(),
                    &acct.account_key,
                    &acct.storage,
                    &acct.content_store,
                    &os_adapter,
                );
                let verify_res = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    res = coord.verify_with_token_endpoint() => res,
                };
                match verify_res {
                    Ok(RevocationVerification::StillValid(rotated)) => {
                        access_token = rotated.access_token.expose_secret().to_string();
                        let _ =
                            runtime.set_account_online_if_permitted(&acct, &access_token, false);
                        consecutive_401_refreshes = consecutive_401_refreshes.saturating_add(1);
                        if consecutive_401_refreshes > 1 {
                            if !sleep_or_wake(&runtime, &cancel, backoff).await {
                                break;
                            }
                            backoff = (backoff * 2).min(MAX_BACKOFF);
                        }
                        continue;
                    }
                    Ok(RevocationVerification::Confirmed(decision)) => {
                        if execute_confirmed_decision(
                            &runtime,
                            &acct,
                            &os_adapter,
                            decision.action,
                            Some("invalid_grant"),
                            &cancel,
                        )
                        .await
                        {
                            break;
                        }
                        if !sleep_or_wake(&runtime, &cancel, backoff).await {
                            break;
                        }
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                    Err(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    }) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
                        if !sleep_or_wake(&runtime, &cancel, backoff).await {
                            break;
                        }
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                    Err(err) => {
                        mark_offline_backoff(&runtime, &acct, &err.to_string());
                        if !sleep_or_wake(&runtime, &cancel, backoff).await {
                            break;
                        }
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                }
            }
            Err(RuntimeError::Core(DriveError::OAuthInvalidGrant {
                revocation_action, ..
            })) => {
                if execute_confirmed_refresh_revocation(
                    &runtime,
                    &acct,
                    &os_adapter,
                    revocation_action,
                    Some("invalid_grant"),
                    &cancel,
                )
                .await
                {
                    break;
                }
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
            Err(err) => {
                mark_offline_backoff(&runtime, &acct, &err.to_string());
                if !sleep_or_wake(&runtime, &cancel, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        };

        let connected_at_unix = runtime.clock.now_unix_secs();

        // Run replay_all + reconcile_available_offline concurrently in a cancelable
        // background task so live SSE `auth.revoked` or `pause()` aborts it immediately.
        let paused_now = runtime
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;
        let mut replay_task: Option<tokio::task::JoinHandle<()>> = if !paused_now {
            Some(spawn_replay_task(
                Arc::clone(&runtime),
                Arc::clone(&acct),
                access_token.clone(),
                acct.current_bg_replay_cancel(),
            ))
        } else {
            None
        };
        let mut replay_dirty = false;
        let mut reconnect_immediately = false;
        let mut terminated = false;

        // Stream SSE events until disconnect, revocation, or cancellation.
        loop {
            let next_ev = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    terminated = true;
                    break;
                }
                _ = async {
                    if let Some(handle) = replay_task.as_mut() {
                        let _ = handle.await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    replay_task = None;
                    let paused = runtime
                        .counters
                        .read()
                        .unwrap_or_else(|p| p.into_inner())
                        .paused;
                    if replay_dirty && !paused {
                        replay_dirty = false;
                        replay_task = Some(spawn_replay_task(
                            Arc::clone(&runtime),
                            Arc::clone(&acct),
                            access_token.clone(),
                            acct.current_bg_replay_cancel(),
                        ));
                    }
                    continue;
                }
                _ = runtime.sync_wake.notified() => {
                    let paused = runtime
                        .counters
                        .read()
                        .unwrap_or_else(|p| p.into_inner())
                        .paused;
                    if paused {
                        replay_dirty = false;
                    } else if replay_task.as_ref().is_none_or(|h| h.is_finished()) {
                        replay_dirty = false;
                        replay_task = Some(spawn_replay_task(
                            Arc::clone(&runtime),
                            Arc::clone(&acct),
                            access_token.clone(),
                            acct.current_bg_replay_cancel(),
                        ));
                    } else {
                        replay_dirty = true;
                    }
                    continue;
                }
                ev = sse_stream.next_event() => ev,
            };

            match next_ev {
                Ok(Some(event)) => {
                    let paused_now = runtime
                        .counters
                        .read()
                        .unwrap_or_else(|p| p.into_inner())
                        .paused;
                    // While paused, still process AuthRevoked / AuthExpired immediately.
                    if paused_now
                        && !matches!(event, SseEvent::AuthRevoked(_) | SseEvent::AuthExpired(_))
                    {
                        continue;
                    }

                    let outcome_res = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => {
                            terminated = true;
                            break;
                        }
                        res = acct.session.apply_sse_event(
                            &access_token,
                            event,
                            Arc::clone(&os_adapter),
                        ) => res,
                    };

                    // Reset auth-reconnect throttle once an SSE connection has delivered
                    // a healthy non-auth event or remained healthy past the threshold.
                    if matches!(
                        outcome_res,
                        Ok(SseEventOutcome::Applied(_)
                            | SseEventOutcome::Resynced { .. }
                            | SseEventOutcome::IgnoredDuplicate { .. }
                            | SseEventOutcome::Operational(_))
                    ) || runtime
                        .clock
                        .now_unix_secs()
                        .saturating_sub(connected_at_unix)
                        >= HEALTHY_SSE_RESET_SECS
                    {
                        consecutive_auth_reconnects = 0;
                    }

                    match outcome_res {
                        Ok(SseEventOutcome::AuthRevoked { reason }) => {
                            let trimmed = reason.trim();
                            let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
                            let was_mounted_before = runtime.mount_lifecycle.is_mounted();

                            // 1. FIRST: synchronously deny mounts, go offline, cancel busy
                            //    timers, and cancel BOTH background replay and `sync_now()`.
                            if let Some(session) = runtime.mount_lifecycle.deny_mounts(true) {
                                let _ = session.os_sync_adapter().on_revocation_started(reason_opt);
                            }
                            runtime.set_account_offline(&acct);
                            runtime.cancel_busy_retry_wake();
                            acct.cancel_for_revocation();
                            {
                                let mut c =
                                    runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                                c.verifying_revocation = true;
                            }

                            // 2. Abort/join background replay AND wait for `sync_op_lock`
                            //    so no `sync_now()` upload/download can write during teardown.
                            abort_and_join_task(&mut replay_task).await;
                            let _op_guard = tokio::select! {
                                biased;
                                _ = cancel.cancelled() => {
                                    terminated = true;
                                    break;
                                }
                                guard = acct.sync_op_lock.lock() => guard,
                            };
                            drop(_op_guard);

                            // 3. Persist verification marker & immediately unmount the drive.
                            let _ = acct.storage.set_revocation_verification_pending(reason_opt);
                            runtime.ensure_unmounted_for_revocation(true).await;

                            // 4. Verify & execute lock vs. wipe via the real RevocationCoordinator.
                            let refresh_port = acct.session.token_refresh_port();
                            let coord = RevocationCoordinator::new(
                                refresh_port.as_ref(),
                                runtime.credential_store.as_ref(),
                                &acct.account_key,
                                &acct.storage,
                                &acct.content_store,
                                &os_adapter,
                            );
                            let rev_res = tokio::select! {
                                biased;
                                _ = cancel.cancelled() => {
                                    terminated = true;
                                    break;
                                }
                                res = coord.handle_sse_auth_revoked(&reason) => res,
                            };
                            match rev_res {
                                Ok(RevocationOutcome::Executed {
                                    decision,
                                    trigger_reason,
                                }) => {
                                    finish_revocation_teardown(
                                        &runtime,
                                        &acct,
                                        decision.action,
                                        trigger_reason,
                                    )
                                    .await;
                                    terminated = true;
                                    break;
                                }
                                Ok(RevocationOutcome::TokenStillValid(rotated)) => {
                                    access_token = rotated.access_token.expose_secret().to_string();
                                    let _ = runtime.set_account_online_if_permitted(
                                        &acct,
                                        &access_token,
                                        false,
                                    );
                                    if was_mounted_before
                                        && !runtime.user_unmounted.load(Ordering::SeqCst)
                                    {
                                        if let Err(err) = runtime.mount_active_account(&acct).await
                                        {
                                            let msg = err.to_string();
                                            let mut c = runtime
                                                .counters
                                                .write()
                                                .unwrap_or_else(|p| p.into_inner());
                                            c.mount_error = Some(msg.clone());
                                            c.last_error = Some(msg);
                                        }
                                    }
                                    runtime.emit_status_changed();
                                    if consecutive_auth_reconnects == 0 {
                                        consecutive_auth_reconnects = 1;
                                        backoff = INITIAL_BACKOFF;
                                        reconnect_immediately = true;
                                    } else {
                                        consecutive_auth_reconnects =
                                            consecutive_auth_reconnects.saturating_add(1);
                                    }
                                    break;
                                }
                                Err(DriveError::ProtocolTooOld {
                                    min_revision,
                                    message,
                                }) => {
                                    let detail =
                                        (!message.trim().is_empty()).then_some(message.as_str());
                                    runtime.apply_protocol_too_old_for_account(
                                        &acct,
                                        min_revision,
                                        detail,
                                    );
                                    break;
                                }
                                Err(err) => {
                                    mark_offline_backoff(&runtime, &acct, &err.to_string());
                                    break;
                                }
                            }
                        }
                        Ok(SseEventOutcome::AuthExpired { .. }) => {
                            acct.cancel_bg_replay();
                            abort_and_join_task(&mut replay_task).await;

                            let refresh_port = acct.session.token_refresh_port();
                            let coord = RevocationCoordinator::new(
                                refresh_port.as_ref(),
                                runtime.credential_store.as_ref(),
                                &acct.account_key,
                                &acct.storage,
                                &acct.content_store,
                                &os_adapter,
                            );
                            let verify_res = tokio::select! {
                                biased;
                                _ = cancel.cancelled() => {
                                    terminated = true;
                                    break;
                                }
                                res = coord.verify_with_token_endpoint() => res,
                            };
                            match verify_res {
                                Ok(RevocationVerification::StillValid(rotated)) => {
                                    access_token = rotated.access_token.expose_secret().to_string();
                                    acct.reset_bg_replay_cancel();
                                    let _ = runtime.set_account_online_if_permitted(
                                        &acct,
                                        &access_token,
                                        false,
                                    );
                                    if consecutive_auth_reconnects == 0 {
                                        consecutive_auth_reconnects = 1;
                                        backoff = INITIAL_BACKOFF;
                                        reconnect_immediately = true;
                                    } else {
                                        consecutive_auth_reconnects =
                                            consecutive_auth_reconnects.saturating_add(1);
                                    }
                                    break;
                                }
                                Ok(RevocationVerification::Confirmed(decision)) => {
                                    if execute_confirmed_decision(
                                        &runtime,
                                        &acct,
                                        &os_adapter,
                                        decision.action,
                                        Some("auth_expired"),
                                        &cancel,
                                    )
                                    .await
                                    {
                                        terminated = true;
                                    }
                                    break;
                                }
                                Err(DriveError::ProtocolTooOld {
                                    min_revision,
                                    message,
                                }) => {
                                    let detail =
                                        (!message.trim().is_empty()).then_some(message.as_str());
                                    runtime.apply_protocol_too_old_for_account(
                                        &acct,
                                        min_revision,
                                        detail,
                                    );
                                    break;
                                }
                                Err(err) => {
                                    mark_offline_backoff(&runtime, &acct, &err.to_string());
                                    break;
                                }
                            }
                        }
                        Ok(SseEventOutcome::Applied(_) | SseEventOutcome::Resynced { .. }) => {
                            runtime.sync_wake.notify_one();
                        }
                        Ok(
                            SseEventOutcome::IgnoredDuplicate { .. }
                            | SseEventOutcome::Operational(_),
                        ) => {}
                        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        })) => {
                            let detail = (!message.trim().is_empty()).then_some(message.as_str());
                            runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
                            break;
                        }
                        Err(_) => break,
                    }
                }
                Ok(None) | Err(_) => {
                    break;
                }
            }
        }

        abort_and_join_task(&mut replay_task).await;

        if terminated {
            break;
        }
        if reconnect_immediately {
            continue;
        }
        if !sleep_or_wake(&runtime, &cancel, backoff).await {
            break;
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }

    updates_cancel.cancel();
    abort_and_join_task(&mut updates_task).await;
}

fn spawn_daily_compat_and_updates_task(
    runtime: Arc<DriveRuntimeInner>,
    acct: Arc<ActiveAccountContext>,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Wait for either initial SSE reachability or a `426 app_too_old` response so
        // offline boot stays quiet while 426-blocked clients still check for updates.
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            _ = runtime.updates_trigger.notified() => {}
        }

        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                _ = refresh_compat_and_updates(&runtime, &acct, &cancel) => {}
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                _ = runtime.timer.sleep(DAILY_UPDATE_INTERVAL) => {}
            }
        }
    })
}

async fn refresh_compat_and_updates(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    cancel: &CancellationToken,
) {
    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let access_token = runtime
        .credential_store
        .load(&acct.account_key)
        .ok()
        .flatten()
        .map(|c| c.access_token.expose_secret().to_string());

    let (mut too_old_min_rev, mut too_old_msg) = {
        let c = runtime.counters.read().unwrap_or_else(|p| p.into_inner());
        match c.protocol_too_old {
            Some((min_rev, ref msg)) => (Some(min_rev), msg.clone()),
            None => (None, None),
        }
    };

    let meta = match acct.session.get_instance_meta().await {
        Ok(m) => Some(m),
        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision,
            message,
        })) => {
            let detail = (!message.trim().is_empty()).then_some(message);
            too_old_min_rev = Some(min_revision);
            too_old_msg = detail;
            None
        }
        Err(_) => {
            if too_old_min_rev.is_none() {
                return;
            }
            None
        }
    };

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let caps = match (access_token.as_deref(), too_old_min_rev.is_none()) {
        (Some(tok), true) => match acct.session.get_capabilities(tok).await {
            Ok(c) => Some(c),
            Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision,
                message,
            })) => {
                let detail = (!message.trim().is_empty()).then_some(message);
                too_old_min_rev = Some(min_revision);
                too_old_msg = detail;
                None
            }
            Err(_) => None,
        },
        _ => None,
    };

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let local_config = acct
        .updates_config
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone();

    let mut combined = if let Some(ref checker) = runtime.update_checker {
        let input = UpdateCheckInput {
            signed_in: true,
            instance_meta: meta.clone(),
            capabilities: caps.clone(),
            local_config: local_config.clone(),
            ca_cert_path: acct.ca_cert_path.clone(),
            protocol_too_old_min_revision: too_old_min_rev,
            protocol_too_old_message: too_old_msg.clone(),
        };
        checker.check_if_due(input).await
    } else {
        let compat = if let Some(min_rev) = too_old_min_rev {
            CompatibilityStatus::from_protocol_too_old(
                DRIVE_PROTOCOL_REVISION,
                min_rev,
                too_old_msg.as_deref(),
            )
        } else if let Some(ref m) = meta {
            CompatibilityStatus::from_meta(m, DRIVE_PROTOCOL_REVISION)
        } else {
            CompatibilityStatus::unknown(DRIVE_PROTOCOL_REVISION)
        };
        let update = UpdateStatus {
            state: UpdateStatusKind::NotCheckedYet,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            latest_version: None,
            release_tag: None,
            release_url: None,
            published_at: None,
            last_checked_at_unix: None,
            next_check_after_unix: None,
            check_enabled_locally: local_config.check_enabled,
            allowed_by_instance: caps.as_ref().map(|c| c.allows_external_lookups()),
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        };
        UpdateAndCompatibilityStatus::from_parts(compat, update)
    };

    // Preserve authoritative `426 app_too_old` compatibility state even when an injected
    // `UpdateCheckPort` returns a default compatibility status alongside its `UpdateStatus`.
    if let Some(min_rev) = too_old_min_rev {
        let compat = CompatibilityStatus::from_protocol_too_old(
            DRIVE_PROTOCOL_REVISION,
            min_rev,
            too_old_msg.as_deref(),
        );
        combined = UpdateAndCompatibilityStatus::from_parts(compat, combined.update);
    }

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    if combined.compatibility.state == CompatibilityState::ClientTooOld {
        {
            let _pause_guard = runtime.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            acct.cancel_bg_replay();
            {
                let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                c.paused = true;
                c.online = false;
                if let Some(min_rev) = combined.compatibility.min_drive_protocol_revision {
                    c.protocol_too_old = Some((min_rev, too_old_msg.clone()));
                }
                if c.last_error.is_none() {
                    c.last_error = combined.compatibility.detail.clone();
                }
            }
            runtime
                .mount_lifecycle
                .set_mount_status_override(Some("paused"));
            runtime.cancel_busy_retry_wake();
        }
    }

    publish_updates_if_changed(runtime, combined);
}

fn publish_updates_if_changed(runtime: &DriveRuntimeInner, combined: UpdateAndCompatibilityStatus) {
    let changed = {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        let diff = !c
            .updates
            .as_ref()
            .is_some_and(|prev| DriveRuntimeInner::updates_status_dedup_equal(prev, &combined));
        c.updates = Some(combined.clone());
        diff
    };
    if changed {
        runtime.bump_state_token();
        runtime.emit_event(RuntimeEvent::UpdatesChanged {
            status: Box::new(combined),
        });
        runtime.emit_status_changed();
    }
}

fn spawn_replay_task(
    runtime: Arc<DriveRuntimeInner>,
    acct: Arc<ActiveAccountContext>,
    access_token: String,
    replay_cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _op_guard = tokio::select! {
            biased;
            _ = runtime.shutdown.cancelled() => return,
            _ = replay_cancel.cancelled() => return,
            guard = acct.sync_op_lock.lock() => guard,
        };

        if runtime.ensure_sync_permitted(&acct).is_err() || replay_cancel.is_cancelled() {
            return;
        }
        if runtime
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused
        {
            return;
        }

        let _transfer_guard = ActiveTransferGuard::enter(&runtime);

        // Pull remote delta changes when resuming from pause or on explicit wake.
        // Restore `delta_pull_requested = true` on any error, 426, or cancellation.
        let mut delta_err: Option<String> = None;
        if runtime.delta_pull_requested.swap(false, Ordering::SeqCst) {
            let mut restore_guard = DeltaPullRestoreGuard {
                runtime: Arc::clone(&runtime),
                succeeded: false,
            };
            let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
                runtime: Arc::downgrade(&runtime),
            });
            match run_cancellable(
                &runtime.shutdown,
                &replay_cancel,
                acct.session
                    .sync_delta_or_recover(&access_token, os_adapter),
            )
            .await
            {
                Ok(Ok(_)) => {
                    restore_guard.succeeded = true;
                    acct.tree_cache.invalidate();
                    acct.hydration.invalidate_hydration_snapshot();
                }
                Ok(Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                }))) => {
                    let detail = (!message.trim().is_empty()).then_some(message.as_str());
                    runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
                    return;
                }
                Ok(Err(err)) => {
                    delta_err = Some(err.to_string());
                }
                Err(_) => return,
            }
        }

        if runtime.ensure_sync_permitted(&acct).is_err() || replay_cancel.is_cancelled() {
            return;
        }

        let replay_res = match run_cancellable(
            &runtime.shutdown,
            &replay_cancel,
            acct.session.replay_all(&access_token),
        )
        .await
        {
            Ok(res) => res,
            Err(_) => return,
        };

        if let Err(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision,
            ref message,
        })) = replay_res
        {
            let detail = (!message.trim().is_empty()).then_some(message.as_str());
            runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
            return;
        }

        if let Ok(ref report) = replay_res {
            runtime.handle_replay_busy_wake(&acct, report);
        }

        if runtime.ensure_sync_permitted(&acct).is_err() || replay_cancel.is_cancelled() {
            return;
        }

        let offline_res = match run_cancellable(
            &runtime.shutdown,
            &replay_cancel,
            acct.hydration.reconcile_available_offline(&access_token),
        )
        .await
        {
            Ok(res) => res,
            Err(_) => return,
        };

        if let Err(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision,
            ref message,
        })) = offline_res
        {
            let detail = (!message.trim().is_empty()).then_some(message.as_str());
            runtime.apply_protocol_too_old_for_account(&acct, min_revision, detail);
            return;
        }

        match (&replay_res, &offline_res) {
            (Err(err), _) | (_, Err(err)) => {
                let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                c.last_error = Some(err.to_string());
            }
            (Ok(r), Ok(o)) => {
                runtime.record_background_replay_last_error(Some(r), Some(o), delta_err);
            }
        }

        let (evicted_any, evict_err) =
            if runtime.ensure_sync_permitted(&acct).is_ok() && !replay_cancel.is_cancelled() {
                let hydration = Arc::clone(&acct.hydration);
                match tokio::task::spawn_blocking(move || hydration.evict_auto_cache()).await {
                    Ok(Ok(rep)) => (rep.evicted_bytes > 0, None),
                    Ok(Err(err)) => (false, Some(format!("auto-cache eviction failed: {err}"))),
                    Err(err) => (
                        false,
                        Some(format!("auto-cache eviction task panicked: {err}")),
                    ),
                }
            } else {
                (false, None)
            };

        if let Some(ev_err) = evict_err {
            let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
            if c.last_error.is_none() {
                c.last_error = Some(ev_err);
            }
            drop(c);
            runtime.emit_status_changed();
        }

        let replay_changed = replay_res.as_ref().is_ok_and(|r| {
            !r.completed.is_empty()
                || !r.self_healed.is_empty()
                || !r.conflicts_held.is_empty()
                || !r.trash_impact_held.is_empty()
        });
        let offline_changed = offline_res
            .as_ref()
            .is_ok_and(|r| !r.downloaded_ids.is_empty() || !r.pruned_ids.is_empty());

        if replay_changed || offline_changed || evicted_any {
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            let state_token = runtime.bump_state_token();
            runtime.emit_event(RuntimeEvent::PathStatusChanged {
                state_token,
                paths: Vec::new(),
            });

            if let Ok(ref report) = replay_res {
                let conflicts_count = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
                for conflict in report
                    .conflicts_held
                    .iter()
                    .chain(report.trash_impact_held.iter())
                {
                    runtime.emit_event(RuntimeEvent::ConflictDetected {
                        conflict_id: conflict.id.clone(),
                        item_id: conflict.item_id.clone(),
                        local_path: conflict.local_path.clone(),
                        reason: conflict.reason.clone(),
                        conflicts_count,
                        state_token,
                    });
                }
            }

            let completed_items = replay_res
                .as_ref()
                .map(|r| r.completed.len().saturating_add(r.self_healed.len()))
                .unwrap_or(0)
                .saturating_add(
                    offline_res
                        .as_ref()
                        .map(|o| o.downloaded_ids.len())
                        .unwrap_or(0),
                );
            let bytes_transferred = offline_res
                .as_ref()
                .map(|o| o.bytes_downloaded)
                .unwrap_or(0);
            if completed_items > 0 || bytes_transferred > 0 {
                let active_transfers = runtime
                    .counters
                    .read()
                    .unwrap_or_else(|p| p.into_inner())
                    .active_transfers;
                runtime.emit_event(RuntimeEvent::SyncProgress {
                    active_transfers,
                    completed_items,
                    bytes_transferred,
                    state_token,
                });
            }
        }
    })
}

async fn abort_and_join_task(task: &mut Option<tokio::task::JoinHandle<()>>) {
    if let Some(handle) = task.take() {
        handle.abort();
        let _ = handle.await;
    }
}

/// Executes a confirmed revocation action (`Lock` or `Wipe`). Returns `true` when
/// teardown finished (supervisor should exit), or `false` when teardown failed and
/// `pending_revocation` stays persisted so the supervisor retries with backoff.
async fn execute_confirmed_decision(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    action: RevocationAction,
    reason: Option<&str>,
    cancel: &CancellationToken,
) -> bool {
    runtime.mount_lifecycle.deny_mounts(false);
    runtime.set_account_offline(acct);
    acct.cancel_for_revocation();
    runtime.ensure_unmounted_for_revocation(false).await;

    let _op_guard = tokio::select! {
        biased;
        _ = cancel.cancelled() => return true,
        guard = acct.sync_op_lock.lock() => guard,
    };
    drop(_op_guard);

    let refresh_port = acct.session.token_refresh_port();
    let coord = RevocationCoordinator::new(
        refresh_port.as_ref(),
        runtime.credential_store.as_ref(),
        &acct.account_key,
        &acct.storage,
        &acct.content_store,
        os_adapter,
    );
    match coord.execute_action(action, reason) {
        Ok(()) => {
            finish_revocation_teardown(runtime, acct, action, reason.map(str::to_string)).await;
            true
        }
        Err(err) => {
            record_revocation_retry_error(runtime, acct, action, reason, &err.to_string()).await;
            false
        }
    }
}

/// Executes an already-classified `OAuthInvalidGrant` revocation. Returns `true` when
/// teardown finished, or `false` when teardown failed and should retry with backoff.
async fn execute_confirmed_refresh_revocation(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    revocation_action: Option<RevocationAction>,
    reason: Option<&str>,
    cancel: &CancellationToken,
) -> bool {
    runtime.mount_lifecycle.deny_mounts(false);
    runtime.set_account_offline(acct);
    acct.cancel_for_revocation();
    runtime.ensure_unmounted_for_revocation(false).await;

    let _op_guard = tokio::select! {
        biased;
        _ = cancel.cancelled() => return true,
        guard = acct.sync_op_lock.lock() => guard,
    };
    drop(_op_guard);

    let refresh_port = acct.session.token_refresh_port();
    let coord = RevocationCoordinator::new(
        refresh_port.as_ref(),
        runtime.credential_store.as_ref(),
        &acct.account_key,
        &acct.storage,
        &acct.content_store,
        os_adapter,
    );
    match coord.handle_refresh_invalid_grant(revocation_action, reason) {
        Ok(RevocationOutcome::Executed {
            decision,
            trigger_reason,
        }) => {
            finish_revocation_teardown(runtime, acct, decision.action, trigger_reason).await;
            true
        }
        Ok(RevocationOutcome::TokenStillValid(_)) => {
            let _ = os_adapter.on_revocation_aborted();
            false
        }
        Err(err) => {
            let action = revocation_action.unwrap_or(RevocationAction::Lock);
            record_revocation_retry_error(runtime, acct, action, reason, &err.to_string()).await;
            false
        }
    }
}

async fn finish_revocation_teardown(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    action: RevocationAction,
    reason: Option<String>,
) {
    runtime.cancel_busy_retry_wake();
    acct.cancel_for_revocation();
    acct.logout_cancel.cancel();
    runtime.set_account_offline(acct);
    {
        let mut guard = runtime.account.write().unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| cur.context_id == acct.context_id)
        {
            *guard = None;
        }
    }

    // Retry unmount if a session handle is still retained.
    if runtime.mount_lifecycle.has_retained_session() {
        if let Ok(true) = runtime.mount_lifecycle.unmount(true, false).await {
            let state_token = runtime.bump_state_token();
            runtime.emit_event(RuntimeEvent::MountChanged {
                mountpoint: runtime.mountpoint.clone(),
                mounted: false,
                state_token,
            });
        }
    }
    runtime.mount_lifecycle.finish_revocation_verification(true);
    {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        c.verifying_revocation = false;
    }

    runtime.emit_event(RuntimeEvent::AccountRevoked {
        action,
        reason,
        unmounted: !runtime.mount_lifecycle.is_mounted(),
    });
    runtime.emit_status_changed();
}

/// Records a failed revocation teardown while keeping `mount_denied = true`, the drive
/// unmounted, `pending_revocation` persisted, and the supervisor alive to retry with
/// backoff until teardown completes and emits `AccountRevoked`.
async fn record_revocation_retry_error(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    action: RevocationAction,
    reason: Option<&str>,
    err_msg: &str,
) {
    runtime.cancel_busy_retry_wake();
    acct.cancel_for_revocation();
    runtime.mount_lifecycle.deny_mounts(false);
    runtime.set_account_offline(acct);
    let _ = acct.storage.set_pending_revocation(action, reason);
    runtime.ensure_unmounted_for_revocation(false).await;

    {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        c.online = false;
        c.last_error = Some(format!("revocation teardown failed: {err_msg}"));
    }
    runtime.bump_state_token();
    runtime.emit_status_changed();
}

fn mark_offline_backoff(runtime: &DriveRuntimeInner, acct: &ActiveAccountContext, err_msg: &str) {
    runtime.set_account_offline(acct);
    {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        c.online = false;
        c.last_error = Some(err_msg.to_string());
    }
    runtime.emit_status_changed();
}

async fn sleep_or_wake(
    runtime: &DriveRuntimeInner,
    cancel: &CancellationToken,
    delay: Duration,
) -> bool {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        _ = runtime.sync_wake.notified() => true,
        _ = runtime.timer.sleep(delay) => true,
    }
}
