//! Implementation of all `outpost-drive` CLI verbs (Ticket #1296 / ADR-0039):
//! `login`, `logout`, `status [--watch]`, `offline`, `free-up-space`, `cache`,
//! `conflicts`, `share`, and `sync`.

use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use outpost_drive_core::auth::{
    LoginMode, LoginOptions, LoopbackFamily, PendingLogin, SystemBrowserOpener,
};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::ContentCache;
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::projection::ProjectionEnv;
use outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION;
use outpost_drive_core::revocation::reconcile_accounts_on_sign_in;
use outpost_drive_core::shares::format_unix_secs_rfc3339;
use outpost_drive_core::storage::{AccountStorage, StorageRoots};
use outpost_drive_core::tree::EffectiveTreeCache;
use outpost_drive_core::updates::{
    CompatibilityState, CompatibilityStatus, FileUpdateStateStore, SystemUpdateClock,
    UpdateAndCompatibilityStatus, UpdateCheckContext, UpdateChecker, UpdateCheckerConfig,
    UpdateStatusKind,
};
use outpost_drive_core::DriveError;
use outpost_drive_ipc::{
    AsyncIpcClient, CacheCapSpec, CacheStatusResult, ConflictResolutionChoice, ConflictSummary,
    CreateShareParams, CreateShareResult, DaemonStatus, FreeUpSpaceParams, FreeUpSpaceResult,
    IpcEventKind, IpcRequest, ListConflictsResult, ListOfflineResult, ListSharesParams,
    ListSharesResult, LogoutParams, LogoutResult, OfflineItemEntry, ResolveConflictParams,
    ResolveConflictResult, RevokeShareParams, RevokeShareResult, SetAvailableOfflineParams,
    SetAvailableOfflineResult, SetCacheLimitParams, SubscribeParams, SyncControlCommand,
    SyncControlParams, SyncControlResult, DEFAULT_IPC_REQUEST_TIMEOUT,
};
use outpost_drive_runtime::{
    export_unsaved_copies, project_offline_items,
    resolve_active_account_key as resolve_runtime_key, revoke_and_wipe_account,
    unsaved_work_summary, validate_export_dir, wipe_account_dirs_and_config, RuntimeConfig,
    RuntimeConfigStore,
};
use serde::Serialize;

use crate::cli::{
    CacheCommand, ConflictsCommand, FreeUpSpaceArgs, LoginArgs, LogoutArgs, OfflineArgs,
    OfflineSubcommand, ShareCommand, StatusArgs, SyncCommand,
};
use crate::config::{default_unsaved_backup_dir, ipc_cap_to_auto_cache, DriveAppConfig};
use crate::daemon::{
    cache_summary_to_ipc, open_configured_keystore_with_passphrase, resolve_active_account_key,
};
use crate::error::{CliError, Result};
use crate::linux_adapters::TomlRuntimeConfigStore;
use crate::lock::{InstanceLock, DAEMON_LOCK_FILENAME};
use crate::parse::{
    absolutize_path, format_bytes, format_conflict_timestamp, parse_cache_limit,
    parse_share_expires, resolve_cli_drive_path,
};
use crate::prompt::{
    copy_to_clipboard, open_local_path, prompt_logout_choice, read_secret,
    read_secret_line_from_reader, LogoutPromptChoice,
};

const SYNC_NOW_IPC_TIMEOUT: Duration = Duration::from_secs(120);
const LOGOUT_IPC_TIMEOUT: Duration = Duration::from_secs(75);
const RESOLVE_CONFLICT_IPC_TIMEOUT: Duration = Duration::from_secs(60);

/// Machine-readable JSON output for `outpost-drive login --json`.
/// Deliberately omits all OAuth tokens and keystore secrets.
#[derive(Debug, Serialize)]
pub struct LoginJsonOutput {
    pub signed_in: bool,
    pub instance_url: String,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family_id: Option<String>,
    pub scope: String,
    pub keystore_backend: String,
    pub mountpoint: String,
    pub unlocked_previous_account: bool,
    pub compatibility: CompatibilityStatus,
}

/// NDJSON frame emitted by `outpost-drive status --watch --json`.
#[derive(Debug, Serialize)]
pub struct StatusWatchFrame {
    pub seq: u64,
    pub event: String,
    #[serde(flatten)]
    pub status: DaemonStatus,
}

/// Machine-readable JSON output for `outpost-drive free-up-space --json`.
#[derive(Debug, Serialize)]
pub struct FreeUpSpaceJsonOutput {
    pub scope: &'static str,
    pub paths: Vec<String>,
    pub freed_bytes: u64,
    pub unmarked_offline: usize,
    pub evicted_blocks: usize,
}

/// Machine-readable JSON output for `outpost-drive conflicts open --json`.
#[derive(Debug, Serialize)]
pub struct ConflictOpenJsonOutput {
    pub id: String,
    pub side: &'static str,
    pub path: String,
    pub opened: bool,
}

/// Machine-readable JSON output for `outpost-drive share create --json`.
#[derive(Debug, Serialize)]
pub struct ShareCreateJsonOutput {
    pub share: outpost_drive_core::shares::ShareLink,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copyable_url: Option<String>,
    pub copied: bool,
}

async fn connect_daemon(socket_path: &Path, timeout: Duration) -> Result<AsyncIpcClient> {
    AsyncIpcClient::connect_with_timeout(socket_path, timeout)
        .await
        .map_err(|e| CliError::DaemonUnreachable {
            socket_path: socket_path.to_path_buf(),
            message: e.to_string(),
        })
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Executes `outpost-drive login`.
pub async fn run_login(
    args: LoginArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    let mut cfg = DriveAppConfig::load_or_default(config_path)?;
    let roots = StorageRoots::from_xdg_env()?;

    // Check if a daemon is currently running and already signed in (Finding #2).
    let daemon_running_signed_out_or_locked = match AsyncIpcClient::connect(socket_path).await {
        Ok(mut client) => {
            let st: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            if st.account.signed_in {
                return Err(CliError::BlockedByGuard(format!(
                    "already signed in to {} (account {}); run `outpost-drive logout` before signing in to another account",
                    st.account.instance_url.as_deref().unwrap_or("an Instance"),
                    st.account.user_id.as_deref().unwrap_or("unknown"),
                )));
            }
            true
        }
        Err(_) => false,
    };

    let server_raw = if let Some(ref s) = args.server {
        s.clone()
    } else if let Some(ref existing) = cfg.instance_url {
        existing.clone()
    } else if !json && io::stdin().is_terminal() {
        let mut stderr = io::stderr();
        write!(
            stderr,
            "Outpost Instance URL (e.g. https://cloud.example.com): "
        )
        .map_err(|source| CliError::Io { path: None, source })?;
        stderr
            .flush()
            .map_err(|source| CliError::Io { path: None, source })?;
        let mut line = String::new();
        io::stdin()
            .read_line(&mut line)
            .map_err(|source| CliError::Io { path: None, source })?;
        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            return Err(CliError::InvalidArgument(
                "Instance URL is required (--server <url>)".to_string(),
            ));
        }
        trimmed
    } else {
        return Err(CliError::InvalidArgument(
            "--server <url> is required to sign in".to_string(),
        ));
    };

    let instance_url = InstanceUrl::parse(&server_raw)?;

    // Enforce existing-account safety BEFORE starting browser OAuth (Findings #1 & #2):
    // - Never silently wipe an active signed-in account (require `logout` first).
    // - Never silently unlock or wipe a locked account on another Instance with unsaved work.
    // - For a locked account on the SAME Instance without `--user-id`, allow OAuth to proceed
    //   so we can verify `GET /api/v1/me/capabilities` `user_id` and seamlessly unlock if the
    //   same User signed in (or fail closed if a different User signed in).
    let explicit_user_id = match args.user_id.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(CliError::InvalidArgument(
                    "--user-id must not be empty".to_string(),
                ));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    check_existing_accounts_before_oauth(&roots, &instance_url, explicit_user_id.as_deref())?;

    // Only inherit a saved CA cert pin when signing into the SAME Instance (Finding #26),
    // and absolutize path overrides so the daemon always resolves the same path (Finding #25).
    let same_instance_as_config = cfg
        .instance_url
        .as_deref()
        .and_then(|u| InstanceUrl::parse(u).ok())
        .is_some_and(|u| u == instance_url);
    let ca_cert_path = match args.ca_cert.as_deref() {
        Some(p) => Some(absolutize_path(p)?),
        None if same_instance_as_config => cfg.ca_cert_path.clone(),
        None => None,
    };
    if let Some(ref ca) = ca_cert_path {
        if !ca.is_file() {
            return Err(CliError::InvalidArgument(format!(
                "CA certificate file not found: {}",
                ca.display()
            )));
        }
    }

    let allow_file_keystore = args.allow_file_keystore || cfg.allow_file_keystore;
    cfg.allow_file_keystore = allow_file_keystore;
    if let Some(ref kp) = args.keystore_path {
        cfg.keystore_path = Some(absolutize_path(kp)?);
    }
    if let Some(ref cred) = args.systemd_credential {
        cfg.systemd_credential_name = Some(cred.clone());
    }
    if let Some(ref mp) = args.mountpoint {
        cfg.mountpoint = Some(absolutize_path(mp)?);
    }

    // Obtain passphrase securely (never from argv) when using file keystore without systemd-creds.
    let passphrase_override = if args.passphrase_stdin {
        Some(read_secret("File keystore passphrase: ", true)?)
    } else if allow_file_keystore
        && args.passphrase_env.is_none()
        && std::env::var_os("CREDENTIALS_DIRECTORY").is_none()
        && io::stdin().is_terminal()
    {
        Some(read_secret("File keystore passphrase: ", false)?)
    } else {
        None
    };

    // Open and validate keystore BEFORE launching browser login so missing Secret Service
    // fails closed immediately rather than after an OAuth round-trip.
    let keystore = open_configured_keystore_with_passphrase(
        &cfg,
        &roots,
        args.passphrase_env.as_deref(),
        passphrase_override,
    )?;

    let device_name = args
        .device_name
        .clone()
        .unwrap_or_else(DeviceMetadata::default_device_name);
    let mut client_cfg = DriveClientConfig::new(instance_url.clone()).with_device(
        DeviceMetadata::current(device_name, env!("CARGO_PKG_VERSION")),
    );
    if let Some(ref ca) = ca_cert_path {
        client_cfg = client_cfg.with_ca_cert(ca);
    }
    let client = DriveHttpClient::new(client_cfg)?;

    // Check Instance metadata and protocol compatibility before starting PKCE.
    let meta = client.get_meta().await?;
    let compat = CompatibilityStatus::from_meta(&meta, DRIVE_PROTOCOL_REVISION);
    match compat.state {
        CompatibilityState::ClientTooOld | CompatibilityState::ServerTooOld => {
            let detail = compat
                .detail
                .clone()
                .or_else(|| compat.headline.clone())
                .unwrap_or_else(|| {
                    "Outpost Drive and this Instance are not protocol-compatible".to_string()
                });
            return Err(CliError::ProtocolIncompatible(detail));
        }
        CompatibilityState::UpdateRecommended => {
            if let Some(ref detail) = compat.detail {
                eprintln!("Warning: {detail}");
            }
        }
        _ => {}
    }

    let login_opts = LoginOptions {
        loopback: if args.ipv6 {
            LoopbackFamily::Ipv6
        } else {
            LoopbackFamily::Ipv4
        },
        mode: if args.no_browser {
            LoginMode::NoBrowser
        } else {
            LoginMode::Browser
        },
        ..LoginOptions::default()
    };

    // Keep stdout purely JSON when `--json` is passed by printing the sign-in URL to stderr.
    let pending = if json {
        PendingLogin::start(
            client.clone(),
            login_opts,
            &SystemBrowserOpener,
            io::stderr(),
        )
        .await?
    } else {
        PendingLogin::start(
            client.clone(),
            login_opts,
            &SystemBrowserOpener,
            io::stdout(),
        )
        .await?
    };

    let timeout = Duration::from_secs(args.timeout_secs.max(5));
    let token_resp = if args.callback_url_stdin {
        let cb = read_secret_line_from_reader(io::stdin().lock())?;
        pending.complete_from_callback_url(cb.as_str()).await?
    } else if args.no_browser && io::stdin().is_terminal() {
        // Race loopback callback listener against optional pasted redirect URL over SSH.
        let (paste_tx, mut paste_rx) = tokio::sync::mpsc::channel::<String>(1);
        std::thread::spawn(move || {
            let mut line = String::new();
            if io::stdin().read_line(&mut line).is_ok() {
                let trimmed = line.trim().to_string();
                if !trimmed.is_empty() {
                    let _ = paste_tx.blocking_send(trimmed);
                }
            }
        });

        tokio::select! {
            res = pending.wait_and_exchange(timeout) => res?,
            maybe_url = paste_rx.recv() => {
                match maybe_url {
                    Some(url) => pending.complete_from_callback_url(&url).await?,
                    None => pending.wait_and_exchange(timeout).await?,
                }
            }
        }
    } else {
        pending.wait_and_exchange(timeout).await?
    };

    // Confirm Drive access works via /api/v1/me/capabilities BEFORE touching any
    // local storage or reconciling accounts (Finding #2 / Spec H3).
    let caps = client
        .get_capabilities(token_resp.access_token.expose_secret())
        .await?;

    // Derive account user_id fail-closed (Finding #1 / Spec H3):
    // Prefer server-verified `capabilities.user_id` (falling back to explicit `--user-id`,
    // and only falling back to token `family_id` on older pre-`user_id` servers).
    // Fail closed if both `--user-id` and `capabilities.user_id` are present and disagree.
    let scope = token_resp.scope.clone();
    let family_id = token_resp.family_id.clone();
    let fallback_uid = format!("acct_{}_{}", now_unix_secs(), std::process::id());
    let user_id = resolve_login_user_id(
        caps.user_id.as_deref(),
        explicit_user_id.as_deref(),
        family_id.as_deref(),
        &fallback_uid,
    )?;
    let account_key = AccountKey::new(instance_url.clone(), &user_id)?;

    // Acquire storage lock when no signed-out/locked daemon is managing this root so
    // login can never mutate storage under a racing daemon startup (Finding #2).
    let _storage_lock = if !daemon_running_signed_out_or_locked {
        let lock_path = roots.data_root.join(DAEMON_LOCK_FILENAME);
        Some(InstanceLock::acquire(&lock_path)?)
    } else {
        None
    };

    // Verify stored accounts under lock with the server-verified `user_id` BEFORE reconciling:
    // - Same user on locked account -> seamless unlock preserving marks & Pending Changes.
    // - Different user while locked account has unsaved work -> fail closed!
    check_existing_accounts_after_oauth(&roots, &instance_url, &user_id)?;

    // Reconcile local accounts (unlock same locked User; wipe different locked User
    // only when no unsaved work was guarded above).
    let recon = reconcile_accounts_on_sign_in(&roots, keystore.as_ref(), &account_key)?;

    let creds = token_resp.into_stored_credentials(instance_url.clone(), &user_id);
    keystore.save(&account_key, &creds)?;

    // Ensure durable account metadata exists on disk immediately.
    let _storage = AccountStorage::open(&roots, &account_key)?;

    cfg.instance_url = Some(instance_url.to_string());
    cfg.user_id = Some(user_id.clone());
    cfg.ca_cert_path = ca_cert_path;
    cfg.save(config_path)?;
    drop(_storage_lock);

    // If the daemon is already running in signed-out/locked state, trigger live reload
    // so it mounts and starts syncing immediately without requiring a restart (Finding #18).
    if daemon_running_signed_out_or_locked {
        if let Ok(mut client) = AsyncIpcClient::connect(socket_path).await {
            let _ = client
                .request_typed::<DaemonStatus>(IpcRequest::ReloadAccount)
                .await;
        }
    }

    let mountpoint = cfg.resolved_mountpoint()?;
    let keystore_backend = if allow_file_keystore {
        "encrypted_file".to_string()
    } else {
        "os_keyring".to_string()
    };

    if json {
        let out = LoginJsonOutput {
            signed_in: true,
            instance_url: instance_url.to_string(),
            user_id,
            family_id,
            scope,
            keystore_backend,
            mountpoint: mountpoint.display().to_string(),
            unlocked_previous_account: recon.unlocked_same_user,
            compatibility: compat,
        };
        println!("{}", serde_json::to_string(&out)?);
    } else {
        println!("Signed in to Outpost Drive at {instance_url}");
        println!("  Account:    {user_id}");
        if let Some(ref fid) = family_id {
            println!("  Device ID:  {fid}");
        }
        println!("  Keystore:   {keystore_backend}");
        println!("  Mountpoint: {}", mountpoint.display());
        if recon.unlocked_same_user {
            println!("  Unlocked previous account state (Pending Changes and Available Offline marks preserved).");
        }
    }

    Ok(())
}

/// Resolves the canonical Outpost `user_id` for `outpost-drive login`:
/// - Fails closed when both server-returned `capabilities.user_id` and explicit `--user-id`
///   are present and disagree.
/// - Prefers server-verified `capabilities.user_id`.
/// - Falls back to explicit `--user-id`, and only falls back to token `family_id` (or
///   `fallback_uid`) on older servers that do not yet return `capabilities.user_id`.
fn resolve_login_user_id(
    caps_user_id: Option<&str>,
    explicit_user_id: Option<&str>,
    family_id: Option<&str>,
    fallback_uid: &str,
) -> Result<String> {
    let server_uid = caps_user_id.map(str::trim).filter(|s| !s.is_empty());
    let flag_uid = explicit_user_id.map(str::trim).filter(|s| !s.is_empty());

    if let (Some(srv), Some(flag)) = (server_uid, flag_uid) {
        if srv != flag {
            return Err(CliError::BlockedByGuard(format!(
                "signed-in server user_id ({srv}) does not match --user-id ({flag}); refusing to unlock or overwrite local account state"
            )));
        }
    }

    if let Some(srv) = server_uid {
        return Ok(srv.to_string());
    }
    if let Some(flag) = flag_uid {
        return Ok(flag.to_string());
    }
    if let Some(fid) = family_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(fid.to_string());
    }
    Ok(fallback_uid.to_string())
}

fn account_has_unsaved_work(roots: &StorageRoots, key: &AccountKey) -> bool {
    AccountStorage::open(roots, key)
        .and_then(|s| Ok(s.unsaved_work_summary()?.has_unsaved()))
        .unwrap_or(true)
}

/// Pre-OAuth guard:
/// - Any active (non-locked) account on disk requires `outpost-drive logout` first.
/// - Any locked account on a different Instance with unsaved work blocks immediately.
/// - Any locked account on the SAME Instance with unsaved work blocks before OAuth ONLY if
///   an explicit `--user-id` was passed and disagrees with that locked account; when
///   `--user-id` is omitted, OAuth proceeds so `GET /api/v1/me/capabilities` can verify
///   `user_id` and seamlessly unlock the same user (or fail closed for a different user).
fn check_existing_accounts_before_oauth(
    roots: &StorageRoots,
    target_instance: &InstanceUrl,
    explicit_user_id: Option<&str>,
) -> Result<()> {
    let stored = roots.list_stored_accounts()?;
    for acct in stored {
        if !acct.lock_status.locked {
            return Err(CliError::BlockedByGuard(format!(
                "already signed in to {} (account {}); run `outpost-drive logout` before signing in to another account",
                acct.account_key.instance_url, acct.account_key.user_id
            )));
        }
        let same_instance = acct.account_key.instance_url == *target_instance;
        if same_instance {
            match explicit_user_id {
                None => continue,
                Some(u) if u == acct.account_key.user_id => continue,
                Some(_) => {}
            }
        }
        if account_has_unsaved_work(roots, &acct.account_key) {
            return Err(CliError::BlockedByGuard(format!(
                "locked account {} on {} has unsaved Pending Changes or conflicts; sign in as {} to unlock it, or run `outpost-drive logout --export-unsaved <dir>` / `--discard` first",
                acct.account_key.user_id,
                acct.account_key.instance_url,
                acct.account_key.user_id
            )));
        }
    }
    Ok(())
}

/// Post-OAuth guard executed under storage lock after resolving the signed-in `user_id`:
/// - Any active (non-locked) account requires `outpost-drive logout` first.
/// - A locked account on the same Instance with matching `user_id` is allowed to unlock.
/// - Any other locked account with unsaved Pending Changes or conflicts fails closed so
///   User B can never unlock or upload User A's locked Pending Changes.
fn check_existing_accounts_after_oauth(
    roots: &StorageRoots,
    target_instance: &InstanceUrl,
    resolved_user_id: &str,
) -> Result<()> {
    let stored = roots.list_stored_accounts()?;
    for acct in stored {
        if !acct.lock_status.locked {
            return Err(CliError::BlockedByGuard(format!(
                "already signed in to {} (account {}); run `outpost-drive logout` before signing in to another account",
                acct.account_key.instance_url, acct.account_key.user_id
            )));
        }
        let is_same_account = acct.account_key.instance_url == *target_instance
            && acct.account_key.user_id == resolved_user_id;
        if is_same_account {
            continue;
        }
        if account_has_unsaved_work(roots, &acct.account_key) {
            return Err(CliError::BlockedByGuard(format!(
                "signed-in user ({resolved_user_id}) does not match locked account ({}) on {} which has unsaved Pending Changes or conflicts; refusing to unlock another user's local changes — sign in as {} to unlock, or run `outpost-drive logout --export-unsaved <dir>` / `--discard` first",
                acct.account_key.user_id,
                acct.account_key.instance_url,
                acct.account_key.user_id
            )));
        }
    }
    Ok(())
}

/// Executes `outpost-drive logout [--export-unsaved [dir] | --discard]`.
pub async fn run_logout(
    args: LogoutArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    let explicit_export_dir: Option<PathBuf> = match args.export_unsaved.as_deref() {
        Some(raw) if raw.trim().is_empty() => Some(default_unsaved_backup_dir()?),
        Some(raw) => Some(absolutize_path(Path::new(raw))?),
        None => None,
    };

    // Prefer coordinating cleanly through the running daemon so it stops syncing,
    // unmounts FUSE3, recounts, exports, revokes the token, and wipes atomically.
    // Only fall back to local offline logout when the socket genuinely does not
    // exist or refuses connections (never on timeout or permission error — Finding #8).
    match AsyncIpcClient::connect_with_timeout(socket_path, LOGOUT_IPC_TIMEOUT).await {
        Ok(mut client) => {
            let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            if !status.account.signed_in && !status.account.locked {
                return Err(CliError::NotSignedIn(
                    "not currently signed in to Outpost Drive".to_string(),
                ));
            }

            let (export_dir, discard) = resolve_logout_disposition(
                status.sync.pending_changes_count,
                status.sync.conflicts_count,
                explicit_export_dir,
                args.discard,
                json,
            )?;

            let result: LogoutResult = client
                .request_typed(IpcRequest::Logout(LogoutParams {
                    export_unsaved_dir: export_dir.map(|p| p.display().to_string()),
                    discard,
                }))
                .await?;

            print_logout_result(&result, json)?;
            return Ok(());
        }
        Err(outpost_drive_ipc::IpcError::Io { ref source, .. })
            if matches!(
                source.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            // Daemon is genuinely not running; proceed to locked offline fallback below.
        }
        Err(err) => {
            return Err(CliError::DaemonUnreachable {
                socket_path: socket_path.to_path_buf(),
                message: err.to_string(),
            });
        }
    }

    // Offline fallback: acquire BOTH daemon instance locks so we can NEVER wipe
    // storage underneath a live or starting daemon (Finding #8).
    let roots = StorageRoots::from_xdg_env()?;
    let result = execute_stopped_daemon_logout(
        &args,
        config_path,
        socket_path,
        &roots,
        explicit_export_dir,
        None,
        json,
    )
    .await?;
    print_logout_result(&result, json)
}

async fn execute_stopped_daemon_logout(
    args: &LogoutArgs,
    config_path: &Path,
    socket_path: &Path,
    roots: &StorageRoots,
    explicit_export_dir: Option<PathBuf>,
    passphrase_override_for_test: Option<zeroize::Zeroizing<String>>,
    json: bool,
) -> Result<LogoutResult> {
    let runtime_lock_path = socket_path
        .parent()
        .map(|p| p.join(DAEMON_LOCK_FILENAME))
        .unwrap_or_else(|| PathBuf::from(DAEMON_LOCK_FILENAME));
    let _runtime_lock = InstanceLock::acquire(&runtime_lock_path)?;

    let storage_lock_path = roots.data_root.join(DAEMON_LOCK_FILENAME);
    let _storage_lock = if storage_lock_path != runtime_lock_path {
        Some(InstanceLock::acquire(&storage_lock_path)?)
    } else {
        None
    };

    let cfg = DriveAppConfig::load_or_default(config_path)?;
    let config_store = TomlRuntimeConfigStore::new(config_path);
    let Some(account_key) = resolve_active_account_key(&cfg, roots)? else {
        return Err(CliError::NotSignedIn(
            "not currently signed in to Outpost Drive".to_string(),
        ));
    };

    let storage = AccountStorage::open(roots, &account_key)?;
    let is_locked = storage.lock_status()?.locked;
    let summary = unsaved_work_summary(&storage)?;
    let (export_dir, _discard) = resolve_logout_disposition(
        summary.pending_changes,
        summary.conflicts,
        explicit_export_dir,
        args.discard,
        json,
    )?;

    let mountpoint = cfg.resolved_mountpoint().ok();
    let validated_export_dir = match export_dir {
        Some(ref dir) => Some(validate_export_dir(
            dir,
            mountpoint.as_deref(),
            roots,
            storage.paths(),
        )?),
        None => None,
    };

    let mut passphrase_override_for_test = passphrase_override_for_test;
    // Open keystore BEFORE exporting or unmounting so a wrong passphrase fails
    // early without leaving duplicate exports behind (Finding #12).
    let keystore_opt = if is_locked {
        None
    } else {
        let passphrase_override = if let Some(secret) = passphrase_override_for_test.take() {
            Some(secret)
        } else if args.passphrase_stdin {
            Some(read_secret("File keystore passphrase: ", true)?)
        } else if cfg.allow_file_keystore
            && args.passphrase_env.is_none()
            && std::env::var_os("CREDENTIALS_DIRECTORY").is_none()
            && io::stdin().is_terminal()
        {
            Some(read_secret("File keystore passphrase: ", false)?)
        } else {
            None
        };
        Some(open_configured_keystore_with_passphrase(
            &cfg,
            roots,
            args.passphrase_env.as_deref(),
            passphrase_override,
        )?)
    };

    // Unmount any orphaned FUSE mount BEFORE exporting/wiping; abort if unmount fails!
    #[cfg(target_os = "linux")]
    if let Some(ref mp) = mountpoint {
        let entries = outpost_drive_fuse::read_proc_mountinfo().unwrap_or_default();
        if outpost_drive_fuse::find_mountinfo_entry(&entries, mp)
            .is_some_and(|e| e.is_outpost_fuse())
        {
            outpost_drive_fuse::unmount_with_fusermount(mp)?;
        }
    }

    let mut exported_files = 0usize;
    let exported_dir_str = if let Some(ref dir) = validated_export_dir {
        exported_files = export_unsaved_copies(&storage, mountpoint.as_deref(), dir)?;
        Some(dir.display().to_string())
    } else {
        None
    };

    drop(storage);

    let token_revoked = if let Some(keystore) = keystore_opt {
        let mut client_cfg = DriveClientConfig::new(account_key.instance_url.clone()).with_device(
            DeviceMetadata::current(
                DeviceMetadata::default_device_name(),
                env!("CARGO_PKG_VERSION"),
            ),
        );
        if let Some(ref ca) = cfg.ca_cert_path {
            client_cfg = client_cfg.with_ca_cert(ca);
        }
        let client = DriveHttpClient::new(client_cfg)?;

        revoke_and_wipe_account(
            &client,
            keystore.as_ref(),
            roots,
            &account_key,
            &config_store,
        )
        .await?
    } else {
        if let Ok(ks) = open_configured_keystore_with_passphrase(
            &cfg,
            roots,
            args.passphrase_env.as_deref(),
            passphrase_override_for_test,
        ) {
            let _ = ks.delete(&account_key);
        }
        wipe_account_dirs_and_config(roots, &account_key, &config_store)?;
        false
    };

    let (discarded_pending, discarded_conflicts) = if exported_dir_str.is_some() {
        (0, 0)
    } else {
        (summary.pending_changes, summary.conflicts)
    };

    Ok(LogoutResult {
        signed_out: true,
        unmounted: true,
        token_revoked,
        exported_dir: exported_dir_str,
        exported_files,
        discarded_pending_changes: discarded_pending,
        discarded_conflicts,
    })
}

fn resolve_logout_disposition(
    pending_changes: usize,
    conflicts: usize,
    explicit_export_dir: Option<PathBuf>,
    explicit_discard: bool,
    json: bool,
) -> Result<(Option<PathBuf>, bool)> {
    if explicit_export_dir.is_some() || explicit_discard {
        return Ok((explicit_export_dir, explicit_discard));
    }

    if pending_changes == 0 && conflicts == 0 {
        return Ok((None, false));
    }

    if !json && io::stdin().is_terminal() {
        let default_dir = default_unsaved_backup_dir()?;
        match prompt_logout_choice(pending_changes, conflicts, &default_dir)? {
            LogoutPromptChoice::WaitToSync => {
                return Err(CliError::BlockedByGuard(format!(
                    "sign-out cancelled to wait for {pending_changes} Pending Changes and {conflicts} unresolved conflicts to sync"
                )));
            }
            LogoutPromptChoice::ExportAndSignOut => {
                return Ok((Some(default_dir), false));
            }
            LogoutPromptChoice::DiscardAndSignOut => {
                return Ok((None, true));
            }
        }
    }

    Err(CliError::BlockedByGuard(format!(
        "cannot sign out: {pending_changes} Pending Changes and {conflicts} unresolved conflicts exist; wait to sync, pass --export-unsaved <dir>, or pass --discard"
    )))
}

fn print_logout_result(result: &LogoutResult, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(result)?);
    } else {
        println!("Signed out of Outpost Drive.");
        if let Some(ref dir) = result.exported_dir {
            println!(
                "  Exported {} unsaved file(s) to {dir}",
                result.exported_files
            );
        } else if result.discarded_pending_changes > 0 || result.discarded_conflicts > 0 {
            println!(
                "  Discarded {} Pending Changes and {} conflicts.",
                result.discarded_pending_changes, result.discarded_conflicts
            );
        }
        if result.token_revoked {
            println!("  OAuth token revoked on Instance.");
        } else {
            println!(
                "  Warning: could not confirm remote OAuth token revocation (local data wiped)."
            );
        }
    }
    Ok(())
}

/// Executes `outpost-drive status [--watch] [--json]`.
pub async fn run_status(
    args: StatusArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    if args.watch {
        return run_status_watch(socket_path, json).await;
    }

    match AsyncIpcClient::connect(socket_path).await {
        Ok(mut client) => {
            let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            print_daemon_status(&status, json)?;
            Ok(())
        }
        Err(outpost_drive_ipc::IpcError::Io { ref source, .. })
            if matches!(
                source.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            let offline_status = build_offline_daemon_status(config_path)?;
            print_daemon_status(&offline_status, json)?;
            Ok(())
        }
        Err(err) => Err(CliError::DaemonUnreachable {
            socket_path: socket_path.to_path_buf(),
            message: err.to_string(),
        }),
    }
}

async fn run_status_watch(socket_path: &Path, json: bool) -> Result<()> {
    let shutdown = tokio_util::sync::CancellationToken::new();
    let _sig_task = spawn_watch_shutdown_listener(shutdown.clone());

    let mut query_client = tokio::select! {
        biased;
        _ = shutdown.cancelled() => return Ok(()),
        res = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT) => res?,
    };
    let sub_client = tokio::select! {
        biased;
        _ = shutdown.cancelled() => return Ok(()),
        res = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT) => res?,
    };

    let mut sub = tokio::select! {
        biased;
        _ = shutdown.cancelled() => return Ok(()),
        res = sub_client.into_subscription(SubscribeParams {
            events: vec![
                IpcEventKind::StatusChanged,
                IpcEventKind::ConflictsChanged,
                IpcEventKind::Revocation,
                IpcEventKind::UpdateChanged,
                IpcEventKind::TrayModeChanged,
                IpcEventKind::ResyncRequired,
            ],
            roots: Vec::new(),
        }) => res?,
    };

    let initial: DaemonStatus = tokio::select! {
        biased;
        _ = shutdown.cancelled() => return Ok(()),
        res = query_client.request_typed(IpcRequest::GetStatus) => res?,
    };
    emit_watch_frame(sub.info().current_seq, "initial", &initial, json)?;

    loop {
        let next = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Ok(()),
            ev = sub.next_event() => ev,
        };
        match next {
            Ok(env) => {
                let ev_name = env.event.kind().as_str();
                let status: DaemonStatus = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => return Ok(()),
                    res = query_client.request_typed(IpcRequest::GetStatus) => res?,
                };
                emit_watch_frame(env.seq, ev_name, &status, json)?;
            }
            Err(outpost_drive_ipc::IpcError::Disconnected) => {
                return Err(CliError::DaemonUnreachable {
                    socket_path: socket_path.to_path_buf(),
                    message: "daemon closed IPC subscription".to_string(),
                });
            }
            Err(err) => return Err(err.into()),
        }
    }
}

fn spawn_watch_shutdown_listener(
    shutdown: tokio_util::sync::CancellationToken,
) -> tokio::task::JoinHandle<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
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

fn emit_watch_frame(seq: u64, event: &str, status: &DaemonStatus, json: bool) -> Result<()> {
    let mut stdout = io::stdout().lock();
    if json {
        let frame = StatusWatchFrame {
            seq,
            event: event.to_string(),
            status: status.clone(),
        };
        writeln!(stdout, "{}", serde_json::to_string(&frame)?)
            .map_err(|source| CliError::Io { path: None, source })?;
    } else {
        writeln!(
            stdout,
            "[seq={seq} {event}] state={} mounted={} pending={} conflicts={} transfers={}",
            status.sync.state,
            status.mounted,
            status.sync.pending_changes_count,
            status.sync.conflicts_count,
            status.sync.active_transfers
        )
        .map_err(|source| CliError::Io { path: None, source })?;
    }
    stdout
        .flush()
        .map_err(|source| CliError::Io { path: None, source })
}

fn build_offline_daemon_status(config_path: &Path) -> Result<DaemonStatus> {
    let roots = StorageRoots::from_xdg_env()?;
    build_offline_daemon_status_with_roots(config_path, &roots)
}

fn build_offline_daemon_status_with_roots(
    config_path: &Path,
    roots: &StorageRoots,
) -> Result<DaemonStatus> {
    let cfg = TomlRuntimeConfigStore::new(config_path).load()?;
    let mountpoint = cfg
        .mountpoint
        .clone()
        .or_else(|| crate::config::default_mountpoint().ok())
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let maybe_key = resolve_runtime_key(&cfg, roots)?;

    let mut signed_in = false;
    let mut locked = false;
    let mut lock_reason = None;
    let mut instance_url = None;
    let mut user_id = None;
    let mut state = "signed_out".to_string();
    let mut cursor_seq = 0i64;
    let mut pending_changes_count = 0usize;
    let mut conflicts_count = 0usize;
    let mut last_error: Option<String> = None;
    let mut cache_summary = None;
    let mut updates_summary = None;

    if let Some(key) = maybe_key {
        instance_url = Some(key.instance_url.to_string());
        user_id = Some(key.user_id.clone());
        match AccountStorage::open(roots, &key) {
            Ok(storage) => {
                let lock = storage.lock_status()?;
                locked = lock.locked;
                lock_reason = lock.reason;
                signed_in = !locked;
                state = if locked {
                    "locked".to_string()
                } else {
                    "stopped".to_string()
                };
                cursor_seq = storage.sync_state()?.cursor_seq;
                let unsaved = storage.unsaved_work_summary()?;
                pending_changes_count = unsaved.pending_changes;
                conflicts_count = unsaved.conflicts;

                match build_local_cache_status_readonly(&cfg, &storage) {
                    Ok(cache) => cache_summary = Some(cache),
                    Err(err) => last_error = Some(err.to_string()),
                }
            }
            Err(err) => {
                state = "error".to_string();
                last_error = Some(err.to_string());
            }
        }

        // Read cached update check state without making network calls.
        let store = Arc::new(FileUpdateStateStore::new(roots.update_check_state_path()));
        if let Ok(checker) = UpdateChecker::new(
            UpdateCheckerConfig::default(),
            Arc::new(SystemUpdateClock),
            store,
        ) {
            let update_status = checker.current_status(&UpdateCheckContext {
                signed_in,
                capabilities: None,
                local_config: &cfg.updates,
            });
            updates_summary = Some(UpdateAndCompatibilityStatus::from_parts(
                CompatibilityStatus::unknown(DRIVE_PROTOCOL_REVISION),
                update_status,
            ));
        }
    }

    Ok(DaemonStatus {
        daemon_pid: 0,
        version: env!("CARGO_PKG_VERSION").to_string(),
        mountpoint,
        mounted: false,
        account: outpost_drive_ipc::protocol::AccountStatusSummary {
            signed_in,
            instance_url,
            user_id,
            locked,
            lock_reason,
        },
        sync: outpost_drive_ipc::protocol::SyncStatusSummary {
            state,
            online: false,
            paused: false,
            cursor_seq,
            pending_changes_count,
            active_transfers: 0,
            conflicts_count,
            state_token: 0,
            last_error,
        },
        tray_mode: outpost_drive_ipc::TrayModeSnapshot::default(),
        cache: cache_summary,
        updates: updates_summary,
    })
}

fn build_local_cache_status_readonly(
    cfg: &RuntimeConfig,
    storage: &AccountStorage,
) -> Result<CacheStatusResult> {
    let summary = ContentCache::status_summary_readonly(storage, cfg.cache.cap)?;
    Ok(cache_summary_to_ipc(&summary))
}

fn build_local_offline_list(config_path: &Path, roots: &StorageRoots) -> Result<ListOfflineResult> {
    let cfg = TomlRuntimeConfigStore::new(config_path).load()?;
    let mountpoint = cfg
        .mountpoint
        .clone()
        .or_else(|| crate::config::default_mountpoint().ok())
        .unwrap_or_default();
    let Some(key) = resolve_runtime_key(&cfg, roots)? else {
        return Err(CliError::NotSignedIn(
            "not signed in to an Outpost Instance".to_string(),
        ));
    };
    let storage = Arc::new(AccountStorage::open(roots, &key)?);
    let lock = storage.lock_status()?;
    if lock.locked {
        return Err(CliError::Core(DriveError::AccountLocked {
            reason: lock.reason,
        }));
    }
    let tree = EffectiveTreeCache::new(Arc::clone(&storage)).load()?;
    let hydration = ContentCache::load_hydration_snapshot_readonly(&storage, &tree)?;
    let snap = project_offline_items(
        &mountpoint,
        &storage,
        &tree,
        hydration,
        ProjectionEnv::offline(),
    )?;
    let items = snap
        .items
        .into_iter()
        .map(|item| OfflineItemEntry {
            item_id: item.item_id,
            path: item.path.display().to_string(),
            rel_path: item.rel_path,
            kind: item.kind,
            recursive: item.recursive,
            sync_state: item.sync_state,
            display_label: item.display_label,
            size_bytes: item.size_bytes,
            marked_at: item.marked_at,
        })
        .collect();
    Ok(ListOfflineResult {
        mountpoint: snap.mountpoint.display().to_string(),
        items,
    })
}

fn print_daemon_status(status: &DaemonStatus, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(status)?);
        return Ok(());
    }

    println!("Outpost Drive {}", status.version);
    let daemon_label = if status.daemon_pid > 0 {
        format!("running (pid {})", status.daemon_pid)
    } else {
        "stopped".to_string()
    };
    println!("  Daemon:           {daemon_label}");
    println!(
        "  Mount:            {} ({})",
        status.mountpoint,
        if status.mounted {
            "mounted"
        } else {
            "not mounted"
        }
    );
    if status.account.signed_in {
        println!(
            "  Account:          {} ({})",
            status.account.instance_url.as_deref().unwrap_or("unknown"),
            status.account.user_id.as_deref().unwrap_or("unknown")
        );
    } else if status.account.locked {
        println!(
            "  Account:          locked{}",
            status
                .account
                .lock_reason
                .as_deref()
                .map(|r| format!(" ({r})"))
                .unwrap_or_default()
        );
    } else {
        println!("  Account:          signed out");
    }

    println!(
        "  Sync:             {} (online: {}, paused: {}, active transfers: {})",
        status.sync.state, status.sync.online, status.sync.paused, status.sync.active_transfers
    );
    println!("  Pending Changes:  {}", status.sync.pending_changes_count);
    println!("  Conflicts:        {}", status.sync.conflicts_count);

    if let Some(ref err) = status.sync.last_error {
        println!("  Last error:       {err}");
    }

    if let Some(ref cache) = status.cache {
        let cap_label = match cache.configured_cap {
            Some(CacheCapSpec::Percent { percent }) => format!("{percent}% dynamic"),
            Some(CacheCapSpec::FixedBytes { bytes }) => format!("{} fixed", format_bytes(bytes)),
            None => "dynamic".to_string(),
        };
        println!(
            "  Auto-cache:       {} / {} cap ({cap_label}){}",
            format_bytes(cache.auto_cache_bytes),
            format_bytes(cache.effective_cap_bytes),
            if cache.auto_cache_paused {
                " [paused: low disk space]"
            } else {
                ""
            }
        );
        println!(
            "  Available Offline: {} ({} item{})",
            format_bytes(cache.available_offline_bytes),
            cache.offline_items_count,
            if cache.offline_items_count == 1 {
                ""
            } else {
                "s"
            }
        );
    }

    if let Some(ref upd) = status.updates {
        match upd.compatibility.state {
            CompatibilityState::UpdateRecommended
            | CompatibilityState::ClientTooOld
            | CompatibilityState::ServerTooOld => {
                if let Some(ref headline) = upd.compatibility.headline {
                    println!("  Compatibility:    {headline}");
                }
                if let Some(ref detail) = upd.compatibility.detail {
                    println!("                    {detail}");
                }
            }
            _ => {}
        }
        for missing in &upd.compatibility.missing_capabilities {
            println!(
                "  Missing feature:  {} — {}",
                missing.capability, missing.message
            );
        }
        if upd.update.state == UpdateStatusKind::UpdateAvailable {
            let headline = upd
                .update
                .notice_headline
                .as_deref()
                .unwrap_or("Update available");
            println!("  Update:           {headline}");
            if let Some(ref detail) = upd.update.notice_detail {
                println!("                    {detail}");
            }
            if let Some(ref url) = upd.update.release_url {
                println!("                    {url}");
            }
        }
    }

    Ok(())
}

/// Executes `outpost-drive offline <path>...` or `outpost-drive offline list`.
pub async fn run_offline(
    args: OfflineArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    if matches!(args.command, Some(OfflineSubcommand::List)) {
        let res: ListOfflineResult =
            match AsyncIpcClient::connect_with_timeout(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT)
                .await
            {
                Ok(mut client) => client.request_typed(IpcRequest::ListOffline).await?,
                Err(outpost_drive_ipc::IpcError::Io { ref source, .. })
                    if matches!(
                        source.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    let roots = StorageRoots::from_xdg_env()?;
                    build_local_offline_list(config_path, &roots)?
                }
                Err(err) => {
                    return Err(CliError::DaemonUnreachable {
                        socket_path: socket_path.to_path_buf(),
                        message: err.to_string(),
                    });
                }
            };
        if json {
            println!("{}", serde_json::to_string(&res)?);
        } else if res.items.is_empty() {
            println!("No items are marked Available Offline.");
        } else {
            for item in &res.items {
                print_offline_item(item);
            }
        }
        return Ok(());
    }

    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    if args.paths.is_empty() {
        return Err(CliError::InvalidArgument(
            "specify one or more paths (`outpost-drive offline <path>...`) or `outpost-drive offline list`"
                .to_string(),
        ));
    }

    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
    let mp = PathBuf::from(&status.mountpoint);
    let cwd = std::env::current_dir().ok();
    let resolved_paths: Vec<String> = args
        .paths
        .iter()
        .map(|p| resolve_cli_drive_path(p, cwd.as_deref(), &mp))
        .collect();

    let res: SetAvailableOfflineResult = client
        .request_typed(IpcRequest::SetAvailableOffline(SetAvailableOfflineParams {
            paths: resolved_paths,
        }))
        .await?;

    if json {
        println!("{}", serde_json::to_string(&res)?);
    } else {
        for item in &res.items {
            println!(
                "Marked Available Offline: {} ({})",
                item.rel_path, item.display_label
            );
        }
    }
    Ok(())
}

fn print_offline_item(item: &OfflineItemEntry) {
    println!(
        "{:<18} {:<8} {:>10}  {}",
        item.display_label,
        item.kind,
        format_bytes(item.size_bytes),
        item.rel_path
    );
}

/// Executes unified `outpost-drive free-up-space [path...]`.
pub async fn run_free_up_space(
    args: FreeUpSpaceArgs,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    if args.paths.is_empty() {
        let res: FreeUpSpaceResult = client
            .request_typed(IpcRequest::FreeUpSpace(FreeUpSpaceParams { path: None }))
            .await?;
        if json {
            let out = FreeUpSpaceJsonOutput {
                scope: "global",
                paths: Vec::new(),
                freed_bytes: res.freed_bytes,
                unmarked_offline: res.unmarked_offline,
                evicted_blocks: res.evicted_blocks,
            };
            println!("{}", serde_json::to_string(&out)?);
        } else {
            println!(
                "Cleared auto-cache ({} freed; Available Offline items preserved).",
                format_bytes(res.freed_bytes)
            );
        }
        return Ok(());
    }

    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
    let mp = PathBuf::from(&status.mountpoint);
    let cwd = std::env::current_dir().ok();

    let mut total_freed_bytes = 0u64;
    let mut total_unmarked = 0usize;
    let mut total_evicted = 0usize;
    let mut resolved_paths = Vec::with_capacity(args.paths.len());

    for raw in &args.paths {
        let resolved = resolve_cli_drive_path(raw, cwd.as_deref(), &mp);
        let res: FreeUpSpaceResult = match client
            .request_typed(IpcRequest::FreeUpSpace(FreeUpSpaceParams {
                path: Some(resolved.clone()),
            }))
            .await
        {
            Ok(r) => r,
            Err(err) => {
                if !resolved_paths.is_empty() && !json {
                    eprintln!(
                        "outpost-drive: freed {} across {} earlier path(s) before error on {resolved}",
                        format_bytes(total_freed_bytes),
                        resolved_paths.len()
                    );
                }
                return Err(err.into());
            }
        };
        total_freed_bytes = total_freed_bytes.saturating_add(res.freed_bytes);
        total_unmarked = total_unmarked.saturating_add(res.unmarked_offline);
        total_evicted = total_evicted.saturating_add(res.evicted_blocks);
        resolved_paths.push(resolved);
    }

    if json {
        let out = FreeUpSpaceJsonOutput {
            scope: "path",
            paths: resolved_paths,
            freed_bytes: total_freed_bytes,
            unmarked_offline: total_unmarked,
            evicted_blocks: total_evicted,
        };
        println!("{}", serde_json::to_string(&out)?);
    } else {
        println!(
            "Freed {} across {} path(s) ({} Available Offline mark(s) removed).",
            format_bytes(total_freed_bytes),
            resolved_paths.len(),
            total_unmarked
        );
    }
    Ok(())
}

/// Executes `outpost-drive cache status` / `outpost-drive cache limit <value>`.
pub async fn run_cache(
    cmd: CacheCommand,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    match cmd {
        CacheCommand::Status => {
            let status: CacheStatusResult = match AsyncIpcClient::connect(socket_path).await {
                Ok(mut client) => client.request_typed(IpcRequest::CacheStatus).await?,
                Err(outpost_drive_ipc::IpcError::Io { ref source, .. })
                    if matches!(
                        source.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    let cfg = TomlRuntimeConfigStore::new(config_path).load()?;
                    let roots = StorageRoots::from_xdg_env()?;
                    let Some(key) = resolve_runtime_key(&cfg, &roots)? else {
                        return Err(CliError::NotSignedIn(
                            "not signed in to an Outpost Instance".to_string(),
                        ));
                    };
                    let storage = AccountStorage::open(&roots, &key)?;
                    build_local_cache_status_readonly(&cfg, &storage)?
                }
                Err(err) => {
                    return Err(CliError::DaemonUnreachable {
                        socket_path: socket_path.to_path_buf(),
                        message: err.to_string(),
                    });
                }
            };
            print_cache_status(&status, json)
        }
        CacheCommand::Limit { value } => {
            let spec = parse_cache_limit(&value)?;
            let status: CacheStatusResult = match AsyncIpcClient::connect(socket_path).await {
                Ok(mut client) => {
                    client
                        .request_typed(IpcRequest::SetCacheLimit(SetCacheLimitParams { cap: spec }))
                        .await?
                }
                Err(outpost_drive_ipc::IpcError::Io { ref source, .. })
                    if matches!(
                        source.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    let runtime_lock_path = socket_path
                        .parent()
                        .map(|p| p.join(DAEMON_LOCK_FILENAME))
                        .unwrap_or_else(|| PathBuf::from(DAEMON_LOCK_FILENAME));
                    let _runtime_lock = InstanceLock::acquire(&runtime_lock_path)?;

                    let roots = StorageRoots::from_xdg_env()?;
                    let storage_lock_path = roots.data_root.join(DAEMON_LOCK_FILENAME);
                    let _storage_lock = if storage_lock_path != runtime_lock_path {
                        Some(InstanceLock::acquire(&storage_lock_path)?)
                    } else {
                        None
                    };

                    let new_cap = ipc_cap_to_auto_cache(spec)?;
                    let cfg = TomlRuntimeConfigStore::new(config_path).update(&mut |c| {
                        c.cache.cap = new_cap;
                        Ok(())
                    })?;

                    if let Some(key) = resolve_runtime_key(&cfg, &roots)? {
                        let storage = AccountStorage::open(&roots, &key)?;
                        let summary = ContentCache::set_cap_local_without_http(&storage, new_cap)?;
                        cache_summary_to_ipc(&summary)
                    } else {
                        CacheStatusResult {
                            auto_cache_bytes: 0,
                            available_offline_bytes: 0,
                            effective_cap_bytes: match spec {
                                CacheCapSpec::FixedBytes { bytes } => bytes,
                                CacheCapSpec::Percent { .. } => 0,
                            },
                            raw_cap_bytes: match spec {
                                CacheCapSpec::FixedBytes { bytes } => bytes,
                                CacheCapSpec::Percent { .. } => 0,
                            },
                            filesystem_free_bytes: 0,
                            auto_cache_paused: false,
                            offline_items_count: 0,
                            configured_cap: Some(spec),
                        }
                    }
                }
                Err(err) => {
                    return Err(CliError::DaemonUnreachable {
                        socket_path: socket_path.to_path_buf(),
                        message: err.to_string(),
                    });
                }
            };
            print_cache_status(&status, json)
        }
    }
}

fn print_cache_status(cache: &CacheStatusResult, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(cache)?);
        return Ok(());
    }
    let cap_desc = match cache.configured_cap {
        Some(CacheCapSpec::Percent { percent }) => {
            format!("{percent}% of free + cached disk space")
        }
        Some(CacheCapSpec::FixedBytes { bytes }) => format!("{} fixed cap", format_bytes(bytes)),
        None => "dynamic".to_string(),
    };
    println!(
        "Auto-cache usage:      {}",
        format_bytes(cache.auto_cache_bytes)
    );
    println!(
        "Auto-cache cap:        {} ({cap_desc})",
        format_bytes(cache.effective_cap_bytes)
    );
    println!(
        "Auto-cache paused:     {}",
        if cache.auto_cache_paused {
            "yes (below 1 GiB free-disk safety floor)"
        } else {
            "no"
        }
    );
    println!(
        "Available Offline:     {} ({} item{})",
        format_bytes(cache.available_offline_bytes),
        cache.offline_items_count,
        if cache.offline_items_count == 1 {
            ""
        } else {
            "s"
        }
    );
    println!(
        "Filesystem free space: {}",
        format_bytes(cache.filesystem_free_bytes)
    );
    Ok(())
}

/// Executes `outpost-drive conflicts list | show | open | resolve`.
pub async fn run_conflicts(cmd: ConflictsCommand, socket_path: &Path, json: bool) -> Result<()> {
    match cmd {
        ConflictsCommand::List => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else if res.conflicts.is_empty() {
                println!("No sync conflicts.");
            } else {
                for c in &res.conflicts {
                    let attribution = format_conflict_attribution(c);
                    let extra = if c.is_trash_impact_hold() {
                        match c.active_share_count {
                            Some(n) => format!(
                                "  ({n} active Share Link(s) — use --confirm-trash or --keep-file)"
                            ),
                            None => "  (use --confirm-trash or --keep-file)".to_string(),
                        }
                    } else if attribution.is_empty() {
                        String::new()
                    } else {
                        format!("  ({attribution})")
                    };
                    println!("{}  {}  [{}]{}", c.id, c.local_path, c.kind(), extra);
                }
            }
            Ok(())
        }
        ConflictsCommand::Show { id } => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            let conflict = res
                .conflicts
                .into_iter()
                .find(|c| c.id == id)
                .ok_or_else(|| CliError::NotFound(format!("Drive conflict not found: {id}")))?;
            if json {
                println!("{}", serde_json::to_string(&conflict)?);
            } else {
                println!("Conflict:           {}", conflict.id);
                println!("  Path:             {}", conflict.local_path);
                println!("  Item ID:          {}", conflict.item_id);
                println!("  Kind:             {}", conflict.kind());
                println!("  Reason:           {}", conflict.reason);
                if conflict.created_at > 0 {
                    println!(
                        "  Created:          {}",
                        format_unix_secs_rfc3339(conflict.created_at)
                    );
                }
                if let Some(ref p) = conflict.local_abs_path {
                    println!("  Local file:       {p}");
                }
                if let Some(ref m) = conflict.local_modified_at {
                    println!("  Local modified:   {}", format_conflict_timestamp(m));
                }
                if let Some(ref p) = conflict.server_copy_abs_path {
                    println!("  Server copy:      {p}");
                }
                if let Some(ref m) = conflict.server_modified_at {
                    println!("  Server modified:  {}", format_conflict_timestamp(m));
                }
                let attribution = format_conflict_attribution(&conflict);
                if !attribution.is_empty() {
                    println!("  Server device:    {attribution}");
                }
                if let Some(count) = conflict.active_share_count {
                    println!("  Active shares:    {count}");
                }
                if let Some(count) = conflict.affected_item_count {
                    println!("  Affected items:   {count}");
                }
                if conflict.is_trash_impact_hold() {
                    println!(
                        "  Resolve with:     outpost-drive conflicts resolve {} --confirm-trash | --keep-file",
                        conflict.id
                    );
                } else {
                    println!(
                        "  Resolve with:     outpost-drive conflicts resolve {} --keep-mine | --keep-server | --keep-both",
                        conflict.id
                    );
                }
            }
            Ok(())
        }
        ConflictsCommand::Open(args) => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            let conflict = res
                .conflicts
                .into_iter()
                .find(|c| c.id == args.id)
                .ok_or_else(|| {
                    CliError::NotFound(format!("Drive conflict not found: {}", args.id))
                })?;

            let (side, target_path) = if args.mine {
                let p = conflict.local_abs_path.ok_or_else(|| {
                    CliError::NotFound(format!(
                        "local version path is unavailable for conflict {}",
                        conflict.id
                    ))
                })?;
                ("mine", PathBuf::from(p))
            } else {
                let p = conflict.server_copy_abs_path.ok_or_else(|| {
                    CliError::NotFound(format!(
                        "server copy is unavailable for conflict {} (item may have been deleted on the server)",
                        conflict.id
                    ))
                })?;
                ("server", PathBuf::from(p))
            };

            open_local_path(&target_path)?;

            if json {
                let out = ConflictOpenJsonOutput {
                    id: conflict.id,
                    side,
                    path: target_path.display().to_string(),
                    opened: true,
                };
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!(
                    "Opened {side} version of {}: {}",
                    conflict.local_path,
                    target_path.display()
                );
            }
            Ok(())
        }
        ConflictsCommand::Resolve(args) => {
            let resolution = if args.keep_mine {
                ConflictResolutionChoice::KeepMine
            } else if args.keep_server {
                ConflictResolutionChoice::KeepServer
            } else if args.keep_both {
                ConflictResolutionChoice::KeepBoth
            } else if args.confirm_trash {
                ConflictResolutionChoice::ConfirmTrashRevokeShares
            } else if args.keep_file {
                ConflictResolutionChoice::CancelTrashKeepFile
            } else {
                return Err(CliError::InvalidArgument(
                    "specify one of --keep-mine, --keep-server, --keep-both, --confirm-trash, or --keep-file"
                        .to_string(),
                ));
            };

            if !args.all && args.id.is_none() {
                return Err(CliError::InvalidArgument(
                    "specify a conflict <id> or --all".to_string(),
                ));
            }

            let mut client = connect_daemon(socket_path, RESOLVE_CONFLICT_IPC_TIMEOUT).await?;
            let res: ResolveConflictResult = client
                .request_typed(IpcRequest::ResolveConflict(ResolveConflictParams {
                    conflict_id: args.id,
                    all: args.all,
                    resolution,
                }))
                .await?;

            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else {
                println!("Resolved {} conflict(s).", res.resolved_count);
                for fail in &res.failed {
                    eprintln!("  Failed: {fail}");
                }
            }

            if !res.failed.is_empty() {
                return Err(CliError::BlockedByGuard(format!(
                    "{} conflict(s) failed to resolve",
                    res.failed.len()
                )));
            }
            Ok(())
        }
    }
}

fn format_conflict_attribution(c: &ConflictSummary) -> String {
    match (c.server_device_name.as_deref(), c.server_source.as_deref()) {
        (Some(dev), Some(src)) if !dev.is_empty() => format!("{dev} via {src}"),
        (Some(dev), None) if !dev.is_empty() => dev.to_string(),
        (_, Some(src)) if !src.is_empty() => src.to_string(),
        _ => String::new(),
    }
}

/// Executes `outpost-drive share create | list | revoke`.
pub async fn run_share(cmd: ShareCommand, socket_path: &Path, json: bool) -> Result<()> {
    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    match cmd {
        ShareCommand::Create(args) => {
            let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            let mp = PathBuf::from(&status.mountpoint);
            let cwd = std::env::current_dir().ok();
            let resolved_path = resolve_cli_drive_path(&args.path, cwd.as_deref(), &mp);

            let expires_at = match args.expires.as_deref() {
                Some(raw) => Some(parse_share_expires(raw, now_unix_secs())?),
                None => None,
            };

            let password = if args.password || args.password_stdin {
                let secret = read_secret("Share Link password: ", args.password_stdin)?;
                Some(secret)
            } else {
                None
            };

            let res: CreateShareResult = client
                .request_typed(IpcRequest::CreateShare(CreateShareParams {
                    path: Some(resolved_path),
                    item_id: None,
                    label: args.label,
                    expires_at,
                    password: password.as_ref().map(|s| s.as_str().to_string()),
                }))
                .await?;
            drop(password);

            let mut copied = false;
            if args.copy {
                if let Some(ref url) = res.copyable_url {
                    copied = copy_to_clipboard(url);
                    if !copied {
                        eprintln!(
                            "outpost-drive: warning: no clipboard utility found (wl-copy/xclip/xsel/pbcopy); URL not copied"
                        );
                    }
                }
            }

            if json {
                let out = ShareCreateJsonOutput {
                    share: res.share,
                    copyable_url: res.copyable_url,
                    copied,
                };
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("Created Share Link {}", res.share.id);
                if let Some(ref url) = res.copyable_url {
                    println!("  URL:        {url}");
                }
                if res.share.password_protected {
                    println!("  Password:   protected");
                }
                if let Some(ref exp) = res.share.expires_at {
                    println!("  Expires:    {exp}");
                }
                if !res.share.label.is_empty() {
                    println!("  Label:      {}", res.share.label);
                }
                if copied {
                    println!("  Clipboard:  copied");
                }
            }
            Ok(())
        }
        ShareCommand::List { archived } => {
            let lifecycle = if archived {
                Some("archived".to_string())
            } else {
                Some("current".to_string())
            };
            let res: ListSharesResult = client
                .request_typed(IpcRequest::ListShares(ListSharesParams { lifecycle }))
                .await?;

            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else if res.shares.is_empty() {
                println!("No Share Links found.");
            } else {
                for s in &res.shares {
                    let target = s
                        .item_path
                        .as_deref()
                        .or(s.item_name.as_deref())
                        .unwrap_or(&s.item_id);
                    let pw_flag = if s.password_protected {
                        " [password]"
                    } else {
                        ""
                    };
                    let url_str = s.url.as_deref().unwrap_or("-");
                    println!("{}  {target}{pw_flag}  {url_str}", s.id);
                }
            }
            Ok(())
        }
        ShareCommand::Revoke { id } => {
            let res: RevokeShareResult = client
                .request_typed(IpcRequest::RevokeShare(RevokeShareParams { share_id: id }))
                .await?;
            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else {
                println!("Revoked Share Link {}", res.share_id);
            }
            Ok(())
        }
    }
}

/// Executes `outpost-drive sync pause | resume | now [path]`.
pub async fn run_sync(cmd: SyncCommand, socket_path: &Path, json: bool) -> Result<()> {
    let timeout = match cmd {
        SyncCommand::Now { .. } => SYNC_NOW_IPC_TIMEOUT,
        SyncCommand::Pause | SyncCommand::Resume => DEFAULT_IPC_REQUEST_TIMEOUT,
    };
    let mut client = connect_daemon(socket_path, timeout).await?;

    let command = match cmd {
        SyncCommand::Pause => SyncControlCommand::Pause,
        SyncCommand::Resume => SyncControlCommand::Resume,
        SyncCommand::Now { path } => {
            let resolved = match path {
                Some(raw) => {
                    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
                    let mp = PathBuf::from(&status.mountpoint);
                    let cwd = std::env::current_dir().ok();
                    Some(resolve_cli_drive_path(&raw, cwd.as_deref(), &mp))
                }
                None => None,
            };
            SyncControlCommand::SyncNow { path: resolved }
        }
    };

    let res: SyncControlResult = client
        .request_typed(IpcRequest::SyncControl(SyncControlParams { command }))
        .await?;

    if json {
        println!("{}", serde_json::to_string(&res)?);
    } else {
        println!("{}", res.message);
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use outpost_drive_core::keystore::{CredentialStore, StoredCredentials};
    use outpost_drive_core::storage::{AvailableOfflineMark, PendingChangeRecord};

    use super::*;

    #[derive(Default)]
    struct TestNoopKeystore;

    impl CredentialStore for TestNoopKeystore {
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

    #[test]
    fn resolve_login_user_id_prefers_capabilities_and_fails_closed_on_mismatch() {
        // Prefers capabilities.user_id over family_id and fallback.
        assert_eq!(
            resolve_login_user_id(Some("usr_server"), None, Some("fam_1"), "acct_fallback")
                .unwrap(),
            "usr_server"
        );
        // Matching --user-id and capabilities.user_id succeeds.
        assert_eq!(
            resolve_login_user_id(
                Some("usr_server"),
                Some("usr_server"),
                Some("fam_1"),
                "acct_fallback"
            )
            .unwrap(),
            "usr_server"
        );
        // Disagreeing --user-id and capabilities.user_id MUST fail closed!
        let err = resolve_login_user_id(
            Some("usr_bob"),
            Some("usr_alice"),
            Some("fam_1"),
            "acct_fallback",
        )
        .expect_err("disagreeing --user-id and capabilities.user_id must fail closed");
        assert!(matches!(err, CliError::BlockedByGuard(_)));

        // Legacy pre-user_id server falls back to --user-id, then family_id, then fallback.
        assert_eq!(
            resolve_login_user_id(None, Some("usr_flag"), Some("fam_1"), "acct_fallback").unwrap(),
            "usr_flag"
        );
        assert_eq!(
            resolve_login_user_id(None, None, Some("fam_1"), "acct_fallback").unwrap(),
            "fam_1"
        );
        assert_eq!(
            resolve_login_user_id(None, None, None, "acct_fallback").unwrap(),
            "acct_fallback"
        );
    }

    #[test]
    fn locked_account_same_user_unlocks_seamlessly_and_different_user_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let instance = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let alice_key = AccountKey::new(instance.clone(), "usr_alice").unwrap();

        // Seed a locked Alice account with durable Pending Changes and Available Offline marks.
        {
            let storage = AccountStorage::open(&roots, &alice_key).unwrap();
            outpost_drive_core::storage::test_support::set_available_offline_mark(
                &storage,
                &AvailableOfflineMark {
                    item_id: "itm_notes".to_string(),
                    marked_at: 100,
                    recursive: true,
                    synced_write_etag: None,
                    synced_content_sha256: None,
                },
            )
            .unwrap();
            outpost_drive_core::storage::test_support::upsert_pending_change(
                &storage,
                &PendingChangeRecord {
                    id: "pch_alice_1".to_string(),
                    item_id: Some("itm_notes".to_string()),
                    op: "edit".to_string(),
                    local_path: Some("Notes/plan.md".to_string()),
                    created_at: 100,
                    state: "queued".to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
            outpost_drive_core::storage::test_support::mark_locked(
                &storage,
                Some("sign_out_others"),
            )
            .unwrap();
        }

        // Pre-OAuth check WITHOUT --user-id allows OAuth to proceed for the same Instance
        // so capabilities.user_id can verify identity.
        check_existing_accounts_before_oauth(&roots, &instance, None).unwrap();

        // Pre-OAuth check WITH wrong explicit --user-id refuses immediately.
        let wrong_flag = check_existing_accounts_before_oauth(&roots, &instance, Some("usr_bob"));
        assert!(matches!(wrong_flag, Err(CliError::BlockedByGuard(_))));

        // Cross-user sign-in (Bob signs in via OAuth, capabilities.user_id == "usr_bob")
        // MUST refuse to unlock or wipe Alice's locked Pending Changes!
        let bob_uid =
            resolve_login_user_id(Some("usr_bob"), None, Some("fam_bob"), "acct_fb").unwrap();
        let cross_user = check_existing_accounts_after_oauth(&roots, &instance, &bob_uid);
        assert!(
            matches!(cross_user, Err(CliError::BlockedByGuard(_))),
            "cross-user login must refuse to unlock Alice's locked Pending Changes"
        );
        // Verify Alice's locked storage is completely untouched.
        {
            let storage = AccountStorage::open(&roots, &alice_key).unwrap();
            assert!(storage.lock_status().unwrap().locked);
            assert_eq!(storage.list_pending_changes().unwrap().len(), 1);
            assert_eq!(storage.list_available_offline_marks().unwrap().len(), 1);
        }

        // Same-user sign-in (Alice signs in WITHOUT --user-id, capabilities.user_id == "usr_alice")
        // seamlessly unlocks her locked account and preserves Pending Changes & Available Offline marks!
        let alice_uid =
            resolve_login_user_id(Some("usr_alice"), None, Some("fam_alice_new"), "acct_fb")
                .unwrap();
        assert_eq!(alice_uid, "usr_alice");
        check_existing_accounts_after_oauth(&roots, &instance, &alice_uid).unwrap();

        let keystore = TestNoopKeystore;
        let recon = reconcile_accounts_on_sign_in(&roots, &keystore, &alice_key).unwrap();
        assert!(recon.unlocked_same_user);
        let unlocked = AccountStorage::open(&roots, &alice_key).unwrap();
        assert!(!unlocked.lock_status().unwrap().locked);
        assert_eq!(unlocked.list_pending_changes().unwrap().len(), 1);
        assert_eq!(unlocked.list_available_offline_marks().unwrap().len(), 1);
    }

    fn seed_stopped_daemon_account(
        tmp: &Path,
        passphrase: &str,
        locked: bool,
        with_missing_payload: bool,
    ) -> (PathBuf, PathBuf, StorageRoots, AccountKey, PathBuf) {
        use outpost_drive_core::keystore::{
            open_keystore, passphrase_secret, FileKeySource, KeystorePolicy, SecretString,
        };
        use outpost_drive_core::storage::{ConflictRecord, RemoteDriveItem};
        use std::fs;

        let roots = StorageRoots::from_xdg_dirs(tmp.join("cache"), tmp.join("data"));
        let config_path = tmp.join("config").join("outpost-drive").join("config.toml");
        let socket_path = tmp.join("runtime").join("outpost-drive").join("ipc.sock");
        let mountpoint = tmp.join("Outpost Drive");
        let keystore_path = roots.data_root.join("credentials.enc");
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        fs::create_dir_all(socket_path.parent().unwrap()).unwrap();
        fs::create_dir_all(&mountpoint).unwrap();

        let instance_url = InstanceUrl::parse("http://127.0.0.1:9").unwrap();
        let account_key = AccountKey::new(instance_url.clone(), "usr_stopped").unwrap();

        let raw_cfg = format!(
            r#"
instance_url = "{instance_url}"
user_id = "usr_stopped"
mountpoint = "{}"
allow_file_keystore = true
keystore_path = "{}"

[tray]
mode = "never"

[cache]
cap = {{ Percent = 15 }}
"#,
            mountpoint.display(),
            keystore_path.display()
        );
        fs::write(&config_path, raw_cfg).unwrap();

        if !locked {
            let ks = open_keystore(KeystorePolicy::AllowFileKeystore {
                path: keystore_path.clone(),
                key_source: FileKeySource::Passphrase(passphrase_secret(passphrase.to_string())),
            })
            .unwrap();
            ks.save(
                &account_key,
                &StoredCredentials {
                    instance_url,
                    user_id: "usr_stopped".to_string(),
                    access_token: SecretString::new("tok_access"),
                    refresh_token: Some(SecretString::new("tok_refresh")),
                    expires_at_unix: 9_999_999_999,
                    family_id: Some("fam_1".to_string()),
                    scope: "drive:rw".to_string(),
                    pending_refresh_attempt_id: None,
                },
            )
            .unwrap();
        }

        let storage = AccountStorage::open(&roots, &account_key).unwrap();
        outpost_drive_core::storage::test_support::replace_remote_tree(
            &storage,
            &[
                RemoteDriveItem {
                    id: "fld_notes".to_string(),
                    parent_id: String::new(),
                    name: "Notes".to_string(),
                    kind: "folder".to_string(),
                    size_bytes: 0,
                    modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                    path: "Notes".to_string(),
                    mime_type: None,
                    write_etag: Some("etag_notes".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                },
                RemoteDriveItem {
                    id: "drv_1".to_string(),
                    parent_id: "fld_notes".to_string(),
                    name: "notes.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 21,
                    modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                    path: "Notes/notes.md".to_string(),
                    mime_type: Some("text/markdown".to_string()),
                    write_etag: Some("etag_1".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                },
            ],
            1,
        )
        .unwrap();
        outpost_drive_core::storage::test_support::set_available_offline_mark(
            &storage,
            &AvailableOfflineMark {
                item_id: "drv_1".to_string(),
                marked_at: 100,
                recursive: false,
                synced_write_etag: None,
                synced_content_sha256: None,
            },
        )
        .unwrap();

        if !with_missing_payload {
            let staged_file = storage.paths().staged_file_path("pch_1.bin").unwrap();
            fs::write(&staged_file, b"unsaved offline draft").unwrap();
        }
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "pch_1".to_string(),
                item_id: Some("drv_1".to_string()),
                op: "edit".to_string(),
                local_path: Some("Notes/notes.md".to_string()),
                payload_path: Some("staged/pch_1.bin".to_string()),
                state: "queued".to_string(),
                created_at: 100,
                ..Default::default()
            },
        )
        .unwrap();

        let conflict_local = storage.paths().staged_file_path("cnf_local.bin").unwrap();
        fs::write(&conflict_local, b"my conflict version").unwrap();
        let conflict_server = storage
            .paths()
            .conflict_file_path("cnf_server.bin")
            .unwrap();
        fs::write(&conflict_server, b"server conflict version").unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_2".to_string(),
                local_path: "Docs/spec.txt".to_string(),
                local_copy_path: Some("staged/cnf_local.bin".to_string()),
                server_copy_path: Some("conflicts/cnf_server.bin".to_string()),
                reason: "version_conflict".to_string(),
                created_at: 101,
                ..ConflictRecord::default()
            },
        )
        .unwrap();

        if locked {
            outpost_drive_core::storage::test_support::mark_locked(
                &storage,
                Some("password_changed"),
            )
            .unwrap();
        }

        (config_path, socket_path, roots, account_key, keystore_path)
    }

    #[tokio::test]
    async fn stopped_daemon_logout_refuses_without_flags_when_unsaved_work_exists() {
        let tmp = tempfile::tempdir().unwrap();
        let pass = "stopped-logout-pass";
        let (config_path, socket_path, roots, account_key, _ks_path) =
            seed_stopped_daemon_account(tmp.path(), pass, false, false);

        let args = LogoutArgs {
            export_unsaved: None,
            discard: false,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let err = execute_stopped_daemon_logout(
            &args,
            &config_path,
            &socket_path,
            &roots,
            None,
            Some(zeroize::Zeroizing::new(pass.to_string())),
            true,
        )
        .await
        .expect_err("no-flag stopped-daemon logout must refuse when unsaved work exists");
        assert!(matches!(err, CliError::BlockedByGuard(_)));
        assert_eq!(
            err.exit_code_u8(),
            crate::error::exit_codes::BLOCKED_BY_GUARD
        );

        // Account storage and config must remain completely untouched.
        let paths = roots.account_paths(&account_key);
        assert!(paths.data_dir.exists());
        let cfg = DriveAppConfig::load_or_default(&config_path).unwrap();
        assert_eq!(cfg.user_id.as_deref(), Some("usr_stopped"));
        assert_eq!(cfg.tray.mode, outpost_drive_ipc::TrayModeName::Never);
    }

    #[tokio::test]
    async fn stopped_daemon_logout_export_unsaved_fails_closed_then_exports_0700_0600_and_wipes() {
        use std::fs;

        // 1. Missing staged payload MUST fail closed BEFORE wiping storage or config.
        let tmp_fail = tempfile::tempdir().unwrap();
        let pass = "stopped-export-pass";
        let (cfg_fail, sock_fail, roots_fail, key_fail, _) =
            seed_stopped_daemon_account(tmp_fail.path(), pass, false, true);
        let export_fail = tmp_fail.path().join("backup-fail");
        let args = LogoutArgs {
            export_unsaved: Some(export_fail.display().to_string()),
            discard: false,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let err = execute_stopped_daemon_logout(
            &args,
            &cfg_fail,
            &sock_fail,
            &roots_fail,
            Some(export_fail),
            Some(zeroize::Zeroizing::new(pass.to_string())),
            true,
        )
        .await
        .expect_err("missing staged payload must abort stopped-daemon logout");
        assert!(roots_fail.account_paths(&key_fail).data_dir.exists());
        assert_eq!(
            DriveAppConfig::load_or_default(&cfg_fail)
                .unwrap()
                .user_id
                .as_deref(),
            Some("usr_stopped")
        );
        drop(err);

        // 2. Complete unsaved work exports cleanly with 0700 dirs / 0600 files, wipes local
        //    storage + keystore entry, and clears account identity while preserving [tray].
        let tmp = tempfile::tempdir().unwrap();
        let (config_path, socket_path, roots, account_key, ks_path) =
            seed_stopped_daemon_account(tmp.path(), pass, false, false);
        let export_dir = tmp.path().join("Outpost Drive (Unsaved Backup)");
        let args = LogoutArgs {
            export_unsaved: Some(export_dir.display().to_string()),
            discard: false,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let result = execute_stopped_daemon_logout(
            &args,
            &config_path,
            &socket_path,
            &roots,
            Some(export_dir.clone()),
            Some(zeroize::Zeroizing::new(pass.to_string())),
            true,
        )
        .await
        .unwrap();
        assert!(result.signed_out);
        assert!(result.unmounted);
        assert_eq!(result.exported_files, 3);
        assert_eq!(result.discarded_pending_changes, 0);
        assert_eq!(result.discarded_conflicts, 0);
        assert_eq!(
            result.exported_dir.as_deref(),
            Some(export_dir.display().to_string().as_str())
        );

        assert_eq!(
            fs::read(export_dir.join("Notes/notes.md")).unwrap(),
            b"unsaved offline draft"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec.txt")).unwrap(),
            b"my conflict version"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec (Server Copy).txt")).unwrap(),
            b"server conflict version"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&export_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(export_dir.join("Notes/notes.md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        let paths = roots.account_paths(&account_key);
        assert!(!paths.data_dir.exists());
        assert!(!paths.cache_dir.exists());

        let reloaded_cfg = DriveAppConfig::load_or_default(&config_path).unwrap();
        assert!(reloaded_cfg.instance_url.is_none());
        assert!(reloaded_cfg.user_id.is_none());
        assert_eq!(
            reloaded_cfg.tray.mode,
            outpost_drive_ipc::TrayModeName::Never
        );
        assert!(reloaded_cfg.allow_file_keystore);

        // Credentials removed from keystore.
        let ks = outpost_drive_core::keystore::open_keystore(
            outpost_drive_core::keystore::KeystorePolicy::AllowFileKeystore {
                path: ks_path,
                key_source: outpost_drive_core::keystore::FileKeySource::Passphrase(
                    outpost_drive_core::keystore::passphrase_secret(pass.to_string()),
                ),
            },
        )
        .unwrap();
        assert!(ks.load(&account_key).unwrap().is_none());
    }

    #[tokio::test]
    async fn stopped_daemon_logout_discard_wipes_unsaved_work_and_preserves_tray_config() {
        let tmp = tempfile::tempdir().unwrap();
        let pass = "stopped-discard-pass";
        let (config_path, socket_path, roots, account_key, _ks_path) =
            seed_stopped_daemon_account(tmp.path(), pass, false, false);

        let args = LogoutArgs {
            export_unsaved: None,
            discard: true,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let result = execute_stopped_daemon_logout(
            &args,
            &config_path,
            &socket_path,
            &roots,
            None,
            Some(zeroize::Zeroizing::new(pass.to_string())),
            true,
        )
        .await
        .unwrap();

        assert!(result.signed_out);
        assert!(result.exported_dir.is_none());
        assert_eq!(result.exported_files, 0);
        assert_eq!(result.discarded_pending_changes, 1);
        assert_eq!(result.discarded_conflicts, 1);

        let paths = roots.account_paths(&account_key);
        assert!(!paths.data_dir.exists());
        assert!(!paths.cache_dir.exists());

        let reloaded_cfg = DriveAppConfig::load_or_default(&config_path).unwrap();
        assert!(reloaded_cfg.instance_url.is_none());
        assert!(reloaded_cfg.user_id.is_none());
        assert_eq!(
            reloaded_cfg.tray.mode,
            outpost_drive_ipc::TrayModeName::Never
        );
    }

    #[tokio::test]
    async fn stopped_daemon_logout_locked_account_refuses_exports_and_discards_without_keystore() {
        use std::fs;

        // 1. Locked account with unsaved work: no-flag logout refuses, then --export-unsaved
        //    exports without requiring keystore credentials and wipes cleanly.
        let tmp = tempfile::tempdir().unwrap();
        let (config_path, socket_path, roots, account_key, _) =
            seed_stopped_daemon_account(tmp.path(), "unused", true, false);

        let no_flags = LogoutArgs {
            export_unsaved: None,
            discard: false,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let err = execute_stopped_daemon_logout(
            &no_flags,
            &config_path,
            &socket_path,
            &roots,
            None,
            None,
            true,
        )
        .await
        .expect_err("locked account with unsaved work must refuse no-flag logout");
        assert!(matches!(err, CliError::BlockedByGuard(_)));

        let export_dir = tmp.path().join("locked-export");
        let export_args = LogoutArgs {
            export_unsaved: Some(export_dir.display().to_string()),
            discard: false,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let exported = execute_stopped_daemon_logout(
            &export_args,
            &config_path,
            &socket_path,
            &roots,
            Some(export_dir.clone()),
            None,
            true,
        )
        .await
        .unwrap();
        assert!(exported.signed_out);
        assert!(!exported.token_revoked);
        assert_eq!(exported.exported_files, 3);
        assert_eq!(
            fs::read(export_dir.join("Notes/notes.md")).unwrap(),
            b"unsaved offline draft"
        );
        assert!(!roots.account_paths(&account_key).data_dir.exists());
        assert_eq!(
            DriveAppConfig::load_or_default(&config_path)
                .unwrap()
                .tray
                .mode,
            outpost_drive_ipc::TrayModeName::Never
        );

        // 2. Locked account with --discard succeeds without keystore credentials.
        let tmp2 = tempfile::tempdir().unwrap();
        let (cfg2, sock2, roots2, key2, _) =
            seed_stopped_daemon_account(tmp2.path(), "unused", true, false);
        let discard_args = LogoutArgs {
            export_unsaved: None,
            discard: true,
            passphrase_stdin: false,
            passphrase_env: None,
        };
        let discarded =
            execute_stopped_daemon_logout(&discard_args, &cfg2, &sock2, &roots2, None, None, true)
                .await
                .unwrap();
        assert!(discarded.signed_out);
        assert!(!discarded.token_revoked);
        assert_eq!(discarded.discarded_pending_changes, 1);
        assert_eq!(discarded.discarded_conflicts, 1);
        assert!(!roots2.account_paths(&key2).data_dir.exists());
    }

    #[test]
    fn stopped_daemon_status_cache_and_offline_list_use_shared_summaries_readonly() {
        use std::fs;

        let tmp = tempfile::tempdir().unwrap();
        let (config_path, _socket_path, roots, key, _) =
            seed_stopped_daemon_account(tmp.path(), "unused", false, false);

        // Point ca_cert_path to a nonexistent file AND plant in-progress `.tmp` files
        // in both blocks_dir and offline_dir to verify read-only stopped commands never
        // sweep `.tmp` files and never require an HTTP client or CA certificate.
        TomlRuntimeConfigStore::new(&config_path)
            .update(&mut |c| {
                c.ca_cert_path = Some(tmp.path().join("missing-ca-cert.pem"));
                Ok(())
            })
            .unwrap();
        let paths = roots.account_paths(&key);
        fs::create_dir_all(&paths.blocks_dir).unwrap();
        fs::create_dir_all(&paths.offline_dir).unwrap();
        let block_tmp = paths.blocks_dir.join(".drv_1-0.tmp");
        let offline_tmp = paths.offline_dir.join(".drv_1.tmp");
        fs::write(&block_tmp, b"in-flight block download").unwrap();
        fs::write(&offline_tmp, b"in-flight offline download").unwrap();

        let status = build_offline_daemon_status_with_roots(&config_path, &roots).unwrap();
        assert_eq!(status.sync.state, "stopped");
        assert_eq!(status.sync.pending_changes_count, 1);
        assert_eq!(status.sync.conflicts_count, 1);
        let cache = status
            .cache
            .expect("stopped status should include cache summary");
        assert_eq!(cache.offline_items_count, 1);
        assert_eq!(
            cache.configured_cap,
            Some(CacheCapSpec::Percent { percent: 15 })
        );

        let offline = build_local_offline_list(&config_path, &roots).unwrap();
        assert_eq!(offline.items.len(), 1);
        assert_eq!(offline.items[0].rel_path, "Notes/notes.md");

        // In-progress `.tmp` files MUST remain completely untouched!
        assert!(
            block_tmp.is_file(),
            "read-only stopped commands must not sweep blocks_dir .tmp files"
        );
        assert!(
            offline_tmp.is_file(),
            "read-only stopped commands must not sweep offline_dir .tmp files"
        );

        // Local-only cache limit also works without a valid CA cert.
        let storage = AccountStorage::open(&roots, &key).unwrap();
        let updated = ContentCache::set_cap_local_without_http(
            &storage,
            outpost_drive_core::content::AutoCacheCap::Percent(10),
        )
        .unwrap();
        assert_eq!(
            updated.configured_cap,
            outpost_drive_core::content::AutoCacheCap::Percent(10)
        );
    }

    #[test]
    fn stopped_daemon_offline_list_refuses_locked_account() {
        let tmp = tempfile::tempdir().unwrap();
        let (config_path, _socket_path, roots, _key, _) =
            seed_stopped_daemon_account(tmp.path(), "unused", true, false);

        let err = build_local_offline_list(&config_path, &roots)
            .expect_err("stopped offline list must refuse locked account");
        assert_eq!(err.code(), "account_locked");
        assert_eq!(err.exit_code_u8(), crate::error::exit_codes::AUTH_REQUIRED);
    }
}
