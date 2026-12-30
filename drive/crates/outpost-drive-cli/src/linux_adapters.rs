//! Concrete Linux host adapters plugging into `outpost-drive-runtime`'s OS-neutral
//! ports (Spec #1629 / Ticket #1639 / ADR-0039):
//! - [`TomlRuntimeConfigStore`]: section-preserving TOML `RuntimeConfigStore` that
//!   keeps unrelated host-only sections (such as `[tray]` and Linux keystore keys) intact.
//! - [`LocalContentCacheHydrationStore`] & [`LinuxContentCacheFactory`]: single shared
//!   per-User `Arc<ContentCache>` backing both `DriveRuntime` and FUSE3.
//! - [`OnlineAccessProviderBridge`]: bridges `OnlineAccessHandle` to `outpost-drive-fuse`.
//! - [`LinuxFuseMountAdapter`] & [`LinuxMountedDriveSession`]: Linux FUSE3 `OsMountPort`
//!   wiring `OutpostFuseFs`, `ThumbnailReadGuard`, `SleepGuard`,
//!   `TrackerIgnoreVirtualEntryProvider`, Baloo exclusion, and bounded 4-second join +
//!   lazy `fusermount3 -u -z` fallback failing closed against `/proc/self/mountinfo`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::sync::RwLock;
use std::sync::{Arc, Mutex};
#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
use outpost_drive_core::adapter::OsSyncAdapter;
use outpost_drive_core::adapter::{ContentStore, TreeChangeBatch};
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::content::{
    AutoCacheCap, CacheCapSnapshot, CacheStatusSummary, Clock, ContentCache, EvictionReport,
    FilesystemStats, FreeUpSpaceReport, OfflineSyncReport, OsFilesystemStats, SystemClock,
};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::projection::HydrationSnapshot;
#[cfg(target_os = "linux")]
use outpost_drive_core::projection::MountLiveState;
use outpost_drive_core::storage::AvailableOfflineMark;
use outpost_drive_core::tree::EffectiveTree;
#[cfg(target_os = "linux")]
use outpost_drive_fuse::{
    ensure_baloo_excluded, ensure_baloo_excluded_in, find_mountinfo_entry, mount_drive,
    read_proc_mountinfo, FuseFsOptions, FuseMountConfig, FuseMountHandle, FuseOsSyncAdapter,
    HttpThumbnailFetcher, MountInfoEntry, OutpostFuseFs, ProcfsCmdlineReader, ReadGuard,
    SleepGuard, SystemBalooCommandRunner, ThumbnailGuardConfig, ThumbnailReadGuard,
    TokioGuardClock, TrackerIgnoreVirtualEntryProvider, VirtualEntryProvider,
};
use outpost_drive_fuse::{AccessProvider, AccessState};
use outpost_drive_runtime::{
    load_runtime_config_file, save_runtime_config_file, update_runtime_config_file, BoxFuture,
    HttpInstanceGateway, HydrationStore, HydrationStoreContext, HydrationStoreFactory,
    OnlineAccessHandle, OnlineAccessState, Result, RuntimeConfig, RuntimeConfigStore, RuntimeError,
};
#[cfg(target_os = "linux")]
use outpost_drive_runtime::{MountContext, MountedDriveSession, OsMountPort};

/// Section-preserving TOML [`RuntimeConfigStore`] backed by `config.toml` on disk.
#[derive(Debug, Clone)]
pub struct TomlRuntimeConfigStore {
    path: PathBuf,
}

impl TomlRuntimeConfigStore {
    /// Creates a TOML config store targeting `path`.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Returns the underlying TOML file path.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl RuntimeConfigStore for TomlRuntimeConfigStore {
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
        update_runtime_config_file(&self.path, mutate)
    }
}

/// Bridges OS-neutral [`OnlineAccessHandle`] to `outpost-drive-fuse`'s [`AccessProvider`]
/// so bearer token rotations and online/offline transitions propagate live to FUSE3 and
/// `ThumbnailReadGuard`.
#[derive(Debug, Clone)]
pub struct OnlineAccessProviderBridge {
    handle: Arc<OnlineAccessHandle>,
}

impl OnlineAccessProviderBridge {
    /// Wraps `handle` as a FUSE [`AccessProvider`].
    pub fn new(handle: Arc<OnlineAccessHandle>) -> Self {
        Self { handle }
    }
}

impl AccessProvider for OnlineAccessProviderBridge {
    fn current_access(&self) -> AccessState {
        match self.handle.current() {
            OnlineAccessState::Online { access_token } => AccessState::Online {
                access_token: access_token.expose_secret().to_string(),
            },
            OnlineAccessState::Offline => AccessState::Offline,
        }
    }
}

/// Linux [`HydrationStore`] wrapping a single per-User `Arc<ContentCache>` shared with
/// `LinuxFuseMountAdapter` (and `ThumbnailReadGuard`), preserving the single-cache lock
/// invariant across FUSE reads, eviction, Available Offline, and Free Up Space.
pub struct LocalContentCacheHydrationStore {
    cache: Arc<ContentCache>,
}

impl LocalContentCacheHydrationStore {
    /// Wraps an existing shared `Arc<ContentCache>`.
    pub fn new(cache: Arc<ContentCache>) -> Self {
        Self { cache }
    }

    /// Returns a clone of the shared `Arc<ContentCache>`.
    pub fn content_cache(&self) -> Arc<ContentCache> {
        Arc::clone(&self.cache)
    }
}

impl HydrationStore for LocalContentCacheHydrationStore {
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
        access_token: &'a str,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async move { Ok(self.cache.reconcile_available_offline(access_token).await?) })
    }

    fn reconcile_after_tree_sync<'a>(
        &'a self,
        access_token: &'a str,
        batch: &'a TreeChangeBatch,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async move {
            Ok(self
                .cache
                .reconcile_after_tree_sync(access_token, batch)
                .await?)
        })
    }

    fn sync_now<'a>(
        &'a self,
        access_token: &'a str,
        priority_path: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        Box::pin(async move { Ok(self.cache.sync_now(access_token, priority_path).await?) })
    }

    fn cache_status(&self) -> Result<CacheStatusSummary> {
        Ok(self.cache.status_summary()?)
    }

    fn set_cap(&self, cap: AutoCacheCap) -> Result<(CacheCapSnapshot, EvictionReport)> {
        Ok(self.cache.set_cap(cap)?)
    }

    fn evict_auto_cache(&self) -> Result<EvictionReport> {
        Ok(self.cache.evict_auto_cache()?)
    }

    fn load_hydration_snapshot(&self, tree: &EffectiveTree) -> Result<HydrationSnapshot> {
        Ok(self.cache.load_hydration_snapshot(tree)?)
    }

    fn invalidate_hydration_snapshot(&self) {
        self.cache.invalidate_hydration_snapshot();
    }

    fn content_store(&self) -> Arc<dyn ContentStore> {
        Arc::clone(&self.cache) as Arc<dyn ContentStore>
    }
}

struct SharedAccountCacheEntry {
    cache: Arc<ContentCache>,
    client: DriveHttpClient,
    ca_cert_path: Option<PathBuf>,
}

/// Shared per-User [`HydrationStoreFactory`] coordinating a single `Arc<ContentCache>`
/// and matching [`DriveHttpClient`] per [`AccountKey`] across `DriveRuntime` and
/// `LinuxFuseMountAdapter`.
pub struct LinuxContentCacheFactory {
    gateway: Arc<HttpInstanceGateway>,
    fs_stats: Arc<dyn FilesystemStats>,
    clock: Arc<dyn Clock>,
    entries: Mutex<HashMap<AccountKey, SharedAccountCacheEntry>>,
}

impl LinuxContentCacheFactory {
    /// Creates a factory backed by `gateway`, real OS filesystem stats, and system clock.
    pub fn new(gateway: Arc<HttpInstanceGateway>) -> Self {
        Self::with_providers(gateway, Arc::new(OsFilesystemStats), Arc::new(SystemClock))
    }

    /// Creates a factory with injectable [`FilesystemStats`] and [`Clock`] providers.
    pub fn with_providers(
        gateway: Arc<HttpInstanceGateway>,
        fs_stats: Arc<dyn FilesystemStats>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            gateway,
            fs_stats,
            clock,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Registers a pre-constructed `Arc<ContentCache>` + [`DriveHttpClient`] for
    /// `account_key` so callers/tests can inject a shared cache directly.
    pub fn register_existing(
        &self,
        account_key: AccountKey,
        cache: Arc<ContentCache>,
        client: DriveHttpClient,
        ca_cert_path: Option<PathBuf>,
    ) {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(
            account_key,
            SharedAccountCacheEntry {
                cache,
                client,
                ca_cert_path,
            },
        );
    }

    /// Returns the currently registered shared `Arc<ContentCache>` for `account_key`, if any.
    pub fn content_cache_for(&self, account_key: &AccountKey) -> Option<Arc<ContentCache>> {
        let guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.get(account_key).map(|e| Arc::clone(&e.cache))
    }

    /// Returns the [`DriveHttpClient`] registered alongside `account_key`'s cache, if any.
    pub fn http_client_for(&self, account_key: &AccountKey) -> Option<DriveHttpClient> {
        let guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.get(account_key).map(|e| e.client.clone())
    }

    #[cfg(target_os = "linux")]
    fn account_entry(
        &self,
        account_key: &AccountKey,
    ) -> Option<(Arc<ContentCache>, DriveHttpClient)> {
        let guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .get(account_key)
            .map(|e| (Arc::clone(&e.cache), e.client.clone()))
    }
}

impl HydrationStoreFactory for LinuxContentCacheFactory {
    fn open(&self, ctx: &HydrationStoreContext) -> Result<Arc<dyn HydrationStore>> {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = guard.get(&ctx.account_key) {
            if !Arc::ptr_eq(existing.cache.storage(), &ctx.storage) {
                return Err(RuntimeError::Config(format!(
                    "ContentCache already open for account {} with a different AccountStorage; call drop_account() before reopening",
                    ctx.account_key.storage_id()
                )));
            }
            if existing.ca_cert_path != ctx.ca_cert_path {
                return Err(RuntimeError::Config(format!(
                    "ContentCache already open for account {} with a different ca_cert_path; call drop_account() before reopening",
                    ctx.account_key.storage_id()
                )));
            }
            let cache = Arc::clone(&existing.cache);
            drop(guard);
            if cache.config().cap != ctx.cache_config.cap {
                let _ = cache.set_cap(ctx.cache_config.cap)?;
            }
            return Ok(Arc::new(LocalContentCacheHydrationStore::new(cache)));
        }

        let client = self.gateway.build_http_client(
            ctx.account_key.instance_url.clone(),
            ctx.ca_cert_path.clone(),
        )?;
        let cache = Arc::new(ContentCache::with_providers(
            client.clone(),
            Arc::clone(&ctx.storage),
            ctx.cache_config,
            Arc::clone(&self.fs_stats),
            Arc::clone(&self.clock),
        )?);
        guard.insert(
            ctx.account_key.clone(),
            SharedAccountCacheEntry {
                cache: Arc::clone(&cache),
                client,
                ca_cert_path: ctx.ca_cert_path.clone(),
            },
        );
        Ok(Arc::new(LocalContentCacheHydrationStore::new(cache)))
    }

    fn drop_account(&self, account_key: &AccountKey) {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.remove(account_key);
    }
}

/// Default upper bound on total unmount teardown wait (join + lazy fallback +
/// `/proc/self/mountinfo` check).
#[cfg(target_os = "linux")]
pub const DEFAULT_LINUX_UNMOUNT_JOIN_TIMEOUT: Duration = Duration::from_secs(4);

#[cfg(target_os = "linux")]
const CLEAN_JOIN_GRACE_PERIOD: Duration = Duration::from_millis(250);

#[cfg(target_os = "linux")]
const MOUNTINFO_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Configuration options for [`LinuxFuseMountAdapter`].
#[cfg(target_os = "linux")]
#[derive(Debug, Clone)]
pub struct LinuxFuseMountOptions {
    /// Subscribe to `org.freedesktop.login1.Manager.PrepareForSleep` on system D-Bus.
    pub listen_prepare_for_sleep: bool,
    /// Request `MountOption::AutoUnmount` when `fusermount3 >= 3.15`.
    pub prefer_auto_unmount: bool,
    /// Enable `FUSE_DEV_IOC_CLONE` (`clone_fd = true`).
    pub clone_fd: bool,
    /// Number of FUSE kernel event-loop reader threads.
    pub event_loop_threads: usize,
    /// Maximum time to wait for `/proc/self/mountinfo` readiness after mount.
    pub ready_timeout: Duration,
    /// Inner [`OutpostFuseFs`] runtime options.
    pub fs_options: FuseFsOptions,
    /// Whether to attempt best-effort KDE Baloo exclusion before mounting.
    pub enable_baloo_exclusion: bool,
    /// Optional explicit `baloofilerc` path override (used by isolated tests so host
    /// `$HOME/.config/baloofilerc` is never touched).
    pub baloo_config_path: Option<PathBuf>,
    /// Optional `$XDG_CACHE_HOME` override for `ThumbnailReadGuard` (defaults to the
    /// parent of `storage.paths().cache_app_dir`).
    pub xdg_cache_home: Option<PathBuf>,
    /// Upper bound on total unmount wait (join + lazy `fusermount3 -u -z` fallback +
    /// `/proc/self/mountinfo` verification; defaults to [`DEFAULT_LINUX_UNMOUNT_JOIN_TIMEOUT`] = 4s).
    pub max_unmount_join_timeout: Duration,
}

#[cfg(target_os = "linux")]
impl Default for LinuxFuseMountOptions {
    fn default() -> Self {
        Self {
            listen_prepare_for_sleep: true,
            prefer_auto_unmount: true,
            clone_fd: true,
            event_loop_threads: 2,
            ready_timeout: Duration::from_secs(10),
            fs_options: FuseFsOptions::default(),
            enable_baloo_exclusion: true,
            baloo_config_path: None,
            xdg_cache_home: None,
            max_unmount_join_timeout: DEFAULT_LINUX_UNMOUNT_JOIN_TIMEOUT,
        }
    }
}

#[cfg(target_os = "linux")]
fn is_mount_active_in_entries(
    entries: &[MountInfoEntry],
    mountpoint: &Path,
    expected_mount_id: Option<u64>,
) -> bool {
    match expected_mount_id {
        Some(id) => entries
            .iter()
            .any(|e| e.mount_id == id && e.is_outpost_fuse()),
        None => find_mountinfo_entry(entries, mountpoint).is_some_and(|e| e.is_outpost_fuse()),
    }
}

#[cfg(target_os = "linux")]
fn parse_outpost_mount_id_at_path(mountpoint: &Path) -> Result<Option<u64>> {
    let entries = read_proc_mountinfo().map_err(|err| {
        RuntimeError::Mount(format!(
            "failed to read /proc/self/mountinfo while inspecting {}: {err}",
            mountpoint.display()
        ))
    })?;
    Ok(find_mountinfo_entry(&entries, mountpoint)
        .filter(|e| e.is_outpost_fuse())
        .map(|e| e.mount_id))
}

#[cfg(target_os = "linux")]
fn compute_join_wait_budget(total_budget: Duration) -> Duration {
    // Reserve headroom strictly below the caller's deadline for lazy detach fallback and
    // `/proc/self/mountinfo` verification (1s for >= 4s budgets, or 25% for shorter budgets).
    let reserve = if total_budget >= Duration::from_secs(4) {
        Duration::from_secs(1)
    } else {
        total_budget / 4
    };
    total_budget.saturating_sub(reserve)
}

#[cfg(target_os = "linux")]
trait LinuxUnmountOps: Send + Sync {
    fn is_mount_active(&self, mountpoint: &Path, mount_id: Option<u64>) -> Result<bool>;
    fn force_lazy_unmount(&self, mountpoint: &Path) -> std::io::Result<()>;
}

#[cfg(target_os = "linux")]
#[derive(Debug, Default)]
struct RealLinuxUnmountOps;

#[cfg(target_os = "linux")]
impl LinuxUnmountOps for RealLinuxUnmountOps {
    fn is_mount_active(&self, mountpoint: &Path, mount_id: Option<u64>) -> Result<bool> {
        let entries = read_proc_mountinfo().map_err(|err| {
            RuntimeError::Mount(format!(
                "failed to read /proc/self/mountinfo while checking {}: {err}",
                mountpoint.display()
            ))
        })?;
        Ok(is_mount_active_in_entries(&entries, mountpoint, mount_id))
    }

    fn force_lazy_unmount(&self, mountpoint: &Path) -> std::io::Result<()> {
        for (bin, args) in [
            ("fusermount3", ["-u", "-z"].as_slice()),
            ("fusermount", ["-u", "-z"].as_slice()),
            ("umount", ["-l"].as_slice()),
        ] {
            if let Ok(status) = std::process::Command::new(bin)
                .args(args)
                .arg(mountpoint)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        Err(std::io::Error::other(format!(
            "lazy unmount failed for {}",
            mountpoint.display()
        )))
    }
}

#[cfg(target_os = "linux")]
fn run_bounded_unmount(
    mountpoint: &Path,
    mount_id: Option<u64>,
    total_budget: Duration,
    join_fn: Option<Box<dyn FnOnce() + Send>>,
    ops: &dyn LinuxUnmountOps,
) -> Result<()> {
    let join_budget = compute_join_wait_budget(total_budget);

    if let Some(join_fn) = join_fn {
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let _ = std::thread::Builder::new()
            .name("outpost-fuse-unmount-join".to_string())
            .spawn(move || {
                join_fn();
                let _ = done_tx.send(());
            });

        let join_deadline = Instant::now() + join_budget;
        let grace = join_budget.min(CLEAN_JOIN_GRACE_PERIOD);
        if matches!(
            done_rx.recv_timeout(grace),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ) {
            // `fuser` detaches lazily and `umount_and_join` may wait up to 5s for open
            // file descriptors. Once `/proc/self/mountinfo` confirms our recorded
            // `mount_id` has disappeared, unmount is complete and we return promptly
            // within the caller's deadline instead of blocking for the full join wait.
            loop {
                if !ops.is_mount_active(mountpoint, mount_id)? {
                    break;
                }
                let now = Instant::now();
                if now >= join_deadline {
                    break;
                }
                let step = join_deadline
                    .saturating_duration_since(now)
                    .min(MOUNTINFO_POLL_INTERVAL);
                if !matches!(
                    done_rx.recv_timeout(step),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ) {
                    break;
                }
            }
        }
    }

    // If our mount is still present in /proc/self/mountinfo after the bounded join
    // wait (for example, if fuser's unmounter did not detach it), invoke a lazy
    // detach fallback (`fusermount3 -u -z`) to clear the mount namespace.
    if ops.is_mount_active(mountpoint, mount_id)? {
        let _ = ops.force_lazy_unmount(mountpoint);
    }

    if ops.is_mount_active(mountpoint, mount_id)? {
        return Err(RuntimeError::Mount(format!(
            "failed to unmount Outpost Drive at {} (still active in /proc/self/mountinfo)",
            mountpoint.display()
        )));
    }

    Ok(())
}

/// Active Linux FUSE3 [`MountedDriveSession`] returned by [`LinuxFuseMountAdapter`].
#[cfg(target_os = "linux")]
pub struct LinuxMountedDriveSession {
    mountpoint: PathBuf,
    mount_id: Option<u64>,
    fs: Arc<RwLock<Option<OutpostFuseFs>>>,
    handle: Arc<Mutex<Option<FuseMountHandle>>>,
    adapter: Arc<FuseOsSyncAdapter>,
    unmount_lock: Arc<tokio::sync::Mutex<()>>,
    max_join_timeout: Duration,
    unmount_ops: Arc<dyn LinuxUnmountOps>,
}

#[cfg(target_os = "linux")]
impl Drop for LinuxMountedDriveSession {
    fn drop(&mut self) {
        let maybe_handle = self.handle.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(handle) = maybe_handle {
            // Trigger immediate unmount and hand off the blocking `umount_and_join`
            // to a detached OS thread so dropping a session never stalls a Tokio worker.
            let _ = self.adapter.on_revocation_started(None);
            let _ = std::thread::Builder::new()
                .name("outpost-fuse-drop-unmount".to_string())
                .spawn(move || {
                    let _ = handle.unmount();
                });
        }
    }
}

#[cfg(target_os = "linux")]
impl MountedDriveSession for LinuxMountedDriveSession {
    fn mountpoint(&self) -> &Path {
        &self.mountpoint
    }

    fn os_sync_adapter(&self) -> Arc<dyn OsSyncAdapter> {
        Arc::clone(&self.adapter) as Arc<dyn OsSyncAdapter>
    }

    fn live_state(&self) -> MountLiveState {
        self.fs
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(OutpostFuseFs::live_state))
            .unwrap_or_default()
    }

    fn set_mount_status_override(&self, status: Option<&str>) {
        if let Ok(guard) = self.fs.read() {
            if let Some(fs) = guard.as_ref() {
                fs.set_mount_status_override(status);
            }
        }
    }

    fn is_alive(&self) -> bool {
        let has_fs = self.fs.read().ok().is_some_and(|g| g.is_some());
        if !has_fs {
            return false;
        }
        self.unmount_ops
            .is_mount_active(&self.mountpoint, self.mount_id)
            .unwrap_or(false)
    }

    fn unmount(&self, timeout: Duration) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            // Move an `OwnedMutexGuard` into the blocking worker so cancelling this
            // future mid-flight (e.g., via an outer timeout) never releases the
            // serialization lock while the blocking teardown is still running.
            let unmount_guard = Arc::clone(&self.unmount_lock).lock_owned().await;
            let mountpoint = self.mountpoint.clone();
            let mount_id = self.mount_id;
            let fs = Arc::clone(&self.fs);
            let handle = Arc::clone(&self.handle);
            let adapter = Arc::clone(&self.adapter);
            let total_budget = timeout.min(self.max_join_timeout);
            let unmount_ops = Arc::clone(&self.unmount_ops);

            tokio::task::spawn_blocking(move || {
                let _guard = unmount_guard;
                let _ = adapter.on_revocation_started(None);
                let taken_handle = handle.lock().unwrap_or_else(|p| p.into_inner()).take();
                let join_fn: Option<Box<dyn FnOnce() + Send>> = taken_handle.map(|h| {
                    let f: Box<dyn FnOnce() + Send> = Box::new(move || {
                        let _ = h.unmount();
                    });
                    f
                });

                run_bounded_unmount(&mountpoint, mount_id, total_budget, join_fn, &*unmount_ops)?;

                // Drop our session reference to `OutpostFuseFs` once this mount is
                // confirmed gone from `/proc/self/mountinfo` so `live_state()` and
                // `is_alive()` reflect the unmounted state (note a lazily detached busy
                // FUSE session may keep its own internal `OutpostFuseFs` clone alive
                // until the last open descriptor closes).
                *fs.write().unwrap_or_else(|p| p.into_inner()) = None;
                Ok(())
            })
            .await
            .map_err(|err| RuntimeError::Mount(format!("unmount worker panicked: {err}")))?
        })
    }
}

/// Linux FUSE3 [`OsMountPort`] adapter wiring [`OutpostFuseFs`], shared per-User
/// `Arc<ContentCache>`, [`ThumbnailReadGuard`], [`SleepGuard`],
/// [`TrackerIgnoreVirtualEntryProvider`], and Baloo exclusion.
#[cfg(target_os = "linux")]
pub struct LinuxFuseMountAdapter {
    cache_factory: Arc<LinuxContentCacheFactory>,
    options: LinuxFuseMountOptions,
    unmount_ops: Arc<dyn LinuxUnmountOps>,
}

#[cfg(target_os = "linux")]
impl LinuxFuseMountAdapter {
    /// Creates a Linux FUSE3 mount adapter sharing caches with `cache_factory`.
    pub fn new(cache_factory: Arc<LinuxContentCacheFactory>) -> Self {
        Self::with_options(cache_factory, LinuxFuseMountOptions::default())
    }

    /// Creates a Linux FUSE3 mount adapter with custom [`LinuxFuseMountOptions`].
    pub fn with_options(
        cache_factory: Arc<LinuxContentCacheFactory>,
        options: LinuxFuseMountOptions,
    ) -> Self {
        Self {
            cache_factory,
            options,
            unmount_ops: Arc::new(RealLinuxUnmountOps),
        }
    }

    /// Returns the adapter's configured [`LinuxFuseMountOptions`].
    pub fn options(&self) -> &LinuxFuseMountOptions {
        &self.options
    }

    #[cfg(test)]
    fn with_unmount_ops(mut self, unmount_ops: Arc<dyn LinuxUnmountOps>) -> Self {
        self.unmount_ops = unmount_ops;
        self
    }
}

#[cfg(target_os = "linux")]
impl OsMountPort for LinuxFuseMountAdapter {
    fn mount<'a>(
        &'a self,
        account_key: &'a AccountKey,
        mountpoint: &'a Path,
        ctx: MountContext,
    ) -> BoxFuture<'a, Result<Arc<dyn MountedDriveSession>>> {
        let account_key = account_key.clone();
        let mountpoint = mountpoint.to_path_buf();
        Box::pin(async move {
            let (content_cache, client) = self
                .cache_factory
                .account_entry(&account_key)
                .ok_or_else(|| {
                    RuntimeError::Mount(format!(
                        "no shared ContentCache opened for account {}; call HydrationStoreFactory::open before mounting",
                        account_key.storage_id()
                    ))
                })?;

            if !Arc::ptr_eq(content_cache.storage(), &ctx.storage) {
                return Err(RuntimeError::Mount(format!(
                    "AccountStorage mismatch between MountContext and shared ContentCache for account {}",
                    account_key.storage_id()
                )));
            }
            if !Arc::ptr_eq(ctx.tree_cache.storage(), &ctx.storage) {
                return Err(RuntimeError::Mount(format!(
                    "AccountStorage mismatch between MountContext and EffectiveTreeCache for account {}",
                    account_key.storage_id()
                )));
            }

            let runtime_handle = tokio::runtime::Handle::current();
            let options = self.options.clone();
            let unmount_ops = Arc::clone(&self.unmount_ops);

            tokio::task::spawn_blocking(move || {
                // Best-effort KDE Baloo exclusion for the mount folder (Ticket #1294).
                if options.enable_baloo_exclusion {
                    let baloo_res = if let Some(ref baloo_path) = options.baloo_config_path {
                        ensure_baloo_excluded_in(
                            baloo_path,
                            None,
                            &mountpoint,
                            &SystemBalooCommandRunner,
                        )
                    } else {
                        ensure_baloo_excluded(&mountpoint)
                    };
                    if let Err(err) = baloo_res {
                        eprintln!(
                            "outpost-drive: Baloo exclusion skipped for {}: {err}",
                            mountpoint.display()
                        );
                    }
                }

                let sleep_guard = Arc::new(SleepGuard::new());
                let access_dyn: Arc<dyn AccessProvider> = Arc::new(
                    OnlineAccessProviderBridge::new(Arc::clone(&ctx.online_access)),
                );

                let xdg_cache_home = options.xdg_cache_home.clone().unwrap_or_else(|| {
                    ctx.storage
                        .paths()
                        .cache_app_dir
                        .parent()
                        .unwrap_or(&ctx.storage.paths().cache_app_dir)
                        .to_path_buf()
                });
                let thumb_cfg = ThumbnailGuardConfig::new(&mountpoint, xdg_cache_home);
                let thumb_fetcher =
                    Arc::new(HttpThumbnailFetcher::new(client, Arc::clone(&access_dyn)));
                let read_guard: Arc<dyn ReadGuard> = Arc::new(ThumbnailReadGuard::new(
                    thumb_cfg,
                    Arc::clone(&content_cache),
                    thumb_fetcher,
                    Arc::new(ProcfsCmdlineReader),
                    Arc::new(TokioGuardClock::new()),
                    runtime_handle.clone(),
                ));
                let virtual_entries: Arc<dyn VirtualEntryProvider> =
                    Arc::new(TrackerIgnoreVirtualEntryProvider);

                let fs = OutpostFuseFs::with_hooks(
                    Arc::clone(&ctx.storage),
                    content_cache,
                    Arc::clone(&ctx.offline_engine),
                    access_dyn,
                    sleep_guard,
                    read_guard,
                    virtual_entries,
                    options.fs_options.clone(),
                )
                .map_err(|source| RuntimeError::Io {
                    path: Some(mountpoint.clone()),
                    source,
                })?
                .with_tree_cache(Arc::clone(&ctx.tree_cache))
                .with_on_local_mutation(ctx.on_local_mutation);

                if ctx.initial_paused {
                    fs.set_mount_status_override(Some("paused"));
                }

                let mut mount_cfg = FuseMountConfig::new(&mountpoint);
                mount_cfg.event_loop_threads = options.event_loop_threads;
                mount_cfg.clone_fd = options.clone_fd;
                mount_cfg.prefer_auto_unmount = options.prefer_auto_unmount;
                mount_cfg.listen_prepare_for_sleep = options.listen_prepare_for_sleep;
                mount_cfg.ready_timeout = options.ready_timeout;

                let fs_for_session = fs.clone();
                let handle = mount_drive(fs, &mount_cfg, runtime_handle)
                    .map_err(|err| RuntimeError::Mount(err.to_string()))?;
                let mount_id = parse_outpost_mount_id_at_path(&mountpoint).ok().flatten();
                let adapter = handle.os_sync_adapter(Arc::clone(&ctx.storage));

                let session: Arc<dyn MountedDriveSession> = Arc::new(LinuxMountedDriveSession {
                    mountpoint,
                    mount_id,
                    fs: Arc::new(RwLock::new(Some(fs_for_session))),
                    handle: Arc::new(Mutex::new(Some(handle))),
                    adapter,
                    unmount_lock: Arc::new(tokio::sync::Mutex::new(())),
                    max_join_timeout: options.max_unmount_join_timeout,
                    unmount_ops,
                });
                Ok(session)
            })
            .await
            .map_err(|err| RuntimeError::Mount(format!("mount worker panicked: {err}")))?
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::fs;

    use outpost_drive_core::content::AutoCacheCap;
    use outpost_drive_ipc::TrayModeName;
    use outpost_drive_runtime::RuntimeCacheConfig;

    use crate::config::DriveAppConfig;

    #[test]
    fn toml_runtime_config_store_roundtrips_while_preserving_host_sections() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outpost-drive").join("config.toml");
        let store = TomlRuntimeConfigStore::new(&path);
        assert_eq!(store.path(), path.as_path());

        // Missing file loads OS-neutral defaults.
        let initial_default = store.load().unwrap();
        assert_eq!(initial_default, RuntimeConfig::default());

        // Seed a full Linux host config with [tray], keystore keys, and custom tables.
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let seed_toml = r#"
instance_url = "https://cloud.example.com"
user_id = "usr_42"
mountpoint = "/home/alice/Outpost Drive"
ca_cert_path = "/etc/ssl/outpost.pem"
allow_file_keystore = true
keystore_path = "/home/alice/.local/share/outpost-drive/credentials.enc"
systemd_credential_name = "outpost-drive-keystore-key"

[tray]
mode = "never"

[cache]
cap = { Percent = 20 }

[updates]
check_enabled = false

[custom_host]
keep_me = "intact"
"#;
        fs::write(&path, seed_toml).unwrap();

        let loaded = store.load().unwrap();
        assert_eq!(
            loaded.instance_url.as_deref(),
            Some("https://cloud.example.com")
        );
        assert_eq!(loaded.user_id.as_deref(), Some("usr_42"));
        assert_eq!(
            loaded.mountpoint.as_deref(),
            Some(Path::new("/home/alice/Outpost Drive"))
        );
        assert_eq!(
            loaded.ca_cert_path.as_deref(),
            Some(Path::new("/etc/ssl/outpost.pem"))
        );
        assert_eq!(loaded.cache.cap, AutoCacheCap::Percent(20));
        assert!(!loaded.updates.check_enabled);

        // Save updated cache cap via RuntimeConfigStore::save.
        let mut next = loaded.clone();
        next.cache = RuntimeCacheConfig {
            cap: AutoCacheCap::FixedBytes(4 * 1024 * 1024 * 1024),
        };
        next.updates.check_enabled = true;
        store.save(&next).unwrap();

        // Atomic update clearing account identity (mirroring logout).
        let after_logout = store
            .update(&mut |cfg| {
                cfg.clear_account_identity();
                Ok(())
            })
            .unwrap();
        assert!(after_logout.instance_url.is_none());
        assert!(after_logout.user_id.is_none());
        assert!(after_logout.ca_cert_path.is_none());
        assert_eq!(
            after_logout.cache.cap,
            AutoCacheCap::FixedBytes(4 * 1024 * 1024 * 1024)
        );

        // Reload via both TomlRuntimeConfigStore and Linux DriveAppConfig.
        assert_eq!(store.load().unwrap(), after_logout);
        let host_cfg = DriveAppConfig::load_or_default(&path).unwrap();
        assert_eq!(host_cfg.tray.mode, TrayModeName::Never);
        assert!(host_cfg.allow_file_keystore);
        assert_eq!(
            host_cfg.keystore_path.as_deref(),
            Some(Path::new(
                "/home/alice/.local/share/outpost-drive/credentials.enc"
            ))
        );
        assert_eq!(
            host_cfg.systemd_credential_name.as_deref(),
            Some("outpost-drive-keystore-key")
        );
        assert_eq!(
            host_cfg.mountpoint.as_deref(),
            Some(Path::new("/home/alice/Outpost Drive"))
        );
        assert!(host_cfg.instance_url.is_none());
        assert!(host_cfg.user_id.is_none());
        assert!(host_cfg.ca_cert_path.is_none());

        let raw_table: toml::Table = toml::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            raw_table
                .get("custom_host")
                .and_then(toml::Value::as_table)
                .and_then(|t| t.get("keep_me"))
                .and_then(toml::Value::as_str),
            Some("intact")
        );

        // Invalid mutation must fail validation without clobbering disk contents.
        let before_raw = fs::read_to_string(&path).unwrap();
        let bad_res = store.update(&mut |cfg| {
            cfg.instance_url = Some("https://cloud.example.com".to_string());
            cfg.user_id = None;
            Ok(())
        });
        assert!(bad_res.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), before_raw);
    }

    struct FixedFsStats {
        free_bytes: u64,
    }

    impl FilesystemStats for FixedFsStats {
        fn available_bytes(&self, _path: &Path) -> outpost_drive_core::Result<u64> {
            Ok(self.free_bytes)
        }
    }

    struct FixedClock {
        now: i64,
    }

    impl Clock for FixedClock {
        fn now_unix_secs(&self) -> i64 {
            self.now
        }
    }

    fn remote_file(
        id: &str,
        name: &str,
        size_bytes: i64,
    ) -> outpost_drive_core::storage::RemoteDriveItem {
        outpost_drive_core::storage::RemoteDriveItem {
            id: id.to_string(),
            parent_id: String::new(),
            name: name.to_string(),
            path: name.to_string(),
            kind: "file".to_string(),
            size_bytes,
            content_sha256: Some("abc123".to_string()),
            write_etag: Some("etag-1".to_string()),
            mime_type: Some("text/plain".to_string()),
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
            modified_at: Some("2026-01-01T00:00:00Z".to_string()),
        }
    }

    #[test]
    fn online_access_provider_bridge_tracks_live_handle_transitions() {
        let handle = Arc::new(OnlineAccessHandle::offline());
        let bridge = OnlineAccessProviderBridge::new(Arc::clone(&handle));
        assert_eq!(bridge.current_access(), AccessState::Offline);

        handle.set_online("tok_initial");
        assert_eq!(
            bridge.current_access(),
            AccessState::Online {
                access_token: "tok_initial".to_string(),
            }
        );

        handle.set_online("tok_rotated");
        assert_eq!(
            bridge.current_access(),
            AccessState::Online {
                access_token: "tok_rotated".to_string(),
            }
        );

        handle.set_offline();
        assert_eq!(bridge.current_access(), AccessState::Offline);
    }

    #[test]
    fn local_content_cache_hydration_store_shares_single_cache_and_delegates_operations() {
        use outpost_drive_core::config::InstanceUrl;
        use outpost_drive_core::content::CacheConfig;
        use outpost_drive_core::projection::FileHydrationVerdict;
        use outpost_drive_core::storage::{AccountStorage, CachedFileVersion, StorageRoots};
        use outpost_drive_core::tree::EffectiveTreeCache;

        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_linux_1",
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());

        let gateway = Arc::new(HttpInstanceGateway::default());
        let factory = LinuxContentCacheFactory::with_providers(
            gateway,
            Arc::new(FixedFsStats {
                free_bytes: 10 * 1024 * 1024 * 1024,
            }),
            Arc::new(FixedClock { now: 1_700_000_000 }),
        );

        let ctx = HydrationStoreContext {
            account_key: key.clone(),
            storage: Arc::clone(&storage),
            cache_config: CacheConfig {
                cap: AutoCacheCap::FixedBytes(10 * 1024 * 1024),
                ..CacheConfig::default()
            },
            ca_cert_path: None,
        };

        let store1 = factory.open(&ctx).unwrap();
        let shared_cache1 = factory.content_cache_for(&key).unwrap();
        // Opening again with the exact same AccountStorage returns the exact same Arc<ContentCache>.
        let _store2 = factory.open(&ctx).unwrap();
        let shared_cache2 = factory.content_cache_for(&key).unwrap();
        assert!(Arc::ptr_eq(&shared_cache1, &shared_cache2));

        // Seed three remote files and auto-cached blocks for drv_1 (128 B) and drv_3 (512 B).
        let file1 = remote_file("drv_1", "hello.txt", 128);
        let file2 = remote_file("drv_2", "notes.txt", 256);
        let file3 = remote_file("drv_3", "report.txt", 512);
        outpost_drive_core::storage::test_support::replace_remote_tree(
            &storage,
            &[file1.clone(), file2.clone(), file3.clone()],
            1,
        )
        .unwrap();

        for (item, byte) in [(&file1, b'x'), (&file3, b'y')] {
            let size = u64::try_from(item.size_bytes).unwrap();
            let block_path = storage.paths().block_file_path(&item.id, 0).unwrap();
            fs::create_dir_all(block_path.parent().unwrap()).unwrap();
            fs::write(&block_path, vec![byte; usize::try_from(size).unwrap()]).unwrap();
            outpost_drive_core::storage::test_support::upsert_cached_file_version(
                &storage,
                &CachedFileVersion {
                    item_id: item.id.clone(),
                    size_bytes: size,
                    http_etag: None,
                    write_etag: item.write_etag.clone(),
                    content_sha256: item.content_sha256.clone(),
                    modified_at: item.modified_at.clone(),
                    last_verified_at: 1_700_000_000,
                    complete: true,
                },
            )
            .unwrap();
            outpost_drive_core::storage::test_support::upsert_cached_block(
                &storage,
                &item.id,
                0,
                size,
                1_700_000_000,
            )
            .unwrap();
        }

        // Hydration snapshot & cache_status delegate through the shared ContentCache.
        let tree_cache = EffectiveTreeCache::new(Arc::clone(&storage));
        let tree = tree_cache.load().unwrap();
        let hydration = store1.load_hydration_snapshot(&tree).unwrap();
        assert_eq!(
            hydration.verdict("drv_1"),
            FileHydrationVerdict::CACHED_COMPLETE
        );
        assert_eq!(
            hydration.verdict("drv_2"),
            FileHydrationVerdict::ONLINE_ONLY
        );
        assert_eq!(
            hydration.verdict("drv_3"),
            FileHydrationVerdict::CACHED_COMPLETE
        );

        let status = store1.cache_status().unwrap();
        assert_eq!(status.auto_cache_bytes, 640);
        assert_eq!(
            status.configured_cap,
            AutoCacheCap::FixedBytes(10 * 1024 * 1024)
        );

        // Available Offline mark by ID and by path.
        let mark1 = store1.mark_available_offline("drv_1").unwrap();
        assert_eq!(mark1.item_id, "drv_1");
        let mark2 = store1.mark_available_offline_by_path("notes.txt").unwrap();
        assert_eq!(mark2.item_id, "drv_2");

        // Free Up Space by ID and by path unmarks Available Offline and clears drv_1's block.
        let free1 = store1.free_up_space_item("drv_1").unwrap();
        assert_eq!(free1.unmarked_items, 1);
        assert_eq!(free1.freed_auto_cache_bytes, 128);
        let free2 = store1.free_up_space_path("notes.txt").unwrap();
        assert_eq!(free2.unmarked_items, 1);

        // Live set_cap updates the shared ContentCache in place and evicts drv_3's 512 B block.
        let (cap_snap, eviction) = store1.set_cap(AutoCacheCap::FixedBytes(0)).unwrap();
        assert!(cap_snap.auto_cache_paused);
        assert_eq!(eviction.evicted_bytes, 512);
        assert_eq!(shared_cache1.auto_cache_bytes().unwrap(), 0);
        assert_eq!(shared_cache1.config().cap, AutoCacheCap::FixedBytes(0));

        // Global Free Up Space and content_store() delegate cleanly.
        let global_report = store1.free_up_space_global().unwrap();
        assert_eq!(global_report.freed_auto_cache_bytes, 0);
        let cs = store1.content_store();
        cs.on_cache_reset().unwrap();

        // drop_account releases the cached entry so subsequent opens create a fresh ContentCache.
        factory.drop_account(&key);
        assert!(factory.content_cache_for(&key).is_none());
        let _store3 = factory.open(&ctx).unwrap();
        let shared_cache3 = factory.content_cache_for(&key).unwrap();
        assert!(!Arc::ptr_eq(&shared_cache1, &shared_cache3));
    }

    #[cfg(target_os = "linux")]
    fn build_mount_test_context(
        tmp: &Path,
        key: &AccountKey,
        gateway: &Arc<HttpInstanceGateway>,
        factory: &Arc<LinuxContentCacheFactory>,
        open_cache: bool,
        initial_paused: bool,
        mutated: Arc<std::sync::atomic::AtomicUsize>,
    ) -> (
        Arc<outpost_drive_core::storage::AccountStorage>,
        Arc<outpost_drive_core::tree::EffectiveTreeCache>,
        MountContext,
    ) {
        use outpost_drive_core::content::CacheConfig;
        use outpost_drive_core::offline::ReplayConfig;
        use outpost_drive_core::storage::{AccountStorage, StorageRoots};
        use outpost_drive_core::tree::EffectiveTreeCache;
        use outpost_drive_runtime::{InstanceGateway, OfflineEngineContext};
        use std::sync::atomic::Ordering;

        let roots = StorageRoots::from_xdg_dirs(tmp.join("cache"), tmp.join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, key).unwrap());
        let content_store: Arc<dyn ContentStore> = if open_cache {
            let store = factory
                .open(&HydrationStoreContext {
                    account_key: key.clone(),
                    storage: Arc::clone(&storage),
                    cache_config: CacheConfig::default(),
                    ca_cert_path: None,
                })
                .unwrap();
            store.content_store()
        } else {
            Arc::new(outpost_drive_core::adapter::OsManagedContentStore)
        };

        let offline_engine = gateway
            .create_offline_engine(OfflineEngineContext {
                account_key: key.clone(),
                storage: Arc::clone(&storage),
                content_store,
                replay_config: ReplayConfig::default(),
                clock: Arc::new(SystemClock),
                ca_cert_path: None,
            })
            .unwrap();
        let tree_cache = Arc::new(EffectiveTreeCache::new(Arc::clone(&storage)));
        let online_access = Arc::new(OnlineAccessHandle::offline());
        let ctx = MountContext {
            storage: Arc::clone(&storage),
            tree_cache: Arc::clone(&tree_cache),
            offline_engine,
            online_access,
            on_local_mutation: Arc::new(move || {
                mutated.fetch_add(1, Ordering::SeqCst);
            }),
            initial_paused,
        };
        (storage, tree_cache, ctx)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_fuse_mount_adapter_rejects_missing_or_mismatched_shared_cache() {
        use outpost_drive_core::config::InstanceUrl;
        use std::sync::atomic::AtomicUsize;

        let tmp = tempfile::tempdir().unwrap();
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_precond",
        )
        .unwrap();
        let gateway = Arc::new(HttpInstanceGateway::default());
        let factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
        let adapter = LinuxFuseMountAdapter::new(Arc::clone(&factory));
        let mountpoint = tmp.path().join("Outpost Drive");

        // 1. Mounting before HydrationStoreFactory::open must fail closed.
        let (_storage1, _tree1, ctx1) = build_mount_test_context(
            tmp.path(),
            &key,
            &gateway,
            &factory,
            false,
            false,
            Arc::new(AtomicUsize::new(0)),
        );
        let err = adapter
            .mount(&key, &mountpoint, ctx1)
            .await
            .err()
            .expect("mount without opened ContentCache must fail");
        assert!(
            err.to_string().contains("ContentCache") || err.to_string().contains("HydrationStore"),
            "unexpected error: {err}"
        );

        // 2. Mounting with a different AccountStorage than the opened ContentCache must fail closed.
        let tmp_other = tempfile::tempdir().unwrap();
        let (_storage_opened, _tree_opened, _ctx_opened) = build_mount_test_context(
            tmp.path(),
            &key,
            &gateway,
            &factory,
            true,
            false,
            Arc::new(AtomicUsize::new(0)),
        );
        let (_storage_other, _tree_other, ctx_other) = build_mount_test_context(
            tmp_other.path(),
            &key,
            &gateway,
            &factory,
            false,
            false,
            Arc::new(AtomicUsize::new(0)),
        );
        let err2 = adapter
            .mount(&key, &mountpoint, ctx_other)
            .await
            .err()
            .expect("mount with mismatched AccountStorage must fail");
        assert!(
            err2.to_string().contains("AccountStorage"),
            "unexpected error: {err2}"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn linux_fuse_mount_adapter_mounts_wires_hooks_live_state_baloo_and_unmounts_cleanly() {
        if !Path::new("/dev/fuse").exists() {
            return;
        }

        use outpost_drive_core::config::InstanceUrl;
        use outpost_drive_fuse::{baloofilerc_contains_excluded_folder, TRACKER_IGNORE_FILENAME};
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = tempfile::tempdir().unwrap();
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_fuse_live",
        )
        .unwrap();
        let gateway = Arc::new(HttpInstanceGateway::default());
        let factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
        let mutated = Arc::new(AtomicUsize::new(0));
        let (_storage, tree_cache, ctx) = build_mount_test_context(
            tmp.path(),
            &key,
            &gateway,
            &factory,
            true,
            true,
            Arc::clone(&mutated),
        );

        let baloo_cfg = tmp.path().join("xdg-config").join("baloofilerc");
        let mountpoint = tmp.path().join("Outpost Drive");
        let opts = LinuxFuseMountOptions {
            listen_prepare_for_sleep: false,
            baloo_config_path: Some(baloo_cfg.clone()),
            xdg_cache_home: Some(tmp.path().join("xdg-cache")),
            ..LinuxFuseMountOptions::default()
        };
        let adapter = LinuxFuseMountAdapter::with_options(Arc::clone(&factory), opts);

        let session = adapter.mount(&key, &mountpoint, ctx).await.unwrap();
        assert_eq!(session.mountpoint(), mountpoint.as_path());
        assert!(session.is_alive());

        // 1. Mount appears in /proc/self/mountinfo.
        let entries = read_proc_mountinfo().unwrap();
        assert!(find_mountinfo_entry(&entries, &mountpoint).is_some_and(|e| e.is_outpost_fuse()));

        // 2. Baloo exclusion was recorded for the mountpoint.
        let baloo_text = fs::read_to_string(&baloo_cfg).unwrap();
        assert!(baloofilerc_contains_excluded_folder(
            &baloo_text,
            &mountpoint,
            None
        ));

        // 3. TrackerIgnoreVirtualEntryProvider exposes 0-byte read-only .trackerignore at root.
        let tracker_path = mountpoint.join(TRACKER_IGNORE_FILENAME);
        let (tracker_len, tracker_mode) = tokio::task::spawn_blocking(move || {
            let meta = fs::metadata(tracker_path).unwrap();
            (meta.len(), meta.permissions().mode() & 0o777)
        })
        .await
        .unwrap();
        assert_eq!(tracker_len, 0);
        assert_eq!(tracker_mode, 0o444);

        // 4. initial_paused + live_state + set_mount_status_override reflect in .outpost-drive-status.json.
        assert_eq!(
            session.live_state().mount_status_override.as_deref(),
            Some("paused")
        );
        let status_path = mountpoint.join(outpost_drive_fuse::STATUS_METADATA_FILENAME);
        let status_path_paused = status_path.clone();
        let status_json_paused: serde_json::Value = tokio::task::spawn_blocking(move || {
            serde_json::from_str(&fs::read_to_string(status_path_paused).unwrap()).unwrap()
        })
        .await
        .unwrap();
        assert_eq!(status_json_paused["mount_status"], "paused");

        session.set_mount_status_override(None);
        assert_eq!(session.live_state().mount_status_override, None);
        let status_json_cleared: serde_json::Value = tokio::task::spawn_blocking(move || {
            serde_json::from_str(&fs::read_to_string(status_path).unwrap()).unwrap()
        })
        .await
        .unwrap();
        assert_ne!(status_json_cleared["mount_status"], "paused");

        // 5. Local write tracks dirty handle in live_state(), fires on_local_mutation, and updates shared EffectiveTreeCache.
        let test_file = mountpoint.join("hello-local.txt");
        let session_for_write = Arc::clone(&session);
        tokio::task::spawn_blocking(move || {
            let mut f = fs::File::create(&test_file).unwrap();
            f.write_all(b"hello from linux adapter").unwrap();
            f.flush().unwrap();
            assert!(
                !session_for_write
                    .live_state()
                    .active_dirty_item_ids
                    .is_empty(),
                "expected open dirty item in MountLiveState before close"
            );
        })
        .await
        .unwrap();
        assert!(
            mutated.load(Ordering::SeqCst) >= 1,
            "expected on_local_mutation callback to fire after local write commit"
        );
        let tree = tree_cache.load().unwrap();
        assert!(
            tree.find_by_rel_path("hello-local.txt").is_some(),
            "shared EffectiveTreeCache must reflect locally written file"
        );

        // 6. os_sync_adapter() is wired and callable.
        let os_adapter = session.os_sync_adapter();
        os_adapter
            .on_tree_reconciled(&TreeChangeBatch::default())
            .unwrap();

        // 7. Clean unmount removes mountpoint from /proc/self/mountinfo and is idempotent.
        session.unmount(Duration::from_secs(4)).await.unwrap();
        assert!(!session.is_alive());
        let after = read_proc_mountinfo().unwrap();
        assert!(find_mountinfo_entry(&after, &mountpoint).is_none());
        session.unmount(Duration::from_secs(4)).await.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn linux_fuse_mount_adapter_unmounts_busy_mount_via_bounded_join_and_lazy_detach() {
        if !Path::new("/dev/fuse").exists() {
            return;
        }

        use outpost_drive_core::config::InstanceUrl;
        use std::sync::atomic::AtomicUsize;
        use std::time::Instant;

        let tmp = tempfile::tempdir().unwrap();
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_fuse_busy",
        )
        .unwrap();
        let gateway = Arc::new(HttpInstanceGateway::default());
        let factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
        let (_storage, _tree_cache, ctx) = build_mount_test_context(
            tmp.path(),
            &key,
            &gateway,
            &factory,
            true,
            false,
            Arc::new(AtomicUsize::new(0)),
        );

        let mountpoint = tmp.path().join("Outpost Drive");
        let disabled_baloo_cfg = tmp.path().join("xdg-config").join("baloofilerc");
        let opts = LinuxFuseMountOptions {
            listen_prepare_for_sleep: false,
            enable_baloo_exclusion: false,
            baloo_config_path: Some(disabled_baloo_cfg.clone()),
            xdg_cache_home: Some(tmp.path().join("xdg-cache")),
            ..LinuxFuseMountOptions::default()
        };
        let adapter = LinuxFuseMountAdapter::with_options(Arc::clone(&factory), opts);
        let session = adapter.mount(&key, &mountpoint, ctx).await.unwrap();
        assert!(session.is_alive());
        assert!(
            !disabled_baloo_cfg.exists(),
            "enable_baloo_exclusion=false must skip Baloo exclusion even when baloo_config_path is set"
        );

        // Keep an open file descriptor inside the FUSE mount so fuser's `umount_and_join`
        // would otherwise wait up to 5s on a busy session.
        let open_target = mountpoint.join(outpost_drive_fuse::TRACKER_IGNORE_FILENAME);
        let open_file = tokio::task::spawn_blocking(move || fs::File::open(open_target).unwrap())
            .await
            .unwrap();

        // Exercise unmount under a 4s outer deadline matching `MountLifecycle`'s budget.
        let started = Instant::now();
        tokio::time::timeout(
            Duration::from_secs(4),
            session.unmount(Duration::from_secs(4)),
        )
        .await
        .expect("busy unmount must finish strictly within MountLifecycle's 4s outer timeout")
        .expect("busy unmount must succeed once our mount_id disappears from mountinfo");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(3),
            "busy unmount should finish promptly once mount_id detaches, took {elapsed:?}"
        );
        assert!(!session.is_alive());

        let after = read_proc_mountinfo().unwrap();
        assert!(
            find_mountinfo_entry(&after, &mountpoint).is_none(),
            "mountpoint must disappear from /proc/self/mountinfo after detach"
        );
        drop(open_file);
    }

    #[test]
    fn linux_content_cache_factory_rejects_mismatched_reopen_until_drop_account() {
        use outpost_drive_core::config::InstanceUrl;
        use outpost_drive_core::content::CacheConfig;
        use outpost_drive_core::storage::{AccountStorage, StorageRoots};

        let tmp1 = tempfile::tempdir().unwrap();
        let tmp2 = tempfile::tempdir().unwrap();
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_reopen_guard",
        )
        .unwrap();
        let roots1 =
            StorageRoots::from_xdg_dirs(tmp1.path().join("cache"), tmp1.path().join("data"));
        let roots2 =
            StorageRoots::from_xdg_dirs(tmp2.path().join("cache"), tmp2.path().join("data"));
        let storage1 = Arc::new(AccountStorage::open(&roots1, &key).unwrap());
        let storage2 = Arc::new(AccountStorage::open(&roots2, &key).unwrap());

        let factory = LinuxContentCacheFactory::new(Arc::new(HttpInstanceGateway::default()));
        let ctx1 = HydrationStoreContext {
            account_key: key.clone(),
            storage: Arc::clone(&storage1),
            cache_config: CacheConfig::default(),
            ca_cert_path: None,
        };
        let _store = factory.open(&ctx1).unwrap();
        let orig_cache = factory.content_cache_for(&key).unwrap();

        // Different AccountStorage while open must fail closed instead of silently replacing.
        let ctx_diff_storage = HydrationStoreContext {
            account_key: key.clone(),
            storage: Arc::clone(&storage2),
            cache_config: CacheConfig::default(),
            ca_cert_path: None,
        };
        let err_storage = factory
            .open(&ctx_diff_storage)
            .err()
            .expect("reopen with different AccountStorage must fail before drop_account()");
        assert!(err_storage.to_string().contains("drop_account"));
        assert!(Arc::ptr_eq(
            &orig_cache,
            &factory.content_cache_for(&key).unwrap()
        ));

        // Different ca_cert_path while open must also fail closed.
        let ctx_diff_ca = HydrationStoreContext {
            account_key: key.clone(),
            storage: Arc::clone(&storage1),
            cache_config: CacheConfig::default(),
            ca_cert_path: Some(tmp1.path().join("custom-ca.pem")),
        };
        let err_ca = factory
            .open(&ctx_diff_ca)
            .err()
            .expect("reopen with different ca_cert_path must fail before drop_account()");
        assert!(err_ca.to_string().contains("drop_account"));
        assert!(Arc::ptr_eq(
            &orig_cache,
            &factory.content_cache_for(&key).unwrap()
        ));

        // Once drop_account() is called, reopening with the new storage succeeds cleanly.
        factory.drop_account(&key);
        let _reopened = factory.open(&ctx_diff_storage).unwrap();
        let new_cache = factory.content_cache_for(&key).unwrap();
        assert!(!Arc::ptr_eq(&orig_cache, &new_cache));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bounded_unmount_fails_closed_when_mountpoint_remains_in_mountinfo_and_allows_retry() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::Instant;

        struct StubUnmountOps {
            still_mounted: AtomicBool,
            lazy_calls: AtomicUsize,
        }

        impl LinuxUnmountOps for StubUnmountOps {
            fn is_mount_active(&self, _mountpoint: &Path, _mount_id: Option<u64>) -> Result<bool> {
                Ok(self.still_mounted.load(Ordering::SeqCst))
            }

            fn force_lazy_unmount(&self, _mountpoint: &Path) -> std::io::Result<()> {
                self.lazy_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        }

        let ops = StubUnmountOps {
            still_mounted: AtomicBool::new(true),
            lazy_calls: AtomicUsize::new(0),
        };
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let started = Instant::now();
        let err = run_bounded_unmount(
            Path::new("/tmp/stuck-mount"),
            Some(999),
            Duration::from_millis(80),
            Some(Box::new(move || {
                let _ = release_rx.recv();
            })),
            &ops,
        )
        .expect_err("must fail closed when mountpoint stays in /proc/self/mountinfo");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "join wait must remain bounded, took {elapsed:?}"
        );
        assert_eq!(ops.lazy_calls.load(Ordering::SeqCst), 1);
        assert!(
            err.to_string().contains("/proc/self/mountinfo"),
            "error should explain mountinfo failure: {err}"
        );

        // Once the mountpoint finally clears from mountinfo, an idempotent retry succeeds.
        ops.still_mounted.store(false, Ordering::SeqCst);
        run_bounded_unmount(
            Path::new("/tmp/stuck-mount"),
            Some(999),
            Duration::from_millis(80),
            None,
            &ops,
        )
        .unwrap();
        let _ = release_tx.send(());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn mount_id_scoping_ignores_newer_mount_at_same_path() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let mountpoint = Path::new("/tmp/Outpost Drive");
        let newer_entry = MountInfoEntry {
            mount_id: 202,
            parent_id: 1,
            mount_point: mountpoint.to_path_buf(),
            mount_options: vec!["rw".to_string()],
            fs_type: "fuse.outpost".to_string(),
            source: "outpost-drive".to_string(),
            super_options: vec!["rw".to_string()],
        };

        assert!(is_mount_active_in_entries(
            std::slice::from_ref(&newer_entry),
            mountpoint,
            Some(202)
        ));
        assert!(
            !is_mount_active_in_entries(std::slice::from_ref(&newer_entry), mountpoint, Some(101)),
            "stale mount_id must not match a newer mount at the same path"
        );

        struct NewerMountOps {
            entries: Vec<MountInfoEntry>,
            lazy_calls: AtomicUsize,
        }

        impl LinuxUnmountOps for NewerMountOps {
            fn is_mount_active(&self, mountpoint: &Path, mount_id: Option<u64>) -> Result<bool> {
                Ok(is_mount_active_in_entries(
                    &self.entries,
                    mountpoint,
                    mount_id,
                ))
            }

            fn force_lazy_unmount(&self, _mountpoint: &Path) -> std::io::Result<()> {
                self.lazy_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        }

        let ops = NewerMountOps {
            entries: vec![newer_entry],
            lazy_calls: AtomicUsize::new(0),
        };
        run_bounded_unmount(
            mountpoint,
            Some(101),
            Duration::from_millis(100),
            None,
            &ops,
        )
        .expect("stale session unmount must succeed without detaching newer mount");
        assert_eq!(
            ops.lazy_calls.load(Ordering::SeqCst),
            0,
            "must never call force_lazy_unmount when only a newer mount_id occupies the path"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn linux_mounted_drive_session_preserves_live_state_across_failed_unmount_and_retries() {
        if !Path::new("/dev/fuse").exists() {
            return;
        }

        use outpost_drive_core::config::InstanceUrl;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct FailOnceMountOps {
            force_still_active: AtomicBool,
            lazy_calls: AtomicUsize,
        }

        impl LinuxUnmountOps for FailOnceMountOps {
            fn is_mount_active(&self, mountpoint: &Path, mount_id: Option<u64>) -> Result<bool> {
                if self.force_still_active.load(Ordering::SeqCst) {
                    return Ok(true);
                }
                RealLinuxUnmountOps.is_mount_active(mountpoint, mount_id)
            }

            fn force_lazy_unmount(&self, mountpoint: &Path) -> std::io::Result<()> {
                self.lazy_calls.fetch_add(1, Ordering::SeqCst);
                if self.force_still_active.load(Ordering::SeqCst) {
                    return Ok(());
                }
                RealLinuxUnmountOps.force_lazy_unmount(mountpoint)
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let key = AccountKey::new(
            InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
            "usr_session_retry",
        )
        .unwrap();
        let gateway = Arc::new(HttpInstanceGateway::default());
        let factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
        let (_storage, _tree_cache, ctx) = build_mount_test_context(
            tmp.path(),
            &key,
            &gateway,
            &factory,
            true,
            false,
            Arc::new(AtomicUsize::new(0)),
        );

        let mountpoint = tmp.path().join("Outpost Drive");
        let opts = LinuxFuseMountOptions {
            listen_prepare_for_sleep: false,
            enable_baloo_exclusion: false,
            xdg_cache_home: Some(tmp.path().join("xdg-cache")),
            ..LinuxFuseMountOptions::default()
        };
        let flaky_ops = Arc::new(FailOnceMountOps {
            force_still_active: AtomicBool::new(true),
            lazy_calls: AtomicUsize::new(0),
        });
        let adapter = LinuxFuseMountAdapter::with_options(Arc::clone(&factory), opts)
            .with_unmount_ops(Arc::clone(&flaky_ops) as Arc<dyn LinuxUnmountOps>);

        let session = adapter.mount(&key, &mountpoint, ctx).await.unwrap();
        assert!(session.is_alive());

        // First unmount fails closed because mountinfo still reports the mount active.
        let err = session
            .unmount(Duration::from_millis(200))
            .await
            .expect_err("first unmount must fail closed while mountinfo reports active");
        assert!(err.to_string().contains("/proc/self/mountinfo"));
        assert_eq!(flaky_ops.lazy_calls.load(Ordering::SeqCst), 1);

        // Session stays alive and live_state()/set_mount_status_override() remain usable!
        assert!(session.is_alive());
        assert_eq!(session.live_state().mount_status_override, None);
        session.set_mount_status_override(Some("paused"));
        assert_eq!(
            session.live_state().mount_status_override.as_deref(),
            Some("paused")
        );

        // Once mountinfo clears (real check), retrying unmount succeeds and marks session dead.
        flaky_ops.force_still_active.store(false, Ordering::SeqCst);
        session.unmount(Duration::from_secs(4)).await.unwrap();
        assert!(!session.is_alive());
        assert_eq!(session.live_state().mount_status_override, None);
    }
}
