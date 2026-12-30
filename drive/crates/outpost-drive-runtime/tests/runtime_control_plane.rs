//! Pure-Rust integration tests for `DriveRuntime` control-plane methods:
//! offline/cache (`list_offline`, `set_available_offline`, `free_up_space`,
//! `cache_status`, `set_cache_limit` with live `ContentCache` eviction),
//! Sync Conflict & Share Link Trash-impact resolution (with real `OfflineWriteEngine`,
//! `HttpInstanceGateway`, and a loopback mock HTTP server), Share Link CRUD, and the
//! four-mode fail-closed `logout` matrix (Spec #1629 / Ticket #1642).
//!
//! Zero wall-clock sleeps: all timing uses `FakeClock`, `FakeFilesystemStats`,
//! `ManualTimer`, `Notify`, channels, and `oneshot` barriers.

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use outpost_drive_core::adapter::{ContentStore, LocalContentStore, TreeChangeBatch};
use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{
    AutoCacheCap, CacheCapSnapshot, CacheStatusSummary, ContentCache, EvictionReport,
    FreeUpSpaceReport, OfflineSyncReport, CACHE_BLOCK_SIZE,
};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::offline::{CONFLICT_REASON_NAME_COLLISION, STATE_CONFLICT};
use outpost_drive_core::projection::{
    FileHydrationVerdict, HydrationSnapshot, MountStatus, PathSyncState,
};
use outpost_drive_core::shares::ShareLinkLifecycle;
use outpost_drive_core::storage::{
    AccountStorage, AvailableOfflineMark, ConflictRecord, OfflineFileRecord, PendingChangeRecord,
    StorageRoots,
};
use outpost_drive_core::tree::EffectiveTree;
use outpost_drive_core::DriveError;
use outpost_drive_runtime::{
    load_runtime_config_file, save_runtime_config_file, update_runtime_config_file, BoxFuture,
    Clock, ConflictResolutionChoice, ConflictResolutionFailureKind, CreateShareInput,
    CredentialStore, DriveRuntime, FilesystemStats, FreeUpSpaceTarget, HttpInstanceGateway,
    HydrationStore, HydrationStoreContext, HydrationStoreFactory, InstanceGateway, LogoutOptions,
    OsMountPort, ResolveConflictRequest, Result, RuntimeConfig, RuntimeConfigStore, RuntimeError,
    RuntimeEvent, RuntimeTimer, ShareTarget, CONFLICT_KIND_TRASH_IMPACT_HOLD,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// File-backed [`RuntimeConfigStore`] preserving host-only sections (such as `[tray]`),
/// with optional write-failure injection and order-recording hook for tests.
struct RecordingFileConfigStore {
    path: PathBuf,
    fail_update: Mutex<Option<String>>,
    order_log: Arc<Mutex<Vec<&'static str>>>,
}

impl RecordingFileConfigStore {
    fn new(path: PathBuf, order_log: Arc<Mutex<Vec<&'static str>>>) -> Self {
        Self {
            path,
            fail_update: Mutex::new(None),
            order_log,
        }
    }

    fn set_fail_update(&self, err: Option<String>) {
        *self.fail_update.lock().unwrap() = err;
    }
}

impl RuntimeConfigStore for RecordingFileConfigStore {
    fn load(&self) -> Result<RuntimeConfig> {
        load_runtime_config_file(&self.path)
    }

    fn save(&self, config: &RuntimeConfig) -> Result<()> {
        save_runtime_config_file(&self.path, config)
    }

    fn update(
        &self,
        mutate: &mut dyn FnMut(&mut RuntimeConfig) -> Result<()>,
    ) -> Result<RuntimeConfig> {
        self.order_log.lock().unwrap().push("config_update");
        if let Some(msg) = self.fail_update.lock().unwrap().clone() {
            return Err(RuntimeError::Config(msg));
        }
        update_runtime_config_file(&self.path, mutate)
    }
}

/// Real `ContentCache`-backed [`HydrationStore`] for pure-Rust tests using injectable
/// [`FakeFilesystemStats`] and [`FakeClock`], recording `set_cap` call ordering.
struct RealContentCacheHydrationStore {
    cache: Arc<ContentCache>,
    content_store: Arc<dyn ContentStore>,
    order_log: Arc<Mutex<Vec<&'static str>>>,
}

impl HydrationStore for RealContentCacheHydrationStore {
    fn mark_available_offline(&self, item_id: &str) -> Result<AvailableOfflineMark> {
        Ok(self.cache.mark_available_offline(item_id)?)
    }

    fn mark_available_offline_by_path(&self, rel_path: &str) -> Result<AvailableOfflineMark> {
        Ok(self.cache.mark_available_offline_by_path(rel_path)?)
    }

    fn free_up_space_item(&self, item_id: &str) -> Result<FreeUpSpaceReport> {
        Ok(self.cache.free_up_space_item(item_id)?)
    }

    fn free_up_space_path(&self, rel_path: &str) -> Result<FreeUpSpaceReport> {
        Ok(self.cache.free_up_space_path(rel_path)?)
    }

    fn free_up_space_global(&self) -> Result<FreeUpSpaceReport> {
        Ok(self.cache.free_up_space_global()?)
    }

    fn reconcile_available_offline<'a>(
        &'a self,
        _access_token: &'a str,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async { Ok(OfflineSyncReport::default()) })
    }

    fn reconcile_after_tree_sync<'a>(
        &'a self,
        _access_token: &'a str,
        _batch: &'a TreeChangeBatch,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async { Ok(OfflineSyncReport::default()) })
    }

    fn sync_now<'a>(
        &'a self,
        _access_token: &'a str,
        _priority_path: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async { Ok(OfflineSyncReport::default()) })
    }

    fn cache_status(&self) -> Result<CacheStatusSummary> {
        Ok(self.cache.status_summary()?)
    }

    fn set_cap(&self, cap: AutoCacheCap) -> Result<(CacheCapSnapshot, EvictionReport)> {
        self.order_log.lock().unwrap().push("hydration_set_cap");
        Ok(self.cache.set_cap(cap)?)
    }

    fn evict_auto_cache(&self) -> Result<EvictionReport> {
        self.order_log.lock().unwrap().push("hydration_evict");
        Ok(self.cache.evict_auto_cache()?)
    }

    fn load_hydration_snapshot(&self, tree: &EffectiveTree) -> Result<HydrationSnapshot> {
        Ok(self.cache.load_hydration_snapshot(tree)?)
    }

    fn invalidate_hydration_snapshot(&self) {
        self.cache.invalidate_hydration_snapshot();
    }

    fn content_store(&self) -> Arc<dyn ContentStore> {
        Arc::clone(&self.content_store)
    }
}

struct RealContentCacheFactory {
    fs_stats: Arc<FakeFilesystemStats>,
    clock: Arc<FakeClock>,
    order_log: Arc<Mutex<Vec<&'static str>>>,
    caches: Mutex<Vec<Arc<ContentCache>>>,
}

impl RealContentCacheFactory {
    fn new(
        fs_stats: Arc<FakeFilesystemStats>,
        clock: Arc<FakeClock>,
        order_log: Arc<Mutex<Vec<&'static str>>>,
    ) -> Self {
        Self {
            fs_stats,
            clock,
            order_log,
            caches: Mutex::new(Vec::new()),
        }
    }

    fn last_cache(&self) -> Arc<ContentCache> {
        self.caches.lock().unwrap().last().cloned().unwrap()
    }
}

impl HydrationStoreFactory for RealContentCacheFactory {
    fn open(&self, ctx: &HydrationStoreContext) -> Result<Arc<dyn HydrationStore>> {
        let client =
            DriveHttpClient::new(DriveClientConfig::new(ctx.account_key.instance_url.clone()))?;
        let cache = Arc::new(ContentCache::with_providers(
            client,
            Arc::clone(&ctx.storage),
            ctx.cache_config,
            Arc::clone(&self.fs_stats) as Arc<dyn FilesystemStats>,
            Arc::clone(&self.clock) as Arc<dyn Clock>,
        )?);
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(ctx.storage.paths().clone()));
        self.caches.lock().unwrap().push(Arc::clone(&cache));
        Ok(Arc::new(RealContentCacheHydrationStore {
            cache,
            content_store,
            order_log: Arc::clone(&self.order_log),
        }))
    }
}

fn seed_config_with_tray(path: &Path, key: &AccountKey, mountpoint: &Path) {
    let raw = format!(
        r#"
instance_url = "{}"
user_id = "{}"
mountpoint = "{}"

[tray]
mode = "never"

[cache]
cap = {{ Percent = 20 }}
"#,
        key.instance_url,
        key.user_id,
        mountpoint.display()
    );
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, raw).unwrap();
}

#[tokio::test]
async fn offline_and_free_up_space_control_plane_validates_atomically_and_updates_projections() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_offline");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::apply_remote_batch(
        &storage,
        &[
            remote_folder("fld_docs", "", "Docs", "Docs"),
            remote_file("drv_a", "fld_docs", "a.txt", "Docs/a.txt", 128),
            remote_file("drv_b", "", "b.txt", "b.txt", 256),
        ],
        &[],
        10,
    )
    .unwrap();

    let clock = Arc::new(FakeClock::new(1_760_000_000));
    let fs_stats = Arc::new(FakeFilesystemStats::new(10 * 1024 * 1024 * 1024));
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path, order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    let _ = drain_events(&mut events);

    // Atomic validation: mixing a valid path with a missing path MUST fail without marking anything.
    let err = runtime
        .set_available_offline(&["Docs/a.txt".to_string(), "Docs/missing.txt".to_string()])
        .await
        .unwrap_err();
    assert!(matches!(err, RuntimeError::NotFound(_)));
    assert!(runtime.list_offline().await.unwrap().items.is_empty());

    // Outside-mount path rejected cleanly.
    let outside = runtime
        .set_available_offline(&["/etc/hosts".to_string()])
        .await
        .unwrap_err();
    assert!(matches!(outside, RuntimeError::InvalidArgument(_)));

    // Mark both a file (relative) and folder (absolute inside mount).
    let marked = runtime
        .set_available_offline(&[
            "b.txt".to_string(),
            mountpoint.join("Docs").display().to_string(),
        ])
        .await
        .unwrap();
    assert_eq!(marked.len(), 2);
    assert_eq!(marked[0].item_id, "drv_b");
    assert!(!marked[0].recursive);
    assert_eq!(marked[0].sync_state, PathSyncState::Downloading);
    assert_eq!(marked[1].item_id, "fld_docs");
    assert!(marked[1].recursive);

    // Hydrate `drv_b` and verify `list_offline` projects `AvailableOffline` sorted by rel_path.
    let store = hydration_factory.store_for(&key).unwrap();
    store.set_verdict("drv_b", FileHydrationVerdict::OFFLINE_HYDRATED);
    store.set_auto_cache_bytes(4096);
    store.set_available_offline_bytes(256);

    let list = runtime.list_offline().await.unwrap();
    assert_eq!(list.mountpoint, mountpoint);
    assert_eq!(list.items.len(), 2);
    assert_eq!(list.items[0].rel_path, "Docs");
    assert_eq!(list.items[0].sync_state, PathSyncState::Downloading);
    assert_eq!(list.items[1].rel_path, "b.txt");
    assert_eq!(list.items[1].sync_state, PathSyncState::AvailableOffline);

    // `cache_status` delegates to HydrationStore.
    let cs = runtime.cache_status().await.unwrap();
    assert_eq!(cs.auto_cache_bytes, 4096);
    assert_eq!(cs.available_offline_bytes, 256);
    assert_eq!(cs.offline_items_count, 2);

    // `free_up_space` global clears auto-cache while preserving Available Offline marks.
    let freed_global = runtime
        .free_up_space(FreeUpSpaceTarget::Global)
        .await
        .unwrap();
    assert_eq!(freed_global.freed_auto_cache_bytes, 4096);
    assert_eq!(runtime.list_offline().await.unwrap().items.len(), 2);

    // `free_up_space` by path and item ID.
    let outside_free = runtime
        .free_up_space(FreeUpSpaceTarget::Path("/outside/mount".to_string()))
        .await
        .unwrap_err();
    assert!(matches!(outside_free, RuntimeError::InvalidArgument(_)));
    runtime
        .free_up_space(FreeUpSpaceTarget::Path("b.txt".to_string()))
        .await
        .unwrap();
    runtime
        .free_up_space(FreeUpSpaceTarget::ItemId("fld_docs".to_string()))
        .await
        .unwrap();

    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::PathStatusChanged { .. })));
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::StatusChanged { .. })));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn set_cache_limit_persists_config_before_evict_and_subsequent_evictions_preserve_offline_and_pending(
) {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_cache");
    let blk = CACHE_BLOCK_SIZE;

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::apply_remote_batch(
        &storage,
        &[
            remote_file("drv_1", "", "one.bin", "one.bin", blk as i64),
            remote_file("drv_2", "", "two.bin", "two.bin", blk as i64),
            remote_file("drv_3", "", "three.bin", "three.bin", blk as i64),
            remote_file("drv_4", "", "four.bin", "four.bin", blk as i64),
            remote_file("drv_off", "", "offline.bin", "offline.bin", blk as i64),
        ],
        &[],
        1,
    )
    .unwrap();

    // Seed 3 disposable auto-cache blocks, 1 durable Available Offline file, and 1 staged Pending Change.
    let local_store = LocalContentStore::new(storage.paths().clone());
    for (idx, id) in ["drv_1", "drv_2", "drv_3"].iter().enumerate() {
        local_store
            .write_block_bytes(id, 0, &vec![b'a'; blk as usize])
            .unwrap();
        outpost_drive_core::storage::test_support::upsert_cached_block(
            &storage,
            id,
            0,
            blk,
            1_000 + idx as i64,
        )
        .unwrap();
    }
    let off_path = storage.paths().offline_file_path("drv_off").unwrap();
    fs::create_dir_all(off_path.parent().unwrap()).unwrap();
    fs::write(&off_path, vec![b'o'; blk as usize]).unwrap();
    outpost_drive_core::storage::test_support::upsert_offline_file(
        &storage,
        &OfflineFileRecord {
            item_id: "drv_off".to_string(),
            size_bytes: blk,
            write_etag: Some("etag-drv_off".to_string()),
            content_sha256: Some("sha-drv_off".to_string()),
            modified_at: Some("2026-01-01T00:00:00Z".to_string()),
            synced_at: 1_000,
        },
    )
    .unwrap();
    outpost_drive_core::storage::test_support::set_available_offline_mark(
        &storage,
        &AvailableOfflineMark {
            item_id: "drv_off".to_string(),
            recursive: false,
            marked_at: 1_000,
            synced_write_etag: Some("etag-drv_off".to_string()),
            synced_content_sha256: Some("sha-drv_off".to_string()),
        },
    )
    .unwrap();
    let staged_rel = "staged/pch_live.bin";
    let staged_abs = storage
        .paths()
        .resolve_durable_relative_path(staged_rel)
        .unwrap();
    fs::create_dir_all(staged_abs.parent().unwrap()).unwrap();
    fs::write(&staged_abs, b"important unsaved pending payload").unwrap();
    outpost_drive_core::storage::test_support::upsert_pending_change(
        &storage,
        &PendingChangeRecord {
            id: "pch_live".to_string(),
            item_id: Some("drv_off".to_string()),
            parent_id: None,
            op: "edit".to_string(),
            payload_path: Some(staged_rel.to_string()),
            expected_write_etag: Some("etag-drv_off".to_string()),
            idempotency_key: Some("idem-1".to_string()),
            created_at: 1_000,
            state: "queued".to_string(),
            last_error: None,
            seq: 1,
            name: Some("offline.bin".to_string()),
            destination_parent_id: None,
            local_path: Some("offline.bin".to_string()),
            local_sha256: Some("sha-new".to_string()),
            local_size_bytes: Some(33),
            depends_on: Vec::new(),
            tus_upload_id: None,
            tus_offset: 0,
            conflict_id: None,
            active_job_id: None,
            base_content_sha256: None,
            path_etag_recovered: false,
            trash_impact_confirmed: false,
        },
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::new(1_010));
    let fs_stats = Arc::new(FakeFilesystemStats::new(10 * 1024 * 1024 * 1024));
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let hydration_factory = Arc::new(RealContentCacheFactory::new(
        Arc::clone(&fs_stats),
        Arc::clone(&clock),
        Arc::clone(&order_log),
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let cfg_store = Arc::new(RecordingFileConfigStore::new(
        cfg_path.clone(),
        Arc::clone(&order_log),
    ));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let cache = hydration_factory.last_cache();
    assert_eq!(cache.auto_cache_bytes().unwrap(), blk * 3);

    // Invalid cap MUST fail before touching config or live ContentCache.
    order_log.lock().unwrap().clear();
    let invalid = runtime.set_cache_limit(AutoCacheCap::Percent(101)).await;
    assert!(matches!(
        invalid,
        Err(RuntimeError::Core(DriveError::InvalidConfig(_)))
    ));
    assert!(order_log.lock().unwrap().is_empty());
    assert_eq!(cache.auto_cache_bytes().unwrap(), blk * 3);

    // If config persistence fails, HydrationStore::set_cap MUST NOT be called (fail closed).
    cfg_store.set_fail_update(Some("disk read-only".to_string()));
    let cfg_err = runtime
        .set_cache_limit(AutoCacheCap::FixedBytes(blk))
        .await
        .unwrap_err();
    assert!(matches!(cfg_err, RuntimeError::Config(_)));
    assert_eq!(*order_log.lock().unwrap(), vec!["config_update"]);
    assert_eq!(cache.config().cap, AutoCacheCap::Percent(20));
    assert_eq!(cache.auto_cache_bytes().unwrap(), blk * 3);

    // Successful `set_cache_limit` persists config BEFORE calling `HydrationStore::set_cap()`,
    // preserves `[tray]`, and immediately trims auto-cache to 1 block (256 KiB).
    cfg_store.set_fail_update(None);
    order_log.lock().unwrap().clear();
    let status = runtime
        .set_cache_limit(AutoCacheCap::FixedBytes(blk))
        .await
        .unwrap();
    assert_eq!(
        *order_log.lock().unwrap(),
        vec!["config_update", "hydration_set_cap"]
    );
    assert_eq!(status.configured_cap, AutoCacheCap::FixedBytes(blk));
    assert_eq!(status.effective_cap_bytes, blk);
    assert_eq!(status.auto_cache_bytes, blk);
    assert_eq!(status.available_offline_bytes, blk);
    assert_eq!(cache.config().cap, AutoCacheCap::FixedBytes(blk));
    assert!(cache.cached_block_indices("drv_1").unwrap().is_empty());
    assert!(cache.cached_block_indices("drv_2").unwrap().is_empty());
    assert_eq!(cache.cached_block_indices("drv_3").unwrap(), vec![0]);
    assert!(off_path.is_file());
    assert!(staged_abs.is_file());

    // Host-only `[tray]` section remains untouched on disk and new cap is persisted.
    let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
    assert!(raw_cfg.contains("[tray]"));
    assert!(raw_cfg.contains("mode = \"never\""));
    assert_eq!(
        load_runtime_config_file(&cfg_path).unwrap().cache.cap,
        AutoCacheCap::FixedBytes(blk)
    );

    // Add another auto-cache block and run a subsequent background eviction via the live
    // ContentCache (proving the live cap persists across later background sweeps, while
    // continuing to preserve Available Offline files and staged Pending Changes).
    local_store
        .write_block_bytes("drv_4", 0, &vec![b'b'; blk as usize])
        .unwrap();
    outpost_drive_core::storage::test_support::upsert_cached_block(
        cache.storage(),
        "drv_4",
        0,
        blk,
        2_000,
    )
    .unwrap();
    assert_eq!(cache.auto_cache_bytes().unwrap(), blk * 2);

    let bg_evict = cache.evict_auto_cache().unwrap();
    assert_eq!(bg_evict.evicted_blocks, 1);
    assert_eq!(bg_evict.remaining_auto_cache_bytes, blk);
    assert!(cache.cached_block_indices("drv_3").unwrap().is_empty());
    assert_eq!(cache.cached_block_indices("drv_4").unwrap(), vec![0]);
    assert!(off_path.is_file());
    assert!(staged_abs.is_file());

    // Also verify `free_up_space` on `drv_off` fails closed with `FreeUpSpaceBlocked`
    // because a Pending Change exists on `drv_off`.
    let blocked = runtime
        .free_up_space(FreeUpSpaceTarget::ItemId("drv_off".to_string()))
        .await
        .unwrap_err();
    assert_eq!(blocked.code(), "blocked_by_pending_changes");

    runtime.shutdown().await.unwrap();
}

struct ConflictMockState {
    reconflict_edit_uploads: AtomicBool,
    trash_post_calls: AtomicUsize,
    trashed_bodies: Mutex<Vec<String>>,
}

async fn spawn_conflict_mock_server(
    state: Arc<ConflictMockState>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let header_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                let content_len: usize = header_str
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_len {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let body_str = String::from_utf8_lossy(
                    &raw[header_end..raw.len().min(header_end + content_len)],
                )
                .into_owned();
                let first_line = header_str.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let (status, content_type, resp_body) = match (method, path) {
                    ("GET", p) if p.starts_with("/api/v1/sync/changes") => (
                        "200 OK",
                        "application/json",
                        r#"{"items":[],"latest_seq":10,"has_more":false}"#.to_string(),
                    ),
                    ("GET", p) if p.starts_with("/api/v1/events") => {
                        // Keep SSE idle without closing so background supervisor stays quiet.
                        let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Outpost-Latest-Seq: 10\r\n\r\n";
                        let _ = socket.write_all(hdr.as_bytes()).await;
                        std::future::pending::<()>().await;
                        return;
                    }
                    ("POST", "/api/v1/drive/items/folders") => (
                        "201 Created",
                        "application/json",
                        r#"{"id":"fld_created","parent_id":"","name":"FreshDir","path":"FreshDir","kind":"folder","size_bytes":0,"write_etag":"etag-f1","modified_at":"2026-01-01T00:00:00Z"}"#.to_string(),
                    ),
                    ("POST", "/api/v1/drive/trash/impact") => {
                        let count = if body_str.contains("drv_collide") {
                            3
                        } else {
                            2
                        };
                        (
                            "200 OK",
                            "application/json",
                            format!(r#"{{"active_share_count":{count},"affected_item_count":1}}"#),
                        )
                    }
                    ("POST", "/api/v1/drive/trash") => {
                        st.trash_post_calls.fetch_add(1, Ordering::SeqCst);
                        st.trashed_bodies.lock().unwrap().push(body_str);
                        ("200 OK", "application/json", r#"{"ok":true}"#.to_string())
                    }
                    ("POST", p) if p.starts_with("/api/v1/drive/items/upload") => {
                        if st.reconflict_edit_uploads.load(Ordering::SeqCst) {
                            (
                                "412 Precondition Failed",
                                "application/json",
                                r#"{"code":"version_conflict","detail":"etag mismatch","current_write_etag":"etag-server-v3"}"#.to_string(),
                            )
                        } else {
                            (
                                "200 OK",
                                "application/json",
                                r#"{"id":"drv_edit","parent_id":"","name":"notes.txt","path":"notes.txt","kind":"file","size_bytes":12,"write_etag":"etag-server-v4","content_sha256":"sha-v4","modified_at":"2026-01-02T00:00:00Z"}"#.to_string(),
                            )
                        }
                    }
                    ("GET", p) if p.starts_with("/api/v1/drive/items/drv_edit/download") => (
                        "200 OK",
                        "application/octet-stream",
                        "server copy v3".to_string(),
                    ),
                    ("GET", p) if p.starts_with("/api/v1/drive/items/drv_collide") => (
                        "200 OK",
                        "application/json",
                        r#"{"id":"drv_collide","parent_id":"","name":"Specs","path":"Specs","kind":"file","size_bytes":30,"write_etag":"etag-collide","content_sha256":"sha-collide","modified_at":"2026-01-01T00:00:00Z"}"#.to_string(),
                    ),
                    ("GET", p) if p.starts_with("/api/v1/drive/items/drv_edit") => (
                        "200 OK",
                        "application/json",
                        r#"{"id":"drv_edit","parent_id":"","name":"notes.txt","path":"notes.txt","kind":"file","size_bytes":14,"write_etag":"etag-server-v3","content_sha256":"sha-server-v3","modified_at":"2026-01-02T00:00:00Z"}"#.to_string(),
                    ),
                    _ => (
                        "404 Not Found",
                        "application/json",
                        format!(r#"{{"code":"not_found","detail":"unmocked {method} {path}"}}"#),
                    ),
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), handle)
}

#[tokio::test]
async fn real_offline_engine_conflicts_trash_impact_reconflict_bulk_and_events() {
    let mock_state = Arc::new(ConflictMockState {
        reconflict_edit_uploads: AtomicBool::new(true),
        trash_post_calls: AtomicUsize::new(0),
        trashed_bodies: Mutex::new(Vec::new()),
    });
    let (base_url, server_handle) = spawn_conflict_mock_server(Arc::clone(&mock_state)).await;

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = AccountKey::new(InstanceUrl::parse(&base_url).unwrap(), "usr_conflict").unwrap();

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_file("drv_edit", "", "notes.txt", "notes.txt", 10),
            remote_file("drv_shared", "", "shared.pdf", "shared.pdf", 20),
            remote_file("drv_shared2", "", "shared2.pdf", "shared2.pdf", 20),
            remote_file("drv_collide", "", "Specs", "Specs", 30),
        ],
        10,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::new(1_760_000_100));
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_http", "ref_http"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::new(HttpInstanceGateway::default()) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    // Pause before starting so background replay does not race our controlled `sync_now`.
    runtime.start().await.unwrap();
    runtime.pause().await.unwrap();
    let mut events = runtime.subscribe();

    let engine = runtime.active_offline_engine().unwrap();
    let tree_cache = runtime.active_tree_cache().unwrap();
    let storage = AccountStorage::open(&roots, &key).unwrap();

    // Queue 1 succeeding folder create (for SyncProgress), 1 conflicting edit (412),
    // and 2 shared-file trashes (trash impact hold).
    engine.queue_create_folder(None, "FreshDir").unwrap();
    engine
        .queue_edit_file("drv_edit", b"local edit v2")
        .unwrap();
    engine.queue_trash("drv_shared").unwrap();
    engine.queue_trash("drv_shared2").unwrap();

    runtime.resume().await.unwrap();
    let _ = drain_events(&mut events);
    let _ = runtime.sync_now(None).await.unwrap();

    // Verify `ConflictDetected` and `SyncProgress` events were emitted!
    let sync_events = drain_events(&mut events);
    let detected_reasons: Vec<String> = sync_events
        .iter()
        .filter_map(|ev| match ev {
            RuntimeEvent::ConflictDetected { reason, .. } => Some(reason.clone()),
            _ => None,
        })
        .collect();
    assert!(
        detected_reasons.iter().any(|r| r == "version_conflict"),
        "expected version_conflict ConflictDetected, got {detected_reasons:?}"
    );
    assert!(
        detected_reasons
            .iter()
            .any(|r| r == "trash_share_link_impact"),
        "expected trash_share_link_impact ConflictDetected, got {detected_reasons:?}"
    );
    assert!(
        sync_events
            .iter()
            .any(|ev| matches!(ev, RuntimeEvent::SyncProgress { completed_items, .. } if *completed_items >= 1)),
        "expected SyncProgress for completed FreshDir op, got {sync_events:?}"
    );

    // Inspect `list_conflicts()` summaries.
    let conflicts = runtime.list_conflicts().await.unwrap();
    assert_eq!(conflicts.len(), 3);
    let edit_conflict = conflicts
        .iter()
        .find(|c| c.item_id == "drv_edit")
        .unwrap()
        .clone();
    assert_eq!(edit_conflict.kind(), "version_conflict");
    assert!(!edit_conflict.is_trash_impact_hold());
    assert!(edit_conflict.server_copy_abs_path.is_some());

    let trash_c1 = conflicts
        .iter()
        .find(|c| c.item_id == "drv_shared")
        .unwrap()
        .clone();
    let trash_c2 = conflicts
        .iter()
        .find(|c| c.item_id == "drv_shared2")
        .unwrap()
        .clone();
    assert_eq!(trash_c1.kind(), CONFLICT_KIND_TRASH_IMPACT_HOLD);
    assert!(trash_c1.is_trash_impact_hold());
    assert_eq!(trash_c1.active_share_count, Some(2));

    // Strategy compatibility validation MUST reject mismatched single resolutions.
    let mismatch_trash = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            trash_c1.id.clone(),
            ConflictResolutionChoice::KeepMine,
        ))
        .await
        .unwrap_err();
    assert!(matches!(mismatch_trash, RuntimeError::InvalidArgument(_)));

    let mismatch_edit = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            edit_conflict.id.clone(),
            ConflictResolutionChoice::ConfirmTrashRevokeShares,
        ))
        .await
        .unwrap_err();
    assert!(matches!(mismatch_edit, RuntimeError::InvalidArgument(_)));

    let not_found = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            "cnf_does_not_exist",
            ConflictResolutionChoice::KeepServer,
        ))
        .await
        .unwrap_err();
    assert!(matches!(not_found, RuntimeError::NotFound(_)));

    // 1. Re-conflict surfacing: KeepMine while server still returns 412 MUST report
    //    `resolved_count == 0` with `ConflictResolutionFailureKind::Reconflicted`.
    let gen_before = tree_cache.invalidation_generation();
    let reconf = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            edit_conflict.id.clone(),
            ConflictResolutionChoice::KeepMine,
        ))
        .await
        .unwrap();
    assert_eq!(reconf.resolved_count, 0);
    assert_eq!(reconf.failed.len(), 1);
    let refreshed_edit_id = match &reconf.failed[0].kind {
        ConflictResolutionFailureKind::Reconflicted {
            refreshed_conflict_id,
        } => refreshed_conflict_id.clone(),
        other => panic!("expected Reconflicted, got {other:?}"),
    };
    assert!(tree_cache.invalidation_generation() > gen_before);
    let reconf_events = drain_events(&mut events);
    assert!(reconf_events.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::ConflictDetected { conflict_id, .. } if conflict_id == &refreshed_edit_id
    )));

    // 2. HeldTrashImpact surfacing during KeepMine on a folder-create name collision where
    //    the colliding server item (`drv_collide`) has 3 active Share Links!
    outpost_drive_core::storage::test_support::upsert_pending_change(
        &storage,
        &PendingChangeRecord {
            id: "pch_folder_collide".to_string(),
            item_id: Some("local_fld_specs".to_string()),
            parent_id: None,
            op: "create_folder".to_string(),
            payload_path: None,
            expected_write_etag: None,
            idempotency_key: Some("idem-folder-collide".to_string()),
            created_at: 1_760_000_110,
            state: STATE_CONFLICT.to_string(),
            last_error: None,
            seq: 99,
            name: Some("Specs".to_string()),
            destination_parent_id: None,
            local_path: Some("Specs".to_string()),
            local_sha256: None,
            local_size_bytes: None,
            depends_on: Vec::new(),
            tus_upload_id: None,
            tus_offset: 0,
            conflict_id: Some("cnf_folder_collide".to_string()),
            active_job_id: None,
            base_content_sha256: None,
            path_etag_recovered: false,
            trash_impact_confirmed: false,
        },
    )
    .unwrap();
    outpost_drive_core::storage::test_support::upsert_conflict(
        &storage,
        &ConflictRecord {
            id: "cnf_folder_collide".to_string(),
            item_id: "local_fld_specs".to_string(),
            local_path: "Specs".to_string(),
            server_copy_path: None,
            local_modified_at: Some(1_760_000_110),
            server_modified_at: None,
            server_write_etag: None,
            server_content_sha256: None,
            server_device_name: None,
            server_source: None,
            reason: CONFLICT_REASON_NAME_COLLISION.to_string(),
            created_at: 1_760_000_110,
            pending_change_id: Some("pch_folder_collide".to_string()),
            local_copy_path: None,
            local_sha256: None,
            active_share_count: 0,
            affected_item_count: 0,
            server_item_id: Some("drv_collide".to_string()),
            server_parent_id: None,
            server_name: Some("Specs".to_string()),
        },
    )
    .unwrap();

    let held_res = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            "cnf_folder_collide",
            ConflictResolutionChoice::KeepMine,
        ))
        .await
        .unwrap();
    assert_eq!(held_res.resolved_count, 0);
    assert_eq!(held_res.failed.len(), 1);
    let hold_from_keep_mine_id = match &held_res.failed[0].kind {
        ConflictResolutionFailureKind::HeldTrashImpact {
            hold_conflict_id,
            active_share_count,
        } => {
            assert_eq!(*active_share_count, 3);
            hold_conflict_id.clone()
        }
        other => panic!("expected HeldTrashImpact, got {other:?}"),
    };

    // 3. Real HTTP `ConfirmTrashRevokeShares` on `trash_c1` -> posts to `/api/v1/drive/trash`
    //    and emits `ConflictResolved` + `StatusChanged`.
    let _ = drain_events(&mut events);
    let gen_before_trash = tree_cache.invalidation_generation();
    let confirm_res = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            trash_c1.id.clone(),
            ConflictResolutionChoice::ConfirmTrashRevokeShares,
        ))
        .await
        .unwrap();
    assert_eq!(confirm_res.resolved_count, 1);
    assert_eq!(confirm_res.resolved_ids, vec![trash_c1.id.clone()]);
    assert!(confirm_res.failed.is_empty());
    assert_eq!(mock_state.trash_post_calls.load(Ordering::SeqCst), 1);
    assert!(mock_state.trashed_bodies.lock().unwrap()[0].contains("drv_shared"));
    assert!(tree_cache.invalidation_generation() > gen_before_trash);
    let trash_events = drain_events(&mut events);
    assert!(trash_events.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::ConflictResolved { conflict_ids, .. } if conflict_ids == &vec![trash_c1.id.clone()]
    )));
    assert!(trash_events
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::StatusChanged { .. })));

    // 4. Bulk resolution (`All` with `CancelTrashKeepFile`): resolves remaining Trash holds
    //    (`trash_c2` and `hold_from_keep_mine_id`) while reporting `StrategyMismatch` for
    //    the non-trash conflicts (`refreshed_edit_id` and `cnf_folder_collide`) without aborting!
    let bulk_trash = runtime
        .resolve_conflict(ResolveConflictRequest::all(
            ConflictResolutionChoice::CancelTrashKeepFile,
        ))
        .await
        .unwrap();
    assert_eq!(bulk_trash.resolved_count, 2);
    assert!(bulk_trash.resolved_ids.contains(&trash_c2.id));
    assert!(bulk_trash.resolved_ids.contains(&hold_from_keep_mine_id));
    assert_eq!(bulk_trash.failed.len(), 2);
    assert!(bulk_trash
        .failed
        .iter()
        .all(|f| f.kind == ConflictResolutionFailureKind::StrategyMismatch));
    let failed_ids: Vec<&str> = bulk_trash
        .failed
        .iter()
        .map(|f| f.conflict_id.as_str())
        .collect();
    assert!(failed_ids.contains(&refreshed_edit_id.as_str()));
    assert!(failed_ids.contains(&"cnf_folder_collide"));
    assert_eq!(bulk_trash.remaining_conflicts_count, 2);

    // 5. Resolve `cnf_folder_collide` with `KeepServer` and `refreshed_edit_id` with `KeepMine`
    //    now that server accepts the upload.
    let keep_server_res = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            "cnf_folder_collide",
            ConflictResolutionChoice::KeepServer,
        ))
        .await
        .unwrap();
    assert_eq!(keep_server_res.resolved_count, 1);
    assert_eq!(keep_server_res.remaining_conflicts_count, 1);

    mock_state
        .reconflict_edit_uploads
        .store(false, Ordering::SeqCst);
    let final_res = runtime
        .resolve_conflict(ResolveConflictRequest::single(
            refreshed_edit_id.clone(),
            ConflictResolutionChoice::KeepMine,
        ))
        .await
        .unwrap();
    assert_eq!(final_res.resolved_count, 1);
    assert_eq!(final_res.remaining_conflicts_count, 0);
    assert!(runtime.list_conflicts().await.unwrap().is_empty());

    runtime.shutdown().await.unwrap();
    server_handle.abort();
}

#[tokio::test]
async fn share_link_crud_resolves_paths_redacts_passwords_and_delegates_through_gateway() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_shares");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_folder("fld_team", "", "Team", "Team"),
            remote_file("drv_deck", "fld_team", "deck.pdf", "Team/deck.pdf", 512),
        ],
        5,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_shr", "ref_shr"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();

    // Verify Debug output redacts password secrets.
    let secret_input = CreateShareInput {
        target: ShareTarget::Path(mountpoint.join("Team/deck.pdf").display().to_string()),
        label: Some("Board Deck".to_string()),
        expires_at: Some("2027-01-01T00:00:00Z".to_string()),
        password: Some("super-secret-passphrase".to_string()),
    };
    let dbg = format!("{secret_input:?}");
    assert!(!dbg.contains("super-secret-passphrase"));
    assert!(dbg.contains("REDACTED"));

    // Reject outside-mount path, missing Drive item, and empty IDs cleanly.
    assert!(matches!(
        runtime
            .create_share(CreateShareInput::for_path("/outside/file.txt"))
            .await
            .unwrap_err(),
        RuntimeError::InvalidArgument(_)
    ));
    assert!(matches!(
        runtime
            .create_share(CreateShareInput::for_path("Team/missing.pdf"))
            .await
            .unwrap_err(),
        RuntimeError::NotFound(_)
    ));
    assert!(matches!(
        runtime
            .create_share(CreateShareInput::for_item_id("   "))
            .await
            .unwrap_err(),
        RuntimeError::InvalidArgument(_)
    ));
    assert!(matches!(
        runtime.revoke_share("   ").await.unwrap_err(),
        RuntimeError::InvalidArgument(_)
    ));

    // Create by mount path (resolves to `drv_deck`).
    let created_by_path = runtime.create_share(secret_input).await.unwrap();
    assert_eq!(created_by_path.share.item_id, "drv_deck");
    assert_eq!(created_by_path.share.label, "Board Deck");
    assert!(created_by_path.share.password_protected);
    assert_eq!(
        created_by_path.copyable_url.as_deref(),
        Some("http://127.0.0.1:18080/s/shr_1")
    );

    // Create by explicit ItemId.
    let created_by_id = runtime
        .create_share(CreateShareInput::for_item_id("fld_team").with_label("Team Folder"))
        .await
        .unwrap();
    assert_eq!(created_by_id.share.item_id, "fld_team");

    // List current shares returns both.
    let current = runtime
        .list_shares(ShareLinkLifecycle::Current)
        .await
        .unwrap();
    assert_eq!(current.len(), 2);
    assert!(runtime
        .list_shares(ShareLinkLifecycle::Archived)
        .await
        .unwrap()
        .is_empty());

    // Revoke one share and verify Current vs. Archived views + NotFound on unknown ID.
    runtime
        .revoke_share(&created_by_path.share.id)
        .await
        .unwrap();
    assert_eq!(
        runtime
            .list_shares(ShareLinkLifecycle::Current)
            .await
            .unwrap()
            .len(),
        1
    );
    let archived = runtime
        .list_shares(ShareLinkLifecycle::Archived)
        .await
        .unwrap();
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].id, created_by_path.share.id);

    assert!(matches!(
        runtime.revoke_share("shr_unknown").await.unwrap_err(),
        RuntimeError::NotFound(_)
    ));

    runtime.shutdown().await.unwrap();
}

fn stage_pending_file_edit(
    storage: &AccountStorage,
    id: &str,
    seq: i64,
    item_id: &str,
    rel_path: &str,
    body: Option<&[u8]>,
) {
    let payload_rel = format!("staged/{id}.bin");
    if let Some(bytes) = body {
        let abs = storage
            .paths()
            .resolve_durable_relative_path(&payload_rel)
            .unwrap();
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(&abs, bytes).unwrap();
    }
    outpost_drive_core::storage::test_support::upsert_pending_change(
        storage,
        &PendingChangeRecord {
            id: id.to_string(),
            item_id: Some(item_id.to_string()),
            parent_id: None,
            op: "edit".to_string(),
            payload_path: Some(payload_rel),
            expected_write_etag: Some(format!("etag-{item_id}")),
            idempotency_key: Some(format!("idem-{id}")),
            created_at: 1_760_000_000 + seq,
            state: "queued".to_string(),
            last_error: None,
            seq,
            name: Some(rel_path.rsplit('/').next().unwrap_or(rel_path).to_string()),
            destination_parent_id: None,
            local_path: Some(rel_path.to_string()),
            local_sha256: Some(format!("sha-{id}")),
            local_size_bytes: body.map(|b| b.len() as u64),
            depends_on: Vec::new(),
            tus_upload_id: None,
            tus_offset: 0,
            conflict_id: None,
            active_job_id: None,
            base_content_sha256: None,
            path_etag_recovered: false,
            trash_impact_confirmed: false,
        },
    )
    .unwrap();
}

#[tokio::test]
async fn logout_mode_a_no_flags_blocks_pre_and_post_unmount_remounting_on_late_edits_then_signs_out(
) {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_a");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "draft.md", "draft.md", 10)],
        1,
    )
    .unwrap();
    stage_pending_file_edit(&storage, "pch_1", 1, "drv_1", "draft.md", Some(b"unsaved"));

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_a", "ref_a"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let mut events = runtime.subscribe();

    // Combining --export-unsaved and --discard MUST be rejected before unmounting.
    let conflict_flags = runtime
        .logout(LogoutOptions {
            export_unsaved_dir: Some(tmp.path().join("backup")),
            discard: true,
        })
        .await
        .unwrap_err();
    assert!(matches!(conflict_flags, RuntimeError::InvalidArgument(_)));
    assert!(runtime.is_mounted());

    // Pre-unmount unsaved work blocks without unmounting or wiping.
    let blocked_pre = runtime.logout(LogoutOptions::default()).await.unwrap_err();
    assert_eq!(blocked_pre.code(), "unsaved_changes");
    assert!(runtime.is_mounted());
    assert_eq!(mount_port.mount_calls(), 1);
    assert!(creds.load(&key).unwrap().is_some());

    // Clear pre-existing pending change, but inject a late edit DURING unmount!
    outpost_drive_core::storage::test_support::delete_pending_change(&storage, "pch_1").unwrap();
    let roots_hook = roots.clone();
    let key_hook = key.clone();
    mount_port.last_session().unwrap().on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook, &key_hook).unwrap();
        stage_pending_file_edit(&s, "pch_late", 2, "drv_1", "draft.md", Some(b"late write"));
    });

    let blocked_late = runtime.logout(LogoutOptions::default()).await.unwrap_err();
    assert_eq!(blocked_late.code(), "unsaved_changes");
    assert!(
        runtime.is_mounted(),
        "mode (a) MUST remount cleanly when unsaved work appears before unmount completes"
    );
    assert_eq!(mount_port.mount_calls(), 2);
    assert!(creds.load(&key).unwrap().is_some());

    // Clear late edit -> clean sign-out succeeds, revokes refresh token, wipes storage,
    // preserves [tray], and resets runtime to SignedOut.
    outpost_drive_core::storage::test_support::delete_pending_change(&storage, "pch_late").unwrap();
    drop(storage);
    let _ = drain_events(&mut events);

    let out = runtime.logout(LogoutOptions::default()).await.unwrap();
    assert!(out.signed_out);
    assert!(out.unmounted);
    assert!(out.token_revoked);
    assert_eq!(out.exported_files, 0);
    assert_eq!(out.discarded_pending_changes, 0);
    assert_eq!(out.discarded_conflicts, 0);
    assert!(!runtime.is_mounted());
    assert!(creds.load(&key).unwrap().is_none());
    assert_eq!(
        gateway.session_for(&key).unwrap().revoked_tokens(),
        vec!["ref_a".to_string()]
    );
    assert!(!roots.account_paths(&key).data_dir.exists());
    assert!(!roots.account_paths(&key).cache_dir.exists());

    let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
    assert!(raw_cfg.contains("[tray]"));
    assert!(raw_cfg.contains("mode = \"never\""));
    assert!(!raw_cfg.contains("usr_logout_a"));

    let st = runtime.status().await;
    assert_eq!(st.sync.state, MountStatus::SignedOut);
    assert!(!st.account.signed_in);
    let evs = drain_events(&mut events);
    assert!(evs
        .iter()
        .any(|e| matches!(e, RuntimeEvent::MountChanged { mounted: false, .. })));
    assert!(evs.iter().any(|e| matches!(
        e,
        RuntimeEvent::StatusChanged {
            state: MountStatus::SignedOut,
            mounted: false,
            ..
        }
    )));

    // Calling logout again when already signed out returns NotSignedIn.
    assert!(matches!(
        runtime.logout(LogoutOptions::default()).await.unwrap_err(),
        RuntimeError::NotSignedIn(_)
    ));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn logout_mode_b_export_unsaved_validates_symlinks_remounts_on_post_export_fail_and_reexports_late_edits(
) {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_b");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_file("drv_1", "", "Notes/first.md", "Notes/first.md", 10),
            remote_file("drv_2", "", "Notes/late.md", "Notes/late.md", 10),
        ],
        1,
    )
    .unwrap();
    stage_pending_file_edit(
        &storage,
        "pch_1",
        1,
        "drv_1",
        "Notes/first.md",
        Some(b"first draft"),
    );

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_b", "ref_b"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();

    // Reject inside-mount and symlinked export targets BEFORE unmounting.
    let inside_err = runtime
        .logout(LogoutOptions {
            export_unsaved_dir: Some(mountpoint.join("backup")),
            discard: false,
        })
        .await
        .unwrap_err();
    assert!(matches!(inside_err, RuntimeError::InvalidArgument(_)));
    assert!(runtime.is_mounted());

    #[cfg(unix)]
    {
        let real_target = tmp.path().join("real_target");
        fs::create_dir_all(&real_target).unwrap();
        let sym_target = tmp.path().join("symlink_backup");
        std::os::unix::fs::symlink(&real_target, &sym_target).unwrap();
        let sym_err = runtime
            .logout(LogoutOptions {
                export_unsaved_dir: Some(sym_target),
                discard: false,
            })
            .await
            .unwrap_err();
        assert!(matches!(sym_err, RuntimeError::InvalidArgument(_)));
        assert!(runtime.is_mounted());
    }

    // Inject a broken late edit (missing staged payload) during unmount -> post-unmount
    // fingerprint changes -> second export fails -> MUST remount & preserve account!
    let backup_fail_dir = tmp.path().join("backup_fail");
    let roots_hook = roots.clone();
    let key_hook = key.clone();
    mount_port.last_session().unwrap().on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook, &key_hook).unwrap();
        stage_pending_file_edit(&s, "pch_broken", 2, "drv_2", "Notes/late.md", None);
    });
    let fail_export = runtime
        .logout(LogoutOptions {
            export_unsaved_dir: Some(backup_fail_dir),
            discard: false,
        })
        .await
        .unwrap_err();
    assert_eq!(fail_export.code(), "export_failed");
    assert!(
        runtime.is_mounted(),
        "post-unmount export failure MUST remount drive and abort wipe"
    );
    assert!(creds.load(&key).unwrap().is_some());
    assert!(roots.account_paths(&key).data_dir.exists());

    // Remove the broken pending op and inject a valid late edit during unmount ->
    // second post-unmount export captures the new file, enforces 0700/0600, revokes & wipes!
    outpost_drive_core::storage::test_support::delete_pending_change(&storage, "pch_broken")
        .unwrap();
    drop(storage);

    let backup_ok_dir = tmp.path().join("backup_ok");
    let roots_hook2 = roots.clone();
    let key_hook2 = key.clone();
    mount_port.last_session().unwrap().on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook2, &key_hook2).unwrap();
        stage_pending_file_edit(
            &s,
            "pch_late_ok",
            3,
            "drv_2",
            "Notes/late.md",
            Some(b"late draft captured after unmount"),
        );
    });

    let out = runtime
        .logout(LogoutOptions {
            export_unsaved_dir: Some(backup_ok_dir.clone()),
            discard: false,
        })
        .await
        .unwrap();
    assert!(out.signed_out);
    assert!(out.unmounted);
    assert!(out.token_revoked);
    assert_eq!(out.exported_dir.as_deref(), Some(backup_ok_dir.as_path()));
    assert!(out.exported_files >= 2);
    assert_eq!(out.discarded_pending_changes, 0);
    assert_eq!(out.discarded_conflicts, 0);
    assert!(!runtime.is_mounted());
    assert!(!roots.account_paths(&key).data_dir.exists());
    assert!(!roots.account_paths(&key).cache_dir.exists());

    let exported_first = backup_ok_dir.join("Notes/first.md");
    let exported_late = backup_ok_dir.join("Notes/late.md");
    assert_eq!(fs::read(&exported_first).unwrap(), b"first draft");
    assert_eq!(
        fs::read(&exported_late).unwrap(),
        b"late draft captured after unmount"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&backup_ok_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(backup_ok_dir.join("Notes"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&exported_first).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&exported_late).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
    assert!(raw_cfg.contains("[tray]"));
    assert!(raw_cfg.contains("mode = \"never\""));
    assert!(!raw_cfg.contains("usr_logout_b"));
    assert_eq!(runtime.status().await.sync.state, MountStatus::SignedOut);

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn logout_mode_c_discard_unmounts_revokes_wipes_through_late_edits_and_preserves_tray() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_c");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "a.txt", "a.txt", 10)],
        1,
    )
    .unwrap();
    stage_pending_file_edit(&storage, "pch_1", 1, "drv_1", "a.txt", Some(b"edit1"));
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_c", "ref_c"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();

    // Inject a second late edit during unmount: --discard still proceeds cleanly and
    // reports total discarded count (2).
    let roots_hook = roots.clone();
    let key_hook = key.clone();
    mount_port.last_session().unwrap().on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook, &key_hook).unwrap();
        stage_pending_file_edit(&s, "pch_2", 2, "drv_1", "a.txt", Some(b"edit2"));
    });

    let out = runtime
        .logout(LogoutOptions {
            export_unsaved_dir: None,
            discard: true,
        })
        .await
        .unwrap();
    assert!(out.signed_out);
    assert!(out.unmounted);
    assert!(out.token_revoked);
    assert!(out.exported_dir.is_none());
    assert_eq!(out.exported_files, 0);
    assert_eq!(out.discarded_pending_changes, 2);
    assert_eq!(out.discarded_conflicts, 0);
    assert!(!runtime.is_mounted());
    assert!(creds.load(&key).unwrap().is_none());
    assert!(!roots.account_paths(&key).data_dir.exists());
    assert!(!roots.account_paths(&key).cache_dir.exists());
    assert_eq!(runtime.status().await.sync.state, MountStatus::SignedOut);

    let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
    assert!(raw_cfg.contains("[tray]"));
    assert!(raw_cfg.contains("mode = \"never\""));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn logout_mode_d_locked_account_enforces_unsaved_guard_export_and_discard_preserving_tray() {
    // Sub-case 1: Locked account with unsaved work -> blocks without flags, then succeeds with --export-unsaved.
    {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let mountpoint = tmp.path().join("Outpost Drive");
        let key = test_account_key("usr_locked_export");

        let storage = AccountStorage::open(&roots, &key).unwrap();
        outpost_drive_core::storage::test_support::mark_locked(&storage, Some("password_changed"))
            .unwrap();
        stage_pending_file_edit(
            &storage,
            "pch_locked",
            1,
            "drv_l1",
            "Locked/notes.md",
            Some(b"locked unsaved draft"),
        );
        drop(storage);

        let clock = Arc::new(FakeClock::default());
        let fs_stats = Arc::new(FakeFilesystemStats::default());
        let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
            Arc::clone(&clock) as Arc<dyn Clock>,
            Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
        ));
        let mount_port = Arc::new(InMemoryMountAdapter::new());
        let gateway = Arc::new(InMemoryInstanceGateway::default());
        let creds = Arc::new(InMemoryCredentialStore::new());
        let cfg_path = tmp.path().join("config.toml");
        seed_config_with_tray(&cfg_path, &key, &mountpoint);
        let order_log = Arc::new(Mutex::new(Vec::new()));
        let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

        let runtime = DriveRuntime::builder()
            .storage_roots(roots.clone())
            .mountpoint(&mountpoint)
            .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
            .hydration_store_factory(
                Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>
            )
            .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
            .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
            .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
            .clock(Arc::clone(&clock) as Arc<dyn Clock>)
            .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
            .unmount_timeout(Duration::from_secs(2))
            .build()
            .unwrap();

        let st = runtime.start().await.unwrap();
        assert_eq!(st.sync.state, MountStatus::Locked);
        assert!(st.account.locked);
        assert!(!runtime.is_mounted());

        // No flags -> blocked by unsaved work on locked account.
        let blocked = runtime.logout(LogoutOptions::default()).await.unwrap_err();
        assert_eq!(blocked.code(), "unsaved_changes");
        assert!(roots.account_paths(&key).data_dir.exists());

        // --export-unsaved -> exports locked account's file, wipes dirs & config, preserves [tray].
        let backup_dir = tmp.path().join("locked_backup");
        let out = runtime
            .logout(LogoutOptions {
                export_unsaved_dir: Some(backup_dir.clone()),
                discard: false,
            })
            .await
            .unwrap();
        assert!(out.signed_out);
        assert!(out.unmounted);
        assert!(!out.token_revoked);
        assert_eq!(out.exported_files, 1);
        assert_eq!(out.discarded_pending_changes, 0);
        assert_eq!(
            fs::read(backup_dir.join("Locked/notes.md")).unwrap(),
            b"locked unsaved draft"
        );
        assert!(!roots.account_paths(&key).data_dir.exists());
        assert!(!roots.account_paths(&key).cache_dir.exists());
        assert_eq!(runtime.status().await.sync.state, MountStatus::SignedOut);

        let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_cfg.contains("[tray]"));
        assert!(!raw_cfg.contains("usr_locked_export"));

        runtime.shutdown().await.unwrap();
    }

    // Sub-case 2: Locked account with unsaved work -> --discard wipes without export.
    {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let mountpoint = tmp.path().join("Outpost Drive");
        let key = test_account_key("usr_locked_discard");

        let storage = AccountStorage::open(&roots, &key).unwrap();
        outpost_drive_core::storage::test_support::mark_locked(&storage, Some("admin_locked"))
            .unwrap();
        stage_pending_file_edit(
            &storage,
            "pch_locked_d",
            1,
            "drv_l2",
            "Locked/drop.md",
            Some(b"drop me"),
        );
        drop(storage);

        let clock = Arc::new(FakeClock::default());
        let fs_stats = Arc::new(FakeFilesystemStats::default());
        let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
            Arc::clone(&clock) as Arc<dyn Clock>,
            Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
        ));
        let mount_port = Arc::new(InMemoryMountAdapter::new());
        let gateway = Arc::new(InMemoryInstanceGateway::default());
        let creds = Arc::new(InMemoryCredentialStore::new());
        let cfg_path = tmp.path().join("config.toml");
        seed_config_with_tray(&cfg_path, &key, &mountpoint);
        let order_log = Arc::new(Mutex::new(Vec::new()));
        let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

        let runtime = DriveRuntime::builder()
            .storage_roots(roots.clone())
            .mountpoint(&mountpoint)
            .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
            .hydration_store_factory(
                Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>
            )
            .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
            .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
            .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
            .clock(Arc::clone(&clock) as Arc<dyn Clock>)
            .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
            .unmount_timeout(Duration::from_secs(2))
            .build()
            .unwrap();

        runtime.start().await.unwrap();
        let out = runtime
            .logout(LogoutOptions {
                export_unsaved_dir: None,
                discard: true,
            })
            .await
            .unwrap();
        assert!(out.signed_out);
        assert!(out.unmounted);
        assert!(!out.token_revoked);
        assert_eq!(out.discarded_pending_changes, 1);
        assert!(!roots.account_paths(&key).data_dir.exists());
        assert_eq!(runtime.status().await.sync.state, MountStatus::SignedOut);

        let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_cfg.contains("[tray]"));
        assert!(!raw_cfg.contains("usr_locked_discard"));

        runtime.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn logout_blocks_concurrent_mount_across_second_export_and_revoke_until_sign_out_completes() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_race");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_file("drv_1", "", "first.md", "first.md", 10),
            remote_file("drv_2", "", "late.md", "late.md", 10),
        ],
        1,
    )
    .unwrap();
    stage_pending_file_edit(&storage, "pch_1", 1, "drv_1", "first.md", Some(b"v1"));
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_r", "ref_r"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path, order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    assert_eq!(mount_port.mount_calls(), 1);

    let session = mount_port.last_session().unwrap();
    let roots_hook = roots.clone();
    let key_hook = key.clone();
    session.on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook, &key_hook).unwrap();
        stage_pending_file_edit(&s, "pch_late", 2, "drv_2", "late.md", Some(b"late edit"));
    });
    let (unmount_entered_rx, unmount_release_tx) = session.pause_after_next_unmount();
    let (revoke_entered_rx, revoke_release_tx) =
        gateway.session_for(&key).unwrap().pause_next_revoke_token();

    let backup_dir = tmp.path().join("backup_concurrent_mount");
    let rt_logout = runtime.clone();
    let backup_clone = backup_dir.clone();
    let logout_task = tokio::spawn(async move {
        rt_logout
            .logout(LogoutOptions {
                export_unsaved_dir: Some(backup_clone),
                discard: false,
            })
            .await
    });

    // 1. Right after unmount (before second post-unmount export runs): concurrent `mount()`
    //    MUST be rejected with `BlockedByGuard`!
    unmount_entered_rx.await.unwrap();
    let during_export_mount = runtime.mount().await.unwrap_err();
    assert!(matches!(
        during_export_mount,
        RuntimeError::BlockedByGuard(_)
    ));
    assert!(!runtime.is_mounted());
    assert_eq!(mount_port.mount_calls(), 1);
    unmount_release_tx.send(()).unwrap();

    // 2. After second post-unmount export (during revoke): concurrent `mount()` MUST still
    //    be rejected with `BlockedByGuard`!
    revoke_entered_rx.await.unwrap();
    let during_revoke_mount = runtime.mount().await.unwrap_err();
    assert!(matches!(
        during_revoke_mount,
        RuntimeError::BlockedByGuard(_)
    ));
    assert!(!runtime.is_mounted());
    assert_eq!(mount_port.mount_calls(), 1);
    revoke_release_tx.send(()).unwrap();

    let out = logout_task.await.unwrap().unwrap();
    assert!(out.signed_out);
    assert!(out.unmounted);
    assert!(out.token_revoked);
    assert_eq!(mount_port.mount_calls(), 1);
    assert_eq!(fs::read(backup_dir.join("late.md")).unwrap(), b"late edit");

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn logout_post_commit_keystore_failure_records_last_error_and_retry_revokes_and_wipes() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_retry");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "a.txt", "a.txt", 10)],
        1,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_retry", "ref_retry"));
    let cfg_path = tmp.path().join("config.toml");
    seed_config_with_tray(&cfg_path, &key, &mountpoint);
    let order_log = Arc::new(Mutex::new(Vec::new()));
    let cfg_store = Arc::new(RecordingFileConfigStore::new(cfg_path.clone(), order_log));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let mut events = runtime.subscribe();

    // Fail keystore delete after the commit point: must record last_error, emit StatusChanged,
    // leave local directories intact, and remain cleanly retryable!
    creds.set_delete_error(Some("keyring locked during delete".to_string()));
    let err = runtime.logout(LogoutOptions::default()).await.unwrap_err();
    assert_eq!(err.code(), "keystore_error");
    assert!(!runtime.is_mounted());
    assert!(roots.account_paths(&key).data_dir.exists());
    let st_err = runtime.status().await;
    assert!(st_err
        .sync
        .last_error
        .as_deref()
        .is_some_and(|m| m.contains("keyring locked during delete")));
    let evs = drain_events(&mut events);
    assert!(evs.iter().any(|e| matches!(
        e,
        RuntimeEvent::StatusChanged {
            last_error: Some(msg),
            ..
        } if msg.contains("keyring locked during delete")
    )));

    // Retry logout after keystore recovers (exercises inactive unlocked account revocation
    // & keystore delete error propagation path): must revoke token, delete creds, wipe dirs,
    // preserve [tray], and transition cleanly to SignedOut!
    creds.set_delete_error(None);
    let out = runtime.logout(LogoutOptions::default()).await.unwrap();
    assert!(out.signed_out);
    assert!(out.unmounted);
    assert!(out.token_revoked);
    assert!(creds.load(&key).unwrap().is_none());
    assert!(!roots.account_paths(&key).data_dir.exists());
    assert!(!roots.account_paths(&key).cache_dir.exists());
    assert_eq!(runtime.status().await.sync.state, MountStatus::SignedOut);
    let raw_cfg = fs::read_to_string(&cfg_path).unwrap();
    assert!(raw_cfg.contains("[tray]"));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn logout_aborted_remount_failure_records_mount_error_while_returning_original_error() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_logout_remount_fail");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "draft.md", "draft.md", 10)],
        1,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "acc_rf", "ref_rf"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let mut events = runtime.subscribe();

    let roots_hook = roots.clone();
    let key_hook = key.clone();
    let mount_port_hook = Arc::clone(&mount_port);
    mount_port.last_session().unwrap().on_next_unmount(move || {
        let s = AccountStorage::open(&roots_hook, &key_hook).unwrap();
        stage_pending_file_edit(&s, "pch_late", 1, "drv_1", "draft.md", Some(b"late"));
        mount_port_hook.fail_next_mount("remount EBUSY");
    });

    let err = runtime.logout(LogoutOptions::default()).await.unwrap_err();
    assert_eq!(err.code(), "unsaved_changes");
    assert!(!runtime.is_mounted());
    let st = runtime.status().await;
    assert!(st
        .sync
        .last_error
        .as_deref()
        .is_some_and(|m| m.contains("remount EBUSY")));
    let evs = drain_events(&mut events);
    assert!(evs.iter().any(|e| matches!(
        e,
        RuntimeEvent::StatusChanged {
            last_error: Some(msg),
            ..
        } if msg.contains("remount EBUSY")
    )));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn bulk_resolve_conflict_finalizes_partial_progress_before_returning_426_and_shares_handle_426(
) {
    let upload_calls = Arc::new(AtomicUsize::new(0));
    let upload_calls_srv = Arc::clone(&upload_calls);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let calls = Arc::clone(&upload_calls_srv);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let header_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                let content_len: usize = header_str
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_len {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let first_line = header_str.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let (status, resp_body) = match (method, path) {
                    ("GET", p) if p.starts_with("/api/v1/events") => {
                        let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Outpost-Latest-Seq: 5\r\n\r\n";
                        let _ = socket.write_all(hdr.as_bytes()).await;
                        std::future::pending::<()>().await;
                        return;
                    }
                    ("GET", p) if p.starts_with("/api/v1/sync/changes") => (
                        "200 OK",
                        r#"{"items":[],"latest_seq":5,"has_more":false}"#.to_string(),
                    ),
                    ("POST", p) if p.starts_with("/api/v1/drive/items/upload") => {
                        let n = calls.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            (
                                "200 OK",
                                r#"{"id":"drv_c1","parent_id":"","name":"one.txt","path":"one.txt","kind":"file","size_bytes":5,"write_etag":"etag-c1-v2","content_sha256":"sha-c1-v2","modified_at":"2026-01-02T00:00:00Z"}"#.to_string(),
                            )
                        } else {
                            (
                                "426 Upgrade Required",
                                r#"{"code":"app_too_old","min_drive_protocol_revision":99,"detail":"please upgrade Outpost Drive"}"#.to_string(),
                            )
                        }
                    }
                    ("GET", p) if p.starts_with("/api/v1/shares") => (
                        "426 Upgrade Required",
                        r#"{"code":"app_too_old","min_drive_protocol_revision":99,"detail":"upgrade for shares"}"#.to_string(),
                    ),
                    ("POST", "/api/v1/shares") => (
                        "426 Upgrade Required",
                        r#"{"code":"app_too_old","min_drive_protocol_revision":99,"detail":"upgrade for shares"}"#.to_string(),
                    ),
                    ("DELETE", p) if p.starts_with("/api/v1/shares/") => (
                        "426 Upgrade Required",
                        r#"{"code":"app_too_old","min_drive_protocol_revision":99,"detail":"upgrade for shares"}"#.to_string(),
                    ),
                    _ => (
                        "404 Not Found",
                        format!(r#"{{"code":"not_found","detail":"unmocked {method} {path}"}}"#),
                    ),
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });
    let base_url = format!("http://{addr}");

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = AccountKey::new(InstanceUrl::parse(&base_url).unwrap(), "usr_426").unwrap();

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_file("drv_c1", "", "one.txt", "one.txt", 5),
            remote_file("drv_c2", "", "two.txt", "two.txt", 5),
        ],
        5,
    )
    .unwrap();

    for (idx, (cid, pid, iid, fname)) in [
        ("cnf_1", "pch_1", "drv_c1", "one.txt"),
        ("cnf_2", "pch_2", "drv_c2", "two.txt"),
    ]
    .iter()
    .enumerate()
    {
        let payload_rel = format!("staged/{pid}.bin");
        let abs = storage
            .paths()
            .resolve_durable_relative_path(&payload_rel)
            .unwrap();
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(&abs, b"hello").unwrap();
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: (*pid).to_string(),
                item_id: Some((*iid).to_string()),
                parent_id: None,
                op: "edit".to_string(),
                payload_path: Some(payload_rel),
                expected_write_etag: Some(format!("etag-{iid}")),
                idempotency_key: Some(format!("idem-{pid}")),
                created_at: 1_760_000_000 + idx as i64,
                state: STATE_CONFLICT.to_string(),
                last_error: None,
                seq: idx as i64 + 1,
                name: Some((*fname).to_string()),
                destination_parent_id: None,
                local_path: Some((*fname).to_string()),
                local_sha256: Some("sha-local".to_string()),
                local_size_bytes: Some(5),
                depends_on: Vec::new(),
                tus_upload_id: None,
                tus_offset: 0,
                conflict_id: Some((*cid).to_string()),
                active_job_id: None,
                base_content_sha256: None,
                path_etag_recovered: false,
                trash_impact_confirmed: false,
            },
        )
        .unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: (*cid).to_string(),
                item_id: (*iid).to_string(),
                local_path: (*fname).to_string(),
                server_copy_path: None,
                local_modified_at: Some(1_760_000_000),
                server_modified_at: None,
                server_write_etag: Some(format!("etag-{iid}-srv")),
                server_content_sha256: None,
                server_device_name: None,
                server_source: None,
                reason: "version_conflict".to_string(),
                created_at: 1_760_000_000 + idx as i64,
                pending_change_id: Some((*pid).to_string()),
                local_copy_path: None,
                local_sha256: Some("sha-local".to_string()),
                active_share_count: 0,
                affected_item_count: 0,
                server_item_id: None,
                server_parent_id: None,
                server_name: None,
            },
        )
        .unwrap();
    }
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_426", "ref_426"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::new(HttpInstanceGateway::default()) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let tree_cache = runtime.active_tree_cache().unwrap();
    let mut events = runtime.subscribe();
    let gen_before = tree_cache.invalidation_generation();

    // Bulk resolve: cnf_1 resolves, cnf_2 hits 426 -> MUST still invalidate tree_cache and
    // emit ConflictResolved([cnf_1]) + PathStatusChanged + UpdatesChanged + StatusChanged!
    let bulk_err = runtime
        .resolve_conflict(ResolveConflictRequest::all(
            ConflictResolutionChoice::KeepMine,
        ))
        .await
        .unwrap_err();
    assert!(matches!(
        bulk_err,
        RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 99,
            ..
        })
    ));
    assert!(tree_cache.invalidation_generation() > gen_before);
    let evs = drain_events(&mut events);
    assert!(
        evs.iter().any(|ev| matches!(
            ev,
            RuntimeEvent::ConflictResolved {
                conflict_ids,
                remaining_conflicts_count: 0,
                ..
            } if conflict_ids == &vec!["cnf_1".to_string()]
        )),
        "expected ConflictResolved for partial bulk progress before 426, got {evs:?}"
    );
    assert!(evs
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::UpdatesChanged { .. })));
    let st_426 = runtime.status().await;
    assert!(st_426.sync.paused);
    assert_eq!(st_426.sync.pending_changes_count, 1);

    // Share-link CRUD methods also surface 426 app_too_old cleanly and pause sync.
    runtime.resume().await.unwrap();
    assert!(matches!(
        runtime
            .list_shares(ShareLinkLifecycle::Current)
            .await
            .unwrap_err(),
        RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 99,
            ..
        })
    ));
    assert!(runtime.status().await.sync.paused);

    runtime.resume().await.unwrap();
    assert!(matches!(
        runtime
            .create_share(CreateShareInput::for_item_id("drv_c1"))
            .await
            .unwrap_err(),
        RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 99,
            ..
        })
    ));
    assert!(runtime.status().await.sync.paused);

    runtime.resume().await.unwrap();
    assert!(matches!(
        runtime.revoke_share("shr_1").await.unwrap_err(),
        RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 99,
            ..
        })
    ));
    assert!(runtime.status().await.sync.paused);

    runtime.shutdown().await.unwrap();
    server_handle.abort();
}

#[tokio::test]
async fn offline_and_share_link_paths_resolve_locally_renamed_items_and_reject_local_only_temps() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_effective_paths");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_orig", "", "old.txt", "old.txt", 42)],
        1,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_ep", "ref_ep"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::new(ManualTimer::new()) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    runtime.start().await.unwrap();
    let engine = runtime.active_offline_engine().unwrap();
    let tree_cache = runtime.active_tree_cache().unwrap();

    // Locally rename `old.txt` -> `renamed.txt` and create a local-only file `brand_new.txt`.
    engine.queue_rename("drv_orig", "renamed.txt").unwrap();
    engine
        .queue_create_file(None, "brand_new.txt", b"not uploaded yet")
        .unwrap();
    tree_cache.invalidate();

    // Both `set_available_offline` and `create_share` resolve `renamed.txt` via EffectiveTree!
    let marked = runtime
        .set_available_offline(&["renamed.txt".to_string()])
        .await
        .unwrap();
    assert_eq!(marked.len(), 1);
    assert_eq!(marked[0].item_id, "drv_orig");
    assert_eq!(marked[0].rel_path, "renamed.txt");

    let listed = runtime.list_offline().await.unwrap();
    assert_eq!(listed.items.len(), 1);
    assert_eq!(listed.items[0].rel_path, "renamed.txt");

    let shared = runtime
        .create_share(CreateShareInput::for_path("renamed.txt"))
        .await
        .unwrap();
    assert_eq!(shared.share.item_id, "drv_orig");

    // Local-only unsynced temp items return a clear BlockedByGuard error.
    assert!(matches!(
        runtime
            .set_available_offline(&["brand_new.txt".to_string()])
            .await
            .unwrap_err(),
        RuntimeError::BlockedByGuard(_)
    ));
    assert!(matches!(
        runtime
            .create_share(CreateShareInput::for_path("brand_new.txt"))
            .await
            .unwrap_err(),
        RuntimeError::BlockedByGuard(_)
    ));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn request_sync_requeues_failed_changes_wakes_offline_and_respects_pause() {
    use outpost_drive_core::offline::{OP_EDIT, STATE_FAILED, STATE_QUEUED};

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_request_sync");

    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "a.txt", "a.txt", 10)],
        1,
    )
    .unwrap();
    outpost_drive_core::storage::test_support::upsert_pending_change(
        &storage,
        &PendingChangeRecord {
            id: "pch_failed_1".to_string(),
            seq: 1,
            item_id: Some("drv_1".to_string()),
            op: OP_EDIT.to_string(),
            local_path: Some("a.txt".to_string()),
            state: STATE_FAILED.to_string(),
            last_error: Some("transient error".to_string()),
            created_at: 1,
            ..Default::default()
        },
    )
    .unwrap();

    let clock = Arc::new(FakeClock::default());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let gateway = Arc::new(InMemoryInstanceGateway::default());
    // Start offline: first SSE connect fails so supervisor parks in ManualTimer backoff.
    gateway.preseed_sse_error(RuntimeError::Io {
        path: None,
        source: std::io::Error::other("network unreachable"),
    });
    gateway.set_hold_unscripted_sse(true);
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_req", "ref_req"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));
    let timer = Arc::new(ManualTimer::new());

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::clone(&gateway) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::clone(&timer) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    // Wait for supervisor to hit offline error and park in backoff sleep.
    let session = gateway.session_for(&key).unwrap();
    let hydration = hydration_factory.store_for(&key).unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if session.sync_and_open_sse_calls() >= 1 && !timer.active_durations().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("supervisor should enter offline backoff");

    // 1. Offline request_sync(): returns immediately without blocking on a delta pull,
    //    requeues failed Pending Change, and wakes supervisor out of backoff to reconnect!
    let (_sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    session.push_sse_stream(Box::new(sse_stream));
    runtime.request_sync().await.unwrap();
    assert_eq!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage, "pch_failed_1")
            .unwrap()
            .unwrap()
            .state,
        STATE_QUEUED
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if session.sync_and_open_sse_calls() >= 2 && session.replay_calls() >= 1 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("offline request_sync should wake supervisor out of backoff immediately");

    // 2. Paused request_sync(): requeues failed Pending Change and sets delta_pull_requested,
    //    but MUST NOT run replay or Available Offline downloads while paused!
    runtime.pause().await.unwrap();
    // Wait until any in-flight pass settles.
    let _ = drain_events(&mut events);
    let sync_before = session.sync_calls();
    let replay_before = session.replay_calls();
    let reconcile_before = hydration.reconcile_calls();
    let sync_now_before = hydration.sync_now_calls().len();

    outpost_drive_core::storage::test_support::upsert_pending_change(
        &storage,
        &PendingChangeRecord {
            id: "pch_failed_2".to_string(),
            seq: 2,
            item_id: Some("drv_1".to_string()),
            op: OP_EDIT.to_string(),
            local_path: Some("a.txt".to_string()),
            state: STATE_FAILED.to_string(),
            last_error: Some("failed while paused".to_string()),
            created_at: 2,
            ..Default::default()
        },
    )
    .unwrap();

    runtime.request_sync().await.unwrap();
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage, "pch_failed_2")
            .unwrap()
            .unwrap()
            .state,
        STATE_QUEUED
    );
    assert_eq!(
        session.sync_calls(),
        sync_before,
        "request_sync must not run delta pull while paused"
    );
    assert_eq!(
        session.replay_calls(),
        replay_before,
        "request_sync must not replay uploads while paused"
    );
    assert_eq!(
        hydration.reconcile_calls(),
        reconcile_before,
        "request_sync must not reconcile Available Offline while paused"
    );
    assert_eq!(
        hydration.sync_now_calls().len(),
        sync_now_before,
        "request_sync must not start sync_now downloads while paused"
    );

    runtime.shutdown().await.unwrap();
}
