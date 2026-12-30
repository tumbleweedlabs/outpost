//! OS-neutral fail-closed manual sign-out helpers: lexical path normalization,
//! symlink-safe `0700` directory / `0600` file backup export validation, unique-filename
//! copy export, bounded OAuth token revocation, and local storage wipe preserving
//! unrelated host-only configuration sections (Spec #1629 / Ticket #1638 / ADR-0039).
//!
//! Uses only standard library Unix permission extensions (`#[cfg(unix)]
//! std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt}`) with zero
//! `rustix` dependency; Windows ACL hardening is tracked as Wave 3 follow-up.
//!
//! Note on stdlib filesystem boundaries: without `rustix` (`openat`/`O_NOFOLLOW`) or
//! `unsafe`, parent-directory rename swaps by a local attacker concurrent with path
//! traversal cannot be eliminated purely in Rust stdlib; we mitigate within stdlib by
//! creating new directories atomically with `DirBuilder::mode(0o700)`, tightening
//! existing directories to `0700` (failing closed on `EPERM`, e.g. shared `/tmp`),
//! checking `symlink_metadata` at every segment, opening destination files with
//! `O_CREAT | O_EXCL` + `mode(0o600)`, setting `0600` via `File::set_permissions` on
//! the open file descriptor, and `sync_all()`ing both files and destination directories.

use std::collections::HashSet;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use outpost_drive_core::auth::revoke_token as core_revoke_token;
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::CredentialStore;
use outpost_drive_core::offline::CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT;
use outpost_drive_core::storage::{
    AccountStorage, AccountStoragePaths, ConflictRecord, StorageRoots, UnsavedWorkSummary,
};
use zeroize::Zeroizing;

use crate::config::RuntimeConfigStore;
use crate::error::{Result, RuntimeError};
use crate::ports::{BoxFuture, InstanceSession};

/// Bounded network timeout for `POST /api/v1/oauth/revoke` during sign-out.
pub const LOGOUT_REVOKE_TIMEOUT: Duration = Duration::from_secs(15);

const MAX_EXPORT_NAME_COLLISIONS: usize = 10_000;
const MAX_FILENAME_BYTES: usize = 255;

/// Async token-revocation seam used by [`revoke_and_wipe_account`] so both the
/// running runtime (`InstanceSession`), stopped-daemon CLI (`DriveHttpClient`),
/// and pure-Rust tests share one sign-out wipe path.
pub trait TokenRevoker: Send + Sync {
    /// Revokes an OAuth token family (`POST /api/v1/oauth/revoke`).
    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>>;
}

impl TokenRevoker for DriveHttpClient {
    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { Ok(core_revoke_token(self, token).await?) })
    }
}

/// Adapts an [`InstanceSession`] into a [`TokenRevoker`].
pub struct SessionTokenRevoker {
    session: Arc<dyn InstanceSession>,
}

impl SessionTokenRevoker {
    /// Wraps `session` as a [`TokenRevoker`].
    pub fn new(session: Arc<dyn InstanceSession>) -> Self {
        Self { session }
    }
}

impl TokenRevoker for SessionTokenRevoker {
    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>> {
        self.session.revoke_token(token)
    }
}

/// Normalizes `.` and `..` segments lexically without touching the filesystem.
pub fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !path.is_absolute() {
                    out.push("..");
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

/// Computes canonical unsaved-work counts and sorted fingerprint from `storage`.
pub fn unsaved_work_summary(storage: &AccountStorage) -> Result<UnsavedWorkSummary> {
    Ok(storage.unsaved_work_summary()?)
}

/// Validates that `export_dir` is an absolute, non-symlink path outside the Drive
/// mountpoint and outside both Outpost Drive cache and durable storage roots (so a
/// backup can never be wiped alongside the account or written back into the mount).
pub fn validate_export_dir(
    export_dir: &Path,
    mountpoint: Option<&Path>,
    roots: &StorageRoots,
    account_paths: &AccountStoragePaths,
) -> Result<PathBuf> {
    if !export_dir.is_absolute() {
        return Err(RuntimeError::InvalidArgument(format!(
            "export backup path must be absolute: {}",
            export_dir.display()
        )));
    }

    let normalized = normalize_lexical_path(export_dir);

    if let Ok(meta) = fs::symlink_metadata(&normalized) {
        if meta.file_type().is_symlink() {
            return Err(RuntimeError::InvalidArgument(format!(
                "export backup path must not be a symlink: {}",
                normalized.display()
            )));
        }
        if !meta.is_dir() {
            return Err(RuntimeError::InvalidArgument(format!(
                "export backup path exists and is not a directory: {}",
                normalized.display()
            )));
        }
    }

    let resolved = resolve_with_canonical_ancestor(&normalized);

    let mut forbidden: Vec<(&str, PathBuf)> = vec![
        ("Outpost Drive data directory", roots.data_root.clone()),
        ("Outpost Drive cache directory", roots.cache_root.clone()),
        ("account durable directory", account_paths.data_dir.clone()),
        ("account cache directory", account_paths.cache_dir.clone()),
    ];
    if let Some(mp) = mountpoint {
        forbidden.push(("Outpost Drive mountpoint", mp.to_path_buf()));
    }

    for (label, base) in forbidden {
        let norm_base = normalize_lexical_path(&base);
        let res_base = resolve_with_canonical_ancestor(&norm_base);
        if normalized.starts_with(&norm_base) || resolved.starts_with(&res_base) {
            return Err(RuntimeError::InvalidArgument(format!(
                "export backup path {} must not be inside or equal to the {label} ({})",
                normalized.display(),
                base.display()
            )));
        }
    }

    Ok(normalized)
}

fn resolve_with_canonical_ancestor(path: &Path) -> PathBuf {
    let mut tail = Vec::new();
    let mut cur = path;
    loop {
        if cur.exists() {
            if let Ok(canon) = fs::canonicalize(cur) {
                let mut out = canon;
                for seg in tail.into_iter().rev() {
                    out.push(seg);
                }
                return out;
            }
            break;
        }
        match (cur.file_name(), cur.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                cur = parent;
            }
            _ => break,
        }
    }
    normalize_lexical_path(path)
}

/// Exports every staged unsent `Pending Change` payload and unresolved conflict's
/// local copy (and staged server copy when present) into `export_dir`.
///
/// Fails closed (returning `Err` so sign-out aborts BEFORE wiping) if any expected
/// payload or conflict copy is missing, unreadable, traverses symlinks, cannot be
/// secured to `0700` dirs / `0600` files on Unix, or cannot be written and `sync_all()`d.
pub fn export_unsaved_copies(
    storage: &AccountStorage,
    mountpoint: Option<&Path>,
    export_dir: &Path,
) -> Result<usize> {
    let mut dirs_to_sync: HashSet<PathBuf> = HashSet::new();
    ensure_real_directory(export_dir, &mut dirs_to_sync)?;

    let mut exported = 0usize;
    let mut exported_pending_ids = HashSet::new();

    for pending in storage.list_pending_changes()? {
        if let Some(ref rel_payload) = pending.payload_path {
            let src = storage.paths().resolve_durable_relative_path(rel_payload)?;
            if !src.is_file() {
                return Err(RuntimeError::Config(format!(
                    "cannot export Pending Change {}: staged payload missing at {}",
                    pending.id,
                    src.display()
                )));
            }
            let target_rel = sanitize_relative_export_path(
                pending
                    .local_path
                    .as_deref()
                    .or(pending.name.as_deref())
                    .unwrap_or(&pending.id),
                &format!("pending-{}", pending.id),
            );
            let dest = copy_file_unique_0600(export_dir, &target_rel, &src, &mut dirs_to_sync)?;
            if let Some(parent) = dest.parent() {
                dirs_to_sync.insert(parent.to_path_buf());
            }
            exported += 1;
            exported_pending_ids.insert(pending.id.clone());
        } else if matches!(pending.op.as_str(), "create_file" | "edit") {
            return Err(RuntimeError::Config(format!(
                "cannot export Pending Change {} ({}): missing staged payload path",
                pending.id, pending.op
            )));
        } else if pending.op == "create_folder" {
            if let Some(ref lp) = pending.local_path {
                let target_rel =
                    sanitize_relative_export_path(lp, &format!("folder-{}", pending.id));
                let created = ensure_real_subdir(export_dir, &target_rel, &mut dirs_to_sync)?;
                dirs_to_sync.insert(created);
            }
        }
    }

    for conflict in storage.list_conflicts()? {
        let already_exported_via_pending = conflict
            .pending_change_id
            .as_ref()
            .is_some_and(|id| exported_pending_ids.contains(id));

        if !already_exported_via_pending
            && conflict.reason != CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT
        {
            let local_src = resolve_conflict_local_source(storage, mountpoint, &conflict)?;
            let target_rel = sanitize_relative_export_path(
                &conflict.local_path,
                &format!("conflict-{}", conflict.id),
            );
            let dest =
                copy_file_unique_0600(export_dir, &target_rel, &local_src, &mut dirs_to_sync)?;
            if let Some(parent) = dest.parent() {
                dirs_to_sync.insert(parent.to_path_buf());
            }
            exported += 1;
        }

        if let Some(ref server_rel) = conflict.server_copy_path {
            let src = storage.paths().resolve_durable_relative_path(server_rel)?;
            if !src.is_file() {
                return Err(RuntimeError::Config(format!(
                    "cannot export conflict {} ({}): staged server copy missing at {}",
                    conflict.id,
                    conflict.local_path,
                    src.display()
                )));
            }
            let base_rel = sanitize_relative_export_path(
                &conflict.local_path,
                &format!("conflict-{}", conflict.id),
            );
            let server_rel_out = append_filename_tag(&base_rel, " (Server Copy)");
            let dest = copy_file_unique_0600(export_dir, &server_rel_out, &src, &mut dirs_to_sync)?;
            if let Some(parent) = dest.parent() {
                dirs_to_sync.insert(parent.to_path_buf());
            }
            exported += 1;
        }
    }

    sync_directories(&dirs_to_sync)?;

    Ok(exported)
}

fn resolve_conflict_local_source(
    storage: &AccountStorage,
    mountpoint: Option<&Path>,
    conflict: &ConflictRecord,
) -> Result<PathBuf> {
    // When an explicit durable local_copy_path is recorded, fail closed if it is
    // missing or invalid rather than silently exporting a potentially different copy.
    if let Some(ref rel) = conflict.local_copy_path {
        let p = storage.paths().resolve_durable_relative_path(rel)?;
        if p.is_file() {
            return Ok(p);
        }
        return Err(RuntimeError::Config(format!(
            "cannot export conflict {} ({}): staged local copy missing at {}",
            conflict.id,
            conflict.local_path,
            p.display()
        )));
    }

    if let Ok(offline_path) = storage.paths().offline_file_path(&conflict.item_id) {
        if offline_path.is_file() {
            return Ok(offline_path);
        }
    }

    if let Some(mp) = mountpoint {
        let safe_rel = sanitize_strict_relative_path(&conflict.local_path);
        if !safe_rel.as_os_str().is_empty() {
            let candidate = mp.join(&safe_rel);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }

    Err(RuntimeError::Config(format!(
        "cannot export conflict {} ({}): local copy is missing or unreadable",
        conflict.id, conflict.local_path
    )))
}

/// Strips non-normal components (`..`, `/`, prefixes) strictly so joining with a base
/// path can never escape the base directory. Returns an empty path if none remain.
fn sanitize_strict_relative_path(raw: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in Path::new(raw).components() {
        if let Component::Normal(seg) = comp {
            let s = seg.to_string_lossy();
            if !s.is_empty() && s != "." && s != ".." {
                out.push(seg);
            }
        }
    }
    out
}

fn sanitize_relative_export_path(raw: &str, fallback_name: &str) -> PathBuf {
    let mut out = sanitize_strict_relative_path(raw);
    if out.as_os_str().is_empty() {
        out.push(fallback_name);
    }
    out
}

/// Truncates `s` on a valid UTF-8 character boundary so `result.len() <= max_bytes`.
fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Appends `tag` before the file extension while keeping the final filename within
/// [`MAX_FILENAME_BYTES`] (255 bytes) on a valid UTF-8 character boundary so long
/// filenames never fail with `ENAMETOOLONG`.
fn append_filename_tag(rel: &Path, tag: &str) -> PathBuf {
    let parent = rel.parent().unwrap_or_else(|| Path::new(""));
    let stem = rel
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "file".to_string());
    let ext = rel
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .filter(|e| !e.is_empty());

    let file_name = match ext {
        Some(ext_str) => {
            // Preserve extension if it leaves room for at least 1 stem byte + tag + '.'.
            let suffix = format!("{tag}.{ext_str}");
            if suffix.len() < MAX_FILENAME_BYTES {
                let max_stem = MAX_FILENAME_BYTES - suffix.len();
                let trimmed_stem = truncate_utf8_bytes(&stem, max_stem);
                if trimmed_stem.is_empty() {
                    format!("f{suffix}")
                } else {
                    format!("{trimmed_stem}{suffix}")
                }
            } else {
                // Pathologically long extension: keep tag and truncate combined stem+ext.
                let combined = format!("{stem}.{ext_str}");
                let max_prefix = MAX_FILENAME_BYTES.saturating_sub(tag.len());
                let trimmed = truncate_utf8_bytes(&combined, max_prefix);
                format!("{trimmed}{tag}")
            }
        }
        None => {
            let max_stem = MAX_FILENAME_BYTES.saturating_sub(tag.len());
            let trimmed_stem = truncate_utf8_bytes(&stem, max_stem);
            if trimmed_stem.is_empty() {
                truncate_utf8_bytes(tag, MAX_FILENAME_BYTES).to_string()
            } else {
                format!("{trimmed_stem}{tag}")
            }
        }
    };

    parent.join(file_name)
}

fn create_private_dir(path: &Path, dirs_to_sync: &mut HashSet<PathBuf>) -> Result<()> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|source| RuntimeError::Io {
        path: Some(path.to_path_buf()),
        source,
    })?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            dirs_to_sync.insert(parent.to_path_buf());
        }
    }
    Ok(())
}

/// Tightens an existing non-symlink directory to mode `0700` on Unix if any group or
/// other permission bits are set, failing closed on error (for example `EPERM` when
/// targeting a shared system directory like `/tmp`).
fn tighten_existing_dir_permissions(dir: &Path, meta: &fs::Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if (mode & 0o077) != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|source| {
                RuntimeError::Io {
                    path: Some(dir.to_path_buf()),
                    source,
                }
            })?;
        }
    }
    #[cfg(not(unix))]
    let _ = (dir, meta);
    Ok(())
}

/// Ensures `dir` exists as a real (non-symlink) `0700` directory. Creates any missing
/// directory components with `DirBuilder::mode(0o700)` on Unix, tightens an existing
/// overly permissive directory to `0700` (failing closed on `EPERM`), and refuses to
/// traverse symlinks.
fn ensure_real_directory(dir: &Path, dirs_to_sync: &mut HashSet<PathBuf>) -> Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(RuntimeError::InvalidArgument(format!(
                    "refusing to write through symlink directory {}",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(RuntimeError::InvalidArgument(format!(
                    "path exists and is not a directory: {}",
                    dir.display()
                )));
            }
            tighten_existing_dir_permissions(dir, &meta)?;
            return Ok(());
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(source) => {
            return Err(RuntimeError::Io {
                path: Some(dir.to_path_buf()),
                source,
            });
        }
    }

    // Collect missing tail segments down to the deepest existing ancestor so every
    // newly created directory gets mode 0700 and never traverses a symlinked target.
    let mut missing = Vec::new();
    let mut ancestor = dir;
    while !ancestor.exists() {
        let Some(name) = ancestor.file_name() else {
            break;
        };
        let Some(parent) = ancestor.parent() else {
            break;
        };
        missing.push(name.to_os_string());
        ancestor = parent;
    }

    let mut current = ancestor.to_path_buf();
    for seg in missing.into_iter().rev() {
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(RuntimeError::InvalidArgument(format!(
                        "refusing to write through symlink directory {}",
                        current.display()
                    )));
                }
                if !meta.is_dir() {
                    return Err(RuntimeError::InvalidArgument(format!(
                        "path exists and is not a directory: {}",
                        current.display()
                    )));
                }
                tighten_existing_dir_permissions(&current, &meta)?;
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                create_private_dir(&current, dirs_to_sync)?;
            }
            Err(source) => {
                return Err(RuntimeError::Io {
                    path: Some(current),
                    source,
                });
            }
        }
    }

    Ok(())
}

/// Creates each component of `rel_dir` under `base_dir`, refusing to traverse or
/// create files through any symlinked subdirectory, creating new subdirectories with
/// `DirBuilder::mode(0o700)`, and tightening existing subdirectories to `0700`.
fn ensure_real_subdir(
    base_dir: &Path,
    rel_dir: &Path,
    dirs_to_sync: &mut HashSet<PathBuf>,
) -> Result<PathBuf> {
    let mut current = base_dir.to_path_buf();
    for comp in rel_dir.components() {
        let Component::Normal(seg) = comp else {
            continue;
        };
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(RuntimeError::InvalidArgument(format!(
                        "refusing to export through symlink {}",
                        current.display()
                    )));
                }
                if !meta.is_dir() {
                    return Err(RuntimeError::Config(format!(
                        "export parent path is not a directory: {}",
                        current.display()
                    )));
                }
                tighten_existing_dir_permissions(&current, &meta)?;
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                create_private_dir(&current, dirs_to_sync)?;
            }
            Err(source) => {
                return Err(RuntimeError::Io {
                    path: Some(current),
                    source,
                });
            }
        }
    }
    Ok(current)
}

fn copy_file_unique_0600(
    export_dir: &Path,
    rel_target: &Path,
    src: &Path,
    dirs_to_sync: &mut HashSet<PathBuf>,
) -> Result<PathBuf> {
    if let Some(parent_rel) = rel_target.parent() {
        if !parent_rel.as_os_str().is_empty() {
            ensure_real_subdir(export_dir, parent_rel, dirs_to_sync)?;
        }
    }

    let mut chosen: Option<(PathBuf, File)> = None;
    for attempt in 1..=MAX_EXPORT_NAME_COLLISIONS {
        let candidate_rel = if attempt == 1 {
            append_filename_tag(rel_target, "")
        } else {
            append_filename_tag(rel_target, &format!(" ({attempt})"))
        };
        let candidate = export_dir.join(&candidate_rel);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        match opts.open(&candidate) {
            Ok(file) => {
                chosen = Some((candidate, file));
                break;
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(source) => {
                return Err(RuntimeError::Io {
                    path: Some(candidate),
                    source,
                });
            }
        }
    }

    let (dest, mut writer) = chosen.ok_or_else(|| {
        RuntimeError::Config(format!(
            "failed to find unused backup filename for {} after {MAX_EXPORT_NAME_COLLISIONS} attempts",
            rel_target.display()
        ))
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        writer
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|source| {
                let _ = fs::remove_file(&dest);
                RuntimeError::Io {
                    path: Some(dest.clone()),
                    source,
                }
            })?;
    }

    let copy_res = (|| -> io::Result<()> {
        let mut reader = File::open(src)?;
        io::copy(&mut reader, &mut writer)?;
        writer.sync_all()?;
        Ok(())
    })();

    if let Err(source) = copy_res {
        let _ = fs::remove_file(&dest);
        return Err(RuntimeError::Io {
            path: Some(dest),
            source,
        });
    }

    Ok(dest)
}

/// Fsyncs every directory that received new files or newly created subdirectories so
/// exported directory entries survive power loss before the source account is wiped.
fn sync_directories(dirs: &HashSet<PathBuf>) -> Result<()> {
    #[cfg(unix)]
    {
        for dir in dirs {
            let dir_file = File::open(dir).map_err(|source| RuntimeError::Io {
                path: Some(dir.clone()),
                source,
            })?;
            dir_file.sync_all().map_err(|source| RuntimeError::Io {
                path: Some(dir.clone()),
                source,
            })?;
        }
    }
    #[cfg(not(unix))]
    let _ = dirs;
    Ok(())
}

/// Revokes the OAuth token family (bounded to [`LOGOUT_REVOKE_TIMEOUT`], best-effort
/// when offline), deletes stored credentials, wipes both cache and durable local
/// storage tiers, and clears account identity + Instance CA pin via `config_store`
/// (preserving user preferences and unrelated host-only sections such as `[tray]`).
///
/// Validates both keystore readability and `config_store` load/validation BEFORE any
/// destructive step so malformed config or a locked keystore never leaves sign-out
/// half-completed.
pub async fn revoke_and_wipe_account(
    revoker: &dyn TokenRevoker,
    keystore: &dyn CredentialStore,
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_store: &dyn RuntimeConfigStore,
) -> Result<bool> {
    revoke_and_wipe_account_with_timeout(
        revoker,
        keystore,
        roots,
        account_key,
        config_store,
        LOGOUT_REVOKE_TIMEOUT,
    )
    .await
}

/// Same as [`revoke_and_wipe_account`] with an explicit revocation timeout.
pub async fn revoke_and_wipe_account_with_timeout(
    revoker: &dyn TokenRevoker,
    keystore: &dyn CredentialStore,
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_store: &dyn RuntimeConfigStore,
    revoke_timeout: Duration,
) -> Result<bool> {
    // Pre-flight non-destructive checks: fail closed before revoking tokens, deleting
    // credentials, or wiping local directories if either keystore or config is unreadable.
    let loaded_creds = keystore.load(account_key)?;
    let mut preflight_cfg = config_store.load()?;
    preflight_cfg.clear_account_identity();
    preflight_cfg.validate()?;

    let token_to_revoke: Option<Zeroizing<String>> = loaded_creds.and_then(|creds| {
        creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .map(|t| Zeroizing::new(t.expose_secret().to_string()))
            .or_else(|| {
                (!creds.access_token.is_empty())
                    .then(|| Zeroizing::new(creds.access_token.expose_secret().to_string()))
            })
    });

    let token_revoked = if let Some(tok) = token_to_revoke {
        matches!(
            tokio::time::timeout(revoke_timeout, revoker.revoke_token(tok.as_str())).await,
            Ok(Ok(()))
        )
    } else {
        false
    };

    // Always delete credentials and local storage tiers even if network revocation
    // could not reach the Instance (offline manual sign-out).
    keystore.delete(account_key)?;

    wipe_account_dirs_and_config(roots, account_key, config_store)?;

    Ok(token_revoked)
}

/// Wipes local cache/durable storage directories and clears account identity +
/// Instance CA pin via `config_store` (used both by normal logout and locked-account
/// logout where credentials were already dropped during lock teardown).
///
/// Validates `config_store` BEFORE removing any directories so a malformed config
/// never leaves directories wiped while config still references the account.
pub fn wipe_account_dirs_and_config(
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_store: &dyn RuntimeConfigStore,
) -> Result<()> {
    let mut preflight_cfg = config_store.load()?;
    preflight_cfg.clear_account_identity();
    preflight_cfg.validate()?;

    let paths = roots.account_paths(account_key);
    remove_dir_tree_if_exists(&paths.cache_dir)?;
    remove_dir_tree_if_exists(&paths.data_dir)?;

    config_store.update(&mut |cfg| {
        cfg.clear_account_identity();
        Ok(())
    })?;

    Ok(())
}

/// Removes `path` recursively if it exists, making read-only entries (such as
/// read-only staged server conflict copies) writable first so `remove_dir_all`
/// always succeeds cleanly. Uses `symlink_metadata` treating ONLY `NotFound` as
/// absent so permission errors never silently report wipe success.
fn remove_dir_tree_if_exists(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return match fs::remove_file(path) {
                    Ok(()) => Ok(()),
                    Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                    Err(source) => Err(RuntimeError::Io {
                        path: Some(path.to_path_buf()),
                        source,
                    }),
                };
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(source) => {
            return Err(RuntimeError::Io {
                path: Some(path.to_path_buf()),
                source,
            });
        }
    }

    make_tree_writable(path);
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(RuntimeError::Io {
            path: Some(path.to_path_buf()),
            source,
        }),
    }
}

fn make_tree_writable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return;
            }
            let mode = meta.permissions().mode();
            let wanted = if meta.is_dir() {
                mode | 0o700
            } else {
                mode | 0o600
            };
            if wanted != mode {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(wanted));
            }
            if meta.is_dir() {
                if let Ok(rd) = fs::read_dir(path) {
                    for entry in rd.flatten() {
                        make_tree_writable(&entry.path());
                    }
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    use outpost_drive_core::config::InstanceUrl;
    use outpost_drive_core::content::AutoCacheCap;
    use outpost_drive_core::keystore::{SecretString, StoredCredentials};
    use outpost_drive_core::storage::PendingChangeRecord;
    use outpost_drive_core::DriveError;

    use crate::config::{
        load_runtime_config_file, save_runtime_config_file, update_runtime_config_file,
        RuntimeConfig,
    };

    #[derive(Default)]
    struct TestCredentialStore {
        entries: Mutex<HashMap<AccountKey, StoredCredentials>>,
    }

    impl CredentialStore for TestCredentialStore {
        fn save(
            &self,
            key: &AccountKey,
            creds: &StoredCredentials,
        ) -> outpost_drive_core::Result<()> {
            self.entries
                .lock()
                .unwrap()
                .insert(key.clone(), creds.clone());
            Ok(())
        }

        fn load(&self, key: &AccountKey) -> outpost_drive_core::Result<Option<StoredCredentials>> {
            Ok(self.entries.lock().unwrap().get(key).cloned())
        }

        fn delete(&self, key: &AccountKey) -> outpost_drive_core::Result<()> {
            self.entries.lock().unwrap().remove(key);
            Ok(())
        }
    }

    struct FileBackedConfigStore {
        path: PathBuf,
    }

    impl RuntimeConfigStore for FileBackedConfigStore {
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

    struct RecordingRevoker {
        tokens: Mutex<Vec<String>>,
        fail: bool,
        hang: bool,
    }

    impl TokenRevoker for RecordingRevoker {
        fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>> {
            let tok = token.to_string();
            let fail = self.fail;
            let hang = self.hang;
            Box::pin(async move {
                self.tokens.lock().unwrap().push(tok);
                if hang {
                    std::future::pending::<()>().await;
                }
                if fail {
                    Err(RuntimeError::Core(DriveError::InvalidConfig(
                        "offline".to_string(),
                    )))
                } else {
                    Ok(())
                }
            })
        }
    }

    struct FailingLoadKeystore;

    impl CredentialStore for FailingLoadKeystore {
        fn save(
            &self,
            _account: &AccountKey,
            _creds: &StoredCredentials,
        ) -> outpost_drive_core::Result<()> {
            Ok(())
        }

        fn load(
            &self,
            _account: &AccountKey,
        ) -> outpost_drive_core::Result<Option<StoredCredentials>> {
            Err(DriveError::KeystoreUnavailable {
                detail: "locked keyring".to_string(),
            })
        }

        fn delete(&self, _account: &AccountKey) -> outpost_drive_core::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn normalize_lexical_path_collapses_dot_and_dotdot_segments() {
        assert_eq!(
            normalize_lexical_path(Path::new("/home/alice/Outpost Drive/Notes/.././a.txt")),
            PathBuf::from("/home/alice/Outpost Drive/a.txt")
        );
        assert_eq!(
            normalize_lexical_path(Path::new("/../../etc/hosts")),
            PathBuf::from("/etc/hosts")
        );
        assert_eq!(
            normalize_lexical_path(Path::new("Notes/./sub/../b.md")),
            PathBuf::from("Notes/b.md")
        );
        assert_eq!(
            normalize_lexical_path(Path::new("../outside/file.txt")),
            PathBuf::from("../outside/file.txt")
        );
    }

    #[test]
    fn export_unsaved_copies_sets_0700_dirs_0600_files_tightens_0755_and_avoids_overwrites() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();

        let staged_file = storage.paths().staged_file_path("pch_1.bin").unwrap();
        fs::write(&staged_file, b"local unsaved draft").unwrap();
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "pch_1".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/pch_1.bin".to_string()),
                local_path: Some("Notes/meeting.md".to_string()),
                state: "queued".to_string(),
                ..PendingChangeRecord::default()
            },
        )
        .unwrap();

        let conflict_local = storage.paths().staged_file_path("cnf_local.bin").unwrap();
        fs::write(&conflict_local, b"conflicted mine").unwrap();
        let conflict_server = storage
            .paths()
            .conflict_file_path("cnf_server.bin")
            .unwrap();
        fs::write(&conflict_server, b"conflicted server").unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_9".to_string(),
                local_path: "Docs/spec.txt".to_string(),
                local_copy_path: Some("staged/cnf_local.bin".to_string()),
                server_copy_path: Some("conflicts/cnf_server.bin".to_string()),
                reason: "version_conflict".to_string(),
                ..ConflictRecord::default()
            },
        )
        .unwrap();

        // Pre-create export_dir with loose 0755 permissions to prove it is tightened to 0700.
        let export_dir = tmp.path().join("existing-0755-backup");
        fs::create_dir_all(export_dir.join("Notes")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&export_dir, fs::Permissions::from_mode(0o755)).unwrap();
            fs::set_permissions(export_dir.join("Notes"), fs::Permissions::from_mode(0o755))
                .unwrap();
        }

        let count_first = export_unsaved_copies(&storage, None, &export_dir).unwrap();
        assert_eq!(count_first, 3);

        // Running a second export (like post-unmount pass) must not overwrite existing files.
        let count_second = export_unsaved_copies(&storage, None, &export_dir).unwrap();
        assert_eq!(count_second, 3);

        assert_eq!(
            fs::read(export_dir.join("Notes/meeting.md")).unwrap(),
            b"local unsaved draft"
        );
        assert_eq!(
            fs::read(export_dir.join("Notes/meeting (2).md")).unwrap(),
            b"local unsaved draft"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec.txt")).unwrap(),
            b"conflicted mine"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec (Server Copy).txt")).unwrap(),
            b"conflicted server"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let root_mode = fs::metadata(&export_dir).unwrap().permissions().mode() & 0o777;
            let notes_mode = fs::metadata(export_dir.join("Notes"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let docs_mode = fs::metadata(export_dir.join("Docs"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(export_dir.join("Notes/meeting (2).md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(root_mode, 0o700);
            assert_eq!(notes_mode, 0o700);
            assert_eq!(docs_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }
    }

    #[test]
    fn export_truncates_long_utf8_filenames_within_255_bytes_for_collision_and_server_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_long",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();

        // 124 two-byte UTF-8 characters ('é' = 2 bytes -> 248 bytes) + ".txt" = 252 bytes.
        // Appending " (Server Copy)" or " (2)" without UTF-8 truncation would exceed 255 bytes!
        let long_name = format!("{}.txt", "é".repeat(124));
        assert_eq!(long_name.len(), 252);

        let local_copy = storage.paths().staged_file_path("long_local.bin").unwrap();
        fs::write(&local_copy, b"local long").unwrap();
        let server_copy = storage
            .paths()
            .conflict_file_path("long_server.bin")
            .unwrap();
        fs::write(&server_copy, b"server long").unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_long".to_string(),
                item_id: "drv_long".to_string(),
                local_path: format!("LongDir/{long_name}"),
                local_copy_path: Some("staged/long_local.bin".to_string()),
                server_copy_path: Some("conflicts/long_server.bin".to_string()),
                reason: "version_conflict".to_string(),
                ..ConflictRecord::default()
            },
        )
        .unwrap();

        let export_dir = tmp.path().join("long-export");
        assert_eq!(
            export_unsaved_copies(&storage, None, &export_dir).unwrap(),
            2
        );
        // Second pass exercises " (2)" suffix on already-max-length filenames.
        assert_eq!(
            export_unsaved_copies(&storage, None, &export_dir).unwrap(),
            2
        );

        let entries: Vec<String> = fs::read_dir(export_dir.join("LongDir"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries.len(), 4);
        for name in &entries {
            assert!(
                name.len() <= MAX_FILENAME_BYTES,
                "exported filename exceeded 255 bytes: {} ({})",
                name.len(),
                name
            );
            assert!(name.ends_with(".txt"));
        }
    }

    #[test]
    fn conflict_local_copy_fails_closed_when_missing_and_mount_fallback_blocks_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_cnf",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();
        let mp = tmp.path().join("Outpost Drive");
        fs::create_dir_all(&mp).unwrap();

        // Plant a file at mountpoint AND offline path, while recording an explicit
        // missing local_copy_path: export MUST fail closed instead of falling back.
        fs::write(mp.join("doc.txt"), b"mount copy").unwrap();
        let offline_path = storage.paths().offline_file_path("drv_1").unwrap();
        fs::write(&offline_path, b"offline copy").unwrap();

        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_missing_local".to_string(),
                item_id: "drv_1".to_string(),
                local_path: "doc.txt".to_string(),
                local_copy_path: Some("staged/missing_local.bin".to_string()),
                reason: "version_conflict".to_string(),
                ..ConflictRecord::default()
            },
        )
        .unwrap();

        let export_dir = tmp.path().join("backup-1");
        assert!(export_unsaved_copies(&storage, Some(&mp), &export_dir).is_err());

        // Now test mountpoint fallback path traversal protection when local_copy_path is None:
        // a file outside mountpoint at tmp/secret-outside.txt MUST NOT be read via "../secret-outside.txt".
        outpost_drive_core::storage::test_support::delete_conflict(&storage, "cnf_missing_local")
            .unwrap();
        fs::write(tmp.path().join("secret-outside.txt"), b"host secret").unwrap();
        outpost_drive_core::storage::test_support::upsert_conflict(
            &storage,
            &ConflictRecord {
                id: "cnf_trav".to_string(),
                item_id: "drv_no_offline".to_string(),
                local_path: "../secret-outside.txt".to_string(),
                local_copy_path: None,
                reason: "version_conflict".to_string(),
                ..ConflictRecord::default()
            },
        )
        .unwrap();

        let export_dir_2 = tmp.path().join("backup-2");
        assert!(export_unsaved_copies(&storage, Some(&mp), &export_dir_2).is_err());
    }

    #[test]
    fn export_and_validate_fail_closed_on_symlinks_dangerous_dirs_and_missing_payloads() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();
        let mp = tmp.path().join("Outpost Drive");
        fs::create_dir_all(&mp).unwrap();

        // Reject relative path and paths inside mountpoint, data dir, or cache dir.
        assert!(validate_export_dir(
            Path::new("relative/backup"),
            Some(&mp),
            &roots,
            storage.paths()
        )
        .is_err());
        assert!(
            validate_export_dir(&mp.join("backup"), Some(&mp), &roots, storage.paths()).is_err()
        );
        assert!(validate_export_dir(
            &storage.paths().data_dir.join("backup"),
            Some(&mp),
            &roots,
            storage.paths()
        )
        .is_err());
        assert!(validate_export_dir(
            &roots.cache_root.join("backup"),
            Some(&mp),
            &roots,
            storage.paths()
        )
        .is_err());

        // Safe sibling path succeeds.
        let safe_dir = tmp.path().join("safe-backup");
        assert_eq!(
            validate_export_dir(&safe_dir, Some(&mp), &roots, storage.paths()).unwrap(),
            safe_dir
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // Reject symlinked export directory leaf.
            let real_target = tmp.path().join("real-target");
            fs::create_dir_all(&real_target).unwrap();
            let link_export = tmp.path().join("link-export");
            symlink(&real_target, &link_export).unwrap();
            assert!(validate_export_dir(&link_export, Some(&mp), &roots, storage.paths()).is_err());

            // Reject symlinked ancestor pointing into mountpoint.
            let link_to_mp = tmp.path().join("link-to-mp");
            symlink(&mp, &link_to_mp).unwrap();
            assert!(validate_export_dir(
                &link_to_mp.join("backup"),
                Some(&mp),
                &roots,
                storage.paths()
            )
            .is_err());

            // Reject symlinked subdirectory inside an otherwise valid export directory.
            let staged_file = storage.paths().staged_file_path("pch_sym.bin").unwrap();
            fs::write(&staged_file, b"secret").unwrap();
            outpost_drive_core::storage::test_support::upsert_pending_change(
                &storage,
                &PendingChangeRecord {
                    id: "pch_sym".to_string(),
                    op: "edit".to_string(),
                    payload_path: Some("staged/pch_sym.bin".to_string()),
                    local_path: Some("Notes/secret.md".to_string()),
                    state: "queued".to_string(),
                    ..PendingChangeRecord::default()
                },
            )
            .unwrap();

            let trap_export = tmp.path().join("trap-export");
            fs::create_dir_all(&trap_export).unwrap();
            let outside_target = tmp.path().join("outside-target");
            fs::create_dir_all(&outside_target).unwrap();
            symlink(&outside_target, trap_export.join("Notes")).unwrap();
            assert!(export_unsaved_copies(&storage, Some(&mp), &trap_export).is_err());
            assert!(!outside_target.join("secret.md").exists());

            // Pre-existing leaf symlink must never be written through (O_CREAT|O_EXCL writes a unique sibling).
            let leaf_export = tmp.path().join("leaf-export");
            fs::create_dir_all(leaf_export.join("Notes")).unwrap();
            let victim = tmp.path().join("victim.txt");
            fs::write(&victim, b"untouched").unwrap();
            symlink(&victim, leaf_export.join("Notes/secret.md")).unwrap();
            let exported = export_unsaved_copies(&storage, Some(&mp), &leaf_export).unwrap();
            assert_eq!(exported, 1);
            assert_eq!(fs::read(&victim).unwrap(), b"untouched");
            assert_eq!(
                fs::read(leaf_export.join("Notes/secret (2).md")).unwrap(),
                b"secret"
            );
        }

        // Traversal segments in stored local_path stay strictly inside export_dir.
        let trav_staged = storage.paths().staged_file_path("pch_trav.bin").unwrap();
        fs::write(&trav_staged, b"contained").unwrap();
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "pch_trav".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/pch_trav.bin".to_string()),
                local_path: Some("../../escaped/file.txt".to_string()),
                state: "queued".to_string(),
                ..PendingChangeRecord::default()
            },
        )
        .unwrap();
        let trav_export = tmp.path().join("trav-export");
        assert!(export_unsaved_copies(&storage, Some(&mp), &trav_export).is_ok());
        assert_eq!(
            fs::read(trav_export.join("escaped/file.txt")).unwrap(),
            b"contained"
        );
        assert!(!tmp.path().join("escaped/file.txt").exists());

        // Missing staged payload must fail closed.
        outpost_drive_core::storage::test_support::upsert_pending_change(
            &storage,
            &PendingChangeRecord {
                id: "pch_missing".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/does_not_exist.bin".to_string()),
                local_path: Some("Notes/lost.md".to_string()),
                state: "queued".to_string(),
                ..PendingChangeRecord::default()
            },
        )
        .unwrap();
        assert!(export_unsaved_copies(&storage, Some(&mp), &safe_dir).is_err());
    }

    #[tokio::test]
    async fn revoke_and_wipe_prefers_refresh_token_wipes_readonly_files_and_preserves_tray_config()
    {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();

        // Create a read-only conflict file inside durable storage to confirm wipe handles 0400 files.
        let ro_conflict = storage.paths().conflict_file_path("ro.bin").unwrap();
        fs::write(&ro_conflict, b"readonly").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ro_conflict, fs::Permissions::from_mode(0o400)).unwrap();
        }
        drop(storage);

        let cfg_path = tmp.path().join("config.toml");
        fs::write(
            &cfg_path,
            r#"
instance_url = "https://cloud.example.test"
user_id = "usr_1"
mountpoint = "/home/alice/Outpost Drive"
ca_cert_path = "/etc/ssl/custom.pem"

[tray]
mode = "never"

[cache]
cap = { Percent = 25 }
"#,
        )
        .unwrap();
        let config_store = FileBackedConfigStore {
            path: cfg_path.clone(),
        };

        let keystore = TestCredentialStore::default();
        keystore
            .save(
                &key,
                &StoredCredentials {
                    instance_url: key.instance_url.clone(),
                    user_id: key.user_id.clone(),
                    family_id: None,
                    access_token: SecretString::new("access-tok"),
                    refresh_token: Some(SecretString::new("refresh-tok")),
                    scope: "drive:read drive:write".to_string(),
                    expires_at_unix: 1_900_000_000,
                    pending_refresh_attempt_id: None,
                },
            )
            .unwrap();

        let revoker = RecordingRevoker {
            tokens: Mutex::new(Vec::new()),
            fail: false,
            hang: false,
        };
        let revoked = revoke_and_wipe_account(&revoker, &keystore, &roots, &key, &config_store)
            .await
            .unwrap();

        assert!(revoked);
        assert_eq!(revoker.tokens.lock().unwrap().as_slice(), ["refresh-tok"]);
        assert!(keystore.load(&key).unwrap().is_none());

        let acct_paths = roots.account_paths(&key);
        assert!(!acct_paths.cache_dir.exists());
        assert!(!acct_paths.data_dir.exists());

        let raw_after = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_after.contains("[tray]"));
        assert!(raw_after.contains("mode = \"never\""));

        let reloaded = load_runtime_config_file(&cfg_path).unwrap();
        assert_eq!(reloaded.instance_url, None);
        assert_eq!(reloaded.user_id, None);
        assert_eq!(reloaded.ca_cert_path, None);
        assert_eq!(
            reloaded.mountpoint,
            Some(PathBuf::from("/home/alice/Outpost Drive"))
        );
        assert_eq!(reloaded.cache.cap, AutoCacheCap::Percent(25));
    }

    #[tokio::test]
    async fn revoke_and_wipe_fails_closed_before_destructive_steps_on_malformed_config() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_bad_cfg",
        )
        .unwrap();
        let _storage = AccountStorage::open(&roots, &key).unwrap();
        let acct_paths = roots.account_paths(&key);

        let cfg_path = tmp.path().join("config.toml");
        fs::write(&cfg_path, "this is not valid = [ toml\n").unwrap();
        let config_store = FileBackedConfigStore {
            path: cfg_path.clone(),
        };

        let keystore = TestCredentialStore::default();
        keystore
            .save(
                &key,
                &StoredCredentials {
                    instance_url: key.instance_url.clone(),
                    user_id: key.user_id.clone(),
                    family_id: None,
                    access_token: SecretString::new("keep-me"),
                    refresh_token: Some(SecretString::new("keep-refresh")),
                    scope: String::new(),
                    expires_at_unix: 1_900_000_000,
                    pending_refresh_attempt_id: None,
                },
            )
            .unwrap();

        let revoker = RecordingRevoker {
            tokens: Mutex::new(Vec::new()),
            fail: false,
            hang: false,
        };
        assert!(
            revoke_and_wipe_account(&revoker, &keystore, &roots, &key, &config_store)
                .await
                .is_err()
        );
        // Nothing was revoked, deleted, or wiped.
        assert!(revoker.tokens.lock().unwrap().is_empty());
        assert!(keystore.load(&key).unwrap().is_some());
        assert!(acct_paths.data_dir.exists());
        assert!(acct_paths.cache_dir.exists());
    }

    #[tokio::test]
    async fn revoke_and_wipe_still_wipes_on_offline_timeout_and_fails_closed_on_keystore_error() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_2",
        )
        .unwrap();
        let _storage = AccountStorage::open(&roots, &key).unwrap();
        let acct_paths = roots.account_paths(&key);

        let cfg_store = crate::config::InMemoryRuntimeConfigStore::new(RuntimeConfig {
            instance_url: Some(key.instance_url.as_str().to_string()),
            user_id: Some(key.user_id.clone()),
            ..RuntimeConfig::default()
        });

        // Keystore read error MUST fail closed before wiping local state.
        let hanging_revoker = RecordingRevoker {
            tokens: Mutex::new(Vec::new()),
            fail: false,
            hang: true,
        };
        assert!(revoke_and_wipe_account_with_timeout(
            &hanging_revoker,
            &FailingLoadKeystore,
            &roots,
            &key,
            &cfg_store,
            Duration::ZERO,
        )
        .await
        .is_err());
        assert!(acct_paths.data_dir.exists());
        assert_eq!(cfg_store.load().unwrap().user_id.as_deref(), Some("usr_2"));

        // Timed-out revocation (Duration::ZERO against pending future, zero real sleep) still wipes.
        let keystore = TestCredentialStore::default();
        keystore
            .save(
                &key,
                &StoredCredentials {
                    instance_url: key.instance_url.clone(),
                    user_id: key.user_id.clone(),
                    family_id: None,
                    access_token: SecretString::new("access-only"),
                    refresh_token: None,
                    scope: String::new(),
                    expires_at_unix: 1_900_000_000,
                    pending_refresh_attempt_id: None,
                },
            )
            .unwrap();

        let revoked = revoke_and_wipe_account_with_timeout(
            &hanging_revoker,
            &keystore,
            &roots,
            &key,
            &cfg_store,
            Duration::ZERO,
        )
        .await
        .unwrap();
        assert!(!revoked);
        assert_eq!(
            hanging_revoker.tokens.lock().unwrap().as_slice(),
            ["access-only"]
        );
        assert!(keystore.load(&key).unwrap().is_none());
        assert!(!acct_paths.data_dir.exists());
        assert!(!acct_paths.cache_dir.exists());
        assert_eq!(cfg_store.load().unwrap().user_id, None);
    }
}
