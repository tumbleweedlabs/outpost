//! OS-neutral Outpost Drive runtime control plane (`DriveRuntime` & `DriveRuntimeBuilder`)
//! (Spec #1629 / Ticket #1640 / ADR-0039).
//!
//! Owns the single `Arc<OfflineWriteEngine>` and `Arc<EffectiveTreeCache>` per active
//! User, coordinates serialized [`MountLifecycle`] transitions, runs canonical
//! [`PathStatusProjection`] over live mount state and bulk hydration snapshots, and
//! fans out typed [`RuntimeEvent`] notifications over a broadcast channel.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use outpost_drive_core::adapter::{
    ContentStore, OsManagedContentStore, OsSyncAdapter, TreeChangeBatch,
};
use outpost_drive_core::config::{AccountKey, UpdatesConfig};
use outpost_drive_core::content::{
    AutoCacheCap, CacheConfig, CacheStatusSummary, Clock, FreeUpSpaceReport, SystemClock,
};
use outpost_drive_core::offline::{
    is_local_temp_id, ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine,
    ReplayConfig, ReplayReport, ReplayStepOutcome, TrashImpactResolution, STATE_CONFLICT,
    STATE_FAILED, STATE_IN_PROGRESS, STATE_WAITING_JOB,
};
use outpost_drive_core::projection::{
    resolve_rel_path, ContextAction, HydrationSnapshot, MountStatus, MountStatusInputs,
    PathStatusProjection, ProjectionEnv,
};
use outpost_drive_core::protocol::{RevocationAction, DRIVE_PROTOCOL_REVISION};
use outpost_drive_core::revocation::{RevocationCoordinator, RevocationOutcome};
use outpost_drive_core::shares::{CreateShareLinkRequest, ShareLink, ShareLinkLifecycle};
use outpost_drive_core::storage::{
    AccountStorage, ConflictRecord, PendingChangeRecord, StatusOverlay, StorageRoots,
};
use outpost_drive_core::tree::{EffectiveTree, EffectiveTreeCache};
use outpost_drive_core::updates::{
    CompatibilityStatus, UpdateAndCompatibilityStatus, UpdateStatus, UpdateStatusKind,
};
use outpost_drive_core::DriveError;
use tokio::sync::{broadcast, Notify};
use tokio_util::sync::CancellationToken;

use crate::config::{RuntimeConfig, RuntimeConfigStore};
use crate::control::{
    is_trash_impact_hold_reason, ConflictResolutionChoice, ConflictResolutionFailure,
    ConflictResolutionFailureKind, ConflictSummary, ConflictTarget, CreateShareInput,
    CreateShareOutcome, FreeUpSpaceTarget, LogoutOptions, LogoutOutcome, OfflineItemSnapshot,
    OfflineListSnapshot, ResolveConflictOutcome, ResolveConflictRequest, ShareTarget,
};
use crate::error::{Result, RuntimeError};
use crate::event::RuntimeEvent;
use crate::gateway::HttpInstanceGateway;
use crate::logout::{
    export_unsaved_copies, revoke_and_wipe_account, unsaved_work_summary, validate_export_dir,
    wipe_account_dirs_and_config, SessionTokenRevoker,
};
use crate::mount_lifecycle::{LogoutMountGuard, MountLifecycle, MountLifecycleState, MountOwner};
use crate::ports::{
    CredentialStore, HydrationStore, HydrationStoreContext, HydrationStoreFactory, InstanceGateway,
    InstanceSession, InstanceSessionContext, MountContext, OfflineEngineContext,
    OnlineAccessHandle, OsMountPort, RuntimeTimer, TokioRuntimeTimer, UpdateCheckPort,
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
    timer: Arc<dyn RuntimeTimer>,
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
            timer: Arc::new(TokioRuntimeTimer),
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

    pub fn timer(mut self, timer: Arc<dyn RuntimeTimer>) -> Self {
        self.timer = timer;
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
                timer: self.timer,
                replay_config: self.replay_config,
                account_override: self.account_override,
                ca_cert_override: self.ca_cert_override,
                shutdown: CancellationToken::new(),
                lifecycle_lock: tokio::sync::Mutex::new(()),
                cache_limit_lock: tokio::sync::Mutex::new(()),
                pause_lock: Mutex::new(()),
                online_lock: Mutex::new(()),
                started: AtomicBool::new(false),
                user_unmounted: AtomicBool::new(false),
                next_context_id: AtomicU64::new(1),
                state_token: AtomicU64::new(1),
                mount_lifecycle: MountLifecycle::new(self.unmount_timeout),
                counters: RwLock::new(RuntimeCounters::default()),
                account: RwLock::new(None),
                event_tx,
                sync_wake: Arc::new(Notify::new()),
                updates_trigger: Arc::new(Notify::new()),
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
pub(crate) struct ActiveAccountContext {
    pub(crate) context_id: u64,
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
    /// Shared revocation cancellation token watched by both `sync_now()` and background
    /// replay so `auth.revoked` aborts all in-flight sync/replay immediately, while
    /// being replaceable on false-alarm `StillValid` without cancelling `logout_cancel`.
    pub(crate) revocation_cancel: Mutex<CancellationToken>,
    /// Background replay cancellation token (child of `revocation_cancel`), cancelled
    /// immediately on `pause()`, `426 app_too_old`, and `auth.revoked`, and replaced on
    /// `resume()` or `StillValid`.
    pub(crate) bg_replay_cancel: Mutex<CancellationToken>,
    pub(crate) sync_op_lock: Arc<tokio::sync::Mutex<()>>,
    /// Cached `PathStatusProjection::has_unhydrated_offline_marks()` verdict so the
    /// synchronous, non-tree-rebuilding `emit_status_changed()` stays in parity with
    /// `DriveRuntime::status()` and `.outpost-drive-status.json`.
    pub(crate) cached_has_unhydrated_offline: AtomicBool,
}

impl ActiveAccountContext {
    pub(crate) fn mount_owner(&self) -> MountOwner {
        MountOwner {
            account_key: self.account_key.clone(),
            context_id: self.context_id,
        }
    }

    pub(crate) fn current_revocation_cancel(&self) -> CancellationToken {
        self.revocation_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub(crate) fn current_bg_replay_cancel(&self) -> CancellationToken {
        self.bg_replay_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Cancels all in-flight manual (`sync_now`) and background replay work immediately
    /// when revocation starts, without permanently cancelling `logout_cancel`.
    pub(crate) fn cancel_for_revocation(&self) {
        self.revocation_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .cancel();
        self.bg_replay_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .cancel();
    }

    /// Cancels in-flight background replay immediately when sync pauses (including 426).
    pub(crate) fn cancel_bg_replay(&self) {
        self.bg_replay_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .cancel();
    }

    /// Replaces `revocation_cancel` and `bg_replay_cancel` with fresh child tokens after
    /// a false-alarm `StillValid` verification abort.
    pub(crate) fn reset_after_revocation_abort(&self) {
        let new_rev = self.logout_cancel.child_token();
        let new_bg = new_rev.child_token();
        *self
            .revocation_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = new_rev;
        *self
            .bg_replay_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = new_bg;
    }

    /// Replaces `bg_replay_cancel` with a fresh child of the current `revocation_cancel`
    /// when resuming sync from pause.
    pub(crate) fn reset_bg_replay_cancel(&self) -> CancellationToken {
        let rev = self.current_revocation_cancel();
        let new_bg = rev.child_token();
        *self
            .bg_replay_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = new_bg.clone();
        new_bg
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct RuntimeCounters {
    pub(crate) online: bool,
    pub(crate) paused: bool,
    pub(crate) verifying_revocation: bool,
    pub(crate) active_transfers: usize,
    pub(crate) last_error: Option<String>,
    pub(crate) mount_error: Option<String>,
    pub(crate) locked: bool,
    pub(crate) lock_reason: Option<String>,
    pub(crate) signed_in: bool,
    pub(crate) instance_url: Option<String>,
    pub(crate) user_id: Option<String>,
    pub(crate) updates: Option<UpdateAndCompatibilityStatus>,
    /// Active HTTP `426 app_too_old` restriction `(min_revision, server_message)`.
    pub(crate) protocol_too_old: Option<(u32, Option<String>)>,
}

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
    pub(crate) timer: Arc<dyn RuntimeTimer>,
    pub(crate) replay_config: ReplayConfig,
    pub(crate) account_override: Option<AccountKey>,
    pub(crate) ca_cert_override: Option<PathBuf>,
    pub(crate) shutdown: CancellationToken,
    pub(crate) lifecycle_lock: tokio::sync::Mutex<()>,
    /// Serializes `set_cache_limit()` config persistence + live `HydrationStore::set_cap()`
    /// so concurrent cap updates cannot interleave config and live cache state.
    pub(crate) cache_limit_lock: tokio::sync::Mutex<()>,
    /// Serializes `counters.paused` updates with `mount_lifecycle.set_mount_status_override`,
    /// `bg_replay_cancel`, and busy-retry timer scheduling.
    pub(crate) pause_lock: Mutex<()>,
    /// Serializes `ensure_sync_permitted` + `online_access.set_online`/`set_offline` so no
    /// stale handle can mark online after revocation, detach, or shutdown.
    pub(crate) online_lock: Mutex<()>,
    pub(crate) started: AtomicBool,
    /// `true` when the user explicitly called `unmount()` so automatic `StillValid`
    /// recovery does not override a deliberate manual unmount.
    pub(crate) user_unmounted: AtomicBool,
    pub(crate) next_context_id: AtomicU64,
    pub(crate) state_token: AtomicU64,
    pub(crate) mount_lifecycle: MountLifecycle,
    pub(crate) counters: RwLock<RuntimeCounters>,
    pub(crate) account: RwLock<Option<Arc<ActiveAccountContext>>>,
    pub(crate) event_tx: broadcast::Sender<RuntimeEvent>,
    pub(crate) sync_wake: Arc<Notify>,
    pub(crate) updates_trigger: Arc<Notify>,
    pub(crate) delta_pull_requested: AtomicBool,
    pub(crate) busy_retry_streak: AtomicU64,
    pub(crate) busy_retry_wake: Mutex<Option<tokio::task::JoinHandle<()>>>,
    pub(crate) supervisor_task: Mutex<Option<(u64, tokio::task::JoinHandle<()>)>>,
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

    /// Snapshots the read-only [`MountLifecycleState`] (`mount_denied`,
    /// `verifying_revocation`, `mounted`).
    pub fn mount_lifecycle_state(&self) -> MountLifecycleState {
        self.inner.mount_lifecycle.state()
    }

    /// Returns `true` when an alive virtual-drive mount is attached.
    pub fn is_mounted(&self) -> bool {
        self.inner.mount_lifecycle.is_mounted()
    }

    /// Returns `true` when mounts are currently denied (lock, revocation, or shutdown).
    pub fn is_mount_denied(&self) -> bool {
        self.inner.mount_lifecycle.is_mount_denied()
    }

    /// Returns `true` when revocation verification is currently pending.
    pub fn is_verifying_revocation(&self) -> bool {
        self.inner.mount_lifecycle.is_verifying_revocation()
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

        self.inner
            .activate_or_sync_account_locked(ActivationTrigger::Start)
            .await?;
        Ok(self.status().await)
    }

    /// Performs bounded, unmount-first shutdown: cancels background tasks, unmounts
    /// the virtual drive within `unmount_timeout`, and awaits/aborts background tasks.
    pub async fn shutdown(&self) -> Result<()> {
        self.inner.shutdown.cancel();
        self.inner.cancel_busy_retry_wake();

        if let Some(acct) = self.inner.active_account() {
            acct.logout_cancel.cancel();
            self.inner.set_account_offline(&acct);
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

        self.inner
            .stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT)
            .await;

        unmount_res.map(|_| ())
    }

    /// Computes the current top-level runtime, account, sync, cache, and update status.
    pub async fn status(&self) -> RuntimeStatus {
        let inner = Arc::clone(&self.inner);
        match tokio::task::spawn_blocking(move || inner.compute_status_blocking()).await {
            Ok(status) => status,
            Err(_) => self.inner.compute_status_blocking(),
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

    /// Triggers a non-blocking sync request for right-click / tray "Sync now":
    /// 1. Requeues any previously failed durable `Pending Changes`,
    /// 2. Marks `delta_pull_requested = true` so the next supervisor pass pulls remote deltas,
    /// 3. Wakes the background supervisor immediately when not paused (never blocking on a
    ///    delta pull or starting `Available Offline` downloads while paused).
    pub async fn request_sync(&self) -> Result<()> {
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_sync_permitted(&acct)?;
        let acct_bg = Arc::clone(&acct);
        let retried =
            tokio::task::spawn_blocking(move || acct_bg.offline_engine.retry_all_failed())
                .await
                .map_err(|e| RuntimeError::Config(format!("request_sync task panicked: {e}")))??;

        if retried > 0 {
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            let state_token = self.inner.bump_state_token();
            self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                state_token,
                paths: Vec::new(),
            });
            self.inner.emit_status_changed();
        }

        self.inner
            .delta_pull_requested
            .store(true, Ordering::SeqCst);
        let is_paused = self
            .inner
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;
        if !is_paused {
            self.inner.sync_wake.notify_one();
        }
        Ok(())
    }

    /// Runs a serialized manual `sync_now` pass (delta pull + retry failed + replay +
    /// prioritized `Available Offline` hydration), invalidating [`EffectiveTreeCache`]
    /// even when unmounted and emitting `PathStatusChanged` / `StatusChanged`.
    pub async fn sync_now(&self, priority_path: Option<&str>) -> Result<SyncControlOutcome> {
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

        let acct = self.inner.require_active_account()?;
        let rev_cancel = acct.current_revocation_cancel();

        // Acquire `sync_op_lock` cancellably so shutdown / logout / revocation cannot stall.
        let _op_guard = tokio::select! {
            biased;
            _ = self.inner.shutdown.cancelled() => {
                return Err(RuntimeError::BlockedByGuard(
                    "sync cancelled: runtime is shutting down".to_string(),
                ));
            }
            _ = rev_cancel.cancelled() => {
                return Err(RuntimeError::BlockedByGuard(
                    "sync cancelled: account is signing out or revoked".to_string(),
                ));
            }
            guard = acct.sync_op_lock.lock() => guard,
        };

        // Sample paused, revocation/shutdown guards, and token AFTER acquiring `sync_op_lock`.
        self.inner.ensure_sync_permitted(&acct)?;
        let rev_cancel = acct.current_revocation_cancel();
        let token = self.inner.current_access_token(&acct)?;
        let paused = self
            .inner
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .paused;

        let _transfer_guard = ActiveTransferGuard::enter(&self.inner);

        if !paused {
            let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
                runtime: Arc::downgrade(&self.inner),
            });
            match run_cancellable(
                &self.inner.shutdown,
                &rev_cancel,
                acct.session.sync_delta_or_recover(&token, os_adapter),
            )
            .await?
            {
                Ok(_) => {}
                Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                })) => {
                    let detail = (!message.trim().is_empty()).then_some(message.as_str());
                    self.inner
                        .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                    return Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    }));
                }
                Err(err) => return Err(err),
            }
            self.inner.ensure_sync_permitted(&acct)?;
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            self.inner.mark_online_if_permitted(&acct, &token);
            acct.offline_engine.retry_all_failed()?;
        }

        let mut had_busy = false;
        let mut replay_opt: Option<ReplayReport> = None;
        let report = if let Some(ref rel) = rel_priority {
            let dl = run_cancellable(
                &self.inner.shutdown,
                &rev_cancel,
                acct.hydration.sync_now(&token, Some(rel.as_str())),
            )
            .await??;
            if !paused {
                self.inner.ensure_sync_permitted(&acct)?;
                let replay = match run_cancellable(
                    &self.inner.shutdown,
                    &rev_cancel,
                    acct.session.replay_all(&token),
                )
                .await?
                {
                    Ok(r) => r,
                    Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    })) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        self.inner
                            .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                        return Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        }));
                    }
                    Err(err) => return Err(err),
                };
                had_busy = !replay.skipped_busy.is_empty();
                self.inner.handle_replay_busy_wake(&acct, &replay);
                self.inner
                    .record_replay_last_error(Some(&replay), Some(&dl), None);
                replay_opt = Some(replay);
            }
            dl
        } else {
            let replay_res = if !paused {
                self.inner.ensure_sync_permitted(&acct)?;
                let replay = match run_cancellable(
                    &self.inner.shutdown,
                    &rev_cancel,
                    acct.session.replay_all(&token),
                )
                .await?
                {
                    Ok(r) => r,
                    Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    })) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        self.inner
                            .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                        return Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        }));
                    }
                    Err(err) => return Err(err),
                };
                had_busy = !replay.skipped_busy.is_empty();
                self.inner.handle_replay_busy_wake(&acct, &replay);
                Some(replay)
            } else {
                None
            };
            self.inner.ensure_sync_permitted(&acct)?;
            let dl = run_cancellable(
                &self.inner.shutdown,
                &rev_cancel,
                acct.hydration.sync_now(&token, None),
            )
            .await??;
            self.inner
                .record_replay_last_error(replay_res.as_ref(), Some(&dl), None);
            replay_opt = replay_res;
            dl
        };

        self.inner.ensure_sync_permitted(&acct)?;

        // Invalidate caches after mutations even when unmounted.
        acct.tree_cache.invalidate();
        acct.hydration.invalidate_hydration_snapshot();
        if rel_priority.is_none() && report.failed_items.is_empty() {
            acct.cached_has_unhydrated_offline
                .store(false, Ordering::SeqCst);
        }
        self.inner.mark_online_if_permitted(&acct, &token);

        let state_token = self.inner.bump_state_token();
        self.inner.emit_event(RuntimeEvent::PathStatusChanged {
            state_token,
            paths: Vec::new(),
        });
        if let Some(ref replay) = replay_opt {
            if !replay.conflicts_held.is_empty() || !replay.trash_impact_held.is_empty() {
                let conflicts_count = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
                for conflict in replay
                    .conflicts_held
                    .iter()
                    .chain(replay.trash_impact_held.iter())
                {
                    self.inner.emit_event(RuntimeEvent::ConflictDetected {
                        conflict_id: conflict.id.clone(),
                        item_id: conflict.item_id.clone(),
                        local_path: conflict.local_path.clone(),
                        reason: conflict.reason.clone(),
                        conflicts_count,
                        state_token,
                    });
                }
            }
        }
        let completed_items = replay_opt
            .as_ref()
            .map(|r| r.completed.len().saturating_add(r.self_healed.len()))
            .unwrap_or(0)
            .saturating_add(report.downloaded_ids.len());
        if completed_items > 0 || report.bytes_downloaded > 0 {
            let active_transfers = self
                .inner
                .counters
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .active_transfers;
            self.inner.emit_event(RuntimeEvent::SyncProgress {
                active_transfers,
                completed_items,
                bytes_transferred: report.bytes_downloaded,
                state_token,
            });
        }
        if !had_busy {
            self.inner.sync_wake.notify_one();
        }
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
        self.inner.user_unmounted.store(false, Ordering::SeqCst);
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
            self.inner.user_unmounted.store(true, Ordering::SeqCst);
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

    /// Reloads account configuration and credentials after an out-of-band sign-in,
    /// sign-out, unlock, or account switch, always invalidating [`EffectiveTreeCache`]
    /// (even when unmounted).
    pub async fn reload_account(&self) -> Result<RuntimeStatus> {
        let _lifecycle_guard = self.inner.lifecycle_lock.lock().await;
        if self.inner.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "runtime has already shut down".to_string(),
            ));
        }

        self.inner
            .activate_or_sync_account_locked(ActivationTrigger::Reload)
            .await?;
        Ok(self.status().await)
    }

    /// Lists all `Available Offline` items for the active account, computing canonical
    /// per-item sync states through [`PathStatusProjection`].
    pub async fn list_offline(&self) -> Result<OfflineListSnapshot> {
        let acct = self.inner.require_active_account()?;
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || inner.list_offline_blocking(&acct))
            .await
            .map_err(|e| RuntimeError::Config(format!("list_offline task panicked: {e}")))?
    }

    /// Validates all supplied paths upfront against the shared [`EffectiveTree`] (ensuring
    /// every path is inside the Drive mount and resolves to a synced item before writing),
    /// then marks each item `Available Offline` (folders recursively) sequentially.
    ///
    /// Invalidates caches, emits `PathStatusChanged` / `StatusChanged`, and wakes
    /// background hydration — including for any marks already persisted if a later write
    /// fails partway through.
    pub async fn set_available_offline(
        &self,
        paths: &[String],
    ) -> Result<Vec<OfflineItemSnapshot>> {
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_account_mutable(&acct)?;
        let inner = Arc::clone(&self.inner);
        let acct_bg = Arc::clone(&acct);
        let owned_paths = paths.to_vec();
        let outcome = tokio::task::spawn_blocking(move || {
            inner.set_available_offline_blocking(&acct_bg, &owned_paths)
        })
        .await
        .map_err(|e| RuntimeError::Config(format!("set_available_offline task panicked: {e}")))?;

        match outcome.result {
            Ok(items) => {
                let state_token = self.inner.bump_state_token();
                let event_paths: Vec<String> = items
                    .iter()
                    .map(|item| item.path.display().to_string())
                    .collect();
                self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                    state_token,
                    paths: event_paths,
                });
                self.inner.sync_wake.notify_one();
                self.inner.emit_status_changed();
                Ok(items)
            }
            Err(err) => {
                if !outcome.partial_paths.is_empty() {
                    let state_token = self.inner.bump_state_token();
                    self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                        state_token,
                        paths: outcome.partial_paths,
                    });
                    self.inner.sync_wake.notify_one();
                    self.inner.emit_status_changed();
                }
                Err(err)
            }
        }
    }

    /// Frees local cache space globally (disposable auto-cache only) or for a specific
    /// path / Drive item ID (unmarking `Available Offline` if set and failing closed when
    /// unsent `Pending Changes` or conflicts exist).
    pub async fn free_up_space(&self, target: FreeUpSpaceTarget) -> Result<FreeUpSpaceReport> {
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_account_mutable(&acct)?;
        let inner = Arc::clone(&self.inner);
        let acct_bg = Arc::clone(&acct);
        let report = tokio::task::spawn_blocking(move || {
            let report = match target {
                FreeUpSpaceTarget::Global => acct_bg.hydration.free_up_space_global()?,
                FreeUpSpaceTarget::Path(raw) => {
                    let rel = resolve_rel_path(&inner.mountpoint, &raw).ok_or_else(|| {
                        RuntimeError::InvalidArgument(
                            "path is outside Outpost Drive mount".to_string(),
                        )
                    })?;
                    if rel.is_empty() {
                        return Err(RuntimeError::InvalidArgument(
                            "specify a file or folder path inside Outpost Drive".to_string(),
                        ));
                    }
                    let tree = acct_bg.tree_cache.load()?;
                    if let Some(node) = tree.find_by_rel_path(&rel) {
                        if is_local_temp_id(&node.id) {
                            return Err(RuntimeError::BlockedByGuard(format!(
                                "cannot free space for local-only unsynced item until it finishes syncing: {rel}"
                            )));
                        }
                        acct_bg.hydration.free_up_space_item(&node.id)?
                    } else {
                        acct_bg.hydration.free_up_space_path(&rel)?
                    }
                }
                FreeUpSpaceTarget::ItemId(id) => {
                    if id.trim().is_empty() {
                        return Err(RuntimeError::InvalidArgument(
                            "item_id must not be empty".to_string(),
                        ));
                    }
                    acct_bg.hydration.free_up_space_item(&id)?
                }
            };
            acct_bg.tree_cache.invalidate();
            acct_bg.hydration.invalidate_hydration_snapshot();
            if acct_bg
                .storage
                .list_available_offline_marks()
                .map(|marks| marks.is_empty())
                .unwrap_or(false)
            {
                acct_bg
                    .cached_has_unhydrated_offline
                    .store(false, Ordering::SeqCst);
            } else if acct_bg.cached_has_unhydrated_offline.load(Ordering::SeqCst) {
                if let Ok(tree) = acct_bg.tree_cache.load() {
                    if let Ok(hydration) = acct_bg.hydration.load_hydration_snapshot(&tree) {
                        let counters = inner
                            .counters
                            .read()
                            .unwrap_or_else(|p| p.into_inner())
                            .clone();
                        let env = inner.build_projection_env(&counters, false);
                        let projection = PathStatusProjection::from_tree_and_storage(
                            &tree,
                            &acct_bg.storage,
                            hydration,
                            env,
                        );
                        acct_bg.cached_has_unhydrated_offline.store(
                            projection.has_unhydrated_offline_marks(),
                            Ordering::SeqCst,
                        );
                    }
                }
            }
            Ok::<_, RuntimeError>(report)
        })
        .await
        .map_err(|e| RuntimeError::Config(format!("free_up_space task panicked: {e}")))??;

        let state_token = self.inner.bump_state_token();
        self.inner.emit_event(RuntimeEvent::PathStatusChanged {
            state_token,
            paths: Vec::new(),
        });
        self.inner.emit_status_changed();
        Ok(report)
    }

    /// Returns authoritative auto-cache, `Available Offline`, live cap, and free-disk
    /// statistics from the active account's [`HydrationStore`].
    pub async fn cache_status(&self) -> Result<CacheStatusSummary> {
        let acct = self.inner.require_active_account()?;
        tokio::task::spawn_blocking(move || acct.hydration.cache_status())
            .await
            .map_err(|e| RuntimeError::Config(format!("cache_status task panicked: {e}")))?
    }

    /// Validates `cap`, persists it via [`RuntimeConfigStore`] BEFORE calling
    /// [`HydrationStore::set_cap`] (serialized under `cache_limit_lock` so concurrent
    /// calls cannot interleave config and live cache state), evicts excess disposable
    /// auto-cache blocks in place (preserving `Available Offline` files and unsent
    /// `Pending Changes`), and returns the refreshed [`CacheStatusSummary`].
    pub async fn set_cache_limit(&self, cap: AutoCacheCap) -> Result<CacheStatusSummary> {
        cap.validate()?;
        let _cap_guard = self.inner.cache_limit_lock.lock().await;
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_account_mutable(&acct)?;
        let inner = Arc::clone(&self.inner);
        let acct_bg = Arc::clone(&acct);
        let outcome = tokio::task::spawn_blocking(move || {
            // Persist config FIRST so a config write failure fails closed before mutating
            // the live ContentCache cap or evicting blocks.
            if let Err(err) = inner.config_store.update(&mut |cfg| {
                cfg.cache.cap = cap;
                Ok(())
            }) {
                return (Err(err), false);
            }
            match acct_bg.hydration.set_cap(cap) {
                Ok((_snap, _eviction)) => {
                    acct_bg.hydration.invalidate_hydration_snapshot();
                    (acct_bg.hydration.cache_status(), true)
                }
                Err(err) => {
                    // `ContentCache::set_cap` updates its live configured cap as soon as
                    // `cap.validate()` passes, even if subsequent eviction/fs-stats fails.
                    acct_bg.hydration.invalidate_hydration_snapshot();
                    (Err(err), true)
                }
            }
        })
        .await
        .map_err(|e| RuntimeError::Config(format!("set_cache_limit task panicked: {e}")))?;

        match outcome {
            (Ok(summary), _) => {
                let state_token = self.inner.bump_state_token();
                self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                    state_token,
                    paths: Vec::new(),
                });
                self.inner.emit_status_changed();
                Ok(summary)
            }
            (Err(err), cap_mutated) => {
                if cap_mutated {
                    let state_token = self.inner.bump_state_token();
                    self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                        state_token,
                        paths: Vec::new(),
                    });
                    self.inner.emit_status_changed();
                }
                Err(err)
            }
        }
    }

    /// Lists all unresolved durable `Sync Conflict`s and Share-Link Trash-impact holds
    /// for the active account.
    pub async fn list_conflicts(&self) -> Result<Vec<ConflictSummary>> {
        let acct = self.inner.require_active_account()?;
        let mountpoint = self.inner.mountpoint.clone();
        tokio::task::spawn_blocking(move || {
            let list = acct.storage.list_conflicts()?;
            Ok::<_, RuntimeError>(
                list.into_iter()
                    .map(|c| conflict_to_summary(&acct.storage, &mountpoint, c))
                    .collect(),
            )
        })
        .await
        .map_err(|e| RuntimeError::Config(format!("list_conflicts task panicked: {e}")))?
    }

    /// Resolves one conflict or all compatible conflicts against the single runtime-owned
    /// [`OfflineWriteEngine`], validating strategy compatibility (rejecting mismatched
    /// content-conflict vs. Trash Share-Link impact hold strategies), invalidating
    /// [`EffectiveTreeCache`] and [`HydrationStore`], emitting `ConflictResolved` /
    /// `ConflictDetected` / `PathStatusChanged` / `StatusChanged`, and accurately
    /// surfacing `Reconflicted` and `HeldTrashImpact` outcomes.
    pub async fn resolve_conflict(
        &self,
        req: ResolveConflictRequest,
    ) -> Result<ResolveConflictOutcome> {
        let acct = self.inner.require_active_account()?;
        let rev_cancel = acct.current_revocation_cancel();

        let _op_guard = tokio::select! {
            biased;
            _ = self.inner.shutdown.cancelled() => {
                return Err(RuntimeError::BlockedByGuard(
                    "conflict resolution cancelled: runtime is shutting down".to_string(),
                ));
            }
            _ = rev_cancel.cancelled() => {
                return Err(RuntimeError::BlockedByGuard(
                    "conflict resolution cancelled: account is signing out or revoked".to_string(),
                ));
            }
            guard = acct.sync_op_lock.lock() => guard,
        };

        self.inner.ensure_sync_permitted(&acct)?;
        let rev_cancel = acct.current_revocation_cancel();
        let access_token = self.inner.current_access_token(&acct)?;

        let mut resolved_ids = Vec::new();
        let mut failed: Vec<ConflictResolutionFailure> = Vec::new();
        let mut newly_detected: Vec<ConflictRecord> = Vec::new();
        let mut terminal_err: Option<RuntimeError> = None;

        match req.target {
            ConflictTarget::Single(id) => {
                if id.trim().is_empty() {
                    return Err(RuntimeError::InvalidArgument(
                        "conflict_id must not be empty".to_string(),
                    ));
                }
                let conflict = acct.storage.get_conflict(&id)?.ok_or_else(|| {
                    RuntimeError::NotFound(format!("Drive conflict not found: {id}"))
                })?;

                let is_trash_hold = is_trash_impact_hold_reason(&conflict.reason);
                if is_trash_hold && !req.resolution.is_trash_impact_strategy() {
                    return Err(RuntimeError::InvalidArgument(format!(
                        "conflict {id} is a Trash Share-Link impact hold (trash_impact_hold); use confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)"
                    )));
                }
                if !is_trash_hold && req.resolution.is_trash_impact_strategy() {
                    return Err(RuntimeError::InvalidArgument(format!(
                        "conflict {id} is not a Trash Share-Link impact hold (reason={}); use keep_mine, keep_server, or keep_both",
                        conflict.reason
                    )));
                }

                match self
                    .inner
                    .resolve_one_conflict_record(
                        &acct,
                        &access_token,
                        &conflict,
                        req.resolution,
                        &rev_cancel,
                    )
                    .await
                {
                    Ok(SingleResolutionStep::Resolved) => resolved_ids.push(id),
                    Ok(SingleResolutionStep::Failed {
                        failure,
                        detected_conflict,
                    }) => {
                        if let Some(c) = detected_conflict {
                            newly_detected.push(*c);
                        }
                        failed.push(failure);
                    }
                    Err(err) => return Err(err),
                }
            }
            ConflictTarget::All => {
                let conflicts = acct.storage.list_conflicts()?;
                for conflict in &conflicts {
                    if let Err(err) = self.inner.ensure_sync_permitted(&acct) {
                        terminal_err = Some(err);
                        break;
                    }
                    let is_trash_hold = is_trash_impact_hold_reason(&conflict.reason);
                    if is_trash_hold && !req.resolution.is_trash_impact_strategy() {
                        failed.push(ConflictResolutionFailure {
                            conflict_id: conflict.id.clone(),
                            kind: ConflictResolutionFailureKind::StrategyMismatch,
                            message: format!(
                                "{}: Trash Share-Link impact hold requires confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)",
                                conflict.id
                            ),
                        });
                        continue;
                    }
                    if !is_trash_hold && req.resolution.is_trash_impact_strategy() {
                        failed.push(ConflictResolutionFailure {
                            conflict_id: conflict.id.clone(),
                            kind: ConflictResolutionFailureKind::StrategyMismatch,
                            message: format!(
                                "{}: strategy {} only applies to Trash Share-Link impact holds (reason={})",
                                conflict.id,
                                req.resolution.as_str(),
                                conflict.reason
                            ),
                        });
                        continue;
                    }

                    match self
                        .inner
                        .resolve_one_conflict_record(
                            &acct,
                            &access_token,
                            conflict,
                            req.resolution,
                            &rev_cancel,
                        )
                        .await
                    {
                        Ok(SingleResolutionStep::Resolved) => {
                            resolved_ids.push(conflict.id.clone());
                        }
                        Ok(SingleResolutionStep::Failed {
                            failure,
                            detected_conflict,
                        }) => {
                            if let Some(c) = detected_conflict {
                                newly_detected.push(*c);
                            }
                            failed.push(failure);
                        }
                        Err(err) => {
                            if matches!(
                                err,
                                RuntimeError::Core(
                                    DriveError::ProtocolTooOld { .. }
                                        | DriveError::AccountLocked { .. }
                                ) | RuntimeError::BlockedByGuard(_)
                            ) {
                                terminal_err = Some(err);
                                break;
                            }
                            failed.push(ConflictResolutionFailure {
                                conflict_id: conflict.id.clone(),
                                kind: ConflictResolutionFailureKind::Error,
                                message: format!("{}: {err}", conflict.id),
                            });
                        }
                    }
                }
            }
        }

        // Always finalize cache invalidations and events whenever anything resolved or
        // detected (even if bulk resolution later hit a terminal error like 426/lock,
        // or if querying the post-resolution conflict count fails).
        let should_finalize =
            terminal_err.is_none() || !resolved_ids.is_empty() || !newly_detected.is_empty();
        let list_res = if should_finalize {
            acct.tree_cache.invalidate();
            acct.hydration.invalidate_hydration_snapshot();
            let list_res = acct.storage.list_conflicts();
            let remaining_conflicts_count = list_res.as_ref().map(|v| v.len()).unwrap_or(0);
            let state_token = self.inner.bump_state_token();

            if !resolved_ids.is_empty() {
                self.inner.emit_event(RuntimeEvent::ConflictResolved {
                    conflict_ids: resolved_ids.clone(),
                    remaining_conflicts_count,
                    state_token,
                });
            }
            for detected in newly_detected {
                self.inner.emit_event(RuntimeEvent::ConflictDetected {
                    conflict_id: detected.id,
                    item_id: detected.item_id,
                    local_path: detected.local_path,
                    reason: detected.reason,
                    conflicts_count: remaining_conflicts_count,
                    state_token,
                });
            }
            self.inner.emit_event(RuntimeEvent::PathStatusChanged {
                state_token,
                paths: Vec::new(),
            });
            self.inner.sync_wake.notify_one();
            self.inner.emit_status_changed();
            Some((list_res, remaining_conflicts_count))
        } else {
            None
        };

        if let Some(err) = terminal_err {
            return Err(err);
        }

        let remaining_conflicts_count = match list_res {
            Some((Ok(_), count)) => count,
            Some((Err(err), _)) => return Err(err.into()),
            None => 0,
        };

        let resolved_count = resolved_ids.len();
        Ok(ResolveConflictOutcome {
            resolved_ids,
            resolved_count,
            remaining_conflicts_count,
            failed,
        })
    }

    /// Lists Drive `Share Link`s (`Current` or `Archived`) via the active [`InstanceSession`].
    pub async fn list_shares(&self, lifecycle: ShareLinkLifecycle) -> Result<Vec<ShareLink>> {
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_sync_permitted(&acct)?;
        let rev_cancel = acct.current_revocation_cancel();
        let access_token = self.inner.current_access_token(&acct)?;
        match run_cancellable(
            &self.inner.shutdown,
            &rev_cancel,
            acct.session.list_shares(&access_token, lifecycle),
        )
        .await?
        {
            Ok(shares) => Ok(shares),
            Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision,
                message,
            })) => {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                self.inner
                    .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                }))
            }
            Err(err) => Err(err),
        }
    }

    /// Creates a read-only Drive `Share Link` for an item ID or Drive mount path via
    /// the active [`InstanceSession`], returning the created link and its copyable URL.
    pub async fn create_share(&self, input: CreateShareInput) -> Result<CreateShareOutcome> {
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_sync_permitted(&acct)?;
        let rev_cancel = acct.current_revocation_cancel();
        let access_token = self.inner.current_access_token(&acct)?;

        let item_id = match input.target {
            ShareTarget::ItemId(id) => {
                if id.trim().is_empty() {
                    return Err(RuntimeError::InvalidArgument(
                        "item_id must not be empty".to_string(),
                    ));
                }
                id
            }
            ShareTarget::Path(raw) => {
                let rel = resolve_rel_path(&self.inner.mountpoint, &raw).ok_or_else(|| {
                    RuntimeError::InvalidArgument("path is outside Outpost Drive mount".to_string())
                })?;
                if rel.is_empty() {
                    return Err(RuntimeError::InvalidArgument(
                        "specify a file or folder path inside Outpost Drive".to_string(),
                    ));
                }
                let tree = acct.tree_cache.load()?;
                if let Some(node) = tree.find_by_rel_path(&rel) {
                    if is_local_temp_id(&node.id) {
                        return Err(RuntimeError::BlockedByGuard(format!(
                            "cannot create Share Link for local-only item until it finishes syncing: {rel}"
                        )));
                    }
                    node.id.clone()
                } else {
                    acct.storage
                        .get_remote_item_by_path(&rel)?
                        .ok_or_else(|| {
                            RuntimeError::NotFound(format!("Drive item not found: {rel}"))
                        })?
                        .id
                }
            }
        };

        let mut req = CreateShareLinkRequest::new(item_id);
        if let Some(label) = input.label {
            req = req.with_label(label);
        }
        if let Some(exp) = input.expires_at {
            req = req.with_expires_at(exp);
        }
        if let Some(pw) = input.password {
            req = req.with_password(pw);
        }

        let share = match run_cancellable(
            &self.inner.shutdown,
            &rev_cancel,
            acct.session.create_share(&access_token, &req),
        )
        .await?
        {
            Ok(share) => share,
            Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision,
                message,
            })) => {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                self.inner
                    .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                return Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                }));
            }
            Err(err) => return Err(err),
        };
        let copyable_url = acct.session.copyable_share_url(&share);
        Ok(CreateShareOutcome {
            share,
            copyable_url,
        })
    }

    /// Revokes a Drive `Share Link` by ID via the active [`InstanceSession`].
    pub async fn revoke_share(&self, share_id: &str) -> Result<()> {
        if share_id.trim().is_empty() {
            return Err(RuntimeError::InvalidArgument(
                "share_id must not be empty".to_string(),
            ));
        }
        let acct = self.inner.require_active_account()?;
        self.inner.ensure_sync_permitted(&acct)?;
        let rev_cancel = acct.current_revocation_cancel();
        let access_token = self.inner.current_access_token(&acct)?;
        match run_cancellable(
            &self.inner.shutdown,
            &rev_cancel,
            acct.session.revoke_share(&access_token, share_id),
        )
        .await?
        {
            Ok(()) => Ok(()),
            Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision,
                message,
            })) => {
                let detail = (!message.trim().is_empty()).then_some(message.as_str());
                self.inner
                    .apply_protocol_too_old_for_account(&acct, min_revision, detail);
                Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                }))
            }
            Err(err) => Err(err),
        }
    }

    /// Executes the 4-mode fail-closed sign-out flow:
    /// - **(a) No flags:** blocks without unmounting if unsaved work already exists,
    ///   unmounts, re-checks `unsaved_work_summary()`, and remounts + fails closed if
    ///   late edits appeared before unmount completed.
    /// - **(b) `export_unsaved_dir`:** validates symlink-safe `0700`/`0600` target path
    ///   before unmounting, exports pre-unmount copies, unmounts, re-exports if
    ///   `unsaved_work_summary().fingerprint` changed (remounting cleanly if post-unmount
    ///   export fails), then revokes & wipes.
    /// - **(c) `discard`:** unmounts, revokes & wipes (proceeding through late edits).
    /// - **(d) Locked account:** resolves account from config/storage and applies
    ///   unsaved-work/export/discard rules before wiping.
    ///
    /// Preserves host-only sections (such as `[tray]`) in [`RuntimeConfigStore`], stops
    /// the background supervisor cleanly, resets runtime state to `SignedOut`, and emits
    /// `MountChanged` / `StatusChanged`.
    pub async fn logout(&self, options: LogoutOptions) -> Result<LogoutOutcome> {
        let _lifecycle_guard = self.inner.lifecycle_lock.lock().await;
        if self.inner.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "logout cancelled: runtime has already shut down".to_string(),
            ));
        }
        if options.export_unsaved_dir.is_some() && options.discard {
            return Err(RuntimeError::InvalidArgument(
                "cannot combine --export-unsaved and --discard".to_string(),
            ));
        }

        if let Some(acct) = self.inner.active_account() {
            return self.inner.logout_active_account_locked(acct, options).await;
        }

        self.inner
            .logout_inactive_or_locked_account_locked(options)
            .await
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActivationTrigger {
    Start,
    Reload,
}

impl DriveRuntimeInner {
    pub(crate) fn active_account(&self) -> Option<Arc<ActiveAccountContext>> {
        self.account
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub(crate) fn is_active_account(&self, acct: &ActiveAccountContext) -> bool {
        self.active_account().is_some_and(|cur| {
            cur.context_id == acct.context_id && cur.account_key == acct.account_key
        })
    }

    pub(crate) fn require_active_account(&self) -> Result<Arc<ActiveAccountContext>> {
        if let Some(acct) = self.active_account() {
            return Ok(acct);
        }
        let (locked, reason) = {
            let c = self.counters.read().unwrap_or_else(|p| p.into_inner());
            (c.locked, c.lock_reason.clone())
        };
        if locked {
            return Err(RuntimeError::Core(DriveError::AccountLocked { reason }));
        }
        Err(RuntimeError::NotSignedIn(
            "not signed in to an Outpost Instance".to_string(),
        ))
    }

    pub(crate) fn ensure_account_mutable(&self, acct: &ActiveAccountContext) -> Result<()> {
        if self.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "operation cancelled: runtime is shutting down".to_string(),
            ));
        }
        if acct.logout_cancel.is_cancelled() || !self.is_active_account(acct) {
            return Err(RuntimeError::BlockedByGuard(
                "operation cancelled: account is no longer active".to_string(),
            ));
        }
        Ok(())
    }

    pub(crate) fn ensure_sync_permitted(&self, acct: &ActiveAccountContext) -> Result<()> {
        if self.shutdown.is_cancelled() {
            return Err(RuntimeError::BlockedByGuard(
                "sync cancelled: runtime is shutting down".to_string(),
            ));
        }
        if acct.logout_cancel.is_cancelled() || !self.is_active_account(acct) {
            return Err(RuntimeError::BlockedByGuard(
                "sync cancelled: account is no longer active".to_string(),
            ));
        }
        if self.mount_lifecycle.is_mount_denied() || self.mount_lifecycle.is_verifying_revocation()
        {
            return Err(RuntimeError::BlockedByGuard(
                "sync blocked: account is locked, revoked, or verifying revocation".to_string(),
            ));
        }
        Ok(())
    }

    pub(crate) fn current_access_token(&self, acct: &ActiveAccountContext) -> Result<String> {
        self.credential_store
            .load(&acct.account_key)?
            .map(|c| c.access_token.expose_secret().to_string())
            .ok_or_else(|| RuntimeError::AuthRequired("no stored credentials".to_string()))
    }

    pub(crate) fn resolve_account_key(&self, cfg: &RuntimeConfig) -> Result<Option<AccountKey>> {
        if let Some(ref key) = self.account_override {
            return Ok(Some(key.clone()));
        }
        crate::config::resolve_active_account_key(cfg, &self.storage_roots)
    }

    pub(crate) fn bump_state_token(&self) -> u64 {
        self.state_token.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn emit_event(&self, event: RuntimeEvent) {
        let _ = self.event_tx.send(event);
    }

    /// Clears `self.account` and drops the removed account's hydration store so
    /// reopening the account with a fresh `AccountStorage` never collides with a
    /// stale handle.
    pub(crate) fn clear_active_account(&self) -> Option<Arc<ActiveAccountContext>> {
        let prev = {
            let mut guard = self.account.write().unwrap_or_else(|p| p.into_inner());
            guard.take()
        };
        if let Some(ref acct) = prev {
            self.hydration_factory.drop_account(&acct.account_key);
        }
        prev
    }

    /// Clears `self.account` when its `context_id` matches `expected_id`, dropping
    /// the removed account's hydration store.
    pub(crate) fn clear_active_account_if_id(
        &self,
        expected_id: u64,
    ) -> Option<Arc<ActiveAccountContext>> {
        let prev = {
            let mut guard = self.account.write().unwrap_or_else(|p| p.into_inner());
            if guard
                .as_ref()
                .is_some_and(|cur| cur.context_id == expected_id)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(ref acct) = prev {
            self.hydration_factory.drop_account(&acct.account_key);
        }
        prev
    }

    pub(crate) fn reset_signed_out(&self) {
        let _ = self.clear_active_account();
        {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            *c = RuntimeCounters::default();
        }
    }

    pub(crate) fn set_locked_state(&self, account_key: &AccountKey, reason: Option<String>) {
        let prev = self.clear_active_account();
        if prev.as_ref().is_none_or(|a| &a.account_key != account_key) {
            self.hydration_factory.drop_account(account_key);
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

    pub(crate) fn set_account_online_if_permitted(
        &self,
        acct: &ActiveAccountContext,
        access_token: &str,
        mark_counter_online: bool,
    ) -> bool {
        let _guard = self.online_lock.lock().unwrap_or_else(|p| p.into_inner());
        if self.ensure_sync_permitted(acct).is_err() {
            return false;
        }
        acct.online_access.set_online(access_token.to_string());
        if mark_counter_online {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.online = true;
        }
        true
    }

    pub(crate) fn set_account_offline(&self, acct: &ActiveAccountContext) {
        let _guard = self.online_lock.lock().unwrap_or_else(|p| p.into_inner());
        acct.online_access.set_offline();
        let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
        c.online = false;
    }

    pub(crate) fn mark_online_if_permitted(&self, acct: &ActiveAccountContext, access_token: &str) {
        let _ = self.set_account_online_if_permitted(acct, access_token, true);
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

    pub(crate) fn apply_revocation_lock(&self, reason: Option<&str>) {
        self.cancel_busy_retry_wake();
        let active = self.active_account();
        if let Some(ref acct) = active {
            acct.cancel_for_revocation();
            acct.logout_cancel.cancel();
        }
        if let Some(session) = self.mount_lifecycle.deny_mounts(false) {
            let _ = session.os_sync_adapter().on_account_locked(reason);
        }
        self.mount_lifecycle.finish_revocation_verification(true);
        if let Some(ref acct) = active {
            self.set_account_offline(acct);
        }

        let reason_owned = reason.map(str::to_string);
        if let Some(acct) = active {
            self.set_locked_state(&acct.account_key, reason_owned);
        } else {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.online = false;
            c.paused = false;
            c.verifying_revocation = false;
            c.active_transfers = 0;
            c.locked = true;
            c.lock_reason = reason_owned;
            c.signed_in = false;
            c.protocol_too_old = None;
        }
        self.bump_state_token();
        self.emit_status_changed();
    }

    pub(crate) fn apply_revocation_wipe(&self, reason: Option<&str>) {
        self.cancel_busy_retry_wake();
        let active = self.active_account();
        if let Some(ref acct) = active {
            acct.cancel_for_revocation();
            acct.logout_cancel.cancel();
        }
        if let Some(session) = self.mount_lifecycle.deny_mounts(false) {
            let _ = session.os_sync_adapter().on_account_wiped(reason);
        }
        self.mount_lifecycle.finish_revocation_verification(true);
        if let Some(ref acct) = active {
            self.set_account_offline(acct);
            self.hydration_factory.drop_account(&acct.account_key);
        }
        let _ = self.config_store.update(&mut |cfg| {
            cfg.clear_account_identity();
            Ok(())
        });
        self.reset_signed_out();
        self.bump_state_token();
        self.emit_status_changed();
    }

    /// Immediate non-destructive pause invoked by `OsSyncAdapter::on_protocol_too_old`
    /// without emitting a premature generic `UpdatesChanged` event before the caller
    /// applies the full server 426 detail message.
    pub(crate) fn pause_for_protocol_too_old_callback(&self) {
        {
            let _pause_guard = self.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(acct) = self.active_account() {
                acct.cancel_bg_replay();
            }
            {
                let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                c.paused = true;
                c.online = false;
            }
            self.mount_lifecycle
                .set_mount_status_override(Some("paused"));
            self.cancel_busy_retry_wake();
        }
    }

    pub(crate) fn updates_status_dedup_equal(
        a: &UpdateAndCompatibilityStatus,
        b: &UpdateAndCompatibilityStatus,
    ) -> bool {
        a.compatibility.state == b.compatibility.state
            && a.compatibility.min_drive_protocol_revision
                == b.compatibility.min_drive_protocol_revision
            && a.update == b.update
    }

    pub(crate) fn apply_protocol_too_old_inner(
        &self,
        min_revision: u32,
        detail: Option<&str>,
        check_enabled_locally: bool,
    ) {
        let server_detail = detail
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let message = server_detail.clone().unwrap_or_else(|| {
            format!(
                "Outpost Drive is too old for this Instance (requires protocol revision >= {min_revision})"
            )
        });
        let compat = CompatibilityStatus::from_protocol_too_old(
            DRIVE_PROTOCOL_REVISION,
            min_revision,
            Some(&message),
        );

        let (updates_changed, combined) = {
            let _pause_guard = self.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(acct) = self.active_account() {
                acct.cancel_bg_replay();
            }
            let (changed, combined) = {
                let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                let update = c
                    .updates
                    .as_ref()
                    .map(|u| u.update.clone())
                    .unwrap_or_else(|| UpdateStatus {
                        state: UpdateStatusKind::NotCheckedYet,
                        current_version: env!("CARGO_PKG_VERSION").to_string(),
                        latest_version: None,
                        release_tag: None,
                        release_url: None,
                        published_at: None,
                        last_checked_at_unix: None,
                        next_check_after_unix: None,
                        check_enabled_locally,
                        allowed_by_instance: None,
                        notice_headline: None,
                        notice_detail: None,
                        last_error: None,
                    });
                let combined = UpdateAndCompatibilityStatus::from_parts(compat, update);
                c.paused = true;
                c.online = false;
                c.last_error = Some(message);
                c.protocol_too_old = Some((min_revision, server_detail));
                let diff = !c
                    .updates
                    .as_ref()
                    .is_some_and(|prev| Self::updates_status_dedup_equal(prev, &combined));
                c.updates = Some(combined.clone());
                (diff, combined)
            };
            self.mount_lifecycle
                .set_mount_status_override(Some("paused"));
            self.cancel_busy_retry_wake();
            (changed, combined)
        };

        self.bump_state_token();
        if updates_changed {
            self.emit_event(RuntimeEvent::UpdatesChanged {
                status: Box::new(combined),
            });
        }
        self.updates_trigger.notify_one();
        self.emit_status_changed();
    }

    pub(crate) fn set_sync_paused(&self, pause: bool) -> SyncControlOutcome {
        let (effective_paused, state_updated, resumed_from_pause, should_wake, message) = {
            let _pause_guard = self.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            let result = {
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
            if result.1 {
                self.mount_lifecycle
                    .set_mount_status_override(result.0.then_some("paused"));
                if result.0 {
                    if let Some(acct) = self.active_account() {
                        acct.cancel_bg_replay();
                    }
                    self.cancel_busy_retry_wake();
                } else if let Some(acct) = self.active_account() {
                    acct.reset_bg_replay_cancel();
                }
            }
            result
        };

        if state_updated {
            self.bump_state_token();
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

    /// Shared account activation / refresh path serialized under `lifecycle_lock` for
    /// both `start()` and `reload_account()`.
    async fn activate_or_sync_account_locked(
        self: &Arc<Self>,
        trigger: ActivationTrigger,
    ) -> Result<()> {
        let cfg = self.config_store.load()?;
        let maybe_key = self.resolve_account_key(&cfg)?;

        if let Some(existing) = self.active_account() {
            match maybe_key.as_ref() {
                // Config cleared out-of-band: unmount and tear down cleanly.
                None => {
                    self.detach_active_account_locked(&existing).await?;
                    self.started.store(true, Ordering::SeqCst);
                    self.emit_status_changed();
                    return Ok(());
                }
                // Switched to a different User, or existing context was cancelled (e.g.
                // after a failed busy unmount or pending_revocation reload): detach cleanly
                // and fall through to fresh activation so no zombie context lacks a supervisor.
                Some(next_key)
                    if next_key != &existing.account_key
                        || existing.logout_cancel.is_cancelled() =>
                {
                    self.detach_active_account_locked(&existing).await?;
                }
                // Same account already active with a live context.
                Some(_) => {
                    if trigger == ActivationTrigger::Start {
                        // Reuse already-active account (e.g., retry after transient mount
                        // failure or `reload_account()` called before `start()`).
                        if !self.mount_lifecycle.is_mounted()
                            && !self.mount_lifecycle.is_mount_denied()
                            && !self.mount_lifecycle.is_verifying_revocation()
                            && !self.shutdown.is_cancelled()
                        {
                            if let Err(err) = self.try_mount_preserving_account(&existing).await {
                                self.ensure_supervisor_running(&existing);
                                return Err(err);
                            }
                        }
                        self.started.store(true, Ordering::SeqCst);
                        self.ensure_supervisor_running(&existing);
                        return Ok(());
                    }

                    // Reload for same already-active account: enforce security gates,
                    // handle vanished credentials, and always invalidate caches even when
                    // unmounted.
                    if existing.storage.pending_revocation()?.is_some() {
                        existing.cancel_for_revocation();
                        existing.logout_cancel.cancel();
                        self.mount_lifecycle.deny_mounts(false);
                        self.set_account_offline(&existing);
                        self.stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT).await;
                        let _ = self.mount_lifecycle.unmount(true, false).await;
                        self.emit_status_changed();
                        return Err(RuntimeError::BlockedByGuard(
                            "pending revocation has not completed".to_string(),
                        ));
                    }
                    if existing
                        .storage
                        .revocation_verification_pending()?
                        .is_some()
                    {
                        self.mount_lifecycle.deny_mounts(true);
                        self.set_account_offline(&existing);
                        let _ = self.mount_lifecycle.unmount(true, true).await;
                        {
                            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                            c.verifying_revocation = true;
                        }
                        self.ensure_supervisor_running(&existing);
                        self.emit_status_changed();
                        return Err(RuntimeError::BlockedByGuard(
                            "account is awaiting revocation verification".to_string(),
                        ));
                    }
                    let lock = existing.storage.lock_status()?;
                    if lock.locked {
                        self.apply_revocation_lock(lock.reason.as_deref());
                        self.stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT).await;
                        let _ = self.mount_lifecycle.unmount(true, false).await;
                        return Err(RuntimeError::Core(DriveError::AccountLocked {
                            reason: lock.reason,
                        }));
                    }

                    let creds = self
                        .credential_store
                        .load(&existing.account_key)
                        .ok()
                        .flatten();
                    let snapshot_complete = existing.storage.sync_state()?.snapshot_complete;
                    if creds.is_none() && !snapshot_complete {
                        self.detach_active_account_locked(&existing).await?;
                        self.started.store(true, Ordering::SeqCst);
                        self.emit_status_changed();
                        return Ok(());
                    }

                    match creds {
                        Some(c) => {
                            let _ = self.set_account_online_if_permitted(
                                &existing,
                                c.access_token.expose_secret(),
                                false,
                            );
                        }
                        None => self.set_account_offline(&existing),
                    }
                    {
                        let mut u = existing
                            .updates_config
                            .write()
                            .unwrap_or_else(|p| p.into_inner());
                        *u = cfg.updates;
                    }
                    existing.tree_cache.invalidate();
                    existing.hydration.invalidate_hydration_snapshot();
                    self.started.store(true, Ordering::SeqCst);
                    self.ensure_supervisor_running(&existing);
                    self.sync_wake.notify_one();
                    let state_token = self.bump_state_token();
                    self.emit_event(RuntimeEvent::PathStatusChanged {
                        state_token,
                        paths: Vec::new(),
                    });
                    self.emit_status_changed();
                    return Ok(());
                }
            }
        }

        let Some(account_key) = maybe_key else {
            self.reset_signed_out();
            self.started.store(true, Ordering::SeqCst);
            self.emit_status_changed();
            return Ok(());
        };

        let storage = Arc::new(AccountStorage::open(&self.storage_roots, &account_key)?);
        let ca_cert_path = self.ca_cert_override.clone().or(cfg.ca_cert_path.clone());
        let hydration = self.hydration_factory.open(&HydrationStoreContext {
            account_key: account_key.clone(),
            storage: Arc::clone(&storage),
            cache_config: CacheConfig {
                cap: cfg.cache.cap,
                ..CacheConfig::default()
            },
            ca_cert_path: ca_cert_path.clone(),
        })?;
        // Ensure any early return or error before `acct` is installed into `self.account`
        // drops the opened hydration cache handle so a subsequent `start()`/`reload_account()`
        // opening a fresh `AccountStorage` never fails closed on a stale cache entry.
        let mut hydration_guard =
            HydrationOpenGuard::new(self.hydration_factory.as_ref(), account_key.clone());
        let content_store = hydration.content_store();
        let offline_engine = self
            .instance_gateway
            .create_offline_engine(OfflineEngineContext {
                account_key: account_key.clone(),
                storage: Arc::clone(&storage),
                content_store: Arc::clone(&content_store),
                replay_config: self.replay_config,
                clock: Arc::clone(&self.clock),
                ca_cert_path: ca_cert_path.clone(),
            })?;
        let session = self.instance_gateway.open_session(InstanceSessionContext {
            account_key: account_key.clone(),
            storage: Arc::clone(&storage),
            content_store: Arc::clone(&content_store),
            offline_engine: Arc::clone(&offline_engine),
            ca_cert_path: ca_cert_path.clone(),
        })?;

        // Security gate 1: Persisted pending_revocation checked BEFORE mounting.
        if storage.pending_revocation()?.is_some() {
            match trigger {
                ActivationTrigger::Start => {
                    let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(RuntimeOsSyncAdapter {
                        runtime: Arc::downgrade(self),
                    });
                    let refresh_port = session.token_refresh_port();
                    let coord = RevocationCoordinator::new(
                        refresh_port.as_ref(),
                        self.credential_store.as_ref(),
                        &account_key,
                        &storage,
                        &content_store,
                        &os_adapter,
                    );
                    if let Some(outcome) = coord.resume_pending_revocation()? {
                        self.mount_lifecycle.deny_mounts(false);
                        if let RevocationOutcome::Executed {
                            decision,
                            trigger_reason,
                        } = outcome
                        {
                            match decision.action {
                                RevocationAction::Lock => {
                                    hydration_guard.disarm();
                                    self.set_locked_state(&account_key, trigger_reason.clone());
                                }
                                RevocationAction::Wipe => {
                                    hydration_guard.drop_now();
                                    let _ = self.config_store.update(&mut |cfg| {
                                        cfg.clear_account_identity();
                                        Ok(())
                                    });
                                    self.reset_signed_out();
                                }
                            }
                            self.started.store(true, Ordering::SeqCst);
                            self.bump_state_token();
                            self.emit_event(RuntimeEvent::AccountRevoked {
                                action: decision.action,
                                reason: trigger_reason,
                                unmounted: !self.mount_lifecycle.is_mounted(),
                            });
                            self.emit_status_changed();
                        } else {
                            hydration_guard.drop_now();
                            self.started.store(true, Ordering::SeqCst);
                        }
                        return Ok(());
                    }
                }
                ActivationTrigger::Reload => {
                    hydration_guard.drop_now();
                    self.mount_lifecycle.deny_mounts(false);
                    self.emit_status_changed();
                    return Err(RuntimeError::BlockedByGuard(
                        "pending revocation has not completed".to_string(),
                    ));
                }
            }
        }

        // Security gate 2: Persisted account lock blocks mount until User signs back in.
        let lock = storage.lock_status()?;
        if lock.locked {
            hydration_guard.disarm();
            self.mount_lifecycle.deny_mounts(false);
            self.set_locked_state(&account_key, lock.reason.clone());
            self.started.store(true, Ordering::SeqCst);
            self.bump_state_token();
            self.emit_status_changed();
            return match trigger {
                ActivationTrigger::Start => Ok(()),
                ActivationTrigger::Reload => Err(RuntimeError::Core(DriveError::AccountLocked {
                    reason: lock.reason,
                })),
            };
        }

        // Security gate 3: Persisted unverified revocation keeps drive unmounted until
        // server confirms StillValid vs. Lock/Wipe (both Start and Reload activate the
        // account with mounts denied and start the supervisor to run verification).
        let verification_pending = storage.revocation_verification_pending()?;

        // Transient keystore read failure must NOT block offline-first mounting of an
        // unlocked account that already has a local snapshot; conversely, an account with
        // neither credentials, pending verification, nor a completed snapshot stays SignedOut.
        let initial_creds = self.credential_store.load(&account_key).ok().flatten();
        let should_activate = initial_creds.is_some()
            || verification_pending.is_some()
            || storage.sync_state()?.snapshot_complete;

        if !should_activate {
            hydration_guard.drop_now();
            self.reset_signed_out();
            self.started.store(true, Ordering::SeqCst);
            self.emit_status_changed();
            return Ok(());
        }

        let tree_cache = Arc::new(EffectiveTreeCache::new(Arc::clone(&storage)));
        if trigger == ActivationTrigger::Reload {
            tree_cache.invalidate();
            hydration.invalidate_hydration_snapshot();
        }
        let online_access = match initial_creds {
            Some(ref creds) if verification_pending.is_none() => Arc::new(
                OnlineAccessHandle::online(creds.access_token.expose_secret().to_string()),
            ),
            _ => Arc::new(OnlineAccessHandle::offline()),
        };

        let context_id = self.next_context_id.fetch_add(1, Ordering::SeqCst);
        let logout_cancel = self.shutdown.child_token();
        let revocation_cancel = logout_cancel.child_token();
        let bg_replay_cancel = revocation_cancel.child_token();
        let acct = Arc::new(ActiveAccountContext {
            context_id,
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
            logout_cancel,
            revocation_cancel: Mutex::new(revocation_cancel),
            bg_replay_cancel: Mutex::new(bg_replay_cancel),
            sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            cached_has_unhydrated_offline: AtomicBool::new(false),
        });

        {
            let mut guard = self.account.write().unwrap_or_else(|p| p.into_inner());
            *guard = Some(Arc::clone(&acct));
        }
        hydration_guard.disarm();
        self.user_unmounted.store(false, Ordering::SeqCst);

        if verification_pending.is_some() {
            self.mount_lifecycle.deny_mounts(true);
            {
                let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                c.signed_in = true;
                c.locked = false;
                c.lock_reason = None;
                c.verifying_revocation = true;
                c.online = false;
                c.last_error = None;
                c.mount_error = None;
                c.instance_url = Some(account_key.instance_url.to_string());
                c.user_id = Some(account_key.user_id.clone());
            }
            self.started.store(true, Ordering::SeqCst);
            self.bump_state_token();
            self.emit_status_changed();
            self.ensure_supervisor_running(&acct);
            return match trigger {
                ActivationTrigger::Start => Ok(()),
                ActivationTrigger::Reload => Err(RuntimeError::BlockedByGuard(
                    "account is awaiting revocation verification".to_string(),
                )),
            };
        }

        self.mount_lifecycle.allow_mounts();
        {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.signed_in = true;
            c.locked = false;
            c.lock_reason = None;
            c.verifying_revocation = false;
            c.online = false;
            c.last_error = None;
            c.mount_error = None;
            c.instance_url = Some(account_key.instance_url.to_string());
            c.user_id = Some(account_key.user_id.clone());
        }

        // Complete offline-first mount strictly BEFORE returning; preserve active account
        // context, start the supervisor so live revocation still works while unmounted,
        // and surface last_error if mount fails.
        if !self.shutdown.is_cancelled() {
            if let Err(err) = self.try_mount_preserving_account(&acct).await {
                self.ensure_supervisor_running(&acct);
                return Err(err);
            }
        }
        if self.shutdown.is_cancelled() {
            let _ = self.mount_lifecycle.unmount(true, false).await;
        }

        self.started.store(true, Ordering::SeqCst);
        self.ensure_supervisor_running(&acct);
        if trigger == ActivationTrigger::Reload {
            let state_token = self.bump_state_token();
            self.emit_event(RuntimeEvent::PathStatusChanged {
                state_token,
                paths: Vec::new(),
            });
            self.emit_status_changed();
        }
        Ok(())
    }

    async fn detach_active_account_locked(
        &self,
        existing: &Arc<ActiveAccountContext>,
    ) -> Result<()> {
        self.cancel_busy_retry_wake();
        existing.cancel_for_revocation();
        existing.logout_cancel.cancel();
        self.set_account_offline(existing);
        // Stop and await the supervisor BEFORE unmounting so it cannot race with teardown
        // or attempt a remount during account switch/detach.
        self.stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT).await;

        let did_unmount = self.mount_lifecycle.unmount(false, false).await?;
        if did_unmount {
            let state_token = self.bump_state_token();
            self.emit_event(RuntimeEvent::MountChanged {
                mountpoint: self.mountpoint.clone(),
                mounted: false,
                state_token,
            });
        }
        let prev = self.clear_active_account();
        if prev
            .as_ref()
            .is_none_or(|a| a.account_key != existing.account_key)
        {
            self.hydration_factory.drop_account(&existing.account_key);
        }
        self.reset_signed_out();
        Ok(())
    }

    async fn try_mount_preserving_account(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountContext>,
    ) -> Result<()> {
        match self.mount_active_account(acct).await {
            Ok(_) => {
                let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                c.mount_error = None;
                c.last_error = None;
                Ok(())
            }
            Err(err) => {
                let msg = err.to_string();
                {
                    let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                    c.mount_error = Some(msg.clone());
                    c.last_error = Some(msg);
                }
                self.bump_state_token();
                self.emit_status_changed();
                Err(err)
            }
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

        let owner = acct.mount_owner();
        let owner_check_runtime = Arc::clone(self);
        let expected_context_id = acct.context_id;
        let expected_key = acct.account_key.clone();
        let newly_mounted = self
            .mount_lifecycle
            .mount(
                self.mount_port.as_ref(),
                owner,
                &self.mountpoint,
                &acct.storage,
                ctx,
                &self.shutdown,
                move || {
                    owner_check_runtime.active_account().is_some_and(|cur| {
                        cur.context_id == expected_context_id
                            && cur.account_key == expected_key
                            && !cur.logout_cancel.is_cancelled()
                    })
                },
            )
            .await?;

        if newly_mounted {
            {
                let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
                c.mount_error = None;
            }
            // Re-sync paused override under `pause_lock` in case pause/resume happened
            // while mount was in flight.
            {
                let _pause_guard = self.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
                let paused_now = self
                    .counters
                    .read()
                    .unwrap_or_else(|p| p.into_inner())
                    .paused;
                self.mount_lifecycle
                    .set_mount_status_override(paused_now.then_some("paused"));
            }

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
        if counters.paused
            && live
                .mount_status_override
                .as_deref()
                .and_then(MountStatus::from_override_str)
                .is_none()
        {
            live.mount_status_override = Some("paused".to_string());
        }
        ProjectionEnv {
            live,
            is_offline: !counters.online,
            has_sync_error: counters.last_error.is_some(),
            storage_error,
        }
    }

    /// Full status snapshot for `DriveRuntime::status()`, running canonical
    /// [`PathStatusProjection`] with a single `load_status_overlay()` read.
    pub(crate) fn compute_status_blocking(&self) -> RuntimeStatus {
        let acct_opt = self.active_account();
        let counters = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mounted = self.mount_lifecycle.is_mounted();
        let verifying_revocation =
            self.mount_lifecycle.is_verifying_revocation() || counters.verifying_revocation;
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
                    verifying_revocation,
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
        let (tree, hydration) = match acct.tree_cache.load() {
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

        let env = self.build_projection_env(&counters, storage_error);
        let projection =
            PathStatusProjection::from_tree_and_storage(&tree, &acct.storage, hydration, env);
        acct.cached_has_unhydrated_offline
            .store(projection.has_unhydrated_offline_marks(), Ordering::SeqCst);

        let locked = counters.locked || projection.is_locked();
        let state = MountStatus::resolve(MountStatusInputs {
            is_locked: locked,
            storage_error: projection.has_storage_error(),
            mount_status_override: projection.mount_status_override(),
            is_offline: projection.is_offline(),
            has_error: projection.has_error(),
            has_syncing_activity: projection.has_syncing_activity()
                || counters.active_transfers > 0,
        });

        let lock_reason = if locked {
            counters
                .lock_reason
                .clone()
                .or_else(|| acct.storage.lock_status().ok().and_then(|l| l.reason))
        } else {
            counters.lock_reason.clone()
        };

        let last_error = counters.last_error.clone().or_else(|| {
            if state == MountStatus::Error {
                acct.storage
                    .list_pending_changes()
                    .ok()
                    .and_then(|list| first_failed_pending_error(&list))
            } else {
                None
            }
        });

        let cache = acct.hydration.cache_status().ok();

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
                verifying_revocation,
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

    pub(crate) fn list_offline_blocking(
        &self,
        acct: &ActiveAccountContext,
    ) -> Result<OfflineListSnapshot> {
        let tree = acct.tree_cache.load()?;
        let hydration = acct.hydration.load_hydration_snapshot(&tree)?;
        let counters = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let env = self.build_projection_env(&counters, false);
        let (snapshot, has_unhydrated) =
            project_offline_items_inner(&self.mountpoint, &acct.storage, &tree, hydration, env)?;
        acct.cached_has_unhydrated_offline
            .store(has_unhydrated, Ordering::SeqCst);
        Ok(snapshot)
    }

    pub(crate) fn set_available_offline_blocking(
        &self,
        acct: &ActiveAccountContext,
        paths: &[String],
    ) -> SetAvailableOfflineOutcome {
        // Validate ALL paths upfront against the shared EffectiveTree (falling back to
        // remote storage lookup) before persisting any Available Offline marks.
        let tree = match acct.tree_cache.load() {
            Ok(tree) => tree,
            Err(err) => return SetAvailableOfflineOutcome::err(err.into(), Vec::new()),
        };
        let mut validated = Vec::with_capacity(paths.len());
        for raw in paths {
            let Some(rel) = resolve_rel_path(&self.mountpoint, raw) else {
                return SetAvailableOfflineOutcome::err(
                    RuntimeError::InvalidArgument(format!(
                        "path is outside Outpost Drive mount: {raw}"
                    )),
                    Vec::new(),
                );
            };
            if rel.is_empty() {
                return SetAvailableOfflineOutcome::err(
                    RuntimeError::InvalidArgument(
                        "specify a file or folder path inside Outpost Drive".to_string(),
                    ),
                    Vec::new(),
                );
            }
            if let Some(node) = tree.find_by_rel_path(&rel) {
                if is_local_temp_id(&node.id) {
                    return SetAvailableOfflineOutcome::err(
                        RuntimeError::BlockedByGuard(format!(
                            "cannot mark local-only unsynced item Available Offline until it finishes syncing: {rel}"
                        )),
                        Vec::new(),
                    );
                }
                validated.push((
                    node.id.clone(),
                    node.rel_path.trim_start_matches('/').to_string(),
                    if node.is_dir {
                        "folder".to_string()
                    } else {
                        "file".to_string()
                    },
                    node.size_bytes,
                ));
            } else {
                let item = match acct.storage.get_remote_item_by_path(&rel) {
                    Ok(Some(item)) => item,
                    Ok(None) => {
                        return SetAvailableOfflineOutcome::err(
                            RuntimeError::NotFound(format!("Drive item not found: {rel}")),
                            Vec::new(),
                        );
                    }
                    Err(err) => return SetAvailableOfflineOutcome::err(err.into(), Vec::new()),
                };
                validated.push((
                    item.id,
                    item.path.trim_start_matches('/').to_string(),
                    item.kind,
                    item.size_bytes.max(0) as u64,
                ));
            }
        }

        let mut entries = Vec::with_capacity(validated.len());
        for (item_id, rel_path, kind, size_bytes) in validated {
            match acct.hydration.mark_available_offline(&item_id) {
                Ok(mark) => entries.push(OfflineEntryInput {
                    item_id,
                    rel_path,
                    kind,
                    size_bytes,
                    mark,
                }),
                Err(err) => {
                    let partial_paths: Vec<String> = entries
                        .iter()
                        .map(|entry| self.mountpoint.join(&entry.rel_path).display().to_string())
                        .collect();
                    if !partial_paths.is_empty() {
                        acct.tree_cache.invalidate();
                        acct.hydration.invalidate_hydration_snapshot();
                    }
                    return SetAvailableOfflineOutcome::err(err, partial_paths);
                }
            }
        }

        acct.tree_cache.invalidate();
        acct.hydration.invalidate_hydration_snapshot();
        let partial_paths: Vec<String> = entries
            .iter()
            .map(|entry| self.mountpoint.join(&entry.rel_path).display().to_string())
            .collect();
        let refreshed_tree = match acct.tree_cache.load() {
            Ok(t) => t,
            Err(err) => return SetAvailableOfflineOutcome::err(err.into(), partial_paths),
        };
        match self.project_offline_entries_blocking(acct, &refreshed_tree, &entries) {
            Ok(items) => SetAvailableOfflineOutcome {
                result: Ok(items),
                partial_paths: Vec::new(),
            },
            Err(err) => SetAvailableOfflineOutcome::err(err, partial_paths),
        }
    }

    fn project_offline_entries_blocking(
        &self,
        acct: &ActiveAccountContext,
        tree: &EffectiveTree,
        entries: &[OfflineEntryInput],
    ) -> Result<Vec<OfflineItemSnapshot>> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let counters = self
            .counters
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let hydration = acct.hydration.load_hydration_snapshot(tree)?;
        let env = self.build_projection_env(&counters, false);
        let projection =
            PathStatusProjection::from_tree_and_storage(tree, &acct.storage, hydration, env);
        acct.cached_has_unhydrated_offline
            .store(projection.has_unhydrated_offline_marks(), Ordering::SeqCst);

        Ok(project_offline_entry_inputs(
            &self.mountpoint,
            &projection,
            entries,
        ))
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
        acct.cached_has_unhydrated_offline
            .store(projection.has_unhydrated_offline_marks(), Ordering::SeqCst);
        let items = projection.project_paths(&self.mountpoint, paths);
        let mount_status = MountStatus::resolve(MountStatusInputs {
            is_locked: counters.locked || projection.is_locked(),
            storage_error: projection.has_storage_error(),
            mount_status_override: projection.mount_status_override(),
            is_offline: projection.is_offline(),
            has_error: projection.has_error(),
            has_syncing_activity: projection.has_syncing_activity()
                || counters.active_transfers > 0,
        });

        Ok(StatusBatchSnapshot {
            mountpoint: self.mountpoint.clone(),
            state_token,
            mount_status,
            items,
        })
    }

    /// Cheap, non-tree-rebuilding `StatusChanged` event emitter safe to call from
    /// synchronous FUSE mutation callbacks (`on_local_mutation`) without rebuilding
    /// `EffectiveTree`, scanning `HydrationSnapshot`, or querying `cache_status`.
    pub(crate) fn emit_status_changed(&self) {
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
            self.emit_event(RuntimeEvent::StatusChanged {
                state,
                mounted,
                online: false,
                paused: false,
                state_token,
                pending_changes_count: 0,
                active_transfers: 0,
                conflicts_count: 0,
                last_error: counters.last_error,
            });
            return;
        };

        let (overlay, storage_error) = match acct.storage.load_status_overlay() {
            Ok(o) => (o, false),
            Err(_) => (StatusOverlay::default(), true),
        };
        let live = self.mount_lifecycle.live_state();
        let mut pending_changes_count = 0usize;
        let mut has_failed = false;
        let mut has_uploading = false;
        for op in &overlay.pending_changes {
            if op.state == STATE_CONFLICT {
                continue;
            }
            pending_changes_count += 1;
            if op.state == STATE_FAILED {
                has_failed = true;
            } else if matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB) {
                has_uploading = true;
            }
        }
        let conflicts_count = overlay.conflicts.len();
        let failed_error = if has_failed {
            first_failed_pending_error(&overlay.pending_changes)
        } else {
            None
        };

        let effective_override = live
            .mount_status_override
            .as_deref()
            .filter(|raw| MountStatus::from_override_str(raw).is_some())
            .or_else(|| counters.paused.then_some("paused"));

        let has_downloading_offline = if overlay.available_offline_marks.is_empty() {
            acct.cached_has_unhydrated_offline
                .store(false, Ordering::SeqCst);
            false
        } else {
            counters.online && acct.cached_has_unhydrated_offline.load(Ordering::SeqCst)
        };

        let state = MountStatus::resolve(MountStatusInputs {
            is_locked: counters.locked || overlay.is_locked(),
            storage_error,
            mount_status_override: effective_override,
            is_offline: !counters.online,
            has_error: has_failed || counters.last_error.is_some(),
            has_syncing_activity: counters.active_transfers > 0
                || has_uploading
                || pending_changes_count > 0
                || has_downloading_offline,
        });

        self.emit_event(RuntimeEvent::StatusChanged {
            state,
            mounted,
            online: counters.online,
            paused: counters.paused,
            state_token,
            pending_changes_count,
            active_transfers: counters.active_transfers,
            conflicts_count,
            last_error: counters.last_error.or(failed_error),
        });
    }

    /// Records replay/reconcile/delta errors without promoting transient
    /// `skipped_busy` (`409 storage_job_conflict`) items into `last_error` and
    /// while preserving any active `mount_error` fallback.
    pub(crate) fn record_replay_last_error(
        &self,
        replay: Option<&ReplayReport>,
        offline: Option<&outpost_drive_core::content::OfflineSyncReport>,
        delta_err: Option<String>,
    ) {
        let first_err = replay
            .and_then(|r| {
                r.stopped_transient_error
                    .clone()
                    .or_else(|| r.failed.first().map(|(id, msg)| format!("{id}: {msg}")))
            })
            .or_else(|| {
                offline.and_then(|o| {
                    o.failed_items
                        .first()
                        .map(|f| format!("{}: {}", f.path, f.error))
                })
            })
            .or(delta_err);

        let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
        c.last_error = first_err.or_else(|| c.mount_error.clone());
    }
}

struct HydrationOpenGuard<'a> {
    factory: &'a dyn HydrationStoreFactory,
    account_key: AccountKey,
    armed: bool,
}

impl<'a> HydrationOpenGuard<'a> {
    fn new(factory: &'a dyn HydrationStoreFactory, account_key: AccountKey) -> Self {
        Self {
            factory,
            account_key,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }

    fn drop_now(&mut self) {
        if self.armed {
            self.armed = false;
            self.factory.drop_account(&self.account_key);
        }
    }
}

impl Drop for HydrationOpenGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.factory.drop_account(&self.account_key);
        }
    }
}

struct OfflineEntryInput {
    item_id: String,
    rel_path: String,
    kind: String,
    size_bytes: u64,
    mark: outpost_drive_core::storage::AvailableOfflineMark,
}

fn project_offline_entry_inputs(
    mountpoint: &Path,
    projection: &PathStatusProjection<'_>,
    entries: &[OfflineEntryInput],
) -> Vec<OfflineItemSnapshot> {
    if entries.is_empty() {
        return Vec::new();
    }
    let full_paths: Vec<String> = entries
        .iter()
        .map(|entry| mountpoint.join(&entry.rel_path).display().to_string())
        .collect();
    let projected = projection.project_paths(mountpoint, &full_paths);

    entries
        .iter()
        .zip(projected)
        .map(|(entry, proj)| {
            let sync_state = proj.sync_state;
            OfflineItemSnapshot {
                item_id: entry.item_id.clone(),
                path: mountpoint.join(&entry.rel_path),
                rel_path: entry.rel_path.clone(),
                kind: entry.kind.clone(),
                recursive: entry.mark.recursive,
                sync_state,
                display_label: sync_state.display_label().to_string(),
                size_bytes: entry.size_bytes,
                marked_at: entry.mark.marked_at,
            }
        })
        .collect()
}

fn project_offline_items_inner(
    mountpoint: &Path,
    storage: &AccountStorage,
    tree: &EffectiveTree,
    hydration: HydrationSnapshot,
    env: ProjectionEnv,
) -> Result<(OfflineListSnapshot, bool)> {
    let marks = storage.list_available_offline_marks()?;
    let mut entries = Vec::with_capacity(marks.len());
    for mark in marks {
        if let Some(node) = tree.get_item(&mark.item_id) {
            entries.push(OfflineEntryInput {
                item_id: node.id.clone(),
                rel_path: node.rel_path.trim_start_matches('/').to_string(),
                kind: if node.is_dir {
                    "folder".to_string()
                } else {
                    "file".to_string()
                },
                size_bytes: node.size_bytes,
                mark,
            });
        } else if let Some(item) = storage.get_remote_item(&mark.item_id)? {
            entries.push(OfflineEntryInput {
                item_id: item.id,
                rel_path: item.path.trim_start_matches('/').to_string(),
                kind: item.kind,
                size_bytes: item.size_bytes.max(0) as u64,
                mark,
            });
        }
    }

    let (mut items, has_unhydrated) = if entries.is_empty() {
        (Vec::new(), false)
    } else {
        let projection = PathStatusProjection::from_tree_and_storage(tree, storage, hydration, env);
        let has_unhydrated = projection.has_unhydrated_offline_marks();
        let items = project_offline_entry_inputs(mountpoint, &projection, &entries);
        (items, has_unhydrated)
    };
    items.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok((
        OfflineListSnapshot {
            mountpoint: mountpoint.to_path_buf(),
            items,
        },
        has_unhydrated,
    ))
}

/// Projects all `Available Offline` marks in `storage` through the canonical
/// [`PathStatusProjection`] using a pre-loaded [`EffectiveTree`] and [`HydrationSnapshot`].
///
/// Shared between live [`DriveRuntime::list_offline`] and stopped-daemon CLI
/// `outpost-drive offline list` so both produce identical sorted snapshots.
pub fn project_offline_items(
    mountpoint: &Path,
    storage: &AccountStorage,
    tree: &EffectiveTree,
    hydration: HydrationSnapshot,
    env: ProjectionEnv,
) -> Result<OfflineListSnapshot> {
    let (snapshot, _) = project_offline_items_inner(mountpoint, storage, tree, hydration, env)?;
    Ok(snapshot)
}

pub(crate) async fn run_cancellable<F, T>(
    shutdown: &CancellationToken,
    logout_cancel: &CancellationToken,
    fut: F,
) -> Result<T>
where
    F: Future<Output = T>,
{
    tokio::select! {
        biased;
        _ = shutdown.cancelled() => Err(RuntimeError::BlockedByGuard(
            "operation cancelled: runtime is shutting down".to_string(),
        )),
        _ = logout_cancel.cancelled() => Err(RuntimeError::BlockedByGuard(
            "operation cancelled: account is signing out or revoked".to_string(),
        )),
        res = fut => Ok(res),
    }
}

/// RAII guard incrementing `active_transfers` while a sync/replay pass is running
/// and guaranteeing decrement even on cancellation/drop.
pub(crate) struct ActiveTransferGuard {
    runtime: Arc<DriveRuntimeInner>,
}

impl ActiveTransferGuard {
    pub(crate) fn enter(runtime: &Arc<DriveRuntimeInner>) -> Self {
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
            {
                let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
                c.verifying_revocation = true;
            }
            rt.bump_state_token();
            rt.emit_status_changed();
        }
        Ok(())
    }

    fn on_revocation_aborted(&self) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            if let Some(session) = rt.mount_lifecycle.retained_session() {
                let _ = session.os_sync_adapter().on_revocation_aborted();
            }
            rt.mount_lifecycle.finish_revocation_verification(false);
            if let Some(acct) = rt.active_account() {
                acct.reset_after_revocation_abort();
            }
            {
                let mut c = rt.counters.write().unwrap_or_else(|p| p.into_inner());
                c.verifying_revocation = false;
            }
            rt.bump_state_token();
            rt.emit_status_changed();
        }
        Ok(())
    }

    fn on_account_locked(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.apply_revocation_lock(reason);
        }
        Ok(())
    }

    fn on_account_wiped(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.apply_revocation_wipe(reason);
        }
        Ok(())
    }

    fn on_protocol_too_old(&self, _min_revision: u32) -> outpost_drive_core::Result<()> {
        if let Some(rt) = self.runtime.upgrade() {
            rt.pause_for_protocol_too_old_callback();
        }
        Ok(())
    }
}

pub(crate) struct SetAvailableOfflineOutcome {
    result: Result<Vec<OfflineItemSnapshot>>,
    partial_paths: Vec<String>,
}

impl SetAvailableOfflineOutcome {
    fn err(err: RuntimeError, partial_paths: Vec<String>) -> Self {
        Self {
            result: Err(err),
            partial_paths,
        }
    }
}

enum SingleResolutionStep {
    Resolved,
    Failed {
        failure: ConflictResolutionFailure,
        detected_conflict: Option<Box<ConflictRecord>>,
    },
}

/// RAII guard cancelling background replay while `logout()` prepares to acquire
/// `sync_op_lock` and restoring it automatically if logout aborts before commit.
struct LogoutBgReplayGuard {
    runtime: Arc<DriveRuntimeInner>,
    acct: Arc<ActiveAccountContext>,
    armed: bool,
}

impl LogoutBgReplayGuard {
    fn cancel_bg_replay(
        runtime: &Arc<DriveRuntimeInner>,
        acct: &Arc<ActiveAccountContext>,
    ) -> Self {
        {
            let _pause_guard = runtime.pause_lock.lock().unwrap_or_else(|p| p.into_inner());
            acct.cancel_bg_replay();
        }
        Self {
            runtime: Arc::clone(runtime),
            acct: Arc::clone(acct),
            armed: true,
        }
    }

    fn restore_now(&mut self) {
        if !self.armed {
            return;
        }
        self.armed = false;
        let should_wake = {
            let _pause_guard = self
                .runtime
                .pause_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let paused = self
                .runtime
                .counters
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .paused;
            if !paused
                && !self.runtime.shutdown.is_cancelled()
                && !self.acct.logout_cancel.is_cancelled()
                && self.runtime.is_active_account(&self.acct)
            {
                self.acct.reset_bg_replay_cancel();
                true
            } else {
                false
            }
        };
        if should_wake {
            self.runtime.sync_wake.notify_one();
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for LogoutBgReplayGuard {
    fn drop(&mut self) {
        self.restore_now();
    }
}

impl DriveRuntimeInner {
    async fn abort_logout_and_remount<'a>(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountContext>,
        was_mounted: bool,
        logout_mount_gate: &mut Option<LogoutMountGuard<'a>>,
        bg_replay_guard: &mut LogoutBgReplayGuard,
    ) {
        // Lift the logout-in-progress mount gate and restore background replay BEFORE
        // attempting to remount so our own recovery mount succeeds cleanly.
        let _ = logout_mount_gate.take();
        bg_replay_guard.restore_now();
        if was_mounted && !self.user_unmounted.load(Ordering::SeqCst) {
            let _ = self.try_mount_preserving_account(acct).await;
        }
    }

    fn record_post_commit_logout_failure(&self, acct_id: Option<u64>, err: &RuntimeError) {
        if let Some(expected_id) = acct_id {
            let _ = self.clear_active_account_if_id(expected_id);
        }
        {
            let mut c = self.counters.write().unwrap_or_else(|p| p.into_inner());
            c.online = false;
            c.paused = false;
            c.active_transfers = 0;
            c.signed_in = false;
            c.last_error = Some(err.to_string());
        }
        self.bump_state_token();
        self.emit_status_changed();
    }

    async fn logout_active_account_locked(
        self: &Arc<Self>,
        acct: Arc<ActiveAccountContext>,
        options: LogoutOptions,
    ) -> Result<LogoutOutcome> {
        let export_dir_validated: Option<PathBuf> = match options.export_unsaved_dir.as_deref() {
            Some(raw) => Some(validate_export_dir(
                raw,
                Some(&self.mountpoint),
                &self.storage_roots,
                acct.storage.paths(),
            )?),
            None => None,
        };

        // Fast pre-check BEFORE unmounting so a clearly blocked logout never disrupts
        // an active mount.
        let initial_summary = unsaved_work_summary(&acct.storage)?;
        if initial_summary.has_unsaved() && export_dir_validated.is_none() && !options.discard {
            return Err(RuntimeError::UnsavedChanges {
                pending_changes: initial_summary.pending_changes,
                conflicts: initial_summary.conflicts,
                message: format!(
                    "cannot sign out: {} Pending Changes and {} unresolved conflicts exist; wait to sync, pass --export-unsaved <dir>, or pass --discard",
                    initial_summary.pending_changes, initial_summary.conflicts
                ),
            });
        }

        // Cancel in-flight background replay via the replaceable `bg_replay_cancel` token
        // BEFORE awaiting `sync_op_lock` so logout never stalls behind a long background
        // transfer, while keeping `logout_cancel` untouched so aborting leaves the
        // supervisor and mount healthy.
        let mut bg_replay_guard = LogoutBgReplayGuard::cancel_bg_replay(self, &acct);

        let op_guard = tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => {
                return Err(RuntimeError::BlockedByGuard(
                    "logout cancelled: runtime is shutting down".to_string(),
                ));
            }
            guard = acct.sync_op_lock.lock() => guard,
        };

        let was_mounted = self.mount_lifecycle.is_mounted();

        // Sample pre-export fingerprint BEFORE exporting so any write landing during
        // pre-unmount export is guaranteed to trigger the post-unmount export pass.
        let pre_export_summary = unsaved_work_summary(&acct.storage)?;
        let mut exported_dir: Option<PathBuf> = None;
        let mut exported_files = 0usize;
        if let Some(ref dir_path) = export_dir_validated {
            let storage_export = Arc::clone(&acct.storage);
            let mp_export = was_mounted.then(|| self.mountpoint.clone());
            let dir_clone = dir_path.clone();
            exported_files = tokio::task::spawn_blocking(move || {
                export_unsaved_copies(&storage_export, mp_export.as_deref(), &dir_clone)
            })
            .await
            .map_err(|e| RuntimeError::ExportFailed(format!("export task panicked: {e}")))?
            .map_err(map_export_error)?;
            exported_dir = Some(dir_path.clone());
        }

        // Acquire the logout-in-progress mount gate BEFORE unmounting so neither public
        // `mount()` nor supervisor `StillValid` can remount while logout is unmounting,
        // exporting, or committing.
        let mut logout_mount_gate = Some(self.mount_lifecycle.enter_logout_mount_gate());

        let did_unmount = self.mount_lifecycle.unmount(false, false).await?;
        if did_unmount {
            let state_token = self.bump_state_token();
            self.emit_event(RuntimeEvent::MountChanged {
                mountpoint: self.mountpoint.clone(),
                mounted: false,
                state_token,
            });
            self.emit_status_changed();
        }

        // Re-check unsaved work AFTER unmount completes so any write that landed between
        // the pre-check and unmount is caught deterministically.
        let mut final_summary = match unsaved_work_summary(&acct.storage) {
            Ok(s) => s,
            Err(err) => {
                self.abort_logout_and_remount(
                    &acct,
                    was_mounted,
                    &mut logout_mount_gate,
                    &mut bg_replay_guard,
                )
                .await;
                return Err(err);
            }
        };

        if final_summary.has_unsaved() && export_dir_validated.is_none() && !options.discard {
            self.abort_logout_and_remount(
                &acct,
                was_mounted,
                &mut logout_mount_gate,
                &mut bg_replay_guard,
            )
            .await;
            return Err(RuntimeError::UnsavedChanges {
                pending_changes: final_summary.pending_changes,
                conflicts: final_summary.conflicts,
                message: format!(
                    "cannot sign out: {} Pending Changes and {} unresolved conflicts appeared before unmount; wait to sync, pass --export-unsaved <dir>, or pass --discard",
                    final_summary.pending_changes, final_summary.conflicts
                ),
            });
        }

        // Mode (b): If new unsaved work appeared between pre-unmount export and unmount,
        // run a second post-unmount export; remount cleanly and abort if that fails.
        if let Some(ref dir_path) = export_dir_validated {
            if final_summary.fingerprint != pre_export_summary.fingerprint {
                let storage_export = Arc::clone(&acct.storage);
                let dir_clone = dir_path.clone();
                let post_res = tokio::task::spawn_blocking(move || {
                    export_unsaved_copies(&storage_export, None, &dir_clone)
                })
                .await
                .map_err(|e| RuntimeError::ExportFailed(format!("export task panicked: {e}")))
                .and_then(|r| r.map_err(map_export_error));
                match post_res {
                    Ok(count) => {
                        exported_files = exported_files.saturating_add(count);
                    }
                    Err(err) => {
                        self.abort_logout_and_remount(
                            &acct,
                            was_mounted,
                            &mut logout_mount_gate,
                            &mut bg_replay_guard,
                        )
                        .await;
                        return Err(err);
                    }
                }
            }
        }

        // Pre-flight non-destructive config & keystore checks BEFORE stopping supervisor
        // so unreadable keystore or malformed config aborts and remounts cleanly.
        let preflight_res = (|| -> Result<()> {
            let _ = self.credential_store.load(&acct.account_key)?;
            let mut cfg = self.config_store.load()?;
            cfg.clear_account_identity();
            cfg.validate()?;
            Ok(())
        })();
        if let Err(err) = preflight_res {
            self.abort_logout_and_remount(
                &acct,
                was_mounted,
                &mut logout_mount_gate,
                &mut bg_replay_guard,
            )
            .await;
            return Err(err);
        }

        // Commit point: export & unmount succeeded. Disarm bg-replay restore, cancel
        // background supervisor, release `sync_op_lock`, and wait for supervisor exit.
        bg_replay_guard.disarm();
        self.cancel_busy_retry_wake();
        acct.cancel_for_revocation();
        acct.logout_cancel.cancel();
        self.set_account_offline(&acct);
        drop(op_guard);
        self.stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT).await;

        // Confirm no mounted session is retained and re-verify unsaved-work fingerprint
        // right before revoking and wiping.
        if self.mount_lifecycle.has_retained_session() {
            if let Err(err) = self.mount_lifecycle.unmount(false, false).await {
                self.record_post_commit_logout_failure(Some(acct.context_id), &err);
                return Err(err);
            }
        }
        let commit_summary = match unsaved_work_summary(&acct.storage) {
            Ok(s) => s,
            Err(err) => {
                self.record_post_commit_logout_failure(Some(acct.context_id), &err);
                return Err(err);
            }
        };
        if commit_summary.fingerprint != final_summary.fingerprint {
            if export_dir_validated.is_none() && !options.discard && commit_summary.has_unsaved() {
                let err = RuntimeError::UnsavedChanges {
                    pending_changes: commit_summary.pending_changes,
                    conflicts: commit_summary.conflicts,
                    message: format!(
                        "cannot sign out: {} Pending Changes and {} unresolved conflicts appeared before wipe; pass --export-unsaved <dir> or --discard",
                        commit_summary.pending_changes, commit_summary.conflicts
                    ),
                };
                self.record_post_commit_logout_failure(Some(acct.context_id), &err);
                return Err(err);
            }
            if let Some(ref dir_path) = export_dir_validated {
                let storage_export = Arc::clone(&acct.storage);
                let dir_clone = dir_path.clone();
                match tokio::task::spawn_blocking(move || {
                    export_unsaved_copies(&storage_export, None, &dir_clone)
                })
                .await
                .map_err(|e| RuntimeError::ExportFailed(format!("export task panicked: {e}")))
                .and_then(|r| r.map_err(map_export_error))
                {
                    Ok(count) => {
                        exported_files = exported_files.saturating_add(count);
                    }
                    Err(err) => {
                        self.record_post_commit_logout_failure(Some(acct.context_id), &err);
                        return Err(err);
                    }
                }
            }
            final_summary = commit_summary;
        }

        let revoker = SessionTokenRevoker::new(Arc::clone(&acct.session));
        let token_revoked = match revoke_and_wipe_account(
            &revoker,
            self.credential_store.as_ref(),
            &self.storage_roots,
            &acct.account_key,
            self.config_store.as_ref(),
        )
        .await
        {
            Ok(revoked) => revoked,
            Err(err) => {
                self.record_post_commit_logout_failure(Some(acct.context_id), &err);
                return Err(err);
            }
        };

        self.hydration_factory.drop_account(&acct.account_key);
        self.user_unmounted.store(false, Ordering::SeqCst);
        self.mount_lifecycle.allow_mounts();
        self.reset_signed_out();
        drop(logout_mount_gate);
        self.bump_state_token();
        self.emit_status_changed();

        let (discarded_pending_changes, discarded_conflicts) = if exported_dir.is_some() {
            (0, 0)
        } else {
            (final_summary.pending_changes, final_summary.conflicts)
        };

        Ok(LogoutOutcome {
            signed_out: true,
            unmounted: !self.mount_lifecycle.is_mounted(),
            token_revoked,
            exported_dir,
            exported_files,
            discarded_pending_changes,
            discarded_conflicts,
        })
    }

    async fn logout_inactive_or_locked_account_locked(
        self: &Arc<Self>,
        options: LogoutOptions,
    ) -> Result<LogoutOutcome> {
        let cfg = self.config_store.load()?;
        let Some(account_key) = self.resolve_account_key(&cfg)? else {
            return Err(RuntimeError::NotSignedIn(
                "not signed in to an Outpost Instance".to_string(),
            ));
        };

        let _logout_mount_gate = self.mount_lifecycle.enter_logout_mount_gate();

        // Stop any lingering supervisor and unmount any retained session FIRST so no
        // background task or mount can mutate storage while inspecting/exporting unsaved work.
        self.cancel_busy_retry_wake();
        self.stop_supervisor_task(SHUTDOWN_TASK_JOIN_TIMEOUT).await;
        if self.mount_lifecycle.has_retained_session() {
            let did_unmount = self.mount_lifecycle.unmount(false, false).await?;
            if did_unmount {
                let state_token = self.bump_state_token();
                self.emit_event(RuntimeEvent::MountChanged {
                    mountpoint: self.mountpoint.clone(),
                    mounted: false,
                    state_token,
                });
                self.emit_status_changed();
            }
        }

        let storage = Arc::new(AccountStorage::open(&self.storage_roots, &account_key)?);
        let export_dir_validated: Option<PathBuf> = match options.export_unsaved_dir.as_deref() {
            Some(raw) => Some(validate_export_dir(
                raw,
                Some(&self.mountpoint),
                &self.storage_roots,
                storage.paths(),
            )?),
            None => None,
        };

        let is_locked = storage.lock_status()?.locked;
        let summary = unsaved_work_summary(&storage)?;
        if summary.has_unsaved() && export_dir_validated.is_none() && !options.discard {
            return Err(RuntimeError::UnsavedChanges {
                pending_changes: summary.pending_changes,
                conflicts: summary.conflicts,
                message: format!(
                    "cannot sign out: {} Pending Changes and {} unresolved conflicts exist on this account; pass --export-unsaved <dir> or --discard",
                    summary.pending_changes, summary.conflicts
                ),
            });
        }

        let mut exported_dir: Option<PathBuf> = None;
        let mut exported_files = 0usize;
        if let Some(dir_path) = export_dir_validated {
            let storage_export = Arc::clone(&storage);
            let dir_clone = dir_path.clone();
            exported_files = tokio::task::spawn_blocking(move || {
                export_unsaved_copies(&storage_export, None, &dir_clone)
            })
            .await
            .map_err(|e| RuntimeError::ExportFailed(format!("export task panicked: {e}")))?
            .map_err(map_export_error)?;
            exported_dir = Some(dir_path);
        }

        let token_revoked = if !is_locked {
            // Unlocked inactive account (e.g., retry after prior logout wipe failure or
            // stopped account): revoke stored OAuth token when credentials exist and
            // propagate keystore deletion errors instead of swallowing them.
            let ca_cert_path = self.ca_cert_override.clone().or(cfg.ca_cert_path.clone());
            let has_creds = match self.credential_store.load(&account_key) {
                Ok(Some(_)) => true,
                Ok(None) => false,
                Err(err) => {
                    let runtime_err = RuntimeError::from(err);
                    self.record_post_commit_logout_failure(None, &runtime_err);
                    return Err(runtime_err);
                }
            };
            if has_creds {
                let content_store: Arc<dyn ContentStore> = Arc::new(OsManagedContentStore);
                let offline_engine =
                    self.instance_gateway
                        .create_offline_engine(OfflineEngineContext {
                            account_key: account_key.clone(),
                            storage: Arc::clone(&storage),
                            content_store: Arc::clone(&content_store),
                            replay_config: self.replay_config,
                            clock: Arc::clone(&self.clock),
                            ca_cert_path: ca_cert_path.clone(),
                        })?;
                let session = self.instance_gateway.open_session(InstanceSessionContext {
                    account_key: account_key.clone(),
                    storage: Arc::clone(&storage),
                    content_store,
                    offline_engine,
                    ca_cert_path,
                })?;
                drop(storage);
                let revoker = SessionTokenRevoker::new(session);
                match revoke_and_wipe_account(
                    &revoker,
                    self.credential_store.as_ref(),
                    &self.storage_roots,
                    &account_key,
                    self.config_store.as_ref(),
                )
                .await
                {
                    Ok(revoked) => revoked,
                    Err(err) => {
                        self.record_post_commit_logout_failure(None, &err);
                        return Err(err);
                    }
                }
            } else {
                drop(storage);
                if let Err(err) = self.credential_store.delete(&account_key) {
                    let runtime_err = RuntimeError::from(err);
                    self.record_post_commit_logout_failure(None, &runtime_err);
                    return Err(runtime_err);
                }
                if let Err(err) = wipe_account_dirs_and_config(
                    &self.storage_roots,
                    &account_key,
                    self.config_store.as_ref(),
                ) {
                    self.record_post_commit_logout_failure(None, &err);
                    return Err(err);
                }
                false
            }
        } else {
            drop(storage);
            // Best-effort delete any residual keystore entry (locked accounts already
            // dropped credentials during lock teardown).
            let _ = self.credential_store.delete(&account_key);
            if let Err(err) = wipe_account_dirs_and_config(
                &self.storage_roots,
                &account_key,
                self.config_store.as_ref(),
            ) {
                self.record_post_commit_logout_failure(None, &err);
                return Err(err);
            }
            false
        };

        self.hydration_factory.drop_account(&account_key);
        self.user_unmounted.store(false, Ordering::SeqCst);
        self.mount_lifecycle.allow_mounts();
        self.reset_signed_out();
        self.bump_state_token();
        self.emit_status_changed();

        let (discarded_pending_changes, discarded_conflicts) = if exported_dir.is_some() {
            (0, 0)
        } else {
            (summary.pending_changes, summary.conflicts)
        };

        Ok(LogoutOutcome {
            signed_out: true,
            unmounted: !self.mount_lifecycle.is_mounted(),
            token_revoked,
            exported_dir,
            exported_files,
            discarded_pending_changes,
            discarded_conflicts,
        })
    }

    async fn resolve_one_conflict_record(
        &self,
        acct: &ActiveAccountContext,
        access_token: &str,
        conflict: &ConflictRecord,
        resolution: ConflictResolutionChoice,
        rev_cancel: &CancellationToken,
    ) -> Result<SingleResolutionStep> {
        match resolution {
            ConflictResolutionChoice::ConfirmTrashRevokeShares => {
                let res = run_cancellable(
                    &self.shutdown,
                    rev_cancel,
                    acct.session.resolve_trash_impact(
                        access_token,
                        &conflict.id,
                        TrashImpactResolution::TrashAndRevokeShareLinks,
                    ),
                )
                .await?;
                match res {
                    Ok(outcome) => Ok(classify_trash_impact_outcome(&conflict.id, outcome)),
                    Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    })) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        self.apply_protocol_too_old_for_account(acct, min_revision, detail);
                        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        }))
                    }
                    Err(err) => Err(err),
                }
            }
            ConflictResolutionChoice::CancelTrashKeepFile => {
                let res = run_cancellable(
                    &self.shutdown,
                    rev_cancel,
                    acct.session.resolve_trash_impact(
                        access_token,
                        &conflict.id,
                        TrashImpactResolution::KeepFile,
                    ),
                )
                .await?;
                match res {
                    Ok(outcome) => Ok(classify_trash_impact_outcome(&conflict.id, outcome)),
                    Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    })) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        self.apply_protocol_too_old_for_account(acct, min_revision, detail);
                        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        }))
                    }
                    Err(err) => Err(err),
                }
            }
            ConflictResolutionChoice::KeepMine
            | ConflictResolutionChoice::KeepServer
            | ConflictResolutionChoice::KeepBoth => {
                let strategy = match resolution {
                    ConflictResolutionChoice::KeepMine => ConflictResolution::KeepMine,
                    ConflictResolutionChoice::KeepServer => ConflictResolution::KeepServer,
                    ConflictResolutionChoice::KeepBoth => ConflictResolution::KeepBoth,
                    ConflictResolutionChoice::ConfirmTrashRevokeShares
                    | ConflictResolutionChoice::CancelTrashKeepFile => {
                        return Err(RuntimeError::InvalidArgument(
                            "unexpected trash impact strategy for content conflict".to_string(),
                        ));
                    }
                };
                let res = run_cancellable(
                    &self.shutdown,
                    rev_cancel,
                    acct.session
                        .resolve_conflict(access_token, &conflict.id, strategy),
                )
                .await?;
                match res {
                    Ok(outcome) => Ok(classify_conflict_resolution_outcome(&conflict.id, outcome)),
                    Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                        min_revision,
                        message,
                    })) => {
                        let detail = (!message.trim().is_empty()).then_some(message.as_str());
                        self.apply_protocol_too_old_for_account(acct, min_revision, detail);
                        Err(RuntimeError::Core(DriveError::ProtocolTooOld {
                            min_revision,
                            message,
                        }))
                    }
                    Err(err) => Err(err),
                }
            }
        }
    }
}

fn classify_conflict_resolution_outcome(
    conflict_id: &str,
    outcome: ConflictResolutionOutcome,
) -> SingleResolutionStep {
    match outcome {
        ConflictResolutionOutcome::ResolvedKeepMine { .. }
        | ConflictResolutionOutcome::ResolvedKeepServer { .. }
        | ConflictResolutionOutcome::ResolvedKeepBoth { .. } => SingleResolutionStep::Resolved,
        ConflictResolutionOutcome::Reconflicted(refreshed) => {
            let message = format!(
                "{conflict_id}: reconflicted — file changed again on the server during resolution; refreshed conflict {} ({})",
                refreshed.id, refreshed.local_path
            );
            let failure = ConflictResolutionFailure {
                conflict_id: conflict_id.to_string(),
                kind: ConflictResolutionFailureKind::Reconflicted {
                    refreshed_conflict_id: refreshed.id.clone(),
                },
                message,
            };
            SingleResolutionStep::Failed {
                failure,
                detected_conflict: Some(Box::new(refreshed)),
            }
        }
        ConflictResolutionOutcome::HeldTrashImpact(hold) => {
            let message = format!(
                "{conflict_id}: held_trash_impact — {} active Share Link(s) would be revoked (conflict {}); resolve with confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)",
                hold.active_share_count, hold.id
            );
            let failure = ConflictResolutionFailure {
                conflict_id: conflict_id.to_string(),
                kind: ConflictResolutionFailureKind::HeldTrashImpact {
                    hold_conflict_id: hold.id.clone(),
                    active_share_count: hold.active_share_count,
                },
                message,
            };
            SingleResolutionStep::Failed {
                failure,
                detected_conflict: Some(Box::new(hold)),
            }
        }
    }
}

fn classify_trash_impact_outcome(
    conflict_id: &str,
    outcome: ReplayStepOutcome,
) -> SingleResolutionStep {
    match outcome {
        ReplayStepOutcome::Completed { .. } | ReplayStepOutcome::SelfHealed { .. } => {
            SingleResolutionStep::Resolved
        }
        ReplayStepOutcome::HeldTrashImpact { conflict, .. } => {
            let message = format!(
                "{conflict_id}: held_trash_impact — {} active Share Link(s) still require confirmation (conflict {})",
                conflict.active_share_count, conflict.id
            );
            let failure = ConflictResolutionFailure {
                conflict_id: conflict_id.to_string(),
                kind: ConflictResolutionFailureKind::HeldTrashImpact {
                    hold_conflict_id: conflict.id.clone(),
                    active_share_count: conflict.active_share_count,
                },
                message,
            };
            SingleResolutionStep::Failed {
                failure,
                detected_conflict: Some(Box::new(conflict)),
            }
        }
        ReplayStepOutcome::HeldConflict { conflict, .. } => {
            let message = format!(
                "{conflict_id}: reconflicted — Trash operation hit a conflict {} ({})",
                conflict.id, conflict.reason
            );
            let failure = ConflictResolutionFailure {
                conflict_id: conflict_id.to_string(),
                kind: ConflictResolutionFailureKind::Reconflicted {
                    refreshed_conflict_id: conflict.id.clone(),
                },
                message,
            };
            SingleResolutionStep::Failed {
                failure,
                detected_conflict: Some(Box::new(conflict)),
            }
        }
        ReplayStepOutcome::PartialUpload { .. } | ReplayStepOutcome::NoRunnableOps => {
            SingleResolutionStep::Failed {
                failure: ConflictResolutionFailure {
                    conflict_id: conflict_id.to_string(),
                    kind: ConflictResolutionFailureKind::Incomplete,
                    message: format!("{conflict_id}: Trash impact resolution did not complete"),
                },
                detected_conflict: None,
            }
        }
    }
}

fn conflict_to_summary(
    storage: &AccountStorage,
    mountpoint: &Path,
    c: ConflictRecord,
) -> ConflictSummary {
    let server_copy_abs_path = c
        .server_copy_path
        .as_deref()
        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok());
    let local_mount_path = mountpoint.join(c.local_path.trim_start_matches('/'));
    let local_abs_path = if local_mount_path.exists() {
        Some(local_mount_path)
    } else {
        c.local_copy_path
            .as_deref()
            .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok())
            .or(Some(local_mount_path))
    };
    ConflictSummary {
        id: c.id,
        item_id: c.item_id,
        local_path: c.local_path,
        server_copy_path: c.server_copy_path,
        local_abs_path,
        server_copy_abs_path,
        local_copy_path: c.local_copy_path,
        local_modified_at: c.local_modified_at,
        server_modified_at: c.server_modified_at,
        server_write_etag: c.server_write_etag,
        server_content_sha256: c.server_content_sha256,
        local_sha256: c.local_sha256,
        server_device_name: c.server_device_name,
        server_source: c.server_source,
        pending_change_id: c.pending_change_id,
        active_share_count: (c.active_share_count > 0).then_some(c.active_share_count),
        affected_item_count: (c.affected_item_count > 0).then_some(c.affected_item_count),
        reason: c.reason,
        created_at: c.created_at,
    }
}

fn map_export_error(err: RuntimeError) -> RuntimeError {
    match err {
        RuntimeError::InvalidArgument(msg) => RuntimeError::InvalidArgument(msg),
        RuntimeError::ExportFailed(msg) => RuntimeError::ExportFailed(msg),
        other => RuntimeError::ExportFailed(format!("failed to export unsaved copies: {other}")),
    }
}

fn first_failed_pending_error(pending: &[PendingChangeRecord]) -> Option<String> {
    pending
        .iter()
        .find(|op| op.state == STATE_FAILED)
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
