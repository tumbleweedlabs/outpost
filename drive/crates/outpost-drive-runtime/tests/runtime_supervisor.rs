//! Pure-Rust integration tests for `DriveRuntime` background supervisor loops:
//! initial/delta sync, always-on SSE while paused, serialized offline replay +
//! storage-busy backoff streak, real-`RevocationCoordinator` lock/wipe/StillValid/
//! crash-resume matrix, `426 app_too_old` non-destructive pause, and daily
//! `UpdateCheckPort` refreshes (Spec #1629 / Ticket #1641).
//!
//! Zero wall-clock sleeps: all timing uses `ManualTimer`, `Notify`, channels,
//! and `oneshot` barriers.

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use common::*;
use outpost_drive_core::auth::OAuthTokenResponse;
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::config::InstanceUrl;
use outpost_drive_core::keystore::SecretString;
use outpost_drive_core::offline::{ReplayConfig, ReplayReport, STATE_QUEUED};
use outpost_drive_core::projection::MountStatus;
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::sse::{AuthExpiredEvent, AuthRevokedEvent, ItemChangedEvent, SseEvent};
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark, StorageRoots};
use outpost_drive_core::updates::{
    CompatibilityState, CompatibilityStatus, UpdateAndCompatibilityStatus, UpdateStatus,
    UpdateStatusKind,
};
use outpost_drive_core::DriveError;
use outpost_drive_runtime::{
    Clock, CredentialStore, DriveRuntime, FilesystemStats, HttpInstanceGateway, HydrationStore,
    HydrationStoreFactory, InstanceGateway, MountedDriveSession, OsMountPort, RuntimeConfig,
    RuntimeConfigStore, RuntimeError, RuntimeEvent, RuntimeTimer, UpdateCheckPort,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Notify};

struct SupervisorHarness {
    _tmp: tempfile::TempDir,
    roots: StorageRoots,
    mountpoint: PathBuf,
    mount_port: Arc<InMemoryMountAdapter>,
    clock: Arc<FakeClock>,
    timer: Arc<ManualTimer>,
    _fs_stats: Arc<FakeFilesystemStats>,
    hydration_factory: Arc<InMemoryHydrationStoreFactory>,
    token_refresh: Arc<InMemoryTokenRefreshPort>,
    gateway: Arc<InMemoryInstanceGateway>,
    creds: Arc<InMemoryCredentialStore>,
    cfg_store: Arc<outpost_drive_runtime::InMemoryRuntimeConfigStore>,
    update_checker: Arc<InMemoryUpdateCheckPort>,
}

impl SupervisorHarness {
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
        let timer = Arc::new(ManualTimer::new());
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
            timer,
            _fs_stats: fs_stats,
            hydration_factory,
            token_refresh,
            gateway,
            creds: Arc::new(InMemoryCredentialStore::new()),
            cfg_store: new_config_store(cfg),
            update_checker: Arc::new(InMemoryUpdateCheckPort::new()),
        }
    }

    fn build_runtime(&self) -> DriveRuntime {
        self.build_runtime_with_replay_config(ReplayConfig::default())
    }

    fn build_runtime_with_replay_config(&self, replay_config: ReplayConfig) -> DriveRuntime {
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
            .update_checker(Arc::clone(&self.update_checker) as Arc<dyn UpdateCheckPort>)
            .clock(Arc::clone(&self.clock) as Arc<dyn Clock>)
            .timer(Arc::clone(&self.timer) as Arc<dyn RuntimeTimer>)
            .replay_config(replay_config)
            .unmount_timeout(Duration::from_secs(2))
            .build()
            .unwrap()
    }
}

async fn recv_until<F>(rx: &mut broadcast::Receiver<RuntimeEvent>, mut predicate: F) -> RuntimeEvent
where
    F: FnMut(&RuntimeEvent) -> bool,
{
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Ok(ev) if predicate(&ev) => return ev,
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("runtime event channel closed before expected event arrived")
                }
            }
        }
    })
    .await
    .expect("timed out waiting for expected RuntimeEvent")
}

// ---------------------------------------------------------------------------
// Slice 1: Background supervisor startup, SSE sync/replay, and paused SSE
// ---------------------------------------------------------------------------

#[tokio::test]
async fn supervisor_starts_initial_sync_sse_replay_and_stops_cleanly_on_shutdown() {
    let key = test_account_key("usr_sup_basic");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx, sse_obs, sse_stream) = InMemoryEventStream::channel_with_observer(Some(10));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    let status = runtime.start().await.unwrap();
    assert!(status.mounted);

    // Wait for supervisor to connect SSE, mark online, and run initial replay + reconcile.
    recv_until(&mut events, |ev| {
        matches!(
            ev,
            RuntimeEvent::StatusChanged {
                online: true,
                state: MountStatus::Idle,
                ..
            }
        )
    })
    .await;

    let session = h.gateway.session_for(&key).unwrap();
    let hydration = h.hydration_factory.store_for(&key).unwrap();
    assert_eq!(session.sync_and_open_sse_calls(), 1);
    assert!(session.replay_calls() >= 1);
    assert!(hydration.reconcile_calls() >= 1);

    // Sending an SSE item-change event wakes background reconcile/replay.
    let before_reconcile = hydration.reconcile_calls();
    let wait_reconcile = hydration.wait_reconcile_called();
    sse_tx
        .send(Ok(SseEvent::ItemChanged(ItemChangedEvent {
            seq: 11,
            pillar: "drive".to_string(),
            resource_type: "file".to_string(),
            resource_id: "drv_1".to_string(),
            parent_id: None,
            etag: Some("etag-2".to_string()),
            op: "updated".to_string(),
        })))
        .unwrap();
    wait_reconcile.await;
    assert!(hydration.reconcile_calls() > before_reconcile);

    // Pausing stops outbound sync/replay on SSE item changes while keeping SSE alive.
    runtime.pause().await.unwrap();
    let replay_after_pause = session.replay_calls();
    let polls_before = sse_obs.poll_count();
    sse_tx
        .send(Ok(SseEvent::ItemChanged(ItemChangedEvent {
            seq: 12,
            pillar: "drive".to_string(),
            resource_type: "file".to_string(),
            resource_id: "drv_2".to_string(),
            parent_id: None,
            etag: Some("etag-3".to_string()),
            op: "updated".to_string(),
        })))
        .unwrap();
    // Wait deterministically until the supervisor pulls the next SSE slot, proving
    // event 12 was fully processed (and skipped while paused) with zero yield_now loops.
    tokio::time::timeout(Duration::from_secs(5), sse_obs.wait_polls(polls_before + 1))
        .await
        .expect("supervisor must consume and ignore paused ItemChanged event");
    assert_eq!(session.replay_calls(), replay_after_pause);

    // Resuming requests a delta pull + replay pass.
    let sync_before_resume = session.sync_calls();
    let wait_replay = session.wait_replay_done();
    runtime.resume().await.unwrap();
    wait_replay.await;
    assert!(session.sync_calls() > sync_before_resume);
    assert!(session.replay_calls() > replay_after_pause);

    drop(sse_tx);
    runtime.shutdown().await.unwrap();
    assert!(!runtime.is_mounted());
}

// ---------------------------------------------------------------------------
// Slice 2: Real-RevocationCoordinator matrix (zero wall-clock sleeps)
// ---------------------------------------------------------------------------

fn ok_token_response(access: &str, refresh: &str) -> OAuthTokenResponse {
    OAuthTokenResponse {
        access_token: SecretString::new(access),
        token_type: "Bearer".to_string(),
        expires_in: 3600,
        refresh_token: Some(SecretString::new(refresh)),
        scope: "drive:rw".to_string(),
        family_id: Some("fam_1".to_string()),
    }
}

#[tokio::test]
async fn sse_auth_revoked_mid_replay_aborts_replay_unmounts_denies_mount_and_wipes() {
    let key = test_account_key("usr_rev_mid_replay");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    let durable_dir = storage.paths().data_dir.clone();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "secret.txt", "secret.txt", 10)],
        3,
    )
    .unwrap();
    drop(storage);

    let (sse_tx, sse_stream) = InMemoryEventStream::channel(Some(3));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    assert!(runtime.is_mounted());

    let session = h.gateway.session_for(&key).unwrap();
    // Wait for initial SSE connection, then arm replay barrier and trigger replay.
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let (replay_entered_rx, _replay_release_tx, replay_aborted_rx) = session.pause_next_replay();
    let mounted_session = h.mount_port.last_session().unwrap();
    mounted_session.trigger_local_mutation();
    tokio::time::timeout(Duration::from_secs(5), replay_entered_rx)
        .await
        .expect("replay should enter mid-flight")
        .unwrap();

    // Hold real RevocationCoordinator's token refresh call to inspect mid-verification invariants.
    let (refresh_entered_rx, refresh_release_tx) = h.token_refresh.pause_next_refresh();
    h.token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Wipe),
            description: "device revoked by user".to_string(),
        }));

    // Deliver SSE auth.revoked while replay is mid-flight!
    sse_tx
        .send(Ok(SseEvent::AuthRevoked(AuthRevokedEvent {
            reason: "device_revoked".to_string(),
        })))
        .unwrap();

    // 1. In-flight replay MUST be aborted immediately.
    tokio::time::timeout(Duration::from_secs(5), replay_aborted_rx)
        .await
        .expect("in-flight replay must abort immediately on auth.revoked")
        .unwrap();

    // 2. While RevocationCoordinator verification is in flight, drive MUST already be
    //    unmounted and mount_denied MUST block concurrent mount() calls.
    tokio::time::timeout(Duration::from_secs(5), refresh_entered_rx)
        .await
        .expect("RevocationCoordinator must invoke TokenRefreshPort")
        .unwrap();

    assert!(!runtime.is_mounted());
    assert!(!mounted_session.is_mounted());
    assert!(runtime.is_mount_denied());
    assert!(runtime.is_verifying_revocation());
    let mount_calls_before = h.mount_port.mount_calls();
    assert!(matches!(
        runtime.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));
    assert_eq!(h.mount_port.mount_calls(), mount_calls_before);

    // Release confirmed Wipe from TokenRefreshPort.
    refresh_release_tx.send(()).unwrap();

    let revoked_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        revoked_ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Wipe,
            reason: Some("device_revoked".to_string()),
            unmounted: true,
        }
    );

    let status_ev = recv_until(&mut events, |ev| {
        matches!(
            ev,
            RuntimeEvent::StatusChanged {
                state: MountStatus::SignedOut,
                mounted: false,
                ..
            }
        )
    })
    .await;
    assert!(matches!(
        status_ev,
        RuntimeEvent::StatusChanged {
            state: MountStatus::SignedOut,
            mounted: false,
            ..
        }
    ));

    let final_status = runtime.status().await;
    assert!(!final_status.mounted);
    assert!(!final_status.account.signed_in);
    assert!(!final_status.account.locked);
    assert_eq!(final_status.sync.state, MountStatus::SignedOut);
    assert!(!durable_dir.exists());
    assert!(h.creds.load(&key).unwrap().is_none());
    assert!(h.cfg_store.load().unwrap().account_key().unwrap().is_none());
    assert!(h.hydration_factory.dropped_accounts().contains(&key));
    assert!(runtime.mount().await.is_err());

    drop(sse_tx);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn sse_auth_revoked_false_alarm_still_valid_remounts_automatically_and_preserves_data() {
    let key = test_account_key("usr_rev_still_valid");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx1, sse_stream1) = InMemoryEventStream::channel(Some(1));
    let (sse_tx2, sse_stream2) = InMemoryEventStream::channel(Some(2));
    h.gateway.preseed_sse_stream(Box::new(sse_stream1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream2));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    assert_eq!(h.mount_port.mount_calls(), 1);

    // Stage a durable Pending Change to prove zero local data loss on false alarm.
    let engine = runtime.active_offline_engine().unwrap();
    let pending = engine.queue_create_folder(None, "KeepMe").unwrap();

    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let (refresh_entered_rx, refresh_release_tx) = h.token_refresh.pause_next_refresh();
    h.token_refresh
        .push_response(Ok(ok_token_response("tok_rotated", "ref_rotated")));

    sse_tx1
        .send(Ok(SseEvent::AuthRevoked(AuthRevokedEvent {
            reason: "transient_false_alarm".to_string(),
        })))
        .unwrap();

    // Wait for unmount + verification gate.
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::MountChanged { mounted: false, .. })
    })
    .await;
    tokio::time::timeout(Duration::from_secs(5), refresh_entered_rx)
        .await
        .unwrap()
        .unwrap();
    assert!(!runtime.is_mounted());
    assert!(runtime.is_mount_denied());
    assert!(runtime.is_verifying_revocation());
    assert!(matches!(
        runtime.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));

    // Release StillValid -> coordinator clears verification, runtime remounts automatically!
    refresh_release_tx.send(()).unwrap();
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::MountChanged { mounted: true, .. })
    })
    .await;

    assert!(runtime.is_mounted());
    assert!(!runtime.is_mount_denied());
    assert!(!runtime.is_verifying_revocation());
    assert_eq!(h.mount_port.mount_calls(), 2);

    // Rotated credentials persisted, verification marker cleared, Pending Change intact.
    let saved = h.creds.load(&key).unwrap().unwrap();
    assert_eq!(saved.access_token.expose_secret(), "tok_rotated");
    assert_eq!(
        saved.refresh_token.as_ref().unwrap().expose_secret(),
        "ref_rotated"
    );
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    assert!(storage.revocation_verification_pending().unwrap().is_none());
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage, &pending.id)
            .unwrap()
            .is_some()
    );

    let emitted = drain_events(&mut events);
    assert!(!emitted
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::AccountRevoked { .. })));

    drop(sse_tx1);
    drop(sse_tx2);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn offline_invalid_grant_executes_lock_preserving_pending_changes_and_wipe_erasing_durable() {
    // --- Case A: Offline 401 -> invalid_grant(Lock) ---
    let key_lock = test_account_key("usr_offline_lock");
    let h_lock = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_lock.instance_url.to_string()),
        user_id: Some(key_lock.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_lock
        .creds
        .seed(&key_lock, test_credentials(&key_lock, "tok_old", "ref_old"));

    let storage = AccountStorage::open(&h_lock.roots, &key_lock).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "doc.txt", "doc.txt", 12)],
        4,
    )
    .unwrap();
    outpost_drive_core::storage::test_support::set_available_offline_mark(
        &storage,
        &AvailableOfflineMark {
            item_id: "drv_1".to_string(),
            recursive: false,
            marked_at: 1_760_000_000,
            synced_write_etag: Some("etag-drv_1".to_string()),
            synced_content_sha256: Some("sha-drv_1".to_string()),
        },
    )
    .unwrap();
    drop(storage);

    h_lock
        .gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::ApiError {
            status: 401,
            code: "unauthorized".to_string(),
            message: "token expired".to_string(),
        }));
    let (lock_enter, lock_release) = h_lock.token_refresh.pause_next_refresh();
    h_lock
        .token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "password changed".to_string(),
        }));

    let runtime_lock = h_lock.build_runtime();
    let mut events_lock = runtime_lock.subscribe();
    runtime_lock.start().await.unwrap();

    // Stage a real Pending Change before Lock completes to prove Lock preserves it.
    let lock_pending = runtime_lock
        .active_offline_engine()
        .unwrap()
        .queue_create_folder(None, "PreserveUnderLock")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), lock_enter)
        .await
        .unwrap()
        .unwrap();
    lock_release.send(()).unwrap();

    let rev_lock = recv_until(&mut events_lock, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        rev_lock,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("invalid_grant".to_string()),
            unmounted: true,
        }
    );
    let st_lock = runtime_lock.status().await;
    assert!(!st_lock.mounted);
    assert!(st_lock.account.locked);
    assert!(!st_lock.account.signed_in);
    assert_eq!(st_lock.sync.state, MountStatus::Locked);
    assert!(h_lock.creds.load(&key_lock).unwrap().is_none());
    assert!(runtime_lock.is_mount_denied());
    assert!(runtime_lock.mount().await.is_err());

    // Durable tier, Pending Changes & Available Offline marks MUST be preserved under Lock.
    let reopened = AccountStorage::open(&h_lock.roots, &key_lock).unwrap();
    assert!(reopened.lock_status().unwrap().locked);
    assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&reopened, &lock_pending.id)
            .unwrap()
            .is_some()
    );
    runtime_lock.shutdown().await.unwrap();

    // --- Case B: Offline 401 -> invalid_grant(Wipe) ---
    let key_wipe = test_account_key("usr_offline_wipe");
    let h_wipe = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_wipe.instance_url.to_string()),
        user_id: Some(key_wipe.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_wipe
        .creds
        .seed(&key_wipe, test_credentials(&key_wipe, "tok_old", "ref_old"));
    let storage_w = AccountStorage::open(&h_wipe.roots, &key_wipe).unwrap();
    let durable_w = storage_w.paths().data_dir.clone();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage_w,
        &[remote_file("drv_2", "", "wipeme.txt", "wipeme.txt", 8)],
        2,
    )
    .unwrap();
    drop(storage_w);

    h_wipe
        .gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::ApiError {
            status: 401,
            code: "unauthorized".to_string(),
            message: "token expired".to_string(),
        }));
    h_wipe
        .token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Wipe),
            description: "admin wiped device".to_string(),
        }));

    let runtime_wipe = h_wipe.build_runtime();
    let mut events_wipe = runtime_wipe.subscribe();
    runtime_wipe.start().await.unwrap();

    let rev_wipe = recv_until(&mut events_wipe, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        rev_wipe,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Wipe,
            reason: Some("invalid_grant".to_string()),
            unmounted: true,
        }
    );
    let st_wipe = runtime_wipe.status().await;
    assert!(!st_wipe.mounted);
    assert!(!st_wipe.account.signed_in);
    assert!(!st_wipe.account.locked);
    assert_eq!(st_wipe.sync.state, MountStatus::SignedOut);
    assert!(!durable_w.exists());
    assert!(h_wipe.creds.load(&key_wipe).unwrap().is_none());
    assert!(h_wipe
        .cfg_store
        .load()
        .unwrap()
        .account_key()
        .unwrap()
        .is_none());
    runtime_wipe.shutdown().await.unwrap();

    // --- Case C: Direct OAuthInvalidGrant with absent revocation_action fails safe to Lock ---
    let key_default = test_account_key("usr_offline_default_lock");
    let h_def = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_default.instance_url.to_string()),
        user_id: Some(key_default.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_def.creds.seed(
        &key_default,
        test_credentials(&key_default, "tok_old", "ref_old"),
    );
    h_def
        .gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::OAuthInvalidGrant {
            revocation_action: None,
            description: "expired".to_string(),
        }));

    let runtime_def = h_def.build_runtime();
    let mut events_def = runtime_def.subscribe();
    runtime_def.start().await.unwrap();

    let rev_def = recv_until(&mut events_def, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        rev_def,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("invalid_grant".to_string()),
            unmounted: true,
        }
    );
    assert_eq!(runtime_def.status().await.sync.state, MountStatus::Locked);
    runtime_def.shutdown().await.unwrap();
}

#[tokio::test]
async fn crash_resume_verifies_persisted_revocation_verification_pending_before_mounting() {
    // --- Case A: Persisted revocation_verification_pending -> Confirmed Wipe (never mounts) ---
    let key_w = test_account_key("usr_crash_verify_wipe");
    let h_w = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_w.instance_url.to_string()),
        user_id: Some(key_w.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_w.creds
        .seed(&key_w, test_credentials(&key_w, "tok_1", "ref_1"));
    let storage_w = AccountStorage::open(&h_w.roots, &key_w).unwrap();
    let durable_w = storage_w.paths().data_dir.clone();
    storage_w
        .set_revocation_verification_pending(Some("crashed_mid_verify"))
        .unwrap();
    drop(storage_w);

    let (enter_w, release_w) = h_w.token_refresh.pause_next_refresh();
    h_w.token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Wipe),
            description: "revoked".to_string(),
        }));

    let rt_w = h_w.build_runtime();
    let mut ev_w = rt_w.subscribe();
    let start_st = rt_w.start().await.unwrap();
    assert!(!start_st.mounted);
    assert!(start_st.sync.verifying_revocation);
    assert_eq!(h_w.mount_port.mount_calls(), 0);
    assert!(matches!(
        rt_w.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));

    tokio::time::timeout(Duration::from_secs(5), enter_w)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(h_w.mount_port.mount_calls(), 0);
    release_w.send(()).unwrap();

    let revoked = recv_until(&mut ev_w, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        revoked,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Wipe,
            reason: Some("crashed_mid_verify".to_string()),
            unmounted: true,
        }
    );
    assert_eq!(h_w.mount_port.mount_calls(), 0);
    assert!(!durable_w.exists());
    rt_w.shutdown().await.unwrap();

    // --- Case B: Persisted revocation_verification_pending -> StillValid mounts automatically ---
    let key_ok = test_account_key("usr_crash_verify_ok");
    let h_ok = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_ok.instance_url.to_string()),
        user_id: Some(key_ok.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_ok.creds
        .seed(&key_ok, test_credentials(&key_ok, "tok_1", "ref_1"));
    let storage_ok = AccountStorage::open(&h_ok.roots, &key_ok).unwrap();
    storage_ok
        .set_revocation_verification_pending(Some("false_alarm_before_crash"))
        .unwrap();
    drop(storage_ok);

    let (enter_ok, release_ok) = h_ok.token_refresh.pause_next_refresh();
    h_ok.token_refresh
        .push_response(Ok(ok_token_response("tok_resumed", "ref_resumed")));
    let (_sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    h_ok.gateway.preseed_sse_stream(Box::new(sse_stream));

    let rt_ok = h_ok.build_runtime();
    let mut ev_ok = rt_ok.subscribe();
    let start_ok = rt_ok.start().await.unwrap();
    assert!(!start_ok.mounted);
    assert!(start_ok.sync.verifying_revocation);
    assert_eq!(h_ok.mount_port.mount_calls(), 0);

    tokio::time::timeout(Duration::from_secs(5), enter_ok)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        rt_ok.mount().await,
        Err(RuntimeError::BlockedByGuard(_))
    ));
    release_ok.send(()).unwrap();

    recv_until(&mut ev_ok, |ev| {
        matches!(ev, RuntimeEvent::MountChanged { mounted: true, .. })
    })
    .await;
    assert!(rt_ok.is_mounted());
    assert!(!rt_ok.is_mount_denied());
    assert!(!rt_ok.is_verifying_revocation());
    assert_eq!(h_ok.mount_port.mount_calls(), 1);
    assert_eq!(
        h_ok.creds
            .load(&key_ok)
            .unwrap()
            .unwrap()
            .access_token
            .expose_secret(),
        "tok_resumed"
    );
    let reopened_ok = AccountStorage::open(&h_ok.roots, &key_ok).unwrap();
    assert!(reopened_ok
        .revocation_verification_pending()
        .unwrap()
        .is_none());
    rt_ok.shutdown().await.unwrap();
}

#[tokio::test]
async fn paused_mode_keeps_sse_connected_and_executes_revocation_immediately() {
    let key = test_account_key("usr_paused_sse_rev");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx1, sse_stream1) = InMemoryEventStream::channel(Some(1));
    let (sse_tx2, sse_stream2) = InMemoryEventStream::channel(Some(2));
    h.gateway.preseed_sse_stream(Box::new(sse_stream1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream2));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let session = h.gateway.session_for(&key).unwrap();
    assert_eq!(session.sync_and_open_sse_calls(), 1);

    // Pause sync, then drop SSE stream 1 to force a reconnect WHILE paused.
    runtime.pause().await.unwrap();
    let replay_before_reconnect = session.replay_calls();
    drop(sse_tx1);

    // Fire reconnect backoff timer deterministically via ManualTimer.
    let backoff_timer = h
        .timer
        .take_next_matching(|d| d == Duration::from_secs(2))
        .await;
    let wait_sse2 = session.wait_sse_connected();
    assert!(backoff_timer.fire());
    tokio::time::timeout(Duration::from_secs(5), wait_sse2)
        .await
        .expect("paused supervisor must reconnect SSE via open_events_stream");

    // Reconnect while paused MUST use open_events_stream directly without syncing/replaying!
    assert_eq!(session.sync_and_open_sse_calls(), 1);
    assert_eq!(session.open_sse_calls(), 2);
    assert_eq!(session.replay_calls(), replay_before_reconnect);

    // Send auth.revoked while paused -> must immediately unmount + verify + lock!
    h.token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "revoked while paused".to_string(),
        }));
    sse_tx2
        .send(Ok(SseEvent::AuthRevoked(AuthRevokedEvent {
            reason: "paused_device_revoked".to_string(),
        })))
        .unwrap();

    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::MountChanged { mounted: false, .. })
    })
    .await;
    let revoked_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        revoked_ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("paused_device_revoked".to_string()),
            unmounted: true,
        }
    );

    let st = runtime.status().await;
    assert!(!st.mounted);
    assert!(st.account.locked);
    assert_eq!(st.sync.state, MountStatus::Locked);
    assert!(h.creds.load(&key).unwrap().is_none());

    drop(sse_tx2);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn crash_resume_pending_revocation_wipe_without_creds_still_wipes_before_mount() {
    let key = test_account_key("usr_crash_pending_wipe_nocreds");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    // Simulate crash AFTER credentials were deleted mid-wipe: pending_revocation(Wipe)
    // is still durably persisted and MUST finish as Wipe (never degrade to Lock or mount).
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    let durable_dir = storage.paths().data_dir.clone();
    storage
        .set_pending_revocation(RevocationAction::Wipe, Some("crashed_mid_wipe"))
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
    let emitted = drain_events(&mut events);
    assert!(emitted.iter().any(|ev| matches!(
        ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Wipe,
            unmounted: true,
            ..
        }
    )));
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn reload_account_replaces_background_supervisor_for_new_user() {
    let key_a = test_account_key("usr_sup_reload_a");
    let key_b = test_account_key("usr_sup_reload_b");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_a.instance_url.to_string()),
        user_id: Some(key_a.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds
        .seed(&key_a, test_credentials(&key_a, "tok_a", "ref_a"));

    let (sse_tx_a, sse_stream_a) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream_a));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;
    assert_eq!(
        h.gateway
            .session_for(&key_a)
            .unwrap()
            .sync_and_open_sse_calls(),
        1
    );

    // Switch config + credentials to User B and preseed SSE stream for User B.
    h.cfg_store
        .save(&config_for_account(&key_b, &h.mountpoint))
        .unwrap();
    h.creds
        .seed(&key_b, test_credentials(&key_b, "tok_b", "ref_b"));
    let (sse_tx_b, sse_stream_b) = InMemoryEventStream::channel(Some(5));
    h.gateway.preseed_sse_stream(Box::new(sse_stream_b));

    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    assert_eq!(
        reloaded.account.user_id.as_deref(),
        Some("usr_sup_reload_b")
    );

    // User B's background supervisor connects SSE cleanly while User A's supervisor stopped.
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;
    assert_eq!(
        h.gateway
            .session_for(&key_b)
            .unwrap()
            .sync_and_open_sse_calls(),
        1
    );

    drop(sse_tx_a);
    drop(sse_tx_b);
    runtime.shutdown().await.unwrap();
}

// ---------------------------------------------------------------------------
// Slice 3: 426 app_too_old non-destructive pause & daily UpdateCheckPort refresh
// ---------------------------------------------------------------------------

#[tokio::test]
async fn protocol_426_app_too_old_pauses_non_destructively_and_surfaces_compatibility_status() {
    let key = test_account_key("usr_426_too_old");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[remote_file("drv_1", "", "keep.txt", "keep.txt", 100)],
        2,
    )
    .unwrap();
    outpost_drive_core::storage::test_support::set_available_offline_mark(
        &storage,
        &AvailableOfflineMark {
            item_id: "drv_1".to_string(),
            recursive: false,
            marked_at: 1_760_000_000,
            synced_write_etag: Some("etag-drv_1".to_string()),
            synced_content_sha256: Some("sha-drv_1".to_string()),
        },
    )
    .unwrap();
    drop(storage);

    // Preseed 426 on initial connect AND on paused retry to verify no duplicate UpdatesChanged spam.
    h.gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 3,
            message: "Please upgrade Outpost Drive to continue syncing".to_string(),
        }));
    h.gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::ProtocolTooOld {
            min_revision: 3,
            message: "Please upgrade Outpost Drive to continue syncing".to_string(),
        }));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    // Seed auto-cache bytes and a Pending Change so we can assert non-destructive preservation.
    let hydration = h.hydration_factory.store_for(&key).unwrap();
    hydration.set_auto_cache_bytes(4096);
    let pending = runtime
        .active_offline_engine()
        .unwrap()
        .queue_create_folder(None, "PreserveMe")
        .unwrap();

    let upd_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::UpdatesChanged { .. })
    })
    .await;
    let RuntimeEvent::UpdatesChanged { status: upd_status } = upd_ev else {
        unreachable!();
    };
    assert_eq!(
        upd_status.compatibility.state,
        CompatibilityState::ClientTooOld
    );
    assert_eq!(
        upd_status.compatibility.min_drive_protocol_revision,
        Some(3)
    );
    let detail = upd_status.compatibility.detail.as_deref().unwrap_or("");
    assert!(detail.contains("Please upgrade Outpost Drive to continue syncing"));
    assert!(detail.contains("Sync is paused"));

    // Wait for independent UpdateCheckPort task to also run even while blocked by 426.
    let _daily_timer = tokio::time::timeout(
        Duration::from_secs(5),
        h.timer
            .take_next_matching(|d| d == Duration::from_secs(86_400)),
    )
    .await
    .expect("daily update check must run even when SSE is blocked by 426");
    let update_inputs = h.update_checker.recorded_inputs();
    assert!(!update_inputs.is_empty());
    assert_eq!(update_inputs[0].protocol_too_old_min_revision, Some(3));
    assert_eq!(
        update_inputs[0].protocol_too_old_message.as_deref(),
        Some("Please upgrade Outpost Drive to continue syncing")
    );

    // Verify status() surfaces ClientTooOld and non-destructive pause while staying mounted!
    let rt_status = runtime.status().await;
    assert!(rt_status.mounted);
    assert!(rt_status.account.signed_in);
    assert!(!rt_status.account.locked);
    assert!(rt_status.sync.paused);
    assert_eq!(rt_status.sync.state, MountStatus::Paused);
    assert_eq!(
        rt_status.updates.as_ref().map(|u| &u.compatibility),
        Some(&upd_status.compatibility)
    );

    // Mount status override is "paused", credentials/cache/Pending Changes all preserved.
    let mounted = h.mount_port.last_session().unwrap();
    assert_eq!(
        mounted.live_state().mount_status_override.as_deref(),
        Some("paused")
    );
    assert!(h.creds.load(&key).unwrap().is_some());
    assert_eq!(hydration.cache_status().unwrap().auto_cache_bytes, 4096);
    let reopened = AccountStorage::open(&h.roots, &key).unwrap();
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&reopened, &pending.id)
            .unwrap()
            .is_some()
    );
    assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);
    assert!(!reopened.lock_status().unwrap().locked);

    // Drain events, fire reconnect backoff timer (2s) -> second identical 426 MUST NOT
    // emit a duplicate UpdatesChanged event.
    let _ = drain_events(&mut events);
    let backoff1 = h
        .timer
        .take_next_matching(|d| d == Duration::from_secs(2))
        .await;
    assert!(backoff1.fire());
    let _backoff2 = h
        .timer
        .take_next_matching(|d| d == Duration::from_secs(4))
        .await;

    let retry_events = drain_events(&mut events);
    assert!(!retry_events
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::UpdatesChanged { .. })));
    assert!(!retry_events
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::AccountRevoked { .. })));

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn daily_update_check_port_refresh_emits_updates_changed_only_when_status_changes() {
    let key = test_account_key("usr_daily_updates");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let status_up_to_date = default_update_status();
    let status_available = UpdateAndCompatibilityStatus::from_parts(
        CompatibilityStatus::default(),
        UpdateStatus {
            state: UpdateStatusKind::UpdateAvailable,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            latest_version: Some("9.9.0".to_string()),
            release_tag: Some("drive-v9.9.0".to_string()),
            release_url: Some(
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v9.9.0".to_string(),
            ),
            published_at: Some("2026-06-01T00:00:00Z".to_string()),
            last_checked_at_unix: Some(1_760_172_800),
            next_check_after_unix: Some(1_760_259_200),
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: Some("Outpost Drive 9.9.0 is available".to_string()),
            notice_detail: None,
            last_error: None,
        },
    );

    h.update_checker.push_response(status_up_to_date.clone());
    h.update_checker.push_response(status_up_to_date.clone());
    h.update_checker.push_response(status_available.clone());

    let (sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    // 1. Initial check emits UpdatesChanged(UpToDate).
    let ev1 = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::UpdatesChanged { .. })
    })
    .await;
    assert_eq!(
        ev1,
        RuntimeEvent::UpdatesChanged {
            status: Box::new(status_up_to_date.clone()),
        }
    );
    assert_eq!(
        runtime.status().await.updates.as_ref(),
        Some(&status_up_to_date)
    );

    // 2. First 24-hour tick returns identical UpToDate -> UpdateCheckPort is called,
    //    but NO duplicate UpdatesChanged event is emitted.
    let _ = drain_events(&mut events);
    let daily_timer1 = h
        .timer
        .take_next_matching(|d| d == Duration::from_secs(86_400))
        .await;
    let wait_call2 = h.update_checker.wait_called();
    assert!(daily_timer1.fire());
    tokio::time::timeout(Duration::from_secs(5), wait_call2)
        .await
        .expect("daily tick #1 must invoke UpdateCheckPort");

    // Wait for the next 24h timer to be armed so tick #1's post-check code has finished.
    let daily_timer2 = h
        .timer
        .take_next_matching(|d| d == Duration::from_secs(86_400))
        .await;
    let tick1_events = drain_events(&mut events);
    assert!(!tick1_events
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::UpdatesChanged { .. })));

    // 3. Second 24-hour tick discovers 9.9.0 -> emits UpdatesChanged and updates status().
    assert!(daily_timer2.fire());
    let ev2 = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::UpdatesChanged { .. })
    })
    .await;
    assert_eq!(
        ev2,
        RuntimeEvent::UpdatesChanged {
            status: Box::new(status_available.clone()),
        }
    );
    assert_eq!(
        runtime.status().await.updates.as_ref(),
        Some(&status_available)
    );

    let recorded = h.update_checker.recorded_inputs();
    assert_eq!(recorded.len(), 3);
    assert!(recorded
        .iter()
        .all(|inp| inp.signed_in && inp.instance_meta.is_some()));

    drop(sse_tx);
    runtime.shutdown().await.unwrap();
}

// ---------------------------------------------------------------------------
// Slice 4: Real OfflineWriteEngine replay + storage-busy backoff via
//          HttpInstanceGateway + in-process loopback mock HTTP server
// ---------------------------------------------------------------------------

#[tokio::test]
async fn real_offline_engine_replay_and_storage_busy_backoff_progression_reset_pause_and_clean_clear(
) {
    let busy_flag = Arc::new(AtomicBool::new(true));
    let busy_patch_calls = Arc::new(AtomicUsize::new(0));
    let ok_patch_calls = Arc::new(AtomicUsize::new(0));
    let server_shutdown = Arc::new(Notify::new());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let busy_srv = Arc::clone(&busy_flag);
    let busy_calls_srv = Arc::clone(&busy_patch_calls);
    let ok_calls_srv = Arc::clone(&ok_patch_calls);
    let shutdown_srv = Arc::clone(&server_shutdown);
    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let busy = Arc::clone(&busy_srv);
            let busy_calls = Arc::clone(&busy_calls_srv);
            let ok_calls = Arc::clone(&ok_calls_srv);
            let sd = Arc::clone(&shutdown_srv);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos + 4;
                            }
                        }
                    }
                };
                let header_str = String::from_utf8_lossy(&buf[..header_end - 4]).to_string();
                let first_line = header_str.lines().next().unwrap_or("");
                let content_len = header_str
                    .lines()
                    .skip(1)
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.trim()
                            .eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len() < header_end + content_len {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }

                // Keep SSE connection open until test shutdown so replay loops run live!
                if first_line.starts_with("GET /api/v1/events") {
                    let sse_head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Outpost-Latest-Seq: 1\r\nConnection: close\r\n\r\n: ping\n\n";
                    if stream.write_all(sse_head.as_bytes()).await.is_ok() {
                        let _ = stream.flush().await;
                        sd.notified().await;
                    }
                    let _ = stream.shutdown().await;
                    return;
                }

                let (status, ct, extra, body) = if first_line.starts_with("GET /api/v1/meta ") {
                    (
                        "200 OK",
                        "application/json",
                        "",
                        r#"{"instance_name":"Loopback","server_version":"1.2.0","api_version":"1","drive_protocol_revision":1,"min_drive_protocol_revision":1,"warn_drive_protocol_revision":1,"capabilities":["drive_oauth"],"initialized":true,"oauth":{"authorization_endpoint":"/oauth/authorize","token_endpoint":"/api/v1/oauth/token","revocation_endpoint":"/api/v1/oauth/revoke"}}"#,
                    )
                } else if first_line.starts_with("GET /api/v1/me/capabilities ") {
                    (
                        "200 OK",
                        "application/json",
                        "",
                        r#"{"features":{"external_lookups":false}}"#,
                    )
                } else if first_line.starts_with("GET /api/v1/sync/changes") {
                    (
                        "200 OK",
                        "application/json",
                        "",
                        r#"{"items":[],"latest_seq":1,"has_more":false}"#,
                    )
                } else if first_line.starts_with("GET /api/v1/drive/items?recursive=true") {
                    (
                        "200 OK",
                        "application/json",
                        "X-Outpost-Latest-Seq: 1\r\n",
                        r#"{"items":[{"id":"itm_busy","parent_id":"","name":"busy.md","path":"busy.md","kind":"file","size_bytes":64,"write_etag":"\"etag-busy-1\"","modified_at":"2026-01-01T00:00:00Z"},{"id":"itm_ok","parent_id":"","name":"ok.md","path":"ok.md","kind":"file","size_bytes":64,"write_etag":"\"etag-ok-1\"","modified_at":"2026-01-01T00:00:00Z"}],"next_cursor":null}"#,
                    )
                } else if first_line.starts_with("GET /api/v1/drive/jobs") {
                    ("200 OK", "application/json", "", r#"{"jobs":[]}"#)
                } else if first_line.starts_with("PATCH /api/v1/drive/items/itm_busy ") {
                    busy_calls.fetch_add(1, Ordering::SeqCst);
                    if busy.load(Ordering::SeqCst) {
                        (
                            "409 Conflict",
                            "application/problem+json",
                            "",
                            r#"{"code":"storage_job_conflict","detail":"storage busy"}"#,
                        )
                    } else {
                        (
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"id":"itm_busy","parent_id":"","name":"busy2.md","kind":"file","size_bytes":64,"path":"busy2.md","write_etag":"\"etag-busy-2\""}"#,
                        )
                    }
                } else if first_line.starts_with("PATCH /api/v1/drive/items/itm_ok ") {
                    ok_calls.fetch_add(1, Ordering::SeqCst);
                    (
                        "200 OK",
                        "application/json",
                        "",
                        r#"{"id":"itm_ok","parent_id":"","name":"ok2.md","kind":"file","size_bytes":64,"path":"ok2.md","write_etag":"\"etag-ok-2\""}"#,
                    )
                } else {
                    (
                        "404 Not Found",
                        "application/problem+json",
                        "",
                        r#"{"code":"not_found"}"#,
                    )
                };

                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = AccountKey::new(
        InstanceUrl::parse(&format!("http://{addr}")).unwrap(),
        "usr_busy_http",
    )
    .unwrap();

    // Seed remote items + initial cursor so sync_and_open_sse runs a fast delta sync.
    let storage = AccountStorage::open(&roots, &key).unwrap();
    outpost_drive_core::storage::test_support::replace_remote_tree(
        &storage,
        &[
            remote_file("itm_busy", "", "busy.md", "busy.md", 64),
            remote_file("itm_ok", "", "ok.md", "ok.md", 64),
        ],
        1,
    )
    .unwrap();
    drop(storage);

    let clock = Arc::new(FakeClock::default());
    let timer = Arc::new(ManualTimer::new());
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
        .timer(Arc::clone(&timer) as Arc<dyn RuntimeTimer>)
        .replay_config(ReplayConfig {
            storage_busy_retry_delay: Duration::from_millis(500),
            max_storage_busy_retries: 0,
            ..ReplayConfig::default()
        })
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    // Wait for real HttpInstanceGateway to connect SSE, then queue `itm_busy` rename!
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let engine = runtime.active_offline_engine().unwrap();
    let busy_op = engine.queue_rename("itm_busy", "busy2.md").unwrap();
    let mounted = mount_port.last_session().unwrap();
    mounted.trigger_local_mutation();

    // --- 1. Backoff streak progression (no progress): 500ms -> 1000ms -> 2000ms ---
    let t1 = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d < Duration::from_secs(10)),
    )
    .await
    .expect("pass 1 busy retry timer");
    assert_eq!(t1.duration, Duration::from_millis(500));
    assert_eq!(busy_patch_calls.load(Ordering::SeqCst), 1);
    assert!(runtime.status().await.sync.last_error.is_none());
    let storage_check = AccountStorage::open(&roots, &key).unwrap();
    assert_eq!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage_check, &busy_op.id)
            .unwrap()
            .unwrap()
            .state,
        STATE_QUEUED
    );

    assert!(t1.fire());
    let t2 = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d < Duration::from_secs(10)),
    )
    .await
    .expect("pass 2 busy retry timer");
    assert_eq!(t2.duration, Duration::from_millis(1000));
    assert_eq!(busy_patch_calls.load(Ordering::SeqCst), 2);

    assert!(t2.fire());
    let t3 = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d < Duration::from_secs(10)),
    )
    .await
    .expect("pass 3 busy retry timer");
    assert_eq!(t3.duration, Duration::from_millis(2000));
    assert_eq!(busy_patch_calls.load(Ordering::SeqCst), 3);

    // --- 2. Progress reset: `itm_ok` completes in same pass -> streak resets to 500ms! ---
    let ok_op = engine.queue_rename("itm_ok", "ok2.md").unwrap();
    assert!(t3.fire());
    let t4 = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d < Duration::from_secs(10)),
    )
    .await
    .expect("pass 4 progress-reset busy retry timer");
    assert_eq!(t4.duration, Duration::from_millis(500));
    assert_eq!(ok_patch_calls.load(Ordering::SeqCst), 1);
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage_check, &ok_op.id)
            .unwrap()
            .is_none()
    );
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage_check, &busy_op.id)
            .unwrap()
            .is_some()
    );

    // --- 3. Pause cancellation: pausing immediately cancels armed busy timer & resets streak ---
    runtime.pause().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), timer.wait_cancelled(&t4))
        .await
        .expect("pause must cancel armed busy-retry timer immediately");
    assert!(t4.is_cancelled());
    assert!(timer
        .active_durations()
        .into_iter()
        .all(|d| d >= Duration::from_secs(10)));

    // --- 4. Clean-pass clear: resume while busy arms 500ms, then clearing busy finishes cleanly
    //        and leaves zero busy-retry timers armed! ---
    runtime.resume().await.unwrap();
    let t5 = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d < Duration::from_secs(10)),
    )
    .await
    .expect("resumed busy retry timer");
    assert_eq!(t5.duration, Duration::from_millis(500));

    let _ = drain_events(&mut events);
    busy_flag.store(false, Ordering::SeqCst);
    assert!(t5.fire());

    recv_until(&mut events, |ev| {
        matches!(
            ev,
            RuntimeEvent::StatusChanged {
                pending_changes_count: 0,
                active_transfers: 0,
                ..
            }
        )
    })
    .await;

    assert!(storage_check.list_pending_changes().unwrap().is_empty());
    assert!(timer
        .active_durations()
        .into_iter()
        .all(|d| d >= Duration::from_secs(10)));

    server_shutdown.notify_waiters();
    runtime.shutdown().await.unwrap();
    server_task.abort();
}

// ---------------------------------------------------------------------------
// Slice 5: Edge-case concurrency, backoff, teardown-retry & real-HTTP 426 tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn sse_auth_revoked_aborts_in_flight_sync_now_and_waits_for_sync_op_lock() {
    let key = test_account_key("usr_rev_during_sync_now");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let session = h.gateway.session_for(&key).unwrap();
    // Wait for initial replay to finish so `sync_now()` acquires `sync_op_lock`.
    let (sync_entered_rx, _sync_release_tx) = session.pause_next_sync_delta();
    let rt_sync = runtime.clone();
    let sync_task = tokio::spawn(async move { rt_sync.sync_now(None).await });
    tokio::time::timeout(Duration::from_secs(5), sync_entered_rx)
        .await
        .expect("sync_now should enter sync_delta_or_recover")
        .unwrap();

    // Send SSE auth.revoked while sync_now() holds sync_op_lock!
    h.token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "revoked mid sync_now".to_string(),
        }));
    sse_tx
        .send(Ok(SseEvent::AuthRevoked(AuthRevokedEvent {
            reason: "revoked_mid_sync_now".to_string(),
        })))
        .unwrap();

    // sync_now() MUST abort immediately with BlockedByGuard so revocation proceeds cleanly!
    let sync_res = tokio::time::timeout(Duration::from_secs(5), sync_task)
        .await
        .expect("sync_now must abort immediately on auth.revoked")
        .unwrap();
    assert!(matches!(sync_res, Err(RuntimeError::BlockedByGuard(_))));

    let rev_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        rev_ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("revoked_mid_sync_now".to_string()),
            unmounted: true,
        }
    );

    drop(sse_tx);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn pause_during_in_flight_replay_aborts_replay_and_never_arms_busy_timer() {
    let key = test_account_key("usr_pause_mid_replay");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime_with_replay_config(ReplayConfig {
        storage_busy_retry_delay: Duration::from_millis(500),
        max_storage_busy_retries: 0,
        ..ReplayConfig::default()
    });
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    let session = h.gateway.session_for(&key).unwrap();
    session.push_replay_result(Ok(ReplayReport {
        skipped_busy: vec![("op_1".to_string(), "409 busy".to_string())],
        ..ReplayReport::default()
    }));
    let (replay_entered_rx, _replay_release_tx, replay_aborted_rx) = session.pause_next_replay();
    h.mount_port
        .last_session()
        .unwrap()
        .trigger_local_mutation();
    tokio::time::timeout(Duration::from_secs(5), replay_entered_rx)
        .await
        .expect("replay should enter mid-flight")
        .unwrap();

    // Pausing mid-replay MUST abort the background replay immediately and arm zero busy timers.
    runtime.pause().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), replay_aborted_rx)
        .await
        .expect("pause must abort in-flight background replay")
        .unwrap();
    assert!(h
        .timer
        .active_durations()
        .into_iter()
        .all(|d| d >= Duration::from_secs(10)));

    drop(sse_tx);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn repeated_auth_expired_applies_reconnect_backoff_until_healthy_sse_resets() {
    let key = test_account_key("usr_repeated_auth_expired");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (tx1, s1) = InMemoryEventStream::channel(Some(1));
    let (tx2, s2) = InMemoryEventStream::channel(Some(2));
    let (tx3, s3) = InMemoryEventStream::channel(Some(3));
    let (tx4, s4) = InMemoryEventStream::channel(Some(4));
    h.gateway.preseed_sse_stream(Box::new(s1));
    h.gateway.preseed_sse_stream(Box::new(s2));
    h.gateway.preseed_sse_stream(Box::new(s3));
    h.gateway.preseed_sse_stream(Box::new(s4));

    h.token_refresh
        .push_response(Ok(ok_token_response("tok_2", "ref_2")));
    h.token_refresh
        .push_response(Ok(ok_token_response("tok_3", "ref_3")));
    h.token_refresh
        .push_response(Ok(ok_token_response("tok_4", "ref_4")));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;
    let session = h.gateway.session_for(&key).unwrap();
    assert_eq!(session.open_sse_calls(), 1);

    // 1st auth.expired: immediate reconnect (zero backoff timer armed).
    let wait_s2 = session.wait_sse_connected();
    tx1.send(Ok(SseEvent::AuthExpired(AuthExpiredEvent {
        reason: "exp_1".to_string(),
    })))
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), wait_s2)
        .await
        .expect("first auth.expired must reconnect immediately");
    assert_eq!(session.open_sse_calls(), 2);

    // 2nd consecutive auth.expired with no healthy events: MUST back off (2s timer)!
    tx2.send(Ok(SseEvent::AuthExpired(AuthExpiredEvent {
        reason: "exp_2".to_string(),
    })))
    .unwrap();
    let backoff1 = tokio::time::timeout(
        Duration::from_secs(5),
        h.timer.take_next_matching(|d| d == Duration::from_secs(2)),
    )
    .await
    .expect("repeated auth.expired must arm 2s reconnect backoff instead of hot-looping");
    assert_eq!(session.open_sse_calls(), 2);

    let wait_s3 = session.wait_sse_connected();
    assert!(backoff1.fire());
    tokio::time::timeout(Duration::from_secs(5), wait_s3)
        .await
        .expect("firing 2s backoff must reconnect stream 3");
    assert_eq!(session.open_sse_calls(), 3);

    // Deliver a healthy item event on stream 3, which resets the auth-reconnect throttle,
    // so the next auth.expired reconnects immediately again!
    tx3.send(Ok(SseEvent::ItemChanged(ItemChangedEvent {
        seq: 10,
        pillar: "drive".to_string(),
        resource_type: "file".to_string(),
        resource_id: "drv_1".to_string(),
        parent_id: None,
        etag: Some("etag-10".to_string()),
        op: "updated".to_string(),
    })))
    .unwrap();
    let wait_s4 = session.wait_sse_connected();
    tx3.send(Ok(SseEvent::AuthExpired(AuthExpiredEvent {
        reason: "exp_after_healthy".to_string(),
    })))
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), wait_s4)
        .await
        .expect("healthy SSE event must reset auth-reconnect throttle");
    assert_eq!(session.open_sse_calls(), 4);

    drop(tx1);
    drop(tx2);
    drop(tx3);
    drop(tx4);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn busy_unmount_during_reload_account_recovers_cleanly_with_live_supervisor() {
    let key_a = test_account_key("usr_busy_reload_a");
    let key_b = test_account_key("usr_busy_reload_b");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_a.instance_url.to_string()),
        user_id: Some(key_a.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds
        .seed(&key_a, test_credentials(&key_a, "tok_a", "ref_a"));
    let (tx_a1, s_a1) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(s_a1));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    // Make A's next unmount fail (busy), then switch config to User B and call reload_account().
    let session_a = h.mount_port.last_session().unwrap();
    session_a.fail_next_unmount("EBUSY open fd");
    h.cfg_store
        .save(&config_for_account(&key_b, &h.mountpoint))
        .unwrap();
    h.creds
        .seed(&key_b, test_credentials(&key_b, "tok_b", "ref_b"));

    let err = runtime.reload_account().await.unwrap_err();
    assert!(matches!(err, RuntimeError::Mount(_)));

    // Now switch config back to A (whose context had logout_cancel cancelled during the failed
    // detach attempt!): reload_account() MUST cleanly rebuild A's context and start a live
    // supervisor instead of leaving A active with a cancelled token and no supervisor!
    h.cfg_store
        .save(&config_for_account(&key_a, &h.mountpoint))
        .unwrap();
    let (tx_a2, s_a2) = InMemoryEventStream::channel(Some(2));
    h.gateway.preseed_sse_stream(Box::new(s_a2));

    let recovered = runtime.reload_account().await.unwrap();
    assert!(recovered.mounted);
    assert_eq!(
        recovered.account.user_id.as_deref(),
        Some("usr_busy_reload_a")
    );
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    drop(tx_a1);
    drop(tx_a2);
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn crash_resume_pending_revocation_lock_and_failed_teardown_retries_until_account_revoked() {
    // --- Part 1: Crash-resume persisted pending_revocation(Lock) before mounting ---
    let key_lock = test_account_key("usr_crash_pending_lock");
    let h_lock = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_lock.instance_url.to_string()),
        user_id: Some(key_lock.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_lock
        .creds
        .seed(&key_lock, test_credentials(&key_lock, "tok_1", "ref_1"));
    let st_lock = AccountStorage::open(&h_lock.roots, &key_lock).unwrap();
    st_lock
        .set_pending_revocation(RevocationAction::Lock, Some("crashed_mid_lock"))
        .unwrap();
    drop(st_lock);

    let rt_lock = h_lock.build_runtime();
    let mut ev_lock = rt_lock.subscribe();
    let started = rt_lock.start().await.unwrap();
    assert!(!started.mounted);
    assert!(started.account.locked);
    assert_eq!(started.sync.state, MountStatus::Locked);
    assert_eq!(h_lock.mount_port.mount_calls(), 0);
    assert!(h_lock.creds.load(&key_lock).unwrap().is_none());
    assert!(drain_events(&mut ev_lock).iter().any(|ev| matches!(
        ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            unmounted: true,
            ..
        }
    )));
    rt_lock.shutdown().await.unwrap();

    // --- Part 2: Transient keystore delete error during revocation teardown retries with backoff
    //             and emits AccountRevoked once teardown succeeds ---
    let key_retry = test_account_key("usr_rev_teardown_retry");
    let h_retry = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key_retry.instance_url.to_string()),
        user_id: Some(key_retry.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h_retry
        .creds
        .seed(&key_retry, test_credentials(&key_retry, "tok_1", "ref_1"));
    h_retry
        .creds
        .set_delete_error(Some("keyring temporarily locked".to_string()));
    h_retry
        .gateway
        .preseed_sse_error(RuntimeError::Core(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "revoked".to_string(),
        }));

    let rt_retry = h_retry.build_runtime();
    let mut ev_retry = rt_retry.subscribe();
    rt_retry.start().await.unwrap();

    // Wait for teardown retry backoff timer (2s) -> drive is unmounted, mount_denied is true,
    // and AccountRevoked has NOT been emitted yet because teardown hasn't completed!
    let retry_timer = tokio::time::timeout(
        Duration::from_secs(5),
        h_retry
            .timer
            .take_next_matching(|d| d == Duration::from_secs(2)),
    )
    .await
    .expect("failed revocation teardown must arm retry backoff timer");
    assert!(!rt_retry.is_mounted());
    assert!(rt_retry.is_mount_denied());
    assert!(!drain_events(&mut ev_retry)
        .iter()
        .any(|ev| matches!(ev, RuntimeEvent::AccountRevoked { .. })));

    // Clear the transient keystore error and fire retry timer -> teardown completes and emits AccountRevoked!
    h_retry.creds.set_delete_error(None);
    assert!(retry_timer.fire());
    let rev_ev = recv_until(&mut ev_retry, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        rev_ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("invalid_grant".to_string()),
            unmounted: true,
        }
    );
    assert!(rt_retry.status().await.account.locked);
    rt_retry.shutdown().await.unwrap();
}

#[tokio::test]
async fn verification_transient_error_and_426_keep_mount_denied_and_retry_until_resolved() {
    let key = test_account_key("usr_verify_retry_426");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));
    let storage = AccountStorage::open(&h.roots, &key).unwrap();
    storage
        .set_revocation_verification_pending(Some("verify_retry"))
        .unwrap();
    drop(storage);

    // 1st attempt: transient 503 error; 2nd attempt: 426 app_too_old; 3rd attempt: StillValid!
    h.token_refresh.push_response(Err(DriveError::ApiError {
        status: 503,
        code: "unavailable".to_string(),
        message: "server restarting".to_string(),
    }));
    h.token_refresh
        .push_response(Err(DriveError::ProtocolTooOld {
            min_revision: 4,
            message: "Upgrade required during verification".to_string(),
        }));
    h.token_refresh
        .push_response(Ok(ok_token_response("tok_ok", "ref_ok")));
    let (_sse_tx, sse_stream) = InMemoryEventStream::channel(Some(1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    let st = runtime.start().await.unwrap();
    assert!(!st.mounted);
    assert!(st.sync.verifying_revocation);

    // After 1st attempt (503): 2s backoff armed, mount stays denied.
    let b1 = tokio::time::timeout(
        Duration::from_secs(5),
        h.timer.take_next_matching(|d| d == Duration::from_secs(2)),
    )
    .await
    .expect("transient verification error must arm 2s backoff");
    assert!(runtime.is_mount_denied());
    assert!(runtime.is_verifying_revocation());
    assert_eq!(h.mount_port.mount_calls(), 0);

    // Fire b1 -> 2nd attempt hits 426 app_too_old: pauses non-destructively, surfaces ClientTooOld,
    // keeps mount_denied & verifying_revocation true, and arms 4s backoff!
    assert!(b1.fire());
    let upd_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::UpdatesChanged { .. })
    })
    .await;
    let RuntimeEvent::UpdatesChanged { status: upd } = upd_ev else {
        unreachable!();
    };
    assert_eq!(upd.compatibility.state, CompatibilityState::ClientTooOld);
    assert_eq!(upd.compatibility.min_drive_protocol_revision, Some(4));
    assert!(runtime.is_mount_denied());
    assert!(runtime.is_verifying_revocation());
    assert_eq!(h.mount_port.mount_calls(), 0);

    let b2 = tokio::time::timeout(
        Duration::from_secs(5),
        h.timer.take_next_matching(|d| d == Duration::from_secs(4)),
    )
    .await
    .expect("426 during verification must arm 4s backoff");

    // Fire b2 -> 3rd attempt returns StillValid: clears verification and mounts automatically!
    assert!(b2.fire());
    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::MountChanged { mounted: true, .. })
    })
    .await;
    assert!(runtime.is_mounted());
    assert!(!runtime.is_mount_denied());
    assert!(!runtime.is_verifying_revocation());
    assert_eq!(h.mount_port.mount_calls(), 1);

    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn protocol_426_through_real_http_instance_gateway_deduplicates_updates_and_runs_daily_checks(
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let body = r#"{"code":"app_too_old","message":"Upgrade Outpost Drive to v2.0","min_drive_protocol_revision":5}"#;
                let resp = format!(
                    "HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json\r\nX-Outpost-Min-Drive-Protocol: 5\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let mountpoint = tmp.path().join("Outpost Drive");
    let key = AccountKey::new(
        InstanceUrl::parse(&format!("http://{addr}")).unwrap(),
        "usr_http_426",
    )
    .unwrap();

    let clock = Arc::new(FakeClock::default());
    let timer = Arc::new(ManualTimer::new());
    let fs_stats = Arc::new(FakeFilesystemStats::default());
    let hydration_factory = Arc::new(InMemoryHydrationStoreFactory::new(
        Arc::clone(&clock) as Arc<dyn Clock>,
        Arc::clone(&fs_stats) as Arc<dyn FilesystemStats>,
    ));
    let mount_port = Arc::new(InMemoryMountAdapter::new());
    let creds = Arc::new(InMemoryCredentialStore::new());
    creds.seed(&key, test_credentials(&key, "tok_http_426", "ref_http_426"));
    let cfg_store = new_config_store(config_for_account(&key, &mountpoint));
    let update_checker = Arc::new(InMemoryUpdateCheckPort::new());
    let release_available = UpdateAndCompatibilityStatus::from_parts(
        CompatibilityStatus::default(),
        UpdateStatus {
            state: UpdateStatusKind::UpdateAvailable,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            latest_version: Some("2.0.0".to_string()),
            release_tag: Some("drive-v2.0.0".to_string()),
            release_url: Some(
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v2.0.0".to_string(),
            ),
            published_at: None,
            last_checked_at_unix: Some(1_760_000_000),
            next_check_after_unix: Some(1_760_086_400),
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: Some("Outpost Drive 2.0.0 available".to_string()),
            notice_detail: None,
            last_error: None,
        },
    );
    update_checker.push_response(release_available.clone());

    let runtime = DriveRuntime::builder()
        .storage_roots(roots.clone())
        .mountpoint(&mountpoint)
        .mount_port(Arc::clone(&mount_port) as Arc<dyn OsMountPort>)
        .hydration_store_factory(Arc::clone(&hydration_factory) as Arc<dyn HydrationStoreFactory>)
        .instance_gateway(Arc::new(HttpInstanceGateway::default()) as Arc<dyn InstanceGateway>)
        .credential_store(Arc::clone(&creds) as Arc<dyn CredentialStore>)
        .config_store(Arc::clone(&cfg_store) as Arc<dyn RuntimeConfigStore>)
        .update_checker(Arc::clone(&update_checker) as Arc<dyn UpdateCheckPort>)
        .clock(Arc::clone(&clock) as Arc<dyn Clock>)
        .timer(Arc::clone(&timer) as Arc<dyn RuntimeTimer>)
        .unmount_timeout(Duration::from_secs(2))
        .build()
        .unwrap();

    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();
    let pending = runtime
        .active_offline_engine()
        .unwrap()
        .queue_create_folder(None, "SafeUnder426")
        .unwrap();

    // Receive UpdatesChanged carrying the real HTTP server's 426 detail message + min_revision=5
    // (never a premature generic callback duplicate!), AND wait for daily UpdateCheckPort to run.
    let first_upd = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::UpdatesChanged { .. })
    })
    .await;
    let RuntimeEvent::UpdatesChanged { status: first_st } = first_upd else {
        unreachable!();
    };
    assert_eq!(
        first_st.compatibility.state,
        CompatibilityState::ClientTooOld
    );
    assert_eq!(first_st.compatibility.min_drive_protocol_revision, Some(5));
    assert!(first_st
        .compatibility
        .detail
        .as_deref()
        .unwrap_or("")
        .contains("Upgrade Outpost Drive to v2.0"));

    // Independent daily update check runs despite 426 preventing SSE, discovering 2.0.0!
    let _daily = tokio::time::timeout(
        Duration::from_secs(5),
        timer.take_next_matching(|d| d == Duration::from_secs(86_400)),
    )
    .await
    .expect("daily UpdateCheckPort must run while 426-paused");

    let status = runtime.status().await;
    assert!(status.mounted);
    assert!(status.sync.paused);
    assert_eq!(status.sync.state, MountStatus::Paused);
    let combined = status.updates.expect("updates must be populated");
    assert_eq!(
        combined.compatibility.state,
        CompatibilityState::ClientTooOld
    );
    assert_eq!(combined.compatibility.min_drive_protocol_revision, Some(5));
    assert_eq!(combined.update.state, UpdateStatusKind::UpdateAvailable);
    assert_eq!(combined.update.latest_version.as_deref(), Some("2.0.0"));

    // Non-destructive preservation: credentials + Pending Changes intact!
    assert!(creds.load(&key).unwrap().is_some());
    let storage = AccountStorage::open(&roots, &key).unwrap();
    assert!(
        outpost_drive_core::storage::test_support::get_pending_change(&storage, &pending.id)
            .unwrap()
            .is_some()
    );

    runtime.shutdown().await.unwrap();
    server_task.abort();
}

#[tokio::test]
async fn live_lock_revocation_drops_hydration_and_reloads_cleanly_after_unlock() {
    let key = test_account_key("usr_live_lock_reload");
    let h = SupervisorHarness::new(RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        ..RuntimeConfig::default()
    });
    h.creds.seed(&key, test_credentials(&key, "tok_1", "ref_1"));

    let (sse_tx1, sse_stream1) = InMemoryEventStream::channel(Some(1));
    let (sse_tx2, sse_stream2) = InMemoryEventStream::channel(Some(2));
    h.gateway.preseed_sse_stream(Box::new(sse_stream1));
    h.gateway.preseed_sse_stream(Box::new(sse_stream2));

    let runtime = h.build_runtime();
    let mut events = runtime.subscribe();
    runtime.start().await.unwrap();

    recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::StatusChanged { online: true, .. })
    })
    .await;

    // Server revokes with Lock action (e.g. password reset / session expired).
    h.token_refresh
        .push_response(Err(DriveError::OAuthInvalidGrant {
            description: "password_changed".to_string(),
            revocation_action: Some(RevocationAction::Lock),
        }));
    sse_tx1
        .send(Ok(SseEvent::AuthRevoked(AuthRevokedEvent {
            reason: "password_changed".to_string(),
        })))
        .unwrap();

    let revoked_ev = recv_until(&mut events, |ev| {
        matches!(ev, RuntimeEvent::AccountRevoked { .. })
    })
    .await;
    assert_eq!(
        revoked_ev,
        RuntimeEvent::AccountRevoked {
            action: RevocationAction::Lock,
            reason: Some("password_changed".to_string()),
            unmounted: true,
        }
    );

    let locked_status = runtime.status().await;
    assert!(!locked_status.mounted);
    assert!(locked_status.account.locked);
    assert_eq!(locked_status.sync.state, MountStatus::Locked);
    assert!(h.hydration_factory.dropped_accounts().contains(&key));
    assert!(h.hydration_factory.store_for(&key).is_none());

    // User unlocks and signs back in with fresh credentials -> reload_account() MUST
    // succeed cleanly (no stale Arc<AccountStorage> collision in HydrationStoreFactory)!
    {
        let storage = AccountStorage::open(&h.roots, &key).unwrap();
        outpost_drive_core::storage::test_support::clear_locked(&storage).unwrap();
    }
    h.creds.seed(&key, test_credentials(&key, "tok_2", "ref_2"));

    let reloaded = runtime.reload_account().await.unwrap();
    assert!(reloaded.mounted);
    assert!(reloaded.account.signed_in);
    assert!(!reloaded.account.locked);
    assert!(h.hydration_factory.store_for(&key).is_some());

    drop(sse_tx1);
    drop(sse_tx2);
    runtime.shutdown().await.unwrap();
}
