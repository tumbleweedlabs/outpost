//! Pure-Rust integration tests for `DriveRuntime` core lifecycle, `MountLifecycle`,
//! status/mount/pause/reload APIs, `RuntimeEvent` fan-out, and IPC/FUSE
//! `MountLiveState` parity (Spec #1629 / Ticket #1640).

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use common::*;
use outpost_drive_core::adapter::OsManagedContentStore;
use outpost_drive_core::content::OfflineSyncReport;
use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig, ReplayReport};
use outpost_drive_core::projection::{
    ContextActionId, FileHydrationVerdict, MountStatus, PathStatusProjection, PathSyncState,
    ProjectionEnv,
};
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark, StorageRoots};
use outpost_drive_core::tree::EffectiveTreeCache;
use outpost_drive_core::{config::DriveClientConfig, http::DriveHttpClient};
use outpost_drive_runtime::{
    Clock, CredentialStore, DriveRuntime, FilesystemStats, HydrationStore, HydrationStoreFactory,
    InstanceGateway, MountContext, MountLifecycle, MountOwner, MountedDriveSession,
    OnlineAccessHandle, OsMountPort, RuntimeConfig, RuntimeConfigStore, RuntimeError, RuntimeEvent,
};
use tokio_util::sync::CancellationToken;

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
        gateway.set_hold_unscripted_sse(true);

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

fn make_direct_mount_context(
    storage: Arc<AccountStorage>,
    key: &outpost_drive_core::config::AccountKey,
) -> MountContext {
    let client = DriveHttpClient::new(DriveClientConfig::new(key.instance_url.clone())).unwrap();
    let offline_engine = Arc::new(OfflineWriteEngine::new(
        client,
        Arc::clone(&storage),
        Arc::new(OsManagedContentStore),
        ReplayConfig::default(),
    ));
    MountContext {
        tree_cache: Arc::new(EffectiveTreeCache::new(Arc::clone(&storage))),
        storage,
        offline_engine,
        online_access: Arc::new(OnlineAccessHandle::offline()),
        on_local_mutation: Arc::new(|| {}),
        initial_paused: false,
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
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "hello.txt", "hello.txt", 12)],
        5,
    )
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
    assert!(runtime.is_mount_denied());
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
    assert!(runtime.is_mount_denied());
    assert!(runtime.is_verifying_revocation());
    assert!(runtime.mount_lifecycle_state().verifying_revocation);

    // Concurrent mount attempts are blocked without ever calling OsMountPort::mount.
    let err = runtime.mount().await.unwrap_err();
    assert!(matches!(err, RuntimeError::BlockedByGuard(_)));
    assert_eq!(h.mount_port.mount_calls(), 0);
}

#[tokio::test]
async fn mount_lifecycle_serializes_mounts_tears_down_mid_mount_denial_and_retains_on_teardown_failure(
) {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mp = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_lifecycle_races");
    let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let lifecycle = Arc::new(MountLifecycle::new(Duration::from_secs(2)));
    let shutdown = CancellationToken::new();
    let owner = MountOwner {
        account_key: key.clone(),
        context_id: 1,
    };

    // 1. Mid-mount denial tears down immediately without ever exposing the mount.
    let (entered_rx, release_tx) = mount_port.pause_next_mount();
    let lc1 = Arc::clone(&lifecycle);
    let mp_port1 = Arc::clone(&mount_port);
    let st1 = Arc::clone(&storage);
    let owner1 = owner.clone();
    let mp1 = mp.clone();
    let sd1 = shutdown.clone();
    let ctx1 = make_direct_mount_context(Arc::clone(&storage), &key);
    let mount_task = tokio::spawn(async move {
        lc1.mount(mp_port1.as_ref(), owner1, &mp1, &st1, ctx1, &sd1, || true)
            .await
    });

    entered_rx.await.unwrap();
    lifecycle.deny_mounts(true);

    // Concurrent mount() fails immediately without calling OsMountPort::mount again.
    let calls_during_deny = mount_port.mount_calls();
    assert!(matches!(
        lifecycle
            .mount(
                mount_port.as_ref(),
                owner.clone(),
                &mp,
                &storage,
                make_direct_mount_context(Arc::clone(&storage), &key),
                &shutdown,
                || true,
            )
            .await,
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert_eq!(mount_port.mount_calls(), calls_during_deny);

    // unmount(true, false) MUST preserve an active verifying_revocation flag (Minor I).
    assert!(lifecycle.is_verifying_revocation());
    assert!(lifecycle.deny_mounts(false).is_none());
    assert!(lifecycle.is_verifying_revocation());

    release_tx.send(()).unwrap();
    assert!(matches!(
        mount_task.await.unwrap(),
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert!(!lifecycle.is_mounted());
    let torn_down = mount_port.last_session().unwrap();
    assert!(!torn_down.is_mounted());
    assert_eq!(torn_down.unmount_calls(), 1);
    assert_eq!(torn_down.revocation_started_count(), 1);

    // 2. ABA deny -> allow flip while a mount is in flight still tears down the stale mount.
    lifecycle.allow_mounts();
    let (entered_rx2, release_tx2) = mount_port.pause_next_mount();
    let lc2 = Arc::clone(&lifecycle);
    let mp_port2 = Arc::clone(&mount_port);
    let st2 = Arc::clone(&storage);
    let owner2 = owner.clone();
    let mp2 = mp.clone();
    let sd2 = shutdown.clone();
    let ctx2 = make_direct_mount_context(Arc::clone(&storage), &key);
    let aba_task = tokio::spawn(async move {
        lc2.mount(mp_port2.as_ref(), owner2, &mp2, &st2, ctx2, &sd2, || true)
            .await
    });
    entered_rx2.await.unwrap();
    lifecycle.deny_mounts(true);
    lifecycle.allow_mounts();
    release_tx2.send(()).unwrap();
    assert!(matches!(
        aba_task.await.unwrap(),
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert!(!lifecycle.is_mounted());
    assert_eq!(mount_port.last_session().unwrap().unmount_calls(), 1);

    // 3. Major A: If mid-mount teardown fails, session is retained with mount_denied=true
    //    and error states the drive is still mounted so unmount() can retry cleanly!
    mount_port.fail_next_session_unmount("EBUSY open fd");
    let (entered_rx3, release_tx3) = mount_port.pause_next_mount();
    let lc3 = Arc::clone(&lifecycle);
    let mp_port3 = Arc::clone(&mount_port);
    let st3 = Arc::clone(&storage);
    let owner3 = owner.clone();
    let mp3 = mp.clone();
    let sd3 = shutdown.clone();
    let ctx3 = make_direct_mount_context(Arc::clone(&storage), &key);
    let fail_td_task = tokio::spawn(async move {
        lc3.mount(mp_port3.as_ref(), owner3, &mp3, &st3, ctx3, &sd3, || true)
            .await
    });
    entered_rx3.await.unwrap();
    lifecycle.deny_mounts(true);
    release_tx3.send(()).unwrap();

    let err = fail_td_task.await.unwrap().unwrap_err();
    assert!(matches!(err, RuntimeError::Mount(_)));
    assert!(err.to_string().contains("still mounted"));
    assert!(lifecycle.is_mount_denied());
    assert!(lifecycle.is_mounted());
    assert!(lifecycle.has_retained_session());

    // Subsequent unmount() retries and succeeds, clearing the retained session while
    // preserving verifying_revocation until explicitly cleared.
    assert!(lifecycle.unmount(true, false).await.unwrap());
    assert!(!lifecycle.is_mounted());
    assert!(!lifecycle.has_retained_session());
    assert!(lifecycle.is_verifying_revocation());
    lifecycle.finish_revocation_verification(false);
    assert!(!lifecycle.is_verifying_revocation());
    assert!(!lifecycle.is_mount_denied());

    // 4. Two concurrent mount() calls serialize cleanly and only invoke OsMountPort once.
    let before = mount_port.mount_calls();
    let (r1, r2) = tokio::join!(
        lifecycle.mount(
            mount_port.as_ref(),
            owner.clone(),
            &mp,
            &storage,
            make_direct_mount_context(Arc::clone(&storage), &key),
            &shutdown,
            || true,
        ),
        lifecycle.mount(
            mount_port.as_ref(),
            owner.clone(),
            &mp,
            &storage,
            make_direct_mount_context(Arc::clone(&storage), &key),
            &shutdown,
            || true,
        ),
    );
    assert!(r1.is_ok());
    assert!(r2.is_ok());
    assert_eq!(mount_port.mount_calls(), before + 1);
}

#[tokio::test]
async fn mount_lifecycle_detects_dead_session_and_rejects_mismatched_retained_owner() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mp = tmp.path().join("Outpost Drive");
    let key_a = test_account_key("usr_owner_a");
    let key_b = test_account_key("usr_owner_b");
    let storage_a = Arc::new(AccountStorage::open(&roots, &key_a).unwrap());
    let storage_b = Arc::new(AccountStorage::open(&roots, &key_b).unwrap());
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let lifecycle = MountLifecycle::new(Duration::from_secs(2));
    let shutdown = CancellationToken::new();

    let owner_a = MountOwner {
        account_key: key_a.clone(),
        context_id: 1,
    };
    let owner_b = MountOwner {
        account_key: key_b.clone(),
        context_id: 2,
    };

    // Mount A.
    assert!(lifecycle
        .mount(
            mount_port.as_ref(),
            owner_a.clone(),
            &mp,
            &storage_a,
            make_direct_mount_context(Arc::clone(&storage_a), &key_a),
            &shutdown,
            || true,
        )
        .await
        .unwrap());
    let session_a = mount_port.last_session().unwrap();

    // Major D: If session_a dies externally (`is_alive() == false`), lifecycle reports
    // unmounted, finalizes the dead session, and remounts cleanly.
    session_a.set_alive(false);
    assert!(!lifecycle.is_mounted());
    assert!(lifecycle
        .mount(
            mount_port.as_ref(),
            owner_a.clone(),
            &mp,
            &storage_a,
            make_direct_mount_context(Arc::clone(&storage_a), &key_a),
            &shutdown,
            || true,
        )
        .await
        .unwrap());
    assert_eq!(session_a.unmount_calls(), 1);
    assert_eq!(mount_port.mount_calls(), 2);

    // Major C: If session_a2 is still alive and its unmount fails, mounting owner_b
    // MUST refuse and fail closed (never silently reusing owner_a's mount!).
    let session_a2 = mount_port.last_session().unwrap();
    session_a2.fail_next_unmount("still busy");
    let err = lifecycle
        .mount(
            mount_port.as_ref(),
            owner_b.clone(),
            &mp,
            &storage_b,
            make_direct_mount_context(Arc::clone(&storage_b), &key_b),
            &shutdown,
            || true,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Mount(_)));
    assert_eq!(lifecycle.active_owner(), Some(owner_a));

    // Once session_a2 can unmount, mounting owner_b tears down A and mounts B cleanly.
    assert!(lifecycle
        .mount(
            mount_port.as_ref(),
            owner_b.clone(),
            &mp,
            &storage_b,
            make_direct_mount_context(Arc::clone(&storage_b), &key_b),
            &shutdown,
            || true,
        )
        .await
        .unwrap());
    assert!(!session_a2.is_mounted());
    assert_eq!(lifecycle.active_owner(), Some(owner_b));
}

#[tokio::test]
async fn mount_lifecycle_unmount_enforces_outer_timeout_when_op_lock_is_held() {
    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mp = tmp.path().join("Outpost Drive");
    let key = test_account_key("usr_bounded_um");
    let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    // Zero timeout verifies the outer op_lock deadline immediately without wall-clock sleeps.
    let lifecycle = Arc::new(MountLifecycle::new(Duration::ZERO));
    let shutdown = CancellationToken::new();

    // Pause mount() indefinitely while holding op_lock.
    let (entered_rx, _release_tx) = mount_port.pause_next_mount();
    let lc1 = Arc::clone(&lifecycle);
    let mp_port1 = Arc::clone(&mount_port);
    let st1 = Arc::clone(&storage);
    let mp1 = mp.clone();
    let sd1 = shutdown.clone();
    let owner = MountOwner {
        account_key: key.clone(),
        context_id: 1,
    };
    let ctx = make_direct_mount_context(Arc::clone(&storage), &key);
    let _stuck_mount = tokio::spawn(async move {
        let _ = lc1
            .mount(mp_port1.as_ref(), owner, &mp1, &st1, ctx, &sd1, || true)
            .await;
    });
    entered_rx.await.unwrap();

    // Minor K: unmount(true, false) MUST bound waiting on op_lock by unmount_timeout.
    let res = lifecycle.unmount(true, false).await;
    assert!(matches!(res, Err(RuntimeError::Mount(_))));
    assert!(lifecycle.is_mount_denied());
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
    assert!(runtime.is_mounted());
    assert!(session.is_mounted());
    assert!(drain_events(&mut events).is_empty());

    // Second unmount succeeds and emits MountChanged(false).
    let res = runtime.unmount().await.unwrap();
    assert!(!res.mounted);
    assert!(!runtime.is_mounted());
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

    // Major F: Local mutation callback invalidates EffectiveTreeCache + emits PathStatusChanged
    // & StatusChanged WITHOUT synchronously rebuilding EffectiveTree or HydrationSnapshot!
    let gen_before_mut = tree_cache.invalidation_generation();
    let snapshot_loads_before = hydration.load_snapshot_calls();
    mounted_session.trigger_local_mutation();
    assert!(tree_cache.invalidation_generation() > gen_before_mut);
    assert_eq!(hydration.load_snapshot_calls(), snapshot_loads_before);
    let emitted = drain_events(&mut events);
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::PathStatusChanged { .. })));
    assert!(emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::StatusChanged { .. })));

    // Unmount and verify sync_now STILL invalidates EffectiveTreeCache even when unmounted!
    runtime.unmount().await.unwrap();
    assert!(!runtime.is_mounted());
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
async fn reload_account_activates_switches_clears_and_invalidates_tree_cache_even_when_unmounted() {
    let h = TestHarness::new(RuntimeConfig::default());
    let runtime = h.build_runtime();

    let status = runtime.start().await.unwrap();
    assert_eq!(status.sync.state, MountStatus::SignedOut);

    // Minor M: Config pointing to an account with NO credentials and NO completed snapshot
    // stays SignedOut cleanly.
    let key_no_creds = test_account_key("usr_no_creds");
    h.cfg_store
        .save(&config_for_account(&key_no_creds, &h.mountpoint))
        .unwrap();
    let still_signed_out = runtime.reload_account().await.unwrap();
    assert_eq!(still_signed_out.sync.state, MountStatus::SignedOut);
    assert!(!still_signed_out.mounted);

    // Simulate out-of-band `outpost-drive login` writing config + credentials for User A.
    let key_a = test_account_key("usr_reloaded_a");
    h.cfg_store
        .save(&config_for_account(&key_a, &h.mountpoint))
        .unwrap();
    h.creds
        .seed(&key_a, test_credentials(&key_a, "tok_initial", "ref_1"));

    let mut events = runtime.subscribe();
    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    assert!(reloaded.account.signed_in);
    assert_eq!(reloaded.account.user_id.as_deref(), Some("usr_reloaded_a"));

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
    assert!(!runtime.is_mounted());
    h.creds
        .seed(&key_a, test_credentials(&key_a, "tok_rotated", "ref_2"));

    let tree_cache_a = runtime.active_tree_cache().unwrap();
    let gen_before = tree_cache_a.invalidation_generation();
    let _ = runtime.reload_account().await.unwrap();
    assert!(tree_cache_a.invalidation_generation() > gen_before);
    let last_mount = h.mount_port.last_session().unwrap();
    assert_eq!(
        last_mount
            .online_access
            .access_token()
            .unwrap()
            .expose_secret(),
        "tok_rotated"
    );

    // Remount A, then switch config to User B: reload_account() MUST unmount A, drop A,
    // and activate + mount B (Major E).
    runtime.mount().await.unwrap();
    let session_a = h.mount_port.last_session().unwrap();
    let key_b = test_account_key("usr_reloaded_b");
    h.cfg_store
        .save(&config_for_account(&key_b, &h.mountpoint))
        .unwrap();
    h.creds
        .seed(&key_b, test_credentials(&key_b, "tok_b", "ref_b"));

    let switched = runtime.reload_account().await.unwrap();
    assert!(!session_a.is_mounted());
    assert!(h.hydration_factory.dropped_accounts().contains(&key_a));
    assert!(switched.mounted);
    assert_eq!(switched.account.user_id.as_deref(), Some("usr_reloaded_b"));
    let session_b = h.mount_port.last_session().unwrap();
    assert_eq!(session_b.account_key, key_b);

    // Clear config identity + delete durable accounts -> reload_account() detaches B cleanly
    // and transitions back to SignedOut (Major E).
    let mut cleared = h.cfg_store.load().unwrap();
    cleared.clear_account_identity();
    h.cfg_store.save(&cleared).unwrap();
    let _ = std::fs::remove_dir_all(&h.roots.data_root);
    let signed_out = runtime.reload_account().await.unwrap();
    assert!(!session_b.is_mounted());
    assert!(!signed_out.mounted);
    assert_eq!(signed_out.sync.state, MountStatus::SignedOut);
}

#[tokio::test]
async fn reload_account_before_start_is_reused_by_subsequent_start() {
    let key = test_account_key("usr_reload_first");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    let engine_before = runtime.active_offline_engine().unwrap();

    // Major C: Calling start() after reload_account() reuses the existing active account
    // without creating a second OfflineWriteEngine or double-mounting.
    let started = runtime.start().await.unwrap();
    assert!(started.mounted);
    assert!(Arc::ptr_eq(
        &engine_before,
        &runtime.active_offline_engine().unwrap()
    ));
    assert_eq!(h.mount_port.mount_calls(), 1);
}

#[tokio::test]
async fn reload_account_rejects_locked_account_with_status_event_then_mounts_after_unlock() {
    let key = test_account_key("usr_locked_reload");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    outpost_drive_core::storage::test_support::mark_locked(&storage, Some("password_changed"))
        .unwrap();
    drop(storage);

    let runtime = h.build_runtime();
    let status = runtime.start().await.unwrap();
    assert_eq!(status.sync.state, MountStatus::Locked);
    assert!(!status.mounted);

    // Nit 1: Reloading while still locked fails with AccountLocked, never mounts, AND emits StatusChanged.
    let mut events = runtime.subscribe();
    let err = runtime.reload_account().await.unwrap_err();
    assert_eq!(err.code(), "account_locked");
    assert_eq!(h.mount_port.mount_calls(), 0);
    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::StatusChanged {
            state: MountStatus::Locked,
            ..
        }
    )));

    // Same User re-authenticates (clears lock and persists fresh credentials).
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    outpost_drive_core::storage::test_support::clear_locked(&storage).unwrap();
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
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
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
    outpost_drive_core::storage::test_support::set_available_offline_mark(
        &storage,
        &AvailableOfflineMark {
            item_id: "drv_report".to_string(),
            recursive: false,
            marked_at: 1_760_000_000,
            synced_write_etag: Some("etag-drv_report".to_string()),
            synced_content_sha256: Some("sha-drv_report".to_string()),
        },
    )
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

    // Parity Case A: Open dirty file handle in MountLiveState
    mounted_session.set_dirty_item("drv_notes");

    let ipc_dirty = runtime
        .status_batch(&[docs_path.clone(), notes_path.clone()])
        .await
        .unwrap();
    assert_eq!(ipc_dirty.items[0].sync_state, PathSyncState::PendingChanges);
    assert!(ipc_dirty.items[0].has_pending_changes);
    assert_eq!(ipc_dirty.items[1].sync_state, PathSyncState::PendingChanges);
    assert!(ipc_dirty.items[1].has_pending_changes);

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

    // Parity Case B: Vim-style vacated rename (`notes.txt` -> `notes.txt~`)
    mounted_session.set_vacated_item("drv_notes");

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

    // Storage/hydration read error visibility: surfaces MountStatus::Error
    hydration.set_snapshot_error(Some("simulated hydration DB read failure".to_string()));
    let err_batch = runtime
        .status_batch(std::slice::from_ref(&notes_path))
        .await
        .unwrap();
    assert_eq!(err_batch.mount_status, MountStatus::Error);
    assert_eq!(runtime.status().await.sync.state, MountStatus::Error);
}

#[tokio::test]
async fn start_preserves_account_on_transient_mount_failure_and_reuses_it_on_retry() {
    let key = test_account_key("usr_start_retry");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    h.mount_port.fail_next_mount("transient mount error");

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();

    // Major B: First start() fails on transient mount error, KEEPS active account context,
    // records last_error, and emits StatusChanged instead of resetting to SignedOut!
    assert!(matches!(runtime.start().await, Err(RuntimeError::Mount(_))));
    assert!(!runtime.is_mounted());
    let engine_after_fail = runtime
        .active_offline_engine()
        .expect("active account context must be preserved on mount failure");
    let failed_status = runtime.status().await;
    assert!(failed_status.account.signed_in);
    assert!(!failed_status.mounted);
    assert!(failed_status
        .sync
        .last_error
        .as_deref()
        .is_some_and(|e| e.contains("transient mount error")));
    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::StatusChanged {
            mounted: false,
            last_error: Some(_),
            ..
        }
    )));

    // Two concurrent start() retries serialize, REUSE the same single OfflineWriteEngine,
    // clear last_error, and both observe the completed post-mount state!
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
    assert!(s1.sync.last_error.is_none());
    assert!(Arc::ptr_eq(
        &engine_after_fail,
        &runtime.active_offline_engine().unwrap()
    ));
    assert_eq!(h.mount_port.mount_calls(), 2);
}

#[tokio::test]
async fn sync_now_samples_pause_after_lock_aborts_on_shutdown_and_respects_busy_replay() {
    let key = test_account_key("usr_sync_now_guards");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let runtime = h.build_runtime();
    runtime.start().await.unwrap();
    let session = h.gateway.session_for(&key).unwrap();
    let hydration = h.hydration_factory.store_for(&key).unwrap();

    // 1. Major G: Pause while a second sync_now() is queued behind sync_op_lock.
    //    The queued sync_now() MUST sample `paused == true` AFTER acquiring sync_op_lock
    //    and skip sync_delta_or_recover & replay_all!
    let (entered_rx, release_tx) = session.pause_next_sync_delta();
    let rt1 = runtime.clone();
    let sync1 = tokio::spawn(async move { rt1.sync_now(None).await });
    entered_rx.await.unwrap();

    // Queue sync2 behind sync1's sync_op_lock, then pause before releasing sync1.
    let rt2 = runtime.clone();
    let sync2 = tokio::spawn(async move { rt2.sync_now(None).await });
    tokio::task::yield_now().await;
    runtime.pause().await.unwrap();
    release_tx.send(()).unwrap();

    let res1 = sync1.await.unwrap().unwrap();
    assert!(!res1.paused);
    let res2 = sync2.await.unwrap().unwrap();
    assert!(res2.paused);
    assert_eq!(session.sync_calls(), 1);
    assert_eq!(session.replay_calls(), 1);
    assert_eq!(hydration.sync_now_calls().len(), 2);

    // Resume and verify transient `skipped_busy` (409 storage_job_conflict) does NOT
    // promote into `last_error` (matching background supervisor behavior).
    runtime.resume().await.unwrap();
    session.push_replay_result(Ok(ReplayReport {
        skipped_busy: vec![("op_1".to_string(), "409 storage_job_conflict".to_string())],
        ..ReplayReport::default()
    }));
    let busy_res = runtime.sync_now(None).await.unwrap();
    assert!(!busy_res.paused);
    assert_eq!(runtime.status().await.sync.last_error, None);

    // 2. Major G: Shutdown firing mid-sync_now() immediately cancels the in-flight call
    //    instead of hanging on the remote request or marking the runtime online!
    let (entered_rx2, _release_tx2) = session.pause_next_sync_delta();
    let rt3 = runtime.clone();
    let sync3 = tokio::spawn(async move { rt3.sync_now(None).await });
    entered_rx2.await.unwrap();

    runtime.shutdown().await.unwrap();
    let cancelled = sync3.await.unwrap().unwrap_err();
    assert!(matches!(cancelled, RuntimeError::BlockedByGuard(_)));
}

#[tokio::test]
async fn startup_locked_account_drops_hydration_and_reloads_cleanly_after_unlock() {
    let key = test_account_key("usr_startup_locked_reload");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    {
        let storage = AccountStorage::open(&h.roots, &key).unwrap();
        outpost_drive_core::storage::test_support::mark_locked(&storage, Some("admin_lock"))
            .unwrap();
    }

    let runtime = h.build_runtime();
    let startup = runtime.start().await.unwrap();
    assert_eq!(startup.sync.state, MountStatus::Locked);
    assert!(startup.account.locked);
    assert!(!startup.mounted);
    assert!(h.hydration_factory.dropped_accounts().contains(&key));
    assert!(h.hydration_factory.store_for(&key).is_none());

    // Simulate user re-authenticating: clear durable lock and store fresh credentials.
    {
        let storage = AccountStorage::open(&h.roots, &key).unwrap();
        outpost_drive_core::storage::test_support::clear_locked(&storage).unwrap();
    }
    h.creds
        .seed(&key, test_credentials(&key, "tok_unlocked", "ref_unlocked"));

    // Reload opens a fresh Arc<AccountStorage> and MUST succeed cleanly against the
    // strict Arc::ptr_eq InMemoryHydrationStoreFactory!
    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    assert!(reloaded.account.signed_in);
    assert!(!reloaded.account.locked);
    assert!(h.hydration_factory.store_for(&key).is_some());

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn sync_now_preserves_mount_error_when_replay_has_no_errors_and_status_changed_matches_projection(
) {
    let key = test_account_key("usr_status_parity");
    let h = TestHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    {
        let storage = AccountStorage::open(&h.roots, &key).unwrap();
        outpost_drive_core::storage::test_support::replace_remote_tree(
            &storage,
            &[remote_file("drv_f1", "", "doc.txt", "doc.txt", 128)],
            1,
        )
        .unwrap();
    }

    // 1. Mount fails transiently on startup -> records mount_error; sync_now with clean
    //    or skipped_busy replay must preserve that mount_error fallback in last_error.
    h.mount_port.fail_next_mount("fusermount busy");
    let runtime = h.build_runtime();
    assert!(runtime.start().await.is_err());
    let st_err = runtime.status().await;
    assert!(!st_err.mounted);
    assert!(st_err
        .sync
        .last_error
        .as_deref()
        .unwrap_or("")
        .contains("fusermount busy"));

    let session = h.gateway.session_for(&key).unwrap();
    session.push_replay_result(Ok(ReplayReport {
        skipped_busy: vec![("op_1".to_string(), "409 storage_job_conflict".to_string())],
        ..ReplayReport::default()
    }));
    runtime.sync_now(None).await.unwrap();
    assert!(runtime
        .status()
        .await
        .sync
        .last_error
        .as_deref()
        .unwrap_or("")
        .contains("fusermount busy"));

    // 2. Mount succeeds cleanly -> clears mount_error; bring account online via sync_now.
    runtime.mount().await.unwrap();
    runtime.sync_now(None).await.unwrap();
    assert_eq!(runtime.status().await.sync.state, MountStatus::Idle);

    // 3. Active dirty handle alone must NOT flip StatusChanged to Syncing while
    //    PathStatusProjection / status() reports Idle.
    let mounted = h.mount_port.last_session().unwrap();
    let mut events = runtime.subscribe();
    mounted.set_dirty_item("drv_f1");
    mounted.trigger_local_mutation();
    let emitted = drain_events(&mut events);
    let last_status_ev = emitted
        .iter()
        .rev()
        .find_map(|ev| match ev {
            RuntimeEvent::StatusChanged { state, .. } => Some(*state),
            _ => None,
        })
        .expect("StatusChanged must be emitted");
    assert_eq!(runtime.status().await.sync.state, MountStatus::Idle);
    assert_eq!(last_status_ev, MountStatus::Idle);
    mounted.clear_dirty_item("drv_f1");

    // 4. Marking an unhydrated file Available Offline while online flips BOTH status()
    //    and RuntimeEvent::StatusChanged to Syncing!
    let _ = drain_events(&mut events);
    let doc_path = h.mountpoint.join("doc.txt").display().to_string();
    runtime.set_available_offline(&[doc_path]).await.unwrap();
    let emitted = drain_events(&mut events);
    let last_status_ev = emitted
        .iter()
        .rev()
        .find_map(|ev| match ev {
            RuntimeEvent::StatusChanged { state, .. } => Some(*state),
            _ => None,
        })
        .expect("StatusChanged must be emitted after set_available_offline");
    assert_eq!(runtime.status().await.sync.state, MountStatus::Syncing);
    assert_eq!(last_status_ev, MountStatus::Syncing);

    runtime.shutdown().await.unwrap();
}
