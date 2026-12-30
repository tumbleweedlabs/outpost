//! Thin Linux daemon host over OS-neutral [`DriveRuntime`] (Spec #1629 / Ticket #1643 / ADR-0039).
//!
//! Owns Linux-only host chrome and process lifecycle:
//! - Single-instance `flock` on runtime and storage roots + `SIGTERM`/`SIGINT` handling
//! - One shared `Arc<ContentCache>` per active User via [`LinuxContentCacheFactory`]
//!   shared between [`LinuxFuseMountAdapter`] and [`LocalContentCacheHydrationStore`]
//! - Post-mount `sd_notify(READY=1)` strictly after [`DriveRuntime::start()`] and IPC bind
//! - `0600` Unix-domain NDJSON IPC server routing all control-plane requests through `DriveRuntime`
//! - Live Omarchy `tray_mode` suppression + daemon-owned `ksni` SNI tray host
//! - Optional session D-Bus well-known name (`com.tumbleweedlabs.OutpostDrive`)
//! - Strata sidebar live state updates and single-instance `open-ui` coordination
//! - Bounded unmount-first shutdown via [`DriveRuntime::shutdown()`]

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use outpost_drive_core::config::{AccountKey, InstanceUrl};
use outpost_drive_core::content::CacheStatusSummary;
use outpost_drive_core::keystore::{
    open_keystore, passphrase_secret, CredentialStore, FileKeySource, KeystorePolicy,
    StoredCredentials,
};
use outpost_drive_core::projection::MountStatus;
use outpost_drive_core::shares::ShareLinkLifecycle;
use outpost_drive_core::storage::StorageRoots;
use outpost_drive_core::updates::{FileUpdateStateStore, UpdateCheckerConfig};
use outpost_drive_core::DriveError;
use outpost_drive_ipc::protocol::{AccountStatusSummary, SyncStatusSummary};
use outpost_drive_ipc::{
    ActionsResult, CacheStatusResult, ConflictResolutionChoice as IpcConflictResolutionChoice,
    ConflictSummary as IpcConflictSummary, ContextActionId, CreateShareResult, DaemonStatus,
    FreeUpSpaceResult, IpcError, IpcEvent, IpcEventPublisher, IpcHandler, IpcRequest, IpcServer,
    IpcServerConfig, IpcServerHandle, LeasePluginResult, ListConflictsResult, ListOfflineResult,
    ListSharesResult, LogoutResult, MountControlCommand, MountControlResult, OfflineItemEntry,
    OpenUiResult, OpenUiTarget, PathStatusEntry, PerformActionResult, PluginLeaseRegistry,
    RegisterRootsResult, RequestContext, ResolveConflictResult, RevokeShareResult,
    SetAvailableOfflineResult, StatusBatchResult, SyncControlCommand, SyncControlResult,
    TrayModeName, TrayModeSnapshot, UiTab,
};
use outpost_drive_runtime::{
    ConflictResolutionChoice as RuntimeConflictResolutionChoice,
    ConflictSummary as RuntimeConflictSummary, ConflictTarget, CoreUpdateCheckAdapter,
    CreateShareInput, DriveRuntime, FreeUpSpaceTarget, HttpInstanceGateway, LogoutOptions,
    OfflineItemSnapshot, OsMountPort, ResolveConflictRequest, RuntimeConfigStore, RuntimeError,
    RuntimeEvent, RuntimeStatus, UpdateCheckPort,
};
use outpost_drive_tray::{
    spawn_tray_host, FolderOpener, TrayCommand, TrayHostConfig, TraySnapshot, XdgFolderOpener,
};
use tokio::sync::{broadcast, watch};
use tokio_util::sync::CancellationToken;

use crate::config::{
    auto_cache_cap_to_ipc, ipc_cap_to_auto_cache, DriveAppConfig, DEFAULT_KEYSTORE_FILENAME,
    DEFAULT_SYSTEMD_CREDENTIAL_NAME,
};
use crate::dbus::{try_register_session_dbus, DbusDaemonBridge, DBUS_WELL_KNOWN_NAME};
use crate::error::{CliError, Result};
use crate::linux_adapters::{LinuxContentCacheFactory, TomlRuntimeConfigStore};
#[cfg(target_os = "linux")]
use crate::linux_adapters::{LinuxFuseMountAdapter, LinuxFuseMountOptions};
use crate::lock::{InstanceLock, DAEMON_LOCK_FILENAME};
use crate::open_ui::{run_open_ui, OpenUiOptions, OFFLINE_MANAGER_UI_PLUGIN_ID};
use crate::sd_notify;
use crate::strata_sidebar::{StrataSidebarPublisher, StrataSidebarState};
use crate::tray_mode::{
    resolve_configured_tray_mode, CommandOmarchyProbe, OmarchyProbe, TrayModeController,
    DEFAULT_OMARCHY_SHELL_BIN, ENV_TRAY_MODE, OMARCHY_PLUGIN_ID,
};

const SHUTDOWN_TASK_JOIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Runtime startup options for `outpost-drive daemon`.
#[derive(Debug, Clone)]
pub struct DaemonOptions {
    pub config_path: PathBuf,
    pub socket_path: PathBuf,
    pub mountpoint: Option<PathBuf>,
    pub server_url: Option<String>,
    pub user_id: Option<String>,
    pub ca_cert_path: Option<PathBuf>,
    pub allow_file_keystore: bool,
    pub keystore_path: Option<PathBuf>,
    pub systemd_credential_name: Option<String>,
    pub passphrase_env: Option<String>,
    pub enable_dbus: bool,
    pub dbus_name: String,
    pub tray_mode_override: Option<TrayModeName>,
    pub omarchy_shell_json_path: Option<PathBuf>,
    pub omarchy_shell_bin: PathBuf,
    pub strata_plugin_dir: Option<PathBuf>,
    pub listen_prepare_for_sleep: bool,
}

impl DaemonOptions {
    /// Constructs default daemon options from resolved config and socket paths.
    pub fn new(config_path: PathBuf, socket_path: PathBuf) -> Self {
        Self {
            config_path,
            socket_path,
            mountpoint: None,
            server_url: None,
            user_id: None,
            ca_cert_path: None,
            allow_file_keystore: false,
            keystore_path: None,
            systemd_credential_name: None,
            passphrase_env: None,
            enable_dbus: true,
            dbus_name: DBUS_WELL_KNOWN_NAME.to_string(),
            tray_mode_override: None,
            omarchy_shell_json_path: crate::config::default_omarchy_shell_json_path(),
            omarchy_shell_bin: PathBuf::from(DEFAULT_OMARCHY_SHELL_BIN),
            strata_plugin_dir: crate::config::default_strata_plugin_dir(),
            listen_prepare_for_sleep: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct KeystoreFingerprint {
    allow_file_keystore: bool,
    keystore_path: Option<PathBuf>,
    systemd_credential_name: Option<String>,
}

/// Config-backed Linux [`CredentialStore`] adapter that lazily opens the configured
/// OS keyring or encrypted file keystore on demand and automatically re-opens if
/// `outpost-drive login` updates keystore settings in `config.toml` before calling
/// `reload_account`.
struct DynamicConfigKeystore {
    config_path: PathBuf,
    storage_roots: StorageRoots,
    allow_file_keystore_override: bool,
    keystore_path_override: Option<PathBuf>,
    systemd_credential_override: Option<String>,
    passphrase_env: Option<String>,
    cached: Mutex<Option<(KeystoreFingerprint, Arc<dyn CredentialStore>)>>,
}

impl DynamicConfigKeystore {
    fn new(
        config_path: PathBuf,
        storage_roots: StorageRoots,
        allow_file_keystore_override: bool,
        keystore_path_override: Option<PathBuf>,
        systemd_credential_override: Option<String>,
        passphrase_env: Option<String>,
    ) -> Self {
        Self {
            config_path,
            storage_roots,
            allow_file_keystore_override,
            keystore_path_override,
            systemd_credential_override,
            passphrase_env,
            cached: Mutex::new(None),
        }
    }

    fn resolve_store(&self) -> outpost_drive_core::Result<Arc<dyn CredentialStore>> {
        let mut cfg = match DriveAppConfig::load_or_default(&self.config_path) {
            Ok(cfg) => cfg,
            Err(err) => {
                // If config.toml has a transient syntax error mid-session, keep using
                // the last-good keystore handle instead of breaking credential reads.
                let cached = {
                    let guard = self.cached.lock().unwrap_or_else(|p| p.into_inner());
                    guard.as_ref().map(|(_, store)| Arc::clone(store))
                };
                if let Some(store) = cached {
                    eprintln!(
                        "outpost-drive: failed to reload {} ({err}); retaining last-good keystore handle",
                        self.config_path.display()
                    );
                    return Ok(store);
                }
                eprintln!(
                    "outpost-drive: failed to load keystore config from {}: {err}",
                    self.config_path.display()
                );
                return Err(DriveError::KeystoreInvalidConfig(err.to_string()));
            }
        };
        if self.allow_file_keystore_override {
            cfg.allow_file_keystore = true;
        }
        if let Some(ref kp) = self.keystore_path_override {
            cfg.keystore_path = Some(kp.clone());
        }
        if let Some(ref cred) = self.systemd_credential_override {
            cfg.systemd_credential_name = Some(cred.clone());
        }

        let fp = KeystoreFingerprint {
            allow_file_keystore: cfg.allow_file_keystore,
            keystore_path: cfg.keystore_path.clone(),
            systemd_credential_name: cfg.systemd_credential_name.clone(),
        };

        {
            let guard = self.cached.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((cached_fp, store)) = guard.as_ref() {
                if cached_fp == &fp {
                    return Ok(Arc::clone(store));
                }
            }
        }

        let opened = match open_configured_keystore(
            &cfg,
            &self.storage_roots,
            self.passphrase_env.as_deref(),
        ) {
            Ok(ks) => ks,
            Err(err) => {
                eprintln!("outpost-drive: keystore open failed: {err}");
                return Err(match err {
                    CliError::Core(core_err) => core_err,
                    other => DriveError::KeystoreInvalidConfig(other.to_string()),
                });
            }
        };
        let store: Arc<dyn CredentialStore> = Arc::from(opened);
        let mut guard = self.cached.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some((fp, Arc::clone(&store)));
        Ok(store)
    }
}

impl CredentialStore for DynamicConfigKeystore {
    fn save(&self, key: &AccountKey, creds: &StoredCredentials) -> outpost_drive_core::Result<()> {
        self.resolve_store()?.save(key, creds)
    }

    fn load(&self, key: &AccountKey) -> outpost_drive_core::Result<Option<StoredCredentials>> {
        self.resolve_store()?.load(key)
    }

    fn delete(&self, key: &AccountKey) -> outpost_drive_core::Result<()> {
        self.resolve_store()?.delete(key)
    }
}

#[cfg(not(target_os = "linux"))]
struct UnsupportedMountPort;

#[cfg(not(target_os = "linux"))]
impl OsMountPort for UnsupportedMountPort {
    fn mount<'a>(
        &'a self,
        _account_key: &'a AccountKey,
        _mountpoint: &'a Path,
        _ctx: outpost_drive_runtime::MountContext,
    ) -> outpost_drive_runtime::BoxFuture<
        'a,
        outpost_drive_runtime::Result<Arc<dyn outpost_drive_runtime::MountedDriveSession>>,
    > {
        Box::pin(async {
            Err(RuntimeError::Mount(
                "Outpost Drive FUSE3 mount is only supported on Linux".to_string(),
            ))
        })
    }
}

struct DaemonHost {
    runtime: DriveRuntime,
    mountpoint: PathBuf,
    socket_path: PathBuf,
    omarchy_shell_bin: PathBuf,
    leases: PluginLeaseRegistry,
    tray_mode: Arc<TrayModeController>,
    registered_roots: Mutex<BTreeMap<u64, (String, Vec<String>)>>,
    /// Latest requested UI tab stored when `open-ui` fires while UI is starting up,
    /// delivered immediately once the Offline Manager registers its IPC lease.
    pending_open_ui_tab: Mutex<Option<UiTab>>,
    publisher: RwLock<Option<IpcEventPublisher>>,
    tray_snapshot_lock: Mutex<()>,
    tray_state_tx: watch::Sender<TraySnapshot>,
    strata_sidebar: StrataSidebarPublisher,
}

impl DaemonHost {
    fn publish_event(&self, event: IpcEvent) {
        if let Ok(guard) = self.publisher.read() {
            if let Some(ref pub_ref) = *guard {
                pub_ref.publish(event);
            }
        }
    }

    fn apply_runtime_status(&self, status: &RuntimeStatus) -> DaemonStatus {
        let daemon_status = runtime_status_to_daemon_status(status, self.tray_mode.snapshot());
        self.publish_chrome(&daemon_status);
        daemon_status
    }

    fn publish_chrome(&self, status: &DaemonStatus) {
        // Serialized publisher used exclusively by initial seed, `spawn_runtime_event_bridge`,
        // and final post-shutdown publication so no concurrent reader (such as `GetStatus`)
        // can overwrite newer tray or Strata sidebar state with a stale snapshot.
        let _guard = self
            .tray_snapshot_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let strata_state = StrataSidebarState::from_daemon_status(status);
        self.strata_sidebar.publish(&strata_state);
        let snap = TraySnapshot::from(status);
        self.tray_state_tx.send_if_modified(|cur| {
            if *cur != snap {
                *cur = snap;
                true
            } else {
                false
            }
        });
    }

    fn dispatch_open_ui(&self, tab: UiTab) -> OpenUiResult {
        let tray = self.tray_mode.snapshot();
        let omarchy_leased = self.leases.is_active(OMARCHY_PLUGIN_ID);
        let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            OpenUiTarget::ExistingOfflineManager
        } else if tray.omarchy_active {
            OpenUiTarget::OmarchyPanel
        } else {
            // Remember the requested tab so if an Offline Manager process is mid-startup
            // and registers its lease moments later, it immediately switches to this tab.
            if let Ok(mut pending) = self.pending_open_ui_tab.lock() {
                *pending = Some(tab);
            }
            OpenUiTarget::SpawnNeeded
        };

        if target != OpenUiTarget::SpawnNeeded {
            self.publish_event(IpcEvent::OpenUiRequested { tab, target });
        }

        OpenUiResult {
            handled_by: target,
            tab,
            omarchy_active: tray.omarchy_active,
            omarchy_leased,
        }
    }
}

struct DaemonDbusBridge {
    host: Arc<DaemonHost>,
}

impl DbusDaemonBridge for DaemonDbusBridge {
    fn open_ui(&self, tab: UiTab) -> OpenUiTarget {
        self.host.dispatch_open_ui(tab).handled_by
    }

    fn status_json(&self) -> Pin<Box<dyn Future<Output = String> + Send + '_>> {
        Box::pin(async move {
            let rt_status = self.host.runtime.status().await;
            let daemon_status =
                runtime_status_to_daemon_status(&rt_status, self.host.tray_mode.snapshot());
            serde_json::to_string(&daemon_status).unwrap_or_else(|_| "{}".to_string())
        })
    }
}

struct DaemonIpcHandler {
    host: Arc<DaemonHost>,
}

impl IpcHandler for DaemonIpcHandler {
    fn handle_request<'a>(
        &'a self,
        ctx: RequestContext,
        request: IpcRequest,
    ) -> Pin<Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>>
    {
        Box::pin(async move {
            match request {
                IpcRequest::GetStatus => {
                    let rt_status = self.host.runtime.status().await;
                    let status =
                        runtime_status_to_daemon_status(&rt_status, self.host.tray_mode.snapshot());
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::GetStatusBatch(params) => {
                    let snap = self
                        .host
                        .runtime
                        .status_batch(&params.paths)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    let res = StatusBatchResult {
                        mountpoint: snap.mountpoint.display().to_string(),
                        state_token: snap.state_token,
                        items: snap.items.into_iter().map(PathStatusEntry::from).collect(),
                    };
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::GetActions(params) => {
                    let actions = self
                        .host
                        .runtime
                        .context_actions(&params.paths)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(ActionsResult { actions })?)
                }
                IpcRequest::RegisterRoots(params) => {
                    if let Ok(mut map) = self.host.registered_roots.lock() {
                        map.insert(
                            ctx.conn_id,
                            (params.client_id.clone(), params.roots.clone()),
                        );
                    }
                    Ok(serde_json::to_value(RegisterRootsResult {
                        client_id: params.client_id,
                        registered: params.roots,
                        mountpoint: self.host.mountpoint.display().to_string(),
                    })?)
                }
                IpcRequest::PerformAction(params) => {
                    let res = self
                        .handle_perform_action(params.action, &params.paths)
                        .await?;
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::OpenUi(params) => {
                    let res = self.host.dispatch_open_ui(params.tab);
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::LeasePlugin(params) => {
                    let is_ui_plugin = params.plugin_id == OFFLINE_MANAGER_UI_PLUGIN_ID;
                    let (active, expires_at_unix, lease_changed) = if params.release {
                        let changed = self.host.leases.release(&params.plugin_id, ctx.conn_id);
                        (false, None, changed)
                    } else {
                        let (exp, changed) = self.host.leases.acquire(
                            &params.plugin_id,
                            params.kind,
                            ctx.conn_id,
                            params.ttl_secs,
                        );
                        (true, Some(exp), changed)
                    };

                    // Never run blocking `omarchy-shell` subprocess on the async IPC worker;
                    // compute immediate state from leases + shell.json + cached probe and
                    // trigger async re-probe via the background watcher.
                    let (tray_mode, tray_changed) = self.host.tray_mode.refresh_fast();
                    if tray_changed {
                        self.host.publish_event(IpcEvent::TrayModeChanged {
                            tray_mode: tray_mode.clone(),
                        });
                    }
                    if lease_changed {
                        self.host.tray_mode.notify_change();
                    }

                    // If the Offline Manager UI just registered its lease while a queued
                    // open-ui tab was pending from a double-click during startup, deliver it.
                    if active && is_ui_plugin {
                        let pending_tab = self
                            .host
                            .pending_open_ui_tab
                            .lock()
                            .ok()
                            .and_then(|mut g| g.take());
                        if let Some(tab) = pending_tab {
                            self.host.publish_event(IpcEvent::OpenUiRequested {
                                tab,
                                target: OpenUiTarget::ExistingOfflineManager,
                            });
                        }
                    }

                    Ok(serde_json::to_value(LeasePluginResult {
                        plugin_id: params.plugin_id,
                        active,
                        expires_at_unix,
                        tray_mode,
                    })?)
                }
                IpcRequest::ListConflicts => {
                    let list = self
                        .host
                        .runtime
                        .list_conflicts()
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    let conflicts = list.into_iter().map(runtime_conflict_to_ipc).collect();
                    Ok(serde_json::to_value(ListConflictsResult { conflicts })?)
                }
                IpcRequest::ResolveConflict(params) => {
                    let target = if params.all {
                        ConflictTarget::All
                    } else {
                        let id = params.conflict_id.ok_or_else(|| {
                            IpcError::InvalidRequest(
                                "resolve_conflict requires conflict_id or all=true".to_string(),
                            )
                        })?;
                        ConflictTarget::Single(id)
                    };
                    let req = ResolveConflictRequest {
                        target,
                        resolution: ipc_conflict_resolution_to_runtime(params.resolution),
                    };
                    let out = self
                        .host
                        .runtime
                        .resolve_conflict(req)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(ResolveConflictResult {
                        resolved_count: out.resolved_count,
                        failed: out.failed.into_iter().map(|f| f.message).collect(),
                    })?)
                }
                IpcRequest::ListShares(params) => {
                    let lifecycle = match params.lifecycle.as_deref() {
                        Some("archived") => ShareLinkLifecycle::Archived,
                        _ => ShareLinkLifecycle::Current,
                    };
                    let shares = self
                        .host
                        .runtime
                        .list_shares(lifecycle)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(ListSharesResult { shares })?)
                }
                IpcRequest::CreateShare(params) => {
                    let mut input = if let Some(id) = params.item_id {
                        CreateShareInput::for_item_id(id)
                    } else if let Some(path) = params.path {
                        CreateShareInput::for_path(path)
                    } else {
                        return Err(IpcError::InvalidRequest(
                            "create_share requires path or item_id".to_string(),
                        ));
                    };
                    if let Some(label) = params.label {
                        input = input.with_label(label);
                    }
                    if let Some(exp) = params.expires_at {
                        input = input.with_expires_at(exp);
                    }
                    if let Some(pw) = params.password {
                        input = input.with_password(pw);
                    }
                    let out = self
                        .host
                        .runtime
                        .create_share(input)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(CreateShareResult {
                        share: out.share,
                        copyable_url: out.copyable_url,
                    })?)
                }
                IpcRequest::RevokeShare(params) => {
                    self.host
                        .runtime
                        .revoke_share(&params.share_id)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(RevokeShareResult {
                        share_id: params.share_id,
                        revoked: true,
                    })?)
                }
                IpcRequest::SyncControl(params) => {
                    let outcome = match params.command {
                        SyncControlCommand::Pause => self
                            .host
                            .runtime
                            .pause()
                            .await
                            .map_err(map_runtime_error_to_ipc)?,
                        SyncControlCommand::Resume => self
                            .host
                            .runtime
                            .resume()
                            .await
                            .map_err(map_runtime_error_to_ipc)?,
                        SyncControlCommand::SyncNow { path } => self
                            .host
                            .runtime
                            .sync_now(path.as_deref())
                            .await
                            .map_err(map_runtime_error_to_ipc)?,
                    };
                    Ok(serde_json::to_value(SyncControlResult {
                        paused: outcome.paused,
                        message: outcome.message,
                        downloaded_count: outcome.downloaded_count,
                        already_fresh_count: outcome.already_fresh_count,
                        bytes_downloaded: outcome.bytes_downloaded,
                    })?)
                }
                IpcRequest::CacheStatus => {
                    let summary = self
                        .host
                        .runtime
                        .cache_status()
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(cache_summary_to_ipc(&summary))?)
                }
                IpcRequest::SetCacheLimit(params) => {
                    let new_cap = ipc_cap_to_auto_cache(params.cap)
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    let summary = self
                        .host
                        .runtime
                        .set_cache_limit(new_cap)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(cache_summary_to_ipc(&summary))?)
                }
                IpcRequest::ListOffline => {
                    let snap = self
                        .host
                        .runtime
                        .list_offline()
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(ListOfflineResult {
                        mountpoint: snap.mountpoint.display().to_string(),
                        items: snap
                            .items
                            .into_iter()
                            .map(offline_snapshot_to_ipc)
                            .collect(),
                    })?)
                }
                IpcRequest::SetAvailableOffline(params) => {
                    let items = self
                        .host
                        .runtime
                        .set_available_offline(&params.paths)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(SetAvailableOfflineResult {
                        items: items.into_iter().map(offline_snapshot_to_ipc).collect(),
                    })?)
                }
                IpcRequest::FreeUpSpace(params) => {
                    let target = match params.path {
                        Some(p) => FreeUpSpaceTarget::Path(p),
                        None => FreeUpSpaceTarget::Global,
                    };
                    let report = self
                        .host
                        .runtime
                        .free_up_space(target)
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(FreeUpSpaceResult {
                        freed_bytes: report
                            .freed_auto_cache_bytes
                            .saturating_add(report.freed_offline_bytes),
                        unmarked_offline: report.unmarked_items,
                        evicted_blocks: 0,
                    })?)
                }
                IpcRequest::Logout(params) => {
                    let out = self
                        .host
                        .runtime
                        .logout(LogoutOptions {
                            export_unsaved_dir: params.export_unsaved_dir.map(PathBuf::from),
                            discard: params.discard,
                        })
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    Ok(serde_json::to_value(LogoutResult {
                        signed_out: out.signed_out,
                        unmounted: out.unmounted,
                        token_revoked: out.token_revoked,
                        exported_dir: out.exported_dir.map(|p| p.display().to_string()),
                        exported_files: out.exported_files,
                        discarded_pending_changes: out.discarded_pending_changes,
                        discarded_conflicts: out.discarded_conflicts,
                    })?)
                }
                IpcRequest::ReloadAccount => {
                    let rt_status = self
                        .host
                        .runtime
                        .reload_account()
                        .await
                        .map_err(map_runtime_error_to_ipc)?;
                    let status =
                        runtime_status_to_daemon_status(&rt_status, self.host.tray_mode.snapshot());
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::MountControl(params) => {
                    if let Some(ref requested_mp) = params.mountpoint {
                        let req_path = Path::new(requested_mp);
                        if req_path != self.host.mountpoint.as_path() {
                            return Err(IpcError::InvalidRequest(format!(
                                "requested mountpoint {} does not match daemon mountpoint {}",
                                req_path.display(),
                                self.host.mountpoint.display()
                            )));
                        }
                    }
                    let outcome = match params.command {
                        MountControlCommand::Status => MountControlResult {
                            mountpoint: self.host.mountpoint.display().to_string(),
                            mounted: self.host.runtime.is_mounted(),
                        },
                        MountControlCommand::Unmount => {
                            let res = self
                                .host
                                .runtime
                                .unmount()
                                .await
                                .map_err(map_runtime_error_to_ipc)?;
                            MountControlResult {
                                mountpoint: res.mountpoint.display().to_string(),
                                mounted: res.mounted,
                            }
                        }
                        MountControlCommand::Mount => {
                            let res = self
                                .host
                                .runtime
                                .mount()
                                .await
                                .map_err(map_runtime_error_to_ipc)?;
                            MountControlResult {
                                mountpoint: res.mountpoint.display().to_string(),
                                mounted: res.mounted,
                            }
                        }
                    };
                    Ok(serde_json::to_value(outcome)?)
                }
                IpcRequest::Subscribe(_) => Err(IpcError::InvalidRequest(
                    "subscribe is handled by the IPC server".to_string(),
                )),
            }
        })
    }

    fn on_client_subscribed(&self, ctx: RequestContext, roots: &[String]) {
        if !roots.is_empty() {
            if let Ok(mut map) = self.host.registered_roots.lock() {
                map.insert(
                    ctx.conn_id,
                    (format!("sub-{}", ctx.conn_id), roots.to_vec()),
                );
            }
        }
    }

    fn on_client_disconnected(&self, conn_id: u64) {
        if let Ok(mut map) = self.host.registered_roots.lock() {
            map.remove(&conn_id);
        }
        let lease_changed = self.host.leases.release_connection(conn_id);
        if lease_changed {
            // Fast non-blocking refresh only — never spawn subprocesses in Drop!
            let (tray_mode, tray_changed) = self.host.tray_mode.refresh_fast();
            if tray_changed {
                self.host
                    .publish_event(IpcEvent::TrayModeChanged { tray_mode });
            }
            self.host.tray_mode.notify_change();
        }
    }
}

impl DaemonIpcHandler {
    async fn handle_perform_action(
        &self,
        action: ContextActionId,
        paths: &[String],
    ) -> std::result::Result<PerformActionResult, IpcError> {
        match action {
            ContextActionId::ResolveConflicts => {
                let dispatched = self.host.dispatch_open_ui(UiTab::Conflicts);
                match dispatched.handled_by {
                    OpenUiTarget::OmarchyPanel | OpenUiTarget::ExistingOfflineManager => {
                        Ok(PerformActionResult {
                            action,
                            affected: paths.len(),
                            share_url: None,
                            message: Some("Focused conflicts view".to_string()),
                        })
                    }
                    OpenUiTarget::SpawnNeeded => {
                        let open_opts = OpenUiOptions::new(
                            UiTab::Conflicts,
                            self.host.socket_path.clone(),
                            Some(self.host.omarchy_shell_bin.clone()),
                            None,
                        );
                        match run_open_ui(&open_opts).await {
                            Ok(_) => Ok(PerformActionResult {
                                action,
                                affected: paths.len(),
                                share_url: None,
                                message: Some("Opened conflicts view".to_string()),
                            }),
                            Err(err) => Err(IpcError::InvalidRequest(err.to_string())),
                        }
                    }
                }
            }
            ContextActionId::MakeAvailableOffline => {
                if paths.is_empty() {
                    let st = self.host.runtime.status().await;
                    if !st.account.signed_in {
                        return Err(IpcError::Remote {
                            code: "not_signed_in".to_string(),
                            message: "not signed in to an Outpost Instance".to_string(),
                        });
                    }
                    return Ok(PerformActionResult {
                        action,
                        affected: 0,
                        share_url: None,
                        message: None,
                    });
                }
                // Issue a single batched runtime call first; if a multi-path file-manager
                // selection contains a mix of valid and ignored/local-only items, fall back
                // to per-path marking so valid siblings still succeed.
                let affected = match self.host.runtime.set_available_offline(paths).await {
                    Ok(items) => items.len(),
                    Err(
                        err @ (RuntimeError::NotSignedIn(_)
                        | RuntimeError::Core(DriveError::AccountLocked { .. })),
                    ) => {
                        return Err(map_runtime_error_to_ipc(err));
                    }
                    Err(_) if paths.len() > 1 => {
                        let mut count = 0usize;
                        for raw in paths {
                            match self
                                .host
                                .runtime
                                .set_available_offline(std::slice::from_ref(raw))
                                .await
                            {
                                Ok(items) => count += items.len(),
                                Err(
                                    err @ (RuntimeError::NotSignedIn(_)
                                    | RuntimeError::Core(DriveError::AccountLocked { .. })),
                                ) => {
                                    return Err(map_runtime_error_to_ipc(err));
                                }
                                Err(_) => {}
                            }
                        }
                        count
                    }
                    Err(_) => 0,
                };
                Ok(PerformActionResult {
                    action,
                    affected,
                    share_url: None,
                    message: None,
                })
            }
            ContextActionId::FreeUpSpace => {
                if paths.is_empty() {
                    let st = self.host.runtime.status().await;
                    if !st.account.signed_in {
                        return Err(IpcError::Remote {
                            code: "not_signed_in".to_string(),
                            message: "not signed in to an Outpost Instance".to_string(),
                        });
                    }
                    return Ok(PerformActionResult {
                        action,
                        affected: 0,
                        share_url: None,
                        message: None,
                    });
                }
                let mut affected = 0usize;
                for raw in paths {
                    match self
                        .host
                        .runtime
                        .free_up_space(FreeUpSpaceTarget::Path(raw.clone()))
                        .await
                    {
                        Ok(_) => affected += 1,
                        Err(
                            err @ (RuntimeError::NotSignedIn(_)
                            | RuntimeError::Core(DriveError::AccountLocked { .. })),
                        ) => {
                            return Err(map_runtime_error_to_ipc(err));
                        }
                        Err(_) => {}
                    }
                }
                Ok(PerformActionResult {
                    action,
                    affected,
                    share_url: None,
                    message: None,
                })
            }
            ContextActionId::CopyShareLink => {
                let first = paths.first().ok_or_else(|| {
                    IpcError::InvalidRequest("copy_share_link requires one path".to_string())
                })?;
                let outcome = self
                    .host
                    .runtime
                    .create_share(CreateShareInput::for_path(first.clone()))
                    .await
                    .map_err(map_runtime_error_to_ipc)?;
                Ok(PerformActionResult {
                    action,
                    affected: 1,
                    share_url: outcome.copyable_url,
                    message: None,
                })
            }
            ContextActionId::SyncNow => {
                self.host
                    .runtime
                    .request_sync()
                    .await
                    .map_err(map_runtime_error_to_ipc)?;
                Ok(PerformActionResult {
                    action,
                    affected: paths.len(),
                    share_url: None,
                    message: Some("Sync triggered".to_string()),
                })
            }
        }
    }
}

/// Runs the Outpost Drive daemon until `SIGTERM` / `SIGINT` or cancellation.
pub async fn run_daemon(opts: DaemonOptions) -> Result<()> {
    // 0. Install SIGTERM/SIGINT handlers IMMEDIATELY before mounting or binding anything
    //    so a signal arriving during startup cancels cleanly instead of leaving a stale mount.
    let shutdown = CancellationToken::new();
    let _signal_task = spawn_shutdown_signal_listener(shutdown.clone());

    // 1. Single-instance locks: both the runtime-dir lock AND the storage data-root lock
    //    (so two daemons with different --socket values can never corrupt one mount/storage).
    let runtime_lock_path = opts
        .socket_path
        .parent()
        .map(|p| p.join(DAEMON_LOCK_FILENAME))
        .unwrap_or_else(|| PathBuf::from(DAEMON_LOCK_FILENAME));
    let _runtime_lock = InstanceLock::acquire(&runtime_lock_path)?;

    let storage_roots = StorageRoots::from_xdg_env()?;
    let storage_lock_path = storage_roots.data_root.join(DAEMON_LOCK_FILENAME);
    let _storage_lock = if storage_lock_path != runtime_lock_path {
        Some(InstanceLock::acquire(&storage_lock_path)?)
    } else {
        None
    };

    // 2. Load Linux host config and merge CLI overrides.
    let mut cfg = DriveAppConfig::load_or_default(&opts.config_path)?;
    if let Some(ref mp) = opts.mountpoint {
        cfg.mountpoint = Some(mp.clone());
    }
    let mountpoint = cfg.resolved_mountpoint()?;

    let account_override = if opts.server_url.is_some() || opts.user_id.is_some() {
        let url_raw = opts
            .server_url
            .as_deref()
            .or(cfg.instance_url.as_deref())
            .ok_or_else(|| {
                CliError::Config(
                    "daemon --user-id override requires --server or configured instance_url"
                        .to_string(),
                )
            })?;
        let uid = opts
            .user_id
            .as_deref()
            .or(cfg.user_id.as_deref())
            .ok_or_else(|| {
                CliError::Config(
                    "daemon --server override requires --user-id or configured user_id".to_string(),
                )
            })?;
        let url = InstanceUrl::parse(url_raw)?;
        Some(AccountKey::new(url, uid)?)
    } else {
        None
    };

    let env_tray = std::env::var(ENV_TRAY_MODE).ok();
    let configured_tray_mode =
        resolve_configured_tray_mode(opts.tray_mode_override, env_tray.as_deref(), cfg.tray.mode);

    // 3. Wire OS-neutral DriveRuntime with ONE shared Arc<ContentCache> per active User
    //    (via LinuxContentCacheFactory shared between LinuxFuseMountAdapter and
    //    LocalContentCacheHydrationStore), TomlRuntimeConfigStore, DynamicConfigKeystore,
    //    and CoreUpdateCheckAdapter.
    let gateway = Arc::new(HttpInstanceGateway::default());
    let cache_factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
    #[cfg(target_os = "linux")]
    let mount_port: Arc<dyn OsMountPort> = Arc::new(LinuxFuseMountAdapter::with_options(
        Arc::clone(&cache_factory),
        LinuxFuseMountOptions {
            listen_prepare_for_sleep: opts.listen_prepare_for_sleep,
            ..LinuxFuseMountOptions::default()
        },
    ));
    #[cfg(not(target_os = "linux"))]
    let mount_port: Arc<dyn OsMountPort> = Arc::new(UnsupportedMountPort);

    let config_store: Arc<dyn RuntimeConfigStore> =
        Arc::new(TomlRuntimeConfigStore::new(&opts.config_path));
    let credential_store: Arc<dyn CredentialStore> = Arc::new(DynamicConfigKeystore::new(
        opts.config_path.clone(),
        storage_roots.clone(),
        opts.allow_file_keystore,
        opts.keystore_path.clone(),
        opts.systemd_credential_name.clone(),
        opts.passphrase_env.clone(),
    ));

    let mut checker_cfg = UpdateCheckerConfig::default();
    if let Ok(custom_url) = std::env::var("OUTPOST_DRIVE_UPDATES_URL") {
        let trimmed = custom_url.trim();
        if !trimmed.is_empty() {
            checker_cfg.releases_url = trimmed.to_string();
        }
    }
    let update_state_store = Arc::new(FileUpdateStateStore::new(
        storage_roots.update_check_state_path(),
    ));
    let update_checker: Arc<dyn UpdateCheckPort> =
        Arc::new(CoreUpdateCheckAdapter::new(checker_cfg, update_state_store));

    let mut builder = DriveRuntime::builder()
        .storage_roots(storage_roots)
        .mountpoint(mountpoint.clone())
        .mount_port(mount_port)
        .hydration_store_factory(cache_factory)
        .instance_gateway(gateway)
        .credential_store(credential_store)
        .config_store(config_store)
        .update_checker(update_checker);
    if let Some(key) = account_override {
        builder = builder.account_override(key);
    }
    if let Some(ref ca) = opts.ca_cert_path {
        builder = builder.ca_cert_override(ca);
    }
    let runtime = builder.build()?;

    let event_rx = runtime.subscribe();

    if shutdown.is_cancelled() {
        return Ok(());
    }

    // 4. Start DriveRuntime: enforces persisted revocation/lock checks and completes
    //    offline-first FUSE3 mount strictly BEFORE IPC bind & sd_notify("READY=1").
    let initial_status = runtime.start().await?;

    if shutdown.is_cancelled() {
        let _ = runtime.shutdown().await;
        return Ok(());
    }

    // 5. Initialize Linux-only desktop chrome (tray_mode, ksni tray host, Strata sidebar,
    //    0600 NDJSON Unix IPC server, and optional session D-Bus).
    let leases = PluginLeaseRegistry::default();
    let probe: Arc<dyn OmarchyProbe> = Arc::new(CommandOmarchyProbe::new(&opts.omarchy_shell_bin));
    // Non-blocking construction: initial `omarchy-shell` probe runs asynchronously in
    // `spawn_watcher` AFTER mount + READY=1 so a hung shell never blocks startup.
    let tray_mode = TrayModeController::new(
        configured_tray_mode,
        opts.omarchy_shell_json_path.clone(),
        probe,
        leases.clone(),
    );

    let initial_daemon_status =
        runtime_status_to_daemon_status(&initial_status, tray_mode.snapshot());
    let (tray_state_tx, tray_state_rx) = watch::channel(TraySnapshot::from(&initial_daemon_status));

    let host = Arc::new(DaemonHost {
        runtime: runtime.clone(),
        mountpoint: mountpoint.clone(),
        socket_path: opts.socket_path.clone(),
        omarchy_shell_bin: opts.omarchy_shell_bin.clone(),
        leases,
        tray_mode: Arc::clone(&tray_mode),
        registered_roots: Mutex::new(BTreeMap::new()),
        pending_open_ui_tab: Mutex::new(None),
        publisher: RwLock::new(None),
        tray_snapshot_lock: Mutex::new(()),
        tray_state_tx,
        strata_sidebar: StrataSidebarPublisher::new(opts.strata_plugin_dir.clone()),
    });
    host.publish_chrome(&initial_daemon_status);

    let handler = Arc::new(DaemonIpcHandler {
        host: Arc::clone(&host),
    });
    let ipc_server: IpcServerHandle =
        match IpcServer::start(&opts.socket_path, handler, IpcServerConfig::default()) {
            Ok(server) => server,
            Err(err) => {
                let _ = runtime.shutdown().await;
                publish_final_shutdown_status(&host).await;
                return Err(err.into());
            }
        };
    let publisher = ipc_server.publisher();
    if let Ok(mut g) = host.publisher.write() {
        *g = Some(publisher);
    }

    // Translate DriveRuntime broadcast events into Unix NDJSON IPC push events,
    // ksni tray snapshots, and Strata sidebar updates (sole writer while running).
    let mut event_bridge_task =
        spawn_runtime_event_bridge(Arc::clone(&host), event_rx, shutdown.clone());

    let tray_host_ref = Arc::clone(&host);
    let mut tray_watcher = tray_mode.spawn_watcher(
        shutdown.clone(),
        Arc::new(move |snap| {
            tray_host_ref.publish_event(IpcEvent::TrayModeChanged { tray_mode: snap });
        }),
    );

    let tray_host = spawn_tray_host(
        TrayHostConfig::default(),
        tray_mode.subscribe(),
        tray_mode.subscribe_initial_probe(),
        tray_state_rx,
        shutdown.clone(),
    );
    let mut tray_cmd_task =
        spawn_tray_command_dispatcher(Arc::clone(&host), tray_host.command_rx, shutdown.clone());
    let mut tray_host_task = tray_host.join_handle;

    let _dbus_handle = if opts.enable_dbus {
        let bridge = Arc::new(DaemonDbusBridge {
            host: Arc::clone(&host),
        });
        match try_register_session_dbus(&opts.dbus_name, bridge).await {
            Ok(handle) => handle,
            Err(err) => {
                eprintln!("outpost-drive: session D-Bus registration skipped: {err}");
                None
            }
        }
    } else {
        None
    };

    // 6. Notify systemd READY=1 strictly AFTER mount succeeded and IPC is listening.
    let _ = sd_notify::notify_ready();

    // 7. Wait for SIGTERM / SIGINT for clean bounded unmount-first teardown.
    shutdown.cancelled().await;
    let _ = sd_notify::notify_stopping();

    // Unmount FUSE3 FIRST via DriveRuntime::shutdown() so SIGTERM completes well within
    // systemd's TimeoutStopSec=15s even if a network request is stalled.
    let _ = runtime.shutdown().await;

    for task in [
        &mut event_bridge_task,
        &mut tray_watcher,
        &mut tray_host_task,
        &mut tray_cmd_task,
    ] {
        if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut *task)
            .await
            .is_err()
        {
            task.abort();
        }
    }

    // Publish the final post-unmount status once the event bridge has stopped so
    // Strata's `sidebar_state.json` reliably records `mounted: false` after shutdown.
    publish_final_shutdown_status(&host).await;

    if let Ok(mut g) = host.publisher.write() {
        *g = None;
    }
    let _ = tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, ipc_server.shutdown()).await;

    Ok(())
}

async fn publish_final_shutdown_status(host: &DaemonHost) {
    let final_status = host.runtime.status().await;
    let _ = host.apply_runtime_status(&final_status);
}

fn spawn_runtime_event_bridge(
    host: Arc<DaemonHost>,
    mut event_rx: broadcast::Receiver<RuntimeEvent>,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let received = tokio::select! {
                biased;
                _ = shutdown.cancelled() => break,
                res = event_rx.recv() => res,
            };

            match received {
                Ok(event) => handle_runtime_event(&host, event).await,
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    host.publish_event(IpcEvent::ResyncRequired { skipped });
                    let status = host.runtime.status().await;
                    let _ = host.apply_runtime_status(&status);
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

async fn handle_runtime_event(host: &DaemonHost, event: RuntimeEvent) {
    match event {
        RuntimeEvent::StatusChanged {
            state,
            mounted,
            state_token,
            pending_changes_count,
            conflicts_count,
            ..
        } => {
            let state_str =
                format_runtime_sync_state(state, host.runtime.is_verifying_revocation());
            host.publish_event(IpcEvent::StatusChanged {
                state: state_str,
                mounted,
                state_token,
                pending_changes_count,
                conflicts_count,
            });
            let full = host.runtime.status().await;
            let _ = host.apply_runtime_status(&full);
        }
        RuntimeEvent::PathStatusChanged { state_token, paths } => {
            host.publish_event(IpcEvent::ItemStatusChanged { state_token, paths });
        }
        RuntimeEvent::ConflictDetected {
            conflicts_count,
            state_token,
            ..
        } => {
            host.publish_event(IpcEvent::ConflictsChanged {
                conflicts_count,
                state_token,
            });
        }
        RuntimeEvent::ConflictResolved {
            remaining_conflicts_count,
            state_token,
            ..
        } => {
            host.publish_event(IpcEvent::ConflictsChanged {
                conflicts_count: remaining_conflicts_count,
                state_token,
            });
        }
        RuntimeEvent::AccountRevoked {
            action,
            reason,
            unmounted,
        } => {
            host.publish_event(IpcEvent::Revocation {
                action,
                reason,
                unmounted,
            });
            let full = host.runtime.status().await;
            let _ = host.apply_runtime_status(&full);
        }
        RuntimeEvent::MountChanged { .. } => {
            let full = host.runtime.status().await;
            let _ = host.apply_runtime_status(&full);
        }
        RuntimeEvent::UpdatesChanged { status } => {
            host.publish_event(IpcEvent::UpdateChanged { status });
            let full = host.runtime.status().await;
            let _ = host.apply_runtime_status(&full);
        }
        RuntimeEvent::SyncProgress { .. } => {
            let full = host.runtime.status().await;
            let _ = host.apply_runtime_status(&full);
        }
    }
}

fn format_runtime_sync_state(state: MountStatus, verifying_revocation: bool) -> String {
    if matches!(state, MountStatus::Locked | MountStatus::SignedOut) {
        state.as_str().to_string()
    } else if verifying_revocation {
        "verifying_revocation".to_string()
    } else {
        state.as_str().to_string()
    }
}

fn runtime_status_to_daemon_status(
    status: &RuntimeStatus,
    tray_mode: TrayModeSnapshot,
) -> DaemonStatus {
    DaemonStatus {
        daemon_pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        mountpoint: status.mountpoint.display().to_string(),
        mounted: status.mounted,
        account: AccountStatusSummary {
            signed_in: status.account.signed_in,
            instance_url: status.account.instance_url.clone(),
            user_id: status.account.user_id.clone(),
            locked: status.account.locked,
            lock_reason: status.account.lock_reason.clone(),
        },
        sync: SyncStatusSummary {
            state: format_runtime_sync_state(status.sync.state, status.sync.verifying_revocation),
            online: status.sync.online,
            paused: status.sync.paused,
            cursor_seq: status.sync.cursor_seq,
            pending_changes_count: status.sync.pending_changes_count,
            active_transfers: status.sync.active_transfers,
            conflicts_count: status.sync.conflicts_count,
            state_token: status.sync.state_token,
            last_error: status.sync.last_error.clone(),
        },
        tray_mode,
        cache: status.cache.as_ref().map(cache_summary_to_ipc),
        updates: status.updates.clone(),
    }
}

/// Converts a core/runtime [`CacheStatusSummary`] into the wire [`CacheStatusResult`].
pub(crate) fn cache_summary_to_ipc(summary: &CacheStatusSummary) -> CacheStatusResult {
    CacheStatusResult {
        auto_cache_bytes: summary.auto_cache_bytes,
        available_offline_bytes: summary.available_offline_bytes,
        effective_cap_bytes: summary.effective_cap_bytes,
        raw_cap_bytes: summary.raw_cap_bytes,
        filesystem_free_bytes: summary.filesystem_free_bytes,
        auto_cache_paused: summary.auto_cache_paused,
        offline_items_count: summary.offline_items_count,
        configured_cap: Some(auto_cache_cap_to_ipc(summary.configured_cap)),
    }
}

fn offline_snapshot_to_ipc(item: OfflineItemSnapshot) -> OfflineItemEntry {
    OfflineItemEntry {
        item_id: item.item_id,
        path: item.path.display().to_string(),
        rel_path: item.rel_path,
        kind: item.kind,
        recursive: item.recursive,
        sync_state: item.sync_state,
        display_label: item.display_label,
        size_bytes: item.size_bytes,
        marked_at: item.marked_at,
    }
}

fn runtime_conflict_to_ipc(c: RuntimeConflictSummary) -> IpcConflictSummary {
    IpcConflictSummary {
        id: c.id,
        item_id: c.item_id,
        local_path: c.local_path,
        server_copy_path: c.server_copy_path,
        local_abs_path: c.local_abs_path.map(|p| p.display().to_string()),
        server_copy_abs_path: c.server_copy_abs_path.map(|p| p.display().to_string()),
        local_copy_path: c.local_copy_path,
        local_modified_at: c.local_modified_at.map(|v| v.to_string()),
        server_modified_at: c.server_modified_at.map(|v| v.to_string()),
        server_write_etag: c.server_write_etag,
        server_content_sha256: c.server_content_sha256,
        local_sha256: c.local_sha256,
        server_device_name: c.server_device_name,
        server_source: c.server_source,
        pending_change_id: c.pending_change_id,
        active_share_count: c.active_share_count,
        affected_item_count: c.affected_item_count,
        reason: c.reason,
        created_at: c.created_at,
    }
}

fn ipc_conflict_resolution_to_runtime(
    choice: IpcConflictResolutionChoice,
) -> RuntimeConflictResolutionChoice {
    match choice {
        IpcConflictResolutionChoice::KeepMine => RuntimeConflictResolutionChoice::KeepMine,
        IpcConflictResolutionChoice::KeepServer => RuntimeConflictResolutionChoice::KeepServer,
        IpcConflictResolutionChoice::KeepBoth => RuntimeConflictResolutionChoice::KeepBoth,
        IpcConflictResolutionChoice::ConfirmTrashRevokeShares => {
            RuntimeConflictResolutionChoice::ConfirmTrashRevokeShares
        }
        IpcConflictResolutionChoice::CancelTrashKeepFile => {
            RuntimeConflictResolutionChoice::CancelTrashKeepFile
        }
    }
}

fn map_runtime_error_to_ipc(err: RuntimeError) -> IpcError {
    match err {
        RuntimeError::InvalidArgument(msg) => IpcError::InvalidRequest(msg),
        RuntimeError::UnsavedChanges { message, .. } => IpcError::Remote {
            code: "unsaved_changes".to_string(),
            message,
        },
        RuntimeError::ExportFailed(message) => IpcError::Remote {
            code: "export_failed".to_string(),
            message,
        },
        RuntimeError::NotSignedIn(message) => IpcError::Remote {
            code: "not_signed_in".to_string(),
            message,
        },
        RuntimeError::AuthRequired(message) => IpcError::Remote {
            code: "auth_required".to_string(),
            message,
        },
        RuntimeError::NotFound(message) => IpcError::Remote {
            code: "not_found".to_string(),
            message,
        },
        RuntimeError::ProtocolIncompatible(message) => IpcError::Remote {
            code: "protocol_incompatible".to_string(),
            message,
        },
        RuntimeError::BlockedByGuard(message) => IpcError::Remote {
            code: "blocked_by_guard".to_string(),
            message,
        },
        RuntimeError::Mount(message) => IpcError::InvalidRequest(message),
        RuntimeError::Core(drive_err) => map_drive_error_to_ipc(drive_err),
        other => IpcError::Remote {
            code: "internal_error".to_string(),
            message: other.to_string(),
        },
    }
}

fn map_drive_error_to_ipc(err: DriveError) -> IpcError {
    match err {
        DriveError::InvalidConfig(_) | DriveError::InvalidInstanceUrl(_) => {
            IpcError::InvalidRequest(err.to_string())
        }
        DriveError::ItemNotFound { .. }
        | DriveError::ConflictNotFound { .. }
        | DriveError::ShareLinkNotFound { .. } => IpcError::Remote {
            code: "not_found".to_string(),
            message: err.to_string(),
        },
        DriveError::FreeUpSpaceBlocked { .. } => IpcError::Remote {
            code: "blocked_by_pending_changes".to_string(),
            message: err.to_string(),
        },
        DriveError::AccountLocked { .. } => IpcError::Remote {
            code: "account_locked".to_string(),
            message: err.to_string(),
        },
        DriveError::OAuthInvalidGrant { .. } | DriveError::OAuthDenied => IpcError::Remote {
            code: "auth_required".to_string(),
            message: err.to_string(),
        },
        DriveError::ProtocolTooOld { .. } => IpcError::Remote {
            code: "protocol_too_old".to_string(),
            message: err.to_string(),
        },
        DriveError::HttpTransport(_) => IpcError::Remote {
            code: "network_error".to_string(),
            message: err.to_string(),
        },
        DriveError::KeystoreUnavailable { .. }
        | DriveError::KeystoreInvalidConfig(_)
        | DriveError::KeystoreIo(_)
        | DriveError::KeystoreDecryptionFailed(_) => IpcError::Remote {
            code: "keystore_error".to_string(),
            message: err.to_string(),
        },
        other => IpcError::Remote {
            code: "internal_error".to_string(),
            message: other.to_string(),
        },
    }
}

pub(crate) fn resolve_active_account_key(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
) -> Result<Option<AccountKey>> {
    if let Some(key) = cfg.account_key()? {
        return Ok(Some(key));
    }
    let stored = roots.list_stored_accounts()?;
    Ok(stored.into_iter().next().map(|a| a.account_key))
}

pub(crate) fn open_configured_keystore(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    passphrase_env: Option<&str>,
) -> Result<Box<dyn CredentialStore>> {
    open_configured_keystore_with_passphrase(cfg, roots, passphrase_env, None)
}

pub(crate) fn open_configured_keystore_with_passphrase(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    passphrase_env: Option<&str>,
    passphrase_override: Option<zeroize::Zeroizing<String>>,
) -> Result<Box<dyn CredentialStore>> {
    if !cfg.allow_file_keystore {
        return Ok(open_keystore(KeystorePolicy::OsKeyringOnly)?);
    }

    let keystore_path = cfg
        .keystore_path
        .clone()
        .unwrap_or_else(|| roots.data_root.join(DEFAULT_KEYSTORE_FILENAME));

    let key_source = if let Some(secret) = passphrase_override {
        FileKeySource::Passphrase(passphrase_secret(secret.as_str().to_string()))
    } else if let Some(var_name) = passphrase_env {
        let raw = zeroize::Zeroizing::new(std::env::var(var_name).map_err(|_| {
            CliError::Config(format!(
                "--passphrase-env {var_name} is not set in environment"
            ))
        })?);
        FileKeySource::Passphrase(passphrase_secret(raw.as_str().to_string()))
    } else {
        let cred_name = cfg
            .systemd_credential_name
            .clone()
            .unwrap_or_else(|| DEFAULT_SYSTEMD_CREDENTIAL_NAME.to_string());
        FileKeySource::systemd_credential(cred_name)
    };

    Ok(open_keystore(KeystorePolicy::AllowFileKeystore {
        path: keystore_path,
        key_source,
    })?)
}

fn spawn_shutdown_signal_listener(shutdown: CancellationToken) -> tokio::task::JoinHandle<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        // Register signal handlers synchronously BEFORE returning so SIGTERM during
        // startup is immediately caught rather than terminating the process mid-mount.
        let sigterm = signal(SignalKind::terminate()).ok();
        let sigint = signal(SignalKind::interrupt()).ok();
        tokio::spawn(async move {
            match (sigterm, sigint) {
                (Some(mut term), Some(mut int)) => {
                    tokio::select! {
                        _ = term.recv() => {}
                        _ = int.recv() => {}
                    }
                }
                (Some(mut term), None) => {
                    let _ = term.recv().await;
                }
                (None, Some(mut int)) => {
                    let _ = int.recv().await;
                }
                (None, None) => {
                    let _ = tokio::signal::ctrl_c().await;
                }
            }
            shutdown.cancel();
        })
    }

    #[cfg(not(unix))]
    {
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown.cancel();
        })
    }
}

fn spawn_tray_command_dispatcher(
    host: Arc<DaemonHost>,
    mut command_rx: tokio::sync::mpsc::UnboundedReceiver<TrayCommand>,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    let opener = Arc::new(XdgFolderOpener::default());
    tokio::spawn(async move {
        loop {
            let cmd = tokio::select! {
                _ = shutdown.cancelled() => break,
                next = command_rx.recv() => match next {
                    Some(c) => c,
                    None => break,
                },
            };
            match cmd {
                TrayCommand::OpenUi { tab } => {
                    // Spawn short-lived `outpost-drive open-ui` helper as a child process
                    // and reap it on a detached OS thread so blocking `flock`/`omarchy-shell`
                    // calls never tie up Tokio workers, never stall shutdown, and never leave
                    // zombie UI processes in the resident daemon.
                    let exe =
                        std::env::current_exe().unwrap_or_else(|_| PathBuf::from("outpost-drive"));
                    let socket = host.socket_path.clone();
                    let omarchy_bin = host.omarchy_shell_bin.clone();
                    let _ = std::thread::Builder::new()
                        .name("outpost-open-ui-reap".to_string())
                        .spawn(move || {
                            match std::process::Command::new(&exe)
                                .arg("--socket")
                                .arg(&socket)
                                .arg("open-ui")
                                .arg("--tab")
                                .arg(tab.as_str())
                                .arg("--omarchy-shell-bin")
                                .arg(&omarchy_bin)
                                .stdin(std::process::Stdio::null())
                                .stdout(std::process::Stdio::null())
                                .stderr(std::process::Stdio::null())
                                .spawn()
                            {
                                Ok(mut child) => {
                                    let _ = child.wait();
                                }
                                Err(err) => {
                                    eprintln!(
                                        "outpost-drive: tray open-ui ({}) failed: {err}",
                                        tab.as_str()
                                    );
                                }
                            }
                        });
                }
                TrayCommand::TogglePause { pause } => {
                    let _ = if pause {
                        host.runtime.pause().await
                    } else {
                        host.runtime.resume().await
                    };
                }
                TrayCommand::OpenMountFolder { mountpoint } => {
                    let opener_ref = Arc::clone(&opener);
                    tokio::task::spawn_blocking(move || {
                        if let Err(err) = opener_ref.open_folder(&mountpoint) {
                            eprintln!(
                                "outpost-drive: failed to open mount folder {}: {err}",
                                mountpoint.display()
                            );
                        }
                    });
                }
                TrayCommand::Quit => {
                    shutdown.cancel();
                    break;
                }
            }
        }
    })
}

/// Validates an Instance URL override (exposed for tests and CLI validation).
pub fn parse_instance_url_override(raw: &str) -> Result<InstanceUrl> {
    Ok(InstanceUrl::parse(raw)?)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicBool, Ordering};

    use outpost_drive_core::adapter::{NoopOsSyncAdapter, OsSyncAdapter};
    use outpost_drive_core::keystore::SecretString;
    use outpost_drive_core::projection::MountLiveState;
    use outpost_drive_runtime::{BoxFuture, MountContext, MountedDriveSession, RuntimeConfig};

    use crate::strata_sidebar::SIDEBAR_STATE_FILENAME;

    struct StubMountedSession {
        mp: PathBuf,
        alive: AtomicBool,
    }

    impl MountedDriveSession for StubMountedSession {
        fn mountpoint(&self) -> &Path {
            &self.mp
        }

        fn os_sync_adapter(&self) -> Arc<dyn OsSyncAdapter> {
            Arc::new(NoopOsSyncAdapter)
        }

        fn live_state(&self) -> MountLiveState {
            MountLiveState::default()
        }

        fn set_mount_status_override(&self, _status: Option<&str>) {}

        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }

        fn unmount(&self, _timeout: Duration) -> BoxFuture<'_, outpost_drive_runtime::Result<()>> {
            self.alive.store(false, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    }

    struct StubMountPort;

    impl OsMountPort for StubMountPort {
        fn mount<'a>(
            &'a self,
            _account_key: &'a AccountKey,
            mountpoint: &'a Path,
            _ctx: MountContext,
        ) -> BoxFuture<'a, outpost_drive_runtime::Result<Arc<dyn MountedDriveSession>>> {
            let session: Arc<dyn MountedDriveSession> = Arc::new(StubMountedSession {
                mp: mountpoint.to_path_buf(),
                alive: AtomicBool::new(true),
            });
            Box::pin(async move { Ok(session) })
        }
    }

    struct StubCredentialStore;
    impl CredentialStore for StubCredentialStore {
        fn save(
            &self,
            _key: &AccountKey,
            _creds: &StoredCredentials,
        ) -> outpost_drive_core::Result<()> {
            Ok(())
        }
        fn load(&self, _key: &AccountKey) -> outpost_drive_core::Result<Option<StoredCredentials>> {
            Ok(None)
        }
        fn delete(&self, _key: &AccountKey) -> outpost_drive_core::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn shutdown_finalization_publishes_mounted_false_to_strata_sidebar_state() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let mountpoint = tmp.path().join("Outpost Drive");
        let plugin_dir = tmp.path().join("strata-plugin");
        fs::create_dir_all(&plugin_dir).unwrap();
        fs::write(plugin_dir.join("manifest.toml"), "id = \"test\"\n").unwrap();

        let url = InstanceUrl::parse("http://127.0.0.1:9").unwrap();
        let key = AccountKey::new(url.clone(), "usr_strata").unwrap();
        let storage = outpost_drive_core::storage::AccountStorage::open(&roots, &key).unwrap();
        outpost_drive_core::storage::test_support::replace_remote_tree(&storage, &[], 1).unwrap();
        drop(storage);

        let cfg_store: Arc<dyn RuntimeConfigStore> = Arc::new(
            outpost_drive_runtime::InMemoryRuntimeConfigStore::new(RuntimeConfig {
                instance_url: Some(url.to_string()),
                user_id: Some("usr_strata".to_string()),
                mountpoint: Some(mountpoint.clone()),
                ..RuntimeConfig::default()
            }),
        );
        let gateway = Arc::new(HttpInstanceGateway::default());
        let cache_factory = Arc::new(LinuxContentCacheFactory::new(Arc::clone(&gateway)));
        let runtime = DriveRuntime::builder()
            .storage_roots(roots)
            .mountpoint(&mountpoint)
            .mount_port(Arc::new(StubMountPort))
            .hydration_store_factory(cache_factory)
            .instance_gateway(gateway)
            .credential_store(Arc::new(StubCredentialStore))
            .config_store(cfg_store)
            .build()
            .unwrap();

        let initial = runtime.start().await.unwrap();
        assert!(initial.mounted);

        let leases = PluginLeaseRegistry::default();
        let probe: Arc<dyn OmarchyProbe> = Arc::new(CommandOmarchyProbe::new("/nonexistent"));
        let tray_mode = TrayModeController::new(TrayModeName::Auto, None, probe, leases.clone());
        let initial_daemon_status = runtime_status_to_daemon_status(&initial, tray_mode.snapshot());
        let (tray_state_tx, tray_state_rx) =
            watch::channel(TraySnapshot::from(&initial_daemon_status));

        let host = DaemonHost {
            runtime: runtime.clone(),
            mountpoint: mountpoint.clone(),
            socket_path: tmp.path().join("ipc.sock"),
            omarchy_shell_bin: PathBuf::from("/nonexistent"),
            leases,
            tray_mode,
            registered_roots: Mutex::new(BTreeMap::new()),
            pending_open_ui_tab: Mutex::new(None),
            publisher: RwLock::new(None),
            tray_snapshot_lock: Mutex::new(()),
            tray_state_tx,
            strata_sidebar: StrataSidebarPublisher::new(Some(plugin_dir.clone())),
        };
        host.publish_chrome(&initial_daemon_status);

        let before: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(plugin_dir.join(SIDEBAR_STATE_FILENAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(before["mounted"], true);
        assert!(tray_state_rx.borrow().mounted);

        runtime.shutdown().await.unwrap();
        publish_final_shutdown_status(&host).await;

        let after: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(plugin_dir.join(SIDEBAR_STATE_FILENAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(
            after["mounted"], false,
            "Strata sidebar_state.json must record mounted: false after shutdown"
        );
        assert!(!tray_state_rx.borrow().mounted);
    }

    #[test]
    fn dynamic_config_keystore_retains_last_good_handle_on_transient_config_parse_error() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let config_path = tmp.path().join("config.toml");
        let keystore_path = roots.data_root.join("credentials.enc");
        let creds_dir = tmp.path().join("creds");
        fs::create_dir_all(&creds_dir).unwrap();
        fs::write(
            creds_dir.join("test-cred"),
            b"0123456789abcdef0123456789abcdef",
        )
        .unwrap();

        let pass_env = "OUTPOST_TEST_DYNAMIC_KS_PASS";
        // Use a real file keystore seeded via passphrase_override to avoid env mutation.
        let url = InstanceUrl::parse("http://127.0.0.1:9").unwrap();
        let key = AccountKey::new(url.clone(), "usr_dyn").unwrap();
        let initial_ks = open_keystore(KeystorePolicy::AllowFileKeystore {
            path: keystore_path.clone(),
            key_source: FileKeySource::Passphrase(passphrase_secret("dyn-pass".to_string())),
        })
        .unwrap();
        initial_ks
            .save(
                &key,
                &StoredCredentials {
                    instance_url: url,
                    user_id: "usr_dyn".to_string(),
                    access_token: SecretString::new("tok_dyn"),
                    refresh_token: None,
                    expires_at_unix: 9_999_999_999,
                    family_id: None,
                    scope: "drive:rw".to_string(),
                    pending_refresh_attempt_id: None,
                },
            )
            .unwrap();

        let fp = KeystoreFingerprint {
            allow_file_keystore: true,
            keystore_path: Some(keystore_path),
            systemd_credential_name: None,
        };
        let dyn_ks = DynamicConfigKeystore {
            config_path: config_path.clone(),
            storage_roots: roots,
            allow_file_keystore_override: true,
            keystore_path_override: None,
            systemd_credential_override: None,
            passphrase_env: Some(pass_env.to_string()),
            cached: Mutex::new(Some((fp, Arc::from(initial_ks)))),
        };

        // Corrupt config.toml mid-session -> must retain last-good keystore handle.
        fs::write(&config_path, "this is = [invalid toml").unwrap();
        let loaded = dyn_ks
            .load(&key)
            .unwrap()
            .expect("retained keystore should load");
        assert_eq!(loaded.access_token.expose_secret(), "tok_dyn");
    }

    #[test]
    fn map_runtime_error_to_ipc_preserves_auth_required_vs_not_signed_in() {
        let auth_err = map_runtime_error_to_ipc(RuntimeError::AuthRequired(
            "no stored credentials".to_string(),
        ));
        assert!(matches!(
            auth_err,
            IpcError::Remote { ref code, .. } if code == "auth_required"
        ));

        let signed_out =
            map_runtime_error_to_ipc(RuntimeError::NotSignedIn("not signed in".to_string()));
        assert!(matches!(
            signed_out,
            IpcError::Remote { ref code, .. } if code == "not_signed_in"
        ));
    }
}
