//! POSIX `st_blocks` helpers for `outpost-drive-fuse` and re-exports of the OS-neutral
//! tree projection types from `outpost-drive-core::tree` (Tickets #1293, #1634 / ADR-0039).

use outpost_drive_core::content::{ContentCache, ItemHydrationState};
pub use outpost_drive_core::tree::{
    EffectiveSyncedItem, EffectiveTree, EffectiveTreeCache, EffectiveTreeSnapshot, RemoteBaseTree,
    TreeOverlay,
};

/// Canonical 512-byte unit for POSIX `st_blocks`.
pub const POSIX_STAT_BLOCK_BYTES: u64 = 512;

/// Computes accurate POSIX `st_blocks` (in 512-byte units) for a synced file.
///
/// - `online_only` (and unmaterialized `AvailableOfflinePending` with no local copy): **`0`**
///   so `du`, Dolphin, Nautilus, and Folio accurately see cloud-only files occupy zero disk blocks.
/// - Local staged `Pending Changes`, `Available Offline` materialized files, and fully
///   auto-cached files: `size_bytes.div_ceil(512)`.
pub fn compute_synced_st_blocks(
    item: &EffectiveSyncedItem,
    cache: &ContentCache,
    open_dirty_size: Option<u64>,
) -> u64 {
    if item.is_dir {
        return 0;
    }
    if let Some(dirty_len) = open_dirty_size {
        return bytes_to_stat_blocks(dirty_len);
    }
    if item.staged_payload_path.is_some() {
        return bytes_to_stat_blocks(item.size_bytes);
    }
    match cache.item_state(&item.id) {
        Ok(ItemHydrationState::OnlineOnly) | Ok(ItemHydrationState::AvailableOfflinePending) => 0,
        Ok(ItemHydrationState::Cached) | Ok(ItemHydrationState::AvailableOffline) => {
            bytes_to_stat_blocks(item.size_bytes)
        }
        Err(_) => 0,
    }
}

/// Converts a local byte count to POSIX 512-byte `st_blocks`.
pub const fn bytes_to_stat_blocks(bytes: u64) -> u64 {
    bytes.div_ceil(POSIX_STAT_BLOCK_BYTES)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use outpost_drive_core::adapter::LocalContentStore;
    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::{CacheConfig, ContentCache};
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig};
    use outpost_drive_core::storage::{AccountStorage, RemoteDriveItem, StorageRoots};

    use super::*;

    #[test]
    fn compute_synced_st_blocks_reports_zero_for_cloud_only_and_blocks_for_staged_or_dirty() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_st_blocks",
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
        ))
        .unwrap();
        let cache = ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default())
            .unwrap();
        let store = Arc::new(LocalContentStore::new(storage.paths().clone()));
        let offline =
            OfflineWriteEngine::new(client, Arc::clone(&storage), store, ReplayConfig::default());

        let remote_file = RemoteDriveItem {
            id: "drv_1".to_string(),
            parent_id: String::new(),
            name: "cloud.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 10_000,
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: "cloud.txt".to_string(),
            mime_type: Some("text/plain".to_string()),
            write_etag: Some("etag_1".to_string()),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        outpost_drive_core::storage::test_support::replace_remote_tree(&storage, &[remote_file], 1)
            .unwrap();

        let tree0 = EffectiveTree::load(&storage).unwrap();
        let cloud_item = tree0.find_child("", "cloud.txt").unwrap();
        assert_eq!(compute_synced_st_blocks(cloud_item, &cache, None), 0);
        assert_eq!(compute_synced_st_blocks(cloud_item, &cache, Some(1025)), 3);

        let folder_op = offline.queue_create_folder(None, "Notes").unwrap();
        let folder_id = folder_op.item_id.unwrap();
        offline
            .queue_create_file(Some(&folder_id), "draft.md", b"hello world")
            .unwrap();

        let tree1 = EffectiveTree::load(&storage).unwrap();
        let notes = tree1.find_child("", "Notes").unwrap();
        assert_eq!(compute_synced_st_blocks(notes, &cache, None), 0);
        let draft = tree1.find_child(&notes.id, "draft.md").unwrap();
        assert_eq!(compute_synced_st_blocks(draft, &cache, None), 1);
    }

    #[test]
    fn bytes_to_stat_blocks_rounds_up_512_byte_units() {
        assert_eq!(bytes_to_stat_blocks(0), 0);
        assert_eq!(bytes_to_stat_blocks(1), 1);
        assert_eq!(bytes_to_stat_blocks(512), 1);
        assert_eq!(bytes_to_stat_blocks(513), 2);
        assert_eq!(bytes_to_stat_blocks(4096), 8);
    }
}
