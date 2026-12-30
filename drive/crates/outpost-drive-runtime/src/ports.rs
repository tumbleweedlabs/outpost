//! Explicit OS-neutral host and remote port seams for `outpost-drive-runtime`
//! (Spec #1629 / Ticket #1638 / ADR-0039).
//!
//! Every external I/O boundary crosses an explicit, object-safe trait here:
//! - [`OsMountPort`] / [`MountedDriveSession`] / [`MountContext`] (OS virtual drive mount)
//! - [`HydrationStore`] / [`HydrationStoreFactory`] (explicit byte cache & hydration — zero default cache)
//! - [`InstanceGateway`] / [`InstanceSession`] / [`InstanceEventStream`] (remote Instance transport)
//! - [`UpdateCheckPort`] (protocol compatibility & passive GitHub Releases update checks)
//! - Core-owned [`TokenRefreshPort`], [`CredentialStore`], [`FilesystemStats`], and [`Clock`].

use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use outpost_drive_core::adapter::{ContentStore, OsSyncAdapter, TreeChangeBatch};
use outpost_drive_core::config::{AccountKey, UpdatesConfig};
use outpost_drive_core::content::{
    AutoCacheCap, CacheCapSnapshot, CacheConfig, CacheStatusSummary, EvictionReport,
    FreeUpSpaceReport, OfflineSyncReport,
};
use outpost_drive_core::http::{CapabilitiesResponse, InstanceMeta};
use outpost_drive_core::keystore::SecretString;
use outpost_drive_core::offline::{
    ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine, ReplayConfig, ReplayReport,
    ReplayStepOutcome, TrashImpactResolution,
};
use outpost_drive_core::projection::{HydrationSnapshot, MountLiveState};
use outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION;
use outpost_drive_core::shares::{CreateShareLinkRequest, ShareLink, ShareLinkLifecycle};
use outpost_drive_core::sse::SseEvent;
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark};
use outpost_drive_core::sync::{SseEventOutcome, SyncStepResult};
use outpost_drive_core::tree::{EffectiveTree, EffectiveTreeCache};
use outpost_drive_core::updates::{
    CompatibilityStatus, SystemUpdateClock, UpdateAndCompatibilityStatus, UpdateCheckContext,
    UpdateChecker, UpdateCheckerConfig, UpdateClock, UpdateStateStore, UpdateStatus,
    UpdateStatusKind,
};

pub use outpost_drive_core::content::{Clock, FilesystemStats};
pub use outpost_drive_core::keystore::CredentialStore;
pub use outpost_drive_core::revocation::TokenRefreshPort;

use crate::error::{Result, RuntimeError};

/// Heap-allocated `Send` future used across object-safe async port traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Callback invoked by an OS mount whenever a local write, rename, move, or trash
/// mutation stages durable work so the runtime invalidates caches and wakes replay.
pub type LocalMutationCallback = Arc<dyn Fn() + Send + Sync>;

/// OS-neutral connectivity and bearer token state shared between `DriveRuntime`
/// and an active OS mount adapter (such as Linux FUSE3 or Wave 3 Windows CldApi).
#[derive(Clone, PartialEq, Eq)]
pub enum OnlineAccessState {
    /// Connected to the Outpost Instance with a current bearer token.
    Online { access_token: SecretString },
    /// Offline (serve only locally available durable offline files, cached bytes,
    /// staged `Pending Changes`, and local-only ignored files).
    Offline,
}

impl fmt::Debug for OnlineAccessState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Online { .. } => f
                .debug_struct("Online")
                .field("access_token", &"[REDACTED]")
                .finish(),
            Self::Offline => f.write_str("Offline"),
        }
    }
}

/// Thread-safe handle for updating and reading [`OnlineAccessState`] across the
/// runtime control plane and an active [`MountedDriveSession`].
#[derive(Debug)]
pub struct OnlineAccessHandle {
    state: RwLock<OnlineAccessState>,
}

impl OnlineAccessHandle {
    /// Creates an online handle carrying `access_token`.
    pub fn online(access_token: impl Into<String>) -> Self {
        Self {
            state: RwLock::new(OnlineAccessState::Online {
                access_token: SecretString::new(access_token),
            }),
        }
    }

    /// Creates an offline handle.
    pub fn offline() -> Self {
        Self {
            state: RwLock::new(OnlineAccessState::Offline),
        }
    }

    /// Transitions to online mode with an updated bearer token.
    pub fn set_online(&self, access_token: impl Into<String>) {
        let mut guard = self.state.write().unwrap_or_else(|p| p.into_inner());
        *guard = OnlineAccessState::Online {
            access_token: SecretString::new(access_token),
        };
    }

    /// Transitions to offline mode, dropping the stored bearer token.
    pub fn set_offline(&self) {
        let mut guard = self.state.write().unwrap_or_else(|p| p.into_inner());
        *guard = OnlineAccessState::Offline;
    }

    /// Snapshots the current [`OnlineAccessState`].
    pub fn current(&self) -> OnlineAccessState {
        self.state.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Returns `true` when currently online.
    pub fn is_online(&self) -> bool {
        matches!(self.current(), OnlineAccessState::Online { .. })
    }

    /// Returns the active bearer token when online, or `None` when offline.
    pub fn access_token(&self) -> Option<SecretString> {
        match self.current() {
            OnlineAccessState::Online { access_token } => Some(access_token),
            OnlineAccessState::Offline => None,
        }
    }
}

/// Runtime-owned dependencies handed into [`OsMountPort::mount`].
///
/// Guarantees that the OS mount and `DriveRuntime` share the exact same
/// [`AccountStorage`], [`EffectiveTreeCache`], and single [`OfflineWriteEngine`]
/// (preventing split `queue_lock`s or duplicate tree snapshots).
pub struct MountContext {
    pub storage: Arc<AccountStorage>,
    pub tree_cache: Arc<EffectiveTreeCache>,
    pub offline_engine: Arc<OfflineWriteEngine>,
    pub online_access: Arc<OnlineAccessHandle>,
    pub on_local_mutation: LocalMutationCallback,
    pub initial_paused: bool,
}

/// Active virtual-drive mount session returned by [`OsMountPort::mount`].
///
/// Held behind `Arc<dyn MountedDriveSession>` so a timed-out or failed
/// [`Self::unmount`] never destroys the runtime's handle to a still-mounted drive:
/// callers can still retry `unmount`, inspect [`Self::live_state`], or update
/// [`Self::set_mount_status_override`].
pub trait MountedDriveSession: Send + Sync {
    /// Returns the OS mountpoint path managed by this session.
    fn mountpoint(&self) -> &Path;

    /// Returns the [`OsSyncAdapter`] wired to this live mount (kernel cache
    /// invalidation, remote-rename handling, immediate revocation unmount).
    fn os_sync_adapter(&self) -> Arc<dyn OsSyncAdapter>;

    /// Snapshots live OS mount state (open dirty items, vacated atomic-rename
    /// targets, active mount status override) for shared Path-Status Projection.
    fn live_state(&self) -> MountLiveState;

    /// Sets or clears a host-level mount status override (e.g., `Some("paused")`).
    fn set_mount_status_override(&self, status: Option<&str>);

    /// Returns `true` while the underlying OS mount session is still healthy and
    /// attached. Defaults to `true` for adapters that cannot probe mount liveness.
    fn is_alive(&self) -> bool {
        true
    }

    /// Idempotently unmounts the virtual drive within `timeout`, failing closed if the
    /// mount remains active after bounded fallback teardown.
    fn unmount(&self, timeout: Duration) -> BoxFuture<'_, Result<()>>;
}

/// Platform virtual-drive mount port (Linux FUSE3, Wave 3 Windows CldApi, or
/// pure-Rust in-memory test double).
pub trait OsMountPort: Send + Sync {
    /// Mounts `account_key` at `mountpoint` using runtime-supplied `ctx`.
    fn mount<'a>(
        &'a self,
        account_key: &'a AccountKey,
        mountpoint: &'a Path,
        ctx: MountContext,
    ) -> BoxFuture<'a, Result<Arc<dyn MountedDriveSession>>>;
}

/// Explicit byte-storage and hydration port injected into `DriveRuntime`.
///
/// The runtime never instantiates a hidden default local block cache; Linux injects
/// a `LocalContentCacheHydrationStore` sharing one `Arc<ContentCache>` per User with
/// FUSE3, while Wave 3 Windows injects its NTFS placeholder store.
pub trait HydrationStore: Send + Sync {
    /// Marks a Drive item or folder (recursively) `Available Offline` by item ID.
    fn mark_available_offline(&self, item_id: &str) -> Result<AvailableOfflineMark>;

    /// Marks a Drive item or folder (recursively) `Available Offline` by relative path.
    fn mark_available_offline_by_path(&self, rel_path: &str) -> Result<AvailableOfflineMark>;

    /// Frees local space for a single item ID (unmarking `Available Offline` if set).
    fn free_up_space_item(&self, item_id: &str) -> Result<FreeUpSpaceReport>;

    /// Frees local space for a relative Drive path (unmarking `Available Offline` if set).
    fn free_up_space_path(&self, rel_path: &str) -> Result<FreeUpSpaceReport>;

    /// Clears disposable auto-cached bytes globally while preserving `Available Offline`
    /// files and unsent `Pending Changes`.
    fn free_up_space_global(&self) -> Result<FreeUpSpaceReport>;

    /// Reconciles all `Available Offline` items against the current remote tree.
    fn reconcile_available_offline<'a>(
        &'a self,
        access_token: &'a str,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>>;

    /// Reconciles `Available Offline` items after applying a [`TreeChangeBatch`].
    fn reconcile_after_tree_sync<'a>(
        &'a self,
        access_token: &'a str,
        batch: &'a TreeChangeBatch,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>>;

    /// Runs prioritized `sync now [priority_path]` hydration for `Available Offline` items.
    fn sync_now<'a>(
        &'a self,
        access_token: &'a str,
        priority_path: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>>;

    /// Returns authoritative auto-cache, `Available Offline`, cap, and free-disk stats.
    fn cache_status(&self) -> Result<CacheStatusSummary>;

    /// Updates the live auto-cache cap in place and runs immediate LRU eviction.
    fn set_cap(&self, cap: AutoCacheCap) -> Result<(CacheCapSnapshot, EvictionReport)>;

    /// Runs an LRU auto-cache eviction sweep against the current live cap.
    fn evict_auto_cache(&self) -> Result<EvictionReport>;

    /// Loads a bulk [`HydrationSnapshot`] for shared Path-Status Projection.
    fn load_hydration_snapshot(&self, tree: &EffectiveTree) -> Result<HydrationSnapshot>;

    /// Invalidates any cached bulk hydration snapshot.
    fn invalidate_hydration_snapshot(&self);

    /// Returns the underlying [`ContentStore`] for [`outpost_drive_core::sync::SyncEngine`]
    /// and [`outpost_drive_core::revocation::RevocationCoordinator`] purges.
    fn content_store(&self) -> Arc<dyn ContentStore>;
}

/// Per-account parameters supplied when opening a [`HydrationStore`] via
/// [`HydrationStoreFactory::open`].
#[derive(Clone)]
pub struct HydrationStoreContext {
    pub account_key: AccountKey,
    pub storage: Arc<AccountStorage>,
    pub cache_config: CacheConfig,
    pub ca_cert_path: Option<PathBuf>,
}

/// Factory opening or retrieving the per-account [`HydrationStore`].
pub trait HydrationStoreFactory: Send + Sync {
    /// Opens or retrieves the [`HydrationStore`] for `ctx.account_key`.
    fn open(&self, ctx: &HydrationStoreContext) -> Result<Arc<dyn HydrationStore>>;

    /// Releases any cached host-side state for `account_key` after sign-out or wipe.
    fn drop_account(&self, _account_key: &AccountKey) {}
}

/// [`HydrationStoreFactory`] bound strictly to one [`AccountKey`] (convenient for
/// single-account setups and pure-Rust tests). Rejects mismatched accounts instead of
/// silently returning the wrong User's store after `reload_account()`.
pub struct StaticHydrationStoreFactory {
    account_key: AccountKey,
    store: Arc<dyn HydrationStore>,
}

impl StaticHydrationStoreFactory {
    /// Wraps `store` bound strictly to `account_key`.
    pub fn new(account_key: AccountKey, store: Arc<dyn HydrationStore>) -> Self {
        Self { account_key, store }
    }
}

impl HydrationStoreFactory for StaticHydrationStoreFactory {
    fn open(&self, ctx: &HydrationStoreContext) -> Result<Arc<dyn HydrationStore>> {
        if ctx.account_key != self.account_key {
            return Err(RuntimeError::Config(format!(
                "StaticHydrationStoreFactory bound to {} cannot open store for {}",
                self.account_key.storage_id(),
                ctx.account_key.storage_id()
            )));
        }
        Ok(Arc::clone(&self.store))
    }
}

/// Long-lived Server-Sent Events stream yielded by an [`InstanceSession`].
pub trait InstanceEventStream: Send {
    /// Returns the `X-Outpost-Latest-Seq` observed when the stream registered, if any.
    fn latest_seq(&self) -> Option<i64>;

    /// Reads the next typed [`SseEvent`], returning `Ok(None)` on clean EOF.
    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<SseEvent>>>;
}

/// Per-account remote transport session opened by [`InstanceGateway`].
pub trait InstanceSession: Send + Sync {
    /// Runs incremental delta sync (or full snapshot / `410` recovery).
    fn sync_delta_or_recover<'a>(
        &'a self,
        access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SyncStepResult>>;

    /// Opens the SSE stream directly without mutating the tree (used while sync is paused
    /// so `auth.revoked` still fires immediately).
    fn open_events_stream<'a>(
        &'a self,
        access_token: &'a str,
        last_event_id: Option<i64>,
    ) -> BoxFuture<'a, Result<Box<dyn InstanceEventStream>>>;

    /// Performs delta sync/recovery and opens the live SSE stream.
    fn sync_and_open_sse<'a>(
        &'a self,
        access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<(SyncStepResult, Box<dyn InstanceEventStream>)>>;

    /// Applies one SSE event to the local tree snapshot and `os_adapter`.
    fn apply_sse_event<'a>(
        &'a self,
        access_token: &'a str,
        event: SseEvent,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SseEventOutcome>>;

    /// Replays all runnable durable `Pending Changes` via the runtime-owned
    /// [`OfflineWriteEngine`].
    fn replay_all<'a>(&'a self, access_token: &'a str) -> BoxFuture<'a, Result<ReplayReport>>;

    /// Resolves a version, edit-vs-remote-delete, or name-collision conflict via the
    /// runtime-owned [`OfflineWriteEngine`].
    fn resolve_conflict<'a>(
        &'a self,
        access_token: &'a str,
        conflict_id: &'a str,
        resolution: ConflictResolution,
    ) -> BoxFuture<'a, Result<ConflictResolutionOutcome>>;

    /// Resolves a Share-Link Trash-impact hold via the runtime-owned [`OfflineWriteEngine`].
    fn resolve_trash_impact<'a>(
        &'a self,
        access_token: &'a str,
        conflict_id: &'a str,
        resolution: TrashImpactResolution,
    ) -> BoxFuture<'a, Result<ReplayStepOutcome>>;

    /// Lists Drive `Share Link`s for the requested lifecycle (`Current` or `Archived`).
    fn list_shares<'a>(
        &'a self,
        access_token: &'a str,
        lifecycle: ShareLinkLifecycle,
    ) -> BoxFuture<'a, Result<Vec<ShareLink>>>;

    /// Creates a read-only Drive `Share Link`.
    fn create_share<'a>(
        &'a self,
        access_token: &'a str,
        req: &'a CreateShareLinkRequest,
    ) -> BoxFuture<'a, Result<ShareLink>>;

    /// Revokes a Drive `Share Link` by ID.
    fn revoke_share<'a>(
        &'a self,
        access_token: &'a str,
        share_id: &'a str,
    ) -> BoxFuture<'a, Result<()>>;

    /// Builds a complete copyable public URL for `link` when permitted.
    fn copyable_share_url(&self, link: &ShareLink) -> Option<String>;

    /// Returns the [`TokenRefreshPort`] feeding `DriveRuntime`'s real
    /// [`outpost_drive_core::revocation::RevocationCoordinator`].
    fn token_refresh_port(&self) -> Arc<dyn TokenRefreshPort>;

    /// Revokes an OAuth token family (`POST /api/v1/oauth/revoke`) during manual sign-out.
    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>>;

    /// Fetches unauthenticated Instance metadata (`GET /api/v1/meta`).
    fn get_instance_meta(&self) -> BoxFuture<'_, Result<InstanceMeta>>;

    /// Fetches authenticated User/Instance capabilities (`GET /api/v1/me/capabilities`).
    fn get_capabilities<'a>(
        &'a self,
        access_token: &'a str,
    ) -> BoxFuture<'a, Result<CapabilitiesResponse>>;
}

/// Parameters for constructing the single runtime-owned [`OfflineWriteEngine`]
/// via [`InstanceGateway::create_offline_engine`], ensuring the engine shares the
/// gateway's exact HTTP client, TLS/CA pin, device metadata, and protocol revision.
pub struct OfflineEngineContext {
    pub account_key: AccountKey,
    pub storage: Arc<AccountStorage>,
    pub content_store: Arc<dyn ContentStore>,
    pub replay_config: ReplayConfig,
    pub clock: Arc<dyn Clock>,
    pub ca_cert_path: Option<PathBuf>,
}

/// Per-account parameters supplied to [`InstanceGateway::open_session`].
pub struct InstanceSessionContext {
    pub account_key: AccountKey,
    pub storage: Arc<AccountStorage>,
    pub content_store: Arc<dyn ContentStore>,
    pub offline_engine: Arc<OfflineWriteEngine>,
    pub ca_cert_path: Option<PathBuf>,
}

/// Remote Instance transport factory (production [`crate::HttpInstanceGateway`] or
/// pure-Rust in-memory test double).
pub trait InstanceGateway: Send + Sync {
    /// Constructs the single runtime-owned [`OfflineWriteEngine`] configured with
    /// this gateway's exact HTTP/TLS/device/protocol client configuration so
    /// `DriveRuntime` never constructs a separate divergent `DriveHttpClient`.
    fn create_offline_engine(&self, ctx: OfflineEngineContext) -> Result<Arc<OfflineWriteEngine>>;

    /// Opens a per-account [`InstanceSession`] sharing the runtime-owned
    /// `ctx.offline_engine` and matching client configuration.
    fn open_session(&self, ctx: InstanceSessionContext) -> Result<Arc<dyn InstanceSession>>;
}

/// Inputs for evaluating protocol compatibility and passive GitHub Releases update checks.
#[derive(Debug, Clone)]
pub struct UpdateCheckInput {
    pub signed_in: bool,
    pub instance_meta: Option<InstanceMeta>,
    pub capabilities: Option<CapabilitiesResponse>,
    pub local_config: UpdatesConfig,
    pub ca_cert_path: Option<PathBuf>,
    /// Populated when the Instance returned HTTP `426 app_too_old`.
    pub protocol_too_old_min_revision: Option<u32>,
    /// Optional server detail message accompanying HTTP `426 app_too_old`.
    pub protocol_too_old_message: Option<String>,
}

/// Async timer seam used by [`crate::DriveRuntime`] for supervisor reconnect
/// backoff, storage-busy retry delays, and daily update check cadence.
///
/// Production builds default to [`TokioRuntimeTimer`]; pure-Rust tests can inject
/// a deterministic manual timer to verify backoff progression, cancellation, and
/// daily refresh cadence with zero wall-clock sleeps.
pub trait RuntimeTimer: Send + Sync {
    /// Sleeps asynchronously for `duration`.
    fn sleep(&self, duration: Duration) -> BoxFuture<'_, ()>;
}

/// Default production [`RuntimeTimer`] backed by [`tokio::time::sleep`].
#[derive(Debug, Default, Clone, Copy)]
pub struct TokioRuntimeTimer;

impl RuntimeTimer for TokioRuntimeTimer {
    fn sleep(&self, duration: Duration) -> BoxFuture<'_, ()> {
        Box::pin(tokio::time::sleep(duration))
    }
}

/// Port evaluating server/client compatibility and passive release update checks.
pub trait UpdateCheckPort: Send + Sync {
    /// Evaluates compatibility and runs a passive update check when due and permitted.
    fn check_if_due<'a>(
        &'a self,
        input: UpdateCheckInput,
    ) -> BoxFuture<'a, UpdateAndCompatibilityStatus>;
}

/// Production OS-neutral [`UpdateCheckPort`] backed by `outpost_drive_core::updates::UpdateChecker`.
pub struct CoreUpdateCheckAdapter {
    base_config: UpdateCheckerConfig,
    clock: Arc<dyn UpdateClock>,
    state_store: Arc<dyn UpdateStateStore>,
}

impl CoreUpdateCheckAdapter {
    /// Creates an adapter using the system wall clock and supplied state store/config.
    pub fn new(base_config: UpdateCheckerConfig, state_store: Arc<dyn UpdateStateStore>) -> Self {
        Self::with_clock(base_config, Arc::new(SystemUpdateClock), state_store)
    }

    /// Creates an adapter with an injectable [`UpdateClock`] for deterministic tests.
    pub fn with_clock(
        base_config: UpdateCheckerConfig,
        clock: Arc<dyn UpdateClock>,
        state_store: Arc<dyn UpdateStateStore>,
    ) -> Self {
        Self {
            base_config,
            clock,
            state_store,
        }
    }

    fn fallback_not_checked_status(
        &self,
        local_enabled: bool,
        allowed_by_instance: Option<bool>,
    ) -> UpdateStatus {
        UpdateStatus {
            state: UpdateStatusKind::NotCheckedYet,
            current_version: self.base_config.current_version.to_string(),
            latest_version: None,
            release_tag: None,
            release_url: None,
            published_at: None,
            last_checked_at_unix: None,
            next_check_after_unix: None,
            check_enabled_locally: local_enabled,
            allowed_by_instance,
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        }
    }
}

impl UpdateCheckPort for CoreUpdateCheckAdapter {
    fn check_if_due<'a>(
        &'a self,
        input: UpdateCheckInput,
    ) -> BoxFuture<'a, UpdateAndCompatibilityStatus> {
        Box::pin(async move {
            if let Some(min_rev) = input.protocol_too_old_min_revision {
                let compat = CompatibilityStatus::from_protocol_too_old(
                    DRIVE_PROTOCOL_REVISION,
                    min_rev,
                    input.protocol_too_old_message.as_deref(),
                );
                let update =
                    self.fallback_not_checked_status(input.local_config.check_enabled, None);
                return UpdateAndCompatibilityStatus::from_parts(compat, update);
            }

            let compat = match input.instance_meta.as_ref() {
                Some(meta) => CompatibilityStatus::from_meta(meta, DRIVE_PROTOCOL_REVISION),
                None => CompatibilityStatus::unknown(DRIVE_PROTOCOL_REVISION),
            };

            let mut checker_cfg = self.base_config.clone();
            if input.ca_cert_path.is_some() {
                checker_cfg.ca_cert_path = input.ca_cert_path;
            }

            let ctx = UpdateCheckContext {
                signed_in: input.signed_in,
                capabilities: input.capabilities.as_ref(),
                local_config: &input.local_config,
            };

            let update = match UpdateChecker::new(
                checker_cfg,
                Arc::clone(&self.clock),
                Arc::clone(&self.state_store),
            ) {
                Ok(checker) => checker.check_if_due(&ctx).await,
                Err(_) => self.fallback_not_checked_status(
                    input.local_config.check_enabled,
                    input
                        .capabilities
                        .as_ref()
                        .map(|c| c.allows_external_lookups()),
                ),
            };

            UpdateAndCompatibilityStatus::from_parts(compat, update)
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use outpost_drive_core::adapter::{NoopOsSyncAdapter, OsManagedContentStore};
    use outpost_drive_core::config::{DriveClientConfig, InstanceUrl};
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::ReplayConfig;
    use outpost_drive_core::storage::StorageRoots;
    use outpost_drive_core::updates::{CompatibilityState, InMemoryUpdateStateStore};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[test]
    fn online_access_handle_transitions_and_redacts_secret_in_debug() {
        let handle = OnlineAccessHandle::online("secret-bearer-token-123");
        assert!(handle.is_online());
        assert_eq!(
            handle.access_token().unwrap().expose_secret(),
            "secret-bearer-token-123"
        );
        let dbg = format!("{:?}", handle.current());
        assert!(!dbg.contains("secret-bearer-token-123"));
        assert!(dbg.contains("REDACTED"));

        handle.set_offline();
        assert!(!handle.is_online());
        assert!(handle.access_token().is_none());

        handle.set_online("rotated-token-456");
        assert_eq!(
            handle.access_token().unwrap().expose_secret(),
            "rotated-token-456"
        );
    }

    struct StubSession {
        mp: PathBuf,
        override_status: RwLock<Option<String>>,
        fail_first_unmount: AtomicBool,
        unmount_calls: Arc<AtomicUsize>,
    }

    impl MountedDriveSession for StubSession {
        fn mountpoint(&self) -> &Path {
            &self.mp
        }

        fn os_sync_adapter(&self) -> Arc<dyn OsSyncAdapter> {
            Arc::new(NoopOsSyncAdapter)
        }

        fn live_state(&self) -> MountLiveState {
            MountLiveState {
                mount_status_override: self.override_status.read().unwrap().clone(),
                ..MountLiveState::default()
            }
        }

        fn set_mount_status_override(&self, status: Option<&str>) {
            *self.override_status.write().unwrap() = status.map(str::to_string);
        }

        fn unmount(&self, _timeout: Duration) -> BoxFuture<'_, Result<()>> {
            self.unmount_calls.fetch_add(1, Ordering::SeqCst);
            let should_fail = self.fail_first_unmount.swap(false, Ordering::SeqCst);
            Box::pin(async move {
                if should_fail {
                    Err(RuntimeError::Mount("mountpoint busy".to_string()))
                } else {
                    Ok(())
                }
            })
        }
    }

    struct StubMountPort {
        unmount_calls: Arc<AtomicUsize>,
    }

    impl OsMountPort for StubMountPort {
        fn mount<'a>(
            &'a self,
            _account_key: &'a AccountKey,
            mountpoint: &'a Path,
            ctx: MountContext,
        ) -> BoxFuture<'a, Result<Arc<dyn MountedDriveSession>>> {
            let initial_override = ctx.initial_paused.then(|| "paused".to_string());
            (ctx.on_local_mutation)();
            let session: Arc<dyn MountedDriveSession> = Arc::new(StubSession {
                mp: mountpoint.to_path_buf(),
                override_status: RwLock::new(initial_override),
                fail_first_unmount: AtomicBool::new(true),
                unmount_calls: Arc::clone(&self.unmount_calls),
            });
            Box::pin(async move { Ok(session) })
        }
    }

    #[tokio::test]
    async fn mount_context_and_mounted_drive_session_allow_unmount_retry_without_losing_handle() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let tree_cache = Arc::new(EffectiveTreeCache::new(Arc::clone(&storage)));
        let client =
            DriveHttpClient::new(DriveClientConfig::new(key.instance_url.clone())).unwrap();
        let content_store: Arc<dyn ContentStore> = Arc::new(OsManagedContentStore);
        let offline_engine = Arc::new(OfflineWriteEngine::new(
            client,
            Arc::clone(&storage),
            content_store,
            ReplayConfig::default(),
        ));
        let online_access = Arc::new(OnlineAccessHandle::offline());
        let mutated = Arc::new(AtomicBool::new(false));
        let mutated_clone = Arc::clone(&mutated);

        let ctx = MountContext {
            storage,
            tree_cache,
            offline_engine,
            online_access,
            on_local_mutation: Arc::new(move || mutated_clone.store(true, Ordering::SeqCst)),
            initial_paused: true,
        };

        let unmount_calls = Arc::new(AtomicUsize::new(0));
        let port: Box<dyn OsMountPort> = Box::new(StubMountPort {
            unmount_calls: Arc::clone(&unmount_calls),
        });
        let mp = tmp.path().join("Outpost Drive");
        let session = port.mount(&key, &mp, ctx).await.unwrap();
        assert!(mutated.load(Ordering::SeqCst));
        assert_eq!(session.mountpoint(), mp.as_path());
        assert_eq!(
            session.live_state().mount_status_override.as_deref(),
            Some("paused")
        );

        // First unmount fails (busy): handle stays alive so runtime can inspect live_state,
        // update mount_status_override, and retry idempotently.
        assert!(session.unmount(Duration::from_secs(4)).await.is_err());
        session.set_mount_status_override(None);
        assert_eq!(session.live_state().mount_status_override, None);
        let _adapter = session.os_sync_adapter();
        session.unmount(Duration::from_secs(4)).await.unwrap();
        assert_eq!(unmount_calls.load(Ordering::SeqCst), 2);
    }

    struct DummyHydrationStore;

    impl HydrationStore for DummyHydrationStore {
        fn mark_available_offline(&self, item_id: &str) -> Result<AvailableOfflineMark> {
            Err(RuntimeError::NotFound(item_id.to_string()))
        }

        fn mark_available_offline_by_path(&self, rel_path: &str) -> Result<AvailableOfflineMark> {
            Err(RuntimeError::NotFound(rel_path.to_string()))
        }

        fn free_up_space_item(&self, _item_id: &str) -> Result<FreeUpSpaceReport> {
            Ok(FreeUpSpaceReport::default())
        }

        fn free_up_space_path(&self, _rel_path: &str) -> Result<FreeUpSpaceReport> {
            Ok(FreeUpSpaceReport::default())
        }

        fn free_up_space_global(&self) -> Result<FreeUpSpaceReport> {
            Ok(FreeUpSpaceReport::default())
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
            Ok(CacheStatusSummary {
                computed_at: 0,
                configured_cap: AutoCacheCap::default(),
                auto_cache_bytes: 0,
                available_offline_bytes: 0,
                effective_cap_bytes: 0,
                raw_cap_bytes: 0,
                filesystem_free_bytes: 0,
                auto_cache_paused: false,
                offline_items_count: 0,
            })
        }

        fn set_cap(&self, cap: AutoCacheCap) -> Result<(CacheCapSnapshot, EvictionReport)> {
            let snap = CacheCapSnapshot {
                computed_at: 0,
                filesystem_free_bytes: 0,
                current_auto_cache_bytes: 0,
                raw_cap_bytes: 0,
                effective_cap_bytes: 0,
                auto_cache_paused: matches!(cap, AutoCacheCap::FixedBytes(0)),
            };
            Ok((
                snap,
                EvictionReport {
                    cap_snapshot: snap,
                    evicted_blocks: 0,
                    evicted_bytes: 0,
                    remaining_auto_cache_bytes: 0,
                },
            ))
        }

        fn evict_auto_cache(&self) -> Result<EvictionReport> {
            let snap = CacheCapSnapshot {
                computed_at: 0,
                filesystem_free_bytes: 0,
                current_auto_cache_bytes: 0,
                raw_cap_bytes: 0,
                effective_cap_bytes: 0,
                auto_cache_paused: false,
            };
            Ok(EvictionReport {
                cap_snapshot: snap,
                evicted_blocks: 0,
                evicted_bytes: 0,
                remaining_auto_cache_bytes: 0,
            })
        }

        fn load_hydration_snapshot(&self, _tree: &EffectiveTree) -> Result<HydrationSnapshot> {
            Ok(HydrationSnapshot::default())
        }

        fn invalidate_hydration_snapshot(&self) {}

        fn content_store(&self) -> Arc<dyn ContentStore> {
            Arc::new(OsManagedContentStore)
        }
    }

    #[test]
    fn static_hydration_store_factory_rejects_mismatched_account_key() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key_a = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_a",
        )
        .unwrap();
        let key_b = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_b",
        )
        .unwrap();
        let storage_a = Arc::new(AccountStorage::open(&roots, &key_a).unwrap());
        let storage_b = Arc::new(AccountStorage::open(&roots, &key_b).unwrap());

        let factory =
            StaticHydrationStoreFactory::new(key_a.clone(), Arc::new(DummyHydrationStore));

        assert!(factory
            .open(&HydrationStoreContext {
                account_key: key_a,
                storage: storage_a,
                cache_config: CacheConfig::default(),
                ca_cert_path: None,
            })
            .is_ok());

        assert!(factory
            .open(&HydrationStoreContext {
                account_key: key_b,
                storage: storage_b,
                cache_config: CacheConfig::default(),
                ca_cert_path: None,
            })
            .is_err());
    }

    #[tokio::test]
    async fn core_update_check_adapter_surfaces_protocol_too_old_non_destructively() {
        let adapter = CoreUpdateCheckAdapter::new(
            UpdateCheckerConfig::default(),
            Arc::new(InMemoryUpdateStateStore::default()),
        );
        let status = adapter
            .check_if_due(UpdateCheckInput {
                signed_in: true,
                instance_meta: None,
                capabilities: None,
                local_config: UpdatesConfig::default(),
                ca_cert_path: None,
                protocol_too_old_min_revision: Some(99),
                protocol_too_old_message: Some("please upgrade".to_string()),
            })
            .await;
        assert_eq!(status.compatibility.state, CompatibilityState::ClientTooOld);
        assert!(status.compatibility.sync_paused);
        assert_eq!(status.compatibility.min_drive_protocol_revision, Some(99));
    }
}
