//! OS-neutral Outpost Drive runtime control plane (`DriveRuntime` & `DriveRuntimeBuilder`)
//! (Spec #1629 / Ticket #1640 / ADR-0039).
//!
//! Owns the single `Arc<OfflineWriteEngine>` and `Arc<EffectiveTreeCache>` per active
//! User, coordinates serialized [`MountLifecycle`] transitions, runs canonical
//! [`PathStatusProjection`] over live mount state and bulk hydration snapshots, and
//! fans out typed [`RuntimeEvent`] notifications over a broadcast channel.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use outpost_drive_core::adapter::{ContentStore, OsSyncAdapter, TreeChangeBatch};
use outpost_drive_core::config::{AccountKey, UpdatesConfig};
use outpost_drive_core::content::{CacheConfig, Clock, SystemClock};
use outpost_drive_core::offline::{
    OfflineWriteEngine, ReplayConfig, ReplayReport, STATE_CONFLICT, STATE_FAILED,
};
use outpost_drive_core::projection::{
    resolve_rel_path, ContextAction, HydrationSnapshot, MountStatus, PathStatusProjection,
    ProjectionEnv,
};
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::revocation::{RevocationCoordinator, RevocationOutcome};
use outpost_drive_core::storage::{
    AccountStorage, PendingChangeRecord, StatusOverlay, StorageRoots,
};
use outpost_drive_core::tree::{EffectiveTree, EffectiveTreeCache};
use outpost_drive_core::updates::UpdateAndCompatibilityStatus;
use outpost_drive_core::DriveError;
use tokio::sync::{broadcast, Notify};
use tokio_util::sync::CancellationToken;

use crate::config::{RuntimeConfig, RuntimeConfigStore};
use crate::error::{Result, RuntimeError};
use crate::event::RuntimeEvent;
use crate::gateway::HttpInstanceGateway;
use crate::mount_lifecycle::MountLifecycle;
use crate::ports::{
    CredentialStore, HydrationStore, HydrationStoreContext, HydrationStoreFactory, InstanceGateway,
    InstanceSession, InstanceSessionContext, MountContext, OfflineEngineContext,
    OnlineAccessHandle, OsMountPort, UpdateCheckPort,
};
use crate::status::{
    AccountRuntimeStatus, MountStatusOutcome, RuntimeStatus, StatusBatchSnapshot,
    SyncControlOutcome, SyncRuntimeStatus,
};

/// Default bounded unmount timeout aligned with Linux daemon teardown (`4s`).
pub const DEFAULT_UNMOUNT_TIMEOUT: Duration = Duration::from_secs(4);
/// Default broadcast channel capacity for [`RuntimeEvent`] subscribers.
pub const DEFAULT_EVENT_CHANNEL_CAPACITY: usize = 256;
const SHUTDOWN_TASK_JOIN_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_ITEM_EVENT_PATHS: usize = 128;

/// Fluent builder for constructing an OS-neutral [`DriveRuntime`].
///
/// Requires explicit injection of [`StorageRoots`], [`OsMountPort`],
/// [`HydrationStoreFactory`] (never instantiating a hidden default local block cache),
/// [`CredentialStore`], and [`RuntimeConfigStore`].
pub struct DriveRuntimeBuilder {
    storage_roots: Option<StorageRoots>,
    mountpoint: Option<PathBuf>,
    mount_port: Option<Arc<dyn OsMountPort>>,
    hydration_factory: Option<Arc<dyn HydrationStoreFactory>>,
    instance_gateway: Arc<dyn InstanceGateway>,
    credential_store: Option<Arc<dyn CredentialStore>>,
    config_store: Option<Arc<dyn RuntimeConfigStore>>,
    update_checker: Option<Arc<dyn UpdateCheckPort>>,
    clock: Arc<dyn Clock>,
    replay_config: ReplayConfig,
    unmount_timeout: Duration,
    event_channel_capacity: usize,
    account_override: Option<AccountKey>,
    ca_cert_override: Option<PathBuf>,
}

impl Default for DriveRuntimeBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl DriveRuntimeBuilder {
    /// Creates a new [`DriveRuntimeBuilder`] with pure OS-neutral defaults
    /// ([`HttpInstanceGateway`], [`SystemClock`], [`ReplayConfig::default`]).
    pub fn new() -> Self {
        Self {
            storage_roots: None,
            mountpoint: None,
            mount_port: None,
            hydration_factory: None,
            instance_gateway: Arc::new(HttpInstanceGateway::default()),
            credential_store: None,
            config_store: None,
            update_checker: None,
            clock: Arc::new(SystemClock),
            replay_config: ReplayConfig::default(),
            unmount_timeout: DEFAULT_UNMOUNT_TIMEOUT,
            event_channel_capacity: DEFAULT_EVENT_CHANNEL_CAPACITY,
            account_override: None,
            ca_cert_override: None,
        }
    }

    pub fn storage_roots(mut self, roots: StorageRoots) -> Self {
        self.storage_roots = Some(roots);
        self
    }

    pub fn mountpoint(mut self, mountpoint: impl Into<PathBuf>) -> Self {
        self.mountpoint = Some(mountpoint.into());
        self
    }

    pub fn mount_port(mut self, port: Arc<dyn OsMountPort>) -> Self {
        self.mount_port = Some(port);
        self
    }

    pub fn hydration_store_factory(mut self, factory: Arc<dyn HydrationStoreFactory>) -> Self {
        self.hydration_factory = Some(factory);
        self
    }

    pub fn instance_gateway(mut self, gateway: Arc<dyn InstanceGateway>) -> Self {
        self.instance_gateway = gateway;
        self
    }

    pub fn credential_store(mut self, store: Arc<dyn CredentialStore>) -> Self {
        self.credential_store = Some(store);
        self
    }

    pub fn config_store(mut self, store: Arc<dyn RuntimeConfigStore>) -> Self {
        self.config_store = Some(store);
        self
    }

    pub fn update_checker(mut self, checker: Arc<dyn UpdateCheckPort>) -> Self {
        self.update_checker = Some(checker);
        self
    }

    pub fn clock(mut self, clock: Arc<dyn Clock>) -> Self {
        self.clock = clock;
        self
    }

    pub fn replay_config(mut self, replay_config: ReplayConfig) -> Self {
        self.replay_config = replay_config;
        self
    }

    pub fn unmount_timeout(mut self, timeout: Duration) -> Self {
        self.unmount_timeout = timeout;
        self
    }

    pub fn event_channel_capacity(mut self, capacity: usize) -> Self {
        self.event_channel_capacity = capacity.max(16);
        self
    }

    pub fn account_override(mut self, account_key: AccountKey) -> Self {
        self.account_override = Some(account_key);
        self
    }

    pub fn ca_cert_override(mut self, ca_cert_path: impl Into<PathBuf>) -> Self {
        self.ca_cert_override = Some(ca_cert_path.into());
        self
    }

    /// Validates all required ports and constructs a [`DriveRuntime`].
    pub fn build(self) -> Result<DriveRuntime> {
        let storage_roots = self
            .storage_roots
            .ok_or_else(|| RuntimeError::Config("storage_roots must be provided".to_string()))?;
        let mount_port = self
            .mount_port
            .ok_or_else(|| RuntimeError::Config("mount_port must be provided".to_string()))?;
        let hydration_factory = self.hydration_factory.ok_or_else(|| {
            RuntimeError::Config("hydration_store_factory must be provided".to_string())
        })?;
        let credential_store = self
            .credential_store
            .ok_or_else(|| RuntimeError::Config("credential_store must be provided".to_string()))?;
        let config_store = self
            .config_store
            .ok_or_else(|| RuntimeError::Config("config_store must be provided".to_string()))?;

        let mountpoint = match self.mountpoint {
            Some(mp) => mp,
            None => config_store
                .load()?
                .mountpoint
                .ok_or_else(|| RuntimeError::Config("mountpoint must be configured".to_string()))?,
        };

        let (event_tx, _) = broadcast::channel(self.event_channel_capacity);

        Ok(DriveRuntime {
            inner: Arc::new(DriveRuntimeInner {
                storage_roots,
                mountpoint,
                mount_port,
                hydration_factory,
                instance_gateway: self.instance_gateway,
                credential_store,
                config_store,
                update_checker: self.update_checker,
                clock: self.clock,
                replay_config: self.replay_config,
                account_override: self.account_override,
                ca_cert_override: self.ca_cert_override,
                shutdown: CancellationToken::new(),
                lifecycle_lock: tokio::sync::Mutex::new(()),
                started: AtomicBool::new(false),
                state_token: AtomicU64::new(1),
                mount_lifecycle: MountLifecycle::new(self.unmount_timeout),
                counters: RwLock::new(RuntimeCounters::default()),
                account: RwLock::new(None),
                event_tx,
                sync_wake: Arc::new(Notify::new()),
                delta_pull_requested: AtomicBool::new(false),
                busy_retry_streak: AtomicU64::new(0),
                busy_retry_wake: Mutex::new(None),
                supervisor_task: Mutex::new(None),
            }),
        })
    }
}

/// Per-active-User bundle owned by [`DriveRuntime`], guaranteeing one shared
/// [`EffectiveTreeCache`] and one shared [`OfflineWriteEngine`] across control plane,
/// remote session, and OS mount.
#[allow(dead_code)]
pub(crate) struct ActiveAccountContext {
    pub(crate) account_key: AccountKey,
    pub(crate) storage: Arc<AccountStorage>,
    pub(crate) tree_cache: Arc<EffectiveTreeCache>,
    pub(crate) hydration: Arc<dyn HydrationStore>,
    pub(crate) content_store: Arc<dyn ContentStore>,
    pub(crate) offline_engine: Arc<OfflineWriteEngine>,
    pub(crate) session: Arc<dyn InstanceSession>,
    pub(crate) online_access: Arc<OnlineAccessHandle>,
    pub(crate) ca_cert_path: Option<PathBuf>,
    pub(crate) updates_config: RwLock<UpdatesConfig>,
    pub(crate) logout_cancel: CancellationToken,
    pub(crate) sync_op_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Debug, Default, Clone)]
pub(crate) struct RuntimeCounters {
    pub(crate) online: bool,
    pub(crate) paused: bool,
    pub(crate) verifying_revocation: bool,
    pub(crate) active_transfers: usize,
    pub(crate) last_error: Option<String>,
    pub(crate) locked: bool,
    pub(crate) lock_reason: Option<String>,
    pub(crate) signed_in: bool,
    pub(crate) instance_url: Option<String>,
    pub(crate) user_id: Option<String>,
    pub(crate) updates: Option<UpdateAndCompatibilityStatus>,
}

#[allow(dead_code)]
pub(crate) struct DriveRuntimeInner {
    pub(crate) storage_roots: StorageRoots,
    pub(crate) mountpoint: PathBuf,
    pub(crate) mount_port: Arc<dyn OsMountPort>,
    pub(crate) hydration_factory: Arc<dyn HydrationStoreFactory>,
    pub(crate) instance_gateway: Arc<dyn InstanceGateway>,
    pub(crate) credential_store: Arc<dyn CredentialStore>,
    pub(crate) config_store: Arc<dyn RuntimeConfigStore>,
    pub(crate) update_checker: Option<Arc<dyn UpdateCheckPort>>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) replay_config: ReplayConfig,
    pub(crate) account_override: Option<AccountKey>,
    pub(crate) ca_cert_override: Option<PathBuf>,
    pub(crate) shutdown: CancellationToken,
    pub(crate) lifecycle_lock: tokio::sync::Mutex<()>,
    pub(crate) started: AtomicBool,
    pub(crate) state_token: AtomicU64,
    pub(crate) mount_lifecycle: MountLifecycle,
    pub(crate) counters: RwLock<RuntimeCounters>,
    pub(crate) account: RwLock<Option<Arc<ActiveAccountContext>>>,
    pub(crate) event_tx: broadcast::Sender<RuntimeEvent>,
    pub(crate) sync_wake: Arc<Notify>,
    pub(crate) delta_pull_requested: AtomicBool,
    pub(crate) busy_retry_streak: AtomicU64,
    pub(crate) busy_retry_wake: Mutex<Option<tokio::task::JoinHandle<()>>>,
    pub(crate) supervisor_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

/// OS-neutral Outpost Drive runtime handle (cheaply cloneable via internal `Arc`).
#[derive(Clone)]
pub struct DriveRuntime {
    pub(crate) inner: Arc<DriveRuntimeInner>,
}

impl DriveRuntime {
    /// Returns a fresh [`DriveRuntimeBuilder`].
    pub fn builder() -> DriveRuntimeBuilder {
        DriveRuntimeBuilder::new()
    }

    /// Returns the virtual-drive mountpoint managed by this runtime.
    pub fn mountpoint(&self) -> &Path {
        &self.inner.mountpoint
    }

    /// Returns the current monotonic state token.
    pub fn state_token(&self) -> u64 {
        self.inner.state_token.load(Ordering::SeqCst)
    }

    /// Returns the serialized [`MountLifecycle`] guard.
    pub fn mount_lifecycle(&self) -> &MountLifecycle {
        &self.inner.mount_lifecycle
    }

    /// Returns the active User's shared [`EffectiveTreeCache`], if an account is active.
    pub fn active_tree_cache(&self) -> Option<Arc<EffectiveTreeCache>> {
        self.inner
            .active_account()
            .map(|acct| Arc::clone(&acct.tree_cache))
    }

    /// Returns the active User's single shared [`OfflineWriteEngine`], if an account is active.
    pub fn active_offline_engine(&self) -> Option<Arc<OfflineWriteEngine>> {
        self.inner
            .active_account()
            .map(|acct| Arc::clone(&acct.offline_engine))
    }

    /// Subscribes to the typed [`RuntimeEvent`] broadcast stream.
    pub fn subscribe(&self) -> broadcast::Receiver<RuntimeEvent> {
        self.inner.event_tx.subscribe()
    }

    /// Starts the runtime, enforcing persisted revocation/lock checks BEFORE mounting
    /// and completing offline-first mount BEFORE returning (so host adapters such as
    /// Linux systemd can emit `sd_notify(READY=1)` strictly post-mount).
    pub async fn start(&self) -> Result<RuntimeStatus> {
        let _lifecycle_guard = self.inner.lifecycle_lock.lock().await;
        if self.inner.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "runtime has already shut down".to_string(),
            ));
        }
        if self.inner.started.load(Ordering::SeqCst) {
            return Ok(self.status().await);
        }

        let cfg = self.inner.config_store.load()?;
        let maybe_key = self.inner.resolve_account_key(&cfg)?;

        let Some(account_key) = maybe_key else {
            self.inner.reset_signed_out();
            self.inner.started.store(true, Ordering::SeqCst);
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        };

        let storage = Arc::new(AccountStorage::open(
            &self.inner.storage_roots,
            &account_key,
        )?);
        let ca_cert_path = self
            .inner
            .ca_cert_override
            .clone()
            .or(cfg.ca_cert_path.clone());
        let hydration = self.inner.hydration_factory.open(&HydrationStoreContext {
            account_key: account_key.clone(),
            storage: Arc::clone(&storage),
            cache_config: CacheConfig {
                cap: cfg.cache.cap,
                ..CacheConfig::default()
            },
            ca_cert_path: ca_cert_path.clone(),
        })?;
        let content_store = hydration.content_store();
        let offline_engine =
            self.inner
                .instance_gateway
                .create_offline_engine(OfflineEngineContext {
                    account_key: account_key.clone(),
                    storage: Arc::clone(&storage),
                    content_store: Arc::clone(&content_store),
                    replay_config: self.inner.replay_config,
                    clock: Arc::clone(&self.inner.clock),
                    ca_cert_path: ca_cert_path.clone(),
                })?;
        let session = self
            .inner
            .instance_gateway
            .open_session(InstanceSessionContext {
                account_key: account_key.clone(),
                storage: Arc::clone(&storage),
                content_store: Arc::clone(&content_store),
                offline_engine: Arc::clone(&offline_engine),
                ca_cert_path: ca_cert_path.clone(),
            })?;

        // Security gate 1: Resume any interrupted confirmed revocation BEFORE mounting.
        let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
            runtime: Arc::downgrade(&self.inner),
        });
        let refresh_port = session.token_refresh_port();
        let coord = RevocationCoordinator::new(
            refresh_port.as_ref(),
            self.inner.credential_store.as_ref(),
            &account_key,
            &storage,
            &content_store,
            &os_adapter,
        );
        if let Some(outcome) = coord.resume_pending_revocation()? {
            self.inner.mount_lifecycle.deny_mounts(false);
            if let RevocationOutcome::Executed {
                decision,
                trigger_reason,
            } = outcome
            {
                match decision.action {
                    RevocationAction::Lock => {
                        self.inner
                            .set_locked_state(&account_key, trigger_reason.clone());
                    }
                    RevocationAction::Wipe => {
                        self.inner.hydration_factory.drop_account(&account_key);
                        let _ = self.inner.config_store.update(&mut |cfg| {
                            cfg.clear_account_identity();
                            Ok(())
                        });
                        self.inner.reset_signed_out();
                    }
                }
                self.inner.started.store(true, Ordering::SeqCst);
                self.inner.bump_state_token();
                self.inner.emit_event(RuntimeEvent::AccountRevoked {
                    action: decision.action,
                    reason: trigger_reason,
                    unmounted: !self.inner.mount_lifecycle.is_mounted(),
                });
                self.inner.emit_status_changed();
            } else {
                self.inner.started.store(true, Ordering::SeqCst);
            }
            return Ok(self.status().await);
        }

        // Security gate 2: Persisted account lock blocks mount until User signs back in.
        let lock = storage.lock_status()?;
        if lock.locked {
            self.inner.mount_lifecycle.deny_mounts(false);
            self.inner.set_locked_state(&account_key, lock.reason);
            self.inner.started.store(true, Ordering::SeqCst);
            self.inner.bump_state_token();
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        }

        // Security gate 3: Persisted unverified revocation keeps drive unmounted until
        // server confirms StillValid vs. Lock/Wipe.
        let verification_pending = storage.revocation_verification_pending()?;

        // Transient keystore read failure must NOT block offline-first mounting of an
        // unlocked account that already has a local snapshot.
        let initial_creds = self
            .inner
            .credential_store
            .load(&account_key)
            .ok()
            .flatten();
        let should_activate = initial_creds.is_some()
            || verification_pending.is_some()
            || storage.sync_state()?.snapshot_complete;

        if !should_activate {
            self.inner.reset_signed_out();
            self.inner.started.store(true, Ordering::SeqCst);
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        }

        let tree_cache = Arc::new(EffectiveTreeCache::new(Arc::clone(&storage)));
        let online_access = match initial_creds {
            Some(ref creds) => Arc::new(OnlineAccessHandle::online(
                creds.access_token.expose_secret().to_string(),
            )),
            None => Arc::new(OnlineAccessHandle::offline()),
        };

        let acct = Arc::new(ActiveAccountContext {
            account_key: account_key.clone(),
            storage,
            tree_cache,
            hydration,
            content_store,
            offline_engine,
            session,
            online_access,
            ca_cert_path,
            updates_config: RwLock::new(cfg.updates),
            logout_cancel: self.inner.shutdown.child_token(),
            sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
        });

        {
            let mut guard = self
                .inner
                .account
                .write()
                .unwrap_or_else(|p| p.into_inner());
            *guard = Some(Arc::clone(&acct));
        }

        if verification_pending.is_some() {
            self.inner.mount_lifecycle.deny_mounts(true);
            {
                let mut c = self
                    .inner
                    .counters
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                c.signed_in = true;
                c.locked = false;
                c.lock_reason = None;
                c.verifying_revocation = true;
                c.online = false;
                c.instance_url = Some(account_key.instance_url.to_string());
                c.user_id = Some(account_key.user_id.clone());
            }
            self.inner.started.store(true, Ordering::SeqCst);
            self.inner.bump_state_token();
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        }

        self.inner.mount_lifecycle.allow_mounts();
        {
            let mut c = self
                .inner
                .counters
                .write()
                .unwrap_or_else(|p| p.into_inner());
            c.signed_in = true;
            c.locked = false;
            c.lock_reason = None;
            c.verifying_revocation = false;
            c.online = false;
            c.instance_url = Some(account_key.instance_url.to_string());
            c.user_id = Some(account_key.user_id.clone());
        }

        // Complete offline-first mount strictly BEFORE start() returns.
        if !self.inner.shutdown.is_cancelled() {
            if let Err(err) = self.inner.mount_active_account(&acct).await {
                self.inner.reset_signed_out();
                return Err(err);
            }
        }
        if self.inner.shutdown.is_cancelled() {
            let _ = self.inner.mount_lifecycle.unmount(true, false).await;
        }

        self.inner.started.store(true, Ordering::SeqCst);
        Ok(self.status().await)
    }

    /// Performs bounded, unmount-first shutdown: cancels background tasks, unmounts
    /// the virtual drive within `unmount_timeout`, and awaits/aborts background tasks.
    pub async fn shutdown(&self) -> Result<()> {
        self.inner.shutdown.cancel();
        self.inner.cancel_busy_retry_wake();

        if let Some(acct) = self.inner.active_account() {
            acct.logout_cancel.cancel();
            acct.online_access.set_offline();
        }

        // Unmount FIRST so clean unmount completes within bounded timeout before any
        // network/background teardown.
        let unmount_res = self.inner.mount_lifecycle.unmount(true, false).await;
        if let Ok(true) = unmount_res {
            let token = self.inner.bump_state_token();
            self.inner.emit_event(RuntimeEvent::MountChanged {
                mountpoint: self.inner.mountpoint.clone(),
                mounted: false,
                state_token: token,
            });
            self.inner.emit_status_changed();
        }

        let task_opt = self
            .inner
            .supervisor_task
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(mut task) = task_opt {
            if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }

        unmount_res.map(|_| ())
    }

    /// Computes the current top-level runtime, account, sync, cache, and update status.
    pub async fn status(&self) -> RuntimeStatus {
        let inner = Arc::clone(&self.inner);
        match tokio::task::spawn_blocking(move || inner.compute_status_blocking(true)).await {
            Ok(status) => status,
            Err(_) => self.inner.compute_status_blocking(true),
        }
    }

    /// Evaluates canonical [`PathStatusProjection`] over the shared [`EffectiveTreeCache`],
    /// [`crate::MountedDriveSession::live_state`], and [`HydrationStore::load_hydration_snapshot`].
    pub async fn status_batch(&self, paths: &[String]) -> Result<StatusBatchSnapshot> {
        let inner = Arc::clone(&self.inner);
        let owned_paths = paths.to_vec();
        tokio::task::spawn_blocking(move || inner.evaluate_status_batch_blocking(&owned_paths))
            .await
            .map_err(|e| RuntimeError::Config(format!("status_batch task panicked: {e}")))?
    }

    /// Evaluates canonical right-click [`ContextAction`]s for `paths` using the shared
    /// [`PathStatusProjection`].
    pub async fn context_actions(&self, paths: &[String]) -> Result<Vec<ContextAction>> {
        let batch = self.status_batch(paths).await?;
        Ok(PathStatusProjection::context_actions(&batch.items))
    }

    /// Pauses outbound sync and replay, cancels busy-retry timers, and sets `"paused"`
    /// override on the active mount while keeping SSE connected for revocation.
    pub async fn pause(&self) -> Result<SyncControlOutcome> {
        Ok(self.inner.set_sync_paused(true))
    }

    /// Resumes sync and replay, clears the mount `"paused"` override, requests a
    /// delta pull, and wakes background sync.
    pub async fn resume(&self) -> Result<SyncControlOutcome> {
        Ok(self.inner.set_sync_paused(false))
    }

    /// Runs a serialized manual `sync_now` pass (delta pull + retry failed + replay +
    /// prioritized `Available Offline` hydration), invalidating [`EffectiveTreeCache`]
    /// even when unmounted and emitting `PathStatusChanged` / `StatusChanged`.
    pub async fn sync_now(&self, priority_path: Option<&str>) -> Result<SyncControlOutcome> {
        let acct = self.inner.require_active_account()?;
        let token = self.inner.current_access_token(&acct)?;

        let rel_priority = match priority_path {
            Some(raw) => {
                let rel = resolve_rel_path(&self.inner.mountpoint, raw).ok_or_else(|| {
                    RuntimeError::InvalidArgument("path is outside Outpost Drive mount".to_string())
                })?;
                if rel.is_empty() {
                    None
                } else {
                    Some(rel)
                }
            }
            None => None,
        };

        let paused = self
            .inner
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;

        let _op_guard = acct.sync_op_lock.lock().await;
        let _transfer_guard = ActiveTransferGuard::enter(&self.inner);

        if !paused {
            let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
                runtime: Arc::downgrade(&self.inner),
            });
            acct.session
                .sync_delta_or_recover(&token, os_adapter)
                .await?;
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            self.inner.mark_online(&acct, &token);
            acct.offline_engine.retry_all_failed()?;
        }

        let report = if let Some(ref rel) = rel_priority {
            let dl = acct.hydration.sync_now(&token, Some(rel.as_str())).await?;
            if !paused {
                let replay = acct.session.replay_all(&token).await?;
                self.inner
                    .record_replay_last_error(Some(&replay), Some(&dl));
            }
            dl
        } else {
            let replay_opt = if !paused {
                Some(acct.session.replay_all(&token).await?)
            } else {
                None
            };
            let dl = acct.hydration.sync_now(&token, None).await?;
            self.inner
                .record_replay_last_error(replay_opt.as_ref(), Some(&dl));
            dl
        };

        // Invalidate caches after mutations even when unmounted.
        acct.tree_cache.invalidate();
        acct.hydration.invalidate_hydration_snapshot();
        self.inner.mark_online(&acct, &token);

        let state_token = self.inner.bump_state_token();
        self.inner.emit_event(RuntimeEvent::PathStatusChanged {
            state_token,
            paths: Vec::new(),
        });
        self.inner.sync_wake.notify_one();
        self.inner.emit_status_changed();

        Ok(SyncControlOutcome {
            paused,
            message: if let Some(ref rel) = rel_priority {
                format!(
                    "Synced {rel} ({} downloaded, {} already up to date)",
                    report.downloaded_ids.len(),
                    report.already_fresh_ids.len()
                )
            } else {
                format!(
                    "Sync complete ({} downloaded, {} already up to date)",
                    report.downloaded_ids.len(),
                    report.already_fresh_ids.len()
                )
            },
            downloaded_count: Some(report.downloaded_ids.len()),
            already_fresh_count: Some(report.already_fresh_ids.len()),
            bytes_downloaded: Some(report.bytes_downloaded),
        })
    }

    /// Mounts the active User's virtual drive through serialized [`MountLifecycle`].
    pub async fn mount(&self) -> Result<MountStatusOutcome> {
        let acct = self.inner.require_active_account()?;
        self.inner.mount_active_account(&acct).await?;
        Ok(MountStatusOutcome {
            mountpoint: self.inner.mountpoint.clone(),
            mounted: self.inner.mount_lifecycle.is_mounted(),
        })
    }

    /// Unmounts the active User's virtual drive through serialized [`MountLifecycle`].
    pub async fn unmount(&self) -> Result<MountStatusOutcome> {
        let did_unmount = self.inner.mount_lifecycle.unmount(false, false).await?;
        if did_unmount {
            let state_token = self.inner.bump_state_token();
            self.inner.emit_event(RuntimeEvent::MountChanged {
                mountpoint: self.inner.mountpoint.clone(),
                mounted: false,
                state_token,
            });
            self.inner.emit_status_changed();
        }
        Ok(MountStatusOutcome {
            mountpoint: self.inner.mountpoint.clone(),
            mounted: self.inner.mount_lifecycle.is_mounted(),
        })
    }

    /// Reloads account configuration and credentials after an out-of-band sign-in or
    /// account change, always invalidating [`EffectiveTreeCache`] (even when unmounted).
    pub async fn reload_account(&self) -> Result<RuntimeStatus> {
        let _lifecycle_guard = self.inner.lifecycle_lock.lock().await;
        if self.inner.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "runtime has already shut down".to_string(),
            ));
        }

        let cfg = self.inner.config_store.load()?;

        if let Some(acct) = self.inner.active_account() {
            // Refresh credentials & updates config and invalidate the shared tree cache
            // even when unmounted.
            if let Ok(Some(creds)) = self.inner.credential_store.load(&acct.account_key) {
                acct.online_access
                    .set_online(creds.access_token.expose_secret().to_string());
            }
            {
                let mut u = acct
                    .updates_config
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                *u = cfg.updates;
            }
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            let state_token = self.inner.bump_state_token();
            self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                state_token,
                paths: Vec::new(),
            });
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        }

        let Some(account_key) = self.inner.resolve_account_key(&cfg)? else {
            self.inner.reset_signed_out();
            self.inner.emit_status_changed();
            return Ok(self.status().await);
        };

        let storage = Arc::new(AccountStorage::open(
            &self.inner.storage_roots,
            &account_key,
        )?);
        if storage.pending_revocation()?.is_some() {
            self.inner.mount_lifecycle.deny_mounts(false);
            return Err(RuntimeError::BlockedByGuard(
                "pending revocation has not completed".to_string(),
            ));
        }
        if storage.revocation_verification_pending()?.is_some() {
            self.inner.mount_lifecycle.deny_mounts(true);
            return Err(RuntimeError::BlockedByGuard(
                "account is awaiting revocation verification".to_string(),
            ));
        }
        let lock = storage.lock_status()?;
        if lock.locked {
            self.inner.mount_lifecycle.deny_mounts(false);
            self.inner
                .set_locked_state(&account_key, lock.reason.clone());
            return Err(RuntimeError::Core(DriveError::AccountLocked {
                reason: lock.reason,
            }));
        }

        let ca_cert_path = self
            .inner
            .ca_cert_override
            .clone()
            .or(cfg.ca_cert_path.clone());
        let hydration = self.inner.hydration_factory.open(&HydrationStoreContext {
            account_key: account_key.clone(),
            storage: Arc::clone(&storage),
            cache_config: CacheConfig {
                cap: cfg.cache.cap,
                ..CacheConfig::default()
            },
            ca_cert_path: ca_cert_path.clone(),
        })?;
        let content_store = hydration.content_store();
        let offline_engine =
            self.inner
                .instance_gateway
                .create_offline_engine(OfflineEngineContext {
                    account_key: account_key.clone(),
                    storage: Arc::clone(&storage),
                    content_store: Arc::clone(&content_store),
                    replay_config: self.inner.replay_config,
                    clock: Arc::clone(&self.inner.clock),
                    ca_cert_path: ca_cert_path.clone(),
                })?;
        let session = self
            .inner
            .instance_gateway
            .open_session(InstanceSessionContext {
                account_key: account_key.clone(),
                storage: Arc::clone(&storage),
                content_store: Arc::clone(&content_store),
                offline_engine: Arc::clone(&offline_engine),
                ca_cert_path: ca_cert_path.clone(),
            })?;

        let initial_creds = self
            .inner
            .credential_store
            .load(&account_key)
            .ok()
            .flatten();
        let online_access = match initial_creds {
            Some(ref creds) => Arc::new(OnlineAccessHandle::online(
                creds.access_token.expose_secret().to_string(),
            )),
            None => Arc::new(OnlineAccessHandle::offline()),
        };

        let tree_cache = Arc::new(EffectiveTreeCache::new(Arc::clone(&storage)));
        tree_cache.invalidate();
        hydration.invalidate_hydration_snapshot();

        let acct = Arc::new(ActiveAccountContext {
            account_key: account_key.clone(),
            storage,
            tree_cache,
            hydration,
            content_store,
            offline_engine,
            session,
            online_access,
            ca_cert_path,
            updates_config: RwLock::new(cfg.updates),
            logout_cancel: self.inner.shutdown.child_token(),
            sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
        });

        self.inner.mount_lifecycle.allow_mounts();
        {
            let mut guard = self
                .inner
                .account
                .write()
                .unwrap_or_else(|p| p.into_inner());
            *guard = Some(Arc::clone(&acct));
        }
        {
            let mut c = self
                .inner
                .counters
                .write()
                .unwrap_or_else(|p| p.into_inner());
            c.signed_in = true;
            c.locked = false;
            c.lock_reason = None;
            c.verifying_revocation = false;
            c.online = false;
            c.last_error = None;
            c.instance_url = Some(account_key.instance_url.to_string());
            c.user_id = Some(account_key.user_id.clone());
        }

        if let Err(err) = self.inner.mount_active_account(&acct).await {
            self.inner.reset_signed_out();
            return Err(err);
        }

        let state_token = self.inner.bump_state_token();
        self.inner.emit_event(RuntimeEvent::PathStatusChanged {
            state_token,
            paths: Vec::new(),
        });
        self.inner.emit_status_changed();
        Ok(self.status().await)
    }
}

impl DriveRuntimeInner {
    pub(crate) fn active_account(&self) -> Option<Arc<ActiveAccountContext>> {
        self.account
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub(crate) fn require_active_account(&self) -> Result<Arc<ActiveAccountContext>> {
        if let Some(acct) = self.active_account() {
            return Ok(acct);
        }
        let locked = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .locked;
        if locked {
            let reason = self
                .counters
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .lock_reason
                .clone();
            return Err(RuntimeError::Core(DriveError::AccountLocked { reason }));
        }
        Err(RuntimeError::NotSignedIn(
            "not signed in to an Outpost Instance".to_string(),
        ))
    }

    pub(crate) fn current_access_token(&self, acct: &ActiveAccountContext) -> Result<String> {
        self.credential_store
            .load(&acct.account_key)?
            .map(|c| c.access_token.expose_secret().to_string())
            .ok_or_else(|| RuntimeError::NotSignedIn("no stored credentials".to_string()))
    }

    pub(crate) fn resolve_account_key(&self, cfg: &RuntimeConfig) -> Result<Option<AccountKey>> {
        if let Some(ref key) = self.account_override {
            return Ok(Some(key.clone()));
        }
        if let Some(key) = cfg.account_key()? {
            return Ok(Some(key));
        }
        let stored = self.storage_roots.list_stored_accounts()?;
        Ok(stored.into_iter().next().map(|a| a.account_key))
    }

    pub(crate) fn bump_state_token(&self) -> u64 {
        self.state_token.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn emit_event(&self, event: RuntimeEvent) {
        let _ = self.event_tx.send(event);
    }

    pub(crate) fn reset_signed_out(&self) {
        {
            let mut guard = self.account.write().unwrap_or_else(|p| p.into_inner());
            *guard = None;
        }
        {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            *c = RuntimeCounters::default();
        }
    }

    pub(crate) fn set_locked_state(&self, account_key: &AccountKey, reason: Option<String>) {
        {
            let mut guard = self.account.write().unwrap_or_else(|p| p.into_inner());
            *guard = None;
        }
        {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.online = false;
            c.paused = false;
            c.verifying_revocation = false;
            c.active_transfers = 0;
            c.locked = true;
            c.lock_reason = reason;
            c.signed_in = false;
            c.instance_url = Some(account_key.instance_url.to_string());
            c.user_id = Some(account_key.user_id.clone());
        }
    }

    pub(crate) fn mark_online(&self, acct: &ActiveAccountContext, access_token: &str) {
        acct.online_access.set_online(access_token.to_string());
        let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
        c.online = true;
    }

    pub(crate) fn cancel_busy_retry_wake(&self) {
        self.busy_retry_streak.store(0, Ordering::SeqCst);
        let mut guard = self
            .busy_retry_wake
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(handle) = guard.take() {
            handle.abort();
        }
    }

    pub(crate) fn set_sync_paused(&self, pause: bool) -> SyncControlOutcome {
        let (effective_paused, state_updated, resumed_from_pause, should_wake, message) = {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            if c.locked {
                (c.paused, false, false, false, "Account is locked")
            } else if !c.signed_in {
                (c.paused, false, false, false, "Not signed in")
            } else if pause {
                c.paused = true;
                (true, true, false, false, "Sync paused")
            } else {
                let was_paused = c.paused;
                c.paused = false;
                (false, true, was_paused, true, "Sync resumed")
            }
        };

        if state_updated {
            self.mount_lifecycle
                .set_mount_status_override(effective_paused.then_some("paused"));
            self.bump_state_token();
        }
        if effective_paused {
            self.cancel_busy_retry_wake();
        }
        if resumed_from_pause {
            self.delta_pull_requested.store(true, Ordering::SeqCst);
        }
        if should_wake {
            self.sync_wake.notify_one();
        }
        self.emit_status_changed();

        SyncControlOutcome {
            paused: effective_paused,
            message: message.to_string(),
            downloaded_count: None,
            already_fresh_count: None,
            bytes_downloaded: None,
        }
    }

    pub(crate) async fn mount_active_account(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountContext>,
    ) -> Result<bool> {
        let initial_paused = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;
        let weak_runtime = Arc::downgrade(self);
        let weak_acct = Arc::downgrade(acct);
        let on_local_mutation: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(acct) = weak_acct.upgrade() {
                acct.tree_cache.invalidate();
                acct.hydration.invalidate_hydration_snapshot();
            }
            if let Some(rt) = weak_runtime.upgrade() {
                let state_token = rt.bump_state_token();
                rt.emit_event(RuntimeEvent::PathStatusChanged {
                    state_token,
                    paths: Vec::new(),
                });
                rt.emit_status_changed();
                rt.sync_wake.notify_one();
            }
        });

        let ctx = MountContext {
            storage: Arc::clone(&acct.storage),
            tree_cache: Arc::clone(&acct.tree_cache),
            offline_engine: Arc::clone(&acct.offline_engine),
            online_access: Arc::clone(&acct.online_access),
            on_local_mutation,
            initial_paused,
        };

        let newly_mounted = self
            .mount_lifecycle
            .mount(
                self.mount_port.as_ref(),
                &acct.account_key,
                &self.mountpoint,
                &acct.storage,
                ctx,
                &self.shutdown,
            )
            .await?;

        if newly_mounted {
            // Re-sync paused override in case pause/resume happened while mount was in flight.
            let paused_now = self
                .counters
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .paused;
            self.mount_lifecycle
                .set_mount_status_override(paused_now.then_some("paused"));

            let state_token = self.bump_state_token();
            self.emit_event(RuntimeEvent::MountChanged {
                mountpoint: self.mountpoint.clone(),
                mounted: true,
                state_token,
            });
            self.emit_status_changed();
        }

        Ok(newly_mounted)
    }

    pub(crate) fn build_projection_env(
        &self,
        counters: &RuntimeCounters,
        storage_error: bool,
    ) -> ProjectionEnv {
        let mut live = self.mount_lifecycle.live_state();
        if counters.paused && live.mount_status_override.is_none() {
            live.mount_status_override = Some("paused".to_string());
        }
        ProjectionEnv {
            live,
            is_offline: !counters.online,
            has_sync_error: counters.last_error.is_some(),
            storage_error,
        }
    }

    pub(crate) fn compute_status_blocking(&self, include_cache: bool) -> RuntimeStatus {
        let acct_opt = self.active_account();
        let counters = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mounted = self.mount_lifecycle.is_mounted();
        let state_token = self.state_token.load(Ordering::SeqCst);

        let Some(acct) = acct_opt else {
            let state = if counters.locked {
                MountStatus::Locked
            } else {
                MountStatus::SignedOut
            };
            return RuntimeStatus {
                mountpoint: self.mountpoint.clone(),
                mounted,
                account: AccountRuntimeStatus {
                    signed_in: false,
                    instance_url: counters.instance_url,
                    user_id: counters.user_id,
                    locked: counters.locked,
                    lock_reason: counters.lock_reason,
                },
                sync: SyncRuntimeStatus {
                    state,
                    online: false,
                    paused: false,
                    verifying_revocation: counters.verifying_revocation,
                    cursor_seq: 0,
                    pending_changes_count: 0,
                    active_transfers: 0,
                    conflicts_count: 0,
                    state_token,
                    last_error: counters.last_error,
                },
                cache: None,
                updates: counters.updates,
            };
        };

        let mut storage_error = false;
        let cursor_seq = match acct.storage.sync_state() {
            Ok(s) => s.cursor_seq,
            Err(_) => {
                storage_error = true;
                0
            }
        };
        let overlay = match acct.storage.load_status_overlay() {
            Ok(o) => o,
            Err(_) => {
                storage_error = true;
                StatusOverlay::default()
            }
        };
        let tree_res = acct.tree_cache.load();
        let (tree, hydration) = match tree_res {
            Ok(tree) => {
                let hydration = match acct.hydration.load_hydration_snapshot(&tree) {
                    Ok(h) => h,
                    Err(_) => {
                        storage_error = true;
                        HydrationSnapshot::new()
                    }
                };
                (tree, hydration)
            }
            Err(_) => {
                storage_error = true;
                (Arc::new(EffectiveTree::default()), HydrationSnapshot::new())
            }
        };

        let failed_pending_error = first_failed_pending_error(&overlay.pending_changes);
        let locked = counters.locked || overlay.is_locked();
        let lock_reason = counters
            .lock_reason
            .clone()
            .or_else(|| overlay.lock_status.reason.clone());
        let env = self.build_projection_env(&counters, storage_error);
        let projection =
            PathStatusProjection::from_tree_and_storage(&tree, &acct.storage, hydration, env);

        let mut state = projection.mount_status();
        if locked {
            state = MountStatus::Locked;
        } else if counters.active_transfers > 0 && state == MountStatus::Idle {
            state = MountStatus::Syncing;
        }

        let cache = if include_cache {
            acct.hydration.cache_status().ok()
        } else {
            None
        };
        let last_error = counters.last_error.clone().or(failed_pending_error);

        RuntimeStatus {
            mountpoint: self.mountpoint.clone(),
            mounted,
            account: AccountRuntimeStatus {
                signed_in: counters.signed_in && !locked,
                instance_url: counters.instance_url,
                user_id: counters.user_id,
                locked,
                lock_reason,
            },
            sync: SyncRuntimeStatus {
                state,
                online: counters.online,
                paused: counters.paused,
                verifying_revocation: counters.verifying_revocation,
                cursor_seq,
                pending_changes_count: projection.pending_count(),
                active_transfers: counters.active_transfers,
                conflicts_count: projection.conflict_count(),
                state_token,
                last_error,
            },
            cache,
            updates: counters.updates,
        }
    }

    pub(crate) fn evaluate_status_batch_blocking(
        &self,
        paths: &[String],
    ) -> Result<StatusBatchSnapshot> {
        let acct_opt = self.active_account();
        let counters = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let state_token = self.state_token.load(Ordering::SeqCst);

        let Some(acct) = acct_opt else {
            let empty_tree = EffectiveTree::default();
            let env = self.build_projection_env(&counters, false);
            let projection = PathStatusProjection::from_parts(
                &empty_tree,
                StatusOverlay::default(),
                HydrationSnapshot::new(),
                std::collections::HashMap::new(),
                env,
            );
            let mount_status = if counters.locked {
                MountStatus::Locked
            } else {
                MountStatus::SignedOut
            };
            let items = projection.project_paths(&self.mountpoint, paths);
            return Ok(StatusBatchSnapshot {
                mountpoint: self.mountpoint.clone(),
                state_token,
                mount_status,
                items,
            });
        };

        let mut storage_error = false;
        let tree = match acct.tree_cache.load() {
            Ok(tree) => tree,
            Err(_) => {
                storage_error = true;
                Arc::new(EffectiveTree::default())
            }
        };
        let hydration = match acct.hydration.load_hydration_snapshot(&tree) {
            Ok(h) => h,
            Err(_) => {
                storage_error = true;
                HydrationSnapshot::new()
            }
        };
        let env = self.build_projection_env(&counters, storage_error);
        let projection =
            PathStatusProjection::from_tree_and_storage(&tree, &acct.storage, hydration, env);
        let items = projection.project_paths(&self.mountpoint, paths);
        let mount_status = projection.mount_status();

        Ok(StatusBatchSnapshot {
            mountpoint: self.mountpoint.clone(),
            state_token,
            mount_status,
            items,
        })
    }

    pub(crate) fn emit_status_changed(&self) {
        let status = self.compute_status_blocking(false);
        self.emit_event(RuntimeEvent::StatusChanged {
            state: status.sync.state,
            mounted: status.mounted,
            online: status.sync.online,
            paused: status.sync.paused,
            state_token: status.sync.state_token,
            pending_changes_count: status.sync.pending_changes_count,
            active_transfers: status.sync.active_transfers,
            conflicts_count: status.sync.conflicts_count,
            last_error: status.sync.last_error,
        });
    }

    pub(crate) fn record_replay_last_error(
        &self,
        replay: Option<&ReplayReport>,
        offline: Option<&outpost_drive_core::content::OfflineSyncReport>,
    ) {
        let first_err = replay
            .and_then(|r| {
                r.failed
                    .first()
                    .map(|(_, err)| err.clone())
                    .or_else(|| r.skipped_busy.first().map(|(_, err)| err.clone()))
            })
            .or_else(|| {
                offline.and_then(|o| {
                    o.failed_items
                        .first()
                        .map(|f| format!("{}: {}", f.path, f.error))
                })
            });

        let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
        c.last_error = first_err;
    }
}

/// RAII guard incrementing `active_transfers` while a sync/replay pass is running
/// and guaranteeing decrement even on cancellation/drop.
struct ActiveTransferGuard {
    runtime: Arc<DriveRuntimeInner>,
}

impl ActiveTransferGuard {
    fn enter(runtime: &Arc<DriveRuntimeInner>) -> Self {
        {
            let mut c = runtime.counters.write().unwrap_or_else(|p| p.into_inner());
            c.active_transfers = c.active_transfers.saturating_add(1);
        }
        runtime.emit_status_changed();
        Self {
            runtime: Arc::clone(runtime),
        }
    }
}

impl Drop for ActiveTransferGuard {
    fn drop(&mut self) {
        {
            let mut c = self
                .runtime
                .counters
                .write()
                .unwrap_or_else(|p| p.into_inner());
            c.active_transfers = c.active_transfers.saturating_sub(1);
        }
        self.runtime.emit_status_changed();
    }
}

/// Bridges `SyncEngine` and `RevocationCoordinator` callbacks into `DriveRuntime`,
/// forwarding tree invalidations to the active OS mount and invalidating the shared
/// [`EffectiveTreeCache`] even when unmounted.
pub(crate) struct RuntimeOsSyncAdapter {
    pub(crate) runtime: Weak<DriveRuntimeInner>,
}

impl OsSyncAdapter for RuntimeOsSyncAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        let Some(rt) = self.runtime.upgrade() else {
            return Ok(());
        };

        if let Some(acct) = rt.active_account() {
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
        }
        if let Some(mount_adapter) = rt.mount_lifecycle.active_os_sync_adapter() {
            let _ = mount_adapter.on_tree_reconciled(batch);
        }

        let state_token = rt.bump_state_token();
        let total_changes = batch.upserted.len().saturating_add(batch.removed.len());
        let paths = if batch.full_snapshot
            || !batch.removed.is_empty()
            || total_changes > MAX_ITEM_EVENT_PATHS
        {
            Vec::new()
        } else {
            batch
                .upserted
                .iter()
                .map(|item| rt.mountpoint.join(&item.path).display().to_string())
                .collect()
        };
        rt.emit_event(RuntimeEvent::PathStatusChanged { state_token, paths });
        rt.emit_status_changed();
        Ok(())
    }

    fn on_revocation_started(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.cancel_busy_retry_wake();
            if let Some(session) = rt.mount_lifecycle.deny_mounts(true) {
                let _ = session.os_sync_adapter().on_revocation_started(reason);
            }
        }
        Ok(())
    }

    fn on_revocation_aborted(&self) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.mount_lifecycle.allow_mounts();
            let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
            c.verifying_revocation = false;
        }
        Ok(())
    }

    fn on_account_locked(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.cancel_busy_retry_wake();
            if let Some(session) = rt.mount_lifecycle.deny_mounts(false) {
                let _ = session.os_sync_adapter().on_account_locked(reason);
            }
            {
                let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
                c.online = false;
                c.paused = false;
                c.verifying_revocation = false;
                c.locked = true;
                c.lock_reason = reason.map(str::to_string);
                c.signed_in = false;
            }
            rt.bump_state_token();
        }
        Ok(())
    }

    fn on_account_wiped(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.cancel_busy_retry_wake();
            if let Some(session) = rt.mount_lifecycle.deny_mounts(false) {
                let _ = session.os_sync_adapter().on_account_wiped(reason);
            }
            {
                let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
                c.online = false;
                c.paused = false;
                c.verifying_revocation = false;
                c.locked = false;
                c.lock_reason = reason.map(str::to_string);
                c.signed_in = false;
            }
            rt.bump_state_token();
        }
        Ok(())
    }

    fn on_protocol_too_old(&self, min_revision: u32) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
            c.paused = true;
            c.last_error = Some(format!(
                "Outpost Drive is too old for this Instance (requires protocol revision >= {min_revision})"
            ));
        }
        Ok(())
    }
}

fn first_failed_pending_error(pending: &[PendingChangeRecord]) -> Option<String> {
    pending
        .iter()
        .find(|op| op.state == STATE_FAILED && op.state != STATE_CONFLICT)
        .and_then(|op| {
            op.last_error.clone().or_else(|| {
                Some(format!(
                    "sync failed for {}",
                    op.local_path
                        .as_deref()
                        .or(op.item_id.as_deref())
                        .unwrap_or(&op.id)
                ))
            })
        })
}
