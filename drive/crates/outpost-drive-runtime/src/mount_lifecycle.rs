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
//! - A failed or timed-out `MountedDriveSession::unmount(...)` retains the
//!   `Arc<dyn MountedDriveSession>` handle so callers can still inspect
//!   `live_state()`, update `mount_status_override`, and retry `unmount()`.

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

/// Point-in-time snapshot of [`MountLifecycle`] flags and mount status.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MountLifecycleState {
    pub mount_denied: bool,
    pub verifying_revocation: bool,
    pub mounted: bool,
}

#[derive(Default)]
struct MountLifecycleInner {
    mount_denied: bool,
    verifying_revocation: bool,
    /// Monotonically incremented on every denial so an in-flight mount that began
    /// before a `deny -> allow` ABA transition still tears itself down cleanly.
    deny_generation: u64,
    session: Option<Arc<dyn MountedDriveSession>>,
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
            mounted: guard.session.is_some(),
        }
    }

    /// Returns `true` when an active [`MountedDriveSession`] is installed.
    pub fn is_mounted(&self) -> bool {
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

    /// Returns the currently active [`MountedDriveSession`], if mounted.
    pub fn active_session(&self) -> Option<Arc<dyn MountedDriveSession>> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session
            .clone()
    }

    /// Returns the active mount's [`OsSyncAdapter`], if mounted.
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
    /// on `op_lock`, returning the currently active session if any so callers can
    /// trigger best-effort `on_revocation_started`.
    pub fn deny_mounts(&self, verifying_revocation: bool) -> Option<Arc<dyn MountedDriveSession>> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.mount_denied = true;
        guard.verifying_revocation = verifying_revocation;
        guard.deny_generation = guard.deny_generation.wrapping_add(1);
        guard.session.clone()
    }

    /// Clears `mount_denied` and `verifying_revocation` (e.g., after a `StillValid`
    /// revocation verification abort or a fresh sign-in / unlock).
    pub fn allow_mounts(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.mount_denied = false;
        guard.verifying_revocation = false;
    }

    /// Serialized, security-gated mount transition.
    ///
    /// Returns `Ok(true)` if a new mount session was established, `Ok(false)` if
    /// already mounted, or `Err(RuntimeError::BlockedByGuard(..))` if denied by
    /// `mount_denied`, `verifying_revocation`, durable SQLite revocation/lock state,
    /// or a mid-mount denial race (tearing down the mount immediately without ever
    /// exposing it).
    pub async fn mount(
        &self,
        mount_port: &dyn OsMountPort,
        account_key: &AccountKey,
        mountpoint: &Path,
        storage: &AccountStorage,
        ctx: MountContext,
        shutdown: &CancellationToken,
    ) -> Result<bool> {
        // Fast reject before waiting on `op_lock`.
        self.check_not_denied(shutdown)?;

        let _op_guard = self.op_lock.lock().await;

        let start_gen = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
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

            // Re-verify durable SQLite security gates directly before calling the OS mount.
            if storage.pending_revocation()?.is_some() {
                guard.mount_denied = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: pending revocation has not completed".to_string(),
                ));
            }
            if storage.revocation_verification_pending()?.is_some() {
                guard.mount_denied = true;
                guard.verifying_revocation = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: awaiting server confirmation of revocation".to_string(),
                ));
            }
            if storage.lock_status()?.locked {
                guard.mount_denied = true;
                guard.deny_generation = guard.deny_generation.wrapping_add(1);
                return Err(RuntimeError::BlockedByGuard(
                    "mount denied: account is locked; sign in again to unlock".to_string(),
                ));
            }

            if guard.session.is_some() {
                return Ok(false);
            }

            guard.deny_generation
        };

        // Call OS mount port without holding the synchronous mutex so revocation can
        // flip `mount_denied` immediately if it fires mid-mount.
        let session = mount_port.mount(account_key, mountpoint, ctx).await?;

        let should_teardown = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.mount_denied
                || guard.verifying_revocation
                || guard.deny_generation != start_gen
                || shutdown.is_cancelled()
            {
                true
            } else {
                guard.session = Some(Arc::clone(&session));
                false
            }
        };

        if should_teardown {
            let _ = session.os_sync_adapter().on_revocation_started(None);
            let _ = session.unmount(self.unmount_timeout).await;
            return Err(RuntimeError::BlockedByGuard(
                "mount denied while mount was in progress; mount torn down".to_string(),
            ));
        }

        Ok(true)
    }

    /// Serialized, bounded unmount transition.
    ///
    /// When `deny_future_mounts` is `true`, flips `mount_denied` immediately BEFORE
    /// waiting on `op_lock` so any in-flight `mount()` sees denial and tears down
    /// immediately. Retains the `Arc<dyn MountedDriveSession>` if `unmount()` fails
    /// so callers can inspect live state and retry.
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

        let _op_guard = self.op_lock.lock().await;

        let session_opt = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.session.clone()
        };

        let Some(session) = session_opt else {
            return Ok(false);
        };

        if deny_future_mounts {
            let _ = session.os_sync_adapter().on_revocation_started(None);
        }

        // Only clear `inner.session` once `unmount()` succeeds so a busy/timed-out
        // unmount preserves the handle for subsequent retries and live-state reads.
        session.unmount(self.unmount_timeout).await?;

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard
            .session
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &session))
        {
            guard.session = None;
        }
        Ok(true)
    }

    fn check_not_denied(&self, shutdown: &CancellationToken) -> Result<()> {
        if shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "mount denied: runtime is shutting down".to_string(),
            ));
        }
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.mount_denied || guard.verifying_revocation {
            return Err(RuntimeError::BlockedByGuard(
                "mount denied: account is locked, revoked, or pending revocation verification"
                    .to_string(),
            ));
        }
        Ok(())
    }
}
