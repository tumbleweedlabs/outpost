//! Serialized virtual-drive mount and revocation-denial lifecycle guard
//! (Spec #1629 / Ticket #1640 / ADR-0039).
//!
//! Guarantees:
//! - Concurrent `mount()` and `unmount()` operations serialize cleanly without
//!   double-mounting or interleaving teardown.
//! - Setting `mount_denied` or `verifying_revocation` never deadlocks on an
//!   in-flight async `OsMountPort::mount(...)` call, blocks all future `mount()`
//!   attempts immediately, and forces any in-flight mount to tear down immediately
//!   before returning (including across ABA deny->allow flips via `deny_generation`).
//! - If a mid-mount teardown fails or times out, the still-mounted session is
//!   retained with `mount_denied = true` so subsequent `unmount()` / `shutdown()`
//!   calls can retry cleanly.
//! - Each mounted session records its [`MountOwner`] (`AccountKey` + context ID)
//!   and liveness is checked via [`MountedDriveSession::is_alive`], so dead sessions
//!   are finalized before remounting and another account's retained session is never
//!   silently reused.
//! - Durable SQLite revocation/lock checks run outside the short state mutex, and
//!   bounded `unmount()` enforces an outer deadline across both waiting on `op_lock`
//!   and executing `session.unmount(timeout)`.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::adapter::OsSyncAdapter;
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::projection::MountLiveState;
use outpost_drive_core::storage::AccountStorage;
use tokio_util::sync::CancellationToken;

use crate::error::{Result, RuntimeError};
use crate::ports::{MountContext, MountedDriveSession, OsMountPort};

/// Identity of the active runtime account context owning a mounted session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountOwner {
    pub account_key: AccountKey,
    pub context_id: u64,
}

/// Point-in-time snapshot of [`MountLifecycle`] flags and mount status.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MountLifecycleState {
    pub mount_denied: bool,
    pub verifying_revocation: bool,
    pub mounted: bool,
}

struct MountedSessionSlot {
    owner: MountOwner,
    session: Arc<dyn MountedDriveSession>,
}

#[derive(Default)]
struct MountLifecycleInner {
    mount_denied: bool,
    verifying_revocation: bool,
    logout_in_progress: bool,
    /// Monotonically incremented on every denial so an in-flight mount that began
    /// before a `deny -> allow` ABA transition still tears itself down cleanly.
    deny_generation: u64,
    session: Option<MountedSessionSlot>,
}

/// RAII guard holding the logout-in-progress mount gate on [`MountLifecycle`].
///
/// While held, ALL mount attempts (including public `mount()` and supervisor
/// `StillValid` recovery) are denied and any in-flight mount tears itself down
/// immediately. Dropping this guard lifts ONLY `logout_in_progress` without
/// affecting revocation `mount_denied` or `verifying_revocation`.
pub(crate) struct LogoutMountGuard<'a> {
    lifecycle: &'a MountLifecycle,
}

impl Drop for LogoutMountGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self
            .lifecycle
            .inner
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.logout_in_progress = false;
    }
}

/// Synchronized mount and revocation lifecycle guard owned by [`crate::DriveRuntime`].
pub struct MountLifecycle {
    /// Serializes async `mount` / `unmount` transitions. Never acquired by
    /// synchronous `deny_mounts` or `live_state` readers so revocation denial
    /// can flip immediately while a mount is in flight.
    op_lock: tokio::sync::Mutex<()>,
    inner: Mutex<MountLifecycleInner>,
    unmount_timeout: Duration,
}

impl MountLifecycle {
    /// Creates an unmounted [`MountLifecycle`] with the given bounded unmount timeout.
    pub fn new(unmount_timeout: Duration) -> Self {
        Self {
            op_lock: tokio::sync::Mutex::new(()),
            inner: Mutex::new(MountLifecycleInner::default()),
            unmount_timeout,
        }
    }

    /// Returns the configured bounded unmount timeout.
    pub fn unmount_timeout(&self) -> Duration {
        self.unmount_timeout
    }

    /// Snapshots current `mount_denied`, `verifying_revocation`, and `mounted` flags.
    pub fn state(&self) -> MountLifecycleState {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        MountLifecycleState {
            mount_denied: guard.mount_denied,
            verifying_revocation: guard.verifying_revocation,
            mounted: guard
                .session
                .as_ref()
                .is_some_and(|slot| slot.session.is_alive()),
        }
    }

    /// Returns `true` when an alive [`MountedDriveSession`] is installed.
    pub fn is_mounted(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .as_ref()
            .is_some_and(|slot| slot.session.is_alive())
    }

    /// Returns `true` when a session handle is retained (even if dead or awaiting retry).
    pub fn has_retained_session(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .is_some()
    }

    /// Returns `true` when mounts are currently denied.
    pub fn is_mount_denied(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .mount_denied
    }

    /// Returns `true` when revocation verification is pending.
    pub fn is_verifying_revocation(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .verifying_revocation
    }

    /// Returns the owner of the currently retained session, if any.
    pub fn active_owner(&self) -> Option<MountOwner> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .as_ref()
            .map(|slot| slot.owner.clone())
    }

    /// Returns the currently active alive [`MountedDriveSession`], if mounted.
    pub fn active_session(&self) -> Option<Arc<dyn MountedDriveSession>> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .as_ref()
            .filter(|slot| slot.session.is_alive())
            .map(|slot| Arc::clone(&slot.session))
    }

    /// Returns any retained [`MountedDriveSession`] handle (even if unmount previously
    /// failed or timed out) for forwarding lifecycle callbacks such as `on_revocation_aborted`.
    pub(crate) fn retained_session(&self) -> Option<Arc<dyn MountedDriveSession>> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .as_ref()
            .map(|slot| Arc::clone(&slot.session))
    }

    /// Returns the active mount's [`OsSyncAdapter`], if mounted and alive.
    pub fn active_os_sync_adapter(&self) -> Option<Arc<dyn OsSyncAdapter>> {
        self.active_session().map(|s| s.os_sync_adapter())
    }

    /// Snapshots [`MountLiveState`] from the active mount, or defaults when unmounted.
    pub fn live_state(&self) -> MountLiveState {
        self.active_session()
            .map(|s| s.live_state())
            .unwrap_or_default()
    }

    /// Updates the mount status override on the active session (no-op when unmounted).
    pub fn set_mount_status_override(&self, status: Option<&str>) {
        if let Some(session) = self.active_session() {
            session.set_mount_status_override(status);
        }
    }

    /// Atomically denies all future mounts (and any in-flight mount) without blocking
    /// on `op_lock`, returning the currently retained session if any so callers can
    /// trigger best-effort `on_revocation_started`.
    ///
    /// Preserves an already-active `verifying_revocation` flag (never clearing it on
    /// `deny_mounts(false)`); call [`Self::finish_revocation_verification`] or
    /// [`Self::allow_mounts`] to clear verification explicitly.
    pub fn deny_mounts(&self, verifying_revocation: bool) -> Option<Arc<dyn MountedDriveSession>> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.mount_denied = true;
        if verifying_revocation {
            guard.verifying_revocation = true;
        }
        guard.deny_generation = guard.deny_generation.wrapping_add(1);
        guard.session.as_ref().map(|slot| Arc::clone(&slot.session))
    }

    /// Explicitly finishes an active revocation verification phase, clearing
    /// `verifying_revocation` while either keeping or lifting `mount_denied`.
    pub fn finish_revocation_verification(&self, keep_mount_denied: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.verifying_revocation = false;
        guard.mount_denied = keep_mount_denied;
        if keep_mount_denied {
            guard.deny_generation = guard.deny_generation.wrapping_add(1);
        }
    }

    /// Clears `mount_denied` and `verifying_revocation` (e.g., after a `StillValid`
    /// revocation verification abort or a fresh sign-in / unlock).
    pub fn allow_mounts(&self) {
        self.finish_revocation_verification(false);
    }

    /// Acquires the logout-in-progress mount gate, atomically blocking all new mount
    /// attempts and invalidating any in-flight mount via `deny_generation` until the
    /// returned [`LogoutMountGuard`] is dropped (either when logout finishes or when
    /// logout explicitly aborts to remount itself).
    pub(crate) fn enter_logout_mount_gate(&self) -> LogoutMountGuard<'_> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.logout_in_progress = true;
        guard.deny_generation = guard.deny_generation.wrapping_add(1);
        LogoutMountGuard { lifecycle: self }
    }

    /// Serialized, security-gated mount transition for `owner`.
    ///
    /// Returns `Ok(true)` if a new mount session was established, `Ok(false)` if an
    /// alive session for the same `owner` was already mounted, or an error if denied
    /// by `mount_denied`, `verifying_revocation`, durable SQLite revocation/lock state,
    /// owner change, or a mid-mount denial race.
    ///
    /// If a mid-mount denial teardown fails or times out, the still-mounted session is
    /// retained with `mount_denied = true` so subsequent `unmount()` / `shutdown()`
    /// calls can retry teardown.
    #[allow(clippy::too_many_arguments)]
    pub async fn mount<F>(
        &self,
        mount_port: &dyn OsMountPort,
        owner: MountOwner,
        mountpoint: &Path,
        storage: &AccountStorage,
        ctx: MountContext,
        shutdown: &CancellationToken,
        owner_still_active: F,
    ) -> Result<bool>
    where
        F: Fn() -> bool,
    {
        // Fast reject before waiting on `op_lock`.
        self.check_not_denied(shutdown)?;
        if !owner_still_active() {
            return Err(RuntimeError::BlockedByGuard(
                "mount aborted: active account changed before mount started".to_string(),
            ));
        }

        let _op_guard = self.op_lock.lock().await;

        // Re-check owner and existing session after acquiring `op_lock`.
        if !owner_still_active() {
            return Err(RuntimeError::BlockedByGuard(
                "mount aborted: active account changed while waiting to mount".to_string(),
            ));
        }

        enum ExistingSessionAction {
            AlreadyMountedSameOwner,
            FinalizeDead(Arc<dyn MountedDriveSession>),
            TeardownDifferentOwner(Arc<dyn MountedDriveSession>),
            None,
        }

        let (start_gen, existing_action) = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.logout_in_progress {
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: sign-out is in progress".to_string(),
                ));
            }
            if guard.mount_denied || guard.verifying_revocation {
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: account is locked, revoked, or pending revocation verification"
                        .to_string(),
                ));
            }
            if shutdown.is_cancelled() {
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: runtime is shutting down".to_string(),
                ));
            }

            let action = match guard.session.as_ref() {
                Some(slot) if slot.session.is_alive() && slot.owner == owner => {
                    ExistingSessionAction::AlreadyMountedSameOwner
                }
                Some(slot) if !slot.session.is_alive() => {
                    ExistingSessionAction::FinalizeDead(Arc::clone(&slot.session))
                }
                Some(slot) => {
                    ExistingSessionAction::TeardownDifferentOwner(Arc::clone(&slot.session))
                }
                None => ExistingSessionAction::None,
            };
            (guard.deny_generation, action)
        };

        match existing_action {
            ExistingSessionAction::AlreadyMountedSameOwner => return Ok(false),
            ExistingSessionAction::FinalizeDead(dead_session) => {
                // Best-effort finalize dead session, then clear the stale slot before remounting.
                let _ = tokio::time::timeout(
                    self.unmount_timeout,
                    dead_session.unmount(self.unmount_timeout),
                )
                .await;
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                if guard
                    .session
                    .as_ref()
                    .is_some_and(|slot| Arc::ptr_eq(&slot.session, &dead_session))
                {
                    guard.session = None;
                }
            }
            ExistingSessionAction::TeardownDifferentOwner(other_session) => {
                let teardown = tokio::time::timeout(
                    self.unmount_timeout,
                    other_session.unmount(self.unmount_timeout),
                )
                .await;
                match teardown {
                    Ok(Ok(())) => {
                        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                        if guard
                            .session
                            .as_ref()
                            .is_some_and(|slot| Arc::ptr_eq(&slot.session, &other_session))
                        {
                            guard.session = None;
                        }
                    }
                    Ok(Err(err)) => {
                        return Err(RuntimeError::Mount(format!(
                            "cannot mount new account while previous account's mount is still active: {err}"
                        )));
                    }
                    Err(_) => {
                        return Err(RuntimeError::Mount(format!(
                            "cannot mount new account: tearing down previous account's mount timed out after {:?}",
                            self.unmount_timeout
                        )));
                    }
                }
            }
            ExistingSessionAction::None => {}
        }

        // Run durable SQLite revocation/lock checks OUTSIDE `self.inner` so synchronous
        // readers and revocation denial never block on disk/SQLite I/O.
        let pending_rev = storage.pending_revocation()?;
        let verify_pending = storage.revocation_verification_pending()?;
        let lock_status = storage.lock_status()?;

        {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.logout_in_progress
                || guard.mount_denied
                || guard.verifying_revocation
                || guard.deny_generation != start_gen
                || shutdown.is_cancelled()
            {
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied before OS mount began".to_string(),
                ));
            }
            if !owner_still_active() {
                return Err(RuntimeError::BlockedByGuard(
                    "mount aborted: active account changed before OS mount began".to_string(),
                ));
            }
            if pending_rev.is_some() {
                guard.mount_denied = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: pending revocation has not completed".to_string(),
                ));
            }
            if verify_pending.is_some() {
                guard.mount_denied = true;
                guard.verifying_revocation = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: awaiting server confirmation of revocation".to_string(),
                ));
            }
            if lock_status.locked {
                guard.mount_denied = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: account is locked; sign in again to unlock".to_string(),
                ));
            }
        }

        // Call OS mount port without holding the synchronous mutex so revocation can
        // flip `mount_denied` immediately if it fires mid-mount.
        let session = mount_port
            .mount(&owner.account_key, mountpoint, ctx)
            .await?;

        let teardown_reason = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.logout_in_progress
                || guard.mount_denied
                || guard.verifying_revocation
                || guard.deny_generation != start_gen
                || shutdown.is_cancelled()
            {
                Some("mount denied while mount was in progress")
            } else if !owner_still_active() {
                Some("active account changed while mount was in progress")
            } else {
                guard.session = Some(MountedSessionSlot {
                    owner: owner.clone(),
                    session: Arc::clone(&session),
                });
                None
            }
        };

        if let Some(reason) = teardown_reason {
            let _ = session.os_sync_adapter().on_revocation_started(None);
            let teardown =
                tokio::time::timeout(self.unmount_timeout, session.unmount(self.unmount_timeout))
                    .await;
            match teardown {
                Ok(Ok(())) => {
                    return Err(RuntimeError::BlockedByGuard(format!(
                        "{reason}; mount torn down"
                    )));
                }
                Ok(Err(err)) => {
                    let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                    guard.mount_denied = true;
                    guard.deny_generation = guard.deny_generation.wrapping_add(1);
                    guard.session = Some(MountedSessionSlot { owner, session });
                    return Err(RuntimeError::Mount(format!(
                        "{reason}, and teardown failed (drive is still mounted): {err}"
                    )));
                }
                Err(_) => {
                    let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                    guard.mount_denied = true;
                    guard.deny_generation = guard.deny_generation.wrapping_add(1);
                    guard.session = Some(MountedSessionSlot { owner, session });
                    return Err(RuntimeError::Mount(format!(
                        "{reason}, and teardown timed out after {:?} (drive is still mounted)",
                        self.unmount_timeout
                    )));
                }
            }
        }

        Ok(true)
    }

    /// Serialized, strictly bounded unmount transition.
    ///
    /// When `deny_future_mounts` is `true`, flips `mount_denied` immediately BEFORE
    /// waiting on `op_lock` (preserving any active `verifying_revocation` flag) so
    /// any in-flight `mount()` sees denial and tears down immediately. Enforces an
    /// outer deadline across both waiting on `op_lock` and executing `session.unmount`.
    /// Retains the `Arc<dyn MountedDriveSession>` if `unmount()` fails or times out so
    /// callers can inspect live state and retry.
    ///
    /// Returns `Ok(true)` if an active session was unmounted, or `Ok(false)` if
    /// already unmounted.
    pub async fn unmount(
        &self,
        deny_future_mounts: bool,
        verifying_revocation: bool,
    ) -> Result<bool> {
        if deny_future_mounts {
            if let Some(session) = self.deny_mounts(verifying_revocation) {
                let _ = session.os_sync_adapter().on_revocation_started(None);
            }
        }

        let deadline = tokio::time::Instant::now() + self.unmount_timeout;
        let _op_guard = tokio::time::timeout_at(deadline, self.op_lock.lock())
            .await
            .map_err(|_| {
                RuntimeError::Mount(format!(
                    "unmount timed out waiting for in-flight mount operation after {:?}",
                    self.unmount_timeout
                ))
            })?;

        let session_opt = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.session.as_ref().map(|slot| Arc::clone(&slot.session))
        };

        let Some(session) = session_opt else {
            return Ok(false);
        };

        if deny_future_mounts {
            let _ = session.os_sync_adapter().on_revocation_started(None);
        }

        // Only clear `inner.session` once `unmount()` succeeds so a busy/timed-out
        // unmount preserves the handle for subsequent retries and live-state reads.
        match tokio::time::timeout_at(deadline, session.unmount(self.unmount_timeout)).await {
            Ok(Ok(())) => {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                if guard
                    .session
                    .as_ref()
                    .is_some_and(|slot| Arc::ptr_eq(&slot.session, &session))
                {
                    guard.session = None;
                }
                Ok(true)
            }
            Ok(Err(err)) => Err(err),
            Err(_) => Err(RuntimeError::Mount(format!(
                "unmount timed out after {:?} (drive is still mounted)",
                self.unmount_timeout
            ))),
        }
    }

    fn check_not_denied(&self, shutdown: &CancellationToken) -> Result<()> {
        if shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "mount denied: runtime is shutting down".to_string(),
            ));
        }
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.logout_in_progress {
            return Err(RuntimeError::BlockedByGuard(
                "mount denied: sign-out is in progress".to_string(),
            ));
        }
        if guard.mount_denied || guard.verifying_revocation {
            return Err(RuntimeError::BlockedByGuard(
                "mount denied: account is locked, revoked, or pending revocation verification"
                    .to_string(),
            ));
        }
        Ok(())
    }
}
