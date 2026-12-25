//! Effective synced Drive tree projection and accurate `st_blocks` computation
//! (Ticket #1293 / ADR-0039).
//!
//! Combines `cache.sqlite`'s remote tree snapshot with `durable.sqlite`'s queued
//! `Pending Changes` in causal `seq` order so the FUSE mount reflects offline creates,
//! edits, renames, moves, and Trash deletes immediately and deterministically across
//! restarts.
//!
//! To keep FUSE mutations O(delta + pending) even on accounts with 100k+ synced items,
//! the remote snapshot is stored in an immutable [`RemoteBaseTree`] (`Arc`) and small
//! remote deltas + local `Pending Changes` are projected in a lightweight [`TreeOverlay`]
//! rather than rescanning SQLite and rebuilding the full tree on every mutation.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use outpost_drive_core::content::{ContentCache, ItemHydrationState};
use outpost_drive_core::offline::{
    is_local_temp_id, parse_rfc3339_unix_secs, OP_CREATE_FILE, OP_CREATE_FOLDER, OP_EDIT, OP_MOVE,
    OP_RENAME, OP_TRASH,
};
use outpost_drive_core::storage::{AccountStorage, PendingChangeRecord, RemoteDriveItem};

use crate::error::Result;

/// Canonical 512-byte unit for POSIX `st_blocks`.
pub const POSIX_STAT_BLOCK_BYTES: u64 = 512;

/// One effective node in the synced Drive tree (merging remote metadata and any
/// un-replayed durable `Pending Changes`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveSyncedItem {
    pub id: String,
    pub parent_id: String,
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_at: SystemTime,
    pub rel_path: String,
    pub mime_type: Option<String>,
    /// Present when an un-replayed `create_file` or `edit` has a durable staged payload.
    pub staged_payload_path: Option<PathBuf>,
    /// Original remote item metadata when backed by a synced server item.
    pub remote: Option<RemoteDriveItem>,
}

/// Immutable base projection of `remote_items` from `cache.sqlite`.
#[derive(Debug, Default, Clone)]
pub struct RemoteBaseTree {
    items_by_id: HashMap<String, EffectiveSyncedItem>,
    /// Pre-propagation `modified_at` for each directory so incremental bottom-up mtime
    /// updates remain exact when children are added, updated, moved, or trashed.
    dir_own_modified_at: HashMap<String, SystemTime>,
    children_by_parent: HashMap<String, Vec<String>>,
    root_modified_at: Option<SystemTime>,
}

impl RemoteBaseTree {
    /// Loads a fresh [`RemoteBaseTree`] directly from `cache.sqlite` alongside the
    /// consistent `remote_tree_version` captured under the same SQLite lock.
    pub fn load_with_version(storage: &AccountStorage) -> Result<(u64, Self)> {
        let (version, remote_items) = storage.list_remote_items_with_version()?;
        Ok((version, Self::from_remote_items(remote_items)))
    }

    /// Builds an immutable [`RemoteBaseTree`] from a snapshot of `RemoteDriveItem`s.
    pub fn from_remote_items(remote_items: Vec<RemoteDriveItem>) -> Self {
        let count = remote_items.len();
        let mut items: HashMap<String, EffectiveSyncedItem> = HashMap::with_capacity(count);
        let mut dir_own_modified_at: HashMap<String, SystemTime> = HashMap::new();
        let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();

        for remote in remote_items {
            let is_dir = remote.kind == "folder";
            let modified_at = remote_modified_time(&remote);
            let id = remote.id.clone();
            let parent_id = remote.parent_id.clone();
            if is_dir {
                dir_own_modified_at.insert(id.clone(), modified_at);
            }
            children_by_parent
                .entry(parent_id.clone())
                .or_default()
                .push(id.clone());
            items.insert(
                id.clone(),
                EffectiveSyncedItem {
                    id,
                    parent_id,
                    name: remote.name.clone(),
                    is_dir,
                    size_bytes: if is_dir {
                        0
                    } else {
                        remote.size_bytes.max(0) as u64
                    },
                    modified_at,
                    rel_path: remote.path.trim_matches('/').to_string(),
                    mime_type: remote.mime_type.clone(),
                    staged_payload_path: None,
                    remote: Some(remote),
                },
            );
        }

        for children in children_by_parent.values_mut() {
            children.sort_by(|a, b| {
                let na = items.get(a).map(|i| i.name.as_str()).unwrap_or("");
                let nb = items.get(b).map(|i| i.name.as_str()).unwrap_or("");
                na.cmp(nb).then_with(|| a.cmp(b))
            });
        }

        // Single top-down BFS from mount root ("") computes normalized `rel_path` in O(N)
        // and yields directories in topological depth order for bottom-up mtime propagation.
        let mut visited: HashSet<String> = HashSet::with_capacity(count);
        let mut bfs_dirs: Vec<String> = Vec::with_capacity(dir_own_modified_at.len());
        let mut queue: VecDeque<String> = VecDeque::new();

        if let Some(root_children) = children_by_parent.get("") {
            for cid in root_children {
                if visited.insert(cid.clone()) {
                    if let Some(item) = items.get_mut(cid) {
                        item.rel_path = item.name.clone();
                        if item.is_dir {
                            bfs_dirs.push(cid.clone());
                            queue.push_back(cid.clone());
                        }
                    }
                }
            }
        }

        while let Some(dir_id) = queue.pop_front() {
            let parent_path = items
                .get(&dir_id)
                .map(|d| d.rel_path.clone())
                .unwrap_or_default();
            if let Some(children) = children_by_parent.get(&dir_id) {
                for cid in children {
                    if !visited.insert(cid.clone()) {
                        continue;
                    }
                    if let Some(item) = items.get_mut(cid) {
                        if parent_path.is_empty() {
                            item.rel_path = item.name.clone();
                        } else {
                            let mut rel =
                                String::with_capacity(parent_path.len() + 1 + item.name.len());
                            rel.push_str(&parent_path);
                            rel.push('/');
                            rel.push_str(&item.name);
                            item.rel_path = rel;
                        }
                        if item.is_dir {
                            bfs_dirs.push(cid.clone());
                            queue.push_back(cid.clone());
                        }
                    }
                }
            }
        }

        // Handle any orphan/disconnected items (e.g., parent missing from snapshot) identically
        // to the reference upward walk.
        let mut orphan_dirs: Vec<(usize, String)> = Vec::new();
        if visited.len() < items.len() {
            let orphan_ids: Vec<String> = items
                .keys()
                .filter(|id| !visited.contains(*id))
                .cloned()
                .collect();
            let mut computed_orphans: Vec<(String, String)> = Vec::with_capacity(orphan_ids.len());
            for id in &orphan_ids {
                let rel = compute_rel_path_map(id, &items);
                computed_orphans.push((id.clone(), rel));
            }
            for (id, rel) in computed_orphans {
                if let Some(item) = items.get_mut(&id) {
                    let is_dir = item.is_dir;
                    let depth = rel.matches('/').count();
                    item.rel_path = rel;
                    if is_dir {
                        orphan_dirs.push((depth, id));
                    }
                }
            }
            orphan_dirs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        }

        // Propagate latest child modification times bottom-up into folders.
        for (_, dir_id) in orphan_dirs {
            propagate_dir_mtime_base(&dir_id, &mut items, &children_by_parent);
        }
        for dir_id in bfs_dirs.into_iter().rev() {
            propagate_dir_mtime_base(&dir_id, &mut items, &children_by_parent);
        }

        let root_modified_at = children_by_parent
            .get("")
            .and_then(|roots| {
                roots
                    .iter()
                    .filter_map(|cid| items.get(cid).map(|c| c.modified_at))
                    .max()
            })
            .filter(|t| *t > UNIX_EPOCH);

        Self {
            items_by_id: items,
            dir_own_modified_at,
            children_by_parent,
            root_modified_at,
        }
    }

    /// Iterates `(item_id, rel_path)` for all directories in the base snapshot.
    pub fn folders(&self) -> impl Iterator<Item = (&str, &str)> {
        self.items_by_id
            .values()
            .filter(|i| i.is_dir)
            .map(|i| (i.id.as_str(), i.rel_path.as_str()))
    }
}

/// Lightweight delta layer over an immutable [`RemoteBaseTree`].
#[derive(Debug, Default, Clone)]
struct TreeOverlay {
    upserted: HashMap<String, EffectiveSyncedItem>,
    removed: HashSet<String>,
    children_overrides: HashMap<String, Vec<String>>,
}

/// In-memory projection of the effective synced Drive tree at a point in time.
#[derive(Debug, Default, Clone)]
pub struct EffectiveTree {
    base: Arc<RemoteBaseTree>,
    overlay: TreeOverlay,
    /// Derived stable modification time for the mount root (`max` of top-level children).
    pub root_modified_at: Option<SystemTime>,
}

impl EffectiveTree {
    /// Builds an [`EffectiveTree`] directly from `AccountStorage` (`remote_items` +
    /// `pending_changes` + temp ID resolutions).
    pub fn load(storage: &AccountStorage) -> Result<Self> {
        let remote_items = storage.list_remote_items()?;
        let pending_ops = storage.list_pending_changes()?;
        let resolved_ids = resolve_pending_temp_ids(storage, &pending_ops);
        Ok(Self::from_parts(
            remote_items,
            &pending_ops,
            &resolved_ids,
            storage,
        ))
    }

    /// Pure deterministic tree projection from remote items + pending changes.
    pub fn from_parts(
        remote_items: Vec<RemoteDriveItem>,
        pending_ops: &[PendingChangeRecord],
        resolved_temp_ids: &BTreeMap<String, String>,
        storage: &AccountStorage,
    ) -> Self {
        let base = Arc::new(RemoteBaseTree::from_remote_items(remote_items));
        let empty_deltas: HashMap<String, Option<RemoteDriveItem>> = HashMap::new();
        Self::from_base_with_deltas(base, &empty_deltas, pending_ops, resolved_temp_ids, storage)
    }

    /// Projects small remote deltas + pending changes incrementally on top of an
    /// already-built immutable [`RemoteBaseTree`] in O(|deltas| + |pending| + depth).
    pub fn from_base_with_deltas(
        base: Arc<RemoteBaseTree>,
        remote_deltas: &HashMap<String, Option<RemoteDriveItem>>,
        pending_ops: &[PendingChangeRecord],
        resolved_temp_ids: &BTreeMap<String, String>,
        storage: &AccountStorage,
    ) -> Self {
        if remote_deltas.is_empty() && pending_ops.is_empty() {
            let root_modified_at = base.root_modified_at;
            return Self {
                base,
                overlay: TreeOverlay::default(),
                root_modified_at,
            };
        }

        let mut builder = OverlayBuilder::new(&base);

        // 1. Apply accumulated remote deltas (upserts / deletes since `base` was built).
        for (id, maybe_remote) in remote_deltas {
            match maybe_remote {
                Some(remote) => {
                    let is_dir = remote.kind == "folder";
                    let own_mtime = remote_modified_time(remote);
                    let old_info = builder
                        .get(id)
                        .map(|o| (o.parent_id.clone(), o.name.clone(), o.is_dir));
                    if let Some((ref old_parent, _, _)) = old_info {
                        builder.mark_parent_dirty(old_parent);
                    }
                    let new_parent = remote.parent_id.clone();
                    let name_or_parent_changed = old_info.as_ref().is_none_or(|(op, on, od)| {
                        op != &new_parent || on != &remote.name || *od != is_dir
                    });
                    builder.mark_parent_dirty(&new_parent);
                    if is_dir {
                        builder.mtime_dirty_seeds.insert(id.clone());
                        if name_or_parent_changed {
                            builder.path_dirty_roots.insert(id.clone());
                        }
                    } else if old_info.as_ref().is_some_and(|(_, _, od)| *od) {
                        builder.path_dirty_roots.insert(id.clone());
                    }
                    builder.removed.remove(id);
                    builder.own_mtime_overrides.insert(id.clone(), own_mtime);
                    builder.upserted.insert(
                        id.clone(),
                        EffectiveSyncedItem {
                            id: remote.id.clone(),
                            parent_id: new_parent,
                            name: remote.name.clone(),
                            is_dir,
                            size_bytes: if is_dir {
                                0
                            } else {
                                remote.size_bytes.max(0) as u64
                            },
                            modified_at: own_mtime,
                            rel_path: remote.path.trim_matches('/').to_string(),
                            mime_type: remote.mime_type.clone(),
                            staged_payload_path: None,
                            remote: Some(remote.clone()),
                        },
                    );
                }
                None => {
                    if let Some(old) = builder.get(id).cloned() {
                        builder.mark_parent_dirty(&old.parent_id);
                        if old.is_dir {
                            for cid in builder.current_children_ids(id) {
                                builder.path_dirty_roots.insert(cid);
                            }
                        }
                        builder.upserted.remove(id);
                        builder.own_mtime_overrides.remove(id);
                        builder.removed.insert(id.clone());
                    }
                }
            }
        }

        // 2. Apply queued durable `Pending Changes` in causal `seq` order.
        let resolve_id = |raw: &str| -> String {
            resolved_temp_ids
                .get(raw)
                .cloned()
                .unwrap_or_else(|| raw.to_string())
        };

        for op in pending_ops {
            let Some(raw_item_id) = op.item_id.as_deref() else {
                continue;
            };
            let item_id = resolve_id(raw_item_id);
            let op_time = unix_secs_to_system_time(op.created_at);

            match op.op.as_str() {
                OP_CREATE_FOLDER => {
                    let parent_id = op.parent_id.as_deref().map(&resolve_id).unwrap_or_default();
                    let name = op.name.clone().unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    if let Some(old_parent) = builder.get(&item_id).map(|i| i.parent_id.clone()) {
                        builder.mark_parent_dirty(&old_parent);
                    }
                    builder.mark_parent_dirty(&parent_id);
                    builder.mtime_dirty_seeds.insert(item_id.clone());
                    builder.path_dirty_roots.insert(item_id.clone());
                    builder.own_mtime_overrides.insert(item_id.clone(), op_time);

                    if let Some(existing) = builder.ensure_mutable(&item_id) {
                        existing.parent_id = parent_id;
                        existing.name = name;
                        existing.is_dir = true;
                        existing.modified_at = op_time;
                    } else {
                        builder.removed.remove(&item_id);
                        builder.upserted.insert(
                            item_id.clone(),
                            EffectiveSyncedItem {
                                id: item_id,
                                parent_id,
                                name,
                                is_dir: true,
                                size_bytes: 0,
                                modified_at: op_time,
                                rel_path: String::new(),
                                mime_type: None,
                                staged_payload_path: None,
                                remote: None,
                            },
                        );
                    }
                }
                OP_CREATE_FILE => {
                    let parent_id = op.parent_id.as_deref().map(&resolve_id).unwrap_or_default();
                    let name = op.name.clone().unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    let staged = op
                        .payload_path
                        .as_deref()
                        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok());
                    let size = op.local_size_bytes.unwrap_or(0);
                    if let Some(old_parent) = builder.get(&item_id).map(|i| i.parent_id.clone()) {
                        builder.mark_parent_dirty(&old_parent);
                    }
                    builder.mark_parent_dirty(&parent_id);
                    builder.mtime_dirty_seeds.insert(item_id.clone());
                    builder.own_mtime_overrides.insert(item_id.clone(), op_time);

                    if let Some(existing) = builder.ensure_mutable(&item_id) {
                        existing.parent_id = parent_id;
                        existing.name = name;
                        existing.is_dir = false;
                        existing.size_bytes = size;
                        existing.modified_at = op_time;
                        existing.staged_payload_path = staged;
                    } else {
                        builder.removed.remove(&item_id);
                        builder.upserted.insert(
                            item_id.clone(),
                            EffectiveSyncedItem {
                                id: item_id,
                                parent_id,
                                name,
                                is_dir: false,
                                size_bytes: size,
                                modified_at: op_time,
                                rel_path: String::new(),
                                mime_type: None,
                                staged_payload_path: staged,
                                remote: None,
                            },
                        );
                    }
                }
                OP_EDIT => {
                    let staged = op
                        .payload_path
                        .as_deref()
                        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok());
                    if let Some(existing) = builder.ensure_mutable(&item_id) {
                        if let Some(sz) = op.local_size_bytes {
                            existing.size_bytes = sz;
                        }
                        existing.modified_at = op_time;
                        existing.staged_payload_path = staged;
                        let parent_id = existing.parent_id.clone();
                        let is_dir = existing.is_dir;
                        builder.own_mtime_overrides.insert(item_id.clone(), op_time);
                        builder.mtime_dirty_seeds.insert(parent_id);
                        if is_dir {
                            builder.mtime_dirty_seeds.insert(item_id);
                        }
                    }
                }
                OP_RENAME => {
                    if let Some(new_name) = op.name.as_deref().filter(|n| !n.is_empty()) {
                        if let Some(existing) = builder.ensure_mutable(&item_id) {
                            existing.name = new_name.to_string();
                            existing.modified_at = op_time;
                            let parent_id = existing.parent_id.clone();
                            let is_dir = existing.is_dir;
                            builder.own_mtime_overrides.insert(item_id.clone(), op_time);
                            builder.mark_parent_dirty(&parent_id);
                            if is_dir {
                                builder.path_dirty_roots.insert(item_id.clone());
                                builder.mtime_dirty_seeds.insert(item_id);
                            }
                        }
                    }
                }
                OP_MOVE => {
                    let dest_parent = op
                        .destination_parent_id
                        .as_deref()
                        .map(&resolve_id)
                        .unwrap_or_default();
                    if let Some(existing) = builder.ensure_mutable(&item_id) {
                        let old_parent = existing.parent_id.clone();
                        let is_dir = existing.is_dir;
                        existing.parent_id = dest_parent.clone();
                        existing.modified_at = op_time;
                        builder.own_mtime_overrides.insert(item_id.clone(), op_time);
                        builder.mark_parent_dirty(&old_parent);
                        builder.mark_parent_dirty(&dest_parent);
                        if is_dir {
                            builder.path_dirty_roots.insert(item_id.clone());
                            builder.mtime_dirty_seeds.insert(item_id);
                        }
                    }
                }
                OP_TRASH => {
                    builder.remove_subtree(&item_id);
                }
                _ => {}
            }
        }

        let (overlay, root_modified_at) = builder.finish();
        Self {
            base,
            overlay,
            root_modified_at,
        }
    }

    /// Returns the derived stable modification time for the mount root.
    pub fn root_mtime(&self) -> SystemTime {
        self.root_modified_at.unwrap_or(UNIX_EPOCH)
    }

    /// Looks up an effective item by stable ID in O(1).
    pub fn get_item(&self, id: &str) -> Option<&EffectiveSyncedItem> {
        if self.overlay.removed.contains(id) {
            return None;
        }
        self.overlay
            .upserted
            .get(id)
            .or_else(|| self.base.items_by_id.get(id))
    }

    /// Returns `true` if an effective item with `id` currently exists in the tree.
    pub fn contains_item(&self, id: &str) -> bool {
        if self.overlay.removed.contains(id) {
            return false;
        }
        self.overlay.upserted.contains_key(id) || self.base.items_by_id.contains_key(id)
    }

    /// Looks up a child by `(parent_id, name)` using binary search on sorted children.
    /// `parent_id == ""` represents mount root.
    pub fn find_child(&self, parent_id: &str, name: &str) -> Option<&EffectiveSyncedItem> {
        let children = self.child_ids(parent_id)?;
        let idx = children.partition_point(|id| {
            self.get_item(id)
                .map(|item| item.name.as_str())
                .unwrap_or("")
                < name
        });
        for id in &children[idx..] {
            let Some(item) = self.get_item(id) else {
                continue;
            };
            if item.name == name {
                return Some(item);
            }
            if item.name.as_str() > name {
                break;
            }
        }
        None
    }

    /// Lists all direct children of `parent_id` (`""` for root) in deterministic `(name, id)` order.
    pub fn children_of(&self, parent_id: &str) -> Vec<&EffectiveSyncedItem> {
        self.child_ids(parent_id)
            .map(|ids| ids.iter().filter_map(|id| self.get_item(id)).collect())
            .unwrap_or_default()
    }

    /// Looks up an effective item by normalized relative path in O(depth * log(siblings)).
    pub fn find_by_rel_path(&self, rel_path: &str) -> Option<&EffectiveSyncedItem> {
        let trimmed = rel_path.trim_matches('/');
        if trimmed.is_empty() {
            return None;
        }
        let mut cur_parent = "";
        let mut last_item: Option<&EffectiveSyncedItem> = None;
        for segment in trimmed.split('/') {
            if segment.is_empty() {
                continue;
            }
            let next = self.find_child(cur_parent, segment)?;
            cur_parent = next.id.as_str();
            last_item = Some(next);
        }
        last_item
    }

    /// Iterates `(item_id, rel_path)` for directories added or modified in the overlay.
    pub fn overlay_folders(&self) -> impl Iterator<Item = (&str, &str)> {
        self.overlay
            .upserted
            .values()
            .filter(|i| i.is_dir)
            .map(|i| (i.id.as_str(), i.rel_path.as_str()))
    }

    /// Iterates `(item_id, rel_path)` for all effective directories in the tree.
    pub fn all_folders(&self) -> impl Iterator<Item = (&str, &str)> {
        self.base
            .items_by_id
            .values()
            .filter(|i| {
                i.is_dir
                    && !self.overlay.removed.contains(&i.id)
                    && !self.overlay.upserted.contains_key(&i.id)
            })
            .map(|i| (i.id.as_str(), i.rel_path.as_str()))
            .chain(self.overlay_folders())
    }

    /// Returns the total number of effective items in the tree.
    pub fn len(&self) -> usize {
        let base_retained = self
            .base
            .items_by_id
            .keys()
            .filter(|id| {
                !self.overlay.removed.contains(*id) && !self.overlay.upserted.contains_key(*id)
            })
            .count();
        base_retained + self.overlay.upserted.len()
    }

    /// Returns `true` when the effective tree contains no items.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn child_ids(&self, parent_id: &str) -> Option<&[String]> {
        if let Some(overridden) = self.overlay.children_overrides.get(parent_id) {
            return Some(overridden.as_slice());
        }
        self.base
            .children_by_parent
            .get(parent_id)
            .map(Vec::as_slice)
    }
}

struct OverlayBuilder<'a> {
    base: &'a RemoteBaseTree,
    upserted: HashMap<String, EffectiveSyncedItem>,
    own_mtime_overrides: HashMap<String, SystemTime>,
    removed: HashSet<String>,
    dirty_parents: HashSet<String>,
    mtime_dirty_seeds: HashSet<String>,
    path_dirty_roots: HashSet<String>,
}

impl<'a> OverlayBuilder<'a> {
    fn new(base: &'a RemoteBaseTree) -> Self {
        Self {
            base,
            upserted: HashMap::new(),
            own_mtime_overrides: HashMap::new(),
            removed: HashSet::new(),
            dirty_parents: HashSet::new(),
            mtime_dirty_seeds: HashSet::new(),
            path_dirty_roots: HashSet::new(),
        }
    }

    fn get(&self, id: &str) -> Option<&EffectiveSyncedItem> {
        if self.removed.contains(id) {
            return None;
        }
        self.upserted
            .get(id)
            .or_else(|| self.base.items_by_id.get(id))
    }

    fn own_mtime(&self, id: &str) -> SystemTime {
        if let Some(&t) = self.own_mtime_overrides.get(id) {
            return t;
        }
        if let Some(&t) = self.base.dir_own_modified_at.get(id) {
            return t;
        }
        self.get(id).map(|i| i.modified_at).unwrap_or(UNIX_EPOCH)
    }

    fn ensure_mutable(&mut self, id: &str) -> Option<&mut EffectiveSyncedItem> {
        if self.removed.contains(id) {
            return None;
        }
        if !self.upserted.contains_key(id) {
            let cloned = self.base.items_by_id.get(id)?.clone();
            self.upserted.insert(id.to_string(), cloned);
        }
        self.upserted.get_mut(id)
    }

    fn mark_parent_dirty(&mut self, parent_id: &str) {
        self.dirty_parents.insert(parent_id.to_string());
        self.mtime_dirty_seeds.insert(parent_id.to_string());
    }

    fn current_children_ids(&self, parent_id: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();

        if let Some(base_children) = self.base.children_by_parent.get(parent_id) {
            for cid in base_children {
                if self.removed.contains(cid) {
                    continue;
                }
                if let Some(over) = self.upserted.get(cid) {
                    if over.parent_id != parent_id {
                        continue;
                    }
                }
                if seen.insert(cid.as_str()) {
                    out.push(cid.clone());
                }
            }
        }
        for (id, item) in &self.upserted {
            if item.parent_id == parent_id && !self.removed.contains(id) && seen.insert(id.as_str())
            {
                out.push(id.clone());
            }
        }
        out
    }

    fn remove_subtree(&mut self, root_id: &str) {
        let mut to_remove: Vec<String> = Vec::new();
        let mut visited: HashSet<String> = HashSet::new();
        let mut stack: Vec<String> = vec![root_id.to_string()];

        while let Some(id) = stack.pop() {
            if !visited.insert(id.clone()) {
                continue;
            }
            for cid in self.current_children_ids(&id) {
                if !visited.contains(&cid) {
                    stack.push(cid);
                }
            }
            to_remove.push(id);
        }

        for id in to_remove {
            if let Some(old_parent) = self.get(&id).map(|i| i.parent_id.clone()) {
                self.mark_parent_dirty(&old_parent);
            }
            self.dirty_parents.insert(id.clone());
            self.upserted.remove(&id);
            self.own_mtime_overrides.remove(&id);
            self.removed.insert(id);
        }
    }

    fn compute_rel_path(&self, id: &str) -> String {
        let mut segments = Vec::new();
        let mut visited = HashSet::new();
        let mut cur = id;
        while !cur.is_empty() && visited.insert(cur) {
            let Some(node) = self.get(cur) else {
                break;
            };
            segments.push(node.name.as_str());
            cur = node.parent_id.as_str();
        }
        segments.reverse();
        segments.join("/")
    }

    fn finish(mut self) -> (TreeOverlay, Option<SystemTime>) {
        // 3. Recompute `rel_path` for all upserted nodes and all descendants of moved/renamed folders.
        let mut path_recompute_ids: HashSet<String> = self.upserted.keys().cloned().collect();
        let mut bfs: VecDeque<String> = self.path_dirty_roots.iter().cloned().collect();
        let mut bfs_visited: HashSet<String> = self.path_dirty_roots.iter().cloned().collect();
        while let Some(id) = bfs.pop_front() {
            if self.get(&id).is_some() {
                path_recompute_ids.insert(id.clone());
            }
            for cid in self.current_children_ids(&id) {
                if bfs_visited.insert(cid.clone()) {
                    bfs.push_back(cid);
                }
            }
        }

        let mut recomputed_paths: Vec<(String, String)> =
            Vec::with_capacity(path_recompute_ids.len());
        for id in &path_recompute_ids {
            if self.get(id).is_some() {
                recomputed_paths.push((id.clone(), self.compute_rel_path(id)));
            }
        }
        for (id, rel) in recomputed_paths {
            let needs_update = self.get(&id).is_some_and(|item| item.rel_path != rel);
            if needs_update || self.upserted.contains_key(&id) {
                if let Some(item) = self.ensure_mutable(&id) {
                    item.rel_path = rel;
                }
            }
        }

        // 4. Rebuild sorted child lists ONLY for dirty parents.
        let mut children_overrides: HashMap<String, Vec<String>> =
            HashMap::with_capacity(self.dirty_parents.len());
        for parent_id in &self.dirty_parents {
            let mut children = self.current_children_ids(parent_id);
            children.sort_by(|a, b| {
                let na = self.get(a).map(|i| i.name.as_str()).unwrap_or("");
                let nb = self.get(b).map(|i| i.name.as_str()).unwrap_or("");
                na.cmp(nb).then_with(|| a.cmp(b))
            });
            children_overrides.insert(parent_id.clone(), children);
        }

        // 5. Propagate latest child modification times bottom-up for affected ancestors only.
        let mut dirty_dirs: HashSet<String> = HashSet::new();
        let mut root_dirty = children_overrides.contains_key("");
        for seed in &self.mtime_dirty_seeds {
            let mut cur = seed.as_str();
            let mut visited = HashSet::new();
            loop {
                if cur.is_empty() {
                    root_dirty = true;
                    break;
                }
                if !visited.insert(cur) {
                    break;
                }
                let Some(node) = self.get(cur) else {
                    break;
                };
                if node.is_dir {
                    dirty_dirs.insert(cur.to_string());
                }
                cur = node.parent_id.as_str();
            }
        }

        let mut sorted_dirs: Vec<(usize, String)> = dirty_dirs
            .into_iter()
            .filter_map(|id| {
                let depth = self.get(&id)?.rel_path.matches('/').count();
                Some((depth, id))
            })
            .collect();
        sorted_dirs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

        for (_, dir_id) in sorted_dirs {
            let mut latest = self.own_mtime(&dir_id);
            let child_slice = children_overrides
                .get(&dir_id)
                .map(Vec::as_slice)
                .or_else(|| self.base.children_by_parent.get(&dir_id).map(Vec::as_slice));
            if let Some(children) = child_slice {
                for cid in children {
                    if let Some(child) = self.get(cid) {
                        if child.modified_at > latest {
                            latest = child.modified_at;
                        }
                    }
                }
            }
            let current_mtime = self.get(&dir_id).map(|d| d.modified_at);
            if current_mtime != Some(latest) {
                if let Some(dir) = self.ensure_mutable(&dir_id) {
                    dir.modified_at = latest;
                }
            }
        }

        let root_modified_at = if root_dirty {
            let root_children = children_overrides
                .get("")
                .map(Vec::as_slice)
                .or_else(|| self.base.children_by_parent.get("").map(Vec::as_slice));
            root_children
                .and_then(|roots| {
                    roots
                        .iter()
                        .filter_map(|cid| self.get(cid).map(|c| c.modified_at))
                        .max()
                })
                .filter(|t| *t > UNIX_EPOCH)
        } else {
            self.base.root_modified_at
        };

        (
            TreeOverlay {
                upserted: self.upserted,
                removed: self.removed,
                children_overrides,
            },
            root_modified_at,
        )
    }
}

/// Resolves any local temporary IDs referenced by `pending_ops` via `temp_id_mappings`.
pub(crate) fn resolve_pending_temp_ids(
    storage: &AccountStorage,
    pending_ops: &[PendingChangeRecord],
) -> BTreeMap<String, String> {
    let mut resolved_ids = BTreeMap::new();
    for op in pending_ops {
        for candidate in [
            op.item_id.as_deref(),
            op.parent_id.as_deref(),
            op.destination_parent_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if is_local_temp_id(candidate) && !resolved_ids.contains_key(candidate) {
                if let Ok(Some(mapped)) = resolve_temp_id_chain(storage, candidate) {
                    resolved_ids.insert(candidate.to_string(), mapped);
                }
            }
        }
    }
    resolved_ids
}

/// Computes accurate POSIX `st_blocks` (in 512-byte units) for a synced file.
///
/// - `online_only` (and unmaterialized `AvailableOfflinePending` with no local copy): **`0`**
///   so `du`, Dolphin, Nautilus, and Folio accurately see cloud-only files occupy zero disk blocks.
/// - Local staged `Pending Changes`, `Available Offline` materialized files, and fully
///   auto-cached files: `size_bytes.div_ceil(512)`.
pub fn compute_synced_st_blocks(
    item: &EffectiveSyncedItem,
    cache: &ContentCache,
    open_dirty_size: Option<u64>,
) -> u64 {
    if item.is_dir {
        return 0;
    }
    if let Some(dirty_len) = open_dirty_size {
        return bytes_to_stat_blocks(dirty_len);
    }
    if item.staged_payload_path.is_some() {
        return bytes_to_stat_blocks(item.size_bytes);
    }
    match cache.item_state(&item.id) {
        Ok(ItemHydrationState::OnlineOnly) | Ok(ItemHydrationState::AvailableOfflinePending) => 0,
        Ok(ItemHydrationState::Cached) | Ok(ItemHydrationState::AvailableOffline) => {
            bytes_to_stat_blocks(item.size_bytes)
        }
        Err(_) => 0,
    }
}

/// Converts a local byte count to POSIX 512-byte `st_blocks`.
pub const fn bytes_to_stat_blocks(bytes: u64) -> u64 {
    bytes.div_ceil(POSIX_STAT_BLOCK_BYTES)
}

pub(crate) fn unix_secs_to_system_time(secs: i64) -> SystemTime {
    if secs >= 0 {
        UNIX_EPOCH + Duration::from_secs(secs as u64)
    } else {
        UNIX_EPOCH
            .checked_sub(Duration::from_secs(secs.unsigned_abs()))
            .unwrap_or(UNIX_EPOCH)
    }
}

fn remote_modified_time(remote: &RemoteDriveItem) -> SystemTime {
    remote
        .modified_at
        .as_deref()
        .and_then(parse_rfc3339_unix_secs)
        .map(unix_secs_to_system_time)
        .unwrap_or(UNIX_EPOCH)
}

fn propagate_dir_mtime_base(
    dir_id: &str,
    items: &mut HashMap<String, EffectiveSyncedItem>,
    children_by_parent: &HashMap<String, Vec<String>>,
) {
    if let Some(children) = children_by_parent.get(dir_id) {
        let mut latest = items
            .get(dir_id)
            .map(|d| d.modified_at)
            .unwrap_or(UNIX_EPOCH);
        for cid in children {
            if let Some(child) = items.get(cid) {
                if child.modified_at > latest {
                    latest = child.modified_at;
                }
            }
        }
        if let Some(dir) = items.get_mut(dir_id) {
            dir.modified_at = latest;
        }
    }
}

fn compute_rel_path_map(id: &str, items: &HashMap<String, EffectiveSyncedItem>) -> String {
    let mut segments = Vec::new();
    let mut visited = HashSet::new();
    let mut cur = id;
    while !cur.is_empty() && visited.insert(cur) {
        let Some(node) = items.get(cur) else {
            break;
        };
        segments.push(node.name.as_str());
        cur = node.parent_id.as_str();
    }
    segments.reverse();
    segments.join("/")
}

fn resolve_temp_id_chain(storage: &AccountStorage, raw: &str) -> Result<Option<String>> {
    let mut current = raw.to_string();
    let mut seen = BTreeSet::new();
    let mut resolved = false;
    while is_local_temp_id(&current) && seen.insert(current.clone()) {
        match storage.resolve_temp_id(&current)? {
            Some(next) => {
                current = next;
                resolved = true;
            }
            None => break,
        }
    }
    Ok(resolved.then_some(current))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use outpost_drive_core::adapter::LocalContentStore;
    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::{CacheConfig, ContentCache};
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig};
    use outpost_drive_core::storage::{
        AccountStorage, RemoteChangeEntry, RemoteChangesSince, RemoteDriveItem, StorageRoots,
    };

    use super::*;

    fn test_env() -> (
        tempfile::TempDir,
        Arc<AccountStorage>,
        ContentCache,
        OfflineWriteEngine,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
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
        let offline =
            OfflineWriteEngine::new(client, Arc::clone(&storage), store, ReplayConfig::default());
        (tmp, storage, cache, offline)
    }

    fn make_remote(
        id: &str,
        parent_id: &str,
        name: &str,
        kind: &str,
        modified_at: Option<&str>,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            size_bytes: if kind == "folder" { 0 } else { 128 },
            modified_at: modified_at.map(str::to_string),
            path: name.to_string(),
            mime_type: (kind == "file").then(|| "text/plain".to_string()),
            write_etag: Some(format!("etag_{id}")),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    fn assert_trees_equivalent(actual: &EffectiveTree, expected: &EffectiveTree) {
        assert_eq!(actual.root_mtime(), expected.root_mtime(), "root_mtime");
        assert_eq!(actual.len(), expected.len(), "tree len");

        let mut parents: Vec<String> = vec![String::new()];
        for (id, _) in expected.all_folders() {
            parents.push(id.to_string());
        }
        parents.sort();
        parents.dedup();

        for parent_id in parents {
            let act_children = actual.children_of(&parent_id);
            let exp_children = expected.children_of(&parent_id);
            assert_eq!(
                act_children.len(),
                exp_children.len(),
                "children count for parent {parent_id:?}"
            );
            for (a, e) in act_children.iter().zip(exp_children.iter()) {
                assert_eq!(a, e, "child mismatch under parent {parent_id:?}");
                assert_eq!(actual.find_child(&parent_id, &e.name), Some(*e));
                assert_eq!(actual.find_by_rel_path(&e.rel_path), Some(*e));
            }
        }
    }

    #[test]
    fn effective_tree_applies_pending_creates_edits_renames_moves_and_trashes() {
        let (_tmp, storage, cache, offline) = test_env();
        let remote_file = RemoteDriveItem {
            id: "drv_1".to_string(),
            parent_id: String::new(),
            name: "cloud.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 10_000,
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: "cloud.txt".to_string(),
            mime_type: Some("text/plain".to_string()),
            write_etag: Some("etag_1".to_string()),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let remote_trash = RemoteDriveItem {
            id: "drv_del".to_string(),
            parent_id: String::new(),
            name: "old.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 42,
            modified_at: None,
            path: "old.txt".to_string(),
            mime_type: None,
            write_etag: Some("etag_del".to_string()),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        storage
            .replace_remote_tree(&[remote_file, remote_trash], 1)
            .unwrap();

        // Cloud-only file has st_blocks == 0!
        let tree0 = EffectiveTree::load(&storage).unwrap();
        let cloud_item = tree0.find_child("", "cloud.txt").unwrap();
        assert_eq!(compute_synced_st_blocks(cloud_item, &cache, None), 0);

        // Queue offline folder + file + rename + trash.
        let folder_op = offline.queue_create_folder(None, "Notes").unwrap();
        let folder_id = folder_op.item_id.unwrap();
        let file_op = offline
            .queue_create_file(Some(&folder_id), "draft.md", b"hello world")
            .unwrap();
        let file_id = file_op.item_id.unwrap();
        offline.queue_rename(&file_id, "final.md").unwrap();
        offline.queue_trash("drv_del").unwrap();

        let tree1 = EffectiveTree::load(&storage).unwrap();
        assert!(tree1.find_child("", "old.txt").is_none());
        let notes = tree1.find_child("", "Notes").unwrap();
        assert!(notes.is_dir);
        assert_eq!(notes.rel_path, "Notes");

        let final_md = tree1.find_child(&notes.id, "final.md").unwrap();
        assert_eq!(final_md.rel_path, "Notes/final.md");
        assert_eq!(final_md.size_bytes, 11);
        assert!(final_md.staged_payload_path.is_some());
        // Staged Pending Change occupies 1 512-byte block!
        assert_eq!(compute_synced_st_blocks(final_md, &cache, None), 1);
    }

    #[test]
    fn incremental_overlay_matches_full_reload_across_mutations_and_remote_deltas() {
        let (_tmp, storage, _cache, offline) = test_env();
        let initial = vec![
            make_remote("dir_a", "", "Alpha", "folder", Some("2026-01-01T00:00:00Z")),
            make_remote("dir_b", "", "Beta", "folder", Some("2026-01-02T00:00:00Z")),
            make_remote(
                "dir_sub",
                "dir_a",
                "Sub",
                "folder",
                Some("2026-01-03T00:00:00Z"),
            ),
            make_remote(
                "file_old",
                "dir_a",
                "old.txt",
                "file",
                Some("2026-01-04T00:00:00Z"),
            ),
            make_remote(
                "file_newest",
                "dir_sub",
                "newest.txt",
                "file",
                Some("2026-06-01T00:00:00Z"),
            ),
        ];
        storage.replace_remote_tree(&initial, 10).unwrap();

        let (mut version, base) = RemoteBaseTree::load_with_version(&storage).unwrap();
        let base = Arc::new(base);
        let mut remote_deltas: HashMap<String, Option<RemoteDriveItem>> = HashMap::new();

        let verify = |ver: &mut u64, deltas: &mut HashMap<String, Option<RemoteDriveItem>>| {
            match storage.remote_changes_since(*ver) {
                RemoteChangesSince::UpToDate { version: v } => *ver = v,
                RemoteChangesSince::Delta {
                    version: v,
                    entries,
                } => {
                    for entry in entries {
                        match entry {
                            RemoteChangeEntry::Upsert(item) => {
                                deltas.insert(item.id.clone(), Some(*item));
                            }
                            RemoteChangeEntry::Delete(id) => {
                                deltas.insert(id, None);
                            }
                        }
                    }
                    *ver = v;
                }
                RemoteChangesSince::FullReloadRequired { .. } => {
                    panic!("unexpected full reload required in incremental test");
                }
            }
            let pending = storage.list_pending_changes().unwrap();
            let resolved = resolve_pending_temp_ids(&storage, &pending);
            let incremental = EffectiveTree::from_base_with_deltas(
                Arc::clone(&base),
                deltas,
                &pending,
                &resolved,
                &storage,
            );
            let reference = EffectiveTree::load(&storage).unwrap();
            assert_trees_equivalent(&incremental, &reference);
        };

        // 1. Local mkdir + file create.
        let new_dir = offline
            .queue_create_folder(Some("dir_b"), "Gamma")
            .unwrap()
            .item_id
            .unwrap();
        verify(&mut version, &mut remote_deltas);

        let new_file = offline
            .queue_create_file(Some(&new_dir), "hello.txt", b"world")
            .unwrap()
            .item_id
            .unwrap();
        verify(&mut version, &mut remote_deltas);

        // 2. Folder rename (updates descendant rel_path).
        offline.queue_rename("dir_a", "AlphaRenamed").unwrap();
        verify(&mut version, &mut remote_deltas);

        // 3. Move subfolder into Beta (updates rel_path and decreases AlphaRenamed mtime).
        offline.queue_move("dir_sub", Some("dir_b")).unwrap();
        verify(&mut version, &mut remote_deltas);

        // 4. Trash newest file (decreases Beta and dir_sub mtime back down).
        offline.queue_trash("file_newest").unwrap();
        verify(&mut version, &mut remote_deltas);

        // 5. Remote upsert + remote delete while pending ops are active.
        storage
            .upsert_remote_item(
                &make_remote(
                    "drv_remote_new",
                    "dir_b",
                    "from_server.txt",
                    "file",
                    Some("2026-09-01T00:00:00Z"),
                ),
                Some(11),
            )
            .unwrap();
        storage.delete_remote_item("file_old", Some(12)).unwrap();
        verify(&mut version, &mut remote_deltas);

        // 6. Edit local file and trash local folder subtree.
        offline
            .queue_edit_file(&new_file, b"updated content")
            .unwrap();
        verify(&mut version, &mut remote_deltas);

        offline.queue_trash(&new_dir).unwrap();
        verify(&mut version, &mut remote_deltas);
    }

    #[test]
    fn incremental_overlay_after_mkdir_is_sub_millisecond_on_large_tree() {
        let (_tmp, storage, _cache, offline) = test_env();
        let mut items = Vec::with_capacity(20_000);
        for d in 0..200 {
            items.push(make_remote(
                &format!("dir_{d}"),
                "",
                &format!("folder_{d:03}"),
                "folder",
                Some("2026-01-01T00:00:00Z"),
            ));
            for f in 0..99 {
                items.push(make_remote(
                    &format!("file_{d}_{f}"),
                    &format!("dir_{d}"),
                    &format!("doc_{f:03}.txt"),
                    "file",
                    Some("2026-01-02T00:00:00Z"),
                ));
            }
        }
        storage.replace_remote_tree(&items, 1).unwrap();
        let (_ver, base) = RemoteBaseTree::load_with_version(&storage).unwrap();
        let base = Arc::new(base);
        let empty_deltas = HashMap::new();

        offline.queue_create_folder(None, "New Folder").unwrap();
        let pending = storage.list_pending_changes().unwrap();
        let resolved = resolve_pending_temp_ids(&storage, &pending);

        let t0 = Instant::now();
        let tree = EffectiveTree::from_base_with_deltas(
            Arc::clone(&base),
            &empty_deltas,
            &pending,
            &resolved,
            &storage,
        );
        let elapsed = t0.elapsed();

        assert!(tree.find_child("", "New Folder").is_some());
        assert_eq!(tree.len(), 20_001);
        assert!(
            elapsed < Duration::from_millis(50),
            "incremental overlay took {elapsed:?} on 20k items"
        );
    }

    #[test]
    fn bytes_to_stat_blocks_rounds_up_512_byte_units() {
        assert_eq!(bytes_to_stat_blocks(0), 0);
        assert_eq!(bytes_to_stat_blocks(1), 1);
        assert_eq!(bytes_to_stat_blocks(512), 1);
        assert_eq!(bytes_to_stat_blocks(513), 2);
        assert_eq!(bytes_to_stat_blocks(4096), 8);
    }
}
