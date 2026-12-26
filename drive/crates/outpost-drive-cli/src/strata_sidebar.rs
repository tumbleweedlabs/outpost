//! Non-invasive runtime state bridge for the Outpost Drive Strata sidebar plugin
//! (`api_version = 3`, `kinds = ["annotations", "sidebar"]`).
//!
//! Strata's sidebar Luau worker (`strata-luau-sidebar`) confines `strata.fs` reads
//! to the plugin's own directory, does not expose `$HOME` or the plugin directory
//! path to Luau, and watches `*.luau` files for live hot-reload. To keep live
//! sidebar discovery zero-config without triggering VM reloads on sync updates:
//!
//! 1. If `~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/manifest.toml`
//!    exists (and neither directory nor manifest is a symlink), we write
//!    `sidebar_locator.luau` **once** (only when missing or changed) containing the
//!    canonical path to `sidebar_state.json`.
//! 2. Whenever mount or sync status changes, we atomically update
//!    `sidebar_state.json` (which Strata's `*.luau` hot-reloader ignores).
//! 3. `M.sidebar_items` reads `sidebar_locator.luau` via sandboxed `require`, then
//!    reads `sidebar_state.json` via `strata.fs.read_text` to report the live
//!    `file://` mount URI (enabling `claim_mounted_shares = true` to deduplicate
//!    the FUSE mount out of Strata's `DEVICES` section) and calm sync/conflict
//!    status badges.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use outpost_drive_ipc::protocol::DaemonStatus;
use serde::Serialize;

pub const STRATA_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive";
pub const SIDEBAR_LOCATOR_FILENAME: &str = "sidebar_locator.luau";
pub const SIDEBAR_STATE_FILENAME: &str = "sidebar_state.json";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Minimal, non-sensitive sidebar state snapshot written for Strata's sidebar hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StrataSidebarState {
    pub version: u32,
    pub mountpoint: String,
    pub mounted: bool,
    pub signed_in: bool,
    pub locked: bool,
    pub sync_state: String,
    pub conflict_count: usize,
    pub pending_count: usize,
    pub active_transfers: usize,
}

impl StrataSidebarState {
    /// Projects a full `DaemonStatus` down to the fields relevant to the Strata sidebar row.
    #[must_use]
    pub fn from_daemon_status(status: &DaemonStatus) -> Self {
        Self {
            version: 1,
            mountpoint: status.mountpoint.clone(),
            mounted: status.mounted,
            signed_in: status.account.signed_in,
            locked: status.account.locked,
            sync_state: status.sync.state.clone(),
            conflict_count: status.sync.conflicts_count,
            pending_count: status.sync.pending_changes_count,
            active_transfers: status.sync.active_transfers,
        }
    }
}

/// Deduplicated, fail-closed publisher for the Strata user plugin directory.
pub struct StrataSidebarPublisher {
    plugin_dir: Option<PathBuf>,
    last_written: Mutex<Option<StrataSidebarState>>,
    logged_error: AtomicBool,
}

impl StrataSidebarPublisher {
    #[must_use]
    pub fn new(plugin_dir: Option<PathBuf>) -> Self {
        Self {
            plugin_dir,
            last_written: Mutex::new(None),
            logged_error: AtomicBool::new(false),
        }
    }

    #[must_use]
    pub fn disabled() -> Self {
        Self::new(None)
    }

    /// Publishes `state` to the user Strata plugin directory if and only if the
    /// plugin is installed there as a real directory containing a real `manifest.toml`.
    /// Never creates missing directories and never fails daemon startup/sync on I/O errors.
    pub fn publish(&self, state: &StrataSidebarState) {
        let Some(ref plugin_dir) = self.plugin_dir else {
            return;
        };
        match self.try_publish(plugin_dir, state) {
            Ok(()) => {
                self.logged_error.store(false, Ordering::Relaxed);
            }
            Err(err) => {
                if !self.logged_error.swap(true, Ordering::Relaxed) {
                    eprintln!(
                        "outpost-drive: skipping Strata sidebar state update at {}: {err}",
                        plugin_dir.display()
                    );
                }
            }
        }
    }

    fn try_publish(&self, plugin_dir: &Path, state: &StrataSidebarState) -> std::io::Result<()> {
        // Fail closed: only write into an existing, non-symlink plugin directory that
        // already contains a non-symlink `manifest.toml`.
        let dir_meta = match fs::symlink_metadata(plugin_dir) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Ok(mut guard) = self.last_written.lock() {
                    *guard = None;
                }
                return Ok(());
            }
            Err(err) => return Err(err),
        };
        if !dir_meta.file_type().is_dir() {
            return Ok(());
        }

        let manifest_meta = match fs::symlink_metadata(plugin_dir.join("manifest.toml")) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Ok(mut guard) = self.last_written.lock() {
                    *guard = None;
                }
                return Ok(());
            }
            Err(err) => return Err(err),
        };
        if !manifest_meta.file_type().is_file() {
            return Ok(());
        }

        let canonical_dir = fs::canonicalize(plugin_dir)?;
        let locator_path = canonical_dir.join(SIDEBAR_LOCATOR_FILENAME);
        let state_path = canonical_dir.join(SIDEBAR_STATE_FILENAME);

        let mut last = self
            .last_written
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if last.as_ref() == Some(state)
            && is_regular_file(&locator_path)
            && is_regular_file(&state_path)
        {
            return Ok(());
        }

        // Write `sidebar_locator.luau` ONLY when missing or changed so Strata's
        // `*.luau` hot-reload watcher never restarts the VM on status transitions.
        let expected_locator = render_locator_luau(&state_path);
        let locator_matches = is_regular_file(&locator_path)
            && fs::read_to_string(&locator_path)
                .map(|existing| existing == expected_locator)
                .unwrap_or(false);
        if !locator_matches {
            atomic_write_file(&canonical_dir, &locator_path, expected_locator.as_bytes())?;
        }

        let payload = serde_json::to_vec(state)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        atomic_write_file(&canonical_dir, &state_path, &payload)?;

        *last = Some(state.clone());
        Ok(())
    }
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false)
}

fn render_locator_luau(state_path: &Path) -> String {
    let raw = state_path.to_string_lossy();
    let escaped = escape_luau_string(&raw);
    format!(
        "--!strict\n-- Auto-generated by outpost-drive; do not edit.\nreturn {{\n\tstate_path = \"{escaped}\",\n}}\n"
    )
}

fn escape_luau_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\0' => out.push_str("\\0"),
            c if c.is_control() => {
                out.push_str(&format!("\\u{{{:x}}}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

fn atomic_write_file(dir: &Path, target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let pid = std::process::id();
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.tmp.{pid}.{seq}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("strata")
    );
    let tmp_path = dir.join(tmp_name);

    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    drop(file);

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn sample_state(mounted: bool, sync_state: &str, conflicts: usize) -> StrataSidebarState {
        StrataSidebarState {
            version: 1,
            mountpoint: "/home/alice/Outpost Drive".to_string(),
            mounted,
            signed_in: true,
            locked: false,
            sync_state: sync_state.to_string(),
            conflict_count: conflicts,
            pending_count: 0,
            active_transfers: 0,
        }
    }

    #[test]
    fn missing_plugin_dir_is_noop_and_does_not_create_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let plugin_dir = tmp.path().join("strata/plugins").join(STRATA_PLUGIN_ID);
        let pub_ = StrataSidebarPublisher::new(Some(plugin_dir.clone()));

        pub_.publish(&sample_state(true, "idle", 0));

        assert!(!plugin_dir.exists());
        assert!(!tmp.path().join("strata").exists());
    }

    #[test]
    fn dir_without_manifest_is_noop() {
        let tmp = tempfile::tempdir().unwrap();
        let plugin_dir = tmp.path().join(STRATA_PLUGIN_ID);
        fs::create_dir_all(&plugin_dir).unwrap();
        let pub_ = StrataSidebarPublisher::new(Some(plugin_dir.clone()));

        pub_.publish(&sample_state(true, "idle", 0));

        assert!(!plugin_dir.join(SIDEBAR_LOCATOR_FILENAME).exists());
        assert!(!plugin_dir.join(SIDEBAR_STATE_FILENAME).exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_plugin_dir_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let real_dir = tmp.path().join("real");
        fs::create_dir_all(&real_dir).unwrap();
        fs::write(real_dir.join("manifest.toml"), "id = \"test\"\n").unwrap();
        let link_dir = tmp.path().join(STRATA_PLUGIN_ID);
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();

        let pub_ = StrataSidebarPublisher::new(Some(link_dir));
        pub_.publish(&sample_state(true, "idle", 0));

        assert!(!real_dir.join(SIDEBAR_LOCATOR_FILENAME).exists());
        assert!(!real_dir.join(SIDEBAR_STATE_FILENAME).exists());
    }

    #[test]
    fn publishes_locator_once_and_updates_state_json_on_transitions() {
        let tmp = tempfile::tempdir().unwrap();
        let plugin_dir = tmp.path().join("plugin with \"quotes\"");
        fs::create_dir_all(&plugin_dir).unwrap();
        fs::write(plugin_dir.join("manifest.toml"), "id = \"test\"\n").unwrap();

        let pub_ = StrataSidebarPublisher::new(Some(plugin_dir.clone()));
        pub_.publish(&sample_state(true, "idle", 0));

        let locator_path = plugin_dir.join(SIDEBAR_LOCATOR_FILENAME);
        let state_path = plugin_dir.join(SIDEBAR_STATE_FILENAME);
        assert!(locator_path.is_file());
        assert!(state_path.is_file());

        let locator_src = fs::read_to_string(&locator_path).unwrap();
        assert!(locator_src.starts_with("--!strict\n"));
        assert!(locator_src.contains("sidebar_state.json"));
        assert!(locator_src.contains("\\\"quotes\\\""));

        let decoded: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(decoded["version"], 1);
        assert_eq!(decoded["mountpoint"], "/home/alice/Outpost Drive");
        assert_eq!(decoded["mounted"], true);
        assert_eq!(decoded["sync_state"], "idle");
        assert_eq!(decoded["conflict_count"], 0);

        #[cfg(unix)]
        let locator_ino = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&locator_path).unwrap().ino()
        };

        // Transitioning status updates JSON without replacing `sidebar_locator.luau`.
        pub_.publish(&sample_state(true, "syncing", 2));
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(&locator_path).unwrap().ino(), locator_ino);
        }
        let decoded2: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(decoded2["sync_state"], "syncing");
        assert_eq!(decoded2["conflict_count"], 2);

        // Unmount clears `mounted` to false.
        pub_.publish(&sample_state(false, "idle", 0));
        let decoded3: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(decoded3["mounted"], false);
    }
}
