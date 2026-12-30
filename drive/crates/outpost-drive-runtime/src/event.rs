//! Typed runtime broadcast events consumed by OS host adapters (IPC, tray, D-Bus, UI).

use std::path::PathBuf;

use outpost_drive_core::projection::MountStatus;
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::updates::UpdateAndCompatibilityStatus;

/// Typed lifecycle, sync, conflict, revocation, mount, and update events emitted by
/// `DriveRuntime` over its broadcast channel (Spec #1629).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeEvent {
    /// Top-level runtime/sync status changed.
    StatusChanged {
        state: MountStatus,
        mounted: bool,
        online: bool,
        paused: bool,
        state_token: u64,
        pending_changes_count: usize,
        active_transfers: usize,
        conflicts_count: usize,
        last_error: Option<String>,
    },
    /// One or more Drive paths changed sync/hydration state (empty `paths` signals a
    /// broad invalidation such as full resync or global `Free Up Space`).
    PathStatusChanged {
        state_token: u64,
        paths: Vec<String>,
    },
    /// A new `Sync Conflict` or Share-Link Trash-impact hold was detected.
    ConflictDetected {
        conflict_id: String,
        item_id: String,
        local_path: String,
        reason: String,
        conflicts_count: usize,
        state_token: u64,
    },
    /// One or more conflicts were resolved.
    ConflictResolved {
        conflict_ids: Vec<String>,
        remaining_conflicts_count: usize,
        state_token: u64,
    },
    /// Confirmed remote revocation (`lock` or `wipe`) completed.
    AccountRevoked {
        action: RevocationAction,
        reason: Option<String>,
        unmounted: bool,
    },
    /// Virtual-drive mount state transitioned between mounted and unmounted.
    MountChanged {
        mountpoint: PathBuf,
        mounted: bool,
        state_token: u64,
    },
    /// Protocol compatibility or passive release-update status changed.
    UpdatesChanged {
        status: Box<UpdateAndCompatibilityStatus>,
    },
    /// Active sync, replay, or `Available Offline` hydration progress changed.
    SyncProgress {
        active_transfers: usize,
        completed_items: usize,
        bytes_transferred: u64,
        state_token: u64,
    },
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use outpost_drive_core::updates::{CompatibilityStatus, UpdateStatus, UpdateStatusKind};
    use tokio::sync::broadcast;

    #[test]
    fn all_eight_runtime_event_variants_broadcast_and_clone_cleanly() {
        let (tx, mut rx) = broadcast::channel::<RuntimeEvent>(16);
        let update_status = UpdateAndCompatibilityStatus::from_parts(
            CompatibilityStatus::default(),
            UpdateStatus {
                state: UpdateStatusKind::NotCheckedYet,
                current_version: "0.1.0".to_string(),
                latest_version: None,
                release_tag: None,
                release_url: None,
                published_at: None,
                last_checked_at_unix: None,
                next_check_after_unix: None,
                check_enabled_locally: true,
                allowed_by_instance: None,
                notice_headline: None,
                notice_detail: None,
                last_error: None,
            },
        );

        let events = vec![
            RuntimeEvent::StatusChanged {
                state: MountStatus::Idle,
                mounted: true,
                online: true,
                paused: false,
                state_token: 1,
                pending_changes_count: 0,
                active_transfers: 0,
                conflicts_count: 0,
                last_error: None,
            },
            RuntimeEvent::PathStatusChanged {
                state_token: 2,
                paths: vec!["Notes/a.md".to_string()],
            },
            RuntimeEvent::ConflictDetected {
                conflict_id: "cnf_1".to_string(),
                item_id: "drv_1".to_string(),
                local_path: "Notes/a.md".to_string(),
                reason: "version_conflict".to_string(),
                conflicts_count: 1,
                state_token: 3,
            },
            RuntimeEvent::ConflictResolved {
                conflict_ids: vec!["cnf_1".to_string()],
                remaining_conflicts_count: 0,
                state_token: 4,
            },
            RuntimeEvent::AccountRevoked {
                action: RevocationAction::Lock,
                reason: Some("password_changed".to_string()),
                unmounted: true,
            },
            RuntimeEvent::MountChanged {
                mountpoint: PathBuf::from("/home/alice/Outpost Drive"),
                mounted: true,
                state_token: 5,
            },
            RuntimeEvent::UpdatesChanged {
                status: Box::new(update_status),
            },
            RuntimeEvent::SyncProgress {
                active_transfers: 2,
                completed_items: 5,
                bytes_transferred: 4096,
                state_token: 6,
            },
        ];

        assert_eq!(events.len(), 8);
        for ev in &events {
            tx.send(ev.clone()).unwrap();
        }
        for expected in events {
            assert_eq!(rx.try_recv().unwrap(), expected);
        }
    }
}
