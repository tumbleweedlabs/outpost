//! Internal background supervisor loops for [`crate::DriveRuntime`]
//! (Spec #1629 / Ticket #1641 / ADR-0039).
//!
//! Coordinates:
//! - Crash-resume verification of persisted `revocation_verification_pending` before
//!   mounting or syncing.
//! - Initial + delta sync and always-on Server-Sent Events (SSE) stream even while
//!   sync is paused so `auth.revoked` triggers immediate unmount + replay abort +
//!   real [`RevocationCoordinator`] execution.
//! - Serialized offline replay + `Available Offline` reconciliation with storage-busy
//!   backoff streak tracking (progress reset, pause/clean-pass cancellation).
//! - Non-destructive HTTP `426 app_too_old` pause surfacing compatibility status.
//! - Daily [`crate::UpdateCheckPort`] refreshes emitting [`RuntimeEvent::UpdatesChanged`]
//!   whenever compatibility or release status changes.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use outpost_drive_core::adapter::OsSyncAdapter;
use outpost_drive_core::offline::{compute_storage_busy_backoff, ReplayReport};
use outpost_drive_core::protocol::RevocationAction;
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

    /// Cancels/awaits any active background supervisor task within `timeout`.
    pub(crate) async fn stop_supervisor_task(&self, timeout: Duration) {
        let task_opt = self
            .supervisor_task
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some((_, mut task)) = task_opt {
            if tokio::time::timeout(timeout, &mut task).await.is_err() {
                task.abort();
            }
        }
    }

    /// Schedules or clears the follow-up wake timer after a replay pass, tracking
    /// consecutive no-progress storage-busy backoff streaks and resetting on progress
    /// or clean pass.
    pub(crate) fn handle_replay_busy_wake(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountContext>,
        report: &ReplayReport,
    ) {
        if report.skipped_busy.is_empty() {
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
        self.schedule_busy_retry_wake(delay, acct.logout_cancel.clone());
    }

    fn schedule_busy_retry_wake(self: &Arc<Self>, delay: Duration, cancel: CancellationToken) {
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
    /// status in `status().updates` and emitting `UpdatesChanged` when changed.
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
    /// `skipped_busy` (`409 storage_job_conflict`) items as a sync error.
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
        c.last_error = first_err;
    }
}

async fn run_sync_supervisor(runtime: Arc<DriveRuntimeInner>, acct: Arc<ActiveAccountContext>) {
    let cancel = acct.logout_cancel.clone();
    let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
        runtime: Arc::downgrade(&runtime),
    });

    let mut backoff = INITIAL_BACKOFF;
    let mut consecutive_401_refreshes: u32 = 0;

    loop {
        if cancel.is_cancelled() || !runtime.is_active_account(&acct) {
            break;
        }

        // Crash-resume: verify persisted `revocation_verification_pending` against
        // `TokenRefreshPort` BEFORE syncing, opening SSE, or allowing mounts.
        if let Some(pending_reason) = acct
            .storage
            .revocation_verification_pending()
            .ok()
            .flatten()
        {
            runtime.ensure_unmounted_for_revocation(true).await;
            acct.online_access.set_offline();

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
                _ = cancel.cancelled() => return,
                res = coord.verify_with_token_endpoint() => res,
            };
            match verify_res {
                Ok(RevocationVerification::Confirmed(decision)) => {
                    let trimmed = pending_reason.trim();
                    let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
                    if coord.execute_action(decision.action, reason_opt).is_ok() {
                        finish_revocation_teardown(
                            &runtime,
                            &acct,
                            decision.action,
                            reason_opt.map(str::to_string),
                        )
                        .await;
                    } else {
                        fail_closed_revocation_error(&runtime, &acct, "revocation teardown failed")
                            .await;
                    }
                    return;
                }
                Ok(RevocationVerification::StillValid(rotated)) => {
                    let _ = acct.storage.clear_revocation_verification_pending();
                    let _ = os_adapter.on_revocation_aborted();
                    let new_token = rotated.access_token.expose_secret().to_string();
                    acct.online_access.set_online(new_token);
                    if let Err(err) = runtime.mount_active_account(&acct).await {
                        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                        c.last_error = Some(err.to_string());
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
        if runtime.ensure_sync_permitted(&acct).is_ok() {
            acct.online_access.set_online(access_token.clone());
        }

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
                _ = cancel.cancelled() => return,
                res = acct.session.open_events_stream(&access_token, None) => res,
            }
        } else {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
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
                {
                    let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                    c.online = true;
                    let is_client_too_old = c
                        .updates
                        .as_ref()
                        .is_some_and(|u| u.compatibility.state == CompatibilityState::ClientTooOld);
                    if !c.paused {
                        c.last_error = None;
                        if is_client_too_old {
                            c.updates = None;
                        }
                    } else if !is_client_too_old {
                        c.last_error = None;
                    }
                }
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
                    _ = cancel.cancelled() => return,
                    res = coord.verify_with_token_endpoint() => res,
                };
                match verify_res {
                    Ok(RevocationVerification::StillValid(rotated)) => {
                        access_token = rotated.access_token.expose_secret().to_string();
                        if runtime.ensure_sync_permitted(&acct).is_ok() {
                            acct.online_access.set_online(access_token.clone());
                        }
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
                        execute_confirmed_decision(
                            &runtime,
                            &acct,
                            &os_adapter,
                            decision.action,
                            Some("invalid_grant"),
                        )
                        .await;
                        break;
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
                execute_confirmed_refresh_revocation(
                    &runtime,
                    &acct,
                    &os_adapter,
                    revocation_action,
                    Some("invalid_grant"),
                )
                .await;
                break;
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

        // Run compatibility + daily passive update checks asynchronously in a cancelable
        // background task so SSE `auth.revoked` events are never delayed.
        let updates_cancel = cancel.child_token();
        let mut updates_task = Some(spawn_daily_compat_and_updates_task(
            Arc::clone(&runtime),
            Arc::clone(&acct),
            access_token.clone(),
            updates_cancel.clone(),
        ));

        // Run replay_all + reconcile_available_offline concurrently in a cancelable
        // background task so live SSE `auth.revoked` events abort and unmount immediately
        // even mid-replay.
        let paused_now = runtime
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;
        let mut replay_cancel = cancel.child_token();
        let mut replay_task: Option<tokio::task::JoinHandle<()>> = if !paused_now {
            Some(spawn_replay_task(
                Arc::clone(&runtime),
                Arc::clone(&acct),
                access_token.clone(),
                replay_cancel.clone(),
            ))
        } else {
            None
        };
        let mut replay_dirty = false;
        let mut reconnect_immediately = false;

        // Stream SSE events until disconnect, revocation, or cancellation.
        loop {
            let next_ev = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    replay_cancel.cancel();
                    updates_cancel.cancel();
                    abort_and_join_task(&mut replay_task).await;
                    abort_and_join_task(&mut updates_task).await;
                    return;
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
                        replay_cancel = cancel.child_token();
                        replay_task = Some(spawn_replay_task(
                            Arc::clone(&runtime),
                            Arc::clone(&acct),
                            access_token.clone(),
                            replay_cancel.clone(),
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
                        replay_cancel = cancel.child_token();
                        replay_task = Some(spawn_replay_task(
                            Arc::clone(&runtime),
                            Arc::clone(&acct),
                            access_token.clone(),
                            replay_cancel.clone(),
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
                            replay_cancel.cancel();
                            updates_cancel.cancel();
                            abort_and_join_task(&mut replay_task).await;
                            abort_and_join_task(&mut updates_task).await;
                            return;
                        }
                        res = acct.session.apply_sse_event(
                            &access_token,
                            event,
                            Arc::clone(&os_adapter),
                        ) => res,
                    };

                    match outcome_res {
                        Ok(SseEventOutcome::AuthRevoked { reason }) => {
                            // 1. Abort any in-flight replay and update tasks IMMEDIATELY.
                            replay_cancel.cancel();
                            updates_cancel.cancel();
                            abort_and_join_task(&mut replay_task).await;
                            abort_and_join_task(&mut updates_task).await;

                            // 2. Persist verification marker and immediately unmount + deny mounts.
                            let trimmed = reason.trim();
                            let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
                            let _ = acct.storage.set_revocation_verification_pending(reason_opt);
                            acct.online_access.set_offline();
                            runtime.ensure_unmounted_for_revocation(true).await;

                            // 3. Verify & execute lock vs. wipe via the real RevocationCoordinator.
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
                                _ = cancel.cancelled() => return,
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
                                    return;
                                }
                                Ok(RevocationOutcome::TokenStillValid(rotated)) => {
                                    access_token = rotated.access_token.expose_secret().to_string();
                                    acct.online_access.set_online(access_token.clone());
                                    if let Err(err) = runtime.mount_active_account(&acct).await {
                                        let mut c = runtime
                                            .counters
                                            .write()
                                            .unwrap_or_else(|p| p.into_inner());
                                        c.last_error = Some(err.to_string());
                                    }
                                    runtime.emit_status_changed();
                                    backoff = INITIAL_BACKOFF;
                                    reconnect_immediately = true;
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
                            replay_cancel.cancel();
                            updates_cancel.cancel();
                            abort_and_join_task(&mut replay_task).await;
                            abort_and_join_task(&mut updates_task).await;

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
                                _ = cancel.cancelled() => return,
                                res = coord.verify_with_token_endpoint() => res,
                            };
                            match verify_res {
                                Ok(RevocationVerification::StillValid(rotated)) => {
                                    access_token = rotated.access_token.expose_secret().to_string();
                                    if runtime.ensure_sync_permitted(&acct).is_ok() {
                                        acct.online_access.set_online(access_token.clone());
                                    }
                                    backoff = INITIAL_BACKOFF;
                                    reconnect_immediately = true;
                                    break;
                                }
                                Ok(RevocationVerification::Confirmed(decision)) => {
                                    execute_confirmed_decision(
                                        &runtime,
                                        &acct,
                                        &os_adapter,
                                        decision.action,
                                        Some("auth_expired"),
                                    )
                                    .await;
                                    return;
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

        replay_cancel.cancel();
        updates_cancel.cancel();
        abort_and_join_task(&mut replay_task).await;
        abort_and_join_task(&mut updates_task).await;

        if reconnect_immediately {
            continue;
        }
        if !sleep_or_wake(&runtime, &cancel, backoff).await {
            break;
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

fn spawn_daily_compat_and_updates_task(
    runtime: Arc<DriveRuntimeInner>,
    acct: Arc<ActiveAccountContext>,
    access_token: String,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                _ = refresh_compat_and_updates(&runtime, &acct, &access_token, &cancel) => {}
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
    access_token: &str,
    cancel: &CancellationToken,
) {
    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let meta = match acct.session.get_instance_meta().await {
        Ok(m) => m,
        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision,
            message,
        })) => {
            if !cancel.is_cancelled() && runtime.is_active_account(acct) {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                runtime.apply_protocol_too_old_for_account(acct, min_revision, detail);
            }
            return;
        }
        Err(_) => return,
    };

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let caps = match acct.session.get_capabilities(access_token).await {
        Ok(c) => Some(c),
        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision,
            message,
        })) => {
            if !cancel.is_cancelled() && runtime.is_active_account(acct) {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                runtime.apply_protocol_too_old_for_account(acct, min_revision, detail);
            }
            return;
        }
        Err(_) => None,
    };

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    let local_config = acct
        .updates_config
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone();

    let combined = if let Some(ref checker) = runtime.update_checker {
        let input = UpdateCheckInput {
            signed_in: true,
            instance_meta: Some(meta),
            capabilities: caps,
            local_config,
            ca_cert_path: acct.ca_cert_path.clone(),
            protocol_too_old_min_revision: None,
            protocol_too_old_message: None,
        };
        checker.check_if_due(input).await
    } else {
        let compat = CompatibilityStatus::from_meta(
            &meta,
            outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION,
        );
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

    if cancel.is_cancelled() || !runtime.is_active_account(acct) {
        return;
    }

    if combined.compatibility.state == CompatibilityState::ClientTooOld {
        {
            let _pause_guard = runtime.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            {
                let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                c.paused = true;
                if c.last_error.is_none() {
                    c.last_error = combined.compatibility.detail.clone();
                }
            }
            runtime
                .mount_lifecycle
                .set_mount_status_override(Some("paused"));
        }
        runtime.cancel_busy_retry_wake();
    }

    publish_updates_if_changed(runtime, combined);
}

fn publish_updates_if_changed(runtime: &DriveRuntimeInner, combined: UpdateAndCompatibilityStatus) {
    let changed = {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        let diff = c.updates.as_ref() != Some(&combined);
        if diff {
            c.updates = Some(combined.clone());
        }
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
        let mut delta_err: Option<String> = None;
        if runtime.delta_pull_requested.swap(false, Ordering::SeqCst) {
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

        let replay_changed = replay_res.as_ref().is_ok_and(|r| {
            !r.completed.is_empty()
                || !r.self_healed.is_empty()
                || !r.conflicts_held.is_empty()
                || !r.trash_impact_held.is_empty()
        });
        let offline_changed = offline_res
            .as_ref()
            .is_ok_and(|r| !r.downloaded_ids.is_empty() || !r.pruned_ids.is_empty());

        if replay_changed || offline_changed {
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

async fn execute_confirmed_decision(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    action: RevocationAction,
    reason: Option<&str>,
) {
    acct.online_access.set_offline();
    runtime.ensure_unmounted_for_revocation(false).await;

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
        }
        Err(err) => {
            fail_closed_revocation_error(runtime, acct, &err.to_string()).await;
        }
    }
}

async fn execute_confirmed_refresh_revocation(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    revocation_action: Option<RevocationAction>,
    reason: Option<&str>,
) {
    acct.online_access.set_offline();
    runtime.ensure_unmounted_for_revocation(false).await;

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
        }
        Ok(RevocationOutcome::TokenStillValid(_)) => {
            runtime.mount_lifecycle.allow_mounts();
            {
                let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
                c.verifying_revocation = false;
            }
            runtime.emit_status_changed();
        }
        Err(err) => {
            fail_closed_revocation_error(runtime, acct, &err.to_string()).await;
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
    acct.logout_cancel.cancel();
    acct.online_access.set_offline();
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

async fn fail_closed_revocation_error(
    runtime: &Arc<DriveRuntimeInner>,
    acct: &Arc<ActiveAccountContext>,
    err_msg: &str,
) {
    runtime.cancel_busy_retry_wake();
    acct.logout_cancel.cancel();
    acct.online_access.set_offline();
    runtime.ensure_unmounted_for_revocation(false).await;
    runtime.mount_lifecycle.finish_revocation_verification(true);

    {
        let mut guard = runtime.account.write().unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| cur.context_id == acct.context_id)
        {
            *guard = None;
        }
    }
    {
        let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
        c.online = false;
        c.signed_in = false;
        c.verifying_revocation = false;
        c.last_error = Some(format!("revocation teardown failed: {err_msg}"));
    }
    runtime.bump_state_token();
    runtime.emit_status_changed();
}

fn mark_offline_backoff(runtime: &DriveRuntimeInner, acct: &ActiveAccountContext, err_msg: &str) {
    acct.online_access.set_offline();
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
