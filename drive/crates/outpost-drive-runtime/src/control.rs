//! OS-neutral control-plane request and response types for [`crate::DriveRuntime`]
//! (Spec #1629 / Ticket #1642 / ADR-0039).

use std::fmt;
use std::path::PathBuf;

use outpost_drive_core::offline::CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT;
use outpost_drive_core::projection::PathSyncState;
use outpost_drive_core::shares::ShareLink;

/// Canonical conflict `kind` for Share-Link Trash-impact holds.
pub const CONFLICT_KIND_TRASH_IMPACT_HOLD: &str = "trash_impact_hold";

/// Returns `true` when `reason` identifies a Share-Link Trash-impact hold requiring
/// `ConfirmTrashRevokeShares` or `CancelTrashKeepFile`.
pub fn is_trash_impact_hold_reason(reason: &str) -> bool {
    reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT || reason == CONFLICT_KIND_TRASH_IMPACT_HOLD
}

/// One `Available Offline` item reported by [`crate::DriveRuntime::list_offline`]
/// or [`crate::DriveRuntime::set_available_offline`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineItemSnapshot {
    pub item_id: String,
    pub path: PathBuf,
    pub rel_path: String,
    pub kind: String,
    pub recursive: bool,
    pub sync_state: PathSyncState,
    pub display_label: String,
    pub size_bytes: u64,
    pub marked_at: i64,
}

/// Snapshot of all `Available Offline` marks returned by [`crate::DriveRuntime::list_offline`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineListSnapshot {
    pub mountpoint: PathBuf,
    pub items: Vec<OfflineItemSnapshot>,
}

/// Scope selector for [`crate::DriveRuntime::free_up_space`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FreeUpSpaceTarget {
    /// Clears disposable auto-cached bytes globally while preserving `Available Offline`
    /// files and unsent `Pending Changes`.
    Global,
    /// Unmarks `Available Offline` (if set) and evicts cached bytes for a path inside
    /// the Outpost Drive mount (absolute or mount-relative).
    Path(String),
    /// Unmarks `Available Offline` (if set) and evicts cached bytes for a Drive item ID.
    ItemId(String),
}

/// Strategy choice for resolving a `Sync Conflict` or Share-Link Trash-impact hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConflictResolutionChoice {
    KeepMine,
    KeepServer,
    KeepBoth,
    ConfirmTrashRevokeShares,
    CancelTrashKeepFile,
}

impl ConflictResolutionChoice {
    /// Returns `true` for strategies that resolve a `trash_impact_hold` conflict.
    pub fn is_trash_impact_strategy(self) -> bool {
        matches!(
            self,
            Self::ConfirmTrashRevokeShares | Self::CancelTrashKeepFile
        )
    }

    /// Canonical snake_case identifier matching CLI/IPC wire encoding.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::KeepMine => "keep_mine",
            Self::KeepServer => "keep_server",
            Self::KeepBoth => "keep_both",
            Self::ConfirmTrashRevokeShares => "confirm_trash_revoke_shares",
            Self::CancelTrashKeepFile => "cancel_trash_keep_file",
        }
    }
}

/// Summary of an unresolved durable `Sync Conflict` or Share-Link Trash-impact hold
/// returned by [`crate::DriveRuntime::list_conflicts`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictSummary {
    pub id: String,
    pub item_id: String,
    pub local_path: String,
    pub server_copy_path: Option<String>,
    pub local_abs_path: Option<PathBuf>,
    pub server_copy_abs_path: Option<PathBuf>,
    pub local_copy_path: Option<String>,
    pub local_modified_at: Option<i64>,
    pub server_modified_at: Option<i64>,
    pub server_write_etag: Option<String>,
    pub server_content_sha256: Option<String>,
    pub local_sha256: Option<String>,
    pub server_device_name: Option<String>,
    pub server_source: Option<String>,
    pub pending_change_id: Option<String>,
    pub active_share_count: Option<u64>,
    pub affected_item_count: Option<u64>,
    pub reason: String,
    pub created_at: i64,
}

impl ConflictSummary {
    /// Returns `true` when this conflict is a Share-Link Trash-impact hold requiring
    /// `ConfirmTrashRevokeShares` or `CancelTrashKeepFile`.
    pub fn is_trash_impact_hold(&self) -> bool {
        is_trash_impact_hold_reason(&self.reason)
    }

    /// Canonical conflict `kind` distinguishing `"trash_impact_hold"` from content/name conflicts.
    pub fn kind(&self) -> &'static str {
        if self.is_trash_impact_hold() {
            CONFLICT_KIND_TRASH_IMPACT_HOLD
        } else if self.reason == "version_conflict" {
            "version_conflict"
        } else if self.reason == "edit_vs_remote_delete" {
            "edit_vs_remote_delete"
        } else if self.reason == "name_collision" {
            "name_collision"
        } else {
            "conflict"
        }
    }
}

/// Target selector for [`crate::DriveRuntime::resolve_conflict`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictTarget {
    Single(String),
    All,
}

/// Request payload for [`crate::DriveRuntime::resolve_conflict`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveConflictRequest {
    pub target: ConflictTarget,
    pub resolution: ConflictResolutionChoice,
}

impl ResolveConflictRequest {
    /// Resolves one conflict by ID using `resolution`.
    pub fn single(conflict_id: impl Into<String>, resolution: ConflictResolutionChoice) -> Self {
        Self {
            target: ConflictTarget::Single(conflict_id.into()),
            resolution,
        }
    }

    /// Resolves all compatible conflicts in bulk using `resolution`.
    pub fn all(resolution: ConflictResolutionChoice) -> Self {
        Self {
            target: ConflictTarget::All,
            resolution,
        }
    }
}

/// Classification of a non-resolved outcome surfaced by [`crate::DriveRuntime::resolve_conflict`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictResolutionFailureKind {
    StrategyMismatch,
    Reconflicted {
        refreshed_conflict_id: String,
    },
    HeldTrashImpact {
        hold_conflict_id: String,
        active_share_count: u64,
    },
    Incomplete,
    Error,
}

/// Per-conflict non-resolved outcome returned inside [`ResolveConflictOutcome`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictResolutionFailure {
    pub conflict_id: String,
    pub kind: ConflictResolutionFailureKind,
    pub message: String,
}

/// Result of [`crate::DriveRuntime::resolve_conflict`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveConflictOutcome {
    pub resolved_ids: Vec<String>,
    pub resolved_count: usize,
    pub remaining_conflicts_count: usize,
    pub failed: Vec<ConflictResolutionFailure>,
}

/// Target Drive item selector for [`crate::DriveRuntime::create_share`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShareTarget {
    ItemId(String),
    Path(String),
}

/// Input parameters for [`crate::DriveRuntime::create_share`].
///
/// Custom [`fmt::Debug`] redacts `password` so secrets never leak in logs.
#[derive(Clone, PartialEq, Eq)]
pub struct CreateShareInput {
    pub target: ShareTarget,
    pub label: Option<String>,
    pub expires_at: Option<String>,
    pub password: Option<String>,
}

impl CreateShareInput {
    /// Creates a share request targeting a Drive item ID.
    pub fn for_item_id(item_id: impl Into<String>) -> Self {
        Self {
            target: ShareTarget::ItemId(item_id.into()),
            label: None,
            expires_at: None,
            password: None,
        }
    }

    /// Creates a share request targeting a path inside the Outpost Drive mount.
    pub fn for_path(path: impl Into<String>) -> Self {
        Self {
            target: ShareTarget::Path(path.into()),
            label: None,
            expires_at: None,
            password: None,
        }
    }

    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn with_expires_at(mut self, expires_at: impl Into<String>) -> Self {
        self.expires_at = Some(expires_at.into());
        self
    }

    pub fn with_password(mut self, password: impl Into<String>) -> Self {
        self.password = Some(password.into());
        self
    }
}

impl fmt::Debug for CreateShareInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateShareInput")
            .field("target", &self.target)
            .field("label", &self.label)
            .field("expires_at", &self.expires_at)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

/// Result of [`crate::DriveRuntime::create_share`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateShareOutcome {
    pub share: ShareLink,
    pub copyable_url: Option<String>,
}

/// Options controlling how [`crate::DriveRuntime::logout`] handles unsaved work.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LogoutOptions {
    /// Export unsaved `Pending Changes` and unresolved conflict copies into this
    /// absolute, non-symlink directory (`0700` dirs / `0600` files) before wiping.
    pub export_unsaved_dir: Option<PathBuf>,
    /// Discard any unsaved `Pending Changes` and unresolved conflicts without exporting.
    pub discard: bool,
}

/// Result of a completed [`crate::DriveRuntime::logout`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogoutOutcome {
    pub signed_out: bool,
    pub unmounted: bool,
    pub token_revoked: bool,
    pub exported_dir: Option<PathBuf>,
    pub exported_files: usize,
    pub discarded_pending_changes: usize,
    pub discarded_conflicts: usize,
}
