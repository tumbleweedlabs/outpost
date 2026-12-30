//! OS-neutral status and control-plane result types returned by [`crate::DriveRuntime`]
//! (Spec #1629 / Ticket #1640 / ADR-0039).

use std::path::PathBuf;

use outpost_drive_core::content::CacheStatusSummary;
use outpost_drive_core::projection::{MountStatus, ProjectedPathStatus};
use outpost_drive_core::updates::UpdateAndCompatibilityStatus;

/// Active or locked account identity summary reported by [`crate::DriveRuntime::status`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccountRuntimeStatus {
    pub signed_in: bool,
    pub instance_url: Option<String>,
    pub user_id: Option<String>,
    pub locked: bool,
    pub lock_reason: Option<String>,
}

/// Top-level sync and revocation state reported by [`crate::DriveRuntime::status`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncRuntimeStatus {
    pub state: MountStatus,
    pub online: bool,
    pub paused: bool,
    pub verifying_revocation: bool,
    pub cursor_seq: i64,
    pub pending_changes_count: usize,
    pub active_transfers: usize,
    pub conflicts_count: usize,
    pub state_token: u64,
    pub last_error: Option<String>,
}

impl Default for SyncRuntimeStatus {
    fn default() -> Self {
        Self {
            state: MountStatus::SignedOut,
            online: false,
            paused: false,
            verifying_revocation: false,
            cursor_seq: 0,
            pending_changes_count: 0,
            active_transfers: 0,
            conflicts_count: 0,
            state_token: 1,
            last_error: None,
        }
    }
}

/// Snapshot of overall runtime, account, mount, sync, cache, and update status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeStatus {
    pub mountpoint: PathBuf,
    pub mounted: bool,
    pub account: AccountRuntimeStatus,
    pub sync: SyncRuntimeStatus,
    pub cache: Option<CacheStatusSummary>,
    pub updates: Option<UpdateAndCompatibilityStatus>,
}

/// Batch per-path status projection returned by [`crate::DriveRuntime::status_batch`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusBatchSnapshot {
    pub mountpoint: PathBuf,
    pub state_token: u64,
    pub mount_status: MountStatus,
    pub items: Vec<ProjectedPathStatus>,
}

/// Result of `pause`, `resume`, or `sync_now` control-plane calls.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncControlOutcome {
    pub paused: bool,
    pub message: String,
    pub downloaded_count: Option<usize>,
    pub already_fresh_count: Option<usize>,
    pub bytes_downloaded: Option<u64>,
}

/// Result of `mount` or `unmount` control-plane calls.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountStatusOutcome {
    pub mountpoint: PathBuf,
    pub mounted: bool,
}
