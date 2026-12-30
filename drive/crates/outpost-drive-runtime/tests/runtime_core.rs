//! Pure-Rust integration tests for `DriveRuntime` core lifecycle, `MountLifecycle`,
//! status/mount/pause/reload APIs, `RuntimeEvent` fan-out, and IPC/FUSE
//! `MountLiveState` parity (Spec #1629 / Ticket #1640).

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use common::*;
use outpost_drive_core::content::OfflineSyncReport;
use outpost_drive_core::projection::{
    ContextActionId, FileHydrationVerdict, MountStatus, PathStatusProjection, PathSyncState,
    ProjectionEnv,
};
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark, StorageRoots};
use outpost_drive_runtime::{
    Clock, CredentialStore, DriveRuntime, FilesystemStats, HydrationStore, HydrationStoreFactory,
    InstanceGateway, MountedDriveSession, OsMountPort, RuntimeConfig, RuntimeConfigStore,
    RuntimeError, RuntimeEvent,
};

struct TestHarness {
    _tmp: tempfile::TempDir,
    roots: StorageRoots,
    mountpoint: PathBuf,
    mount_port: Arc<InMemoryMountAdapter>,
    clock: Arc<FakeClock>,
    _fs_stats: Arc<FakeFilesystemStats>,
    hydration_factory: Arc<InMemoryHydrationStoreFactory>,
    _token_refresh: Arc<InMemoryTokenRefreshPort>,
    gateway: Arc<InMemoryInstanceGateway>,
    creds: Arc<InMemoryCredentialStore>,
    cfg_store: Arc<outpost_drive_runtime::InMemoryRuntimeConfigStore>,
    update_checker: Arc<InMemoryUpdateCheckPort>,
}

impl TestHarness {
    fn new(initial_cfg: RuntimeConfig) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let mountpoint = initial_cfg
            .mountpoint
            .clone()
            .unwrap_or_else(|| tmp.path().join("Outpost Drive"));
        let mut cfg = initial_cfg;
        cfg.mountpoint = Some(mountpoint.clone());

        let clock = Arc::new(FakeClock::default());
        let fs_stats = Arc::new(FakeFilesystemStats::default());
        let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
            Arc::clone(&clock) as Arc<dyn Clock>,
            Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
        ));
        let token_refresh = Arc::new(InMemoryTokenRefreshPort::new());
        let gateway = Arc::new(InMemoryInstanceGateway::new(Arc::clone(&token_refresh)));

        Self {
            _tmp: tmp,
            roots,
            mountpoint,
            mount_port: Arc::new(InMemoryMountAdapter::new()),
            clock,
            _fs_stats: fs_stats,
            hydration_factory,
            _token_refresh: token_refresh,
            gateway,
            creds: Arc::new(InMemoryCredentialStore::new()),
            cfg_store: new_config_store(cfg),
            update_checker: Arc::new(InMemoryUpdateCheckPort::new()),
        }
    }

    fn build_runtime(&self) -> DriveRuntime {
        DriveRuntime::builder()
            .storage_roots(self.roots.clone())
            .mountpoint(&self.mountpoint)
            .mount_port(Arc::clone(&self.mount_port) as Arc<dyn OsMountPort>)
            .hydration_store_factory(
                Arc::clone(&self.hydration_factory) as Arc<dyn HydrationStoreFactory>
            )
            .instance_gateway(Arc::clone(&self.gateway) as Arc<dyn InstanceGateway>)
            .credential_store(Arc::clone(&self.creds) as Arc<dyn CredentialStore>)
            .config_store(Arc::clone(&self.cfg_store) as Arc<dyn RuntimeConfigStore>)
            .update_checker(
                Arc::clone(&self.update_checker) as Arc<dyn outpost_drive_runtime::UpdateCheckPort>
            )
            .clock(Arc::clone(&self.clock) as Arc<dyn Clock>)
            .unmount_timeout(Duration::from_secs(2))
            .build()
            .unwrap()
    }
}

// ---------------------------------------------------------------------------
// Slice 1: Builder validation, SignedOut status, offline-first start & shutdown
// ---------------------------------------------------------------------------

#[test]
fn builder_requires_explicit_hydration_store_and_ports() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mp = tmp.path().join("Outpost Drive");

    let err = DriveRuntime::builder()
        .storage_roots(roots)
        .mountpoint(&mp)
        .mount_port(Arc::new(InMemoryMountAdapter::new()))
        .credential_store(Arc::new(InMemoryCredentialStore::new()))
        .config_store(new_config_store(RuntimeConfig::default()))
        .build()
        .err()
        .expect("builder must refuse to construct without explicit HydrationStoreFactory");
    assert_eq!(err.code(), "config_error");
}

#[tokio::test]
async fn start_reports_signed_out_cleanly_when_no_account_is_configured() {
    let h = TestHarness::new(RuntimeConfig::default());
    let runtime = h.build_runtime();

    let mut events = runtime.subscribe();
    let status = runtime.start().await.unwrap();

    assert!(!status.mounted);
    assert!(!status.account.signed_in);
    assert!(!status.account.locked);
    assert_eq!(status.sync.state, MountStatus::SignedOut);
    assert_eq!(h.mount_port.mount_calls(), 0);
    assert!(runtime.active_tree_cache().is_none());
    assert!(runtime.active_offline_engine().is_none());

    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::StatusChanged {
            state: MountStatus::SignedOut,
            mounted: false,
            ..
        }
    )));
}

#[tokio::test]
async fn start_completes_offline_first_mount_before_returning_with_shared_engine_and_tree_cache() {
    let key = test_account_key("usr_offline_start");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });

    // Seed remote tree on disk; no network calls allowed during start().
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage
        .replace_remote_tree(&[remote_file("drv_1", "", "hello.txt", "hello.txt", 12)], 5)
        .unwrap();
    drop(storage);

    // Even if credential store returns a transient error, an unlocked account with
    // snapshot_complete=true MUST still mount offline-first.
    h.creds
        .set_load_error(Some("keyring locked during boot".to_string()));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    let status = runtime.start().await.unwrap();

    assert!(status.mounted);
    assert!(status.account.signed_in);
    assert!(!status.account.locked);
    assert_eq!(status.sync.state, MountStatus::Offline);
    assert_eq!(status.sync.cursor_seq, 5);
    assert_eq!(h.mount_port.mount_calls(), 1);
    let session = h.gateway.session_for(&key).unwrap();
    assert_eq!(session.sync_calls(), 0);

    // Runtime, InstanceSession, and MountedDriveSession share the single
    // Arc<OfflineWriteEngine> and Arc<EffectiveTreeCache>.
    let mounted_session = h.mount_port.last_session().unwrap();
    let rt_engine = runtime.active_offline_engine().unwrap();
    let rt_tree_cache = runtime.active_tree_cache().unwrap();
    assert!(Arc::ptr_eq(&rt_engine, &mounted_session.offline_engine));
    assert!(Arc::ptr_eq(&rt_engine, &session.offline_engine));
    assert!(Arc::ptr_eq(&rt_tree_cache, &mounted_session.tree_cache));
    assert!(!mounted_session.online_access.is_online());

    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::MountChanged { mounted: true, .. })));

    // Bounded unmount-first shutdown unmounts cleanly with configured timeout.
    runtime.shutdown().await.unwrap();
    assert!(!mounted_session.is_mounted());
    assert_eq!(mounted_session.unmount_calls(), 1);
    assert_eq!(
        mounted_session.unmount_timeouts(),
        vec![Duration::from_secs(2)]
    );

    // Post-shutdown control-plane mutations fail closed.
    assert!(matches!(
        runtime.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert!(matches!(
        runtime.reload_account().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));
}

// ---------------------------------------------------------------------------
// Slice 2: Pre-mount security gates & serialized MountLifecycle race protection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn start_resumes_pending_lock_revocation_before_mounting() {
    let key = test_account_key("usr_pending_lock");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage
        .set_pending_revocation(RevocationAction::Lock, Some("password_changed"))
        .unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    let status = runtime.start().await.unwrap();

    assert!(!status.mounted);
    assert!(!status.account.signed_in);
    assert!(status.account.locked);
    assert_eq!(
        status.account.lock_reason.as_deref(),
        Some("password_changed")
    );
    assert_eq!(status.sync.state, MountStatus::Locked);
    assert_eq!(h.mount_port.mount_calls(), 0);
    assert!(runtime.mount_lifecycle().is_mount_denied());
    assert!(h.creds.load(&key).unwrap().is_none());

    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            unmounted: true,
            ..
        }
    )));
    assert!(runtime.mount().await.is_err());
}

#[tokio::test]
async fn start_resumes_pending_wipe_revocation_before_mounting() {
    let key = test_account_key("usr_pending_wipe");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    let durable_dir = storage.paths().data_dir.clone();
    storage
        .set_pending_revocation(RevocationAction::Wipe, Some("device_revoked"))
        .unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    let status = runtime.start().await.unwrap();

    assert!(!status.mounted);
    assert!(!status.account.signed_in);
    assert!(!status.account.locked);
    assert_eq!(status.sync.state, MountStatus::SignedOut);
    assert_eq!(h.mount_port.mount_calls(), 0);
    assert!(!durable_dir.exists());
    assert!(h.creds.load(&key).unwrap().is_none());
    assert!(h.cfg_store.load().unwrap().account_key().unwrap().is_none());
    assert!(h.hydration_factory.dropped_accounts().contains(&key));

    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Wipe,
            unmounted: true,
            ..
        }
    )));
}

#[tokio::test]
async fn start_blocks_mount_when_revocation_verification_is_pending() {
    let key = test_account_key("usr_verifying");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage
        .set_revocation_verification_pending(Some("sse_revoked"))
        .unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    let status = runtime.start().await.unwrap();

    assert!(!status.mounted);
    assert!(status.sync.verifying_revocation);
    assert_eq!(h.mount_port.mount_calls(), 0);
    assert!(runtime.mount_lifecycle().is_mount_denied());
    assert!(runtime.mount_lifecycle().is_verifying_revocation());

    // Concurrent mount attempts are blocked without ever calling OsMountPort::mount.
    let err = runtime.mount().await.unwrap_err();
    assert!(matches!(err, RuntimeError::BlockedByGuard(_)));
    assert_eq!(h.mount_port.mount_calls(), 0);
}

#[tokio::test]
async fn mount_lifecycle_serializes_concurrent_mounts_and_tears_down_mid_mount_denial() {
    let key = test_account_key("usr_mount_race");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();
    assert_eq!(h.mount_port.mount_calls(), 1);

    // Unmount cleanly first.
    let unmounted = runtime.unmount().await.unwrap();
    assert!(!unmounted.mounted);

    // Arm a deterministic mid-mount pause barrier: mount_denied flips WHILE mount() is in flight.
    let (entered_rx, release_tx) = h.mount_port.pause_next_mount();
    let rt_clone = runtime.clone();
    let mount_task = tokio::spawn(async move { rt_clone.mount().await });

    // Wait deterministically until OsMountPort::mount has been entered (zero sleeps).
    entered_rx.await.unwrap();

    // Simulate revocation flipping mount_denied mid-mount.
    runtime.mount_lifecycle().deny_mounts(true);

    // Concurrent mount() attempted while mount_denied is set fails immediately.
    assert!(matches!(
        runtime.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));

    // Release the paused mount: MountLifecycle MUST immediately tear it down and never expose it.
    release_tx.send(()).unwrap();
    let mount_res = mount_task.await.unwrap();
    assert!(matches!(mount_res, Err(RuntimeError::BlockedByGuard(_))));
    assert!(!runtime.mount_lifecycle().is_mounted());

    let torn_down = h.mount_port.last_session().unwrap();
    assert!(!torn_down.is_mounted());
    assert_eq!(torn_down.unmount_calls(), 1);
    assert_eq!(torn_down.revocation_started_count(), 1);

    // Even an ABA deny -> allow flip while a mount is in flight tears down the stale mount.
    runtime.mount_lifecycle().allow_mounts();
    let (entered_rx2, release_tx2) = h.mount_port.pause_next_mount();
    let rt_clone2 = runtime.clone();
    let aba_mount_task = tokio::spawn(async move { rt_clone2.mount().await });
    entered_rx2.await.unwrap();
    runtime.mount_lifecycle().deny_mounts(true);
    runtime.mount_lifecycle().allow_mounts();
    release_tx2.send(()).unwrap();
    assert!(matches!(
        aba_mount_task.await.unwrap(),
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert!(!runtime.mount_lifecycle().is_mounted());
    assert_eq!(h.mount_port.last_session().unwrap().unmount_calls(), 1);

    // Now two concurrent mount() calls serialize cleanly and only invoke OsMountPort once.
    let before = h.mount_port.mount_calls();
    let (r1, r2) = tokio::join!(runtime.mount(), runtime.mount());
    assert!(r1.unwrap().mounted);
    assert!(r2.unwrap().mounted);
    assert_eq!(h.mount_port.mount_calls(), before + 1);
}

#[tokio::test]
async fn failed_unmount_retains_session_handle_until_retry_succeeds() {
    let key = test_account_key("usr_unmount_retry");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();
    let session = h.mount_port.last_session().unwrap();
    session.fail_next_unmount("mountpoint busy");

    let mut events = runtime.subscribe();
    let err = runtime.unmount().await.unwrap_err();
    assert!(matches!(err, RuntimeError::Mount(_)));
    // Session handle stays installed so live_state & retry keep working.
    assert!(runtime.mount_lifecycle().is_mounted());
    assert!(session.is_mounted());
    assert!(drain_events(&mut events).is_empty());

    // Second unmount succeeds and emits MountChanged(false).
    let res = runtime.unmount().await.unwrap();
    assert!(!res.mounted);
    assert!(!runtime.mount_lifecycle().is_mounted());
    assert!(!session.is_mounted());
    assert_eq!(session.unmount_calls(), 2);

    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::MountChanged { mounted: false, .. })));
}

// ---------------------------------------------------------------------------
// Slice 3: pause/resume, sync_now, reload_account & unmounted cache invalidation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pause_resume_and_sync_now_update_status_override_cache_and_events() {
    let key = test_account_key("usr_control_plane");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();
    let mounted_session = h.mount_port.last_session().unwrap();
    let tree_cache = runtime.active_tree_cache().unwrap();
    let hydration = h.hydration_factory.store_for(&key).unwrap();
    let instance_session = h.gateway.session_for(&key).unwrap();

    let mut events = runtime.subscribe();

    // Pause updates counters, mount_status_override, and emits StatusChanged.
    let paused = runtime.pause().await.unwrap();
    assert!(paused.paused);
    assert_eq!(
        mounted_session
            .live_state()
            .mount_status_override
            .as_deref(),
        Some("paused")
    );
    assert_eq!(runtime.status().await.sync.state, MountStatus::Paused);
    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::StatusChanged {
            state: MountStatus::Paused,
            paused: true,
            ..
        }
    )));

    // Resume clears mount_status_override and emits StatusChanged.
    let resumed = runtime.resume().await.unwrap();
    assert!(!resumed.paused);
    assert_eq!(mounted_session.live_state().mount_status_override, None);
    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::StatusChanged { paused: false, .. })));

    // Local mutation callback invalidates EffectiveTreeCache + emits PathStatusChanged.
    let gen_before_mut = tree_cache.invalidation_generation();
    mounted_session.trigger_local_mutation();
    assert!(tree_cache.invalidation_generation() > gen_before_mut);
    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::PathStatusChanged { .. })));

    // Unmount and verify sync_now STILL invalidates EffectiveTreeCache even when unmounted!
    runtime.unmount().await.unwrap();
    assert!(!runtime.mount_lifecycle().is_mounted());
    let _ = drain_events(&mut events);

    hydration.push_sync_now_result(Ok(OfflineSyncReport {
        downloaded_ids: vec!["drv_1".to_string()],
        already_fresh_ids: vec!["drv_2".to_string()],
        bytes_downloaded: 4096,
        ..OfflineSyncReport::default()
    }));

    let gen_before_sync = tree_cache.invalidation_generation();
    let sync_res = runtime
        .sync_now(Some(
            &h.mountpoint.join("Docs/report.md").display().to_string(),
        ))
        .await
        .unwrap();
    assert!(!sync_res.paused);
    assert_eq!(sync_res.downloaded_count, Some(1));
    assert_eq!(sync_res.already_fresh_count, Some(1));
    assert_eq!(sync_res.bytes_downloaded, Some(4096));
    assert_eq!(instance_session.sync_calls(), 1);
    assert_eq!(instance_session.replay_calls(), 1);
    assert_eq!(
        hydration.sync_now_calls(),
        vec![Some("Docs/report.md".to_string())]
    );
    assert!(tree_cache.invalidation_generation() > gen_before_sync);
    assert!(runtime.status().await.sync.online);
    assert_eq!(runtime.status().await.sync.state, MountStatus::Idle);

    // Outside-mount priority path is rejected cleanly.
    let outside_err = runtime
        .sync_now(Some("/definitely/outside/mount.txt"))
        .await
        .unwrap_err();
    assert!(matches!(outside_err, RuntimeError::InvalidArgument(_)));

    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::PathStatusChanged { .. })));
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })));
}

#[tokio::test]
async fn reload_account_activates_signed_out_account_and_invalidates_tree_cache_even_when_unmounted(
) {
    let h = TestHarness::new(RuntimeConfig::default());
    let runtime = h.build_runtime();

    let status = runtime.start().await.unwrap();
    assert_eq!(status.sync.state, MountStatus::SignedOut);

    // Simulate out-of-band `outpost-drive login` writing config + credentials.
    let key = test_account_key("usr_reloaded");
    h.cfg_store
        .save(&config_for_account(&key, &h.mountpoint))
        .unwrap();
    h.creds
        .seed(&key, test_credentials(&key, "tok_initial", "ref_1"));

    let mut events = runtime.subscribe();
    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    assert!(reloaded.account.signed_in);
    assert_eq!(reloaded.account.user_id.as_deref(), Some("usr_reloaded"));

    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::MountChanged { mounted: true, .. })));
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::PathStatusChanged { .. })));

    // Unmount and rotate credentials, then call reload_account():
    // EffectiveTreeCache MUST still be invalidated even while unmounted.
    runtime.unmount().await.unwrap();
    assert!(!runtime.mount_lifecycle().is_mounted());
    h.creds
        .seed(&key, test_credentials(&key, "tok_rotated", "ref_2"));

    let tree_cache = runtime.active_tree_cache().unwrap();
    let gen_before = tree_cache.invalidation_generation();
    let _ = runtime.reload_account().await.unwrap();
    assert!(tree_cache.invalidation_generation() > gen_before);
    let last_mount = h.mount_port.last_session().unwrap();
    assert_eq!(
        last_mount
            .online_access
            .access_token()
            .unwrap()
            .expose_secret(),
        "tok_rotated"
    );
}

#[tokio::test]
async fn reload_account_rejects_locked_account_then_mounts_after_unlock() {
    let key = test_account_key("usr_locked_reload");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage.mark_locked(Some("password_changed")).unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    let status = runtime.start().await.unwrap();
    assert_eq!(status.sync.state, MountStatus::Locked);
    assert!(!status.mounted);

    // Reloading while still locked fails with AccountLocked and never mounts.
    let err = runtime.reload_account().await.unwrap_err();
    assert_eq!(err.code(), "account_locked");
    assert_eq!(h.mount_port.mount_calls(), 0);

    // Same User re-authenticates (clears lock and persists fresh credentials).
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage.clear_locked().unwrap();
    drop(storage);
    h.creds
        .seed(&key, test_credentials(&key, "tok_unlocked", "ref_2"));

    let unlocked = runtime.reload_account().await.unwrap();
    assert!(unlocked.mounted);
    assert!(unlocked.account.signed_in);
    assert!(!unlocked.account.locked);
    assert_eq!(h.mount_port.mount_calls(), 1);
}

// ---------------------------------------------------------------------------
// Slice 4: status_batch, context_actions & IPC/FUSE MountLiveState parity
// ---------------------------------------------------------------------------

#[tokio::test]
async fn status_batch_context_actions_and_ipc_fuse_live_state_parity_for_dirty_and_vacated_rename()
{
    let key = test_account_key("usr_projection_parity");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    // Seed Docs/notes.txt, Docs/report.pdf, and Trash/outside checks.
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage
        .replace_remote_tree(
            &[
                remote_folder("drv_docs", "", "Docs", "Docs"),
                remote_file("drv_notes", "drv_docs", "notes.txt", "Docs/notes.txt", 42),
                remote_file(
                    "drv_report",
                    "drv_docs",
                    "report.pdf",
                    "Docs/report.pdf",
                    1024,
                ),
            ],
            10,
        )
        .unwrap();
    storage
        .set_available_offline_mark(&AvailableOfflineMark {
            item_id: "drv_report".to_string(),
            recursive: false,
            marked_at: 1_760_000_000,
            synced_write_etag: Some("etag-drv_report".to_string()),
            synced_content_sha256: Some("sha-drv_report".to_string()),
        })
        .unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();

    let mounted_session = h.mount_port.last_session().unwrap();
    let hydration = h.hydration_factory.store_for(&key).unwrap();
    hydration.set_verdict("drv_notes", FileHydrationVerdict::CACHED_COMPLETE);
    hydration.set_verdict("drv_report", FileHydrationVerdict::OFFLINE_HYDRATED);

    let docs_path = h.mountpoint.join("Docs").display().to_string();
    let notes_path = h.mountpoint.join("Docs/notes.txt").display().to_string();
    let report_path = h.mountpoint.join("Docs/report.pdf").display().to_string();
    let trash_path = h
        .mountpoint
        .join(".Trash-1000/files/old.txt")
        .display()
        .to_string();
    let outside_path = "/outside/unrelated.txt".to_string();

    // Baseline clean projection:
    // - Docs/notes.txt -> Cached
    // - Docs/report.pdf -> AvailableOffline
    // - Docs (all descendants locally available) -> Cached
    // - .Trash-1000/... -> Ignored
    // - /outside/... -> OutsideMount
    let batch = runtime
        .status_batch(&[
            docs_path.clone(),
            notes_path.clone(),
            report_path.clone(),
            trash_path.clone(),
            outside_path.clone(),
        ])
        .await
        .unwrap();
    assert_eq!(batch.items[0].sync_state, PathSyncState::Cached);
    assert_eq!(batch.items[1].sync_state, PathSyncState::Cached);
    assert_eq!(batch.items[2].sync_state, PathSyncState::AvailableOffline);
    assert_eq!(batch.items[3].sync_state, PathSyncState::Ignored);
    assert_eq!(batch.items[4].sync_state, PathSyncState::OutsideMount);

    // Context actions for clean cached file: MakeAvailableOffline + FreeUpSpace (enabled) + CopyShareLink.
    let actions = runtime
        .context_actions(std::slice::from_ref(&notes_path))
        .await
        .unwrap();
    assert!(actions
        .iter()
        .any(|a| a.id == ContextActionId::MakeAvailableOffline && a.enabled));
    assert!(actions
        .iter()
        .any(|a| a.id == ContextActionId::FreeUpSpace && a.enabled && a.reason.is_none()));
    assert!(actions
        .iter()
        .any(|a| a.id == ContextActionId::CopyShareLink && a.enabled));
    assert!(!actions.iter().any(|a| a.id == ContextActionId::SyncNow));

    // -----------------------------------------------------------------------
    // Parity Case A: Open dirty file handle in MountLiveState
    // -----------------------------------------------------------------------
    mounted_session.set_dirty_item("drv_notes");

    // 1. IPC path via DriveRuntime::status_batch()
    let ipc_dirty = runtime
        .status_batch(&[docs_path.clone(), notes_path.clone()])
        .await
        .unwrap();
    assert_eq!(ipc_dirty.items[0].sync_state, PathSyncState::PendingChanges);
    assert!(ipc_dirty.items[0].has_pending_changes);
    assert_eq!(ipc_dirty.items[1].sync_state, PathSyncState::PendingChanges);
    assert!(ipc_dirty.items[1].has_pending_changes);

    // 2. FUSE .outpost-drive-status.json path using the exact shared EffectiveTreeCache,
    //    HydrationStore snapshot, and MountedDriveSession::live_state().
    let shared_tree = mounted_session.tree_cache.load().unwrap();
    let fuse_hydration = hydration.load_hydration_snapshot(&shared_tree).unwrap();
    let fuse_env = ProjectionEnv::offline().with_live(mounted_session.live_state());
    let fuse_proj = PathStatusProjection::from_tree_and_storage(
        &shared_tree,
        &mounted_session.storage,
        fuse_hydration,
        fuse_env,
    );
    let fuse_root_entries = fuse_proj.project_directory(Some(""), &[]);
    let fuse_docs_entries = fuse_proj.project_directory(Some("drv_docs"), &[]);

    assert_eq!(
        fuse_root_entries.get("Docs").unwrap().sync_state,
        ipc_dirty.items[0].sync_state
    );
    assert_eq!(
        fuse_docs_entries.get("notes.txt").unwrap().sync_state,
        ipc_dirty.items[1].sync_state
    );
    assert_eq!(fuse_proj.mount_status(), ipc_dirty.mount_status);

    // Context action FreeUpSpace is omitted for an auto-cached dirty file (no longer Cached),
    // and disabled with the canonical reason when an Available Offline file is open dirty.
    let dirty_notes_actions = runtime
        .context_actions(std::slice::from_ref(&notes_path))
        .await
        .unwrap();
    assert!(!dirty_notes_actions
        .iter()
        .any(|a| a.id == ContextActionId::FreeUpSpace));

    mounted_session.clear_dirty_item("drv_notes");

    mounted_session.set_dirty_item("drv_report");
    let dirty_report_actions = runtime
        .context_actions(std::slice::from_ref(&report_path))
        .await
        .unwrap();
    let free_action = dirty_report_actions
        .iter()
        .find(|a| a.id == ContextActionId::FreeUpSpace)
        .unwrap();
    assert!(!free_action.enabled);
    assert_eq!(
        free_action.reason.as_deref(),
        Some("Wait for Pending Changes to finish syncing first")
    );
    mounted_session.clear_dirty_item("drv_report");

    let clean_report_actions = runtime
        .context_actions(std::slice::from_ref(&report_path))
        .await
        .unwrap();
    let clean_free = clean_report_actions
        .iter()
        .find(|a| a.id == ContextActionId::FreeUpSpace)
        .unwrap();
    assert!(clean_free.enabled);
    assert!(clean_free.reason.is_none());

    // -----------------------------------------------------------------------
    // Parity Case B: Vim-style vacated rename (`notes.txt` -> `notes.txt~`)
    // -----------------------------------------------------------------------
    mounted_session.set_vacated_item("drv_notes");

    // Phase 1: Original item is vacated before replacement file lands.
    let ipc_vacated = runtime
        .status_batch(std::slice::from_ref(&notes_path))
        .await
        .unwrap();
    let fuse_tree_vacated = mounted_session.tree_cache.load().unwrap();
    let fuse_hyd_vacated = hydration
        .load_hydration_snapshot(&fuse_tree_vacated)
        .unwrap();
    let fuse_proj_vacated = PathStatusProjection::from_tree_and_storage(
        &fuse_tree_vacated,
        &mounted_session.storage,
        fuse_hyd_vacated,
        ProjectionEnv::offline().with_live(mounted_session.live_state()),
    );
    let fuse_docs_vacated = fuse_proj_vacated.project_directory(Some("drv_docs"), &[]);

    assert!(ipc_vacated.items[0].item_id.is_none());
    assert_eq!(ipc_vacated.items[0].sync_state, PathSyncState::OnlineOnly);
    assert!(!fuse_docs_vacated.contains_key("notes.txt"));

    // Phase 2: Vim saves replacement `notes.txt` via OfflineWriteEngine + local mutation callback.
    let engine = runtime.active_offline_engine().unwrap();
    engine
        .queue_create_file(Some("drv_docs"), "notes.txt", b"vim saved content")
        .unwrap();
    mounted_session.trigger_local_mutation();

    let ipc_replaced = runtime
        .status_batch(&[docs_path.clone(), notes_path.clone()])
        .await
        .unwrap();
    let fuse_tree_replaced = mounted_session.tree_cache.load().unwrap();
    let fuse_hyd_replaced = hydration
        .load_hydration_snapshot(&fuse_tree_replaced)
        .unwrap();
    let fuse_proj_replaced = PathStatusProjection::from_tree_and_storage(
        &fuse_tree_replaced,
        &mounted_session.storage,
        fuse_hyd_replaced,
        ProjectionEnv::offline().with_live(mounted_session.live_state()),
    );
    let fuse_root_replaced = fuse_proj_replaced.project_directory(Some(""), &[]);
    let fuse_docs_replaced = fuse_proj_replaced.project_directory(Some("drv_docs"), &[]);

    assert_eq!(
        ipc_replaced.items[0].sync_state,
        PathSyncState::PendingChanges
    );
    assert_eq!(
        ipc_replaced.items[1].sync_state,
        PathSyncState::PendingChanges
    );
    assert_eq!(
        fuse_root_replaced.get("Docs").unwrap().sync_state,
        ipc_replaced.items[0].sync_state
    );
    assert_eq!(
        fuse_docs_replaced.get("notes.txt").unwrap().sync_state,
        ipc_replaced.items[1].sync_state
    );

    // -----------------------------------------------------------------------
    // Storage/hydration read error visibility: surfaces MountStatus::Error
    // -----------------------------------------------------------------------
    hydration.set_snapshot_error(Some("simulated hydration DB read failure".to_string()));
    let err_batch = runtime
        .status_batch(std::slice::from_ref(&notes_path))
        .await
        .unwrap();
    assert_eq!(err_batch.mount_status, MountStatus::Error);
    assert_eq!(runtime.status().await.sync.state, MountStatus::Error);
}

#[tokio::test]
async fn start_serializes_concurrent_calls_and_recovers_after_transient_mount_failure() {
    let key = test_account_key("usr_start_retry");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    h.mount_port.fail_next_mount("transient mount error");

    let runtime = h.build_runtime();

    // First start() fails on transient mount error without marking started=true.
    assert!(matches!(runtime.start().await, Err(RuntimeError::Mount(_))));
    assert!(!runtime.mount_lifecycle().is_mounted());
    assert!(runtime.active_offline_engine().is_none());

    // Two concurrent start() calls serialize and both observe the completed post-mount state.
    let (entered_rx, release_tx) = h.mount_port.pause_next_mount();
    let rt1 = runtime.clone();
    let rt2 = runtime.clone();
    let t1 = tokio::spawn(async move { rt1.start().await });
    entered_rx.await.unwrap();
    let t2 = tokio::spawn(async move { rt2.start().await });
    release_tx.send(()).unwrap();

    let s1 = t1.await.unwrap().unwrap();
    let s2 = t2.await.unwrap().unwrap();
    assert!(s1.mounted);
    assert!(s2.mounted);
    // 1 failed mount + 1 successful mount.
    assert_eq!(h.mount_port.mount_calls(), 2);
}

#[tokio::test]
async fn sync_now_while_paused_skips_delta_and_replay_while_preserving_paused_status() {
    let key = test_account_key("usr_paused_sync_now");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();
    runtime.pause().await.unwrap();

    let res = runtime.sync_now(None).await.unwrap();
    assert!(res.paused);
    assert_eq!(runtime.status().await.sync.state, MountStatus::Paused);
    let session = h.gateway.session_for(&key).unwrap();
    assert_eq!(session.sync_calls(), 0);
    assert_eq!(session.replay_calls(), 0);
    let hydration = h.hydration_factory.store_for(&key).unwrap();
    assert_eq!(hydration.sync_now_calls(), vec![None]);
}
