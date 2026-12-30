//! OS-neutral runtime configuration and section-preserving TOML persistence
//! (Spec #1629 / Ticket #1638 / ADR-0039).
//!
//! [`RuntimeConfig`] owns only cross-platform runtime settings (account identity,
//! mountpoint, custom CA path, auto-cache cap, and passive update preferences).
//! Host-only configuration sections (such as Linux `[tray]`, `allow_file_keystore`,
//! `keystore_path`, `systemd_credential_name`, or future Windows sections) live
//! outside `RuntimeConfig` and are preserved untouched across loads and saves.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

use outpost_drive_core::config::{AccountKey, InstanceUrl, UpdatesConfig};
use outpost_drive_core::content::AutoCacheCap;
use outpost_drive_core::storage::StorageRoots;
use serde::{Deserialize, Serialize};

use crate::error::{Result, RuntimeError};

/// Process-local serialization lock protecting TOML read-modify-write sequences
/// against concurrent in-process writers (such as `set_cache_limit` vs. `logout`).
/// Cross-process exclusivity is enforced by the host daemon's single-instance lock.
static CONFIG_FILE_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// `[cache]` section of the Outpost Drive configuration.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RuntimeCacheConfig {
    #[serde(default)]
    pub cap: AutoCacheCap,
}

/// OS-neutral Outpost Drive runtime configuration shared across Linux and Windows.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RuntimeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mountpoint: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca_cert_path: Option<PathBuf>,
    #[serde(default)]
    pub cache: RuntimeCacheConfig,
    #[serde(default)]
    pub updates: UpdatesConfig,
}

impl RuntimeConfig {
    /// Parses the configured `(instance_url, user_id)` pair when both fields are present.
    pub fn account_key(&self) -> Result<Option<AccountKey>> {
        match (self.instance_url.as_deref(), self.user_id.as_deref()) {
            (Some(url_raw), Some(uid)) => {
                let url = InstanceUrl::parse(url_raw)?;
                Ok(Some(AccountKey::new(url, uid)?))
            }
            (None, None) => Ok(None),
            _ => Err(RuntimeError::Config(
                "config must set both instance_url and user_id together".to_string(),
            )),
        }
    }

    /// Validates all OS-neutral config invariants (account pairing, URL, cache cap).
    pub fn validate(&self) -> Result<()> {
        let _ = self.account_key()?;
        self.cache.cap.validate()?;
        Ok(())
    }

    /// Clears active account identity and per-Instance CA pin while preserving user
    /// preferences (`mountpoint`, `cache`, `updates`).
    pub fn clear_account_identity(&mut self) {
        self.instance_url = None;
        self.user_id = None;
        self.ca_cert_path = None;
    }
}

/// Resolves the active [`AccountKey`] from `cfg` when configured, falling back to the
/// first stored account discovered under `roots`.
pub fn resolve_active_account_key(
    cfg: &RuntimeConfig,
    roots: &StorageRoots,
) -> Result<Option<AccountKey>> {
    if let Some(key) = cfg.account_key()? {
        return Ok(Some(key));
    }
    let stored = roots.list_stored_accounts()?;
    Ok(stored.into_iter().next().map(|a| a.account_key))
}

/// Object-safe persistence seam for loading, saving, and atomically updating
/// [`RuntimeConfig`] while preserving unrelated host-only sections (such as Linux `[tray]`).
///
/// Implementations that back a shared file MUST serialize read-modify-write
/// operations in [`Self::update`] (and [`Self::save`]) so concurrent in-process
/// callers cannot clobber each other or host-only TOML sections.
pub trait RuntimeConfigStore: Send + Sync {
    /// Loads and validates the current [`RuntimeConfig`] (returning defaults when absent).
    fn load(&self) -> Result<RuntimeConfig>;

    /// Validates and persists `config` without disturbing unrelated host-only sections.
    fn save(&self, config: &RuntimeConfig) -> Result<()>;

    /// Performs a serialized load -> mutate -> validate -> save cycle, returning the
    /// persisted [`RuntimeConfig`].
    fn update(
        &self,
        mutate: &mut dyn FnMut(&mut RuntimeConfig) -> Result<()>,
    ) -> Result<RuntimeConfig> {
        let mut cfg = self.load()?;
        mutate(&mut cfg)?;
        cfg.validate()?;
        self.save(&cfg)?;
        Ok(cfg)
    }
}

/// In-memory [`RuntimeConfigStore`] suitable for pure-Rust tests.
#[derive(Debug, Default)]
pub struct InMemoryRuntimeConfigStore {
    config: RwLock<RuntimeConfig>,
}

impl InMemoryRuntimeConfigStore {
    /// Creates an in-memory store seeded with `config`.
    pub fn new(config: RuntimeConfig) -> Self {
        Self {
            config: RwLock::new(config),
        }
    }
}

impl RuntimeConfigStore for InMemoryRuntimeConfigStore {
    fn load(&self) -> Result<RuntimeConfig> {
        let guard = self
            .config
            .read()
            .map_err(|_| RuntimeError::Config("runtime config lock poisoned".to_string()))?;
        guard.validate()?;
        Ok(guard.clone())
    }

    fn save(&self, config: &RuntimeConfig) -> Result<()> {
        config.validate()?;
        let mut guard = self
            .config
            .write()
            .map_err(|_| RuntimeError::Config("runtime config lock poisoned".to_string()))?;
        *guard = config.clone();
        Ok(())
    }

    fn update(
        &self,
        mutate: &mut dyn FnMut(&mut RuntimeConfig) -> Result<()>,
    ) -> Result<RuntimeConfig> {
        let mut guard = self
            .config
            .write()
            .map_err(|_| RuntimeError::Config("runtime config lock poisoned".to_string()))?;
        guard.validate()?;
        let mut next = guard.clone();
        mutate(&mut next)?;
        next.validate()?;
        *guard = next.clone();
        Ok(next)
    }
}

/// Parses and validates OS-neutral [`RuntimeConfig`] from a TOML document, ignoring
/// host-only sections such as `[tray]` or Linux keystore keys.
pub fn parse_runtime_config_toml(raw: &str) -> Result<RuntimeConfig> {
    let cfg: RuntimeConfig = toml::from_str(raw)
        .map_err(|e| RuntimeError::Config(format!("failed to parse runtime config TOML: {e}")))?;
    cfg.validate()?;
    Ok(cfg)
}

/// Validates and merges `config`'s OS-neutral keys into an optional existing TOML
/// document while preserving all unrelated host-only top-level keys and tables
/// (such as `[tray]`, `allow_file_keystore`, `keystore_path`, `systemd_credential_name`).
pub fn merge_runtime_config_into_toml(
    existing_raw: Option<&str>,
    config: &RuntimeConfig,
) -> Result<String> {
    config.validate()?;

    let mut root: toml::Table = match existing_raw {
        Some(raw) if !raw.trim().is_empty() => toml::from_str(raw).map_err(|e| {
            RuntimeError::Config(format!("failed to parse existing config TOML: {e}"))
        })?,
        _ => toml::Table::new(),
    };

    set_or_remove_opt_str(&mut root, "instance_url", config.instance_url.as_deref());
    set_or_remove_opt_str(&mut root, "user_id", config.user_id.as_deref());
    set_or_remove_opt_path(&mut root, "mountpoint", config.mountpoint.as_deref())?;
    set_or_remove_opt_path(&mut root, "ca_cert_path", config.ca_cert_path.as_deref())?;

    let cache_cap_val = toml::Value::try_from(config.cache.cap)
        .map_err(|e| RuntimeError::Config(format!("failed to serialize cache.cap to TOML: {e}")))?;
    let cache_table = ensure_child_table(&mut root, "cache")?;
    cache_table.insert("cap".to_string(), cache_cap_val);

    let updates_val = toml::Value::try_from(&config.updates).map_err(|e| {
        RuntimeError::Config(format!("failed to serialize updates config to TOML: {e}"))
    })?;
    if let toml::Value::Table(new_updates) = updates_val {
        let updates_table = ensure_child_table(&mut root, "updates")?;
        for (k, v) in new_updates {
            updates_table.insert(k, v);
        }
    }

    toml::to_string_pretty(&root)
        .map_err(|e| RuntimeError::Config(format!("failed to serialize runtime config TOML: {e}")))
}

/// Loads and validates [`RuntimeConfig`] from a TOML file on disk, returning
/// [`RuntimeConfig::default`] if the file does not exist yet.
pub fn load_runtime_config_file(path: &Path) -> Result<RuntimeConfig> {
    let _guard = CONFIG_FILE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    load_runtime_config_file_unlocked(path)
}

/// Atomically validates and saves [`RuntimeConfig`] to a TOML file on disk while
/// preserving any unrelated host-only sections (such as `[tray]`) already present.
///
/// Serialized in-process with [`update_runtime_config_file`] and
/// [`load_runtime_config_file`].
pub fn save_runtime_config_file(path: &Path, config: &RuntimeConfig) -> Result<()> {
    let _guard = CONFIG_FILE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    save_runtime_config_file_unlocked(path, config)
}

/// Atomically performs a serialized load -> mutate -> validate -> merge -> save
/// sequence on a TOML config file while preserving unrelated host-only sections.
pub fn update_runtime_config_file(
    path: &Path,
    mutate: &mut dyn FnMut(&mut RuntimeConfig) -> Result<()>,
) -> Result<RuntimeConfig> {
    let _guard = CONFIG_FILE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let mut cfg = load_runtime_config_file_unlocked(path)?;
    mutate(&mut cfg)?;
    cfg.validate()?;
    save_runtime_config_file_unlocked(path, &cfg)?;
    Ok(cfg)
}

fn load_runtime_config_file_unlocked(path: &Path) -> Result<RuntimeConfig> {
    match fs::read_to_string(path) {
        Ok(raw) => parse_runtime_config_toml(&raw),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(RuntimeConfig::default()),
        Err(source) => Err(RuntimeError::Io {
            path: Some(path.to_path_buf()),
            source,
        }),
    }
}

fn save_runtime_config_file_unlocked(path: &Path, config: &RuntimeConfig) -> Result<()> {
    config.validate()?;

    let existing = match fs::read_to_string(path) {
        Ok(raw) => Some(raw),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(source) => {
            return Err(RuntimeError::Io {
                path: Some(path.to_path_buf()),
                source,
            });
        }
    };

    let merged = merge_runtime_config_into_toml(existing.as_deref(), config)?;

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|source| RuntimeError::Io {
                path: Some(parent.to_path_buf()),
                source,
            })?;
        }
    }

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "config.toml".to_string());
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}.{seq}", std::process::id()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(merged.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(RuntimeError::Io {
            path: Some(tmp_path),
            source,
        });
    }

    if let Err(source) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(RuntimeError::Io {
            path: Some(path.to_path_buf()),
            source,
        });
    }

    Ok(())
}

fn set_or_remove_opt_str(table: &mut toml::Table, key: &str, value: Option<&str>) {
    match value {
        Some(v) => {
            table.insert(key.to_string(), toml::Value::String(v.to_string()));
        }
        None => {
            table.remove(key);
        }
    }
}

fn set_or_remove_opt_path(table: &mut toml::Table, key: &str, value: Option<&Path>) -> Result<()> {
    match value {
        Some(path) => {
            let s = path.to_str().ok_or_else(|| {
                RuntimeError::Config(format!(
                    "path for {key} is not valid UTF-8: {}",
                    path.display()
                ))
            })?;
            table.insert(key.to_string(), toml::Value::String(s.to_string()));
            Ok(())
        }
        None => {
            table.remove(key);
            Ok(())
        }
    }
}

fn ensure_child_table<'a>(
    root: &'a mut toml::Table,
    key: &str,
) -> Result<&'a mut toml::map::Map<String, toml::Value>> {
    let entry = root
        .entry(key.to_string())
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    entry.as_table_mut().ok_or_else(|| {
        RuntimeError::Config(format!(
            "expected TOML table for [{key}] in existing config"
        ))
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn toml_merge_preserves_host_only_tray_and_keystore_sections_across_updates_and_logout() {
        let initial_toml = r#"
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

[windows]
sync_root_id = "outpost-root-1"
"#;

        let mut cfg = parse_runtime_config_toml(initial_toml).unwrap();
        assert_eq!(
            cfg.account_key().unwrap().unwrap().user_id.as_str(),
            "usr_42"
        );
        assert_eq!(cfg.cache.cap, AutoCacheCap::Percent(20));
        assert!(!cfg.updates.check_enabled);

        // Update cache cap and clear account identity (as logout does).
        cfg.cache.cap = AutoCacheCap::FixedBytes(2 * 1024 * 1024 * 1024);
        cfg.clear_account_identity();

        let merged = merge_runtime_config_into_toml(Some(initial_toml), &cfg).unwrap();
        let raw_table: toml::Table = toml::from_str(&merged).unwrap();

        // Account identity & CA pin were cleared.
        assert!(!raw_table.contains_key("instance_url"));
        assert!(!raw_table.contains_key("user_id"));
        assert!(!raw_table.contains_key("ca_cert_path"));

        // User preferences and unrelated host-only sections remain intact.
        assert_eq!(
            raw_table.get("mountpoint").and_then(toml::Value::as_str),
            Some("/home/alice/Outpost Drive")
        );
        assert_eq!(
            raw_table
                .get("allow_file_keystore")
                .and_then(toml::Value::as_bool),
            Some(true)
        );
        assert_eq!(
            raw_table
                .get("systemd_credential_name")
                .and_then(toml::Value::as_str),
            Some("outpost-drive-keystore-key")
        );
        assert_eq!(
            raw_table
                .get("tray")
                .and_then(toml::Value::as_table)
                .and_then(|t| t.get("mode"))
                .and_then(toml::Value::as_str),
            Some("never")
        );
        assert_eq!(
            raw_table
                .get("windows")
                .and_then(toml::Value::as_table)
                .and_then(|t| t.get("sync_root_id"))
                .and_then(toml::Value::as_str),
            Some("outpost-root-1")
        );

        let reloaded = parse_runtime_config_toml(&merged).unwrap();
        assert_eq!(reloaded, cfg);
    }

    #[test]
    fn file_roundtrip_and_atomic_update_preserve_tray_section() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outpost-drive").join("config.toml");

        let default_cfg = load_runtime_config_file(&path).unwrap();
        assert_eq!(default_cfg, RuntimeConfig::default());
        assert!(default_cfg.updates.check_enabled);

        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "[tray]\nmode = \"always\"\n").unwrap();

        let cfg = RuntimeConfig {
            instance_url: Some("https://cloud.example.com".to_string()),
            user_id: Some("usr_7".to_string()),
            mountpoint: Some(tmp.path().join("Outpost Drive")),
            cache: RuntimeCacheConfig {
                cap: AutoCacheCap::Percent(15),
            },
            ..RuntimeConfig::default()
        };
        save_runtime_config_file(&path, &cfg).unwrap();

        let updated = update_runtime_config_file(&path, &mut |c| {
            c.cache.cap = AutoCacheCap::Percent(30);
            Ok(())
        })
        .unwrap();
        assert_eq!(updated.cache.cap, AutoCacheCap::Percent(30));

        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("[tray]"));
        assert!(raw.contains("mode = \"always\""));

        let reloaded = load_runtime_config_file(&path).unwrap();
        assert_eq!(reloaded, updated);
    }

    #[test]
    fn file_and_in_memory_stores_validate_partial_identity_and_cap_identically() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.toml");

        let partial = RuntimeConfig {
            instance_url: Some("https://cloud.example.com".to_string()),
            user_id: None,
            ..RuntimeConfig::default()
        };
        assert!(partial.account_key().is_err());
        assert!(partial.validate().is_err());
        assert!(merge_runtime_config_into_toml(None, &partial).is_err());
        assert!(save_runtime_config_file(&path, &partial).is_err());
        assert!(InMemoryRuntimeConfigStore::default()
            .save(&partial)
            .is_err());

        // Malformed file on disk with partial identity must fail load_runtime_config_file too.
        fs::write(&path, "instance_url = \"https://cloud.example.com\"\n").unwrap();
        assert!(load_runtime_config_file(&path).is_err());

        let bad_cap = RuntimeConfig {
            cache: RuntimeCacheConfig {
                cap: AutoCacheCap::Percent(101),
            },
            ..RuntimeConfig::default()
        };
        assert!(bad_cap.validate().is_err());
        assert!(merge_runtime_config_into_toml(None, &bad_cap).is_err());
        assert!(save_runtime_config_file(&path, &bad_cap).is_err());
        assert!(InMemoryRuntimeConfigStore::default()
            .save(&bad_cap)
            .is_err());
    }
}
