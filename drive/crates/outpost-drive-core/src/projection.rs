//! Shared Path-Status Projection for Outpost Drive (Tickets #1629, #1636 / ADR-0039).
//!
//! Owns the single canonical rule set for per-path sync states, ancestor attention
//! rollups, all-descendants folder hydration rollups, unified [`MountStatus`]
//! precedence, and right-click [`ContextAction`] eligibility shared across IPC
//! (`outpost-drive-ipc`) and OS mount status surfaces (such as Linux FUSE
//! `.outpost-drive-status.json`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::ignore::is_ignored_path;
use crate::offline::{
    is_local_temp_id, STATE_CONFLICT, STATE_FAILED, STATE_IN_PROGRESS, STATE_WAITING_JOB,
};
use crate::shares::format_unix_secs_rfc3339;
use crate::storage::{AccountStorage, AvailableOfflineMark, StatusOverlay, MAX_TEMP_ID_CHAIN_HOPS};
use crate::trash::is_trash_path;
use crate::tree::{EffectiveSyncedItem, EffectiveTree};

/// Maximum ancestor levels walked when propagating attention states or checking
/// recursive `Available Offline` marks/exclusions.
pub const MAX_ANCESTOR_WALK_DEPTH: usize = 128;

/// Maximum descendant nodes visited during folder hydration rollups.
pub const MAX_FOLDER_WALK_NODES: usize = 100_000;

/// Reserved virtual status filename ignored in directory projections.
const STATUS_METADATA_FILENAME: &str = ".outpost-drive-status.json";

/// Canonical per-path sync state consumed by Folio, Dolphin, Nautilus/Nemo/Caja,
/// Strata, Omarchy, Tauri, and CLI (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathSyncState {
    OnlineOnly,
    Downloading,
    Uploading,
    PendingChanges,
    AvailableOffline,
    Cached,
    Conflict,
    Error,
    Ignored,
    OutsideMount,
}

impl PathSyncState {
    /// Canonical Outpost user-facing vocabulary label (ADR-0039).
    pub fn display_label(self) -> &'static str {
        match self {
            Self::OnlineOnly => "Online only",
            Self::Downloading => "Syncing",
            Self::Uploading => "Syncing",
            Self::PendingChanges => "Pending Changes",
            Self::AvailableOffline => "Available Offline",
            Self::Cached => "Auto-cached",
            Self::Conflict => "Sync Conflict",
            Self::Error => "Sync Error",
            Self::Ignored => "Ignored",
            Self::OutsideMount => "Not in Outpost Drive",
        }
    }

    /// Canonical hicolor emblem icon name (circle family, Ticket #1298 / ADR-0039).
    /// `Cached`, `Ignored`, and `OutsideMount` intentionally carry no badge (`None`).
    pub fn emblem_name(self) -> Option<&'static str> {
        match self {
            Self::OnlineOnly => Some("emblem-outpost-online-only"),
            Self::Downloading => Some("emblem-outpost-downloading"),
            Self::Uploading | Self::PendingChanges => Some("emblem-outpost-uploading"),
            Self::AvailableOffline => Some("emblem-outpost-available-offline"),
            Self::Conflict | Self::Error => Some("emblem-outpost-conflict"),
            Self::Cached | Self::Ignored | Self::OutsideMount => None,
        }
    }
}

/// Unified top-level mount / sync state shared across IPC `DaemonStatus.sync.state`
/// and OS mount status files (such as `.outpost-drive-status.json`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MountStatus {
    #[default]
    Idle,
    Syncing,
    Paused,
    Offline,
    Locked,
    Error,
    SignedOut,
}

/// Canonical inputs for resolving top-level [`MountStatus`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MountStatusInputs<'a> {
    pub is_locked: bool,
    pub storage_error: bool,
    pub mount_status_override: Option<&'a str>,
    pub is_offline: bool,
    pub has_error: bool,
    pub has_syncing_activity: bool,
}

impl MountStatus {
    /// Canonical lowercase wire identifier matching serde serialization.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Syncing => "syncing",
            Self::Paused => "paused",
            Self::Offline => "offline",
            Self::Locked => "locked",
            Self::Error => "error",
            Self::SignedOut => "signed_out",
        }
    }

    /// Parses a host-supplied mount status override string (e.g., `"paused"`).
    /// Unknown values and `"signed_out"` are ignored (`None`).
    pub fn from_override_str(raw: &str) -> Option<Self> {
        match raw {
            "idle" => Some(Self::Idle),
            "syncing" => Some(Self::Syncing),
            "paused" => Some(Self::Paused),
            "locked" => Some(Self::Locked),
            "offline" => Some(Self::Offline),
            "error" => Some(Self::Error),
            _ => None,
        }
    }

    /// Resolves the canonical top-level [`MountStatus`] shared across IPC, runtime events,
    /// and OS mount status surfaces with strict precedence:
    /// `Locked` > `StorageError` (`Error`) > valid host override > `Offline` >
    /// `Error` (failed pending op or sync error) > `Syncing` > `Idle`.
    pub fn resolve(inputs: MountStatusInputs<'_>) -> Self {
        if inputs.is_locked {
            Self::Locked
        } else if inputs.storage_error {
            Self::Error
        } else if let Some(valid_override) = inputs
            .mount_status_override
            .and_then(Self::from_override_str)
        {
            valid_override
        } else if inputs.is_offline {
            Self::Offline
        } else if inputs.has_error {
            Self::Error
        } else if inputs.has_syncing_activity {
            Self::Syncing
        } else {
            Self::Idle
        }
    }
}

/// Canonical context-menu action identifiers shared across file managers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextActionId {
    MakeAvailableOffline,
    FreeUpSpace,
    CopyShareLink,
    ResolveConflicts,
    SyncNow,
}

/// State-aware context-menu action returned by `get_actions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextAction {
    pub id: ContextActionId,
    pub label: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Live OS-mount state shared between FUSE `.outpost-drive-status.json` rendering
/// and IPC `get_status_batch` / `get_actions` queries so both agree while files are
/// open for writing or mid-atomic-rename.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MountLiveState {
    /// Item IDs currently open for writing with unflushed dirty bytes.
    pub active_dirty_item_ids: HashSet<String>,
    /// Item IDs temporarily hidden by an in-progress atomic backup rename (e.g. Vim/Emacs swap save).
    pub vacated_item_ids: HashSet<String>,
    /// Optional host-supplied mount status override (e.g., `"paused"`).
    pub mount_status_override: Option<String>,
}

/// Environmental inputs accompanying a [`PathStatusProjection`] evaluation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectionEnv {
    /// Live OS-mount state snapshot.
    pub live: MountLiveState,
    /// `true` when operating without server connectivity.
    pub is_offline: bool,
    /// `true` when the sync engine / runtime has an active sync error.
    pub has_sync_error: bool,
    /// `true` when reading durable status or hydration storage failed.
    pub storage_error: bool,
}

impl ProjectionEnv {
    /// Creates an online environment with empty live mount state.
    pub fn online() -> Self {
        Self::default()
    }

    /// Creates an offline environment with empty live mount state.
    pub fn offline() -> Self {
        Self {
            is_offline: true,
            ..Self::default()
        }
    }

    /// Attaches a live OS-mount state snapshot.
    pub fn with_live(mut self, live: MountLiveState) -> Self {
        self.live = live;
        self
    }

    /// Sets whether an active sync error exists.
    pub fn with_sync_error(mut self, has_sync_error: bool) -> Self {
        self.has_sync_error = has_sync_error;
        self
    }

    /// Sets whether a storage read error occurred.
    pub fn with_storage_error(mut self, storage_error: bool) -> Self {
        self.storage_error = storage_error;
        self
    }
}

/// Per-file local hydration verdict computed in bulk by `HydrationStore` / `ContentCache`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct FileHydrationVerdict {
    /// Durable `Available Offline` file exists on disk and matches the current remote version.
    pub offline_hydrated: bool,
    /// Disposable auto-cache holds a complete copy matching the current remote version.
    pub cached_complete: bool,
}

impl FileHydrationVerdict {
    /// File is cloud-only (neither offline-hydrated nor completely auto-cached).
    pub const ONLINE_ONLY: Self = Self {
        offline_hydrated: false,
        cached_complete: false,
    };

    /// File has a complete, up-to-date auto-cached copy.
    pub const CACHED_COMPLETE: Self = Self {
        offline_hydrated: false,
        cached_complete: true,
    };

    /// File has a materialized, up-to-date durable `Available Offline` copy on disk.
    pub const OFFLINE_HYDRATED: Self = Self {
        offline_hydrated: true,
        cached_complete: false,
    };

    /// Returns `true` when the file is locally available in either durable
    /// `Available Offline` storage or a complete auto-cache copy.
    pub const fn is_locally_available(self) -> bool {
        self.offline_hydrated || self.cached_complete
    }
}

/// Immutable, O(1)-cloneable snapshot of per-file hydration verdicts across an [`EffectiveTree`].
///
/// Items absent from the internal map default to [`FileHydrationVerdict::ONLINE_ONLY`], keeping
/// memory small even on 100,000-item Workspaces.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HydrationSnapshot {
    verdicts: Arc<HashMap<String, FileHydrationVerdict>>,
}

impl HydrationSnapshot {
    /// Creates an empty snapshot where every item defaults to [`FileHydrationVerdict::ONLINE_ONLY`].
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a snapshot from an explicit map of non-default verdicts.
    pub fn from_map(verdicts: HashMap<String, FileHydrationVerdict>) -> Self {
        Self {
            verdicts: Arc::new(verdicts),
        }
    }

    /// Inserts or replaces the verdict for `item_id` (copy-on-write if shared).
    pub fn insert(&mut self, item_id: impl Into<String>, verdict: FileHydrationVerdict) {
        let map = Arc::make_mut(&mut self.verdicts);
        if verdict == FileHydrationVerdict::ONLINE_ONLY {
            map.remove(&item_id.into());
        } else {
            map.insert(item_id.into(), verdict);
        }
    }

    /// Looks up the hydration verdict for `item_id`, defaulting to [`FileHydrationVerdict::ONLINE_ONLY`].
    pub fn verdict(&self, item_id: &str) -> FileHydrationVerdict {
        self.verdicts
            .get(item_id)
            .copied()
            .unwrap_or(FileHydrationVerdict::ONLINE_ONLY)
    }

    /// Returns the number of items with non-default hydration verdicts.
    pub fn len(&self) -> usize {
        self.verdicts.len()
    }

    /// Returns `true` when no items have non-default hydration verdicts.
    pub fn is_empty(&self) -> bool {
        self.verdicts.is_empty()
    }

    /// Iterates over stored `(item_id, verdict)` pairs.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &FileHydrationVerdict)> {
        self.verdicts.iter().map(|(k, v)| (k.as_str(), v))
    }

    /// Returns the backing allocation pointer (useful in tests to verify zero-copy cache hits).
    #[cfg(test)]
    pub(crate) fn backing_ptr(&self) -> *const HashMap<String, FileHydrationVerdict> {
        Arc::as_ptr(&self.verdicts)
    }
}

/// Projected status of one caller-requested path inside or outside the mount.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedPathStatus {
    pub path: String,
    pub rel_path: Option<String>,
    pub item_id: Option<String>,
    pub kind: Option<String>,
    pub sync_state: PathSyncState,
    pub display_label: String,
    pub emblem: Option<String>,
    pub available_offline: bool,
    pub has_pending_changes: bool,
    pub has_conflict: bool,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<String>,
}

/// Projected status of one visible entry inside a mounted directory (consumed by
/// OS mount status serializers such as `.outpost-drive-status.json`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedDirectoryEntry {
    pub name: String,
    pub rel_path: String,
    pub item_id: Option<String>,
    pub is_dir: bool,
    pub sync_state: PathSyncState,
    pub available_offline: bool,
    pub has_pending_changes: bool,
    pub has_conflict: bool,
}

/// Canonical Path-Status Projection combining an [`EffectiveTree`], durable [`StatusOverlay`],
/// bulk [`HydrationSnapshot`], and [`ProjectionEnv`] into one consistent view for both IPC
/// and OS mount status surfaces.
pub struct PathStatusProjection<'a> {
    tree: &'a EffectiveTree,
    overlay: StatusOverlay,
    hydration: HydrationSnapshot,
    temp_id_mappings: HashMap<String, String>,
    env: ProjectionEnv,
    marks_map: BTreeMap<String, AvailableOfflineMark>,
    exclusions: BTreeSet<String>,
    vacated_item_ids: HashSet<String>,
    conflict_op_item_ids: HashSet<String>,
    conflict_item_ids: HashSet<String>,
    conflict_rel_paths: HashSet<String>,
    error_item_ids: HashSet<String>,
    error_rel_paths: HashSet<String>,
    uploading_item_ids: HashSet<String>,
    uploading_rel_paths: HashSet<String>,
    pending_item_ids: HashSet<String>,
    pending_rel_paths: HashSet<String>,
    has_any_conflict: bool,
    has_any_error: bool,
    has_any_uploading: bool,
    has_any_pending: bool,
    non_conflict_pending_count: usize,
    has_unhydrated_offline_marks: bool,
}

impl<'a> PathStatusProjection<'a> {
    /// Builds a [`PathStatusProjection`] directly from an [`EffectiveTree`] and [`AccountStorage`].
    ///
    /// If reading durable status state (`load_status_overlay` or temp-ID mappings) fails,
    /// records `storage_error = true` so [`Self::mount_status`] visibly surfaces
    /// [`MountStatus::Error`] instead of silently falling back to defaults.
    pub fn from_tree_and_storage(
        tree: &'a EffectiveTree,
        storage: &AccountStorage,
        hydration: HydrationSnapshot,
        mut env: ProjectionEnv,
    ) -> Self {
        let overlay = match storage.load_status_overlay() {
            Ok(overlay) => overlay,
            Err(_) => {
                env.storage_error = true;
                StatusOverlay::default()
            }
        };
        let temp_id_mappings = match storage.load_all_temp_id_mappings() {
            Ok(map) => map,
            Err(_) => {
                env.storage_error = true;
                HashMap::new()
            }
        };
        Self::from_parts(tree, overlay, hydration, temp_id_mappings, env)
    }

    /// Builds a [`PathStatusProjection`] from pre-loaded pure components (zero I/O).
    pub fn from_parts(
        tree: &'a EffectiveTree,
        overlay: StatusOverlay,
        hydration: HydrationSnapshot,
        temp_id_mappings: HashMap<String, String>,
        env: ProjectionEnv,
    ) -> Self {
        let mut marks_map: BTreeMap<String, AvailableOfflineMark> = BTreeMap::new();
        for mark in &overlay.available_offline_marks {
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, &mark.item_id);
            marks_map.insert(resolved, mark.clone());
        }

        let mut exclusions: BTreeSet<String> = BTreeSet::new();
        for raw_id in &overlay.available_offline_exclusions {
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, raw_id);
            if resolved != *raw_id {
                exclusions.insert(raw_id.clone());
            }
            exclusions.insert(resolved);
        }

        let mut vacated_item_ids: HashSet<String> =
            HashSet::with_capacity(env.live.vacated_item_ids.len());
        for raw_id in &env.live.vacated_item_ids {
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, raw_id);
            vacated_item_ids.insert(resolved);
            vacated_item_ids.insert(raw_id.clone());
        }

        let has_any_conflict = !overlay.conflicts.is_empty();
        let mut conflict_item_ids = HashSet::with_capacity(overlay.conflicts.len());
        let mut conflict_rel_paths = HashSet::with_capacity(overlay.conflicts.len());
        for conflict in &overlay.conflicts {
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, &conflict.item_id);
            insert_item_and_ancestors(
                &resolved,
                tree,
                &mut conflict_item_ids,
                &mut conflict_rel_paths,
            );
            if resolved != conflict.item_id {
                insert_item_and_ancestors(
                    &conflict.item_id,
                    tree,
                    &mut conflict_item_ids,
                    &mut conflict_rel_paths,
                );
            }
            insert_path_and_ancestors(&conflict.local_path, &mut conflict_rel_paths);
        }

        let mut conflict_op_item_ids = HashSet::new();
        let mut error_item_ids = HashSet::new();
        let mut error_rel_paths = HashSet::new();
        let mut uploading_item_ids = HashSet::new();
        let mut uploading_rel_paths = HashSet::new();
        let mut pending_item_ids = HashSet::new();
        let mut pending_rel_paths = HashSet::new();
        let mut has_any_error = false;
        let mut has_any_uploading = false;
        let mut has_any_pending = false;
        let mut non_conflict_pending_count = 0usize;

        for op in &overlay.pending_changes {
            if op.state == STATE_CONFLICT {
                if let Some(raw_id) = op.item_id.as_deref() {
                    let resolved = resolve_temp_id_in_map(&temp_id_mappings, raw_id);
                    if resolved != raw_id {
                        conflict_op_item_ids.insert(raw_id.to_string());
                    }
                    conflict_op_item_ids.insert(resolved);
                }
                continue;
            }
            non_conflict_pending_count += 1;

            let (target_ids, target_paths) = if op.state == STATE_FAILED {
                has_any_error = true;
                (&mut error_item_ids, &mut error_rel_paths)
            } else if matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB) {
                has_any_uploading = true;
                (&mut uploading_item_ids, &mut uploading_rel_paths)
            } else {
                has_any_pending = true;
                (&mut pending_item_ids, &mut pending_rel_paths)
            };

            let mut found_in_tree = false;
            if let Some(raw_id) = op.item_id.as_deref() {
                let resolved = resolve_temp_id_in_map(&temp_id_mappings, raw_id);
                if tree.get_item(&resolved).is_some() {
                    found_in_tree = true;
                }
                insert_item_and_ancestors(&resolved, tree, target_ids, target_paths);
                if resolved != raw_id {
                    if tree.get_item(raw_id).is_some() {
                        found_in_tree = true;
                    }
                    insert_item_and_ancestors(raw_id, tree, target_ids, target_paths);
                }
            }
            if let Some(local_path) = op.local_path.as_deref() {
                insert_path_and_ancestors(local_path, target_paths);
            } else if !found_in_tree {
                if let Some(parent_raw) = op.parent_id.as_deref() {
                    let resolved_parent = resolve_temp_id_in_map(&temp_id_mappings, parent_raw);
                    insert_item_and_ancestors(&resolved_parent, tree, target_ids, target_paths);
                }
            }
        }

        // Propagate staged payloads from overlay items to their ancestors as `PendingChanges`,
        // skipping items whose staged payload belongs solely to a `STATE_CONFLICT` op
        // (any co-existing non-conflict op or active dirty handle is propagated by its own loop).
        for staged in tree.staged_items() {
            if is_ignored_path(&staged.rel_path)
                || is_trash_path(&staged.rel_path)
                || vacated_item_ids.contains(&staged.id)
            {
                continue;
            }
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, &staged.id);
            if conflict_op_item_ids.contains(&resolved) || conflict_op_item_ids.contains(&staged.id)
            {
                continue;
            }
            has_any_pending = true;
            insert_item_and_ancestors(
                &resolved,
                tree,
                &mut pending_item_ids,
                &mut pending_rel_paths,
            );
            if resolved != staged.id {
                insert_item_and_ancestors(
                    &staged.id,
                    tree,
                    &mut pending_item_ids,
                    &mut pending_rel_paths,
                );
            }
            insert_path_and_ancestors(&staged.rel_path, &mut pending_rel_paths);
        }

        // Propagate live open dirty file handles as `PendingChanges`.
        for dirty_raw in &env.live.active_dirty_item_ids {
            has_any_pending = true;
            let resolved = resolve_temp_id_in_map(&temp_id_mappings, dirty_raw);
            insert_item_and_ancestors(
                &resolved,
                tree,
                &mut pending_item_ids,
                &mut pending_rel_paths,
            );
            if resolved != *dirty_raw {
                insert_item_and_ancestors(
                    dirty_raw,
                    tree,
                    &mut pending_item_ids,
                    &mut pending_rel_paths,
                );
            }
        }

        let mut projection = Self {
            tree,
            overlay,
            hydration,
            temp_id_mappings,
            env,
            marks_map,
            exclusions,
            vacated_item_ids,
            conflict_op_item_ids,
            conflict_item_ids,
            conflict_rel_paths,
            error_item_ids,
            error_rel_paths,
            uploading_item_ids,
            uploading_rel_paths,
            pending_item_ids,
            pending_rel_paths,
            has_any_conflict,
            has_any_error,
            has_any_uploading,
            has_any_pending,
            non_conflict_pending_count,
            has_unhydrated_offline_marks: false,
        };

        projection.has_unhydrated_offline_marks = projection.compute_has_unhydrated_offline_marks();
        projection
    }

    /// Unified canonical [`MountStatus`] shared across IPC and OS mount status surfaces:
    /// `Locked` > `StorageError` (`Error`) > valid host override > `Offline` >
    /// `Error` (failed pending op or sync error) > `Syncing` > `Idle`.
    pub fn mount_status(&self) -> MountStatus {
        MountStatus::resolve(MountStatusInputs {
            is_locked: self.is_locked(),
            storage_error: self.env.storage_error,
            mount_status_override: self.mount_status_override(),
            is_offline: self.env.is_offline,
            has_error: self.has_error(),
            has_syncing_activity: self.has_syncing_activity(),
        })
    }

    /// Returns `true` when the durable overlay indicates the account is locked.
    pub fn is_locked(&self) -> bool {
        self.overlay.is_locked()
    }

    /// Returns the raw host-supplied mount status override string, if set.
    pub fn mount_status_override(&self) -> Option<&str> {
        self.env.live.mount_status_override.as_deref()
    }

    /// Returns `true` when either a pending operation failed or the sync engine
    /// reported an active sync error.
    pub fn has_error(&self) -> bool {
        self.has_any_error || self.env.has_sync_error
    }

    /// Returns `true` when any active `Available Offline` mark is not yet hydrated
    /// locally (independent of current online/offline connectivity).
    pub fn has_unhydrated_offline_marks(&self) -> bool {
        self.has_unhydrated_offline_marks
    }

    /// Returns `true` when online and at least one `Available Offline` mark is still
    /// waiting to finish downloading locally.
    pub fn has_downloading_offline(&self) -> bool {
        !self.env.is_offline && self.has_unhydrated_offline_marks
    }

    /// Returns `true` when the projection itself has uploading, queued pending changes,
    /// or online `Available Offline` downloads in progress.
    pub fn has_syncing_activity(&self) -> bool {
        self.has_any_uploading
            || self.non_conflict_pending_count > 0
            || self.has_downloading_offline()
    }

    /// Number of unresolved conflicts in the durable overlay.
    pub fn conflict_count(&self) -> usize {
        self.overlay.conflicts.len()
    }

    /// Number of non-conflict `Pending Changes` in the durable overlay.
    pub fn pending_count(&self) -> usize {
        self.non_conflict_pending_count
    }

    /// Returns `true` when reading durable status state failed.
    pub fn has_storage_error(&self) -> bool {
        self.env.storage_error
    }

    /// Returns `true` when this projection was evaluated in offline mode.
    pub fn is_offline(&self) -> bool {
        self.env.is_offline
    }

    /// Projects the status of a batch of raw paths relative to `mountpoint`.
    pub fn project_paths(
        &self,
        mountpoint: &Path,
        raw_paths: &[String],
    ) -> Vec<ProjectedPathStatus> {
        raw_paths
            .iter()
            .map(|p| self.project_path(mountpoint, p))
            .collect()
    }

    /// Projects the status of one raw path (absolute under `mountpoint` or relative to it).
    pub fn project_path(&self, mountpoint: &Path, raw_path: &str) -> ProjectedPathStatus {
        let Some(rel_path) = resolve_rel_path(mountpoint, raw_path) else {
            return make_status(
                raw_path,
                None,
                None,
                None,
                PathSyncState::OutsideMount,
                false,
                false,
                false,
                None,
                None,
            );
        };

        if !rel_path.is_empty() && (is_ignored_path(&rel_path) || is_trash_path(&rel_path)) {
            return make_status(
                raw_path,
                Some(rel_path),
                None,
                None,
                PathSyncState::Ignored,
                false,
                false,
                false,
                None,
                None,
            );
        }

        if rel_path.is_empty() {
            let has_pending_changes =
                self.has_any_error || self.has_any_uploading || self.has_any_pending;
            let sync_state = if self.has_any_conflict {
                PathSyncState::Conflict
            } else if self.has_any_error {
                PathSyncState::Error
            } else if self.has_any_uploading {
                PathSyncState::Uploading
            } else if self.has_any_pending {
                PathSyncState::PendingChanges
            } else {
                PathSyncState::Cached
            };
            return make_status(
                raw_path,
                Some(String::new()),
                None,
                Some("folder".to_string()),
                sync_state,
                false,
                has_pending_changes,
                self.has_any_conflict,
                None,
                None,
            );
        }

        let item = self
            .tree
            .find_by_rel_path(&rel_path)
            .filter(|node| !self.is_vacated(&node.id));

        if let Some(node) = item {
            let classified = self.classify_effective_item(node);
            let public_item_id =
                (!is_local_temp_id(&classified.resolved_id)).then_some(classified.resolved_id);
            return make_status(
                raw_path,
                Some(rel_path),
                public_item_id,
                Some(if node.is_dir { "folder" } else { "file" }.to_string()),
                classified.sync_state,
                classified.available_offline,
                classified.has_pending_changes,
                classified.has_conflict,
                Some(node.size_bytes),
                format_item_modified_at(node),
            );
        }

        let has_conflict = self.conflict_rel_paths.contains(&rel_path);
        let has_error = self.error_rel_paths.contains(&rel_path);
        let has_uploading = self.uploading_rel_paths.contains(&rel_path);
        let has_pending = self.pending_rel_paths.contains(&rel_path);
        let has_pending_changes = has_error || has_uploading || has_pending;

        let sync_state = if has_conflict {
            PathSyncState::Conflict
        } else if has_error {
            PathSyncState::Error
        } else if has_uploading {
            PathSyncState::Uploading
        } else if has_pending {
            PathSyncState::PendingChanges
        } else {
            PathSyncState::OnlineOnly
        };

        make_status(
            raw_path,
            Some(rel_path),
            None,
            None,
            sync_state,
            false,
            has_pending_changes,
            has_conflict,
            None,
            None,
        )
    }

    /// Projects all visible entries inside one mounted directory (`synced_parent_id == Some("")`
    /// for mount root) merged with local ignored children, in deterministic name order.
    pub fn project_directory(
        &self,
        synced_parent_id: Option<&str>,
        local_ignored_children: &[(String, bool)],
    ) -> BTreeMap<String, ProjectedDirectoryEntry> {
        let mut entries = BTreeMap::new();

        if let Some(parent_id) = synced_parent_id {
            for child in self.tree.children_of(parent_id) {
                if is_ignored_path(&child.rel_path)
                    || is_trash_path(&child.rel_path)
                    || self.is_vacated(&child.id)
                    || child.name == STATUS_METADATA_FILENAME
                {
                    continue;
                }
                let classified = self.classify_effective_item(child);
                let public_item_id =
                    (!is_local_temp_id(&classified.resolved_id)).then_some(classified.resolved_id);
                entries.insert(
                    child.name.clone(),
                    ProjectedDirectoryEntry {
                        name: child.name.clone(),
                        rel_path: child.rel_path.clone(),
                        item_id: public_item_id,
                        is_dir: child.is_dir,
                        sync_state: classified.sync_state,
                        available_offline: classified.available_offline,
                        has_pending_changes: classified.has_pending_changes,
                        has_conflict: classified.has_conflict,
                    },
                );
            }
        }

        let parent_rel = synced_parent_id.and_then(|pid| {
            if pid.is_empty() {
                Some("")
            } else {
                self.tree.get_item(pid).map(|n| n.rel_path.as_str())
            }
        });
        for (name, is_dir) in local_ignored_children {
            if name == STATUS_METADATA_FILENAME || entries.contains_key(name) {
                continue;
            }
            let rel_path = match parent_rel {
                Some(p) if !p.is_empty() => format!("{p}/{name}"),
                _ => name.clone(),
            };
            entries.insert(
                name.clone(),
                ProjectedDirectoryEntry {
                    name: name.clone(),
                    rel_path,
                    item_id: None,
                    is_dir: *is_dir,
                    sync_state: PathSyncState::Ignored,
                    available_offline: false,
                    has_pending_changes: false,
                    has_conflict: false,
                },
            );
        }

        entries
    }

    /// Computes canonical right-click context actions for the selected projected statuses.
    ///
    /// Preserves the exact four existing actions (`MakeAvailableOffline`, `FreeUpSpace`,
    /// `CopyShareLink`, `ResolveConflicts`) without ever adding `SyncNow`.
    pub fn context_actions(statuses: &[ProjectedPathStatus]) -> Vec<ContextAction> {
        let in_mount: Vec<&ProjectedPathStatus> = statuses
            .iter()
            .filter(|s| {
                !matches!(
                    s.sync_state,
                    PathSyncState::OutsideMount | PathSyncState::Ignored
                )
            })
            .collect();

        if in_mount.is_empty() {
            return Vec::new();
        }

        let mut actions = Vec::new();
        let any_not_offline = in_mount.iter().any(|s| !s.available_offline);
        if any_not_offline {
            actions.push(ContextAction {
                id: ContextActionId::MakeAvailableOffline,
                label: "Make Available Offline".to_string(),
                enabled: true,
                reason: None,
            });
        }

        let any_evictable = in_mount
            .iter()
            .any(|s| s.available_offline || matches!(s.sync_state, PathSyncState::Cached));
        if any_evictable {
            let blocked_by_pending = in_mount.iter().all(|s| s.has_pending_changes);
            actions.push(ContextAction {
                id: ContextActionId::FreeUpSpace,
                label: "Free Up Space".to_string(),
                enabled: !blocked_by_pending,
                reason: blocked_by_pending
                    .then(|| "Wait for Pending Changes to finish syncing first".to_string()),
            });
        }

        if in_mount.len() == 1 && in_mount[0].item_id.is_some() {
            actions.push(ContextAction {
                id: ContextActionId::CopyShareLink,
                label: "Copy Share Link".to_string(),
                enabled: true,
                reason: None,
            });
        }

        if in_mount.iter().any(|s| s.has_conflict) {
            actions.push(ContextAction {
                id: ContextActionId::ResolveConflicts,
                label: "Resolve conflicts".to_string(),
                enabled: true,
                reason: None,
            });
        }

        actions
    }

    fn resolve_id(&self, raw_id: &str) -> String {
        resolve_temp_id_in_map(&self.temp_id_mappings, raw_id)
    }

    fn is_vacated(&self, raw_id: &str) -> bool {
        if self.vacated_item_ids.is_empty() {
            return false;
        }
        if self.vacated_item_ids.contains(raw_id) {
            return true;
        }
        if is_local_temp_id(raw_id) {
            let resolved = self.resolve_id(raw_id);
            return self.vacated_item_ids.contains(&resolved);
        }
        false
    }

    fn verdict_for(&self, raw_id: &str, resolved_id: &str) -> FileHydrationVerdict {
        let v = self.hydration.verdict(resolved_id);
        if v == FileHydrationVerdict::ONLINE_ONLY && resolved_id != raw_id {
            self.hydration.verdict(raw_id)
        } else {
            v
        }
    }

    fn classify_effective_item(&self, item: &EffectiveSyncedItem) -> ClassifiedItem {
        let resolved_id = self.resolve_id(&item.id);
        let has_conflict = self.conflict_item_ids.contains(&resolved_id)
            || self.conflict_item_ids.contains(&item.id)
            || self.conflict_rel_paths.contains(&item.rel_path);
        let has_error = self.error_item_ids.contains(&resolved_id)
            || self.error_item_ids.contains(&item.id)
            || self.error_rel_paths.contains(&item.rel_path);
        let has_uploading = self.uploading_item_ids.contains(&resolved_id)
            || self.uploading_item_ids.contains(&item.id)
            || self.uploading_rel_paths.contains(&item.rel_path);
        let staged_counts_as_pending = item.staged_payload_path.is_some()
            && !self.conflict_op_item_ids.contains(&resolved_id)
            && !self.conflict_op_item_ids.contains(&item.id);
        let has_pending = self.pending_item_ids.contains(&resolved_id)
            || self.pending_item_ids.contains(&item.id)
            || self.pending_rel_paths.contains(&item.rel_path)
            || staged_counts_as_pending;
        let has_pending_changes = has_error || has_uploading || has_pending;

        let available_offline = self.is_effectively_offline(&item.id, &resolved_id);

        let sync_state = if has_conflict {
            PathSyncState::Conflict
        } else if has_error {
            PathSyncState::Error
        } else if has_uploading {
            PathSyncState::Uploading
        } else if has_pending {
            PathSyncState::PendingChanges
        } else {
            self.classify_hydrated_state(item, &resolved_id, available_offline)
        };

        ClassifiedItem {
            resolved_id,
            sync_state,
            available_offline,
            has_pending_changes,
            has_conflict,
        }
    }

    fn classify_hydrated_state(
        &self,
        item: &EffectiveSyncedItem,
        resolved_id: &str,
        effectively_offline: bool,
    ) -> PathSyncState {
        if item.is_dir {
            if effectively_offline {
                return if self.is_offline_folder_hydrated(item) {
                    PathSyncState::AvailableOffline
                } else {
                    PathSyncState::Downloading
                };
            }

            // Ordinary (non-offline) folder: `Cached` when empty or every non-ignored,
            // non-trash, non-vacated, non-staged descendant file is locally available;
            // otherwise `OnlineOnly`.
            let mut stack = vec![item.id.as_str()];
            let mut visited = 0usize;
            while let Some(dir_id) = stack.pop() {
                if visited >= MAX_FOLDER_WALK_NODES {
                    break;
                }
                for child in self.tree.children_of(dir_id) {
                    visited += 1;
                    if visited > MAX_FOLDER_WALK_NODES {
                        break;
                    }
                    if is_ignored_path(&child.rel_path)
                        || is_trash_path(&child.rel_path)
                        || self.is_vacated(&child.id)
                    {
                        continue;
                    }
                    if child.is_dir {
                        stack.push(child.id.as_str());
                        continue;
                    }
                    if child.staged_payload_path.is_some() {
                        continue;
                    }
                    let cid = self.resolve_id(&child.id);
                    let verdict = self.verdict_for(&child.id, &cid);
                    if !verdict.is_locally_available() {
                        return PathSyncState::OnlineOnly;
                    }
                }
            }
            return PathSyncState::Cached;
        }

        let verdict = self.verdict_for(&item.id, resolved_id);
        if effectively_offline {
            if verdict.offline_hydrated {
                PathSyncState::AvailableOffline
            } else {
                PathSyncState::Downloading
            }
        } else if verdict.cached_complete {
            PathSyncState::Cached
        } else {
            PathSyncState::OnlineOnly
        }
    }

    fn is_offline_folder_hydrated(&self, folder: &EffectiveSyncedItem) -> bool {
        let mut stack = vec![folder.id.as_str()];
        let mut visited = 0usize;
        while let Some(dir_id) = stack.pop() {
            if visited >= MAX_FOLDER_WALK_NODES {
                break;
            }
            for child in self.tree.children_of(dir_id) {
                visited += 1;
                if visited > MAX_FOLDER_WALK_NODES {
                    break;
                }
                if is_ignored_path(&child.rel_path)
                    || is_trash_path(&child.rel_path)
                    || self.is_vacated(&child.id)
                {
                    continue;
                }
                if child.is_dir {
                    stack.push(child.id.as_str());
                    continue;
                }
                if child.remote.is_none() {
                    continue;
                }
                let cid = self.resolve_id(&child.id);
                if !self.is_effectively_offline(&child.id, &cid) {
                    continue;
                }
                if !self.verdict_for(&child.id, &cid).offline_hydrated {
                    return false;
                }
            }
        }
        true
    }

    fn is_effectively_offline(&self, raw_id: &str, resolved_id: &str) -> bool {
        if self.exclusions.contains(resolved_id) || self.exclusions.contains(raw_id) {
            return false;
        }
        if self.marks_map.contains_key(resolved_id) || self.marks_map.contains_key(raw_id) {
            return true;
        }
        let mut cur = self
            .tree
            .get_item(resolved_id)
            .or_else(|| self.tree.get_item(raw_id))
            .map(|i| i.parent_id.as_str())
            .unwrap_or("");
        let mut depth = 0usize;
        while !cur.is_empty() && depth < MAX_ANCESTOR_WALK_DEPTH {
            let cur_resolved = self.resolve_id(cur);
            if self.exclusions.contains(&cur_resolved) || self.exclusions.contains(cur) {
                return false;
            }
            if let Some(mark) = self
                .marks_map
                .get(&cur_resolved)
                .or_else(|| self.marks_map.get(cur))
            {
                if mark.recursive {
                    return true;
                }
            }
            cur = self
                .tree
                .get_item(&cur_resolved)
                .or_else(|| self.tree.get_item(cur))
                .map(|i| i.parent_id.as_str())
                .unwrap_or("");
            depth += 1;
        }
        false
    }

    fn compute_has_unhydrated_offline_marks(&self) -> bool {
        if self.marks_map.is_empty() {
            return false;
        }
        for item_id in self.marks_map.keys() {
            if self.exclusions.contains(item_id) {
                continue;
            }
            if let Some(item) = self.tree.get_item(item_id) {
                if is_ignored_path(&item.rel_path)
                    || is_trash_path(&item.rel_path)
                    || self.is_vacated(&item.id)
                {
                    continue;
                }
                if item.is_dir {
                    if !self.is_offline_folder_hydrated(item) {
                        return true;
                    }
                } else if !self.verdict_for(&item.id, item_id).offline_hydrated {
                    return true;
                }
            } else if !self.hydration.verdict(item_id).offline_hydrated {
                return true;
            }
        }
        false
    }
}

struct ClassifiedItem {
    resolved_id: String,
    sync_state: PathSyncState,
    available_offline: bool,
    has_pending_changes: bool,
    has_conflict: bool,
}

#[allow(clippy::too_many_arguments)]
fn make_status(
    raw_path: &str,
    rel_path: Option<String>,
    item_id: Option<String>,
    kind: Option<String>,
    sync_state: PathSyncState,
    available_offline: bool,
    has_pending_changes: bool,
    has_conflict: bool,
    size_bytes: Option<u64>,
    modified_at: Option<String>,
) -> ProjectedPathStatus {
    ProjectedPathStatus {
        path: raw_path.to_string(),
        rel_path,
        item_id,
        kind,
        sync_state,
        display_label: sync_state.display_label().to_string(),
        emblem: sync_state.emblem_name().map(str::to_string),
        available_offline,
        has_pending_changes,
        has_conflict,
        size_bytes,
        modified_at,
    }
}

/// Normalizes a caller-supplied path against `mountpoint`, returning `None` for paths
/// outside `mountpoint` or containing parent-directory (`..`) traversals.
pub fn resolve_rel_path(mountpoint: &Path, raw_path: &str) -> Option<String> {
    let p = Path::new(raw_path);
    let rel = if p.is_absolute() {
        p.strip_prefix(mountpoint).ok()?
    } else {
        p
    };
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

fn resolve_temp_id_in_map(mappings: &HashMap<String, String>, raw_id: &str) -> String {
    if !is_local_temp_id(raw_id) || mappings.is_empty() {
        return raw_id.to_string();
    }
    let mut current = raw_id.to_string();
    let mut seen = BTreeSet::new();
    seen.insert(current.clone());
    let mut hops = 0usize;
    while is_local_temp_id(&current) && hops < MAX_TEMP_ID_CHAIN_HOPS {
        match mappings.get(&current) {
            Some(mapped) if seen.insert(mapped.clone()) => {
                current = mapped.clone();
                hops += 1;
            }
            _ => break,
        }
    }
    current
}

fn insert_path_and_ancestors(raw_path: &str, out: &mut HashSet<String>) {
    let trimmed = raw_path.trim_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let mut cur = trimmed;
    let mut depth = 0usize;
    while depth < MAX_ANCESTOR_WALK_DEPTH {
        out.insert(cur.to_string());
        depth += 1;
        match cur.rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => cur = parent,
            _ => break,
        }
    }
}

fn insert_item_and_ancestors(
    item_id: &str,
    tree: &EffectiveTree,
    out_ids: &mut HashSet<String>,
    out_paths: &mut HashSet<String>,
) {
    let mut cur = item_id;
    let mut visited = 0usize;
    while !cur.is_empty() && visited < MAX_ANCESTOR_WALK_DEPTH {
        if !out_ids.insert(cur.to_string()) {
            break;
        }
        visited += 1;
        let Some(node) = tree.get_item(cur) else {
            break;
        };
        let trimmed = node.rel_path.trim_matches('/');
        if !trimmed.is_empty() {
            out_paths.insert(trimmed.to_string());
        }
        if !node.parent_id.is_empty() && tree.get_item(&node.parent_id).is_none() {
            // Orphan parent not present in tree: still mark remaining path ancestors
            // within the 128-level depth budget.
            if let Some((parent_path, _)) = trimmed.rsplit_once('/') {
                insert_path_and_ancestors_capped(
                    parent_path,
                    MAX_ANCESTOR_WALK_DEPTH.saturating_sub(visited),
                    out_paths,
                );
            }
            break;
        }
        cur = node.parent_id.as_str();
    }
}

fn insert_path_and_ancestors_capped(raw_path: &str, max_levels: usize, out: &mut HashSet<String>) {
    let trimmed = raw_path.trim_matches('/');
    if trimmed.is_empty() || max_levels == 0 {
        return;
    }
    let mut cur = trimmed;
    let mut depth = 0usize;
    while depth < max_levels {
        if !out.insert(cur.to_string()) {
            break;
        }
        depth += 1;
        match cur.rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => cur = parent,
            _ => break,
        }
    }
}

fn format_item_modified_at(item: &EffectiveSyncedItem) -> Option<String> {
    if let Some(remote) = item.remote.as_ref() {
        return remote.modified_at.clone();
    }
    system_time_to_rfc3339(item.modified_at)
}

fn system_time_to_rfc3339(time: SystemTime) -> Option<String> {
    const MIN_RFC3339_SECS: i64 = -62_167_219_200; // 0000-01-01T00:00:00Z
    const MAX_RFC3339_SECS: i64 = 253_402_300_799; // 9999-12-31T23:59:59Z
    let secs = match time.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).ok()?,
        Err(e) => {
            let neg = i64::try_from(e.duration().as_secs()).ok()?;
            neg.checked_neg()?
        }
    };
    if !(MIN_RFC3339_SECS..=MAX_RFC3339_SECS).contains(&secs) {
        return None;
    }
    Some(format_unix_secs_rfc3339(secs))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;

    use crate::adapter::{ContentStore, LocalContentStore};
    use crate::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use crate::content::{CacheConfig, ContentCache};
    use crate::http::DriveHttpClient;
    use crate::offline::{OfflineWriteEngine, ReplayConfig, STATE_QUEUED};
    use crate::protocol::RevocationAction;
    use crate::storage::{
        CachedFileVersion, ConflictRecord, LockStatus, OfflineFileRecord, PendingChangeRecord,
        PendingRevocation, RemoteDriveItem, StorageRoots,
    };

    use super::*;

    fn test_env() -> (
        tempfile::TempDir,
        Arc<AccountStorage>,
        ContentCache,
        OfflineWriteEngine,
        Arc<LocalContentStore>,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_proj",
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
        ))
        .unwrap();
        let cache = ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default())
            .unwrap();
        let store = Arc::new(LocalContentStore::new(storage.paths().clone()));
        let offline = OfflineWriteEngine::new(
            client,
            Arc::clone(&storage),
            Arc::clone(&store) as Arc<dyn ContentStore>,
            ReplayConfig::default(),
        );
        (tmp, storage, cache, offline, store)
    }

    fn remote_item(
        id: &str,
        parent_id: &str,
        name: &str,
        kind: &str,
        path: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            size_bytes: if kind == "folder" { 0 } else { 128 },
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: if kind == "folder" {
                None
            } else {
                Some("text/plain".to_string())
            },
            write_etag: Some(format!("etag_{id}")),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    fn mark_cached(storage: &AccountStorage, item_id: &str) {
        storage
            .upsert_cached_file_version(&CachedFileVersion {
                item_id: item_id.to_string(),
                size_bytes: 128,
                http_etag: None,
                write_etag: Some(format!("etag_{item_id}")),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                last_verified_at: 1,
                complete: true,
            })
            .unwrap();
        storage.upsert_cached_block(item_id, 0, 128, 1).unwrap();
    }

    fn materialize_offline(storage: &AccountStorage, store: &LocalContentStore, item_id: &str) {
        store.write_offline_bytes(item_id, &[b'x'; 128]).unwrap();
        storage
            .upsert_offline_file(&OfflineFileRecord {
                item_id: item_id.to_string(),
                size_bytes: 128,
                write_etag: Some(format!("etag_{item_id}")),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                synced_at: 1,
            })
            .unwrap();
    }

    fn dummy_pending_op(
        id: &str,
        item_id: Option<&str>,
        local_path: Option<&str>,
        state: &str,
    ) -> PendingChangeRecord {
        PendingChangeRecord {
            id: id.to_string(),
            seq: 1,
            op: "edit".to_string(),
            item_id: item_id.map(str::to_string),
            local_path: local_path.map(str::to_string),
            state: state.to_string(),
            created_at: 1_767_225_600,
            ..PendingChangeRecord::default()
        }
    }

    #[test]
    fn short_circuits_outside_mount_ignored_and_freedesktop_trash_paths() {
        let (_tmp, storage, cache, _offline, _store) = test_env();
        let mount = Path::new("/home/alice/Outpost Drive");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_notes", "", "Notes", "folder", "Notes"),
                    remote_item("f_doc", "fld_notes", "doc.md", "file", "Notes/doc.md"),
                ],
                1,
            )
            .unwrap();
        // Even if a conflict references an ignored or trash path, short-circuits win.
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_trash".to_string(),
                item_id: "f_trash".to_string(),
                local_path: ".Trash-1000/files/doc.md".to_string(),
                reason: "edit_conflict".to_string(),
                created_at: 1,
                ..ConflictRecord::default()
            })
            .unwrap();

        let tree = EffectiveTree::load(&storage).unwrap();
        let hydration = cache.load_hydration_snapshot(&tree).unwrap();
        let proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hydration,
            ProjectionEnv::online(),
        );

        for outside in [
            "/home/alice/Other/file.txt",
            "/home/alice/Outpost Drive/../secret.txt",
            "../escape.txt",
        ] {
            let st = proj.project_path(mount, outside);
            assert_eq!(st.sync_state, PathSyncState::OutsideMount, "path={outside}");
            assert_eq!(st.rel_path, None);
            assert_eq!(st.emblem, None);
            assert!(!st.has_conflict);
            assert!(!st.has_pending_changes);
        }

        for ignored in [
            "/home/alice/Outpost Drive/.DS_Store",
            "/home/alice/Outpost Drive/Notes/.git/HEAD",
            "/home/alice/Outpost Drive/Notes/.outpost-drive-status.json",
            "/home/alice/Outpost Drive/.Trash-1000",
            "/home/alice/Outpost Drive/.Trash-1000/files/doc.md",
            "/home/alice/Outpost Drive/.Trash-1000/info/doc.md.trashinfo",
            ".Trash-0/files/anything.bin",
        ] {
            let st = proj.project_path(mount, ignored);
            assert_eq!(st.sync_state, PathSyncState::Ignored, "path={ignored}");
            assert_eq!(st.emblem, None);
            assert!(!st.has_conflict);
            assert!(!st.has_pending_changes);
        }
    }

    #[test]
    fn attention_precedence_ancestor_rollups_staged_payloads_temp_id_16_hops_and_128_depth_cap() {
        let (_tmp, storage, cache, offline, _store) = test_env();
        let mount = Path::new("/mount");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_a", "", "A", "folder", "A"),
                    remote_item("fld_b", "fld_a", "B", "folder", "A/B"),
                    remote_item("f_cnf", "fld_b", "cnf.md", "file", "A/B/cnf.md"),
                    remote_item("f_err", "fld_b", "err.md", "file", "A/B/err.md"),
                    remote_item("f_up", "fld_b", "up.md", "file", "A/B/up.md"),
                    remote_item("f_pend", "fld_b", "pend.md", "file", "A/B/pend.md"),
                    remote_item("fld_clean", "", "Clean", "folder", "Clean"),
                    remote_item("f_clean", "fld_clean", "c.md", "file", "Clean/c.md"),
                ],
                1,
            )
            .unwrap();

        // 1. Clean mount root is `Cached` even when a distant file (`Clean/c.md`) is `OnlineOnly`.
        let tree_clean = EffectiveTree::load(&storage).unwrap();
        let hyd_clean = cache.load_hydration_snapshot(&tree_clean).unwrap();
        let proj_clean = PathStatusProjection::from_tree_and_storage(
            &tree_clean,
            &storage,
            hyd_clean,
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_clean.project_path(mount, "/mount").sync_state,
            PathSyncState::Cached
        );
        assert_eq!(
            proj_clean.project_path(mount, "/mount/Clean").sync_state,
            PathSyncState::OnlineOnly
        );

        // 2. Full attention precedence: Conflict > Error > Uploading > PendingChanges.
        let mut temp_map = HashMap::new();
        for hop in 0..15 {
            temp_map.insert(format!("local_h{hop}"), format!("local_h{}", hop + 1));
        }
        temp_map.insert("local_h15".to_string(), "f_cnf".to_string()); // exact 16-hop chain
                                                                       // 17-hop chain stops at hop 16 without reaching f_clean.
        for hop in 0..16 {
            temp_map.insert(format!("local_over{hop}"), format!("local_over{}", hop + 1));
        }
        temp_map.insert("local_over16".to_string(), "f_clean".to_string());
        // Cycle terminates safely.
        temp_map.insert("local_cyc_a".to_string(), "local_cyc_b".to_string());
        temp_map.insert("local_cyc_b".to_string(), "local_cyc_a".to_string());

        let overlay = StatusOverlay {
            conflicts: vec![
                ConflictRecord {
                    id: "cnf_1".to_string(),
                    item_id: "local_h0".to_string(), // 16-hop temp ID -> f_cnf
                    local_path: String::new(),       // rely on temp-ID + tree ancestor resolution
                    reason: "version_conflict".to_string(),
                    created_at: 1,
                    ..ConflictRecord::default()
                },
                ConflictRecord {
                    id: "cnf_over".to_string(),
                    item_id: "local_over0".to_string(), // 17 hops -> must NOT resolve to f_clean
                    local_path: String::new(),
                    reason: "version_conflict".to_string(),
                    created_at: 2,
                    ..ConflictRecord::default()
                },
                ConflictRecord {
                    id: "cnf_cyc".to_string(),
                    item_id: "local_cyc_a".to_string(),
                    local_path: String::new(),
                    reason: "version_conflict".to_string(),
                    created_at: 3,
                    ..ConflictRecord::default()
                },
            ],
            pending_changes: vec![
                dummy_pending_op("op_err", Some("f_err"), None, STATE_FAILED),
                dummy_pending_op("op_up", Some("f_up"), None, STATE_IN_PROGRESS),
                dummy_pending_op("op_pend", Some("f_pend"), None, STATE_QUEUED),
            ],
            ..StatusOverlay::default()
        };

        let proj = PathStatusProjection::from_parts(
            &tree_clean,
            overlay.clone(),
            HydrationSnapshot::new(),
            temp_map.clone(),
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj.project_path(mount, "/mount/A/B/cnf.md").sync_state,
            PathSyncState::Conflict
        );
        assert_eq!(
            proj.project_path(mount, "/mount/A/B/err.md").sync_state,
            PathSyncState::Error
        );
        assert_eq!(
            proj.project_path(mount, "/mount/A/B/up.md").sync_state,
            PathSyncState::Uploading
        );
        assert_eq!(
            proj.project_path(mount, "/mount/A/B/pend.md").sync_state,
            PathSyncState::PendingChanges
        );
        // 17-hop temp-ID did NOT resolve to f_clean.
        assert_eq!(
            proj.project_path(mount, "/mount/Clean/c.md").sync_state,
            PathSyncState::OnlineOnly
        );
        // Ancestors & root pick highest precedence: Conflict.
        assert_eq!(
            proj.project_path(mount, "/mount/A/B").sync_state,
            PathSyncState::Conflict
        );
        assert_eq!(
            proj.project_path(mount, "/mount/A").sync_state,
            PathSyncState::Conflict
        );
        assert_eq!(
            proj.project_path(mount, "/mount").sync_state,
            PathSyncState::Conflict
        );

        // Drop conflicts -> Error wins over Uploading and PendingChanges.
        let mut no_cnf = overlay.clone();
        no_cnf.conflicts.clear();
        let proj_err = PathStatusProjection::from_parts(
            &tree_clean,
            no_cnf.clone(),
            HydrationSnapshot::new(),
            temp_map.clone(),
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_err.project_path(mount, "/mount/A").sync_state,
            PathSyncState::Error
        );
        assert_eq!(
            proj_err.project_path(mount, "/mount").sync_state,
            PathSyncState::Error
        );

        // Drop failed op -> Uploading wins over PendingChanges.
        let mut no_err = no_cnf;
        no_err.pending_changes.retain(|op| op.state != STATE_FAILED);
        let proj_up = PathStatusProjection::from_parts(
            &tree_clean,
            no_err.clone(),
            HydrationSnapshot::new(),
            temp_map.clone(),
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_up.project_path(mount, "/mount/A").sync_state,
            PathSyncState::Uploading
        );
        assert_eq!(
            proj_up.project_path(mount, "/mount").sync_state,
            PathSyncState::Uploading
        );

        // Drop uploading op -> PendingChanges remains.
        let mut only_pend = no_err;
        only_pend
            .pending_changes
            .retain(|op| op.state != STATE_IN_PROGRESS);
        let proj_pend = PathStatusProjection::from_parts(
            &tree_clean,
            only_pend,
            HydrationSnapshot::new(),
            temp_map,
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_pend.project_path(mount, "/mount/A").sync_state,
            PathSyncState::PendingChanges
        );
        assert_eq!(
            proj_pend.project_path(mount, "/mount").sync_state,
            PathSyncState::PendingChanges
        );

        // 3. Staged payload on an overlay item surfaces PendingChanges on item + ancestors
        //    even if overlay.pending_changes is empty.
        offline
            .queue_create_file(Some("fld_clean"), "staged.md", b"local staged bytes")
            .unwrap();
        let tree_staged = EffectiveTree::load(&storage).unwrap();
        let proj_staged = PathStatusProjection::from_parts(
            &tree_staged,
            StatusOverlay::default(),
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_staged
                .project_path(mount, "/mount/Clean/staged.md")
                .sync_state,
            PathSyncState::PendingChanges
        );
        assert_eq!(
            proj_staged.project_path(mount, "/mount/Clean").sync_state,
            PathSyncState::PendingChanges
        );
        assert_eq!(
            proj_staged.project_path(mount, "/mount").sync_state,
            PathSyncState::PendingChanges
        );

        // 4. 128-level ancestor cap on a 135-level deep tree.
        let mut deep_items = Vec::new();
        let mut parent = String::new();
        let mut rel_parts = Vec::new();
        for level in 0..135usize {
            let id = format!("d_{level}");
            let name = format!("L{level}");
            rel_parts.push(name.clone());
            deep_items.push(remote_item(
                &id,
                &parent,
                &name,
                "folder",
                &rel_parts.join("/"),
            ));
            parent = id;
        }
        rel_parts.push("leaf.txt".to_string());
        deep_items.push(remote_item(
            "f_deep_leaf",
            &parent,
            "leaf.txt",
            "file",
            &rel_parts.join("/"),
        ));
        let deep_tree = EffectiveTree::from_parts(deep_items, &[], &BTreeMap::new(), &storage);
        let deep_overlay = StatusOverlay {
            pending_changes: vec![dummy_pending_op(
                "op_deep",
                Some("f_deep_leaf"),
                None,
                STATE_FAILED,
            )],
            ..StatusOverlay::default()
        };
        let deep_proj = PathStatusProjection::from_parts(
            &deep_tree,
            deep_overlay,
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::online(),
        );
        // leaf (step 0) + d_134 (step 1) .. d_8 (step 127) = 128 levels get Error; d_7 does NOT.
        let path_to_level = |lvl: usize| -> String {
            let segs: Vec<String> = (0..=lvl).map(|i| format!("L{i}")).collect();
            format!("/mount/{}", segs.join("/"))
        };
        assert_eq!(
            deep_proj.project_path(mount, &path_to_level(8)).sync_state,
            PathSyncState::Error
        );
        assert_ne!(
            deep_proj.project_path(mount, &path_to_level(7)).sync_state,
            PathSyncState::Error
        );
    }

    #[test]
    fn folder_hydration_rollups_respect_all_descendants_exclusions_empty_folders_and_offline_downloading(
    ) {
        let (_tmp, storage, cache, _offline, store) = test_env();
        let mount = Path::new("/mount");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_off", "", "OfflineDir", "folder", "OfflineDir"),
                    remote_item(
                        "f_off_1",
                        "fld_off",
                        "one.txt",
                        "file",
                        "OfflineDir/one.txt",
                    ),
                    remote_item(
                        "f_off_2",
                        "fld_off",
                        "two.txt",
                        "file",
                        "OfflineDir/two.txt",
                    ),
                    remote_item(
                        "f_off_excl",
                        "fld_off",
                        "excluded.txt",
                        "file",
                        "OfflineDir/excluded.txt",
                    ),
                    remote_item("fld_off_empty", "", "EmptyOff", "folder", "EmptyOff"),
                    remote_item("fld_ord", "", "OrdDir", "folder", "OrdDir"),
                    remote_item("f_ord_1", "fld_ord", "a.txt", "file", "OrdDir/a.txt"),
                    remote_item("f_ord_2", "fld_ord", "b.txt", "file", "OrdDir/b.txt"),
                    remote_item("fld_empty", "", "EmptyOrd", "folder", "EmptyOrd"),
                ],
                1,
            )
            .unwrap();

        // Mark OfflineDir and EmptyOff recursively Available Offline; exclude `excluded.txt`.
        cache.mark_available_offline("fld_off").unwrap();
        cache.mark_available_offline("fld_off_empty").unwrap();
        storage
            .add_available_offline_exclusion("f_off_excl", 1)
            .unwrap();

        // Hydrate only `one.txt` (half-downloaded OfflineDir) and cache only `a.txt` (half-cached OrdDir).
        materialize_offline(&storage, &store, "f_off_1");
        mark_cached(&storage, "f_ord_1");

        let tree = EffectiveTree::load(&storage).unwrap();
        let hyd = cache.load_hydration_snapshot(&tree).unwrap();

        // Online: OfflineDir is Downloading, OrdDir is OnlineOnly, EmptyOrd is Cached, EmptyOff is AvailableOffline.
        let proj_online = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd.clone(),
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_online
                .project_path(mount, "/mount/OfflineDir")
                .sync_state,
            PathSyncState::Downloading
        );
        assert_eq!(
            proj_online
                .project_path(mount, "/mount/OfflineDir/one.txt")
                .sync_state,
            PathSyncState::AvailableOffline
        );
        assert_eq!(
            proj_online
                .project_path(mount, "/mount/OfflineDir/two.txt")
                .sync_state,
            PathSyncState::Downloading
        );
        let excl = proj_online.project_path(mount, "/mount/OfflineDir/excluded.txt");
        assert!(!excl.available_offline);
        assert_eq!(excl.sync_state, PathSyncState::OnlineOnly);
        assert_eq!(
            proj_online
                .project_path(mount, "/mount/EmptyOff")
                .sync_state,
            PathSyncState::AvailableOffline
        );
        assert_eq!(
            proj_online.project_path(mount, "/mount/OrdDir").sync_state,
            PathSyncState::OnlineOnly
        );
        assert_eq!(
            proj_online
                .project_path(mount, "/mount/EmptyOrd")
                .sync_state,
            PathSyncState::Cached
        );

        // Offline: canonical projection MUST keep `Downloading` for pending Available Offline items!
        let proj_offline = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd,
            ProjectionEnv::offline(),
        );
        assert_eq!(
            proj_offline
                .project_path(mount, "/mount/OfflineDir")
                .sync_state,
            PathSyncState::Downloading
        );
        assert_eq!(
            proj_offline
                .project_path(mount, "/mount/OfflineDir/two.txt")
                .sync_state,
            PathSyncState::Downloading
        );

        // Hydrate `two.txt` (leaving `excluded.txt` uncached!) and mark+hydrate `b.txt` offline:
        // - OfflineDir becomes `AvailableOffline` (exclusion does NOT block parent!)
        // - OrdDir becomes `Cached` (all descendants locally available: `a.txt` auto-cached + `b.txt` offline-hydrated)
        materialize_offline(&storage, &store, "f_off_2");
        cache.mark_available_offline("f_ord_2").unwrap();
        materialize_offline(&storage, &store, "f_ord_2");
        let hyd2 = cache.load_hydration_snapshot(&tree).unwrap();
        let proj_ready = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd2,
            ProjectionEnv::online(),
        );
        assert_eq!(
            proj_ready
                .project_path(mount, "/mount/OfflineDir")
                .sync_state,
            PathSyncState::AvailableOffline
        );
        assert_eq!(
            proj_ready.project_path(mount, "/mount/OrdDir").sync_state,
            PathSyncState::Cached
        );
    }

    #[test]
    fn mount_status_precedence_and_storage_error_visibility() {
        let (_tmp, storage, _cache, _offline, _store) = test_env();
        storage
            .replace_remote_tree(&[remote_item("f1", "", "doc.md", "file", "doc.md")], 1)
            .unwrap();
        let tree = EffectiveTree::load(&storage).unwrap();

        // 1. Clean online -> Idle.
        let p_idle = PathStatusProjection::from_parts(
            &tree,
            StatusOverlay::default(),
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::online(),
        );
        assert_eq!(p_idle.mount_status(), MountStatus::Idle);

        // 2. Online downloading offline mark -> Syncing; offline -> Offline.
        let overlay_dl = StatusOverlay {
            available_offline_marks: vec![AvailableOfflineMark {
                item_id: "f1".to_string(),
                marked_at: 1,
                recursive: false,
                synced_write_etag: None,
                synced_content_sha256: None,
            }],
            ..StatusOverlay::default()
        };
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_dl.clone(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::online(),
            )
            .mount_status(),
            MountStatus::Syncing
        );
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_dl,
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::offline(),
            )
            .mount_status(),
            MountStatus::Offline
        );

        // 3. Failed pending op or has_sync_error -> Error (beats Syncing), but Offline beats Error.
        let overlay_err = StatusOverlay {
            pending_changes: vec![dummy_pending_op("op1", Some("f1"), None, STATE_FAILED)],
            ..StatusOverlay::default()
        };
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_err.clone(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::online(),
            )
            .mount_status(),
            MountStatus::Error
        );
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                StatusOverlay::default(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::online().with_sync_error(true),
            )
            .mount_status(),
            MountStatus::Error
        );
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_err.clone(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::offline(),
            )
            .mount_status(),
            MountStatus::Offline
        );

        // 4. Valid host override ("paused") beats Offline & Error; invalid override ignored.
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_err.clone(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::offline().with_live(MountLiveState {
                    mount_status_override: Some("paused".to_string()),
                    ..MountLiveState::default()
                }),
            )
            .mount_status(),
            MountStatus::Paused
        );
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                StatusOverlay::default(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::online().with_live(MountLiveState {
                    mount_status_override: Some("not_a_real_status".to_string()),
                    ..MountLiveState::default()
                }),
            )
            .mount_status(),
            MountStatus::Idle
        );

        // 5. StorageError beats Paused & Offline; Locked (lock_status or pending_revocation) beats everything.
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                StatusOverlay::default(),
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::offline()
                    .with_storage_error(true)
                    .with_live(MountLiveState {
                        mount_status_override: Some("paused".to_string()),
                        ..MountLiveState::default()
                    }),
            )
            .mount_status(),
            MountStatus::Error
        );

        let overlay_locked = StatusOverlay {
            lock_status: LockStatus {
                locked: true,
                reason: Some("revoked".to_string()),
                locked_at: Some(10),
            },
            ..overlay_err.clone()
        };
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_locked,
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::offline().with_storage_error(true),
            )
            .mount_status(),
            MountStatus::Locked
        );

        let overlay_pending_rev = StatusOverlay {
            pending_revocation: Some(PendingRevocation {
                action: RevocationAction::Wipe,
                reason: Some("user_deleted".to_string()),
            }),
            ..StatusOverlay::default()
        };
        assert_eq!(
            PathStatusProjection::from_parts(
                &tree,
                overlay_pending_rev,
                HydrationSnapshot::new(),
                HashMap::new(),
                ProjectionEnv::online(),
            )
            .mount_status(),
            MountStatus::Locked
        );

        // 6. Real durable storage failure in `from_tree_and_storage` visibly surfaces MountStatus::Error!
        storage.delete_durable_tier().unwrap();
        let failed_proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            HydrationSnapshot::new(),
            ProjectionEnv::offline().with_live(MountLiveState {
                mount_status_override: Some("paused".to_string()),
                ..MountLiveState::default()
            }),
        );
        assert!(failed_proj.has_storage_error());
        assert_eq!(failed_proj.mount_status(), MountStatus::Error);
    }

    #[test]
    fn modified_at_preserves_raw_remote_string_and_falls_back_to_rfc3339_for_offline_created_items()
    {
        let (_tmp, storage, cache, offline, _store) = test_env();
        let mount = Path::new("/mount");

        let mut raw_offset_item = remote_item("f_raw", "", "raw.txt", "file", "raw.txt");
        raw_offset_item.modified_at = Some("2026-12-23T14:30:00.123+02:00".to_string());
        let mut none_mtime_item = remote_item("f_none", "", "none.txt", "file", "none.txt");
        none_mtime_item.modified_at = None;

        storage
            .replace_remote_tree(&[raw_offset_item, none_mtime_item], 1)
            .unwrap();

        let mut created_op = offline
            .queue_create_file(None, "offline_new.txt", b"hello")
            .unwrap();
        created_op.created_at = 1_767_225_600; // 2026-01-01T00:00:00Z
        storage.upsert_pending_change(&created_op).unwrap();

        let tree = EffectiveTree::load(&storage).unwrap();
        let hyd = cache.load_hydration_snapshot(&tree).unwrap();
        let proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd,
            ProjectionEnv::online(),
        );

        assert_eq!(
            proj.project_path(mount, "/mount/raw.txt")
                .modified_at
                .as_deref(),
            Some("2026-12-23T14:30:00.123+02:00")
        );
        assert_eq!(
            proj.project_path(mount, "/mount/none.txt").modified_at,
            None
        );
        assert_eq!(
            proj.project_path(mount, "/mount/offline_new.txt")
                .modified_at
                .as_deref(),
            Some("2026-01-01T00:00:00Z")
        );

        // Out-of-range SystemTime (> year 9999) returns None cleanly instead of malformed year.
        let unrepresentable = UNIX_EPOCH + Duration::from_secs(300_000_000_000);
        assert_eq!(system_time_to_rfc3339(unrepresentable), None);
    }

    #[test]
    fn context_actions_preserves_exact_four_actions_without_sync_now() {
        let mk = |sync_state: PathSyncState,
                  item_id: Option<&str>,
                  available_offline: bool,
                  has_pending_changes: bool,
                  has_conflict: bool| ProjectedPathStatus {
            path: "/mount/item".to_string(),
            rel_path: Some("item".to_string()),
            item_id: item_id.map(str::to_string),
            kind: Some("file".to_string()),
            sync_state,
            display_label: sync_state.display_label().to_string(),
            emblem: sync_state.emblem_name().map(str::to_string),
            available_offline,
            has_pending_changes,
            has_conflict,
            size_bytes: Some(10),
            modified_at: None,
        };

        // OutsideMount / Ignored only -> empty.
        assert!(PathStatusProjection::context_actions(&[
            mk(PathSyncState::OutsideMount, None, false, false, false),
            mk(PathSyncState::Ignored, None, false, false, false),
        ])
        .is_empty());

        // Single OnlineOnly item with item_id -> MakeAvailableOffline + CopyShareLink (no FreeUpSpace, no SyncNow).
        let online_actions = PathStatusProjection::context_actions(&[
            mk(
                PathSyncState::OnlineOnly,
                Some("drv_1"),
                false,
                false,
                false,
            ),
            mk(PathSyncState::Ignored, None, false, false, false),
        ]);
        assert_eq!(
            online_actions.iter().map(|a| a.id).collect::<Vec<_>>(),
            vec![
                ContextActionId::MakeAvailableOffline,
                ContextActionId::CopyShareLink,
            ]
        );

        // Single AvailableOffline item with pending changes -> FreeUpSpace disabled with exact reason + CopyShareLink.
        let pending_off = PathStatusProjection::context_actions(&[mk(
            PathSyncState::PendingChanges,
            Some("drv_1"),
            true,
            true,
            false,
        )]);
        assert_eq!(
            pending_off,
            vec![
                ContextAction {
                    id: ContextActionId::FreeUpSpace,
                    label: "Free Up Space".to_string(),
                    enabled: false,
                    reason: Some("Wait for Pending Changes to finish syncing first".to_string()),
                },
                ContextAction {
                    id: ContextActionId::CopyShareLink,
                    label: "Copy Share Link".to_string(),
                    enabled: true,
                    reason: None,
                },
            ]
        );

        // Multi-select: one pending Cached + one clean OnlineOnly with conflict:
        // - MakeAvailableOffline (enabled)
        // - FreeUpSpace (enabled! because NOT all selected items have has_pending_changes)
        // - NO CopyShareLink (multi-select)
        // - ResolveConflicts (enabled)
        // - NEVER SyncNow
        let mixed = PathStatusProjection::context_actions(&[
            mk(PathSyncState::Cached, Some("drv_1"), false, true, false),
            mk(PathSyncState::Conflict, Some("drv_2"), false, false, true),
        ]);
        assert_eq!(
            mixed.iter().map(|a| (a.id, a.enabled)).collect::<Vec<_>>(),
            vec![
                (ContextActionId::MakeAvailableOffline, true),
                (ContextActionId::FreeUpSpace, true),
                (ContextActionId::ResolveConflicts, true),
            ]
        );
        assert!(mixed.iter().all(|a| a.id != ContextActionId::SyncNow));

        // Mount root (single in-mount item with item_id == None) must NOT offer CopyShareLink.
        let root_actions = PathStatusProjection::context_actions(&[mk(
            PathSyncState::Cached,
            None,
            false,
            false,
            false,
        )]);
        assert_eq!(
            root_actions.iter().map(|a| a.id).collect::<Vec<_>>(),
            vec![
                ContextActionId::MakeAvailableOffline,
                ContextActionId::FreeUpSpace,
            ]
        );
    }

    #[test]
    fn ipc_and_fuse_directory_projection_agree_on_open_dirty_file_and_vacated_vim_rename() {
        let (_tmp, storage, cache, _offline, store) = test_env();
        let mount = PathBuf::from("/home/alice/Outpost Drive");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_notes", "", "Notes", "folder", "Notes"),
                    remote_item("f_dirty", "fld_notes", "draft.md", "file", "Notes/draft.md"),
                    remote_item("f_vac", "fld_notes", "vim.md", "file", "Notes/vim.md"),
                    remote_item("f_ok", "fld_notes", "clean.md", "file", "Notes/clean.md"),
                    remote_item("fld_vim", "", "VimDir", "folder", "VimDir"),
                    remote_item(
                        "f_vim_cloud",
                        "fld_vim",
                        "swap.md",
                        "file",
                        "VimDir/swap.md",
                    ),
                    remote_item(
                        "f_vim_local",
                        "fld_vim",
                        "local.md",
                        "file",
                        "VimDir/local.md",
                    ),
                ],
                1,
            )
            .unwrap();

        mark_cached(&storage, "f_dirty");
        mark_cached(&storage, "f_ok");
        mark_cached(&storage, "f_vim_local");
        cache.mark_available_offline("f_vac").unwrap();
        materialize_offline(&storage, &store, "f_vac");

        let tree = EffectiveTree::load(&storage).unwrap();
        let hyd = cache.load_hydration_snapshot(&tree).unwrap();

        // Scenario 1: Open dirty file (`active_dirty_item_ids`) + Vim vacated rename (`vacated_item_ids`).
        let mut live = MountLiveState::default();
        live.active_dirty_item_ids.insert("f_dirty".to_string());
        live.vacated_item_ids.insert("f_vac".to_string());
        live.vacated_item_ids.insert("f_vim_cloud".to_string());

        let proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd,
            ProjectionEnv::online().with_live(live),
        );

        // Open dirty file parity: IPC and FUSE directory projection both report PendingChanges
        // on the file (`Notes/draft.md`) and its parent folder (`Notes`).
        let ipc_dirty_file = proj.project_path(&mount, "/home/alice/Outpost Drive/Notes/draft.md");
        let ipc_notes_dir = proj.project_path(&mount, "/home/alice/Outpost Drive/Notes");
        let ipc_root = proj.project_path(&mount, "/home/alice/Outpost Drive");
        let fuse_root_entries = proj.project_directory(Some(""), &[]);
        let fuse_notes_entries =
            proj.project_directory(Some("fld_notes"), &[("vim.md~".to_string(), false)]);

        assert_eq!(ipc_dirty_file.sync_state, PathSyncState::PendingChanges);
        assert!(ipc_dirty_file.has_pending_changes);
        assert_eq!(
            fuse_notes_entries["draft.md"].sync_state,
            ipc_dirty_file.sync_state
        );
        assert_eq!(ipc_notes_dir.sync_state, PathSyncState::PendingChanges);
        assert_eq!(
            fuse_root_entries["Notes"].sync_state,
            ipc_notes_dir.sync_state
        );
        assert_eq!(ipc_root.sync_state, PathSyncState::PendingChanges);

        // Vim-style vacated rename parity:
        // - `Notes/vim.md` is omitted from FUSE directory entries and treated as absent in IPC
        //   (NOT leaking its stale `AvailableOffline` badge or `item_id`).
        // - Local ignored backup `Notes/vim.md~` is `Ignored` in both FUSE and IPC.
        assert!(!fuse_notes_entries.contains_key("vim.md"));
        assert_eq!(
            fuse_notes_entries["vim.md~"].sync_state,
            PathSyncState::Ignored
        );

        let ipc_vacated = proj.project_path(&mount, "/home/alice/Outpost Drive/Notes/vim.md");
        assert_eq!(ipc_vacated.item_id, None);
        assert!(!ipc_vacated.available_offline);
        assert_ne!(ipc_vacated.sync_state, PathSyncState::AvailableOffline);

        let ipc_backup = proj.project_path(&mount, "/home/alice/Outpost Drive/Notes/vim.md~");
        assert_eq!(ipc_backup.sync_state, PathSyncState::Ignored);

        // Parent folder hydration parity when the only OnlineOnly child (`VimDir/swap.md`) is vacated:
        // both IPC (`project_path`) and FUSE (`project_directory`) skip the vacated child and agree
        // that `VimDir` is `Cached` (since `local.md` is cached).
        let ipc_vim_dir = proj.project_path(&mount, "/home/alice/Outpost Drive/VimDir");
        assert_eq!(ipc_vim_dir.sync_state, PathSyncState::Cached);
        assert_eq!(
            fuse_root_entries["VimDir"].sync_state,
            ipc_vim_dir.sync_state
        );
    }

    #[test]
    fn conflict_held_offline_create_in_available_offline_folder_does_not_trap_mount_status_syncing_or_set_has_pending_changes(
    ) {
        let (_tmp, storage, cache, offline, store) = test_env();
        let mount = Path::new("/mount");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_off", "", "OfflineDir", "folder", "OfflineDir"),
                    remote_item(
                        "f_synced",
                        "fld_off",
                        "synced.txt",
                        "file",
                        "OfflineDir/synced.txt",
                    ),
                ],
                1,
            )
            .unwrap();
        cache.mark_available_offline("fld_off").unwrap();
        materialize_offline(&storage, &store, "f_synced");

        // Create a file offline inside `OfflineDir`, then move its only pending op into `STATE_CONFLICT`.
        let mut create_op = offline
            .queue_create_file(Some("fld_off"), "draft.txt", b"conflict staged bytes")
            .unwrap();
        let temp_id = create_op.item_id.clone().unwrap();
        assert!(is_local_temp_id(&temp_id));
        create_op.state = STATE_CONFLICT.to_string();
        storage.upsert_pending_change(&create_op).unwrap();
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_create".to_string(),
                item_id: temp_id.clone(),
                local_path: "OfflineDir/draft.txt".to_string(),
                reason: "name_collision".to_string(),
                created_at: 1,
                ..ConflictRecord::default()
            })
            .unwrap();

        let tree = EffectiveTree::load(&storage).unwrap();
        let hyd = cache.load_hydration_snapshot(&tree).unwrap();
        let proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd.clone(),
            ProjectionEnv::online(),
        );

        // Major 1: conflict-held offline create (child.remote.is_none()) must NOT trap mount_status on Syncing.
        assert_eq!(proj.pending_count(), 0);
        assert_eq!(proj.conflict_count(), 1);
        assert_eq!(proj.mount_status(), MountStatus::Idle);

        // Minor 2 + Nit 5: un-replayed local temp ID emits `item_id: None` (no CopyShareLink) and
        // conflict-only staged payload does NOT set `has_pending_changes: true`.
        let draft_st = proj.project_path(mount, "/mount/OfflineDir/draft.txt");
        assert_eq!(draft_st.sync_state, PathSyncState::Conflict);
        assert!(draft_st.has_conflict);
        assert!(!draft_st.has_pending_changes);
        assert_eq!(draft_st.item_id, None);

        let dir_entries = proj.project_directory(Some("fld_off"), &[]);
        assert_eq!(dir_entries["draft.txt"].sync_state, PathSyncState::Conflict);
        assert!(!dir_entries["draft.txt"].has_pending_changes);
        assert_eq!(dir_entries["draft.txt"].item_id, None);

        let folder_st = proj.project_path(mount, "/mount/OfflineDir");
        assert_eq!(folder_st.sync_state, PathSyncState::Conflict);
        assert!(folder_st.has_conflict);
        assert!(!folder_st.has_pending_changes);

        let root_st = proj.project_path(mount, "/mount");
        assert_eq!(root_st.sync_state, PathSyncState::Conflict);
        assert!(root_st.has_conflict);
        assert!(!root_st.has_pending_changes);

        let actions = PathStatusProjection::context_actions(&[draft_st]);
        assert!(actions
            .iter()
            .any(|a| a.id == ContextActionId::ResolveConflicts));
        assert!(
            actions
                .iter()
                .all(|a| a.id != ContextActionId::CopyShareLink),
            "CopyShareLink must not be offered for a local temp-ID file not yet on the server"
        );

        // Adding a live dirty handle on that same item DOES set `has_pending_changes: true`.
        let mut live = MountLiveState::default();
        live.active_dirty_item_ids.insert(temp_id);
        let proj_dirty = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd,
            ProjectionEnv::online().with_live(live),
        );
        let draft_dirty = proj_dirty.project_path(mount, "/mount/OfflineDir/draft.txt");
        assert_eq!(draft_dirty.sync_state, PathSyncState::Conflict);
        assert!(draft_dirty.has_pending_changes);
        assert!(
            proj_dirty
                .project_path(mount, "/mount/OfflineDir")
                .has_pending_changes
        );
        assert!(proj_dirty.project_path(mount, "/mount").has_pending_changes);
    }

    #[test]
    fn ordinary_folder_stays_cached_when_available_offline_child_is_completely_auto_cached() {
        let (_tmp, storage, cache, _offline, _store) = test_env();
        let mount = Path::new("/mount");

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_ord", "", "OrdDir", "folder", "OrdDir"),
                    remote_item(
                        "f_ord_marked",
                        "fld_ord",
                        "marked.txt",
                        "file",
                        "OrdDir/marked.txt",
                    ),
                    remote_item(
                        "f_ord_plain",
                        "fld_ord",
                        "plain.txt",
                        "file",
                        "OrdDir/plain.txt",
                    ),
                    remote_item("fld_off", "", "OffDir", "folder", "OffDir"),
                    remote_item(
                        "f_off_cached_only",
                        "fld_off",
                        "cached_only.txt",
                        "file",
                        "OffDir/cached_only.txt",
                    ),
                ],
                1,
            )
            .unwrap();

        // Both `OrdDir/marked.txt` and `OffDir/cached_only.txt` are completely auto-cached
        // (NOT yet materialized in durable `offline/`).
        mark_cached(&storage, "f_ord_marked");
        mark_cached(&storage, "f_ord_plain");
        mark_cached(&storage, "f_off_cached_only");

        cache.mark_available_offline("f_ord_marked").unwrap();
        cache.mark_available_offline("fld_off").unwrap();

        let tree = EffectiveTree::load(&storage).unwrap();
        let hyd = cache.load_hydration_snapshot(&tree).unwrap();
        let proj = PathStatusProjection::from_tree_and_storage(
            &tree,
            &storage,
            hyd,
            ProjectionEnv::online(),
        );

        // Ordinary parent folder treats completely auto-cached descendant as local -> `Cached`.
        assert_eq!(
            proj.project_path(mount, "/mount/OrdDir").sync_state,
            PathSyncState::Cached
        );
        // The directly marked child itself still strictly reports `Downloading` until durable offline bytes exist.
        assert_eq!(
            proj.project_path(mount, "/mount/OrdDir/marked.txt")
                .sync_state,
            PathSyncState::Downloading
        );
        // Available Offline folder hydration remains strict: auto-cache does NOT satisfy Available Offline.
        assert_eq!(
            proj.project_path(mount, "/mount/OffDir").sync_state,
            PathSyncState::Downloading
        );
    }

    #[test]
    fn mount_status_resolve_precedence_and_projection_parity() {
        // Exhaustively verify canonical precedence:
        // Locked > StorageError > valid host override > Offline > Error > Syncing > Idle.
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: true,
                storage_error: true,
                mount_status_override: Some("paused"),
                is_offline: true,
                has_error: true,
                has_syncing_activity: true,
            }),
            MountStatus::Locked
        );
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: false,
                storage_error: true,
                mount_status_override: Some("paused"),
                is_offline: true,
                has_error: true,
                has_syncing_activity: true,
            }),
            MountStatus::Error
        );
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: false,
                storage_error: false,
                mount_status_override: Some("paused"),
                is_offline: true,
                has_error: true,
                has_syncing_activity: true,
            }),
            MountStatus::Paused
        );
        // Invalid or `"signed_out"` override strings are ignored and fall through.
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: false,
                storage_error: false,
                mount_status_override: Some("signed_out"),
                is_offline: true,
                has_error: true,
                has_syncing_activity: true,
            }),
            MountStatus::Offline
        );
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: false,
                storage_error: false,
                mount_status_override: Some("not_a_real_status"),
                is_offline: false,
                has_error: true,
                has_syncing_activity: true,
            }),
            MountStatus::Error
        );
        assert_eq!(
            MountStatus::resolve(MountStatusInputs {
                is_locked: false,
                storage_error: false,
                mount_status_override: None,
                is_offline: false,
                has_error: false,
                has_syncing_activity: true,
            }),
            MountStatus::Syncing
        );
        assert_eq!(
            MountStatus::resolve(MountStatusInputs::default()),
            MountStatus::Idle
        );

        // Verify parity between PathStatusProjection::mount_status() and MountStatus::resolve():
        // active dirty handles mark per-path PendingChanges WITHOUT flipping top-level mount_status
        // from Idle to Syncing, whereas unhydrated Available Offline marks flip online mount_status
        // to Syncing and offline mount_status to Offline while preserving has_unhydrated_offline_marks().
        let (_tmp, storage, _cache, _offline, _store) = test_env();
        storage
            .replace_remote_tree(&[remote_item("f1", "", "doc.md", "file", "doc.md")], 1)
            .unwrap();
        let tree = EffectiveTree::load(&storage).unwrap();

        let mut dirty_live = MountLiveState::default();
        dirty_live.active_dirty_item_ids.insert("f1".to_string());
        let proj_dirty = PathStatusProjection::from_parts(
            &tree,
            StatusOverlay::default(),
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::online().with_live(dirty_live),
        );
        assert_eq!(proj_dirty.mount_status(), MountStatus::Idle);
        assert_eq!(
            proj_dirty.mount_status(),
            MountStatus::resolve(MountStatusInputs {
                is_locked: proj_dirty.is_locked(),
                storage_error: proj_dirty.has_storage_error(),
                mount_status_override: proj_dirty.mount_status_override(),
                is_offline: proj_dirty.is_offline(),
                has_error: proj_dirty.has_error(),
                has_syncing_activity: proj_dirty.has_syncing_activity(),
            })
        );

        let overlay_mark = StatusOverlay {
            available_offline_marks: vec![AvailableOfflineMark {
                item_id: "f1".to_string(),
                marked_at: 1,
                recursive: false,
                synced_write_etag: None,
                synced_content_sha256: None,
            }],
            ..StatusOverlay::default()
        };
        let proj_offline_mark = PathStatusProjection::from_parts(
            &tree,
            overlay_mark.clone(),
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::offline(),
        );
        assert!(proj_offline_mark.has_unhydrated_offline_marks());
        assert!(!proj_offline_mark.has_downloading_offline());
        assert_eq!(proj_offline_mark.mount_status(), MountStatus::Offline);

        let proj_online_mark = PathStatusProjection::from_parts(
            &tree,
            overlay_mark,
            HydrationSnapshot::new(),
            HashMap::new(),
            ProjectionEnv::online(),
        );
        assert!(proj_online_mark.has_unhydrated_offline_marks());
        assert!(proj_online_mark.has_downloading_offline());
        assert_eq!(proj_online_mark.mount_status(), MountStatus::Syncing);
    }
}
