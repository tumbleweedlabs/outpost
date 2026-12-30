//! Read-only virtual `.outpost-drive-status.json` metadata synthesis for
//! sandboxed file-manager annotation plugins such as Strata (Tickets #1339, #1637 / ADR-0039).
//!
//! Exposed via direct `lookup` / `getattr` / `open` / `read` in every mounted directory
//! while remaining invisible in `readdir` and strictly read-only (`0444`, never synced).

use outpost_drive_core::content::ContentCache;
use outpost_drive_core::projection::{
    HydrationSnapshot, MountLiveState, PathStatusProjection, PathSyncState, ProjectionEnv,
};
use outpost_drive_core::storage::AccountStorage;
use serde_json::{json, Map, Value};

use crate::hooks::AccessState;
use crate::tree::EffectiveTree;

/// Hidden virtual metadata filename synthesized on demand in every mounted directory.
pub const STATUS_METADATA_FILENAME: &str = ".outpost-drive-status.json";

/// Schema version emitted in `.outpost-drive-status.json`.
pub const STATUS_SCHEMA_VERSION: u32 = 1;

/// Returns `true` when `name` matches the reserved virtual status metadata filename.
pub fn is_status_metadata_name(name: &str) -> bool {
    name == STATUS_METADATA_FILENAME
}

/// Maps canonical [`PathSyncState`] onto Strata's `.outpost-drive-status.json` wire vocabulary.
///
/// Offline `Downloading` items map to `"pending"` strictly inside Strata's serializer while
/// canonical IPC projection retains `PathSyncState::Downloading`.
fn strata_item_state(state: PathSyncState, is_offline: bool) -> &'static str {
    match state {
        PathSyncState::OnlineOnly => "online_only",
        PathSyncState::Downloading if is_offline => "pending",
        PathSyncState::Downloading => "downloading",
        PathSyncState::Uploading => "uploading",
        PathSyncState::PendingChanges => "pending",
        PathSyncState::AvailableOffline => "available_offline",
        PathSyncState::Cached => "cached",
        PathSyncState::Conflict => "conflict",
        PathSyncState::Error => "error",
        PathSyncState::Ignored | PathSyncState::OutsideMount => "ignored",
    }
}

/// Serializes a deterministic, versioned `.outpost-drive-status.json` document for one
/// directory from a pre-built [`PathStatusProjection`].
pub fn serialize_directory_status_json(
    projection: &PathStatusProjection<'_>,
    dir_rel_path: &str,
    synced_parent_id: Option<&str>,
    local_ignored_children: &[(String, bool)],
) -> Vec<u8> {
    let is_offline = projection.is_offline();
    let entries = projection.project_directory(synced_parent_id, local_ignored_children);
    let mut items = Map::with_capacity(entries.len());
    for (name, entry) in entries {
        items.insert(
            name,
            json!({
                "state": strata_item_state(entry.sync_state, is_offline),
                "is_dir": entry.is_dir,
            }),
        );
    }

    let payload = json!({
        "version": STATUS_SCHEMA_VERSION,
        "mount_status": projection.mount_status().as_str(),
        "conflict_count": projection.conflict_count(),
        "pending_count": projection.pending_count(),
        "dir": dir_rel_path.trim_matches('/'),
        "items": Value::Object(items),
    });

    serde_json::to_vec(&payload).unwrap_or_else(|_| {
        b"{\"version\":1,\"mount_status\":\"error\",\"conflict_count\":0,\"pending_count\":0,\"dir\":\"\",\"items\":{}}"
            .to_vec()
    })
}

/// Builds and serializes `.outpost-drive-status.json` for one mounted directory via
/// [`PathStatusProjection`] and [`ContentCache::load_hydration_snapshot`].
#[allow(clippy::too_many_arguments)]
pub fn build_directory_status_json(
    storage: &AccountStorage,
    content_cache: &ContentCache,
    access_state: &AccessState,
    tree: &EffectiveTree,
    dir_rel_path: &str,
    synced_parent_id: Option<&str>,
    local_ignored_children: &[(String, bool)],
    live: MountLiveState,
) -> Vec<u8> {
    let mut env = ProjectionEnv {
        live,
        is_offline: matches!(access_state, AccessState::Offline),
        has_sync_error: false,
        storage_error: false,
    };
    let hydration = match content_cache.load_hydration_snapshot(tree) {
        Ok(snapshot) => snapshot,
        Err(_) => {
            env.storage_error = true;
            HydrationSnapshot::new()
        }
    };
    let projection = PathStatusProjection::from_tree_and_storage(tree, storage, hydration, env);
    serialize_directory_status_json(
        &projection,
        dir_rel_path,
        synced_parent_id,
        local_ignored_children,
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::CacheConfig;
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::{OP_EDIT, STATE_FAILED, STATE_QUEUED};
    use outpost_drive_core::storage::{
        ConflictRecord, PendingChangeRecord, RemoteDriveItem, StorageRoots,
    };

    use super::*;

    fn remote_item(
        id: &str,
        parent_id: &str,
        name: &str,
        kind: &str,
        path: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.into(),
            parent_id: parent_id.into(),
            name: name.into(),
            kind: kind.into(),
            size_bytes: if kind == "folder" { 0 } else { 16 },
            modified_at: None,
            path: path.into(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    #[test]
    fn serializes_strata_status_schema_and_state_mappings() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("c"), tmp.path().join("d"));
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let key = AccountKey::new(url.clone(), "u1").unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let cache =
            ContentCache::new(client, Arc::clone(&storage), CacheConfig::default()).unwrap();

        outpost_drive_core::storage::test_support::replace_remote_tree(
            &storage,
            &[
                remote_item("fld_err", "", "Broken", "folder", "Broken"),
                remote_item("f_dl", "", "dl.txt", "file", "dl.txt"),
                remote_item("f_pend", "", "p.txt", "file", "p.txt"),
                remote_item("f_err", "fld_err", "e.txt", "file", "Broken/e.txt"),
                remote_item("f_cnf", "", "c.txt", "file", "c.txt"),
            ],
            1,
        )
        .unwrap();
        cache.mark_available_offline("f_dl").unwrap();
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "op_p".into(),
                op: OP_EDIT.into(),
                item_id: Some("f_pend".into()),
                state: STATE_QUEUED.into(),
                ..PendingChangeRecord::default()
            },
        )
        .unwrap();
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "op_e".into(),
                op: OP_EDIT.into(),
                item_id: Some("f_err".into()),
                state: STATE_FAILED.into(),
                ..PendingChangeRecord::default()
            },
        )
        .unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_1".into(),
                item_id: "f_cnf".into(),
                local_path: "c.txt".into(),
                reason: "edit_conflict".into(),
                ..ConflictRecord::default()
            },
        )
        .unwrap();
        let tree = EffectiveTree::load(&storage).unwrap();

        let online: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Online {
                access_token: "t".into(),
            },
            &tree,
            "",
            Some(""),
            &[(".DS_Store".into(), false)],
            MountLiveState::default(),
        ))
        .unwrap();
        assert_eq!(online["version"], STATUS_SCHEMA_VERSION);
        assert_eq!(online["mount_status"], "error");
        assert_eq!(online["conflict_count"], 1);
        assert_eq!(online["pending_count"], 2);
        assert_eq!(online["items"]["dl.txt"]["state"], "downloading");
        assert_eq!(online["items"]["p.txt"]["state"], "pending");
        assert_eq!(
            online["items"]["Broken"],
            json!({"state": "error", "is_dir": true})
        );
        assert_eq!(online["items"]["c.txt"]["state"], "conflict");
        assert_eq!(
            online["items"][".DS_Store"],
            json!({"state": "ignored", "is_dir": false})
        );

        let offline: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "/Broken/",
            Some("fld_err"),
            &[],
            MountLiveState::default(),
        ))
        .unwrap();
        assert_eq!(offline["mount_status"], "offline");
        assert_eq!(offline["dir"], "Broken");
        assert_eq!(
            offline["items"]["e.txt"],
            json!({"state": "error", "is_dir": false})
        );

        let offline_root: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "",
            Some(""),
            &[],
            MountLiveState {
                mount_status_override: Some("paused".into()),
                ..MountLiveState::default()
            },
        ))
        .unwrap();
        assert_eq!(offline_root["mount_status"], "paused");
        assert_eq!(offline_root["items"]["dl.txt"]["state"], "pending");

        // Hydration snapshot read failure visibly surfaces mount_status == "error" even over "paused".
        outpost_drive_core::storage::test_support::delete_cache_tier(&storage).unwrap();
        assert!(cache.load_hydration_snapshot(&tree).is_err());
        let hyd_err: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "",
            Some(""),
            &[],
            MountLiveState {
                mount_status_override: Some("paused".into()),
                ..MountLiveState::default()
            },
        ))
        .unwrap();
        assert_eq!(hyd_err["mount_status"], "error");
    }
}
