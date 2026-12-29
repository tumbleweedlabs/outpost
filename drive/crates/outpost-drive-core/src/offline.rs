//! Durable `Pending Changes` queue, atomic temp-write + rename coalescing,
//! causal dependency scheduler, simple + `tus` v1.0 resumable upload replay,
//! `write_etag` chaining, S3 `202 Accepted` job waiting, active Share-Link
//! Trash-impact holds, and first-class conflict resolution (Ticket #1291 / ADR-0039).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::adapter::{ContentStore, LocalContentStore};
use crate::content::{Clock, SystemClock};
use crate::error::{DriveError, Result};
use crate::http::{DriveHttpClient, DriveJobStatus, DriveMutationOutcome, UploadCollisionPolicy};
use crate::ignore::is_ignored_path;
use crate::sse::SseEvent;
use crate::storage::{
    ensure_private_dir, AccountStorage, ConflictRecord, OfflineFileRecord, PendingChangeRecord,
    RemoteDriveItem,
};

/// Durable `Pending Changes` operation identifiers.
pub const OP_CREATE_FOLDER: &str = "create_folder";
pub const OP_CREATE_FILE: &str = "create_file";
pub const OP_EDIT: &str = "edit";
pub const OP_RENAME: &str = "rename";
pub const OP_MOVE: &str = "move";
pub const OP_TRASH: &str = "trash";

/// Durable `Pending Changes` lifecycle states.
pub const STATE_QUEUED: &str = "queued";
pub const STATE_IN_PROGRESS: &str = "in_progress";
pub const STATE_WAITING_JOB: &str = "waiting_job";
pub const STATE_CONFLICT: &str = "conflict";
pub const STATE_TRASH_IMPACT_HOLD: &str = "trash_impact_hold";
pub const STATE_FAILED: &str = "failed";

/// Durable conflict reason tags.
pub const CONFLICT_REASON_VERSION: &str = "version_conflict";
pub const CONFLICT_REASON_EDIT_VS_REMOTE_DELETE: &str = "edit_vs_remote_delete";
pub const CONFLICT_REASON_NAME_COLLISION: &str = "name_collision";
pub const CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT: &str = "trash_share_link_impact";

/// Prefix for locally minted temporary item IDs before server creation completes.
pub const LOCAL_TEMP_ID_PREFIX: &str = "local_";

/// Default simple upload threshold matching Outpost server `MaxSimpleUploadBytes` (25 MiB).
pub const DEFAULT_SIMPLE_UPLOAD_MAX_BYTES: u64 = 25 * 1024 * 1024;

/// Default `tus` v1.0 chunk size matching Outpost server `DefaultTUSChunkBytes` (16 MiB).
pub const DEFAULT_TUS_CHUNK_BYTES: usize = 16 * 1024 * 1024;

const DEFAULT_JOB_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_MAX_STORAGE_BUSY_RETRIES: usize = 8;
const DEFAULT_STORAGE_BUSY_RETRY_DELAY: Duration = Duration::from_millis(250);
const MAX_STORAGE_BUSY_RETRY_DELAY: Duration = Duration::from_secs(4);
const MAX_MISSING_JOB_LOOKUPS: usize = 3;
const MAX_TUS_OFFSET_RECOVERY_RETRIES: usize = 4;
const MAX_TUS_SESSION_RESTARTS: usize = 1;
const MAX_CONFLICT_COPY_ATTEMPTS: usize = 100;
const JOB_STATUS_TIMED_OUT: &str = "timed_out";
const JOB_STATUS_MISSING: &str = "missing";

/// Computes bounded exponential backoff (`base * 2^min(attempt, 4)`, capped at
/// `max(base, 4s)`) for `409 storage_job_conflict` busy retries and daemon wakeups.
/// Returns [`Duration::ZERO`] whenever `base` is zero so unit/contract tests never sleep.
pub fn compute_storage_busy_backoff(base: Duration, attempt: usize) -> Duration {
    if base.is_zero() {
        return Duration::ZERO;
    }
    let shift = attempt.min(4) as u32;
    let cap = MAX_STORAGE_BUSY_RETRY_DELAY.max(base);
    base.saturating_mul(1u32 << shift).min(cap)
}

fn is_missing_job_error(err: &DriveError) -> bool {
    matches!(
        err,
        DriveError::ItemNotFound { .. }
            | DriveError::ApiError {
                status: 404 | 410,
                ..
            }
    )
}

/// Returns `true` when `item_id` is a locally allocated temporary ID awaiting server creation.
pub fn is_local_temp_id(item_id: &str) -> bool {
    item_id.starts_with(LOCAL_TEMP_ID_PREFIX)
}

/// Returns `true` when `err` is a transient network, auth, rate-limit, 5xx, busy, or
/// job-wait timeout error that should leave the `Pending Change` queued/waiting for the
/// next reconnect pass instead of marking the item permanently `failed`.
pub fn is_transient_replay_error(err: &DriveError) -> bool {
    match err {
        DriveError::HttpTransport(_) | DriveError::StorageBusy { .. } | DriveError::Sse(_) => true,
        DriveError::ApiError { status, .. } => {
            matches!(*status, 401 | 408 | 429 | 500..=599)
        }
        DriveError::DriveJobFailed { status, .. } => status == JOB_STATUS_TIMED_OUT,
        _ => false,
    }
}

/// Configuration for [`OfflineWriteEngine`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayConfig {
    /// Files up to this byte size use simple upload (`POST /api/v1/drive/items/upload`);
    /// larger files use `tus` v1.0 resumable chunk uploads (`/api/v1/uploads`).
    pub simple_upload_max_bytes: u64,
    /// Chunk size used for `tus` v1.0 `PATCH` requests.
    pub tus_chunk_bytes: usize,
    /// Include hidden dotfiles/dotfolders when fetching server items (`show_hidden=true`).
    pub show_hidden: bool,
    /// Maximum time to wait for an asynchronous S3 `202 Accepted` job to finish.
    pub job_wait_timeout: Duration,
    /// Maximum retries when an S3 mutation returns `409 storage_job_conflict` while waiting
    /// on an existing Workspace S3 job.
    pub max_storage_busy_retries: usize,
    /// Base backoff delay applied when `409 storage_job_conflict` retries without an active
    /// Drive job or when the daemon schedules a follow-up wake after a pass skipped busy items.
    /// Set to [`Duration::ZERO`] in unit/contract tests for zero wall-clock sleeps.
    pub storage_busy_retry_delay: Duration,
    /// Optional cap on how many `tus` chunks one `replay_next` call uploads before yielding
    /// [`ReplayStepOutcome::PartialUpload`] (primarily used by tests to exercise crash/disconnect
    /// resumption deterministically without sleeps).
    pub max_tus_chunks_per_step: Option<usize>,
}

impl Default for ReplayConfig {
    fn default() -> Self {
        Self {
            simple_upload_max_bytes: DEFAULT_SIMPLE_UPLOAD_MAX_BYTES,
            tus_chunk_bytes: DEFAULT_TUS_CHUNK_BYTES,
            show_hidden: true,
            job_wait_timeout: DEFAULT_JOB_WAIT_TIMEOUT,
            max_storage_busy_retries: DEFAULT_MAX_STORAGE_BUSY_RETRIES,
            storage_busy_retry_delay: DEFAULT_STORAGE_BUSY_RETRY_DELAY,
            max_tus_chunks_per_step: None,
        }
    }
}

/// User-selected conflict resolution strategy (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictResolution {
    /// Keep the User's local version (re-uploading/re-applying with latest server `write_etag`).
    KeepMine,
    /// Keep the server's version (discarding conflicting local changes and restoring server bytes).
    KeepServer,
    /// Restore the server's version at the original path and save the User's local version as
    /// `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`.
    KeepBoth,
}

/// User-selected confirmation for a Trash operation held due to active `Share Link`s.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashImpactResolution {
    /// Explicitly confirm moving to Trash and revoking affected `Share Link`s.
    TrashAndRevokeShareLinks,
    /// Cancel the offline Trash operation and keep the item + its `Share Link`s intact.
    KeepFile,
}

/// Outcome of resolving one conflict record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictResolutionOutcome {
    ResolvedKeepMine {
        item: Option<RemoteDriveItem>,
    },
    ResolvedKeepServer {
        item: Option<RemoteDriveItem>,
    },
    ResolvedKeepBoth {
        server_item: Option<RemoteDriveItem>,
        conflict_copy: RemoteDriveItem,
    },
    /// Resolving encountered another concurrent server modification; the conflict
    /// record has been refreshed with the latest server version.
    Reconflicted(ConflictRecord),
    /// Resolving a Trash or colliding-item replacement encountered active `Share Link`s
    /// requiring explicit confirmation via [`OfflineWriteEngine::resolve_trash_impact`].
    HeldTrashImpact(ConflictRecord),
}

/// Aggregate result of resolving multiple conflicts in bulk.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BulkConflictResolutionReport {
    pub resolved: Vec<(String, ConflictResolutionOutcome)>,
    pub failed: Vec<(String, String)>,
}

/// Outcome of replaying a single runnable `Pending Change`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayStepOutcome {
    Completed {
        op_id: String,
        op: String,
        item_id: Option<String>,
        new_write_etag: Option<String>,
        used_tus: bool,
        waited_job_id: Option<String>,
    },
    /// Identical content (`content_sha256` or byte match) or already-trashed target
    /// resolved cleanly with zero conflict clutter.
    SelfHealed {
        op_id: String,
        item_id: String,
        reason: String,
    },
    /// `tus` upload persisted chunk progress and yielded cleanly (e.g. `max_tus_chunks_per_step`).
    PartialUpload {
        op_id: String,
        tus_upload_id: String,
        offset: u64,
        total_bytes: u64,
    },
    /// Genuine divergence held as a first-class conflict; local version stays live and
    /// independent subtrees remain unblocked.
    HeldConflict {
        op_id: String,
        conflict: ConflictRecord,
    },
    /// Trash operation paused because `POST /api/v1/drive/trash/impact` reported active
    /// `Share Link`s requiring explicit User confirmation.
    HeldTrashImpact {
        op_id: String,
        conflict: ConflictRecord,
    },
    /// No further runnable `Pending Changes` exist (queue is empty or all remaining ops
    /// depend on paused conflicts/holds).
    NoRunnableOps,
}

/// Summary of draining all currently runnable `Pending Changes`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReplayReport {
    pub completed: Vec<ReplayStepOutcome>,
    pub self_healed: Vec<ReplayStepOutcome>,
    pub partial_uploads: Vec<ReplayStepOutcome>,
    pub conflicts_held: Vec<ConflictRecord>,
    pub trash_impact_held: Vec<ConflictRecord>,
    /// `Pending Changes` skipped during this pass because S3 returned `409 storage_job_conflict`.
    /// Each skipped item remains `queued` (preserving its `Idempotency-Key` and never staging
    /// a Sync Conflict) while unrelated subtrees finish in the same pass; callers such as the
    /// daemon schedule a follow-up replay wake whenever this list is non-empty.
    pub skipped_busy: Vec<(String, String)>,
    /// Permanent per-item errors that marked only the affected op `failed` while allowing
    /// independent subtrees to continue.
    pub failed: Vec<(String, String)>,
    /// Populated when the pass stopped early due to a transient error (network drop, 401,
    /// 429, 5xx, or job-wait timeout) while leaving the op `queued`/`waiting_job`.
    pub stopped_transient_error: Option<String>,
}

/// Durable `Pending Changes` queueing, causal replay, and first-class conflict
/// resolution engine for Outpost Drive.
pub struct OfflineWriteEngine {
    client: DriveHttpClient,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    local_content: LocalContentStore,
    config: ReplayConfig,
    clock: Arc<dyn Clock>,
    queue_lock: Mutex<()>,
}

impl OfflineWriteEngine {
    /// Creates an `OfflineWriteEngine` with the default [`SystemClock`].
    pub fn new(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        config: ReplayConfig,
    ) -> Self {
        Self::with_clock(
            client,
            storage,
            content_store,
            config,
            Arc::new(SystemClock),
        )
    }

    /// Creates an `OfflineWriteEngine` with an injectable [`Clock`] for deterministic
    /// timestamps and conflict copy dates (`YYYY-MM-DD`).
    pub fn with_clock(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        config: ReplayConfig,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let local_content = LocalContentStore::new(storage.paths().clone());
        let engine = Self {
            client,
            storage,
            content_store,
            local_content,
            config,
            clock,
            queue_lock: Mutex::new(()),
        };
        let _ = engine.clean_orphaned_temp_files();
        engine
    }

    /// Returns the underlying two-tier storage.
    pub fn storage(&self) -> &Arc<AccountStorage> {
        &self.storage
    }

    /// Returns the active [`ReplayConfig`].
    pub fn config(&self) -> ReplayConfig {
        self.config
    }

    /// Replaces the engine's [`ReplayConfig`].
    pub fn set_config(&mut self, config: ReplayConfig) {
        self.config = config;
    }

    /// Removes orphaned `.tmp` staging files in `staged/` and `conflicts/` left behind
    /// by an interrupted write.
    pub fn clean_orphaned_temp_files(&self) -> Result<()> {
        for dir in [
            &self.storage.paths().staged_dir,
            &self.storage.paths().conflicts_dir,
        ] {
            let entries = match fs::read_dir(dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(source) => {
                    return Err(DriveError::Io {
                        path: dir.clone(),
                        source,
                    });
                }
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let s = name.to_string_lossy();
                if s.starts_with('.') && s.ends_with(".tmp") {
                    let _ = make_writable_and_remove(&entry.path());
                }
            }
        }
        Ok(())
    }

    fn ensure_writable(&self) -> Result<()> {
        let status = self.storage.lock_status()?;
        if status.locked {
            return Err(DriveError::AccountLocked {
                reason: status.reason,
            });
        }
        Ok(())
    }

    fn lock_queue(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.queue_lock
            .lock()
            .map_err(|_| DriveError::StorageDb("offline queue mutex poisoned".to_string()))
    }

    /// Resolves any previously mapped `local_...` temporary ID to its assigned server ID
    /// (following transitive mappings safely).
    fn resolve_mapped_id(&self, id: &str) -> Result<String> {
        let mut current = id.trim().to_string();
        let mut seen = BTreeSet::new();
        while is_local_temp_id(&current) && seen.insert(current.clone()) {
            match self.storage.resolve_temp_id(&current)? {
                Some(mapped) => current = mapped,
                None => break,
            }
        }
        Ok(current)
    }

    fn resolve_optional_mapped_id(&self, id: Option<&str>) -> Result<Option<String>> {
        match normalize_optional_id(id) {
            Some(raw) => Ok(Some(self.resolve_mapped_id(&raw)?)),
            None => Ok(None),
        }
    }

    /// Re-queues a previously `failed` `Pending Change` with a fresh `Idempotency-Key`
    /// so the user or daemon can retry it without replaying a stale 24-hour idempotency response.
    pub fn retry_failed_op(&self, op_id: &str) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let mut op =
            self.storage
                .get_pending_change(op_id)?
                .ok_or_else(|| DriveError::ItemNotFound {
                    item_id: op_id.to_string(),
                })?;
        if op.state != STATE_FAILED {
            return Ok(op);
        }
        op.state = STATE_QUEUED.to_string();
        op.last_error = None;
        op.active_job_id = None;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        self.storage.upsert_pending_change(&op)?;
        self.storage
            .get_pending_change(&op.id)?
            .ok_or_else(|| DriveError::StorageDb("retried pending change vanished".to_string()))
    }

    /// Re-queues all `failed` `Pending Changes` with fresh `Idempotency-Key`s.
    pub fn retry_all_failed(&self) -> Result<usize> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let mut count = 0usize;
        for mut op in self.storage.list_pending_changes()? {
            if op.state == STATE_FAILED {
                op.state = STATE_QUEUED.to_string();
                op.last_error = None;
                op.active_job_id = None;
                op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                self.storage.upsert_pending_change(&op)?;
                count += 1;
            }
        }
        Ok(count)
    }

    /// Queues an offline folder creation durably in `durable.sqlite`, assigning a local
    /// temporary ID (`local_<uuid>`) that dependent child creates/moves can reference
    /// immediately before reconnect.
    pub fn queue_create_folder(
        &self,
        parent_id: Option<&str>,
        name: &str,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = self.resolve_optional_mapped_id(parent_id)?;
        let local_path = self.compute_child_path(parent_id_norm.as_deref(), &name)?;
        if is_ignored_path(&local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "path matches built-in Outpost Drive ignore list: {local_path}"
            )));
        }

        let op_id = new_op_id();
        let temp_id = new_local_temp_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(temp_id),
            parent_id: parent_id_norm,
            op: OP_CREATE_FOLDER.to_string(),
            name: Some(name),
            local_path: Some(local_path),
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline file creation durably in `durable.sqlite` + `staged/`, assigning
    /// a local temporary ID (`local_<uuid>`).
    pub fn queue_create_file(
        &self,
        parent_id: Option<&str>,
        name: &str,
        bytes: &[u8],
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = self.resolve_optional_mapped_id(parent_id)?;
        let local_path = self.compute_child_path(parent_id_norm.as_deref(), &name)?;
        if is_ignored_path(&local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "path matches built-in Outpost Drive ignore list: {local_path}"
            )));
        }

        let op_id = new_op_id();
        let temp_id = new_local_temp_id();
        let (rel_staged, sha256_hex) = self.stage_payload_bytes(&op_id, bytes)?;
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(temp_id),
            parent_id: parent_id_norm,
            op: OP_CREATE_FILE.to_string(),
            payload_path: Some(rel_staged),
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name: Some(name),
            local_path: Some(local_path),
            local_sha256: Some(sha256_hex),
            local_size_bytes: Some(bytes.len() as u64),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline file edit durably in `durable.sqlite` + `staged/`.
    ///
    /// Coalesces consecutive back-to-back **queued** (not yet uploading) edits using a
    /// unique staged payload filename + compare-and-set on `state = 'queued'`, so an edit
    /// saved concurrently while an earlier upload is `in_progress` is NEVER lost.
    pub fn queue_edit_file(&self, item_id: &str, bytes: &[u8]) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_edit_file_locked(item_id, bytes, None)
    }

    fn queue_edit_file_locked(
        &self,
        raw_item_id: &str,
        bytes: &[u8],
        drop_queued_temp_op_id: Option<&str>,
    ) -> Result<PendingChangeRecord> {
        let item_id = self.resolve_mapped_id(raw_item_id)?;
        if item_id.is_empty() {
            return Err(DriveError::InvalidConfig(
                "item_id must not be empty for edit".to_string(),
            ));
        }

        let all_ops = self.storage.list_pending_changes()?;
        let latest_for_item = all_ops
            .iter()
            .rev()
            .find(|op| op.item_id.as_deref() == Some(item_id.as_str()));

        // Coalesce when the latest op for this item is `queued` or `failed`
        // (never touching an `in_progress` upload) and is a `create_file` or `edit`.
        // Requeueing a `failed` op with updated bytes and a fresh `Idempotency-Key`
        // ensures subsequent saves are never deadlocked behind an earlier failed op.
        if let Some(prev) = latest_for_item {
            if matches!(prev.state.as_str(), STATE_QUEUED | STATE_FAILED)
                && (prev.op == OP_CREATE_FILE || prev.op == OP_EDIT)
            {
                let (rel_staged, sha256_hex) = self.stage_payload_bytes(&prev.id, bytes)?;
                let old_payload = prev.payload_path.clone();
                let mut updated = prev.clone();
                updated.state = STATE_QUEUED.to_string();
                updated.payload_path = Some(rel_staged);
                updated.local_sha256 = Some(sha256_hex);
                updated.local_size_bytes = Some(bytes.len() as u64);
                updated.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                updated.tus_upload_id = None;
                updated.tus_offset = 0;
                updated.active_job_id = None;
                updated.last_error = None;
                let (stored, _dropped) = self.storage.atomic_commit_edit_and_drop_queued_temp(
                    &updated,
                    true,
                    drop_queued_temp_op_id,
                )?;
                // Remove superseded staged file ONLY if we actually coalesced into `prev.id`.
                if stored.id == prev.id {
                    if let Some(old_rel) = old_payload.as_deref() {
                        let _ = self.remove_durable_rel_file(old_rel);
                    }
                }
                // Requeue any earlier failed ops for this same item so this coalesced op
                // is never blocked behind an earlier failed create/rename/move.
                self.requeue_failed_ops_for_item_locked(&item_id, Some(&stored.id))?;
                return Ok(stored);
            }
        }

        // Requeue any earlier failed ops for this item before appending a new edit so
        // the new edit cannot deadlock behind a failed preceding op.
        self.requeue_failed_ops_for_item_locked(&item_id, None)?;

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
            base_content_sha256,
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let (rel_staged, sha256_hex) = self.stage_payload_bytes(&op_id, bytes)?;
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
            parent_id,
            op: OP_EDIT.to_string(),
            payload_path: Some(rel_staged),
            expected_write_etag: expected_etag,
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path,
            local_sha256: Some(sha256_hex),
            local_size_bytes: Some(bytes.len() as u64),
            base_content_sha256,
            ..Default::default()
        };
        let (stored, _dropped) = self.storage.atomic_commit_edit_and_drop_queued_temp(
            &record,
            false,
            drop_queued_temp_op_id,
        )?;
        Ok(stored)
    }

    fn requeue_failed_ops_for_item_locked(
        &self,
        item_id: &str,
        skip_op_id: Option<&str>,
    ) -> Result<()> {
        for mut op in self.storage.list_pending_changes()? {
            if op.state == STATE_FAILED
                && op.item_id.as_deref() == Some(item_id)
                && skip_op_id != Some(op.id.as_str())
            {
                op.state = STATE_QUEUED.to_string();
                op.last_error = None;
                op.active_job_id = None;
                op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                self.storage.upsert_pending_change(&op)?;
            }
        }
        Ok(())
    }

    /// Coalesces an atomic editor save (`write temp file -> rename temp onto existing target`)
    /// into an in-place [`OP_EDIT`] on `target_item_id`, preserving `target_item_id`'s stable
    /// server ID, `Share Link`s, and `expected_write_etag`.
    ///
    /// Atomically drops the temp `create_file` when it is still `queued`, or queues a
    /// cleanup `OP_TRASH` if the temp file had already started uploading or committed to
    /// the server, so zero temp-file clutter is left behind.
    pub fn queue_atomic_save(
        &self,
        temp_item_id: Option<&str>,
        target_item_id: &str,
        override_bytes: Option<&[u8]>,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_atomic_save_locked(temp_item_id, target_item_id, override_bytes)
    }

    fn queue_atomic_save_locked(
        &self,
        temp_item_id: Option<&str>,
        target_item_id: &str,
        override_bytes: Option<&[u8]>,
    ) -> Result<PendingChangeRecord> {
        let resolved_temp_id = match temp_item_id {
            Some(tid) => Some(self.resolve_mapped_id(tid)?),
            None => None,
        };
        let ops = self.storage.list_pending_changes()?;
        let temp_op = resolved_temp_id.as_deref().and_then(|tid| {
            ops.iter()
                .find(|o| o.item_id.as_deref() == Some(tid) && o.op == OP_CREATE_FILE)
                .cloned()
        });

        let payload_bytes = match override_bytes {
            Some(b) => b.to_vec(),
            None => {
                let create_op = temp_op.as_ref().ok_or_else(|| DriveError::ItemNotFound {
                    item_id: resolved_temp_id
                        .clone()
                        .unwrap_or_else(|| "<missing-temp>".to_string()),
                })?;
                let staged_rel = create_op.payload_path.as_deref().ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "temp create_file op {} has no staged payload",
                        create_op.id
                    ))
                })?;
                self.read_durable_rel_file(staged_rel)?
            }
        };

        let temp_is_queued = temp_op.as_ref().is_some_and(|op| op.state == STATE_QUEUED);
        let drop_id = temp_is_queued
            .then(|| temp_op.as_ref().map(|o| o.id.as_str()))
            .flatten();

        let edit_record = self.queue_edit_file_locked(target_item_id, &payload_bytes, drop_id)?;

        if temp_is_queued {
            if let Some(rel) = temp_op.as_ref().and_then(|o| o.payload_path.as_deref()) {
                let _ = self.remove_durable_rel_file(rel);
            }
        } else if let Some(tid) = resolved_temp_id.as_deref() {
            // Temp file was already in_progress or already uploaded to the server ->
            // queue a Trash cleanup for the temp file so it never lingers on the server.
            let _ = self.queue_trash_locked(tid)?;
        }

        Ok(edit_record)
    }

    /// Queues an offline rename durably in `durable.sqlite`.
    ///
    /// Automatically detects desktop editor atomic temp-write + rename patterns:
    /// if `item_id` is a queued local `create_file` (`local_...`) being renamed onto an
    /// existing file with `new_name` in the same parent folder, this transparently coalesces
    /// the temp create + rename into an in-place [`OP_EDIT`] on the existing file, preserving
    /// its stable `item_id` and active `Share Link`s.
    pub fn queue_rename(&self, item_id: &str, new_name: &str) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let item_id = self.resolve_mapped_id(item_id)?;
        let new_name = validate_item_name(new_name)?;
        let all_ops = self.storage.list_pending_changes()?;

        // Detect atomic temp-write + rename onto an existing sibling file.
        if is_local_temp_id(&item_id) {
            if let Some(temp_create) = all_ops.iter().find(|op| {
                op.item_id.as_deref() == Some(item_id.as_str()) && op.op == OP_CREATE_FILE
            }) {
                let has_later_ops = all_ops.iter().any(|op| {
                    op.item_id.as_deref() == Some(item_id.as_str()) && op.id != temp_create.id
                });
                if !has_later_ops {
                    if let Some(existing_target_id) = self.find_existing_file_in_parent(
                        temp_create.parent_id.as_deref(),
                        &new_name,
                        Some(item_id.as_str()),
                        &all_ops,
                    )? {
                        return self.queue_atomic_save_locked(
                            Some(item_id.as_str()),
                            &existing_target_id,
                            None,
                        );
                    }
                }
            }
        }

        let ItemContext {
            parent_id,
            expected_etag,
            base_content_sha256,
            ..
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let new_local_path = self.compute_child_path(parent_id.as_deref(), &new_name)?;
        if is_ignored_path(&new_local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "renamed path matches built-in Outpost Drive ignore list: {new_local_path}"
            )));
        }

        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
            parent_id,
            op: OP_RENAME.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name: Some(new_name),
            local_path: Some(new_local_path),
            base_content_sha256: if is_folder { None } else { base_content_sha256 },
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline move (`POST /api/v1/drive/items/transfer`, `operation: "move"`)
    /// durably in `durable.sqlite`.
    pub fn queue_move(
        &self,
        item_id: &str,
        destination_parent_id: Option<&str>,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let item_id = self.resolve_mapped_id(item_id)?;
        let dest_norm = self.resolve_optional_mapped_id(destination_parent_id)?;
        let all_ops = self.storage.list_pending_changes()?;
        let ItemContext {
            parent_id: old_parent_id,
            name,
            expected_etag,
            base_content_sha256,
            ..
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let new_local_path = match name.as_deref() {
            Some(n) => Some(self.compute_child_path(dest_norm.as_deref(), n)?),
            None => None,
        };
        if let Some(lp) = new_local_path.as_deref() {
            if is_ignored_path(lp) {
                return Err(DriveError::InvalidConfig(format!(
                    "destination path matches built-in Outpost Drive ignore list: {lp}"
                )));
            }
        }
        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
            parent_id: old_parent_id,
            destination_parent_id: dest_norm,
            op: OP_MOVE.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path: new_local_path,
            base_content_sha256: if is_folder { None } else { base_content_sha256 },
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline Trash-only delete (`POST /api/v1/drive/trash` — NEVER permanent
    /// Trash purge) durably in `durable.sqlite`.
    ///
    /// If `item_id` was created offline (`local_...`) and has not started uploading to the
    /// server, cancels the entire unsent local subtree (including descendants and conflicts)
    /// cleanly and returns `Ok(None)`. If the local create is already `in_progress`, queues
    /// a real `OP_TRASH` depending on it so the server copy is trashed once the upload lands.
    pub fn queue_trash(&self, item_id: &str) -> Result<Option<PendingChangeRecord>> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_trash_locked(item_id)
    }

    fn queue_trash_locked(&self, raw_item_id: &str) -> Result<Option<PendingChangeRecord>> {
        let item_id = self.resolve_mapped_id(raw_item_id)?;
        let all_ops = self.storage.list_pending_changes()?;

        if is_local_temp_id(&item_id) {
            let root_in_flight = all_ops.iter().any(|op| {
                op.item_id.as_deref() == Some(item_id.as_str())
                    && matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB)
            });

            if !root_in_flight {
                // Collect entire transitive local subtree under item_id so deleting an
                // unsent folder never orphans queued children or dangling conflicts!
                let subtree = collect_pending_subtree_ids(&item_id, &all_ops);
                for op in &all_ops {
                    let in_subtree = op.item_id.as_deref().is_some_and(|id| subtree.contains(id))
                        || op
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| subtree.contains(pid));
                    if in_subtree
                        && !matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB)
                    {
                        if let Some(rel) = op.payload_path.as_deref() {
                            let _ = self.remove_durable_rel_file(rel);
                        }
                        if let Some(cid) = op.conflict_id.as_deref() {
                            if let Some(c) = self.storage.get_conflict(cid)? {
                                let _ = self.cleanup_conflict_artifacts(&c);
                            }
                        }
                        let _ = self.storage.delete_pending_change(&op.id)?;
                    }
                }
                for sub_id in &subtree {
                    for c in self.storage.list_conflicts_by_item_id(sub_id)? {
                        if c.item_id == *sub_id {
                            let _ = self.cleanup_conflict_artifacts(&c);
                        }
                    }
                }
                return Ok(None);
            }
            // Root local create is already in-flight -> fall through and queue an OP_TRASH
            // that will wait for the create to commit + substitute server_id, then trash it!
        }

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
            base_content_sha256,
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
            parent_id,
            op: OP_TRASH.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path,
            trash_impact_confirmed: false,
            base_content_sha256: if is_folder { None } else { base_content_sha256 },
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        let stored = self
            .storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))?;
        Ok(Some(stored))
    }

    /// Returns the next causally runnable `PendingChangeRecord` without blocking
    /// independent subtrees behind a paused conflict, Trash-impact hold, or failed item.
    pub fn next_runnable_op(&self) -> Result<Option<PendingChangeRecord>> {
        self.next_runnable_op_excluding(&BTreeSet::new())
    }

    fn next_runnable_op_excluding(
        &self,
        skipped_op_ids: &BTreeSet<String>,
    ) -> Result<Option<PendingChangeRecord>> {
        let ops = self.storage.list_pending_changes()?;
        if ops.is_empty() {
            return Ok(None);
        }
        let conflicts = self.storage.list_conflicts()?;

        // Load only the remote items referenced by pending ops / conflicts plus their
        // ancestor chains via indexed primary-key lookups instead of scanning the full
        // `remote_items` table on every sync wake / replay step.
        let mut seed_ids: Vec<&str> = Vec::new();
        for op in &ops {
            if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
                seed_ids.push(id);
            }
            if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
                seed_ids.push(pid);
            }
            if let Some(dpid) = op
                .destination_parent_id
                .as_deref()
                .filter(|s| !s.is_empty())
            {
                seed_ids.push(dpid);
            }
        }
        for c in &conflicts {
            if !c.item_id.is_empty() {
                seed_ids.push(c.item_id.as_str());
            }
            if let Some(sid) = c.server_item_id.as_deref().filter(|s| !s.is_empty()) {
                seed_ids.push(sid);
            }
            if let Some(spid) = c.server_parent_id.as_deref().filter(|s| !s.is_empty()) {
                seed_ids.push(spid);
            }
        }

        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut relevant_remote_items: Vec<RemoteDriveItem> = Vec::new();
        for seed in seed_ids {
            let mut cur = seed.to_string();
            let mut depth = 0usize;
            while !cur.is_empty() && depth < 128 && visited.insert(cur.clone()) {
                depth += 1;
                if is_local_temp_id(&cur) {
                    break;
                }
                let Some(item) = self.storage.get_remote_item(&cur)? else {
                    break;
                };
                let next_parent = item.parent_id.clone();
                relevant_remote_items.push(item);
                cur = next_parent;
            }
        }

        Ok(select_next_runnable_op_excluding(
            &ops,
            &conflicts,
            &relevant_remote_items,
            skipped_op_ids,
        ))
    }

    /// Replays the next causally runnable `Pending Change` against Outpost.
    pub async fn replay_next(&self, access_token: &str) -> Result<ReplayStepOutcome> {
        self.ensure_writable()?;
        let Some(op) = self.next_runnable_op()? else {
            return Ok(ReplayStepOutcome::NoRunnableOps);
        };
        self.execute_single_op(access_token, op).await
    }

    /// Drains all currently runnable `Pending Changes` in causal dependency order.
    ///
    /// - `409 storage_job_conflict` skips only the busy item and its dependents (reusing its
    ///   `Idempotency-Key`, never staging a Sync Conflict) so independent subtrees finish in
    ///   the same pass, recording skipped items in [`ReplayReport::skipped_busy`].
    /// - Transient errors (network drop, 401, 429, 5xx other than `trash/impact` 501, or
    ///   job-wait timeout) leave the op `queued` (or `waiting_job` if an S3 job is active) and
    ///   stop the pass cleanly so reconnecting resumes without losing any work.
    /// - Permanent per-item errors mark only that op `failed` (with a fresh `Idempotency-Key`
    ///   when retried) while independent subtrees continue syncing.
    pub async fn replay_all(&self, access_token: &str) -> Result<ReplayReport> {
        self.ensure_writable()?;
        let mut report = ReplayReport::default();
        let mut skipped_busy_op_ids: BTreeSet<String> = BTreeSet::new();

        loop {
            let Some(op) = self.next_runnable_op_excluding(&skipped_busy_op_ids)? else {
                break;
            };
            let op_id = op.id.clone();
            match self
                .execute_single_op_with_mode(access_token, op, true)
                .await
            {
                Ok(step @ ReplayStepOutcome::Completed { .. }) => {
                    report.completed.push(step);
                }
                Ok(step @ ReplayStepOutcome::SelfHealed { .. }) => {
                    report.self_healed.push(step);
                }
                Ok(step @ ReplayStepOutcome::PartialUpload { .. }) => {
                    report.partial_uploads.push(step);
                    break;
                }
                Ok(ReplayStepOutcome::HeldConflict { conflict, .. }) => {
                    report.conflicts_held.push(conflict);
                }
                Ok(ReplayStepOutcome::HeldTrashImpact { conflict, .. }) => {
                    report.trash_impact_held.push(conflict);
                }
                Ok(ReplayStepOutcome::NoRunnableOps) => break,
                Err(err) => {
                    if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. })
                    {
                        self.revert_op_after_transient_error(&op_id, &err);
                        return Err(err);
                    }
                    if matches!(err, DriveError::StorageBusy { .. }) {
                        self.revert_op_after_transient_error(&op_id, &err);
                        skipped_busy_op_ids.insert(op_id.clone());
                        report.skipped_busy.push((op_id, err.to_string()));
                        continue;
                    }
                    if is_transient_replay_error(&err) {
                        self.revert_op_after_transient_error(&op_id, &err);
                        report.stopped_transient_error = Some(err.to_string());
                        break;
                    }
                    // Permanent per-item failure: mark ONLY this op failed so independent
                    // subtrees continue syncing.
                    let _ = self.park_op_failed(&op_id, &err.to_string(), false);
                    report.failed.push((op_id, err.to_string()));
                }
            }
        }

        Ok(report)
    }

    fn revert_op_after_transient_error(&self, op_id: &str, err: &DriveError) {
        if let Ok(_guard) = self.lock_queue() {
            if let Ok(Some(mut cur)) = self.storage.get_pending_change(op_id) {
                cur.state = if cur.active_job_id.is_some() {
                    STATE_WAITING_JOB.to_string()
                } else {
                    STATE_QUEUED.to_string()
                };
                cur.last_error = Some(err.to_string());
                let _ = self.storage.upsert_pending_change(&cur);
            }
        }
    }

    /// Lists all durable unresolved conflicts (including active Share-Link Trash-impact holds).
    pub fn list_conflicts(&self) -> Result<Vec<ConflictRecord>> {
        self.storage.list_conflicts()
    }

    /// Reads the read-only server version bytes held in `conflicts/` for `conflict_id`.
    pub fn read_conflict_server_bytes(&self, conflict_id: &str) -> Result<Option<Vec<u8>>> {
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        match conflict.server_copy_path.as_deref() {
            Some(rel) => Ok(Some(self.read_durable_rel_file(rel)?)),
            None => Ok(None),
        }
    }

    /// Resolves a Trash operation held by `POST /api/v1/drive/trash/impact` due to active
    /// `Share Link`s: either **Move to Trash & revoke Share Links** or **Keep file**.
    pub async fn resolve_trash_impact(
        &self,
        access_token: &str,
        conflict_id: &str,
        resolution: TrashImpactResolution,
    ) -> Result<ReplayStepOutcome> {
        self.ensure_writable()?;
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        if conflict.reason != CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT {
            return Err(DriveError::InvalidConfig(format!(
                "conflict {conflict_id} is not a Trash Share-Link impact hold (reason={})",
                conflict.reason
            )));
        }

        let op_id = conflict.pending_change_id.clone().ok_or_else(|| {
            DriveError::StorageDb(format!(
                "trash impact conflict {conflict_id} missing pending_change_id"
            ))
        })?;
        let mut op =
            self.storage
                .get_pending_change(&op_id)?
                .ok_or_else(|| DriveError::ItemNotFound {
                    item_id: op_id.clone(),
                })?;

        match resolution {
            TrashImpactResolution::KeepFile => {
                self.storage.delete_conflict(conflict_id)?;
                self.storage.delete_pending_change(&op.id)?;
                Ok(ReplayStepOutcome::SelfHealed {
                    op_id: op.id,
                    item_id: conflict.item_id,
                    reason: "kept_file_with_active_share_links".to_string(),
                })
            }
            TrashImpactResolution::TrashAndRevokeShareLinks => {
                op.trash_impact_confirmed = true;
                op.state = STATE_QUEUED.to_string();
                op.conflict_id = None;
                op.last_error = None;
                self.storage.upsert_pending_change(&op)?;
                self.storage.delete_conflict(conflict_id)?;
                self.execute_single_op(access_token, op).await
            }
        }
    }

    /// Resolves a single version, edit-vs-remote-delete, or name-collision conflict
    /// with **Keep mine**, **Keep the server's**, or **Keep both**.
    pub async fn resolve_conflict(
        &self,
        access_token: &str,
        conflict_id: &str,
        resolution: ConflictResolution,
    ) -> Result<ConflictResolutionOutcome> {
        self.ensure_writable()?;
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        if conflict.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT {
            return Err(DriveError::InvalidConfig(format!(
                "conflict {conflict_id} is a Trash Share-Link impact hold; use resolve_trash_impact"
            )));
        }

        let op = match conflict.pending_change_id.as_deref() {
            Some(op_id) => self.storage.get_pending_change(op_id)?,
            None => None,
        };

        match resolution {
            ConflictResolution::KeepMine => {
                self.resolve_keep_mine(access_token, &conflict, op).await
            }
            ConflictResolution::KeepServer => {
                self.resolve_keep_server(access_token, &conflict, op).await
            }
            ConflictResolution::KeepBoth => {
                self.resolve_keep_both(access_token, &conflict, op).await
            }
        }
    }

    /// Resolves multiple conflicts in bulk using `resolution` without aborting remaining
    /// conflicts if one individual conflict fails.
    pub async fn resolve_conflicts_bulk(
        &self,
        access_token: &str,
        conflict_ids: &[String],
        resolution: ConflictResolution,
    ) -> Result<BulkConflictResolutionReport> {
        self.ensure_writable()?;
        let mut report = BulkConflictResolutionReport::default();
        for cid in conflict_ids {
            match self.resolve_conflict(access_token, cid, resolution).await {
                Ok(outcome) => report.resolved.push((cid.clone(), outcome)),
                Err(err) => {
                    if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. })
                    {
                        return Err(err);
                    }
                    report.failed.push((cid.clone(), err.to_string()));
                }
            }
        }
        Ok(report)
    }

    async fn execute_single_op(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        self.execute_single_op_with_mode(access_token, op, false)
            .await
    }

    async fn execute_single_op_with_mode(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        // Resume an already-accepted S3 job if the client restarted mid-wait!
        if let Some(job_id) = op.active_job_id.clone() {
            return self.resume_waiting_s3_job(access_token, op, job_id).await;
        }

        // Atomically claim the op under queue_lock so concurrent queue_edit_file calls
        // cannot coalesce into an in-flight upload.
        {
            let _guard = self.lock_queue()?;
            let Some(latest) = self.storage.get_pending_change(&op.id)? else {
                return Ok(ReplayStepOutcome::NoRunnableOps);
            };
            op = latest;
            if op.state == STATE_QUEUED {
                let mut claimed = op.clone();
                claimed.state = STATE_IN_PROGRESS.to_string();
                claimed.last_error = None;
                let ok = self
                    .storage
                    .update_pending_change_if_state(&claimed, STATE_QUEUED)?;
                if !ok {
                    return Ok(ReplayStepOutcome::NoRunnableOps);
                }
                op = claimed;
            } else if op.state != STATE_IN_PROGRESS {
                return Ok(ReplayStepOutcome::NoRunnableOps);
            }
        }

        let res = match op.op.as_str() {
            OP_CREATE_FOLDER => {
                self.replay_create_folder(access_token, op.clone(), yield_on_unlisted_busy)
                    .await
            }
            OP_CREATE_FILE => {
                self.replay_create_file(access_token, op.clone(), yield_on_unlisted_busy)
                    .await
            }
            OP_EDIT => {
                self.replay_edit_file(access_token, op.clone(), false, yield_on_unlisted_busy)
                    .await
            }
            OP_RENAME => {
                self.replay_rename(access_token, op.clone(), false, yield_on_unlisted_busy)
                    .await
            }
            OP_MOVE => {
                self.replay_move(access_token, op.clone(), false, yield_on_unlisted_busy)
                    .await
            }
            OP_TRASH => {
                self.replay_trash(access_token, op.clone(), true, yield_on_unlisted_busy)
                    .await
            }
            other => Err(DriveError::InvalidConfig(format!(
                "unsupported pending change operation: {other:?}"
            ))),
        };

        if let Err(ref err) = res {
            if is_transient_replay_error(err)
                || err.is_protocol_too_old()
                || matches!(err, DriveError::AccountLocked { .. })
            {
                self.revert_op_after_transient_error(&op.id, err);
            }
        }
        res
    }

    async fn replay_create_folder(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let name = op.name.as_deref().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_folder op {} missing name", op.id))
        })?;
        let temp_id = op.item_id.clone();

        for attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .create_drive_folder_typed(
                    access_token,
                    name,
                    op.parent_id.as_deref(),
                    true,
                    op.idempotency_key.as_deref(),
                )
                .await
            {
                Ok(folder) => {
                    self.storage.upsert_remote_item(&folder, None)?;
                    let temp_pair = temp_id
                        .as_deref()
                        .filter(|id| is_local_temp_id(id))
                        .map(|tid| (tid, folder.id.as_str()));
                    self.storage.complete_pending_change_and_chain(
                        &op.id,
                        temp_pair,
                        Some(&folder.id),
                        None,
                        None,
                    )?;
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(folder.id),
                        new_write_etag: folder.write_etag,
                        used_tus: false,
                        waited_job_id: None,
                    });
                }
                Err(DriveError::StorageBusy { message }) => {
                    self.handle_storage_busy_retry(
                        access_token,
                        attempt,
                        message,
                        yield_on_unlisted_busy,
                    )
                    .await?;
                }
                Err(DriveError::NameConflict {
                    current_etag,
                    message,
                    ..
                }) => {
                    let conflict = self
                        .hold_name_collision_conflict(
                            access_token,
                            op,
                            temp_id.as_deref(),
                            current_etag.as_deref(),
                            &message,
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    let item_key = temp_id.clone().unwrap_or_else(|| op.id.clone());
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(
                            op.clone(),
                            &item_key,
                            op.parent_id.clone(),
                            op.name.clone(),
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(err) => return Err(err),
            }
        }

        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while creating folder {name}",
                self.config.max_storage_busy_retries
            ),
        })
    }

    async fn replay_create_file(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let name = op.name.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_file op {} missing name", op.id))
        })?;
        let staged_rel = op.payload_path.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_file op {} missing payload_path", op.id))
        })?;
        let staged_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&staged_rel)?;
        let file_size = fs::metadata(&staged_abs)
            .map_err(|source| DriveError::Io {
                path: staged_abs.clone(),
                source,
            })?
            .len();

        let upload_res = self
            .upload_staged_file(
                access_token,
                &op,
                op.parent_id.as_deref(),
                &name,
                &staged_abs,
                file_size,
                UploadCollisionPolicy::FailIfExists,
                None,
                true,
                yield_on_unlisted_busy,
            )
            .await;

        match upload_res {
            Ok(UploadExecution::Partial {
                tus_upload_id,
                offset,
                total_bytes,
            }) => Ok(ReplayStepOutcome::PartialUpload {
                op_id: op.id,
                tus_upload_id,
                offset,
                total_bytes,
            }),
            Ok(UploadExecution::Committed {
                item,
                committed_etag,
                used_tus,
            }) => {
                // Prefer committed_etag returned atomically by upload/tus so a later concurrent
                // remote edit cannot leak into write_etag chaining!
                let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                self.storage.upsert_remote_item(&item, None)?;
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, item.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&item.id),
                    None,
                    chain_etag.as_deref(),
                )?;
                let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                let _ = self.remove_durable_rel_file(&staged_rel);
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item.id),
                    new_write_etag: chain_etag,
                    used_tus,
                    waited_job_id: None,
                })
            }
            Err(DriveError::NameConflict {
                current_etag,
                message,
                ..
            }) => {
                self.handle_create_name_collision(
                    access_token,
                    op,
                    &staged_abs,
                    current_etag.as_deref(),
                    &message,
                )
                .await
            }
            Err(DriveError::ItemNotFound { .. }) => {
                // Parent folder was deleted remotely before this file could upload!
                let item_key = op.item_id.clone().unwrap_or_else(|| op.id.clone());
                let conflict = self
                    .hold_edit_vs_remote_delete_conflict(
                        op.clone(),
                        &item_key,
                        op.parent_id.clone(),
                        op.name.clone(),
                    )
                    .await?;
                Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn replay_edit_file(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        rebase_all_for_item: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("edit op {} missing item_id", op.id))
        })?;
        let staged_rel = op.payload_path.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("edit op {} missing payload_path", op.id))
        })?;
        let staged_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&staged_rel)?;
        let file_size = fs::metadata(&staged_abs)
            .map_err(|source| DriveError::Io {
                path: staged_abs.clone(),
                source,
            })?
            .len();

        loop {
            let cached = self.storage.get_remote_item(&item_id)?;
            let parent_id = cached
                .as_ref()
                .map(|r| normalize_optional_id(Some(r.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone());
            let name = cached
                .as_ref()
                .map(|r| r.name.clone())
                .or_else(|| op.name.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig(format!("edit op {} cannot resolve filename", op.id))
                })?;

            // NEVER borrow a potentially-updated cached write_etag when an edit has no recorded
            // baseline: route through conflict detection (which self-heals on identical SHA/bytes
            // or holds a genuine conflict rather than silently clobbering another device's edit).
            let Some(expected_etag) = op.expected_write_etag.clone().filter(|s| !s.is_empty())
            else {
                return match self
                    .handle_edit_version_conflict(
                        access_token,
                        op,
                        &item_id,
                        None,
                        &staged_abs,
                        "missing baseline write_etag for offline edit",
                        false,
                    )
                    .await?
                {
                    EditConflictDecision::Outcome(outcome) => Ok(outcome),
                    EditConflictDecision::Recovered(_) => Err(DriveError::StorageDb(
                        "unexpected path-ETag recovery when recovery is disabled".to_string(),
                    )),
                };
            };

            let upload_res = self
                .upload_staged_file(
                    access_token,
                    &op,
                    parent_id.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    UploadCollisionPolicy::Replace,
                    Some(expected_etag.as_str()),
                    true,
                    yield_on_unlisted_busy,
                )
                .await;

            match upload_res {
                Ok(UploadExecution::Partial {
                    tus_upload_id,
                    offset,
                    total_bytes,
                }) => {
                    return Ok(ReplayStepOutcome::PartialUpload {
                        op_id: op.id,
                        tus_upload_id,
                        offset,
                        total_bytes,
                    });
                }
                Ok(UploadExecution::Committed {
                    item,
                    committed_etag,
                    used_tus,
                }) => {
                    let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                    let rebased_sha = item
                        .content_sha256
                        .as_deref()
                        .or(op.local_sha256.as_deref());
                    self.storage.upsert_remote_item(&item, None)?;
                    self.content_store.on_remote_item_updated(&item)?;
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        None,
                        Some(&item.id),
                        Some(expected_etag.as_str()),
                        chain_etag.as_deref(),
                        rebase_all_for_item,
                        rebased_sha,
                    )?;
                    let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                    let _ = self.remove_durable_rel_file(&staged_rel);
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(item.id),
                        new_write_etag: chain_etag,
                        used_tus,
                        waited_job_id: None,
                    });
                }
                Err(DriveError::VersionConflict { message, .. }) => {
                    match self
                        .handle_edit_version_conflict(
                            access_token,
                            op,
                            &item_id,
                            Some(expected_etag.as_str()),
                            &staged_abs,
                            &message,
                            !rebase_all_for_item,
                        )
                        .await?
                    {
                        EditConflictDecision::Outcome(outcome) => return Ok(outcome),
                        EditConflictDecision::Recovered(recovered_op) => {
                            op = recovered_op;
                            continue;
                        }
                    }
                }
                Err(DriveError::NameConflict { message, .. }) => {
                    match self
                        .handle_edit_version_conflict(
                            access_token,
                            op,
                            &item_id,
                            Some(expected_etag.as_str()),
                            &staged_abs,
                            &message,
                            false,
                        )
                        .await?
                    {
                        EditConflictDecision::Outcome(outcome) => return Ok(outcome),
                        EditConflictDecision::Recovered(_) => {
                            return Err(DriveError::StorageDb(
                                "unexpected path-ETag recovery when recovery is disabled"
                                    .to_string(),
                            ));
                        }
                    }
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(op, &item_id, parent_id, Some(name))
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(err) => return Err(err),
            }
        }
    }

    async fn replay_rename(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        rebase_all_for_item: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("rename op {} missing item_id", op.id))
        })?;
        let new_name = op.name.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("rename op {} missing name", op.id))
        })?;

        'recovery: loop {
            for attempt in 0..=self.config.max_storage_busy_retries {
                match self
                    .client
                    .rename_drive_item(
                        access_token,
                        &item_id,
                        &new_name,
                        op.expected_write_etag.as_deref(),
                        op.idempotency_key.as_deref(),
                    )
                    .await
                {
                    Ok(DriveMutationOutcome::Immediate(item)) => {
                        let new_etag = item.write_etag.clone();
                        self.storage.upsert_remote_item(&item, None)?;
                        self.storage.complete_pending_change_and_chain_with_rebase(
                            &op.id,
                            None,
                            Some(&item.id),
                            op.expected_write_etag.as_deref(),
                            new_etag.as_deref(),
                            rebase_all_for_item,
                            item.content_sha256.as_deref(),
                        )?;
                        return Ok(ReplayStepOutcome::Completed {
                            op_id: op.id,
                            op: op.op,
                            item_id: Some(item.id),
                            new_write_etag: new_etag,
                            used_tus: false,
                            waited_job_id: None,
                        });
                    }
                    Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                        op.active_job_id = Some(job_id.clone());
                        op.state = STATE_WAITING_JOB.to_string();
                        self.storage.upsert_pending_change(&op)?;
                        return self.resume_waiting_s3_job(access_token, op, job_id).await;
                    }
                    Err(DriveError::StorageBusy { message }) => {
                        self.handle_storage_busy_retry(
                            access_token,
                            attempt,
                            message,
                            yield_on_unlisted_busy,
                        )
                        .await?;
                    }
                    Err(DriveError::VersionConflict { message, .. }) => {
                        match self
                            .handle_metadata_version_conflict(
                                access_token,
                                op,
                                &item_id,
                                &message,
                                !rebase_all_for_item,
                            )
                            .await?
                        {
                            MetadataVersionConflictDecision::Recovered(recovered_op) => {
                                op = recovered_op;
                                continue 'recovery;
                            }
                            MetadataVersionConflictDecision::Held(conflict) => {
                                return Ok(ReplayStepOutcome::HeldConflict {
                                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                                    conflict,
                                });
                            }
                        }
                    }
                    Err(DriveError::NameConflict {
                        current_etag,
                        message,
                        ..
                    }) => {
                        let conflict = self
                            .hold_name_collision_conflict(
                                access_token,
                                op,
                                Some(&item_id),
                                current_etag.as_deref(),
                                &message,
                            )
                            .await?;
                        return Ok(ReplayStepOutcome::HeldConflict {
                            op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                            conflict,
                        });
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        let conflict = self
                            .hold_edit_vs_remote_delete_conflict(
                                op.clone(),
                                &item_id,
                                op.parent_id.clone(),
                                op.name.clone(),
                            )
                            .await?;
                        return Ok(ReplayStepOutcome::HeldConflict {
                            op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                            conflict,
                        });
                    }
                    Err(err) => return Err(err),
                }
            }

            return Err(DriveError::StorageBusy {
                message: format!(
                    "S3 storage remained busy after {} waits while renaming {item_id}",
                    self.config.max_storage_busy_retries
                ),
            });
        }
    }

    async fn replay_move(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        rebase_all_for_item: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("move op {} missing item_id", op.id))
        })?;

        'recovery: loop {
            let mut expected = BTreeMap::new();
            if let Some(etag) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
                expected.insert(item_id.clone(), etag.to_string());
            }

            for attempt in 0..=self.config.max_storage_busy_retries {
                match self
                    .client
                    .move_drive_items(
                        access_token,
                        op.destination_parent_id.as_deref(),
                        std::slice::from_ref(&item_id),
                        &expected,
                        op.idempotency_key.as_deref(),
                    )
                    .await
                {
                    Ok(DriveMutationOutcome::Immediate(resp)) => {
                        let moved = resp
                            .items
                            .into_iter()
                            .find(|i| i.id == item_id)
                            .or_else(|| self.storage.get_remote_item(&item_id).ok().flatten());
                        let new_etag = moved.as_ref().and_then(|i| i.write_etag.clone());
                        let moved_sha = moved.as_ref().and_then(|i| i.content_sha256.as_deref());
                        if let Some(item) = &moved {
                            self.storage.upsert_remote_item(item, None)?;
                        }
                        self.storage.complete_pending_change_and_chain_with_rebase(
                            &op.id,
                            None,
                            Some(&item_id),
                            op.expected_write_etag.as_deref(),
                            new_etag.as_deref(),
                            rebase_all_for_item,
                            moved_sha,
                        )?;
                        return Ok(ReplayStepOutcome::Completed {
                            op_id: op.id,
                            op: op.op,
                            item_id: Some(item_id),
                            new_write_etag: new_etag,
                            used_tus: false,
                            waited_job_id: None,
                        });
                    }
                    Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                        op.active_job_id = Some(job_id.clone());
                        op.state = STATE_WAITING_JOB.to_string();
                        self.storage.upsert_pending_change(&op)?;
                        return self.resume_waiting_s3_job(access_token, op, job_id).await;
                    }
                    Err(DriveError::StorageBusy { message }) => {
                        self.handle_storage_busy_retry(
                            access_token,
                            attempt,
                            message,
                            yield_on_unlisted_busy,
                        )
                        .await?;
                    }
                    Err(DriveError::VersionConflict { message, .. }) => {
                        match self
                            .handle_metadata_version_conflict(
                                access_token,
                                op,
                                &item_id,
                                &message,
                                !rebase_all_for_item,
                            )
                            .await?
                        {
                            MetadataVersionConflictDecision::Recovered(recovered_op) => {
                                op = recovered_op;
                                continue 'recovery;
                            }
                            MetadataVersionConflictDecision::Held(conflict) => {
                                return Ok(ReplayStepOutcome::HeldConflict {
                                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                                    conflict,
                                });
                            }
                        }
                    }
                    Err(DriveError::NameConflict {
                        current_etag,
                        message,
                        ..
                    }) => {
                        let conflict = self
                            .hold_name_collision_conflict(
                                access_token,
                                op,
                                Some(&item_id),
                                current_etag.as_deref(),
                                &message,
                            )
                            .await?;
                        return Ok(ReplayStepOutcome::HeldConflict {
                            op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                            conflict,
                        });
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        let conflict = self
                            .hold_edit_vs_remote_delete_conflict(
                                op.clone(),
                                &item_id,
                                op.parent_id.clone(),
                                op.name.clone(),
                            )
                            .await?;
                        return Ok(ReplayStepOutcome::HeldConflict {
                            op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                            conflict,
                        });
                    }
                    Err(err) => return Err(err),
                }
            }

            return Err(DriveError::StorageBusy {
                message: format!(
                    "S3 storage remained busy after {} waits while moving {item_id}",
                    self.config.max_storage_busy_retries
                ),
            });
        }
    }

    async fn replay_trash(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        allow_path_etag_recovery: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("trash op {} missing item_id", op.id))
        })?;

        // Mandatory preflight check: NEVER silently revoke active Share Links on reconnect!
        // Adheres to the Spec #1597 fail-closed status table.
        if !op.trash_impact_confirmed {
            match self
                .client
                .get_trash_impact(access_token, std::slice::from_ref(&item_id))
                .await
            {
                Ok(impact) if impact.active_share_count > 0 => {
                    let now = self.clock.now_unix_secs();
                    let local_path = op
                        .local_path
                        .clone()
                        .or_else(|| {
                            self.storage
                                .get_remote_item(&item_id)
                                .ok()
                                .flatten()
                                .map(|i| i.path)
                        })
                        .unwrap_or_else(|| item_id.clone());
                    let conflict_id = new_conflict_id();
                    let conflict = ConflictRecord {
                        id: conflict_id.clone(),
                        item_id: item_id.clone(),
                        local_path,
                        server_copy_path: None,
                        local_modified_at: Some(op.created_at),
                        server_modified_at: None,
                        server_write_etag: op.expected_write_etag.clone(),
                        server_content_sha256: None,
                        server_device_name: None,
                        server_source: None,
                        reason: CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT.to_string(),
                        created_at: now,
                        pending_change_id: Some(op.id.clone()),
                        local_copy_path: None,
                        local_sha256: None,
                        active_share_count: impact.active_share_count,
                        affected_item_count: impact.affected_item_count,
                        server_name: op.name.clone(),
                        server_parent_id: op.parent_id.clone(),
                        server_item_id: Some(item_id),
                    };
                    self.storage.upsert_conflict(&conflict)?;
                    op.state = STATE_TRASH_IMPACT_HOLD.to_string();
                    op.conflict_id = Some(conflict_id);
                    op.last_error = Some(format!(
                        "{} active Share Link(s) across {} item(s) require explicit confirmation before moving to Trash",
                        impact.active_share_count, impact.affected_item_count
                    ));
                    self.storage.upsert_pending_change(&op)?;
                    return Ok(ReplayStepOutcome::HeldTrashImpact {
                        op_id: op.id,
                        conflict,
                    });
                }
                Ok(_) => {}
                Err(err) => {
                    if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. })
                    {
                        return Err(err);
                    }
                    // 404 on trash/impact can come from an unknown API route (same 404 not_found
                    // code as a missing item): ALWAYS verify absence via live GET /api/v1/drive/items/{id}.
                    if matches!(
                        err,
                        DriveError::ItemNotFound { .. } | DriveError::ApiError { status: 404, .. }
                    ) {
                        match self.get_drive_item_or_gone(access_token, &item_id).await {
                            Ok(None) => {
                                self.content_store.on_remote_item_removed(&item_id)?;
                                let _ = self.storage.delete_remote_item(&item_id, None);
                                self.storage.complete_pending_change_and_chain(
                                    &op.id, None, None, None, None,
                                )?;
                                return Ok(ReplayStepOutcome::SelfHealed {
                                    op_id: op.id,
                                    item_id,
                                    reason: "already_removed_remotely".to_string(),
                                });
                            }
                            Ok(Some(_live)) => {
                                let fail_err = DriveError::InvalidResponse(format!(
                                    "trash impact preflight returned 404 while item {item_id} still exists on server"
                                ));
                                self.park_op_failed(&op.id, &fail_err.to_string(), false)?;
                                return Err(fail_err);
                            }
                            Err(lookup_err) => {
                                if lookup_err.is_protocol_too_old()
                                    || matches!(lookup_err, DriveError::AccountLocked { .. })
                                    || is_transient_replay_error(&lookup_err)
                                {
                                    return Err(lookup_err);
                                }
                                self.park_op_failed(&op.id, &lookup_err.to_string(), false)?;
                                return Err(lookup_err);
                            }
                        }
                    }
                    // Explicit Spec #1597 exception to 5xx-stops-pass: HTTP 501 on trash/impact
                    // parks ONLY this Trash op failed (never sending POST /api/v1/drive/trash)
                    // so unrelated subtrees continue in the same pass.
                    if let DriveError::ApiError {
                        status: 501,
                        ref code,
                        ref message,
                    } = err
                    {
                        let fail_err = DriveError::InvalidResponse(format!(
                            "trash impact preflight not implemented (HTTP 501 {code}): {message}"
                        ));
                        self.park_op_failed(&op.id, &fail_err.to_string(), false)?;
                        return Err(fail_err);
                    }
                    // 401, 408, 429, other 5xx, network errors, and StorageBusy:
                    // never send POST /api/v1/drive/trash; let caller stop pass or skip busy.
                    if is_transient_replay_error(&err) {
                        return Err(err);
                    }
                    // 403 (including sharing_paused), 405, 410, malformed/missing-count 2xx:
                    // fail closed by parking ONLY this op failed while unrelated subtrees continue.
                    self.park_op_failed(&op.id, &err.to_string(), false)?;
                    return Err(err);
                }
            }
        }

        'recovery: loop {
            let mut expected = BTreeMap::new();
            if let Some(etag) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
                expected.insert(item_id.clone(), etag.to_string());
            }

            for attempt in 0..=self.config.max_storage_busy_retries {
                match self
                    .client
                    .trash_drive_items(
                        access_token,
                        std::slice::from_ref(&item_id),
                        &expected,
                        op.idempotency_key.as_deref(),
                    )
                    .await
                {
                    Ok(DriveMutationOutcome::Immediate(())) => {
                        self.content_store.on_remote_item_removed(&item_id)?;
                        let _ = self.storage.delete_remote_item(&item_id, None);
                        self.storage
                            .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                        return Ok(ReplayStepOutcome::Completed {
                            op_id: op.id,
                            op: op.op,
                            item_id: Some(item_id),
                            new_write_etag: None,
                            used_tus: false,
                            waited_job_id: None,
                        });
                    }
                    Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                        op.active_job_id = Some(job_id.clone());
                        op.state = STATE_WAITING_JOB.to_string();
                        self.storage.upsert_pending_change(&op)?;
                        return self.resume_waiting_s3_job(access_token, op, job_id).await;
                    }
                    Err(DriveError::StorageBusy { message }) => {
                        self.handle_storage_busy_retry(
                            access_token,
                            attempt,
                            message,
                            yield_on_unlisted_busy,
                        )
                        .await?;
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        self.content_store.on_remote_item_removed(&item_id)?;
                        let _ = self.storage.delete_remote_item(&item_id, None);
                        self.storage
                            .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                        return Ok(ReplayStepOutcome::SelfHealed {
                            op_id: op.id,
                            item_id,
                            reason: "already_removed_remotely".to_string(),
                        });
                    }
                    Err(DriveError::VersionConflict { message, .. }) => {
                        match self
                            .handle_metadata_version_conflict(
                                access_token,
                                op,
                                &item_id,
                                &message,
                                allow_path_etag_recovery,
                            )
                            .await?
                        {
                            MetadataVersionConflictDecision::Recovered(recovered_op) => {
                                op = recovered_op;
                                continue 'recovery;
                            }
                            MetadataVersionConflictDecision::Held(conflict) => {
                                return Ok(ReplayStepOutcome::HeldConflict {
                                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                                    conflict,
                                });
                            }
                        }
                    }
                    Err(err) => return Err(err),
                }
            }

            return Err(DriveError::StorageBusy {
                message: format!(
                    "S3 storage remained busy after {} waits while trashing {item_id}",
                    self.config.max_storage_busy_retries
                ),
            });
        }
    }

    /// Fetches a live Drive item, treating only genuine Outpost absence responses
    /// (`404` with `code == "not_found"`, already mapped to `Ok(None)` by `get_drive_item`,
    /// or structured RFC 9457 `410` responses with an explicit non-synthetic `code`) as
    /// absent (`Ok(None)`). Generic reverse-proxy `404`/`410` responses without a structured
    /// Outpost error code remain `Err` so a misconfigured proxy can never delete durable files.
    async fn get_drive_item_or_gone(
        &self,
        access_token: &str,
        item_id: &str,
    ) -> Result<Option<RemoteDriveItem>> {
        match self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await
        {
            Ok(item) => Ok(item),
            Err(DriveError::ItemNotFound { .. }) => Ok(None),
            Err(DriveError::ApiError {
                status: 410,
                ref code,
                ..
            }) if code != "http_410" => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn park_op_failed(
        &self,
        op_id: &str,
        error_message: &str,
        rotate_idempotency_key: bool,
    ) -> Result<()> {
        let _guard = self.lock_queue()?;
        if let Some(mut cur) = self.storage.get_pending_change(op_id)? {
            cur.state = STATE_FAILED.to_string();
            cur.active_job_id = None;
            cur.last_error = Some(error_message.to_string());
            if rotate_idempotency_key {
                cur.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            }
            self.storage.upsert_pending_change(&cur)?;
        }
        Ok(())
    }

    async fn resume_waiting_s3_job(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        job_id: String,
    ) -> Result<ReplayStepOutcome> {
        let baseline = op
            .item_id
            .as_deref()
            .and_then(|id| self.storage.get_remote_item(id).ok().flatten());
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("waiting op {} missing item_id", op.id))
        })?;

        let mut missing_lookups = 0usize;
        let job_opt = loop {
            match self.wait_for_drive_job(access_token, &job_id).await {
                Ok(job) => break Some(job),
                Err(ref err) if is_missing_job_error(err) => {
                    missing_lookups += 1;
                    if missing_lookups >= MAX_MISSING_JOB_LOOKUPS {
                        break None;
                    }
                    let delay = compute_storage_busy_backoff(
                        self.config.storage_busy_retry_delay,
                        missing_lookups - 1,
                    );
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                }
                Err(err) => return Err(err),
            }
        };

        let Some(job) = job_opt else {
            return self
                .reconcile_missing_s3_job(access_token, op, job_id, &item_id, baseline.as_ref())
                .await;
        };

        if !job.is_succeeded() {
            // Rotate Idempotency-Key whenever an S3 job fails so a retry submits a fresh
            // request instead of replaying the cached 202 response for the failed job!
            op.active_job_id = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            let err_text = job.last_error.clone().unwrap_or_default();

            // Classify failure against live server state rather than substring matching alone.
            let live_item = self.get_drive_item_or_gone(access_token, &item_id).await?;
            match live_item {
                None => {
                    if op.op == OP_TRASH {
                        self.content_store.on_remote_item_removed(&item_id)?;
                        let _ = self.storage.delete_remote_item(&item_id, None);
                        self.storage
                            .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                        return Ok(ReplayStepOutcome::SelfHealed {
                            op_id: op.id,
                            item_id,
                            reason: "already_removed_remotely".to_string(),
                        });
                    }
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(
                            op.clone(),
                            &item_id,
                            op.parent_id.clone(),
                            op.name.clone(),
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Some(live) => {
                    if Self::s3_mutation_already_applied(&op, &item_id, &live) {
                        return self.complete_s3_rename_or_move(
                            op,
                            &item_id,
                            job_id,
                            baseline.as_ref(),
                            Some(live),
                        );
                    }
                    if let Some(exp) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
                        if live.write_etag.as_deref() != Some(exp) {
                            let conflict = self
                                .hold_metadata_version_conflict(
                                    access_token,
                                    op,
                                    &item_id,
                                    &err_text,
                                )
                                .await?;
                            return Ok(ReplayStepOutcome::HeldConflict {
                                op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                                conflict,
                            });
                        }
                    }
                    if matches!(op.op.as_str(), OP_RENAME | OP_MOVE) {
                        if let Some(target_path) = op.local_path.as_deref() {
                            if let Some(colliding) = self
                                .find_remote_item_at_path_online(access_token, target_path)
                                .await?
                            {
                                if colliding.id != item_id {
                                    let conflict = self
                                        .hold_name_collision_conflict(
                                            access_token,
                                            op,
                                            Some(&item_id),
                                            colliding.write_etag.as_deref(),
                                            &err_text,
                                        )
                                        .await?;
                                    return Ok(ReplayStepOutcome::HeldConflict {
                                        op_id: conflict
                                            .pending_change_id
                                            .clone()
                                            .unwrap_or_default(),
                                        conflict,
                                    });
                                }
                            }
                        }
                    }
                }
            }

            op.state = STATE_FAILED.to_string();
            op.last_error = Some(format!("job {} {}: {}", job.id, job.status, err_text));
            self.storage.upsert_pending_change(&op)?;
            return Err(DriveError::DriveJobFailed {
                job_id: job.id,
                status: job.status,
                last_error: job.last_error,
            });
        }

        match op.op.as_str() {
            OP_TRASH => {
                self.content_store.on_remote_item_removed(&item_id)?;
                let _ = self.storage.delete_remote_item(&item_id, None);
                self.storage
                    .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: None,
                    used_tus: false,
                    waited_job_id: Some(job_id),
                })
            }
            OP_RENAME | OP_MOVE => {
                let fresh = self.get_drive_item_or_gone(access_token, &item_id).await?;
                self.complete_s3_rename_or_move(op, &item_id, job_id, baseline.as_ref(), fresh)
            }
            _ => {
                self.storage
                    .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: None,
                    used_tus: false,
                    waited_job_id: Some(job_id),
                })
            }
        }
    }

    fn s3_mutation_already_applied(
        op: &PendingChangeRecord,
        item_id: &str,
        live: &RemoteDriveItem,
    ) -> bool {
        if live.id != item_id {
            return false;
        }
        match op.op.as_str() {
            OP_RENAME => op
                .name
                .as_deref()
                .is_some_and(|expected| live.name == expected),
            OP_MOVE => {
                let expected_parent = normalize_optional_id(op.destination_parent_id.as_deref());
                let live_parent = normalize_optional_id(Some(live.parent_id.as_str()));
                live_parent == expected_parent
            }
            _ => false,
        }
    }

    async fn reconcile_missing_s3_job(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
        job_id: String,
        item_id: &str,
        baseline: Option<&RemoteDriveItem>,
    ) -> Result<ReplayStepOutcome> {
        let live_item = self.get_drive_item_or_gone(access_token, item_id).await?;

        match op.op.as_str() {
            OP_TRASH => {
                // Requires the target item (or target folder itself for folder jobs)
                // to be absent from the live server tree.
                if live_item.is_none() {
                    self.content_store.on_remote_item_removed(item_id)?;
                    let _ = self.storage.delete_remote_item(item_id, None);
                    self.storage
                        .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(item_id.to_string()),
                        new_write_etag: None,
                        used_tus: false,
                        waited_job_id: Some(job_id),
                    });
                }
            }
            OP_RENAME | OP_MOVE => {
                // Requires the target item/folder itself to reflect the new name or
                // destination parent (never partial child moves).
                if let Some(live) = live_item {
                    if Self::s3_mutation_already_applied(&op, item_id, &live) {
                        return self.complete_s3_rename_or_move(
                            op,
                            item_id,
                            job_id,
                            baseline,
                            Some(live),
                        );
                    }
                }
            }
            _ => {}
        }

        let msg = format!(
            "Drive job {job_id} returned 404/410 after {MAX_MISSING_JOB_LOOKUPS} lookups and live server state did not reflect completion"
        );
        self.park_op_failed(&op.id, &msg, true)?;
        Err(DriveError::DriveJobFailed {
            job_id,
            status: JOB_STATUS_MISSING.to_string(),
            last_error: Some(msg),
        })
    }

    fn complete_s3_rename_or_move(
        &self,
        op: PendingChangeRecord,
        item_id: &str,
        job_id: String,
        baseline: Option<&RemoteDriveItem>,
        fresh: Option<RemoteDriveItem>,
    ) -> Result<ReplayStepOutcome> {
        if let Some(item) = &fresh {
            self.storage.upsert_remote_item(item, None)?;
        }

        // Only chain the post-job write_etag into subsequent ops if the item's
        // content did NOT change concurrently from another device!
        let safe_to_chain = match (baseline, fresh.as_ref()) {
            (Some(b), Some(f)) if f.kind == "file" => {
                match (b.content_sha256.as_deref(), f.content_sha256.as_deref()) {
                    (Some(bs), Some(fs)) => bs.eq_ignore_ascii_case(fs),
                    _ => b.size_bytes == f.size_bytes,
                }
            }
            _ => true,
        };
        let chained_etag = if safe_to_chain {
            fresh.as_ref().and_then(|i| i.write_etag.clone())
        } else {
            None
        };

        self.storage.complete_pending_change_and_chain(
            &op.id,
            None,
            Some(item_id),
            op.expected_write_etag.as_deref(),
            chained_etag.as_deref(),
        )?;
        Ok(ReplayStepOutcome::Completed {
            op_id: op.id,
            op: op.op,
            item_id: Some(item_id.to_string()),
            new_write_etag: chained_etag,
            used_tus: false,
            waited_job_id: Some(job_id),
        })
    }

    /// Waits for a Workspace Drive job to reach a terminal status (`succeeded`, `failed`,
    /// or `cancelled`) by subscribing to SSE `event: job.updated` BEFORE checking
    /// `GET /api/v1/jobs/{id}` — zero sleeps or fixed polling intervals.
    pub async fn wait_for_drive_job(
        &self,
        access_token: &str,
        job_id: &str,
    ) -> Result<DriveJobStatus> {
        let sse_attempt = self.client.open_events_stream(access_token, None).await;
        let current = self.client.get_drive_job(access_token, job_id).await?;
        if current.is_terminal() {
            return Ok(current);
        }

        let mut stream = match sse_attempt {
            Ok(s) => s,
            Err(_) => {
                let next = self.client.get_drive_job(access_token, job_id).await?;
                if next.is_terminal() {
                    return Ok(next);
                }
                return Err(DriveError::DriveJobFailed {
                    job_id: job_id.to_string(),
                    status: JOB_STATUS_TIMED_OUT.to_string(),
                    last_error: Some(
                        "SSE stream unavailable while waiting for async Drive job".to_string(),
                    ),
                });
            }
        };

        let deadline = tokio::time::Instant::now() + self.config.job_wait_timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                let latest = self.client.get_drive_job(access_token, job_id).await?;
                if latest.is_terminal() {
                    return Ok(latest);
                }
                return Err(DriveError::DriveJobFailed {
                    job_id: job_id.to_string(),
                    status: JOB_STATUS_TIMED_OUT.to_string(),
                    last_error: Some("timed out waiting for Drive job completion".to_string()),
                });
            }
            match tokio::time::timeout(remaining, stream.next_event()).await {
                Ok(Ok(Some(SseEvent::JobUpdated(ev)))) if ev.job_id == job_id => {
                    if matches!(ev.status.as_str(), "succeeded" | "failed" | "cancelled") {
                        return self.client.get_drive_job(access_token, job_id).await;
                    }
                }
                Ok(Ok(Some(_))) => {}
                Ok(Ok(None)) => {
                    // Reopen SSE BEFORE checking job status so no transition is missed
                    // across the reconnect window! Map non-transient SSE endpoint errors
                    // (like 404/410 on /api/v1/events) to DriveError::Sse so they are
                    // never misclassified as a missing job lookup.
                    stream = match self.client.open_events_stream(access_token, None).await {
                        Ok(s) => s,
                        Err(err)
                            if err.is_protocol_too_old()
                                || matches!(err, DriveError::AccountLocked { .. })
                                || is_transient_replay_error(&err) =>
                        {
                            return Err(err);
                        }
                        Err(err) => {
                            return Err(DriveError::Sse(format!(
                                "failed to reopen SSE stream while waiting for job {job_id}: {err}"
                            )));
                        }
                    };
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                }
                Ok(Err(err)) => return Err(err),
                Err(_) => {
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                    return Err(DriveError::DriveJobFailed {
                        job_id: job_id.to_string(),
                        status: JOB_STATUS_TIMED_OUT.to_string(),
                        last_error: Some("timed out waiting for Drive job completion".to_string()),
                    });
                }
            }
        }
    }

    async fn wait_for_any_active_drive_job(&self, access_token: &str) -> Result<bool> {
        let jobs = match self.client.list_drive_jobs(access_token).await {
            Ok(jobs) => jobs,
            Err(err)
                if err.is_protocol_too_old()
                    || matches!(err, DriveError::AccountLocked { .. })
                    || is_transient_replay_error(&err) =>
            {
                return Err(err);
            }
            Err(_) => return Ok(false),
        };
        for j in jobs {
            if j.status == "queued" || j.status == "running" {
                match self.wait_for_drive_job(access_token, &j.id).await {
                    Ok(_) => return Ok(true),
                    // Never propagate a blocking job's disappearance (404/410), SSE drop,
                    // or job-wait timeout as the caller's own error (which could falsely
                    // fail the caller or trigger edit_vs_remote_delete!). Fall back to
                    // bounded backoff / StorageBusy instead.
                    Err(ref err)
                        if is_missing_job_error(err)
                            || matches!(
                                err,
                                DriveError::Sse(_) | DriveError::DriveJobFailed { .. }
                            ) =>
                    {
                        return Ok(false);
                    }
                    Err(err)
                        if err.is_protocol_too_old()
                            || matches!(err, DriveError::AccountLocked { .. })
                            || is_transient_replay_error(&err) =>
                    {
                        return Err(err);
                    }
                    Err(_) => return Ok(false),
                }
            }
        }
        Ok(false)
    }

    async fn handle_storage_busy_retry(
        &self,
        access_token: &str,
        attempt: usize,
        message: String,
        skip_on_busy: bool,
    ) -> Result<()> {
        // In `replay_all` mode, immediately yield `StorageBusy` so ONLY the busy item
        // and its dependents are skipped and unrelated subtrees finish in the same pass
        // without blocking behind a slow active S3 job.
        if skip_on_busy || attempt >= self.config.max_storage_busy_retries {
            return Err(DriveError::StorageBusy { message });
        }
        let waited_on_active_job = self.wait_for_any_active_drive_job(access_token).await?;
        if waited_on_active_job {
            return Ok(());
        }
        let delay = compute_storage_busy_backoff(self.config.storage_busy_retry_delay, attempt);
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_staged_file(
        &self,
        access_token: &str,
        op: &PendingChangeRecord,
        parent_id: Option<&str>,
        name: &str,
        staged_abs: &Path,
        file_size: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        persist_tus_progress: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<UploadExecution> {
        let use_tus = file_size > self.config.simple_upload_max_bytes || op.tus_upload_id.is_some();

        if !use_tus {
            let bytes = fs::read(staged_abs).map_err(|source| DriveError::Io {
                path: staged_abs.to_path_buf(),
                source,
            })?;
            for attempt in 0..=self.config.max_storage_busy_retries {
                match self
                    .client
                    .upload_drive_file_simple(
                        access_token,
                        parent_id,
                        name,
                        bytes.clone(),
                        collision,
                        if_match,
                        op.idempotency_key.as_deref(),
                    )
                    .await
                {
                    Ok(resp) => {
                        let committed_etag = resp.etag.or_else(|| resp.item.write_etag.clone());
                        return Ok(UploadExecution::Committed {
                            item: Box::new(resp.item),
                            committed_etag,
                            used_tus: false,
                        });
                    }
                    Err(DriveError::StorageBusy { message }) => {
                        self.handle_storage_busy_retry(
                            access_token,
                            attempt,
                            message,
                            yield_on_unlisted_busy,
                        )
                        .await?;
                    }
                    Err(err) => return Err(err),
                }
            }
            return Err(DriveError::StorageBusy {
                message: format!(
                    "S3 storage remained busy after {} waits while uploading {name}",
                    self.config.max_storage_busy_retries
                ),
            });
        }

        self.upload_via_tus(
            access_token,
            op.clone(),
            parent_id,
            name,
            staged_abs,
            file_size,
            collision,
            if_match,
            persist_tus_progress,
            yield_on_unlisted_busy,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn tus_create_with_busy_retry(
        &self,
        access_token: &str,
        parent_id: Option<&str>,
        name: &str,
        total_bytes: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        idempotency_key: Option<&str>,
        yield_on_unlisted_busy: bool,
    ) -> Result<crate::http::TusCreateResponse> {
        for attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .tus_create_upload(
                    access_token,
                    parent_id,
                    name,
                    total_bytes,
                    collision,
                    if_match,
                    idempotency_key,
                )
                .await
            {
                Ok(created) => return Ok(created),
                Err(DriveError::StorageBusy { message }) => {
                    self.handle_storage_busy_retry(
                        access_token,
                        attempt,
                        message,
                        yield_on_unlisted_busy,
                    )
                    .await?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while creating tus upload for {name}",
                self.config.max_storage_busy_retries
            ),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_via_tus(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        parent_id: Option<&str>,
        name: &str,
        staged_abs: &Path,
        file_size: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        persist_tus_progress: bool,
        yield_on_unlisted_busy: bool,
    ) -> Result<UploadExecution> {
        let mut session_restarts = 0usize;

        'session: loop {
            // 1. Recover or create the tus v1.0 upload session.
            let (upload_id, mut offset) = if let Some(existing_id) = op.tus_upload_id.clone() {
                match self
                    .client
                    .tus_head_upload(access_token, &existing_id)
                    .await
                {
                    Ok(head) => {
                        if let Some(committed_id) = head.committed_item_id {
                            let committed_etag = head.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }
                        op.tus_offset = head.offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        (existing_id, head.offset)
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        // Expired or cleaned-up session: start a fresh session with a fresh key.
                        op.tus_upload_id = None;
                        op.tus_offset = 0;
                        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        let created = self
                            .tus_create_with_busy_retry(
                                access_token,
                                parent_id,
                                name,
                                file_size,
                                collision,
                                if_match,
                                op.idempotency_key.as_deref(),
                                yield_on_unlisted_busy,
                            )
                            .await?;
                        op.tus_upload_id = Some(created.upload_id.clone());
                        op.tus_offset = created.offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        (created.upload_id, created.offset)
                    }
                    Err(err) => return Err(err),
                }
            } else {
                let created = self
                    .tus_create_with_busy_retry(
                        access_token,
                        parent_id,
                        name,
                        file_size,
                        collision,
                        if_match,
                        op.idempotency_key.as_deref(),
                        yield_on_unlisted_busy,
                    )
                    .await?;
                op.tus_upload_id = Some(created.upload_id.clone());
                op.tus_offset = created.offset;
                if persist_tus_progress {
                    self.storage.upsert_pending_change(&op)?;
                }
                (created.upload_id, created.offset)
            };

            // 2. Upload chunks sequentially, persisting durable offset after each chunk,
            //    waiting on S3 StorageBusy, restarting once if the tus session expired
            //    mid-upload (PATCH 404), and recovering offset on 409 upload_offset_mismatch.
            let chunk_size = self.config.tus_chunk_bytes.max(1) as u64;
            let mut chunks_sent_this_step: usize = 0;
            let mut offset_recovery_retries: usize = 0;
            let mut busy_retries: usize = 0;

            loop {
                let to_read = if file_size == 0 {
                    0usize
                } else {
                    file_size.saturating_sub(offset).min(chunk_size) as usize
                };
                let chunk = read_file_slice(staged_abs, offset, to_read)?;

                match self
                    .client
                    .tus_patch_chunk(access_token, &upload_id, offset, chunk)
                    .await
                {
                    Ok(patch) => {
                        busy_retries = 0;
                        offset = patch.offset;
                        op.tus_offset = offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        chunks_sent_this_step += 1;

                        if let Some(committed_id) = patch.committed_item_id {
                            let committed_etag = patch.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }

                        if offset >= file_size {
                            let head = self
                                .client
                                .tus_head_upload(access_token, &upload_id)
                                .await?;
                            if let Some(committed_id) = head.committed_item_id {
                                let committed_etag = head.committed_etag.clone();
                                let item = self
                                    .fetch_committed_tus_item(
                                        access_token,
                                        &committed_id,
                                        committed_etag.clone(),
                                        parent_id,
                                        name,
                                        file_size,
                                        op.local_sha256.clone(),
                                    )
                                    .await?;
                                return Ok(UploadExecution::Committed {
                                    item: Box::new(item),
                                    committed_etag,
                                    used_tus: true,
                                });
                            }
                            return Err(DriveError::InvalidResponse(format!(
                                "tus upload {upload_id} reached offset {offset}/{file_size} without committing an item"
                            )));
                        }

                        if let Some(max_chunks) = self.config.max_tus_chunks_per_step {
                            if chunks_sent_this_step >= max_chunks {
                                return Ok(UploadExecution::Partial {
                                    tus_upload_id: upload_id,
                                    offset,
                                    total_bytes: file_size,
                                });
                            }
                        }
                    }
                    Err(DriveError::StorageBusy { message }) => {
                        let attempt = busy_retries;
                        busy_retries += 1;
                        self.handle_storage_busy_retry(
                            access_token,
                            attempt,
                            message,
                            yield_on_unlisted_busy,
                        )
                        .await?;
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        // A PATCH 404 may mean the tus session expired (24h TTL) mid-upload;
                        // restart the session cleanly once before letting 404 surface as a
                        // missing destination/remote-deleted parent!
                        if session_restarts < MAX_TUS_SESSION_RESTARTS {
                            session_restarts += 1;
                            op.tus_upload_id = None;
                            op.tus_offset = 0;
                            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                            if persist_tus_progress {
                                self.storage.upsert_pending_change(&op)?;
                            }
                            continue 'session;
                        }
                        return Err(DriveError::ItemNotFound { item_id: upload_id });
                    }
                    Err(DriveError::TusOffsetMismatch { server_offset, .. }) => {
                        offset_recovery_retries += 1;
                        if offset_recovery_retries > MAX_TUS_OFFSET_RECOVERY_RETRIES {
                            return Err(DriveError::TusOffsetMismatch {
                                upload_id,
                                server_offset,
                            });
                        }
                        let head = self
                            .client
                            .tus_head_upload(access_token, &upload_id)
                            .await?;
                        if let Some(committed_id) = head.committed_item_id {
                            let committed_etag = head.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }
                        offset = head.offset;
                        op.tus_offset = offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                    }
                    Err(err) => return Err(err),
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_committed_tus_item(
        &self,
        access_token: &str,
        committed_id: &str,
        committed_etag: Option<String>,
        parent_id: Option<&str>,
        name: &str,
        file_size: u64,
        local_sha256: Option<String>,
    ) -> Result<RemoteDriveItem> {
        if let Some(mut item) = self
            .client
            .get_drive_item(access_token, committed_id, self.config.show_hidden)
            .await?
        {
            if item.write_etag.is_none() {
                item.write_etag = committed_etag;
            }
            return Ok(item);
        }

        let rel_path = self.compute_child_path(parent_id, name)?;
        Ok(RemoteDriveItem {
            id: committed_id.to_string(),
            parent_id: parent_id.unwrap_or("").to_string(),
            name: name.to_string(),
            kind: "file".to_string(),
            size_bytes: file_size as i64,
            modified_at: None,
            path: rel_path,
            mime_type: None,
            write_etag: committed_etag,
            content_sha256: local_sha256,
            last_modified_device_name: Some(self.client.device().device_name.clone()),
            last_modified_source: Some("drive".to_string()),
            starred: false,
            hidden: name.starts_with('.'),
        })
    }

    async fn apply_path_etag_recovery(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        server_item: &RemoteDriveItem,
        old_expected_etag: Option<&str>,
        new_etag: &str,
        update_edit_target: bool,
    ) -> Result<PendingChangeRecord> {
        self.storage.upsert_remote_item(server_item, None)?;
        let persisted_tus_id = self
            .storage
            .get_pending_change(&op.id)?
            .and_then(|row| row.tus_upload_id);
        let tus_to_cancel = op.tus_upload_id.take().or(persisted_tus_id);
        if let Some(old_tus) = tus_to_cancel {
            let _ = self.client.tus_cancel_upload(access_token, &old_tus).await;
        }
        op.tus_offset = 0;
        if update_edit_target {
            op.parent_id = normalize_optional_id(Some(server_item.parent_id.as_str()));
            op.name = Some(server_item.name.clone());
            op.local_path = Some(server_item.path.clone());
        }
        op.expected_write_etag = Some(new_etag.to_string());
        op.path_etag_recovered = true;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        op.last_error = None;
        self.storage
            .record_path_etag_recovery(&op, old_expected_etag, new_etag)?;
        Ok(op)
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_edit_version_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        item_id: &str,
        old_expected_etag: Option<&str>,
        staged_abs: &Path,
        message: &str,
        allow_path_etag_recovery: bool,
    ) -> Result<EditConflictDecision> {
        let server_item = match self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await?
        {
            Some(item) => item,
            None => {
                let conflict = self
                    .hold_edit_vs_remote_delete_conflict(
                        op.clone(),
                        item_id,
                        op.parent_id.clone(),
                        op.name.clone(),
                    )
                    .await?;
                return Ok(EditConflictDecision::Outcome(
                    ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    },
                ));
            }
        };

        let local_sha256 = match op.local_sha256.clone() {
            Some(h) => h,
            None => sha256_file_hex(staged_abs)?,
        };

        let recovery_candidate = if allow_path_etag_recovery
            && !op.path_etag_recovered
            && old_expected_etag.is_some()
            && server_item.kind == "file"
        {
            match (
                normalize_sha256(op.base_content_sha256.as_deref()),
                is_usable_write_etag(server_item.write_etag.as_deref()),
            ) {
                (Some(base_sha), Some(new_etag)) => Some((base_sha, new_etag.to_string())),
                _ => None,
            }
        } else {
            None
        };

        // Fast-path self-heal and Local Disk path-ETag recovery via content_sha256!
        if let Some(server_sha) = server_item.content_sha256.as_deref() {
            if server_sha.eq_ignore_ascii_case(&local_sha256) {
                return Ok(EditConflictDecision::Outcome(
                    self.complete_identical_edit_self_heal(
                        &op,
                        &server_item,
                        old_expected_etag,
                        staged_abs,
                        "identical_content_sha256",
                    )?,
                ));
            }
            if let Some((ref base_sha, ref new_etag)) = recovery_candidate {
                if server_sha.trim().eq_ignore_ascii_case(base_sha) {
                    let recovered = self
                        .apply_path_etag_recovery(
                            access_token,
                            op,
                            &server_item,
                            old_expected_etag,
                            new_etag,
                            true,
                        )
                        .await?;
                    return Ok(EditConflictDecision::Recovered(recovered));
                }
            }
        }

        // Single download serves byte-comparison self-heal, path-ETag recovery when
        // content_sha256 is absent, AND read-only `0444` conflict staging on divergence!
        let conflict_id = new_conflict_id();
        let (server_rel, server_sha_downloaded) = self
            .download_server_conflict_copy_or_check(access_token, &server_item.id, &conflict_id)
            .await?;

        if server_sha_downloaded.eq_ignore_ascii_case(&local_sha256) {
            let _ = self.remove_durable_rel_file(&server_rel);
            let mut healed_item = server_item;
            if healed_item.content_sha256.is_none() {
                healed_item.content_sha256 = Some(server_sha_downloaded);
            }
            return Ok(EditConflictDecision::Outcome(
                self.complete_identical_edit_self_heal(
                    &op,
                    &healed_item,
                    old_expected_etag,
                    staged_abs,
                    "identical_bytes",
                )?,
            ));
        }

        if server_item.content_sha256.is_none() {
            if let Some((ref base_sha, ref new_etag)) = recovery_candidate {
                if server_sha_downloaded.eq_ignore_ascii_case(base_sha) {
                    let _ = self.remove_durable_rel_file(&server_rel);
                    let recovered = self
                        .apply_path_etag_recovery(
                            access_token,
                            op,
                            &server_item,
                            old_expected_etag,
                            new_etag,
                            true,
                        )
                        .await?;
                    return Ok(EditConflictDecision::Recovered(recovered));
                }
            }
        }

        let now = self.clock.now_unix_secs();
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: server_item.id.clone(),
            local_path: op
                .local_path
                .clone()
                .unwrap_or_else(|| server_item.path.clone()),
            server_copy_path: Some(server_rel),
            local_modified_at: Some(op.created_at),
            server_modified_at: server_item
                .modified_at
                .as_deref()
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: server_item.write_etag.clone(),
            server_content_sha256: server_item
                .content_sha256
                .clone()
                .or(Some(server_sha_downloaded)),
            server_device_name: server_item.last_modified_device_name.clone(),
            server_source: server_item.last_modified_source.clone(),
            reason: CONFLICT_REASON_VERSION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: Some(local_sha256),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: Some(server_item.name.clone()),
            server_parent_id: normalize_optional_id(Some(server_item.parent_id.as_str())),
            server_item_id: Some(server_item.id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        let persisted_tus_id = self
            .storage
            .get_pending_change(&op.id)?
            .and_then(|row| row.tus_upload_id);
        let tus_to_cancel = op.tus_upload_id.take().or(persisted_tus_id);
        if let Some(old_tus) = tus_to_cancel {
            let _ = self.client.tus_cancel_upload(access_token, &old_tus).await;
        }
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;

        Ok(EditConflictDecision::Outcome(
            ReplayStepOutcome::HeldConflict {
                op_id: op.id,
                conflict,
            },
        ))
    }

    async fn handle_create_name_collision(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        staged_abs: &Path,
        fallback_etag: Option<&str>,
        message: &str,
    ) -> Result<ReplayStepOutcome> {
        let target_path = op
            .local_path
            .clone()
            .or_else(|| op.name.clone())
            .unwrap_or_default();
        let existing_server = self
            .find_remote_item_at_path_online(access_token, &target_path)
            .await?;

        let local_sha256 = match op.local_sha256.clone() {
            Some(h) => h,
            None => sha256_file_hex(staged_abs)?,
        };

        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;

        if let Some(server_item) = &existing_server {
            if server_item.kind == "file" {
                if let Some(server_sha) = server_item.content_sha256.as_deref() {
                    if server_sha.eq_ignore_ascii_case(&local_sha256) {
                        return self.complete_create_collision_self_heal(
                            &op,
                            server_item,
                            staged_abs,
                            "identical_content_sha256",
                        );
                    }
                }
                let (rel, dl_sha) = self
                    .download_server_conflict_copy_or_check(
                        access_token,
                        &server_item.id,
                        &conflict_id,
                    )
                    .await?;
                if dl_sha.eq_ignore_ascii_case(&local_sha256) {
                    let _ = self.remove_durable_rel_file(&rel);
                    let mut healed_item = server_item.clone();
                    if healed_item.content_sha256.is_none() {
                        healed_item.content_sha256 = Some(dl_sha);
                    }
                    return self.complete_create_collision_self_heal(
                        &op,
                        &healed_item,
                        staged_abs,
                        "identical_bytes",
                    );
                }
                server_rel = Some(rel);
                downloaded_sha = Some(dl_sha);
            }
        }

        let now = self.clock.now_unix_secs();
        let local_item_id = op.item_id.clone().unwrap_or_else(|| op.id.clone());
        let server_item_id = existing_server.as_ref().map(|i| i.id.clone());

        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: local_item_id,
            local_path: target_path,
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: existing_server
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            // Preserve the colliding item's strong ETag returned directly by Outpost's
            // `409 already_exists` payload/ETag header if the follow-up recursive listing
            // did not locate the colliding entry; KeepMine still pins `If-Match` strictly
            // to this exact ETag so it can never overwrite an unseen newer version.
            server_write_etag: existing_server
                .as_ref()
                .and_then(|i| i.write_etag.clone())
                .or_else(|| fallback_etag.map(str::to_string)),
            server_content_sha256: existing_server
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_NAME_COLLISION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: Some(local_sha256),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: existing_server
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: existing_server
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone()),
            server_item_id,
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        let persisted_tus_id = self
            .storage
            .get_pending_change(&op.id)?
            .and_then(|row| row.tus_upload_id);
        let tus_to_cancel = op.tus_upload_id.take().or(persisted_tus_id);
        if let Some(old_tus) = tus_to_cancel {
            let _ = self.client.tus_cancel_upload(access_token, &old_tus).await;
        }
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;

        Ok(ReplayStepOutcome::HeldConflict {
            op_id: op.id,
            conflict,
        })
    }

    async fn hold_metadata_version_conflict(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
        item_id: &str,
        message: &str,
    ) -> Result<ConflictRecord> {
        match self
            .handle_metadata_version_conflict(access_token, op, item_id, message, false)
            .await?
        {
            MetadataVersionConflictDecision::Held(conflict) => Ok(conflict),
            MetadataVersionConflictDecision::Recovered(_) => Err(DriveError::StorageDb(
                "unexpected path-ETag recovery when recovery is disabled".to_string(),
            )),
        }
    }

    async fn handle_metadata_version_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        item_id: &str,
        message: &str,
        allow_path_etag_recovery: bool,
    ) -> Result<MetadataVersionConflictDecision> {
        let server_item = self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await?;
        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;

        if allow_path_etag_recovery && !op.path_etag_recovered {
            if let (Some(item), Some(old_etag), Some(base_sha)) = (
                server_item.as_ref().filter(|i| i.kind == "file"),
                op.expected_write_etag
                    .clone()
                    .filter(|s| !s.trim().is_empty()),
                normalize_sha256(op.base_content_sha256.as_deref()),
            ) {
                if let Some(new_etag) = is_usable_write_etag(item.write_etag.as_deref()) {
                    let remote_sha =
                        if let Some(s) = normalize_sha256(item.content_sha256.as_deref()) {
                            Some(s)
                        } else {
                            match self
                                .download_server_conflict_copy_or_check(
                                    access_token,
                                    &item.id,
                                    &conflict_id,
                                )
                                .await
                            {
                                Ok((rel, sha)) => {
                                    server_rel = Some(rel);
                                    downloaded_sha = Some(sha.clone());
                                    Some(sha)
                                }
                                Err(err) if is_transient_replay_error(&err) => return Err(err),
                                Err(_) => None,
                            }
                        };
                    if remote_sha
                        .as_deref()
                        .is_some_and(|sha| sha.eq_ignore_ascii_case(&base_sha))
                    {
                        if let Some(rel) = server_rel.as_deref() {
                            let _ = self.remove_durable_rel_file(rel);
                        }
                        let recovered = self
                            .apply_path_etag_recovery(
                                access_token,
                                op,
                                item,
                                Some(old_etag.as_str()),
                                new_etag,
                                false,
                            )
                            .await?;
                        return Ok(MetadataVersionConflictDecision::Recovered(recovered));
                    }
                }
            }
        }

        if server_rel.is_none() {
            if let Some(item) = &server_item {
                if item.kind == "file" {
                    if let Ok((rel, sha)) = self
                        .download_server_conflict_copy_or_check(
                            access_token,
                            &item.id,
                            &conflict_id,
                        )
                        .await
                    {
                        server_rel = Some(rel);
                        downloaded_sha = Some(sha);
                    }
                }
            }
        }

        let now = self.clock.now_unix_secs();
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: item_id.to_string(),
            local_path: op
                .local_path
                .clone()
                .or_else(|| server_item.as_ref().map(|i| i.path.clone()))
                .unwrap_or_else(|| item_id.to_string()),
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: server_item
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: server_item.as_ref().and_then(|i| i.write_etag.clone()),
            server_content_sha256: server_item
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: server_item
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: server_item
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_VERSION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: server_item
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: server_item
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone()),
            server_item_id: server_item.as_ref().map(|i| i.id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(MetadataVersionConflictDecision::Held(conflict))
    }

    async fn hold_name_collision_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        local_item_id: Option<&str>,
        fallback_etag: Option<&str>,
        message: &str,
    ) -> Result<ConflictRecord> {
        let target_path = op
            .local_path
            .clone()
            .or_else(|| op.name.clone())
            .unwrap_or_default();
        let existing_server = self
            .find_remote_item_at_path_online(access_token, &target_path)
            .await
            .ok()
            .flatten();
        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;
        if let Some(item) = &existing_server {
            if item.kind == "file" {
                if let Ok((rel, sha)) = self
                    .download_server_conflict_copy_or_check(access_token, &item.id, &conflict_id)
                    .await
                {
                    server_rel = Some(rel);
                    downloaded_sha = Some(sha);
                }
            }
        }
        let now = self.clock.now_unix_secs();
        let cid_item = local_item_id
            .map(str::to_string)
            .or_else(|| op.item_id.clone())
            .unwrap_or_else(|| op.id.clone());
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: cid_item,
            local_path: target_path,
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: existing_server
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            // Preserve the colliding item's strong ETag returned directly by Outpost's
            // `409 already_exists` payload/ETag header if the follow-up recursive listing
            // did not locate the colliding entry; KeepMine still pins `If-Match` strictly
            // to this exact ETag so it can never overwrite an unseen newer version.
            server_write_etag: existing_server
                .as_ref()
                .and_then(|i| i.write_etag.clone())
                .or_else(|| fallback_etag.map(str::to_string)),
            server_content_sha256: existing_server
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_NAME_COLLISION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: existing_server
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: existing_server
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.destination_parent_id.clone().or(op.parent_id.clone())),
            server_item_id: existing_server.as_ref().map(|i| i.id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(conflict)
    }

    async fn hold_edit_vs_remote_delete_conflict(
        &self,
        mut op: PendingChangeRecord,
        item_id: &str,
        parent_id: Option<String>,
        name: Option<String>,
    ) -> Result<ConflictRecord> {
        let now = self.clock.now_unix_secs();
        let conflict_id = new_conflict_id();
        let local_path = op
            .local_path
            .clone()
            .or_else(|| name.clone())
            .unwrap_or_else(|| item_id.to_string());
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: item_id.to_string(),
            local_path,
            server_copy_path: None,
            local_modified_at: Some(op.created_at),
            server_modified_at: None,
            server_write_etag: None,
            server_content_sha256: None,
            server_device_name: None,
            server_source: None,
            reason: CONFLICT_REASON_EDIT_VS_REMOTE_DELETE.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: name,
            server_parent_id: parent_id,
            server_item_id: None,
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some("remote item or parent was deleted while offline".to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(conflict)
    }

    fn complete_identical_edit_self_heal(
        &self,
        op: &PendingChangeRecord,
        server_item: &RemoteDriveItem,
        old_expected_etag: Option<&str>,
        staged_abs: &Path,
        reason: &str,
    ) -> Result<ReplayStepOutcome> {
        self.storage.upsert_remote_item(server_item, None)?;
        self.content_store.on_remote_item_updated(server_item)?;
        let _ = self.sync_offline_copy_after_upload(server_item, staged_abs);
        self.storage.complete_pending_change_and_chain(
            &op.id,
            None,
            Some(&server_item.id),
            old_expected_etag,
            server_item.write_etag.as_deref(),
        )?;
        if let Some(rel) = op.payload_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        Ok(ReplayStepOutcome::SelfHealed {
            op_id: op.id.clone(),
            item_id: server_item.id.clone(),
            reason: reason.to_string(),
        })
    }

    fn complete_create_collision_self_heal(
        &self,
        op: &PendingChangeRecord,
        server_item: &RemoteDriveItem,
        staged_abs: &Path,
        reason: &str,
    ) -> Result<ReplayStepOutcome> {
        self.storage.upsert_remote_item(server_item, None)?;
        let temp_pair = op
            .item_id
            .as_deref()
            .filter(|id| is_local_temp_id(id))
            .map(|tid| (tid, server_item.id.as_str()));
        let _ = self.sync_offline_copy_after_upload(server_item, staged_abs);
        self.storage.complete_pending_change_and_chain(
            &op.id,
            temp_pair,
            Some(&server_item.id),
            None,
            server_item.write_etag.as_deref(),
        )?;
        if let Some(rel) = op.payload_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        Ok(ReplayStepOutcome::SelfHealed {
            op_id: op.id.clone(),
            item_id: server_item.id.clone(),
            reason: reason.to_string(),
        })
    }

    /// Walks up the cached parent chain to locate the nearest still-existing parent folder
    /// on the server (falling back to Workspace root `None` if all ancestors were deleted).
    async fn resolve_surviving_parent_online(
        &self,
        access_token: &str,
        preferred_parent_id: Option<&str>,
    ) -> Result<Option<String>> {
        let mut cur = normalize_optional_id(preferred_parent_id);
        let mut seen = BTreeSet::new();
        while let Some(pid) = cur {
            if !seen.insert(pid.clone()) {
                break;
            }
            if !is_local_temp_id(&pid) {
                if let Some(live) = self
                    .client
                    .get_drive_item(access_token, &pid, self.config.show_hidden)
                    .await?
                {
                    if live.kind == "folder" {
                        return Ok(Some(live.id));
                    }
                }
            }
            cur = self
                .storage
                .get_remote_item(&pid)?
                .and_then(|r| normalize_optional_id(Some(r.parent_id.as_str())));
        }
        Ok(None)
    }

    /// Checks Share-Link Trash impact on a colliding server item before trashing it during
    /// `KeepMine` on a name collision. Returns `Ok(Some(hold_conflict))` if active Share Links
    /// require explicit confirmation.
    async fn trash_colliding_server_item_for_keep_mine(
        &self,
        access_token: &str,
        colliding_id: &str,
        parent_op: &PendingChangeRecord,
    ) -> Result<Option<ConflictRecord>> {
        let impact = match self
            .client
            .get_trash_impact(access_token, &[colliding_id.to_string()])
            .await
        {
            Ok(i) => i,
            Err(DriveError::ItemNotFound { .. }) => return Ok(None),
            Err(err) => return Err(err),
        };
        if impact.active_share_count > 0 {
            let now = self.clock.now_unix_secs();
            let trash_op_id = new_op_id();
            let trash_op = PendingChangeRecord {
                id: trash_op_id.clone(),
                item_id: Some(colliding_id.to_string()),
                parent_id: parent_op.parent_id.clone(),
                op: OP_TRASH.to_string(),
                idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
                created_at: now,
                state: STATE_TRASH_IMPACT_HOLD.to_string(),
                local_path: parent_op.local_path.clone(),
                trash_impact_confirmed: false,
                ..Default::default()
            };
            let conflict_id = new_conflict_id();
            let hold = ConflictRecord {
                id: conflict_id.clone(),
                item_id: colliding_id.to_string(),
                local_path: parent_op
                    .local_path
                    .clone()
                    .unwrap_or_else(|| colliding_id.to_string()),
                reason: CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT.to_string(),
                created_at: now,
                pending_change_id: Some(trash_op_id),
                active_share_count: impact.active_share_count,
                affected_item_count: impact.affected_item_count,
                server_item_id: Some(colliding_id.to_string()),
                ..Default::default()
            };
            let mut held_trash_op = trash_op;
            held_trash_op.conflict_id = Some(conflict_id);
            self.storage.upsert_pending_change(&held_trash_op)?;
            self.storage.upsert_conflict(&hold)?;
            return Ok(Some(hold));
        }

        let idem = uuid::Uuid::new_v4().to_string();
        for attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .trash_drive_items(
                    access_token,
                    &[colliding_id.to_string()],
                    &BTreeMap::new(),
                    Some(&idem),
                )
                .await
            {
                Ok(DriveMutationOutcome::Immediate(())) => {
                    self.content_store.on_remote_item_removed(colliding_id)?;
                    let _ = self.storage.delete_remote_item(colliding_id, None);
                    return Ok(None);
                }
                Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                    let job = self.wait_for_drive_job(access_token, &job_id).await?;
                    if !job.is_succeeded() {
                        return Err(DriveError::DriveJobFailed {
                            job_id: job.id,
                            status: job.status,
                            last_error: job.last_error,
                        });
                    }
                    self.content_store.on_remote_item_removed(colliding_id)?;
                    let _ = self.storage.delete_remote_item(colliding_id, None);
                    return Ok(None);
                }
                Err(DriveError::StorageBusy { message }) => {
                    self.handle_storage_busy_retry(access_token, attempt, message, false)
                        .await?;
                }
                Err(DriveError::ItemNotFound { .. }) => return Ok(None),
                Err(err) => return Err(err),
            }
        }
        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy while trashing colliding item {colliding_id}"
            ),
        })
    }

    /// Collects any later queued `OP_EDIT` operations on `item_id` occurring directly after
    /// `held_op` (before any rename/move/trash) so `KeepMine` / `KeepBoth` include the
    /// User's newest post-conflict save instead of losing it or hitting a self-412.
    fn collect_following_queued_edits(
        &self,
        item_id: &str,
        after_seq: i64,
    ) -> Result<Vec<PendingChangeRecord>> {
        let mut edits = Vec::new();
        for op in self.storage.list_pending_changes()? {
            if op.seq <= after_seq || op.item_id.as_deref() != Some(item_id) {
                continue;
            }
            if op.op == OP_EDIT && op.state == STATE_QUEUED {
                edits.push(op);
            } else {
                break;
            }
        }
        Ok(edits)
    }

    async fn resolve_keep_mine(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        let mut op = op_opt.ok_or_else(|| {
            DriveError::InvalidConfig(format!(
                "conflict {} has no associated pending change to replay",
                conflict.id
            ))
        })?;

        // Fold any later queued content edits on this item into the held edit before replaying
        // so the User's newest post-conflict edit is uploaded and never self-conflicts!
        let mut superseded_edits: Vec<PendingChangeRecord> = Vec::new();
        if op.op == OP_EDIT || op.op == OP_CREATE_FILE {
            if let Some(iid) = op.item_id.as_deref() {
                let later = self.collect_following_queued_edits(iid, op.seq)?;
                if let Some(newest) = later.last() {
                    if let Some(new_payload) = newest.payload_path.clone() {
                        if let Some(old_rel) = op.payload_path.as_deref() {
                            if old_rel != new_payload {
                                let _ = self.remove_durable_rel_file(old_rel);
                            }
                        }
                        op.payload_path = Some(new_payload);
                        op.local_sha256 = newest.local_sha256.clone();
                        op.local_size_bytes = newest.local_size_bytes;
                        superseded_edits = later;
                    }
                }
            }
        }

        // Case A: Folder create hit a name collision (e.g. a server file occupies that name).
        if op.op == OP_CREATE_FOLDER && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
            if let Some(colliding_id) = conflict.server_item_id.as_deref() {
                if let Some(hold) = self
                    .trash_colliding_server_item_for_keep_mine(access_token, colliding_id, &op)
                    .await?
                {
                    return Ok(ConflictResolutionOutcome::HeldTrashImpact(hold));
                }
            }
            op.state = STATE_QUEUED.to_string();
            op.conflict_id = None;
            op.last_error = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            self.storage.upsert_pending_change(&op)?;
            self.cleanup_conflict_artifacts(conflict)?;
            return match self.replay_create_folder(access_token, op, false).await? {
                ReplayStepOutcome::Completed { item_id, .. } => {
                    let item = match item_id {
                        Some(id) => self.storage.get_remote_item(&id)?,
                        None => None,
                    };
                    Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                }
                ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                    Ok(ConflictResolutionOutcome::Reconflicted(c))
                }
                other => Err(DriveError::InvalidResponse(format!(
                    "unexpected replay outcome during folder KeepMine: {other:?}"
                ))),
            };
        }

        // Case B: Rename or Move hit a name collision -> trash colliding server item (if any),
        // then replay using the LOCAL item's OWN live write_etag (never the colliding item's etag!).
        if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
            && conflict.reason == CONFLICT_REASON_NAME_COLLISION
        {
            if let Some(colliding_id) = conflict.server_item_id.as_deref() {
                if Some(colliding_id) != op.item_id.as_deref() {
                    if let Some(hold) = self
                        .trash_colliding_server_item_for_keep_mine(access_token, colliding_id, &op)
                        .await?
                    {
                        return Ok(ConflictResolutionOutcome::HeldTrashImpact(hold));
                    }
                }
            }
            let own_live = match op.item_id.as_deref() {
                Some(id) => {
                    self.client
                        .get_drive_item(access_token, id, self.config.show_hidden)
                        .await?
                }
                None => None,
            };
            op.expected_write_etag = own_live.as_ref().and_then(|i| i.write_etag.clone());
            op.base_content_sha256 = own_live
                .as_ref()
                .and_then(|i| normalize_sha256(i.content_sha256.as_deref()));
            op.path_etag_recovered = false;
            op.state = STATE_QUEUED.to_string();
            op.conflict_id = None;
            op.last_error = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            self.storage.upsert_pending_change(&op)?;
            self.cleanup_conflict_artifacts(conflict)?;

            let step = if op.op == OP_RENAME {
                self.replay_rename(access_token, op, true, false).await?
            } else {
                self.replay_move(access_token, op, true, false).await?
            };
            return match step {
                ReplayStepOutcome::Completed { item_id, .. } => {
                    let item = match item_id {
                        Some(id) => self.storage.get_remote_item(&id)?,
                        None => None,
                    };
                    Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                }
                ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                    Ok(ConflictResolutionOutcome::Reconflicted(c))
                }
                other => Err(DriveError::InvalidResponse(format!(
                    "unexpected replay outcome during rename/move KeepMine: {other:?}"
                ))),
            };
        }

        // Case C: Edit/create vs remote-deleted file or remote-deleted parent folder.
        if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            && (op.op == OP_EDIT || op.op == OP_CREATE_FILE || op.op == OP_CREATE_FOLDER)
        {
            let preferred_parent = conflict.server_parent_id.clone().or(op.parent_id.clone());
            let surviving_parent = self
                .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
                .await?;
            op.parent_id = surviving_parent.clone();
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            op.tus_upload_id = None;
            op.tus_offset = 0;
            // Persist fresh idempotency_key BEFORE network call for crash safety!
            self.storage.upsert_pending_change(&op)?;

            if op.op == OP_CREATE_FOLDER {
                op.state = STATE_QUEUED.to_string();
                op.conflict_id = None;
                self.storage.upsert_pending_change(&op)?;
                self.cleanup_conflict_artifacts(conflict)?;
                return match self.replay_create_folder(access_token, op, false).await? {
                    ReplayStepOutcome::Completed { item_id, .. } => {
                        let item = match item_id {
                            Some(id) => self.storage.get_remote_item(&id)?,
                            None => None,
                        };
                        Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                    }
                    ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                        Ok(ConflictResolutionOutcome::Reconflicted(c))
                    }
                    other => Err(DriveError::InvalidResponse(format!(
                        "unexpected replay outcome during folder remote-delete KeepMine: {other:?}"
                    ))),
                };
            }

            let staged_rel = op
                .payload_path
                .clone()
                .or_else(|| conflict.local_copy_path.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "conflict {} missing local staged payload for KeepMine",
                        conflict.id
                    ))
                })?;
            let staged_abs = self
                .storage
                .paths()
                .resolve_durable_relative_path(&staged_rel)?;
            let file_size = fs::metadata(&staged_abs)
                .map_err(|source| DriveError::Io {
                    path: staged_abs.clone(),
                    source,
                })?
                .len();
            let name = conflict
                .server_name
                .clone()
                .or_else(|| op.name.clone())
                .or_else(|| {
                    Path::new(&conflict.local_path)
                        .file_name()
                        .map(|s| s.to_string_lossy().into_owned())
                })
                .ok_or_else(|| {
                    DriveError::InvalidConfig("cannot determine filename for KeepMine".to_string())
                })?;

            match self
                .upload_staged_file(
                    access_token,
                    &op,
                    surviving_parent.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    UploadCollisionPolicy::FailIfExists,
                    None,
                    true,
                    false,
                )
                .await?
            {
                UploadExecution::Committed {
                    item,
                    committed_etag,
                    ..
                } => {
                    let item = *item;
                    let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                    let old_id = conflict.item_id.clone();
                    self.storage.upsert_remote_item(&item, None)?;
                    let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                    self.drop_superseded_edits(&superseded_edits, Some(&staged_rel))?;
                    let remap = if old_id != item.id {
                        Some((old_id.as_str(), item.id.as_str()))
                    } else {
                        None
                    };
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        remap,
                        Some(&item.id),
                        None,
                        chain_etag.as_deref(),
                        true,
                        item.content_sha256
                            .as_deref()
                            .or(op.local_sha256.as_deref()),
                    )?;
                    self.cleanup_conflict_artifacts(conflict)?;
                    let _ = self.remove_durable_rel_file(&staged_rel);
                    return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: Some(item) });
                }
                UploadExecution::Partial { .. } => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepMine resolution".to_string(),
                    ));
                }
            }
        }

        // Case D: create_file name collision -> replace existing server file using its latest write_etag.
        if op.op == OP_CREATE_FILE && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
            let staged_rel = op
                .payload_path
                .clone()
                .or_else(|| conflict.local_copy_path.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "conflict {} missing staged payload",
                        conflict.id
                    ))
                })?;
            let staged_abs = self
                .storage
                .paths()
                .resolve_durable_relative_path(&staged_rel)?;
            let file_size = fs::metadata(&staged_abs)
                .map_err(|source| DriveError::Io {
                    path: staged_abs.clone(),
                    source,
                })?
                .len();
            let name = conflict
                .server_name
                .clone()
                .or_else(|| op.name.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig("missing filename for KeepMine collision".to_string())
                })?;
            let parent_id = conflict.server_parent_id.clone().or(op.parent_id.clone());
            let latest_etag = conflict.server_write_etag.clone();
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            op.tus_upload_id = None;
            op.tus_offset = 0;
            // Persist fresh idempotency_key BEFORE network call!
            self.storage.upsert_pending_change(&op)?;

            let policy = if latest_etag.is_some() {
                UploadCollisionPolicy::Replace
            } else {
                UploadCollisionPolicy::FailIfExists
            };
            match self
                .upload_staged_file(
                    access_token,
                    &op,
                    parent_id.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    policy,
                    latest_etag.as_deref(),
                    true,
                    false,
                )
                .await
            {
                Ok(UploadExecution::Committed {
                    item,
                    committed_etag,
                    ..
                }) => {
                    let item = *item;
                    let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                    let temp_pair = op
                        .item_id
                        .as_deref()
                        .filter(|id| is_local_temp_id(id))
                        .map(|tid| (tid, item.id.as_str()));
                    self.storage.upsert_remote_item(&item, None)?;
                    let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                    self.drop_superseded_edits(&superseded_edits, Some(&staged_rel))?;
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        temp_pair,
                        Some(&item.id),
                        None,
                        chain_etag.as_deref(),
                        true,
                        item.content_sha256
                            .as_deref()
                            .or(op.local_sha256.as_deref()),
                    )?;
                    self.cleanup_conflict_artifacts(conflict)?;
                    let _ = self.remove_durable_rel_file(&staged_rel);
                    return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: Some(item) });
                }
                Ok(UploadExecution::Partial { .. }) => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepMine collision resolution"
                            .to_string(),
                    ));
                }
                Err(DriveError::VersionConflict {
                    current_etag,
                    message,
                    ..
                }) => {
                    self.cleanup_conflict_artifacts(conflict)?;
                    match self
                        .handle_create_name_collision(
                            access_token,
                            op,
                            &staged_abs,
                            current_etag.as_deref(),
                            &message,
                        )
                        .await?
                    {
                        ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                            return Ok(ConflictResolutionOutcome::Reconflicted(c));
                        }
                        _ => return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: None }),
                    }
                }
                Err(err) => return Err(err),
            }
        }

        // Case E: Standard KeepMine for version_conflict on edit / rename / move / trash.
        op.expected_write_etag = conflict.server_write_etag.clone();
        op.base_content_sha256 = normalize_sha256(conflict.server_content_sha256.as_deref());
        op.path_etag_recovered = false;
        op.state = STATE_QUEUED.to_string();
        op.conflict_id = None;
        op.last_error = None;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        op.tus_upload_id = None;
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;
        self.drop_superseded_edits(&superseded_edits, op.payload_path.as_deref())?;
        self.cleanup_conflict_artifacts(conflict)?;

        let step = match op.op.as_str() {
            OP_EDIT => self.replay_edit_file(access_token, op, true, false).await?,
            OP_RENAME => self.replay_rename(access_token, op, true, false).await?,
            OP_MOVE => self.replay_move(access_token, op, true, false).await?,
            OP_TRASH => self.replay_trash(access_token, op, false, false).await?,
            _ => self.execute_single_op(access_token, op).await?,
        };
        match step {
            ReplayStepOutcome::Completed { item_id, .. } => {
                let item = match item_id {
                    Some(id) => self.storage.get_remote_item(&id)?,
                    None => None,
                };
                Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
            }
            ReplayStepOutcome::SelfHealed { item_id, .. } => {
                let item = self.storage.get_remote_item(&item_id)?;
                Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
            }
            ReplayStepOutcome::HeldConflict {
                conflict: new_c, ..
            } => Ok(ConflictResolutionOutcome::Reconflicted(new_c)),
            ReplayStepOutcome::HeldTrashImpact { conflict: hold, .. } => {
                Ok(ConflictResolutionOutcome::HeldTrashImpact(hold))
            }
            other => Err(DriveError::InvalidResponse(format!(
                "unexpected replay outcome during KeepMine: {other:?}"
            ))),
        }
    }

    async fn resolve_keep_server(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        // Case A: Folder-create name collision -> discard local folder create + all unsent
        // local-only children inside it (NEVER mapping a folder temp ID to a server file ID!).
        if let Some(op) = op_opt.as_ref() {
            if op.op == OP_CREATE_FOLDER && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
                let all_ops = self.storage.list_pending_changes()?;
                let subtree = collect_pending_subtree_ids(&conflict.item_id, &all_ops);
                for sub_op in &all_ops {
                    if sub_op.id == op.id
                        || sub_op
                            .item_id
                            .as_deref()
                            .is_some_and(|id| subtree.contains(id))
                        || sub_op
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| subtree.contains(pid))
                    {
                        if let Some(rel) = sub_op.payload_path.as_deref() {
                            let _ = self.remove_durable_rel_file(rel);
                        }
                        let _ = self.storage.delete_pending_change(&sub_op.id)?;
                    }
                }
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: server_item });
            }

            // Case B: Rename or Move name collision -> cancel the local rename/move, leaving
            // both the local item at its current path and the colliding server item untouched!
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
                && conflict.reason == CONFLICT_REASON_NAME_COLLISION
            {
                let live_local = self
                    .client
                    .get_drive_item(access_token, &conflict.item_id, self.config.show_hidden)
                    .await?;
                if let Some(item) = &live_local {
                    self.storage.upsert_remote_item(item, None)?;
                }
                self.storage.delete_pending_change(&op.id)?;
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: live_local });
            }
        }

        let target_server_id = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(conflict.item_id.as_str());
        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            || is_local_temp_id(target_server_id)
        {
            None
        } else {
            self.client
                .get_drive_item(access_token, target_server_id, self.config.show_hidden)
                .await?
        };

        match &live_server {
            Some(server_item) => {
                self.storage.upsert_remote_item(server_item, None)?;
                self.content_store.on_remote_item_updated(server_item)?;
                self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                    .await?;
            }
            None => {
                if !is_local_temp_id(&conflict.item_id) {
                    self.content_store
                        .on_remote_item_removed(&conflict.item_id)?;
                    let _ = self.storage.delete_remote_item(&conflict.item_id, None);
                }
            }
        }

        if let Some(op) = op_opt {
            // Discard ALL later queued content edits (`OP_EDIT`) on this item so a post-conflict
            // save cannot immediately overwrite the server version the User chose to keep!
            if let Some(iid) = op.item_id.as_deref() {
                let later_edits = self.collect_following_queued_edits(iid, op.seq)?;
                self.drop_superseded_edits(&later_edits, None)?;
            }
            if let Some(rel) = op.payload_path.as_deref() {
                let _ = self.remove_durable_rel_file(rel);
            }
            if live_server.is_none() {
                // Always delete the held op by its own ID as well as any remaining ops on item_id.
                let _ = self.storage.delete_pending_change(&op.id)?;
                self.discard_all_ops_for_item(&conflict.item_id)?;
                if let Some(iid) = op.item_id.as_deref() {
                    if iid != conflict.item_id {
                        self.discard_all_ops_for_item(iid)?;
                    }
                }
            } else if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, server_item.id.as_str()));
                let rebased_sha = server_item.content_sha256.as_deref().or_else(|| {
                    (conflict.server_write_etag == server_item.write_etag)
                        .then_some(conflict.server_content_sha256.as_deref())
                        .flatten()
                });
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                    true,
                    rebased_sha,
                )?;
            } else {
                let _ = self.storage.delete_pending_change(&op.id)?;
            }
        }

        self.cleanup_conflict_artifacts(conflict)?;
        Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: live_server })
    }

    async fn resolve_keep_both(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        let date_str =
            format_unix_date_utc(conflict.local_modified_at.unwrap_or(conflict.created_at));
        let device_label = Some(self.client.device().device_name.as_str());

        // Case A: Folder-create collision -> create folder under conflict name and remap
        // its local temp ID so all queued children inside it sync cleanly!
        if let Some(op) = op_opt.as_ref() {
            if op.op == OP_CREATE_FOLDER {
                let original_name = op
                    .name
                    .clone()
                    .or_else(|| conflict.server_name.clone())
                    .unwrap_or_else(|| "Folder".to_string());
                let preferred_parent = op
                    .parent_id
                    .clone()
                    .or_else(|| conflict.server_parent_id.clone());
                let parent_id = self
                    .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
                    .await?;

                let mut created_folder: Option<RemoteDriveItem> = None;
                'folder_name: for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
                    let candidate =
                        format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
                    let idem = uuid::Uuid::new_v4().to_string();
                    for busy_attempt in 0..=self.config.max_storage_busy_retries {
                        match self
                            .client
                            .create_drive_folder_typed(
                                access_token,
                                &candidate,
                                parent_id.as_deref(),
                                false,
                                Some(&idem),
                            )
                            .await
                        {
                            Ok(folder) => {
                                created_folder = Some(folder);
                                break 'folder_name;
                            }
                            Err(DriveError::NameConflict { .. }) => continue 'folder_name,
                            Err(DriveError::StorageBusy { message }) => {
                                self.handle_storage_busy_retry(
                                    access_token,
                                    busy_attempt,
                                    message,
                                    false,
                                )
                                .await?;
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }
                let folder = created_folder.ok_or_else(|| {
                    DriveError::InvalidResponse(
                        "exhausted folder conflict names during KeepBoth".to_string(),
                    )
                })?;
                self.storage.upsert_remote_item(&folder, None)?;
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, folder.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&folder.id),
                    None,
                    None,
                )?;
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
                    server_item,
                    conflict_copy: folder,
                });
            }

            // Case B: Rename or Move name collision -> rename (and move if OP_MOVE) the
            // local item to `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`!
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
                && conflict.reason == CONFLICT_REASON_NAME_COLLISION
            {
                let local_id = op.item_id.as_deref().ok_or_else(|| {
                    DriveError::InvalidConfig("rename/move op missing item_id".to_string())
                })?;
                let original_name = op
                    .name
                    .clone()
                    .or_else(|| conflict.server_name.clone())
                    .or_else(|| {
                        Path::new(&conflict.local_path)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                    })
                    .ok_or_else(|| {
                        DriveError::InvalidConfig(
                            "cannot determine filename for rename/move KeepBoth".to_string(),
                        )
                    })?;

                let mut current_item = self
                    .client
                    .get_drive_item(access_token, local_id, self.config.show_hidden)
                    .await?
                    .ok_or_else(|| DriveError::ItemNotFound {
                        item_id: local_id.to_string(),
                    })?;

                let mut renamed: Option<RemoteDriveItem> = None;
                'rename_name: for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
                    let candidate =
                        format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
                    let idem = uuid::Uuid::new_v4().to_string();
                    for busy_attempt in 0..=self.config.max_storage_busy_retries {
                        match self
                            .client
                            .rename_drive_item(
                                access_token,
                                local_id,
                                &candidate,
                                current_item.write_etag.as_deref(),
                                Some(&idem),
                            )
                            .await
                        {
                            Ok(DriveMutationOutcome::Immediate(item)) => {
                                renamed = Some(item);
                                break 'rename_name;
                            }
                            Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                                let job = self.wait_for_drive_job(access_token, &job_id).await?;
                                if !job.is_succeeded() {
                                    return Err(DriveError::DriveJobFailed {
                                        job_id: job.id,
                                        status: job.status,
                                        last_error: job.last_error,
                                    });
                                }
                                if let Some(fresh) = self
                                    .client
                                    .get_drive_item(access_token, local_id, self.config.show_hidden)
                                    .await?
                                {
                                    renamed = Some(fresh);
                                    break 'rename_name;
                                }
                                break 'rename_name;
                            }
                            Err(DriveError::NameConflict { .. }) => continue 'rename_name,
                            Err(DriveError::StorageBusy { message }) => {
                                self.handle_storage_busy_retry(
                                    access_token,
                                    busy_attempt,
                                    message,
                                    false,
                                )
                                .await?;
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }
                let mut final_item = renamed.ok_or_else(|| {
                    DriveError::InvalidResponse(
                        "exhausted conflict names during rename/move KeepBoth".to_string(),
                    )
                })?;

                if op.op == OP_MOVE {
                    let mut expected = BTreeMap::new();
                    if let Some(etag) = final_item.write_etag.as_deref() {
                        expected.insert(local_id.to_string(), etag.to_string());
                    }
                    let idem = uuid::Uuid::new_v4().to_string();
                    for attempt in 0..=self.config.max_storage_busy_retries {
                        match self
                            .client
                            .move_drive_items(
                                access_token,
                                op.destination_parent_id.as_deref(),
                                &[local_id.to_string()],
                                &expected,
                                Some(&idem),
                            )
                            .await
                        {
                            Ok(DriveMutationOutcome::Immediate(resp)) => {
                                if let Some(moved) =
                                    resp.items.into_iter().find(|i| i.id == local_id)
                                {
                                    final_item = moved;
                                }
                                break;
                            }
                            Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                                let job = self.wait_for_drive_job(access_token, &job_id).await?;
                                if !job.is_succeeded() {
                                    return Err(DriveError::DriveJobFailed {
                                        job_id: job.id,
                                        status: job.status,
                                        last_error: job.last_error,
                                    });
                                }
                                if let Some(fresh) = self
                                    .client
                                    .get_drive_item(access_token, local_id, self.config.show_hidden)
                                    .await?
                                {
                                    final_item = fresh;
                                }
                                break;
                            }
                            Err(DriveError::StorageBusy { message }) => {
                                self.handle_storage_busy_retry(
                                    access_token,
                                    attempt,
                                    message,
                                    false,
                                )
                                .await?;
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }

                current_item = final_item;
                self.storage.upsert_remote_item(&current_item, None)?;
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    None,
                    Some(&current_item.id),
                    op.expected_write_etag.as_deref(),
                    current_item.write_etag.as_deref(),
                    true,
                    current_item.content_sha256.as_deref(),
                )?;
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
                    server_item,
                    conflict_copy: current_item,
                });
            }
        }

        // Case C: File content conflict (edit / create_file / edit-vs-remote-delete).
        // Fold any later queued content edits on this item so the newest local edit goes into
        // the conflict copy instead of later overwriting the restored server file!
        let mut superseded_edits: Vec<PendingChangeRecord> = Vec::new();
        let mut chosen_local_rel = conflict
            .local_copy_path
            .clone()
            .or_else(|| op_opt.as_ref().and_then(|o| o.payload_path.clone()));
        let mut chosen_local_sha = conflict.local_sha256.clone();

        if let Some(op) = op_opt.as_ref() {
            if let Some(iid) = op.item_id.as_deref() {
                let later = self.collect_following_queued_edits(iid, op.seq)?;
                if let Some(newest) = later.last() {
                    if let Some(new_rel) = newest.payload_path.clone() {
                        chosen_local_rel = Some(new_rel);
                        chosen_local_sha = newest.local_sha256.clone();
                        superseded_edits = later;
                    }
                }
            }
        }

        let local_rel = chosen_local_rel.ok_or_else(|| {
            DriveError::InvalidConfig(format!(
                "conflict {} has no staged local bytes for KeepBoth",
                conflict.id
            ))
        })?;
        let local_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&local_rel)?;
        let local_size = fs::metadata(&local_abs)
            .map_err(|source| DriveError::Io {
                path: local_abs.clone(),
                source,
            })?
            .len();

        let target_server_id = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(conflict.item_id.as_str());
        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            || is_local_temp_id(target_server_id)
        {
            None
        } else {
            self.client
                .get_drive_item(access_token, target_server_id, self.config.show_hidden)
                .await?
        };

        // 1. Restore the server's version at the original path locally.
        if let Some(server_item) = &live_server {
            self.storage.upsert_remote_item(server_item, None)?;
            self.content_store.on_remote_item_updated(server_item)?;
            self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                .await?;
        } else if !is_local_temp_id(&conflict.item_id) {
            self.content_store
                .on_remote_item_removed(&conflict.item_id)?;
            let _ = self.storage.delete_remote_item(&conflict.item_id, None);
        }

        // 2. Upload the User's local copy alongside it as
        //    `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`, falling back to the
        //    nearest surviving parent folder if the original parent was deleted remotely!
        let original_name = live_server
            .as_ref()
            .map(|i| i.name.clone())
            .or_else(|| conflict.server_name.clone())
            .or_else(|| op_opt.as_ref().and_then(|o| o.name.clone()))
            .or_else(|| {
                Path::new(&conflict.local_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
            })
            .ok_or_else(|| {
                DriveError::InvalidConfig("cannot determine filename for KeepBoth".to_string())
            })?;
        let preferred_parent = live_server
            .as_ref()
            .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
            .unwrap_or_else(|| {
                conflict
                    .server_parent_id
                    .clone()
                    .or_else(|| op_opt.as_ref().and_then(|o| o.parent_id.clone()))
            });
        let parent_id = self
            .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
            .await?;

        let mut uploaded_copy: Option<RemoteDriveItem> = None;
        for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
            let candidate_name =
                format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
            let synthetic_op = PendingChangeRecord {
                id: format!("kb_{}", uuid::Uuid::new_v4()),
                idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
                local_sha256: chosen_local_sha.clone(),
                ..Default::default()
            };
            // persist_tus_progress = false so large KeepBoth uploads NEVER write phantom
            // `kb_...` rows into pending_changes!
            match self
                .upload_staged_file(
                    access_token,
                    &synthetic_op,
                    parent_id.as_deref(),
                    &candidate_name,
                    &local_abs,
                    local_size,
                    UploadCollisionPolicy::FailIfExists,
                    None,
                    false,
                    false,
                )
                .await
            {
                Ok(UploadExecution::Committed { item, .. }) => {
                    uploaded_copy = Some(*item);
                    break;
                }
                Ok(UploadExecution::Partial { .. }) => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepBoth resolution".to_string(),
                    ));
                }
                Err(DriveError::NameConflict { .. }) => continue,
                Err(err) => return Err(err),
            }
        }

        let conflict_copy = uploaded_copy.ok_or_else(|| {
            DriveError::InvalidResponse(
                "exhausted conflict copy filename attempts during KeepBoth".to_string(),
            )
        })?;
        self.storage.upsert_remote_item(&conflict_copy, None)?;

        // 3. Complete held op + clean up any superseded post-conflict edits and artifacts.
        let orig_op_payload = op_opt.as_ref().and_then(|o| o.payload_path.clone());
        self.drop_superseded_edits(&superseded_edits, None)?;
        if let Some(op) = op_opt {
            if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, conflict_copy.id.as_str()));
                let rebased_sha = server_item.content_sha256.as_deref().or_else(|| {
                    (conflict.server_write_etag == server_item.write_etag)
                        .then_some(conflict.server_content_sha256.as_deref())
                        .flatten()
                });
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                    true,
                    rebased_sha,
                )?;
            } else {
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    Some((conflict.item_id.as_str(), conflict_copy.id.as_str())),
                    Some(&conflict_copy.id),
                    None,
                    conflict_copy.write_etag.as_deref(),
                    true,
                    conflict_copy
                        .content_sha256
                        .as_deref()
                        .or(chosen_local_sha.as_deref()),
                )?;
            }
        }
        self.cleanup_conflict_artifacts(conflict)?;
        let _ = self.remove_durable_rel_file(&local_rel);
        if let Some(orig_rel) = orig_op_payload.as_deref() {
            if orig_rel != local_rel {
                let _ = self.remove_durable_rel_file(orig_rel);
            }
        }

        Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
            server_item: live_server,
            conflict_copy,
        })
    }

    fn drop_superseded_edits(
        &self,
        edits: &[PendingChangeRecord],
        keep_payload_rel: Option<&str>,
    ) -> Result<()> {
        for ed in edits {
            if let Some(rel) = ed.payload_path.as_deref() {
                if Some(rel) != keep_payload_rel {
                    let _ = self.remove_durable_rel_file(rel);
                }
            }
            let _ = self.storage.delete_pending_change(&ed.id)?;
        }
        Ok(())
    }

    async fn restore_server_bytes_to_offline_if_marked(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        server_item: &RemoteDriveItem,
    ) -> Result<()> {
        let marks = self.storage.list_available_offline_marks()?;
        let has_mark = marks.iter().any(|m| m.item_id == server_item.id)
            || self.local_content.has_offline_bytes(&server_item.id)?;
        if !has_mark {
            return Ok(());
        }

        // Reuse the staged conflict copy ONLY when its item ID, write_etag, and content_sha256
        // still match the live server item; otherwise stream fresh live bytes from the server!
        let held_matches_live = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(&conflict.item_id)
            == server_item.id
            && conflict.server_write_etag.is_some()
            && conflict.server_write_etag == server_item.write_etag
            && match (
                server_item.content_sha256.as_deref(),
                conflict.server_content_sha256.as_deref(),
            ) {
                (Some(live_sha), Some(held_sha)) => live_sha.eq_ignore_ascii_case(held_sha),
                (None, _) => true,
                (Some(_), None) => false,
            };

        if held_matches_live {
            if let Some(rel) = conflict.server_copy_path.as_deref() {
                if let Ok(abs) = self.storage.paths().resolve_durable_relative_path(rel) {
                    if abs.is_file() {
                        return self.sync_offline_copy_after_upload(server_item, &abs);
                    }
                }
            }
        }

        let (tmp_path, tmp_file) = self
            .local_content
            .create_offline_temp_file(&server_item.id)?;
        let mut writer = BufWriter::new(tmp_file);
        let dl_meta = match self
            .client
            .download_item_to_writer(
                access_token,
                &server_item.id,
                None,
                self.config.show_hidden,
                &mut writer,
                &tmp_path,
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                drop(writer);
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        };
        let file = writer.into_inner().map_err(|e| DriveError::Io {
            path: tmp_path.clone(),
            source: e.into_error(),
        })?;
        file.sync_all().map_err(|source| DriveError::Io {
            path: tmp_path.clone(),
            source,
        })?;
        drop(file);
        self.local_content
            .commit_offline_temp_file(&server_item.id, &tmp_path)?;

        let sha = server_item
            .content_sha256
            .clone()
            .unwrap_or(dl_meta.sha256_hex);
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: server_item.id.clone(),
            size_bytes: dl_meta.bytes_written,
            write_etag: server_item.write_etag.clone(),
            content_sha256: Some(sha.clone()),
            modified_at: server_item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &server_item.id,
            server_item.write_etag.as_deref(),
            Some(sha.as_str()),
        )?;
        Ok(())
    }

    /// Streams `src_abs` directly into durable `offline/<item_id>` with O(1) memory,
    /// computing SHA-256 incrementally.
    fn sync_offline_copy_after_upload(&self, item: &RemoteDriveItem, src_abs: &Path) -> Result<()> {
        let marks = self.storage.list_available_offline_marks()?;
        let has_mark = marks.iter().any(|m| m.item_id == item.id)
            || self.local_content.has_offline_bytes(&item.id)?;
        if !has_mark {
            return Ok(());
        }

        let (tmp_path, tmp_file) = self.local_content.create_offline_temp_file(&item.id)?;
        let copy_res = (|| -> Result<(u64, String)> {
            let src = File::open(src_abs).map_err(|source| DriveError::Io {
                path: src_abs.to_path_buf(),
                source,
            })?;
            let mut reader = BufReader::new(src);
            let mut writer = BufWriter::new(tmp_file);
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            let mut total = 0u64;
            loop {
                let n = reader.read(&mut buf).map_err(|source| DriveError::Io {
                    path: src_abs.to_path_buf(),
                    source,
                })?;
                if n == 0 {
                    break;
                }
                writer
                    .write_all(&buf[..n])
                    .map_err(|source| DriveError::Io {
                        path: tmp_path.clone(),
                        source,
                    })?;
                hasher.update(&buf[..n]);
                total = total.saturating_add(n as u64);
            }
            let file = writer.into_inner().map_err(|e| DriveError::Io {
                path: tmp_path.clone(),
                source: e.into_error(),
            })?;
            file.sync_all().map_err(|source| DriveError::Io {
                path: tmp_path.clone(),
                source,
            })?;
            let digest = hasher.finalize();
            let mut hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write as _;
                let _ = write!(&mut hex, "{b:02x}");
            }
            Ok((total, hex))
        })();

        let (bytes_written, sha) = match copy_res {
            Ok(v) => v,
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        };

        self.local_content
            .commit_offline_temp_file(&item.id, &tmp_path)?;
        let final_sha = item.content_sha256.clone().unwrap_or(sha);
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: item.id.clone(),
            size_bytes: bytes_written,
            write_etag: item.write_etag.clone(),
            content_sha256: Some(final_sha.clone()),
            modified_at: item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &item.id,
            item.write_etag.as_deref(),
            Some(final_sha.as_str()),
        )?;
        Ok(())
    }

    async fn download_server_conflict_copy_or_check(
        &self,
        access_token: &str,
        server_item_id: &str,
        conflict_id: &str,
    ) -> Result<(String, String)> {
        ensure_private_dir(&self.storage.paths().conflicts_dir)?;
        let file_name = format!("{conflict_id}.bin");
        let target = self.storage.paths().conflict_file_path(&file_name)?;
        let tmp = self
            .storage
            .paths()
            .conflicts_dir
            .join(format!(".{conflict_id}.{}.tmp", uuid::Uuid::new_v4()));

        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp).map_err(|source| DriveError::Io {
            path: tmp.clone(),
            source,
        })?;

        let meta = match self
            .client
            .download_item_to_writer(
                access_token,
                server_item_id,
                None,
                self.config.show_hidden,
                &mut file,
                &tmp,
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err(err);
            }
        };

        if let Err(source) = file.sync_all() {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }
        drop(file);

        set_file_readonly(&tmp)?;
        fs::rename(&tmp, &target).map_err(|source| {
            let _ = make_writable_and_remove(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        sync_dir(&self.storage.paths().conflicts_dir)?;

        Ok((format!("conflicts/{file_name}"), meta.sha256_hex))
    }

    async fn find_remote_item_at_path_online(
        &self,
        access_token: &str,
        rel_path: &str,
    ) -> Result<Option<RemoteDriveItem>> {
        let normalized = rel_path.trim().trim_matches('/');
        let normalized_lower = normalized.to_lowercase();
        if let Some(cached) = self.storage.get_remote_item_by_path(normalized)? {
            if let Some(live) = self
                .client
                .get_drive_item(access_token, &cached.id, self.config.show_hidden)
                .await?
            {
                self.storage.upsert_remote_item(&live, None)?;
                // Verify the live item is STILL at the colliding path (not renamed/moved away)!
                if live.path.trim_matches('/').to_lowercase() == normalized_lower {
                    return Ok(Some(live));
                }
            }
        }

        let mut cursor: Option<String> = None;
        loop {
            let page = self
                .client
                .list_drive_items_recursive(
                    access_token,
                    cursor.as_deref(),
                    Some(500),
                    self.config.show_hidden,
                )
                .await?;
            for item in &page.items {
                if item.path.trim_matches('/').to_lowercase() == normalized_lower {
                    self.storage.upsert_remote_item(item, None)?;
                    return Ok(Some(item.clone()));
                }
            }
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        Ok(None)
    }

    fn discard_all_ops_for_item(&self, item_id: &str) -> Result<()> {
        let ops = self.storage.list_pending_changes()?;
        for op in ops {
            if op.item_id.as_deref() == Some(item_id) {
                if let Some(rel) = op.payload_path.as_deref() {
                    let _ = self.remove_durable_rel_file(rel);
                }
                let _ = self.storage.delete_pending_change(&op.id)?;
            }
        }
        Ok(())
    }

    fn cleanup_conflict_artifacts(&self, conflict: &ConflictRecord) -> Result<()> {
        if let Some(rel) = conflict.server_copy_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        self.storage.delete_conflict(&conflict.id)?;
        Ok(())
    }

    /// Writes staged bytes to a brand-new unique file inside `staged/` (`0600`, fsynced,
    /// directory-fsynced) so concurrent uploads or mid-coalesce crashes can never overwrite
    /// an active payload or leave new bytes paired with an old SHA-256.
    fn stage_payload_bytes(&self, op_id: &str, bytes: &[u8]) -> Result<(String, String)> {
        ensure_private_dir(&self.storage.paths().staged_dir)?;
        let nonce = uuid::Uuid::new_v4().simple();
        let file_name = format!("{op_id}.{nonce}.bin");
        let target = self.storage.paths().staged_file_path(&file_name)?;
        let tmp = self
            .storage
            .paths()
            .staged_dir
            .join(format!(".{op_id}.{nonce}.tmp"));

        let write_res = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(source) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }
        fs::rename(&tmp, &target).map_err(|source| {
            let _ = fs::remove_file(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        sync_dir(&self.storage.paths().staged_dir)?;
        Ok((format!("staged/{file_name}"), sha256_bytes_hex(bytes)))
    }

    fn read_durable_rel_file(&self, rel: &str) -> Result<Vec<u8>> {
        let abs = self.storage.paths().resolve_durable_relative_path(rel)?;
        fs::read(&abs).map_err(|source| DriveError::Io { path: abs, source })
    }

    fn remove_durable_rel_file(&self, rel: &str) -> Result<()> {
        let abs = self.storage.paths().resolve_durable_relative_path(rel)?;
        make_writable_and_remove(&abs)
    }

    fn compute_child_path(&self, parent_id: Option<&str>, name: &str) -> Result<String> {
        let Some(pid) = parent_id.filter(|s| !s.is_empty()) else {
            return Ok(name.to_string());
        };
        if let Some(parent) = self.storage.get_remote_item(pid)? {
            let base = parent.path.trim_matches('/');
            return Ok(if base.is_empty() {
                name.to_string()
            } else {
                format!("{base}/{name}")
            });
        }
        let ops = self.storage.list_pending_changes()?;
        if let Some(parent_op) = ops
            .iter()
            .rev()
            .find(|op| op.item_id.as_deref() == Some(pid))
        {
            if let Some(base) = parent_op.local_path.as_deref() {
                let trimmed = base.trim_matches('/');
                return Ok(if trimmed.is_empty() {
                    name.to_string()
                } else {
                    format!("{trimmed}/{name}")
                });
            }
        }
        Ok(name.to_string())
    }

    fn resolve_item_context(
        &self,
        item_id: &str,
        all_ops: &[PendingChangeRecord],
    ) -> Result<ItemContext> {
        let remote = self.storage.get_remote_item(item_id)?;
        let mut parent_id = remote
            .as_ref()
            .and_then(|r| normalize_optional_id(Some(r.parent_id.as_str())));
        let mut name = remote.as_ref().map(|r| r.name.clone());
        let mut local_path = remote.as_ref().map(|r| r.path.clone());
        let mut expected_etag = remote.as_ref().and_then(|r| r.write_etag.clone());
        let mut base_content_sha256 = remote
            .as_ref()
            .and_then(|r| normalize_sha256(r.content_sha256.as_deref()));

        if expected_etag.is_none() || base_content_sha256.is_none() {
            if let Some(off) = self.storage.get_offline_file(item_id)? {
                let etag_matches = expected_etag.is_none() || off.write_etag == expected_etag;
                if expected_etag.is_none() {
                    expected_etag = off.write_etag;
                }
                if base_content_sha256.is_none() && etag_matches {
                    base_content_sha256 = normalize_sha256(off.content_sha256.as_deref());
                }
            }
        }

        for op in all_ops {
            if op.item_id.as_deref() != Some(item_id) {
                continue;
            }
            match op.op.as_str() {
                OP_CREATE_FILE => {
                    parent_id = op.parent_id.clone();
                    name = op.name.clone();
                    local_path = op.local_path.clone();
                    expected_etag = None;
                    base_content_sha256 = normalize_sha256(op.local_sha256.as_deref());
                }
                OP_CREATE_FOLDER => {
                    parent_id = op.parent_id.clone();
                    name = op.name.clone();
                    local_path = op.local_path.clone();
                    expected_etag = None;
                    base_content_sha256 = None;
                }
                OP_EDIT => {
                    base_content_sha256 = normalize_sha256(op.local_sha256.as_deref());
                }
                OP_RENAME => {
                    name = op.name.clone();
                    if op.local_path.is_some() {
                        local_path = op.local_path.clone();
                    }
                }
                OP_MOVE => {
                    parent_id = op.destination_parent_id.clone();
                    if op.local_path.is_some() {
                        local_path = op.local_path.clone();
                    }
                }
                _ => {}
            }
        }

        Ok(ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
            base_content_sha256,
        })
    }

    fn is_item_folder(&self, item_id: &str, all_ops: &[PendingChangeRecord]) -> Result<bool> {
        if let Some(remote) = self.storage.get_remote_item(item_id)? {
            return Ok(remote.kind == "folder");
        }
        Ok(all_ops
            .iter()
            .any(|op| op.item_id.as_deref() == Some(item_id) && op.op == OP_CREATE_FOLDER))
    }

    fn find_existing_file_in_parent(
        &self,
        parent_id: Option<&str>,
        target_name: &str,
        exclude_item_id: Option<&str>,
        all_ops: &[PendingChangeRecord],
    ) -> Result<Option<String>> {
        let parent_key = parent_id.unwrap_or("");
        let target_lower = target_name.to_lowercase();
        for child in self.storage.list_remote_children(parent_key)? {
            if child.kind == "file"
                && Some(child.id.as_str()) != exclude_item_id
                && child.name.to_lowercase() == target_lower
            {
                let moved_or_trashed = all_ops.iter().any(|op| {
                    op.item_id.as_deref() == Some(child.id.as_str())
                        && matches!(op.op.as_str(), OP_RENAME | OP_MOVE | OP_TRASH)
                });
                if !moved_or_trashed {
                    return Ok(Some(child.id));
                }
            }
        }

        for op in all_ops {
            if op.op == OP_CREATE_FILE
                && op.item_id.as_deref() != exclude_item_id
                && op.parent_id.as_deref().unwrap_or("") == parent_key
                && op
                    .name
                    .as_deref()
                    .is_some_and(|n| n.to_lowercase() == target_lower)
            {
                return Ok(op.item_id.clone());
            }
        }
        Ok(None)
    }
}

struct ItemContext {
    parent_id: Option<String>,
    name: Option<String>,
    local_path: Option<String>,
    expected_etag: Option<String>,
    base_content_sha256: Option<String>,
}

enum EditConflictDecision {
    Outcome(ReplayStepOutcome),
    Recovered(PendingChangeRecord),
}

enum MetadataVersionConflictDecision {
    Recovered(PendingChangeRecord),
    Held(ConflictRecord),
}

enum UploadExecution {
    Committed {
        item: Box<RemoteDriveItem>,
        committed_etag: Option<String>,
        used_tus: bool,
    },
    Partial {
        tus_upload_id: String,
        offset: u64,
        total_bytes: u64,
    },
}

fn collect_pending_subtree_ids(root_id: &str, ops: &[PendingChangeRecord]) -> BTreeSet<String> {
    let mut subtree = BTreeSet::new();
    subtree.insert(root_id.to_string());
    loop {
        let mut added = false;
        for op in ops {
            let under_parent = op
                .parent_id
                .as_deref()
                .is_some_and(|pid| subtree.contains(pid))
                || op
                    .destination_parent_id
                    .as_deref()
                    .is_some_and(|dpid| subtree.contains(dpid));
            if under_parent {
                if let Some(id) = op.item_id.as_deref() {
                    if subtree.insert(id.to_string()) {
                        added = true;
                    }
                }
            }
        }
        if !added {
            break;
        }
    }
    subtree
}

fn has_ancestor(node: &str, candidate_ancestor: &str, parent_map: &BTreeMap<&str, &str>) -> bool {
    let mut cur = parent_map.get(node).copied();
    let mut seen = BTreeSet::new();
    while let Some(p) = cur {
        if p == candidate_ancestor {
            return true;
        }
        if !seen.insert(p) {
            break;
        }
        cur = parent_map.get(p).copied();
    }
    false
}

/// Pure causal dependency scheduler: selects the earliest runnable `PendingChangeRecord`
/// while guaranteeing that:
/// - a paused conflict, Trash-impact hold, or failure on one item or subtree NEVER blocks
///   independent subtrees;
/// - folder `OP_TRASH` waits for every earlier pending op or conflict inside that folder
///   (including items being moved out of the folder!);
/// - blocked renames/moves reserve BOTH their old path/name and their target path/name so
///   later creates at the old name cannot jump ahead and hit false collisions.
pub fn select_next_runnable_op(
    ops: &[PendingChangeRecord],
    conflicts: &[ConflictRecord],
    remote_items: &[RemoteDriveItem],
) -> Option<PendingChangeRecord> {
    select_next_runnable_op_excluding(ops, conflicts, remote_items, &BTreeSet::new())
}

fn select_next_runnable_op_excluding(
    ops: &[PendingChangeRecord],
    conflicts: &[ConflictRecord],
    remote_items: &[RemoteDriveItem],
    skipped_op_ids: &BTreeSet<String>,
) -> Option<PendingChangeRecord> {
    let mut conflicted_items: BTreeSet<&str> = BTreeSet::new();
    for c in conflicts {
        conflicted_items.insert(c.item_id.as_str());
        if let Some(sid) = c.server_item_id.as_deref().filter(|s| !s.is_empty()) {
            conflicted_items.insert(sid);
        }
    }
    let existing_op_ids: BTreeSet<&str> = ops.iter().map(|o| o.id.as_str()).collect();

    let remote_by_id: BTreeMap<&str, &RemoteDriveItem> =
        remote_items.iter().map(|i| (i.id.as_str(), i)).collect();

    let mut parent_map: BTreeMap<&str, &str> = BTreeMap::new();
    for item in remote_items {
        if !item.parent_id.is_empty() {
            parent_map.insert(item.id.as_str(), item.parent_id.as_str());
        }
    }
    for op in ops {
        if let Some(id) = op.item_id.as_deref() {
            if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
                parent_map.entry(id).or_insert(pid);
            }
        }
    }

    let mut pending_items_before: BTreeSet<&str> = BTreeSet::new();
    let mut earlier_ops: Vec<&PendingChangeRecord> = Vec::new();
    let mut pending_paths_before: BTreeSet<String> = BTreeSet::new();
    let mut pending_parents_names_before: BTreeSet<(String, String)> = BTreeSet::new();

    for op in ops {
        let runnable_state = matches!(
            op.state.as_str(),
            STATE_QUEUED | STATE_IN_PROGRESS | STATE_WAITING_JOB
        ) && !skipped_op_ids.contains(op.id.as_str());
        let mut blocked = !runnable_state;

        if !blocked
            && op
                .depends_on
                .iter()
                .any(|dep| existing_op_ids.contains(dep.as_str()))
        {
            blocked = true;
        }

        if !blocked {
            let mut touched_ids: Vec<&str> = Vec::new();
            if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
                touched_ids.push(id);
            }
            if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
                touched_ids.push(pid);
            }
            if let Some(dpid) = op
                .destination_parent_id
                .as_deref()
                .filter(|s| !s.is_empty())
            {
                touched_ids.push(dpid);
            }

            'outer: for start_id in touched_ids {
                if is_local_temp_id(start_id) {
                    let is_own_creator = op.item_id.as_deref() == Some(start_id)
                        && matches!(op.op.as_str(), OP_CREATE_FOLDER | OP_CREATE_FILE);
                    if !is_own_creator {
                        blocked = true;
                        break 'outer;
                    }
                }

                let mut cur = Some(start_id);
                let mut seen = BTreeSet::new();
                while let Some(node) = cur {
                    if !seen.insert(node) {
                        break;
                    }
                    if conflicted_items.contains(node) || pending_items_before.contains(node) {
                        blocked = true;
                        break 'outer;
                    }
                    cur = parent_map.get(node).copied();
                }
            }
        }

        // Folder trash MUST wait for every earlier op or unresolved conflict touching ANY
        // descendant currently or formerly inside that folder (e.g. a blocked move out of F)!
        if !blocked && op.op == OP_TRASH {
            if let Some(trash_id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
                let trash_prefix = op
                    .local_path
                    .as_deref()
                    .or_else(|| remote_by_id.get(trash_id).map(|r| r.path.as_str()))
                    .map(|p| format!("{}/", p.trim_matches('/').to_lowercase()));

                for prev in &earlier_ops {
                    let prev_touches_descendant = prev
                        .item_id
                        .as_deref()
                        .is_some_and(|id| has_ancestor(id, trash_id, &parent_map))
                        || prev.parent_id.as_deref() == Some(trash_id)
                        || prev
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| has_ancestor(pid, trash_id, &parent_map))
                        || prev.destination_parent_id.as_deref() == Some(trash_id)
                        || prev
                            .destination_parent_id
                            .as_deref()
                            .is_some_and(|dpid| has_ancestor(dpid, trash_id, &parent_map))
                        || trash_prefix.as_deref().is_some_and(|pfx| {
                            prev.local_path.as_deref().is_some_and(|lp| {
                                lp.trim_matches('/').to_lowercase().starts_with(pfx)
                            })
                        });
                    if prev_touches_descendant {
                        blocked = true;
                        break;
                    }
                }
                if !blocked {
                    for c in conflicts {
                        let conflict_under_folder = has_ancestor(&c.item_id, trash_id, &parent_map)
                            || c.server_parent_id.as_deref() == Some(trash_id)
                            || trash_prefix.as_deref().is_some_and(|pfx| {
                                c.local_path
                                    .trim_matches('/')
                                    .to_lowercase()
                                    .starts_with(pfx)
                            });
                        if conflict_under_folder {
                            blocked = true;
                            break;
                        }
                    }
                }
            }
        }

        if !blocked {
            if let Some(lp) = op.local_path.as_deref() {
                if pending_paths_before.contains(&lp.to_lowercase()) {
                    blocked = true;
                }
            }
            if !blocked {
                if let Some(name) = op.name.as_deref() {
                    let parent_key = op
                        .destination_parent_id
                        .as_deref()
                        .or(op.parent_id.as_deref())
                        .unwrap_or("")
                        .to_string();
                    if pending_parents_names_before.contains(&(parent_key, name.to_lowercase())) {
                        blocked = true;
                    }
                }
            }
        }

        if !blocked {
            return Some(op.clone());
        }

        // Record this earlier op so later ops depending on its item, target path/name,
        // OR old path/name (for blocked renames/moves/trashes!) wait cleanly.
        earlier_ops.push(op);
        if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
            pending_items_before.insert(id);
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE | OP_TRASH) {
                if let Some(remote) = remote_by_id.get(id) {
                    if !remote.path.is_empty() {
                        pending_paths_before.insert(remote.path.to_lowercase());
                    }
                    pending_parents_names_before
                        .insert((remote.parent_id.clone(), remote.name.to_lowercase()));
                }
            }
        }
        if let Some(lp) = op.local_path.as_deref().filter(|s| !s.is_empty()) {
            pending_paths_before.insert(lp.to_lowercase());
        }
        if let Some(name) = op.name.as_deref().filter(|s| !s.is_empty()) {
            let parent_key = op
                .destination_parent_id
                .as_deref()
                .or(op.parent_id.as_deref())
                .unwrap_or("")
                .to_string();
            pending_parents_names_before.insert((parent_key, name.to_lowercase()));
        }
    }

    None
}

/// Formats the conflict sibling filename used by **Keep both** (ADR-0039):
/// `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` (with UTF-8-safe 255-byte
/// bounding and optional collision attempt suffix ` (2)`, ` (3)`, ...).
pub fn format_conflict_copy_name(
    original_name: &str,
    device_name: Option<&str>,
    date_yyyy_mm_dd: &str,
    attempt: usize,
) -> String {
    let device = sanitize_conflict_device_name(device_name);
    let suffix = if attempt == 0 {
        format!(" (Conflict from {device} {date_yyyy_mm_dd})")
    } else {
        format!(
            " (Conflict from {device} {date_yyyy_mm_dd}) ({})",
            attempt + 1
        )
    };

    let (stem, ext) = split_filename_extension(original_name);
    let ext = if ext.len() + suffix.len() >= 255 {
        ""
    } else {
        ext
    };
    let stem = if ext.is_empty() { original_name } else { stem };
    let max_stem = 255usize.saturating_sub(suffix.len() + ext.len());
    let truncated_stem = truncate_utf8_bytes(stem, max_stem);
    format!("{truncated_stem}{suffix}{ext}")
}

fn sanitize_conflict_device_name(raw: Option<&str>) -> String {
    let input = raw.unwrap_or("").trim();
    let mut out = String::new();
    let mut prev_space = false;
    for ch in input.chars() {
        let safe = if ch.is_control()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        {
            ' '
        } else {
            ch
        };
        if safe.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(safe);
            prev_space = false;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "This device".to_string()
    } else {
        trimmed.to_string()
    }
}

fn split_filename_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < name.len() => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    &s[..idx]
}

/// Converts a Unix timestamp (seconds since 1970-01-01T00:00:00Z) to UTC `YYYY-MM-DD`
/// using Howard Hinnant's exact civil-from-days algorithm.
pub fn format_unix_date_utc(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}")
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|[+-]HH:MM)`) into Unix seconds.
/// Never panics on malformed or non-ASCII inputs.
pub fn parse_rfc3339_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if !s.is_ascii() || s.len() < 20 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = s.get(19..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = after_dot.get(frac_len..)?;
    }

    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        if rest.as_bytes().get(3) != Some(&b':') {
            return None;
        }
        let oh: i64 = rest.get(1..3)?.parse().ok()?;
        let om: i64 = rest.get(4..6)?.parse().ok()?;
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    Some(secs)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn validate_item_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err(DriveError::InvalidConfig(format!(
            "invalid Drive item name: {name:?}"
        )));
    }
    Ok(trimmed.to_string())
}

fn normalize_optional_id(id: Option<&str>) -> Option<String> {
    id.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn normalize_sha256(raw: Option<&str>) -> Option<String> {
    raw.map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

fn is_usable_write_etag(etag: Option<&str>) -> Option<&str> {
    let trimmed = etag?.trim();
    if trimmed.is_empty() || trimmed.starts_with("W/") || trimmed.starts_with("w/") {
        return None;
    }
    Some(trimmed)
}

fn new_op_id() -> String {
    format!("pch_{}", uuid::Uuid::new_v4().simple())
}

fn new_local_temp_id() -> String {
    format!("{LOCAL_TEMP_ID_PREFIX}{}", uuid::Uuid::new_v4().simple())
}

fn new_conflict_id() -> String {
    format!("cnf_{}", uuid::Uuid::new_v4().simple())
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut f = File::open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn read_file_slice(path: &Path, offset: u64, len: usize) -> Result<Vec<u8>> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut f = File::open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    let mut buf = vec![0u8; len];
    f.read_exact(&mut buf).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(buf)
}

fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        let f = fs::File::open(dir).map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        f.sync_all().map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

fn set_file_readonly(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o444)).map_err(|source| {
            DriveError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = fs::metadata(path)
            .map_err(|source| DriveError::Io {
                path: path.to_path_buf(),
                source,
            })?
            .permissions();
        perms.set_readonly(true);
        fs::set_permissions(path, perms).map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    }
    Ok(())
}

fn make_writable_and_remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if !meta.is_dir() {
                    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
                }
            }
            #[cfg(not(unix))]
            {
                if !meta.is_dir() {
                    let mut perms = meta.permissions();
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(path, perms);
                }
            }
            fs::remove_file(path).map_err(|source| DriveError::Io {
                path: path.to_path_buf(),
                source,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(DriveError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
    use crate::storage::StorageRoots;

    struct FixedClock(i64);
    impl Clock for FixedClock {
        fn now_unix_secs(&self) -> i64 {
            self.0
        }
    }

    fn make_engine(base_url: &str, now_secs: i64) -> (tempfile::TempDir, OfflineWriteEngine) {
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let client = DriveHttpClient::new(
            DriveClientConfig::new(url)
                .with_device(DeviceMetadata::current("ThinkPad-X1", "0.1.0-test")),
        )
        .unwrap();
        let engine = OfflineWriteEngine::with_clock(
            client,
            storage,
            content_store,
            ReplayConfig::default(),
            Arc::new(FixedClock(now_secs)),
        );
        (tmp, engine)
    }

    fn sample_file(
        id: &str,
        parent_id: &str,
        name: &str,
        path: &str,
        etag: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: "file".to_string(),
            size_bytes: 5,
            modified_at: Some("2026-12-22T10:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: Some("text/plain".to_string()),
            write_etag: Some(etag.to_string()),
            content_sha256: Some(sha256_bytes_hex(b"hello")),
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    fn sample_folder(id: &str, parent_id: &str, name: &str, path: &str) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: "folder".to_string(),
            size_bytes: 0,
            modified_at: None,
            path: path.to_string(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    #[test]
    fn conflict_copy_name_formats_extensions_dotfiles_devices_dates_and_non_ascii_timestamps() {
        assert_eq!(format_unix_date_utc(1_797_984_000), "2026-12-23");
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T00:00:00Z"),
            Some(1_797_984_000)
        );
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T02:00:00.500+02:00"),
            Some(1_797_984_000)
        );
        // Non-ASCII malformed timestamp must return None, never panic!
        assert_eq!(parse_rfc3339_unix_secs("🔥🔥🔥-12-23T00:00:00Z"), None);

        assert_eq!(
            format_conflict_copy_name("budget.xlsx", Some("ThinkPad X1"), "2026-12-23", 0),
            "budget (Conflict from ThinkPad X1 2026-12-23).xlsx"
        );
        assert_eq!(
            format_conflict_copy_name("budget.xlsx", Some("ThinkPad/X1:Home"), "2026-12-23", 1),
            "budget (Conflict from ThinkPad X1 Home 2026-12-23) (2).xlsx"
        );
        assert_eq!(
            format_conflict_copy_name("Makefile", Some("Laptop"), "2026-12-23", 0),
            "Makefile (Conflict from Laptop 2026-12-23)"
        );
        assert_eq!(
            format_conflict_copy_name(".env", Some("Laptop"), "2026-12-23", 0),
            ".env (Conflict from Laptop 2026-12-23)"
        );
        assert_eq!(
            format_conflict_copy_name(".eslintrc.json", Some("Laptop"), "2026-12-23", 0),
            ".eslintrc (Conflict from Laptop 2026-12-23).json"
        );
        // Absent, empty, whitespace-only, or sanitizing-to-empty device names must fall back to "This device".
        for absent_or_empty in [None, Some(""), Some("   "), Some("/\\:*?\"<>|\t\n")] {
            assert_eq!(
                format_conflict_copy_name("budget.xlsx", absent_or_empty, "2026-12-23", 0),
                "budget (Conflict from This device 2026-12-23).xlsx"
            );
        }
    }

    #[test]
    fn atomic_temp_write_and_rename_coalesces_into_in_place_edit_preserving_item_id() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file(
                    "itm_shared_doc",
                    "",
                    "notes.md",
                    "notes.md",
                    "\"etag-orig\"",
                )],
                10,
            )
            .unwrap();

        let temp_op = engine
            .queue_create_file(None, ".notes.md.tmp.999", b"updated via atomic save")
            .unwrap();
        let temp_id = temp_op.item_id.clone().unwrap();
        let coalesced = engine.queue_rename(&temp_id, "notes.md").unwrap();

        assert_eq!(coalesced.op, OP_EDIT);
        assert_eq!(coalesced.item_id.as_deref(), Some("itm_shared_doc"));
        assert_eq!(
            coalesced.expected_write_etag.as_deref(),
            Some("\"etag-orig\"")
        );
        assert_eq!(
            coalesced.local_sha256.as_deref(),
            Some(sha256_bytes_hex(b"updated via atomic save").as_str())
        );

        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, coalesced.id);
    }

    #[test]
    fn edit_saved_during_in_progress_upload_appends_new_op_with_unique_staged_file() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_1", "", "doc.md", "doc.md", "\"etag-1\"")],
                1,
            )
            .unwrap();

        let mut op1 = engine.queue_edit_file("itm_1", b"v2-uploading").unwrap();
        // Simulate replay marking op1 in_progress.
        op1.state = STATE_IN_PROGRESS.to_string();
        engine.storage().upsert_pending_change(&op1).unwrap();

        // User saves again while op1 is uploading -> MUST create a distinct op2 + unique file!
        let op2 = engine
            .queue_edit_file("itm_1", b"v3-saved-mid-upload")
            .unwrap();
        assert_ne!(op1.id, op2.id);
        assert_ne!(op1.payload_path, op2.payload_path);
        assert_eq!(op2.state, STATE_QUEUED);

        let all = engine.storage().list_pending_changes().unwrap();
        assert_eq!(all.len(), 2);
        // Completing op1 chains new etag into op2 and preserves op2's staged file!
        engine
            .storage()
            .complete_pending_change_and_chain(
                &op1.id,
                None,
                Some("itm_1"),
                Some("\"etag-1\""),
                Some("\"etag-2\""),
            )
            .unwrap();
        let op2_after = engine
            .storage()
            .get_pending_change(&op2.id)
            .unwrap()
            .unwrap();
        assert_eq!(op2_after.expected_write_etag.as_deref(), Some("\"etag-2\""));
        let p2 = engine
            .storage()
            .paths()
            .resolve_durable_relative_path(op2_after.payload_path.as_deref().unwrap())
            .unwrap();
        assert_eq!(fs::read(p2).unwrap(), b"v3-saved-mid-upload");
    }

    #[test]
    fn causal_scheduler_blocks_folder_trash_on_descendant_work_and_reserves_old_rename_path() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_f", "", "F", "F"),
                    sample_folder("fld_g", "", "G", "G"),
                    sample_file("itm_a", "fld_f", "a.md", "F/a.md", "\"etag-a\""),
                ],
                1,
            )
            .unwrap();

        // Conflict on F/a.md, then User moves F/a.md -> G, then trashes F, plus creates G/ok.md.
        let mut edit_a = engine.queue_edit_file("itm_a", b"edit").unwrap();
        edit_a.state = STATE_CONFLICT.to_string();
        engine.storage().upsert_pending_change(&edit_a).unwrap();
        engine
            .storage()
            .upsert_conflict(&ConflictRecord {
                id: "cnf_a".to_string(),
                item_id: "itm_a".to_string(),
                local_path: "F/a.md".to_string(),
                reason: CONFLICT_REASON_VERSION.to_string(),
                created_at: 10,
                pending_change_id: Some(edit_a.id.clone()),
                ..Default::default()
            })
            .unwrap();

        let _move_a = engine.queue_move("itm_a", Some("fld_g")).unwrap();
        let _trash_f = engine.queue_trash("fld_f").unwrap().unwrap();
        let indep_g = engine
            .queue_create_file(Some("fld_g"), "ok.md", b"independent")
            .unwrap();

        // trash F MUST stay blocked behind F/a.md's conflict & move, while G/ok.md runs!
        let next = engine.next_runnable_op().unwrap().unwrap();
        assert_eq!(next.id, indep_g.id);

        // Also test old-path reservation on blocked rename:
        // Rename itm_r (foo.txt -> bar.txt) is paused; creating a new foo.txt must wait!
        let (_tmp2, engine2) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine2
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_r", "", "foo.txt", "foo.txt", "\"etag-r\"")],
                1,
            )
            .unwrap();
        let mut ren = engine2.queue_rename("itm_r", "bar.txt").unwrap();
        ren.state = STATE_CONFLICT.to_string();
        engine2.storage().upsert_pending_change(&ren).unwrap();
        let _create_foo = engine2
            .queue_create_file(None, "foo.txt", b"new foo")
            .unwrap();
        assert!(
            engine2.next_runnable_op().unwrap().is_none(),
            "create at old name of blocked rename MUST wait"
        );
    }

    #[test]
    fn queueing_with_stale_temp_id_resolves_to_mapped_server_id_and_unsent_folder_trash_cancels_subtree(
    ) {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        let fld = engine.queue_create_folder(None, "LocalDir").unwrap();
        let temp_fld = fld.item_id.clone().unwrap();
        let child = engine
            .queue_create_file(Some(&temp_fld), "c.txt", b"child")
            .unwrap();
        assert_eq!(engine.storage().list_pending_changes().unwrap().len(), 2);

        // Deleting unsent local folder cancels both the folder AND its child cleanly!
        assert!(engine.queue_trash(&temp_fld).unwrap().is_none());
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
        assert!(!engine
            .storage()
            .paths()
            .resolve_durable_relative_path(child.payload_path.as_deref().unwrap())
            .unwrap()
            .exists());

        // Stale temp_id mapping resolution on subsequent queue_* calls:
        let fld2 = engine.queue_create_folder(None, "SyncedDir").unwrap();
        let temp_fld2 = fld2.item_id.clone().unwrap();
        engine
            .storage()
            .complete_pending_change_and_chain(
                &fld2.id,
                Some((&temp_fld2, "itm_real_dir")),
                Some("itm_real_dir"),
                None,
                None,
            )
            .unwrap();
        let child2 = engine
            .queue_create_file(Some(&temp_fld2), "late.txt", b"ok")
            .unwrap();
        assert_eq!(child2.parent_id.as_deref(), Some("itm_real_dir"));
        assert!(engine.next_runnable_op().unwrap().is_some());
    }

    #[test]
    fn ignored_paths_are_rejected_from_offline_queue_while_obsidian_is_accepted() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        assert!(engine.queue_create_file(None, ".DS_Store", b"x").is_err());
        assert!(engine.queue_create_folder(None, ".git").is_err());
        assert!(engine
            .queue_create_file(None, ".~lock.budget.ods#", b"x")
            .is_err());

        let obs = engine.queue_create_folder(None, ".obsidian").unwrap();
        let app_json = engine
            .queue_create_file(obs.item_id.as_deref(), "app.json", b"{}")
            .unwrap();
        assert_eq!(app_json.local_path.as_deref(), Some(".obsidian/app.json"));
    }

    #[tokio::test]
    async fn transient_503_or_network_drop_keeps_queue_queued_instead_of_permanently_failing() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            // Request 1 returns 503 Service Unavailable (transient outage).
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = s1.read(&mut buf).await;
            let body = r#"{"code":"service_unavailable","detail":"try again"}"#;
            let resp = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/problem+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s1.write_all(resp.as_bytes()).await;
            let _ = s1.shutdown().await;

            // After reconnect, requests 2 & 3 succeed!
            for (id, name) in [("itm_1", "a.txt"), ("itm_2", "b.txt")] {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut b = vec![0u8; 4096];
                let _ = s.read(&mut b).await;
                let ok_body = format!(
                    r#"{{"id":"{id}","parent_id":"","name":"{name}","kind":"file","size_bytes":1,"path":"{name}","write_etag":"\"e1\"","etag":"\"e1\""}}"#
                );
                let ok_resp = format!(
                    "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nETag: \"e1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ok_body}",
                    ok_body.len()
                );
                let _ = s.write_all(ok_resp.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        let op1 = engine.queue_create_file(None, "a.txt", b"a").unwrap();
        let op2 = engine.queue_create_file(None, "b.txt", b"b").unwrap();

        let rep1 = engine.replay_all("tok").await.unwrap();
        assert!(rep1.stopped_transient_error.is_some());
        assert!(rep1.failed.is_empty());
        // BOTH ops stay strictly `queued` — neither was permanently failed!
        assert_eq!(
            engine
                .storage()
                .get_pending_change(&op1.id)
                .unwrap()
                .unwrap()
                .state,
            STATE_QUEUED
        );
        assert_eq!(
            engine
                .storage()
                .get_pending_change(&op2.id)
                .unwrap()
                .unwrap()
                .state,
            STATE_QUEUED
        );

        // Reconnect pass completes BOTH ops cleanly!
        let rep2 = engine.replay_all("tok").await.unwrap();
        assert!(rep2.stopped_transient_error.is_none());
        assert!(rep2.failed.is_empty());
        assert_eq!(rep2.completed.len(), 2);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
    }

    #[tokio::test]
    async fn scripted_tus_offset_mismatch_recovers_via_head_and_chains_committed_etag() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen_requests);

        struct MockResp {
            status: &'static str,
            headers: Vec<(&'static str, &'static str)>,
            body: String,
        }

        tokio::spawn(async move {
            let responses = vec![
                MockResp {
                    status: "201 Created",
                    headers: vec![
                        ("Location", "/api/v1/uploads/upl_test1"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                MockResp {
                    status: "409 Conflict",
                    headers: vec![
                        ("Content-Type", "application/problem+json"),
                        ("Upload-Offset", "4"),
                    ],
                    body: r#"{"code":"upload_offset_mismatch","detail":"stale","upload_offset":4}"#
                        .to_string(),
                },
                MockResp {
                    status: "200 OK",
                    headers: vec![
                        ("Upload-Offset", "4"),
                        ("Upload-Length", "8"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // Final PATCH returns committed ETag "etag-tus-1".
                MockResp {
                    status: "204 No Content",
                    headers: vec![
                        ("Upload-Offset", "8"),
                        ("X-Outpost-Item-Id", "itm_tus_1"),
                        ("ETag", "\"etag-tus-1\""),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // Simulate ANOTHER device editing the item right before our follow-up GET!
                // GET returns "etag-other-device" — we MUST still chain "etag-tus-1" so our
                // next queued op detects the conflict instead of overwriting the other device!
                MockResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: r#"{"id":"itm_tus_1","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-other-device\""}"#.to_string(),
                },
            ];

            for r in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                seen_clone
                    .lock()
                    .unwrap()
                    .push(req.lines().next().unwrap_or("").to_string());
                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    r.status,
                    r.body.len()
                );
                for (k, v) in r.headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(r.body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, mut engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine.set_config(ReplayConfig {
            simple_upload_max_bytes: 2,
            tus_chunk_bytes: 4,
            ..ReplayConfig::default()
        });

        let create_op = engine
            .queue_create_file(None, "big.bin", b"01234567")
            .unwrap();
        let rename_op = engine
            .queue_rename(create_op.item_id.as_deref().unwrap(), "big-renamed.bin")
            .unwrap();
        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                new_write_etag: Some(ref etag),
                used_tus: true,
                ..
            } if id == "itm_tus_1" && etag == "\"etag-tus-1\""
        ));
        let chained_rename = engine
            .storage()
            .get_pending_change(&rename_op.id)
            .unwrap()
            .unwrap();
        assert_eq!(
            chained_rename.expected_write_etag.as_deref(),
            Some("\"etag-tus-1\""),
            "tus MUST chain its own committed_etag, never a later remote device's ETag from GET"
        );
        assert_eq!(seen_requests.lock().unwrap().len(), 5);
    }

    #[tokio::test]
    async fn scripted_412_without_content_sha256_self_heals_on_identical_bytes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        struct MockBinResp {
            status: &'static str,
            headers: Vec<(&'static str, &'static str)>,
            body: Vec<u8>,
        }

        tokio::spawn(async move {
            let responses = vec![
                MockBinResp {
                    status: "412 Precondition Failed",
                    headers: vec![("Content-Type", "application/problem+json")],
                    body: br#"{"code":"version_conflict","detail":"stale","etag":"\"etag-v2\""}"#
                        .to_vec(),
                },
                MockBinResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: br#"{"id":"itm_1","parent_id":"","name":"same.md","kind":"file","size_bytes":14,"path":"same.md","write_etag":"\"etag-v2\""}"#.to_vec(),
                },
                MockBinResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/octet-stream")],
                    body: b"identical text".to_vec(),
                },
            ];
            for r in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    r.status,
                    r.body.len()
                );
                for (k, v) in r.headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&r.body).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_1".to_string(),
                    parent_id: String::new(),
                    name: "same.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 14,
                    modified_at: None,
                    path: "same.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-v1\"".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let _edit = engine.queue_edit_file("itm_1", b"identical text").unwrap();
        let _follow_up = engine.queue_rename("itm_1", "same-v2.md").unwrap();

        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::SelfHealed {
                ref item_id,
                ref reason,
                ..
            } if item_id == "itm_1" && reason == "identical_bytes"
        ));
        assert!(engine.list_conflicts().unwrap().is_empty());

        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(
            remaining[0].expected_write_etag.as_deref(),
            Some("\"etag-v2\"")
        );
    }

    #[test]
    fn queue_edit_file_coalesces_and_requeues_failed_pending_change() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_fail".to_string(),
                    parent_id: String::new(),
                    name: "draft.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 5,
                    modified_at: None,
                    path: "draft.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-1\"".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let mut failed_edit = engine.queue_edit_file("itm_fail", b"bad payload").unwrap();
        let old_key = failed_edit.idempotency_key.clone();
        failed_edit.state = STATE_FAILED.to_string();
        failed_edit.last_error = Some("413 payload_too_large".to_string());
        engine
            .storage()
            .upsert_pending_change(&failed_edit)
            .unwrap();

        // Next runnable op is None while failed.
        assert!(engine.next_runnable_op().unwrap().is_none());

        // A subsequent local save coalesces into the failed op and transitions it back to queued
        // with a fresh Idempotency-Key and updated payload bytes.
        let requeued = engine.queue_edit_file("itm_fail", b"fixed bytes").unwrap();
        assert_eq!(requeued.id, failed_edit.id);
        assert_eq!(requeued.state, STATE_QUEUED);
        assert_eq!(requeued.last_error, None);
        assert_ne!(requeued.idempotency_key, old_key);
        assert_eq!(requeued.local_size_bytes, Some(11));

        let ops = engine.storage().list_pending_changes().unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].state, STATE_QUEUED);

        let runnable = engine
            .next_runnable_op()
            .unwrap()
            .expect("requeued edit must now be runnable");
        assert_eq!(runnable.id, failed_edit.id);
    }

    #[test]
    fn queue_edit_file_requeues_earlier_failed_op_before_appending_edit() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        let mut created = engine
            .queue_create_file(None, "new-doc.md", b"initial")
            .unwrap();
        let temp_id = created.item_id.clone().unwrap();
        created.state = STATE_FAILED.to_string();
        created.last_error = Some("422 invalid".to_string());
        engine.storage().upsert_pending_change(&created).unwrap();

        let _rename = engine.queue_rename(&temp_id, "renamed-doc.md").unwrap();
        assert!(engine.next_runnable_op().unwrap().is_none());

        let new_edit = engine.queue_edit_file(&temp_id, b"updated").unwrap();
        assert_eq!(new_edit.state, STATE_QUEUED);

        let first = engine
            .next_runnable_op()
            .unwrap()
            .expect("earlier failed create must be requeued so subsequent edit is not deadlocked");
        assert_eq!(first.id, created.id);
        assert_eq!(first.state, STATE_QUEUED);
    }

    #[tokio::test]
    async fn local_disk_path_etag_shift_recovers_once_and_chains_subsequent_ops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured_requests);

        let v1_sha = sha256_bytes_hex(b"v1-original");
        let v2_sha = sha256_bytes_hex(b"v2-edited");
        let v1_sha_srv = v1_sha.clone();
        let v2_sha_srv = v2_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                // 1. First upload fails with 412 version_conflict after parent folder rename on Local Disk.
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    r#"{"code":"version_conflict","detail":"etag shifted","etag":"\"etag-new-path\""}"#.to_string(),
                ),
                // 2. GET live item shows new path + shifted write_etag, but identical base content_sha256.
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"fld_1","name":"doc.md","kind":"file","size_bytes":11,"path":"RenamedFolder/doc.md","write_etag":"\"etag-new-path\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 3. Retried upload with refreshed If-Match and rotated Idempotency-Key succeeds.
                (
                    "200 OK",
                    vec![("Content-Type", "application/json"), ("ETag", "\"etag-v2\"")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"fld_1","name":"doc.md","kind":"file","size_bytes":9,"path":"RenamedFolder/doc.md","write_etag":"\"etag-v2\"","content_sha256":"{v2_sha_srv}"}}"#
                    ),
                ),
                // 4. Subsequent queued rename receives chained write_etag "etag-v2" and succeeds.
                (
                    "200 OK",
                    vec![("Content-Type", "application/json"), ("ETag", "\"etag-v3\"")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"fld_1","name":"doc-final.md","kind":"file","size_bytes":9,"path":"RenamedFolder/doc-final.md","write_etag":"\"etag-v3\"","content_sha256":"{v2_sha_srv}"}}"#
                    ),
                ),
            ];

            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap();
                captured_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_1", "", "OldFolder", "OldFolder"),
                    RemoteDriveItem {
                        id: "itm_1".to_string(),
                        parent_id: "fld_1".to_string(),
                        name: "doc.md".to_string(),
                        kind: "file".to_string(),
                        size_bytes: 11,
                        modified_at: Some("2026-12-22T10:00:00Z".to_string()),
                        path: "OldFolder/doc.md".to_string(),
                        mime_type: Some("text/markdown".to_string()),
                        write_etag: Some("\"etag-old-path\"".to_string()),
                        content_sha256: Some(v1_sha.clone()),
                        last_modified_device_name: None,
                        last_modified_source: None,
                        starred: false,
                        hidden: false,
                    },
                ],
                1,
            )
            .unwrap();

        let edit_op = engine.queue_edit_file("itm_1", b"v2-edited").unwrap();
        assert_eq!(
            edit_op.base_content_sha256.as_deref(),
            Some(v1_sha.as_str())
        );
        assert!(!edit_op.path_etag_recovered);

        let rename_op = engine.queue_rename("itm_1", "doc-final.md").unwrap();
        assert_eq!(
            rename_op.base_content_sha256.as_deref(),
            Some(v2_sha.as_str())
        );

        let report = engine.replay_all("tok").await.unwrap();
        assert!(report.stopped_transient_error.is_none());
        assert!(report.conflicts_held.is_empty());
        assert!(report.failed.is_empty());
        assert_eq!(report.completed.len(), 2);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
        assert!(engine.list_conflicts().unwrap().is_empty());

        let reqs = captured_requests.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        assert!(reqs[0]
            .to_lowercase()
            .contains("if-match: \"etag-old-path\""));
        assert!(reqs[2]
            .to_lowercase()
            .contains("if-match: \"etag-new-path\""));
        assert!(reqs[3].to_lowercase().contains("if-match: \"etag-v2\""));

        let extract_idem = |req: &str| -> String {
            req.lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("idempotency-key")
                        .then(|| v.trim().to_string())
                })
                .unwrap_or_default()
        };
        let key1 = extract_idem(&reqs[0]);
        let key2 = extract_idem(&reqs[2]);
        assert!(!key1.is_empty());
        assert!(!key2.is_empty());
        assert_ne!(
            key1, key2,
            "path-ETag recovery must rotate Idempotency-Key before retrying"
        );
    }

    #[tokio::test]
    async fn local_disk_path_etag_shift_one_shot_guard_persists_and_conflicts_on_second_shift() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count_clone = Arc::clone(&request_count);

        let v1_sha = sha256_bytes_hex(b"v1-original");
        let v1_sha_srv = v1_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                // 1. Upload #1 -> 412
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"first shift"}"#.to_vec(),
                ),
                // 2. GET live item -> matching base_content_sha256, shifted etag-2 (recovers once!)
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":11,"path":"doc.md","write_etag":"\"etag-2\"","content_sha256":"{v1_sha_srv}"}}"#
                    )
                    .into_bytes(),
                ),
                // 3. Upload #2 -> 503 transient error to prove path_etag_recovered persists across retry/restart!
                (
                    "503 Service Unavailable",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"service_unavailable","detail":"try later"}"#.to_vec(),
                ),
                // 4. Upload #3 (next replay pass) -> 412 AGAIN!
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"second shift"}"#.to_vec(),
                ),
                // 5. GET live item -> STILL matching base_content_sha256 with etag-3, MUST NOT recover a 2nd time!
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":11,"path":"doc.md","write_etag":"\"etag-3\"","content_sha256":"{v1_sha_srv}","last_modified_device_name":"Laptop","last_modified_source":"drive"}}"#
                    )
                    .into_bytes(),
                ),
                // 6. Download server copy for conflict staging.
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v1-original".to_vec(),
                ),
            ];

            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = stream.read(&mut buf).await;
                count_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let key = AccountKey::new(url.clone(), "usr_guard_reopen").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));

        let build_engine = || {
            let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
            let content_store: Arc<dyn ContentStore> =
                Arc::new(LocalContentStore::new(storage.paths().clone()));
            let client = DriveHttpClient::new(
                DriveClientConfig::new(url.clone())
                    .with_device(DeviceMetadata::current("ThinkPad-X1", "0.1.0-test")),
            )
            .unwrap();
            OfflineWriteEngine::with_clock(
                client,
                storage,
                content_store,
                ReplayConfig::default(),
                Arc::new(FixedClock(1_797_984_000)),
            )
        };

        let edit_op_id = {
            let engine = build_engine();
            engine
                .storage()
                .replace_remote_tree(
                    &[RemoteDriveItem {
                        id: "itm_1".to_string(),
                        parent_id: String::new(),
                        name: "doc.md".to_string(),
                        kind: "file".to_string(),
                        size_bytes: 11,
                        modified_at: None,
                        path: "doc.md".to_string(),
                        mime_type: None,
                        write_etag: Some("\"etag-1\"".to_string()),
                        content_sha256: Some(v1_sha),
                        last_modified_device_name: None,
                        last_modified_source: None,
                        starred: false,
                        hidden: false,
                    }],
                    1,
                )
                .unwrap();

            let edit_op = engine.queue_edit_file("itm_1", b"v2-edited").unwrap();

            // Pass 1: recovers once -> persists path_etag_recovered=true + etag-2 -> hits transient 503.
            let rep1 = engine.replay_all("tok").await.unwrap();
            assert!(rep1.stopped_transient_error.is_some());
            let after_pass1 = engine
                .storage()
                .get_pending_change(&edit_op.id)
                .unwrap()
                .unwrap();
            assert_eq!(after_pass1.state, STATE_QUEUED);
            assert!(
                after_pass1.path_etag_recovered,
                "one-shot path_etag_recovered guard must persist durably even if retry hits transient error"
            );
            assert_eq!(
                after_pass1.expected_write_etag.as_deref(),
                Some("\"etag-2\"")
            );
            edit_op.id
        };

        // Reopen AccountStorage + OfflineWriteEngine from disk to prove the guard survives restart!
        let reopened_engine = build_engine();
        let outcome = reopened_engine.replay_next("tok").await.unwrap();
        match outcome {
            ReplayStepOutcome::HeldConflict { conflict, .. } => {
                assert_eq!(conflict.reason, CONFLICT_REASON_VERSION);
                assert_eq!(conflict.server_write_etag.as_deref(), Some("\"etag-3\""));
            }
            other => panic!("expected HeldConflict on second path-ETag shift, got {other:?}"),
        }
        let persisted = reopened_engine
            .storage()
            .get_pending_change(&edit_op_id)
            .unwrap()
            .unwrap();
        assert_eq!(persisted.state, STATE_CONFLICT);
        assert!(persisted.path_etag_recovered);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 6);
    }

    #[tokio::test]
    async fn legacy_v4_pending_change_without_base_sha_skips_path_etag_recovery_and_conflicts() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let v1_sha = sha256_bytes_hex(b"v1-original");
        let v1_sha_srv = v1_sha.clone();
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let key = AccountKey::new(url.clone(), "usr_legacy_v4").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let paths = roots.account_paths(&key);
        fs::create_dir_all(&paths.data_dir).unwrap();
        fs::create_dir_all(&paths.staged_dir).unwrap();
        fs::write(paths.staged_dir.join("pch_v4.bin"), b"v2-local-edit").unwrap();

        // Populate a real v4 durable.sqlite with a pending edit lacking base_content_sha256.
        {
            let conn = rusqlite::Connection::open(&paths.durable_db_path).unwrap();
            let local_sha = sha256_bytes_hex(b"v2-local-edit");
            conn.execute_batch(&format!(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
                CREATE TABLE available_offline_marks (item_id TEXT PRIMARY KEY, marked_at INTEGER NOT NULL, recursive INTEGER NOT NULL DEFAULT 1, synced_write_etag TEXT, synced_content_sha256 TEXT);
                CREATE TABLE offline_files (item_id TEXT PRIMARY KEY, size_bytes INTEGER NOT NULL DEFAULT 0, write_etag TEXT, content_sha256 TEXT, modified_at TEXT, synced_at INTEGER NOT NULL);
                CREATE TABLE available_offline_exclusions (item_id TEXT PRIMARY KEY, excluded_at INTEGER NOT NULL);
                CREATE TABLE pending_changes (
                    id TEXT PRIMARY KEY, item_id TEXT, parent_id TEXT, op TEXT NOT NULL, payload_path TEXT,
                    expected_write_etag TEXT, idempotency_key TEXT, created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued', last_error TEXT,
                    seq INTEGER NOT NULL DEFAULT 0, name TEXT, destination_parent_id TEXT, local_path TEXT, local_sha256 TEXT,
                    local_size_bytes INTEGER, depends_on TEXT, tus_upload_id TEXT, tus_offset INTEGER NOT NULL DEFAULT 0,
                    active_job_id TEXT, trash_impact_confirmed INTEGER NOT NULL DEFAULT 0, conflict_id TEXT
                );
                CREATE TABLE conflicts (
                    id TEXT PRIMARY KEY, item_id TEXT NOT NULL, local_path TEXT NOT NULL, server_copy_path TEXT,
                    local_modified_at INTEGER, server_modified_at INTEGER, server_write_etag TEXT, server_content_sha256 TEXT,
                    server_device_name TEXT, server_source TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
                    pending_change_id TEXT UNIQUE, local_copy_path TEXT, local_sha256 TEXT,
                    active_share_count INTEGER NOT NULL DEFAULT 0, affected_item_count INTEGER NOT NULL DEFAULT 0,
                    server_name TEXT, server_parent_id TEXT, server_item_id TEXT
                );
                CREATE TABLE temp_id_mappings (temp_id TEXT PRIMARY KEY, server_id TEXT NOT NULL, created_at INTEGER NOT NULL);
                CREATE TABLE account_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO schema_migrations VALUES (1, '0001_initial_durable_schema', 100);
                INSERT INTO schema_migrations VALUES (2, '0002_offline_files_and_exclusions', 101);
                INSERT INTO schema_migrations VALUES (3, '0003_pending_changes_causal_and_conflicts', 102);
                INSERT INTO schema_migrations VALUES (4, '0004_conflicts_keyed_by_pending_change', 103);
                INSERT INTO account_state VALUES ('instance_url', '{}');
                INSERT INTO account_state VALUES ('user_id', 'usr_legacy_v4');
                INSERT INTO pending_changes VALUES (
                    'pch_v4', 'itm_legacy', NULL, 'edit', 'staged/pch_v4.bin',
                    '\"etag-old\"', 'idem-v4', 100, 'queued', NULL,
                    1, 'doc.md', NULL, 'doc.md', '{local_sha}', 13,
                    NULL, NULL, 0, NULL, 0, NULL
                );
                PRAGMA user_version = 4;",
                url.as_str()
            ))
            .unwrap();
        }

        tokio::spawn(async move {
            let responses = vec![
                // 1. Upload returns 412 version_conflict
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"shifted"}"#.to_vec(),
                ),
                // 2. GET returns live item with new etag & v1 sha (legacy row lacks base_content_sha256 -> must NOT recover)
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_legacy","parent_id":"","name":"doc.md","kind":"file","size_bytes":11,"path":"doc.md","write_etag":"\"etag-shifted\"","content_sha256":"{v1_sha_srv}"}}"#
                    )
                    .into_bytes(),
                ),
                // 3. Download server copy for normal Sync Conflict staging
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v1-original".to_vec(),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });

        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let client = DriveHttpClient::new(
            DriveClientConfig::new(url)
                .with_device(DeviceMetadata::current("ThinkPad-X1", "0.1.0-test")),
        )
        .unwrap();
        let engine = OfflineWriteEngine::with_clock(
            client,
            storage,
            content_store,
            ReplayConfig::default(),
            Arc::new(FixedClock(1_797_984_000)),
        );

        let migrated = engine
            .storage()
            .get_pending_change("pch_v4")
            .unwrap()
            .unwrap();
        assert_eq!(migrated.base_content_sha256, None);
        assert!(!migrated.path_etag_recovered);

        let outcome = engine.replay_next("tok").await.unwrap();
        match outcome {
            ReplayStepOutcome::HeldConflict { conflict, .. } => {
                assert_eq!(conflict.reason, CONFLICT_REASON_VERSION);
                assert_eq!(
                    conflict.server_write_etag.as_deref(),
                    Some("\"etag-shifted\"")
                );
            }
            other => panic!("expected HeldConflict for legacy v4 row, got {other:?}"),
        }
        let after = engine
            .storage()
            .get_pending_change("pch_v4")
            .unwrap()
            .unwrap();
        assert_eq!(after.state, STATE_CONFLICT);
        assert!(!after.path_etag_recovered);
    }

    #[tokio::test]
    async fn local_disk_path_etag_shift_recovers_once_for_rename_move_and_trash() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured_requests);
        let v1_sha = sha256_bytes_hex(b"hello");
        let v1_sha_srv = v1_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                // 0: Rename attempt 1 -> 412
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    r#"{"code":"version_conflict","detail":"shifted"}"#.to_string(),
                ),
                // 1: GET itm_r -> matching base SHA, etag-r2
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_r","parent_id":"","name":"a.md","kind":"file","size_bytes":5,"path":"a.md","write_etag":"\"etag-r2\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 2: Rename attempt 2 -> 200
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_r","parent_id":"","name":"b.md","kind":"file","size_bytes":5,"path":"b.md","write_etag":"\"etag-r3\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 3: Move attempt 1 -> 412
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    r#"{"code":"version_conflict","detail":"shifted"}"#.to_string(),
                ),
                // 4: GET itm_m -> matching base SHA, etag-m2
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_m","parent_id":"","name":"m.md","kind":"file","size_bytes":5,"path":"m.md","write_etag":"\"etag-m2\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 5: Move attempt 2 -> 200
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"items":[{{"id":"itm_m","parent_id":"fld_dst","name":"m.md","kind":"file","size_bytes":5,"path":"Dest/m.md","write_etag":"\"etag-m3\"","content_sha256":"{v1_sha_srv}"}}]}}"#
                    ),
                ),
                // 6: Trash impact -> 200 (0 shares)
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    r#"{"active_share_count":0,"affected_item_count":1}"#.to_string(),
                ),
                // 7: Trash attempt 1 -> 412
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    r#"{"code":"version_conflict","detail":"shifted"}"#.to_string(),
                ),
                // 8: GET itm_t -> matching base SHA, etag-t2
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_t","parent_id":"","name":"t.md","kind":"file","size_bytes":5,"path":"t.md","write_etag":"\"etag-t2\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 9: Trash attempt 2 -> 200
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    r#"{"trashed":1}"#.to_string(),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap();
                captured_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_dst", "", "Dest", "Dest"),
                    sample_file("itm_r", "", "a.md", "a.md", "\"etag-r1\""),
                    sample_file("itm_m", "", "m.md", "m.md", "\"etag-m1\""),
                    sample_file("itm_t", "", "t.md", "t.md", "\"etag-t1\""),
                ],
                1,
            )
            .unwrap();

        let _r = engine.queue_rename("itm_r", "b.md").unwrap();
        let _m = engine.queue_move("itm_m", Some("fld_dst")).unwrap();
        let _t = engine.queue_trash("itm_t").unwrap().unwrap();

        let report = engine.replay_all("tok").await.unwrap();
        assert!(report.stopped_transient_error.is_none());
        assert!(report.conflicts_held.is_empty());
        assert!(report.failed.is_empty());
        assert_eq!(report.completed.len(), 3);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        let extract_idem = |req: &str| -> String {
            req.lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("idempotency-key")
                        .then(|| v.trim().to_string())
                })
                .unwrap_or_default()
        };
        let reqs = captured_requests.lock().unwrap();
        assert_eq!(reqs.len(), 10);

        // Rename retry: refreshed If-Match + rotated Idempotency-Key.
        assert!(reqs[0].to_lowercase().contains("if-match: \"etag-r1\""));
        assert!(reqs[2].to_lowercase().contains("if-match: \"etag-r2\""));
        assert_ne!(extract_idem(&reqs[0]), extract_idem(&reqs[2]));

        // Move retry: refreshed expected_write_etag in JSON body + rotated Idempotency-Key.
        assert!(reqs[3].contains("\\\"etag-m1\\\""));
        assert!(reqs[5].contains("\\\"etag-m2\\\""));
        assert_ne!(extract_idem(&reqs[3]), extract_idem(&reqs[5]));

        // Trash retry: refreshed expected_write_etag in JSON body + rotated Idempotency-Key.
        assert!(reqs[7].contains("\\\"etag-t1\\\""));
        assert!(reqs[9].contains("\\\"etag-t2\\\""));
        assert_ne!(extract_idem(&reqs[7]), extract_idem(&reqs[9]));
    }

    #[tokio::test]
    async fn local_disk_path_etag_recovery_skips_when_server_content_changed_and_preserves_base_sha_across_coalesce(
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let v1_sha = sha256_bytes_hex(b"v1-original");
        let server_v2_sha = sha256_bytes_hex(b"v2-from-other-device");
        let server_v2_sha_srv = server_v2_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"concurrent remote edit"}"#.to_vec(),
                ),
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":20,"path":"doc.md","write_etag":"\"etag-remote-v2\"","content_sha256":"{server_v2_sha_srv}","last_modified_device_name":"Phone","last_modified_source":"mobile"}}"#
                    )
                    .into_bytes(),
                ),
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v2-from-other-device".to_vec(),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_1".to_string(),
                    parent_id: String::new(),
                    name: "doc.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 11,
                    modified_at: None,
                    path: "doc.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-v1\"".to_string()),
                    content_sha256: Some(v1_sha.clone()),
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let first_edit = engine.queue_edit_file("itm_1", b"local-draft-1").unwrap();
        assert_eq!(
            first_edit.base_content_sha256.as_deref(),
            Some(v1_sha.as_str())
        );

        // Coalescing a second offline edit MUST preserve the original pre-edit base_content_sha256!
        let coalesced = engine.queue_edit_file("itm_1", b"local-draft-2").unwrap();
        assert_eq!(coalesced.id, first_edit.id);
        assert_eq!(
            coalesced.base_content_sha256.as_deref(),
            Some(v1_sha.as_str())
        );

        // Server content changed on another device -> must NOT recover; stages version_conflict!
        let outcome = engine.replay_next("tok").await.unwrap();
        match outcome {
            ReplayStepOutcome::HeldConflict { conflict, .. } => {
                assert_eq!(conflict.reason, CONFLICT_REASON_VERSION);
                assert_eq!(
                    conflict.server_write_etag.as_deref(),
                    Some("\"etag-remote-v2\"")
                );
                assert_eq!(conflict.server_device_name.as_deref(), Some("Phone"));
            }
            other => panic!("expected HeldConflict when remote content changed, got {other:?}"),
        }
        let persisted = engine
            .storage()
            .get_pending_change(&coalesced.id)
            .unwrap()
            .unwrap();
        assert_eq!(persisted.state, STATE_CONFLICT);
        assert!(!persisted.path_etag_recovered);
    }

    #[tokio::test]
    async fn local_disk_path_etag_recovery_falls_back_to_downloaded_bytes_when_server_omits_sha256()
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let v1_sha = sha256_bytes_hex(b"v1-original");

        tokio::spawn(async move {
            let responses = vec![
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"shifted"}"#.to_vec(),
                ),
                // Server omits content_sha256 in metadata response.
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    br#"{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":11,"path":"doc.md","write_etag":"\"etag-shifted\""}"#.to_vec(),
                ),
                // Downloaded bytes match base_content_sha256 -> recovers cleanly!
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v1-original".to_vec(),
                ),
                (
                    "200 OK",
                    vec![("Content-Type", "application/json"), ("ETag", "\"etag-v2\"")],
                    br#"{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":9,"path":"doc.md","write_etag":"\"etag-v2\""}"#.to_vec(),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_1".to_string(),
                    parent_id: String::new(),
                    name: "doc.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 11,
                    modified_at: None,
                    path: "doc.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-v1\"".to_string()),
                    content_sha256: Some(v1_sha),
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let _edit = engine.queue_edit_file("itm_1", b"v2-edited").unwrap();
        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                new_write_etag: Some(ref etag),
                ..
            } if id == "itm_1" && etag == "\"etag-v2\""
        ));
        assert!(engine.list_conflicts().unwrap().is_empty());
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
    }

    #[tokio::test]
    async fn local_disk_path_etag_shift_recovers_during_tus_upload_and_cancels_abandoned_session() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured_requests);

        let v1_sha = sha256_bytes_hex(b"orig-v1!");
        let v2_sha = sha256_bytes_hex(b"01234567");
        let v1_sha_srv = v1_sha.clone();
        let v2_sha_srv = v2_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                // 0: tus POST create session 1 -> 201 upl_old
                (
                    "201 Created",
                    vec![
                        ("Location", "/api/v1/uploads/upl_old"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    String::new(),
                ),
                // 1: tus PATCH chunk 1 (4 bytes) -> 204 offset 4
                (
                    "204 No Content",
                    vec![("Upload-Offset", "4"), ("Tus-Resumable", "1.0.0")],
                    String::new(),
                ),
                // 2: tus PATCH final chunk -> 412 version_conflict (parent renamed mid-upload!)
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    r#"{"code":"version_conflict","detail":"path etag shifted"}"#.to_string(),
                ),
                // 3: GET live item -> matching base_content_sha256 with shifted etag-new
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_tus","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-new\"","content_sha256":"{v1_sha_srv}"}}"#
                    ),
                ),
                // 4: DELETE /api/v1/uploads/upl_old (cancel abandoned tus session!)
                (
                    "204 No Content",
                    vec![("Tus-Resumable", "1.0.0")],
                    String::new(),
                ),
                // 5: tus POST create session 2 with refreshed If-Match + rotated Idempotency-Key
                (
                    "201 Created",
                    vec![
                        ("Location", "/api/v1/uploads/upl_new"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    String::new(),
                ),
                // 6: tus PATCH chunk 1 -> 204 offset 4
                (
                    "204 No Content",
                    vec![("Upload-Offset", "4"), ("Tus-Resumable", "1.0.0")],
                    String::new(),
                ),
                // 7: tus PATCH final chunk -> 204 committed
                (
                    "204 No Content",
                    vec![
                        ("Upload-Offset", "8"),
                        ("X-Outpost-Item-Id", "itm_tus"),
                        ("ETag", "\"etag-v2\""),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    String::new(),
                ),
                // 8: GET committed item metadata
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_tus","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-v2\"","content_sha256":"{v2_sha_srv}"}}"#
                    ),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap();
                captured_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, mut engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine.set_config(ReplayConfig {
            simple_upload_max_bytes: 2,
            tus_chunk_bytes: 4,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_tus".to_string(),
                    parent_id: String::new(),
                    name: "big.bin".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 8,
                    modified_at: None,
                    path: "big.bin".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-old\"".to_string()),
                    content_sha256: Some(v1_sha),
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let _edit = engine.queue_edit_file("itm_tus", b"01234567").unwrap();
        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                new_write_etag: Some(ref etag),
                used_tus: true,
                ..
            } if id == "itm_tus" && etag == "\"etag-v2\""
        ));
        assert!(engine.list_conflicts().unwrap().is_empty());
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        let extract_idem = |req: &str| -> String {
            req.lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("idempotency-key")
                        .then(|| v.trim().to_string())
                })
                .unwrap_or_default()
        };
        let reqs = captured_requests.lock().unwrap();
        assert_eq!(reqs.len(), 9);
        assert!(reqs[4].starts_with("DELETE /api/v1/uploads/upl_old "));
        assert!(reqs[0].to_lowercase().contains("if-match: \"etag-old\""));
        assert!(reqs[5].to_lowercase().contains("if-match: \"etag-new\""));
        assert_ne!(extract_idem(&reqs[0]), extract_idem(&reqs[5]));
    }

    #[tokio::test]
    async fn keep_mine_refreshes_base_sha256_so_replay_catches_restore_after_transient_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let v1_sha = sha256_bytes_hex(b"v1-original");
        let v2_server_sha = sha256_bytes_hex(b"v2-server");
        let v1_sha_srv = v1_sha.clone();
        let v2_server_sha_srv = v2_server_sha.clone();

        tokio::spawn(async move {
            let responses = vec![
                // 0: Initial replay upload -> 412 (server moved to v2)
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"server updated to v2"}"#.to_vec(),
                ),
                // 1: GET item -> v2
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":9,"path":"doc.md","write_etag":"\"etag-v2\"","content_sha256":"{v2_server_sha_srv}"}}"#
                    )
                    .into_bytes(),
                ),
                // 2: Download server v2 copy for conflict staging
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v2-server".to_vec(),
                ),
                // 3: KeepMine upload -> transient 503 so op remains queued for next normal replay!
                (
                    "503 Service Unavailable",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"service_unavailable","detail":"temporary outage"}"#.to_vec(),
                ),
                // 4: Next normal replay -> 412 because another device restored v1!
                (
                    "412 Precondition Failed",
                    vec![("Content-Type", "application/problem+json")],
                    br#"{"code":"version_conflict","detail":"another device restored v1"}"#
                        .to_vec(),
                ),
                // 5: GET item -> restored v1 (sha(v1) != KeepMine's refreshed base sha(v2) -> MUST NOT recover!)
                (
                    "200 OK",
                    vec![("Content-Type", "application/json")],
                    format!(
                        r#"{{"id":"itm_1","parent_id":"","name":"doc.md","kind":"file","size_bytes":11,"path":"doc.md","write_etag":"\"etag-v3-restored\"","content_sha256":"{v1_sha_srv}","last_modified_device_name":"iPad","last_modified_source":"mobile"}}"#
                    )
                    .into_bytes(),
                ),
                // 6: Download restored v1 copy for conflict staging
                (
                    "200 OK",
                    vec![("Content-Type", "application/octet-stream")],
                    b"v1-original".to_vec(),
                ),
            ];
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_1".to_string(),
                    parent_id: String::new(),
                    name: "doc.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 11,
                    modified_at: None,
                    path: "doc.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-v1\"".to_string()),
                    content_sha256: Some(v1_sha),
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let edit_op = engine.queue_edit_file("itm_1", b"local-mine").unwrap();
        let conflict = match engine.replay_next("tok").await.unwrap() {
            ReplayStepOutcome::HeldConflict { conflict, .. } => conflict,
            other => panic!("expected initial conflict, got {other:?}"),
        };

        // KeepMine updates expected_write_etag & base_content_sha256 to server v2, then hits 503.
        let km_err = engine
            .resolve_conflict("tok", &conflict.id, ConflictResolution::KeepMine)
            .await
            .expect_err("KeepMine should surface transient 503");
        assert!(is_transient_replay_error(&km_err));

        let queued = engine
            .storage()
            .get_pending_change(&edit_op.id)
            .unwrap()
            .unwrap();
        assert_eq!(queued.state, STATE_QUEUED);
        assert_eq!(queued.expected_write_etag.as_deref(), Some("\"etag-v2\""));
        assert_eq!(
            queued.base_content_sha256.as_deref(),
            Some(v2_server_sha.as_str())
        );
        assert!(!queued.path_etag_recovered);

        // Next normal replay sees another device restored v1 -> must conflict, NOT recover!
        match engine.replay_next("tok").await.unwrap() {
            ReplayStepOutcome::HeldConflict { conflict, .. } => {
                assert_eq!(conflict.reason, CONFLICT_REASON_VERSION);
                assert_eq!(
                    conflict.server_write_etag.as_deref(),
                    Some("\"etag-v3-restored\"")
                );
                assert_eq!(conflict.server_device_name.as_deref(), Some("iPad"));
            }
            other => panic!("expected HeldConflict after remote v1 restore, got {other:?}"),
        }
    }

    #[derive(Debug, Clone)]
    struct RecordedHttpRequest {
        method: String,
        path: String,
        headers: BTreeMap<String, String>,
    }

    impl RecordedHttpRequest {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .get(&name.to_ascii_lowercase())
                .map(String::as_str)
        }
    }

    struct ScriptedHttpResponse {
        status: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl ScriptedHttpResponse {
        fn json(status: &str, body: impl Into<String>) -> Self {
            Self {
                status: status.to_string(),
                headers: vec![("Content-Type".to_string(), "application/json".to_string())],
                body: body.into().into_bytes(),
            }
        }

        fn problem(status: &str, body: impl Into<String>) -> Self {
            Self {
                status: status.to_string(),
                headers: vec![(
                    "Content-Type".to_string(),
                    "application/problem+json".to_string(),
                )],
                body: body.into().into_bytes(),
            }
        }

        fn empty(status: &str, headers: Vec<(&str, &str)>) -> Self {
            Self {
                status: status.to_string(),
                headers: headers
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
                body: Vec::new(),
            }
        }
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedHttpRequest> {
        use tokio::io::AsyncReadExt;

        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };

        let header_str = String::from_utf8_lossy(&buf[..header_end - 4]).to_string();
        let mut lines = header_str.split("\r\n");
        let req_line = lines.next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();
        let mut headers = BTreeMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }

        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Some(RecordedHttpRequest {
            method,
            path,
            headers,
        })
    }

    async fn spawn_routed_http_server<F>(
        handler: F,
    ) -> (
        String,
        Arc<Mutex<Vec<RecordedHttpRequest>>>,
        tokio::task::JoinHandle<()>,
    )
    where
        F: Fn(&RecordedHttpRequest) -> ScriptedHttpResponse + Send + Sync + 'static,
    {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_srv = Arc::clone(&recorded);
        let handler = Arc::new(handler);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let recorded_conn = Arc::clone(&recorded_srv);
                let handler_conn = Arc::clone(&handler);
                tokio::spawn(async move {
                    let Some(req) = read_http_request(&mut stream).await else {
                        return;
                    };
                    recorded_conn.lock().unwrap().push(req.clone());
                    let resp = handler_conn(&req);
                    let mut head = format!(
                        "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                        resp.status,
                        resp.body.len()
                    );
                    for (k, v) in resp.headers {
                        head.push_str(&format!("{k}: {v}\r\n"));
                    }
                    head.push_str("\r\n");
                    let _ = stream.write_all(head.as_bytes()).await;
                    let _ = stream.write_all(&resp.body).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        (format!("http://{addr}"), recorded, handle)
    }

    #[test]
    fn storage_busy_backoff_is_bounded_and_zero_when_base_is_zero() {
        for attempt in 0..=8 {
            assert_eq!(
                compute_storage_busy_backoff(Duration::ZERO, attempt),
                Duration::ZERO
            );
        }
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 0),
            Duration::from_millis(250)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 1),
            Duration::from_millis(500)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 2),
            Duration::from_secs(1)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 3),
            Duration::from_secs(2)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 4),
            Duration::from_secs(4)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_millis(250), 10),
            Duration::from_secs(4)
        );
        assert_eq!(
            compute_storage_busy_backoff(Duration::from_secs(10), 0),
            Duration::from_secs(10)
        );
    }

    #[tokio::test]
    async fn storage_job_conflict_skips_only_busy_subtree_reuses_idempotency_key_and_completes_unrelated_subtree(
    ) {
        use std::sync::atomic::{AtomicBool, Ordering};

        let busy_a = Arc::new(AtomicBool::new(true));
        let busy_a_srv = Arc::clone(&busy_a);

        let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("GET", "/api/v1/drive/jobs") => ScriptedHttpResponse::json("200 OK", r#"{"jobs":[]}"#),
                ("PATCH", "/api/v1/drive/items/itm_a1") => {
                    if busy_a_srv.load(Ordering::SeqCst) {
                        ScriptedHttpResponse::problem(
                            "409 Conflict",
                            r#"{"code":"storage_job_conflict","detail":"another storage job is running"}"#,
                        )
                    } else {
                        ScriptedHttpResponse::json(
                            "200 OK",
                            r#"{"id":"itm_a1","parent_id":"fld_a","name":"doc-renamed.md","kind":"file","size_bytes":5,"path":"FolderA/doc-renamed.md","write_etag":"\"etag-a2\""}"#,
                        )
                    }
                }
                ("POST", "/api/v1/drive/items/transfer") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"items":[{"id":"itm_a1","parent_id":"fld_b","name":"doc-renamed.md","kind":"file","size_bytes":5,"path":"FolderB/doc-renamed.md","write_etag":"\"etag-a3\""}]}"#,
                ),
                ("POST", "/api/v1/drive/trash/impact") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"active_share_count":0,"affected_item_count":0}"#,
                ),
                ("POST", "/api/v1/drive/trash") => ScriptedHttpResponse::empty("204 No Content", vec![]),
                ("PATCH", "/api/v1/drive/items/itm_b1") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"id":"itm_b1","parent_id":"fld_b","name":"other-renamed.md","kind":"file","size_bytes":5,"path":"FolderB/other-renamed.md","write_etag":"\"etag-b2\""}"#,
                ),
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    format!(r#"{{"code":"unexpected","detail":"{} {}"}}"#, req.method, req.path),
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_a", "", "FolderA", "FolderA"),
                    sample_folder("fld_b", "", "FolderB", "FolderB"),
                    sample_file("itm_a1", "fld_a", "doc.md", "FolderA/doc.md", "\"etag-a1\""),
                    sample_file(
                        "itm_b1",
                        "fld_b",
                        "other.md",
                        "FolderB/other.md",
                        "\"etag-b1\"",
                    ),
                ],
                1,
            )
            .unwrap();

        let op_a1 = engine.queue_rename("itm_a1", "doc-renamed.md").unwrap();
        let op_a2 = engine.queue_move("itm_a1", Some("fld_b")).unwrap();
        let op_a3 = engine.queue_trash("fld_a").unwrap().unwrap();
        let op_b1 = engine.queue_rename("itm_b1", "other-renamed.md").unwrap();
        let orig_a1_key = op_a1.idempotency_key.clone().unwrap();

        // Pass 1: itm_a1 hits 409 storage_job_conflict -> ONLY op_a1 and its dependents
        // (op_a2, op_a3) are skipped; unrelated op_b1 completes in the same pass!
        let rep1 = engine.replay_all("tok").await.unwrap();
        assert!(rep1.stopped_transient_error.is_none());
        assert!(rep1.conflicts_held.is_empty());
        assert!(rep1.failed.is_empty());
        assert_eq!(rep1.completed.len(), 1);
        assert!(matches!(
            &rep1.completed[0],
            ReplayStepOutcome::Completed { op_id, item_id: Some(id), .. }
            if op_id == &op_b1.id && id == "itm_b1"
        ));
        assert_eq!(rep1.skipped_busy.len(), 1);
        assert_eq!(rep1.skipped_busy[0].0, op_a1.id);

        // op_a1 remains queued with the exact same Idempotency-Key and zero conflicts!
        let a1_after_pass1 = engine
            .storage()
            .get_pending_change(&op_a1.id)
            .unwrap()
            .unwrap();
        assert_eq!(a1_after_pass1.state, STATE_QUEUED);
        assert_eq!(
            a1_after_pass1.idempotency_key.as_deref(),
            Some(orig_a1_key.as_str())
        );
        assert!(engine
            .storage()
            .get_pending_change(&op_a2.id)
            .unwrap()
            .is_some());
        assert!(engine
            .storage()
            .get_pending_change(&op_a3.id)
            .unwrap()
            .is_some());
        assert!(engine.list_conflicts().unwrap().is_empty());

        // Dependents op_a2 (transfer) and op_a3 (trash) must NOT have been sent during Pass 1!
        {
            let reqs = recorded.lock().unwrap();
            assert!(!reqs
                .iter()
                .any(|r| r.path == "/api/v1/drive/items/transfer"));
            assert!(!reqs.iter().any(|r| r.path == "/api/v1/drive/trash"));
        }

        // Pass 2: S3 is no longer busy -> op_a1 retries with the SAME Idempotency-Key and
        // unblocks op_a2 and op_a3!
        busy_a.store(false, Ordering::SeqCst);
        let rep2 = engine.replay_all("tok").await.unwrap();
        assert!(rep2.stopped_transient_error.is_none());
        assert!(rep2.skipped_busy.is_empty());
        assert!(rep2.conflicts_held.is_empty());
        assert!(rep2.failed.is_empty());
        assert_eq!(rep2.completed.len(), 3);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        let a1_requests: Vec<RecordedHttpRequest> = recorded
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.method == "PATCH" && r.path == "/api/v1/drive/items/itm_a1")
            .cloned()
            .collect();
        assert_eq!(a1_requests.len(), 2);
        assert_eq!(
            a1_requests[0].header("idempotency-key"),
            Some(orig_a1_key.as_str())
        );
        assert_eq!(
            a1_requests[1].header("idempotency-key"),
            Some(orig_a1_key.as_str())
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn storage_job_conflict_during_tus_upload_preserves_session_and_skips_only_busy_subtree()
    {
        use std::sync::atomic::{AtomicBool, Ordering};

        let busy_patch = Arc::new(AtomicBool::new(true));
        let busy_patch_srv = Arc::clone(&busy_patch);

        let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("GET", "/api/v1/drive/jobs") => ScriptedHttpResponse::json("200 OK", r#"{"jobs":[]}"#),
                ("POST", "/api/v1/uploads") => ScriptedHttpResponse::empty(
                    "201 Created",
                    vec![
                        ("Location", "/api/v1/uploads/upl_busy"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                ),
                ("HEAD", "/api/v1/uploads/upl_busy") => ScriptedHttpResponse::empty(
                    "200 OK",
                    vec![
                        ("Upload-Offset", "0"),
                        ("Upload-Length", "8"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                ),
                ("PATCH", "/api/v1/uploads/upl_busy") => {
                    if busy_patch_srv.load(Ordering::SeqCst) {
                        ScriptedHttpResponse::problem(
                            "409 Conflict",
                            r#"{"code":"storage_job_conflict","detail":"busy"}"#,
                        )
                    } else {
                        ScriptedHttpResponse::empty(
                            "204 No Content",
                            vec![
                                ("Upload-Offset", "8"),
                                ("X-Outpost-Item-Id", "itm_big"),
                                ("ETag", "\"etag-big-1\""),
                                ("Tus-Resumable", "1.0.0"),
                            ],
                        )
                    }
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/itm_big") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"itm_big","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-big-1\""}"#,
                    )
                }
                ("POST", "/api/v1/drive/items/folders") => ScriptedHttpResponse::json(
                    "201 Created",
                    r#"{"id":"fld_ok","parent_id":"","name":"Independent","kind":"folder","size_bytes":0,"path":"Independent"}"#,
                ),
                _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            simple_upload_max_bytes: 2,
            tus_chunk_bytes: 8,
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });

        let tus_op = engine
            .queue_create_file(None, "big.bin", b"01234567")
            .unwrap();
        let orig_key = tus_op.idempotency_key.clone().unwrap();
        let folder_op = engine.queue_create_folder(None, "Independent").unwrap();

        let rep1 = engine.replay_all("tok").await.unwrap();
        assert!(rep1.stopped_transient_error.is_none());
        assert!(rep1.conflicts_held.is_empty());
        assert_eq!(rep1.skipped_busy.len(), 1);
        assert_eq!(rep1.skipped_busy[0].0, tus_op.id);
        assert_eq!(rep1.completed.len(), 1);
        assert!(matches!(
            &rep1.completed[0],
            ReplayStepOutcome::Completed { op_id, .. } if op_id == &folder_op.id
        ));

        let persisted = engine
            .storage()
            .get_pending_change(&tus_op.id)
            .unwrap()
            .unwrap();
        assert_eq!(persisted.state, STATE_QUEUED);
        assert_eq!(persisted.tus_upload_id.as_deref(), Some("upl_busy"));
        assert_eq!(
            persisted.idempotency_key.as_deref(),
            Some(orig_key.as_str())
        );

        busy_patch.store(false, Ordering::SeqCst);
        let rep2 = engine.replay_all("tok").await.unwrap();
        assert!(rep2.skipped_busy.is_empty());
        assert_eq!(rep2.completed.len(), 1);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        // tus session was reused via HEAD + PATCH (only one POST /api/v1/uploads!).
        let create_count = recorded
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.method == "POST" && r.path == "/api/v1/uploads")
            .count();
        assert_eq!(create_count, 1);

        server_task.abort();
    }

    #[tokio::test]
    async fn transient_401_429_5xx_and_network_errors_still_abort_replay_all_pass() {
        for (status, body) in [
            (
                "401 Unauthorized",
                r#"{"code":"unauthenticated","detail":"expired"}"#,
            ),
            (
                "429 Too Many Requests",
                r#"{"code":"rate_limited","detail":"slow down"}"#,
            ),
            (
                "500 Internal Server Error",
                r#"{"code":"internal","detail":"boom"}"#,
            ),
            (
                "503 Service Unavailable",
                r#"{"code":"service_unavailable","detail":"down"}"#,
            ),
        ] {
            let status_s = status.to_string();
            let body_s = body.to_string();
            let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
                if req.path == "/api/v1/drive/items/itm_a" {
                    ScriptedHttpResponse::problem(&status_s, body_s.clone())
                } else {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"itm_b","parent_id":"","name":"b2.md","kind":"file","size_bytes":5,"path":"b2.md","write_etag":"\"etag-b2\""}"#,
                    )
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(
                    &[
                        sample_file("itm_a", "", "a.md", "a.md", "\"etag-a\""),
                        sample_file("itm_b", "", "b.md", "b.md", "\"etag-b\""),
                    ],
                    1,
                )
                .unwrap();
            let op_a = engine.queue_rename("itm_a", "a2.md").unwrap();
            let _op_b = engine.queue_rename("itm_b", "b2.md").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(
                rep.stopped_transient_error.is_some(),
                "expected pass abort on {status}"
            );
            assert!(rep.skipped_busy.is_empty());
            assert!(
                rep.completed.is_empty(),
                "unrelated op_b must NOT run after {status}"
            );
            assert!(rep.failed.is_empty());
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_a.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_QUEUED
            );
            assert!(!recorded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.path == "/api/v1/drive/items/itm_b"));
            server_task.abort();
        }

        // Network drop (connection refused) must also abort the pass without running op_b!
        {
            let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let dead_addr = dead_listener.local_addr().unwrap();
            drop(dead_listener);

            let (_tmp, mut engine) = make_engine(&format!("http://{dead_addr}"), 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(
                    &[
                        sample_file("itm_a", "", "a.md", "a.md", "\"etag-a\""),
                        sample_file("itm_b", "", "b.md", "b.md", "\"etag-b\""),
                    ],
                    1,
                )
                .unwrap();
            let op_a = engine.queue_rename("itm_a", "a2.md").unwrap();
            let _op_b = engine.queue_rename("itm_b", "b2.md").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(
                rep.stopped_transient_error.is_some(),
                "expected pass abort on network error"
            );
            assert!(rep.skipped_busy.is_empty());
            assert!(rep.completed.is_empty());
            assert!(rep.failed.is_empty());
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_a.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_QUEUED
            );
        }
    }

    #[tokio::test]
    async fn storage_job_conflict_skips_immediately_in_replay_all_even_when_running_job_is_listed()
    {
        let (base_url, recorded, server_task) = spawn_routed_http_server(|req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("GET", "/api/v1/drive/jobs") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"jobs":[{"id":"job_slow_other","kind":"drive.s3_mutation","status":"running"}]}"#,
                ),
                ("PATCH", "/api/v1/drive/items/itm_a") => ScriptedHttpResponse::problem(
                    "409 Conflict",
                    r#"{"code":"storage_job_conflict","detail":"slow job running"}"#,
                ),
                ("PATCH", "/api/v1/drive/items/itm_b") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"id":"itm_b","parent_id":"","name":"b2.md","kind":"file","size_bytes":5,"path":"b2.md","write_etag":"\"etag-b2\""}"#,
                ),
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    format!(r#"{{"code":"unexpected","detail":"{} {}"}}"#, req.method, req.path),
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_file("itm_a", "", "a.md", "a.md", "\"etag-a\""),
                    sample_file("itm_b", "", "b.md", "b.md", "\"etag-b\""),
                ],
                1,
            )
            .unwrap();
        let op_a = engine.queue_rename("itm_a", "a2.md").unwrap();
        let op_b = engine.queue_rename("itm_b", "b2.md").unwrap();

        let rep = engine.replay_all("tok").await.unwrap();
        assert!(rep.stopped_transient_error.is_none());
        assert!(rep.conflicts_held.is_empty());
        assert!(rep.failed.is_empty());
        assert_eq!(rep.skipped_busy.len(), 1);
        assert_eq!(rep.skipped_busy[0].0, op_a.id);
        assert_eq!(rep.completed.len(), 1);
        assert!(matches!(
            &rep.completed[0],
            ReplayStepOutcome::Completed { op_id, .. } if op_id == &op_b.id
        ));
        // replay_all did NOT block waiting on `/api/v1/jobs/job_slow_other`.
        assert!(!recorded
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.path == "/api/v1/jobs/job_slow_other"));

        server_task.abort();
    }

    #[tokio::test]
    async fn single_op_busy_wait_ignores_vanished_blocking_job_and_never_stages_false_conflict() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let upload_calls = Arc::new(AtomicUsize::new(0));
        let upload_calls_srv = Arc::clone(&upload_calls);

        let (base_url, _recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("POST", p) if p.starts_with("/api/v1/drive/items/upload") => {
                    let n = upload_calls_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        ScriptedHttpResponse::problem(
                            "409 Conflict",
                            r#"{"code":"storage_job_conflict","detail":"busy"}"#,
                        )
                    } else {
                        ScriptedHttpResponse::json(
                            "200 OK",
                            r#"{"id":"itm_new","parent_id":"","name":"fresh.txt","kind":"file","size_bytes":5,"path":"fresh.txt","write_etag":"\"etag-1\""}"#,
                        )
                    }
                }
                ("GET", "/api/v1/drive/jobs") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"jobs":[{"id":"job_vanished","kind":"drive.s3_mutation","status":"running"}]}"#,
                ),
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_vanished") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    format!(r#"{{"code":"unexpected","detail":"{} {}"}}"#, req.method, req.path),
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        let _op = engine
            .queue_create_file(None, "fresh.txt", b"hello")
            .unwrap();

        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                ..
            } if id == "itm_new"
        ));
        assert!(engine.list_conflicts().unwrap().is_empty());
        assert_eq!(upload_calls.load(Ordering::SeqCst), 2);

        server_task.abort();
    }

    #[tokio::test]
    async fn missing_s3_job_retries_three_lookups_then_reconciles_applied_and_chains_etag() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let job_lookups = Arc::new(AtomicUsize::new(0));
        let job_lookups_srv = Arc::clone(&job_lookups);
        let orig_sha = sha256_bytes_hex(b"hello");
        let orig_sha_srv = orig_sha.clone();

        let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("PATCH", "/api/v1/drive/items/itm_1") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_missing_applied"}"#)
                }
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_missing_applied") => {
                    let n = job_lookups_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 1 {
                        ScriptedHttpResponse::problem("410 Gone", r#"{"code":"job_expired"}"#)
                    } else {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    }
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/itm_1") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        format!(
                            r#"{{"id":"itm_1","parent_id":"","name":"renamed.md","kind":"file","size_bytes":5,"path":"renamed.md","write_etag":"\"etag-v2\"","content_sha256":"{orig_sha_srv}"}}"#
                        ),
                    )
                }
                ("POST", p) if p.starts_with("/api/v1/drive/items/upload") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"itm_1","parent_id":"","name":"renamed.md","kind":"file","size_bytes":7,"path":"renamed.md","write_etag":"\"etag-v3\""}"#,
                    )
                }
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    format!(r#"{{"code":"unexpected","detail":"{} {}"}}"#, req.method, req.path),
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_1", "", "old.md", "old.md", "\"etag-v1\"")],
                1,
            )
            .unwrap();

        let _rename = engine.queue_rename("itm_1", "renamed.md").unwrap();
        let _edit = engine.queue_edit_file("itm_1", b"updated").unwrap();

        let rep = engine.replay_all("tok").await.unwrap();
        assert!(rep.stopped_transient_error.is_none());
        assert!(rep.failed.is_empty());
        assert_eq!(rep.completed.len(), 2);
        assert_eq!(job_lookups.load(Ordering::SeqCst), 3);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        let upload_req = recorded
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.method == "POST" && r.path.starts_with("/api/v1/drive/items/upload"))
            .cloned()
            .expect("follow-up edit upload must have run");
        assert_eq!(upload_req.header("if-match"), Some("\"etag-v2\""));

        server_task.abort();
    }

    #[tokio::test]
    async fn missing_s3_job_recovers_if_second_lookup_returns_succeeded() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let job_lookups = Arc::new(AtomicUsize::new(0));
        let job_lookups_srv = Arc::clone(&job_lookups);
        let orig_sha = sha256_bytes_hex(b"hello");
        let orig_sha_srv = orig_sha.clone();

        let (base_url, _recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("PATCH", "/api/v1/drive/items/itm_1") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_transient_404"}"#)
                }
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_transient_404") => {
                    let n = job_lookups_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    } else {
                        ScriptedHttpResponse::json(
                            "200 OK",
                            r#"{"id":"job_transient_404","kind":"drive_rename","status":"succeeded"}"#,
                        )
                    }
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/itm_1") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        format!(
                            r#"{{"id":"itm_1","parent_id":"","name":"renamed.md","kind":"file","size_bytes":5,"path":"renamed.md","write_etag":"\"etag-v2\"","content_sha256":"{orig_sha_srv}"}}"#
                        ),
                    )
                }
                _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_1", "", "old.md", "old.md", "\"etag-v1\"")],
                1,
            )
            .unwrap();

        let _rename = engine.queue_rename("itm_1", "renamed.md").unwrap();
        let rep = engine.replay_all("tok").await.unwrap();
        assert!(rep.stopped_transient_error.is_none());
        assert!(rep.failed.is_empty());
        assert_eq!(rep.completed.len(), 1);
        assert_eq!(job_lookups.load(Ordering::SeqCst), 2);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());

        server_task.abort();
    }

    #[tokio::test]
    async fn missing_s3_folder_job_requires_target_folder_itself_and_parks_failed_with_rotated_key_if_not_applied(
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let move_lookups = Arc::new(AtomicUsize::new(0));
        let rename_lookups = Arc::new(AtomicUsize::new(0));
        let trash_lookups = Arc::new(AtomicUsize::new(0));
        let move_lookups_srv = Arc::clone(&move_lookups);
        let rename_lookups_srv = Arc::clone(&rename_lookups);
        let trash_lookups_srv = Arc::clone(&trash_lookups);

        let (base_url, _recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("POST", "/api/v1/drive/items/transfer") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_fld_move"}"#)
                }
                ("PATCH", "/api/v1/drive/items/fld_rename") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_fld_rename"}"#)
                }
                ("POST", "/api/v1/drive/trash/impact") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"active_share_count":0,"affected_item_count":0}"#,
                ),
                ("POST", "/api/v1/drive/trash") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_fld_trash"}"#)
                }
                ("GET", "/api/v1/jobs/job_fld_move") => {
                    move_lookups_srv.fetch_add(1, Ordering::SeqCst);
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_fld_rename") => {
                    rename_lookups_srv.fetch_add(1, Ordering::SeqCst);
                    ScriptedHttpResponse::problem("410 Gone", r#"{"code":"job_expired"}"#)
                }
                ("GET", "/api/v1/jobs/job_fld_trash") => {
                    trash_lookups_srv.fetch_add(1, Ordering::SeqCst);
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                // Live folder states still reflect OLD parent / OLD name / STILL EXISTS
                // (even if children partially moved, the target folder itself did NOT complete!).
                ("GET", p) if p.starts_with("/api/v1/drive/items/fld_move") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"fld_move","parent_id":"","name":"SrcFolder","kind":"folder","size_bytes":0,"path":"SrcFolder"}"#,
                    )
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/fld_rename") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"fld_rename","parent_id":"","name":"OldFolderName","kind":"folder","size_bytes":0,"path":"OldFolderName"}"#,
                    )
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/fld_trash") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"fld_trash","parent_id":"","name":"TrashMe","kind":"folder","size_bytes":0,"path":"TrashMe"}"#,
                    )
                }
                ("POST", "/api/v1/drive/items/folders") => ScriptedHttpResponse::json(
                    "201 Created",
                    r#"{"id":"fld_indep","parent_id":"","name":"Unrelated","kind":"folder","size_bytes":0,"path":"Unrelated"}"#,
                ),
                _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_dest", "", "Dest", "Dest"),
                    sample_folder("fld_move", "", "SrcFolder", "SrcFolder"),
                    sample_folder("fld_rename", "", "OldFolderName", "OldFolderName"),
                    sample_folder("fld_trash", "", "TrashMe", "TrashMe"),
                ],
                1,
            )
            .unwrap();

        let op_move = engine.queue_move("fld_move", Some("fld_dest")).unwrap();
        let op_rename = engine.queue_rename("fld_rename", "NewFolderName").unwrap();
        let op_trash = engine.queue_trash("fld_trash").unwrap().unwrap();
        let op_indep = engine.queue_create_folder(None, "Unrelated").unwrap();

        let orig_move_key = op_move.idempotency_key.clone().unwrap();
        let orig_rename_key = op_rename.idempotency_key.clone().unwrap();
        let orig_trash_key = op_trash.idempotency_key.clone().unwrap();

        let rep = engine.replay_all("tok").await.unwrap();
        assert!(rep.stopped_transient_error.is_none());
        assert_eq!(rep.failed.len(), 3);
        assert_eq!(rep.completed.len(), 1);
        assert!(matches!(
            &rep.completed[0],
            ReplayStepOutcome::Completed { op_id, .. } if op_id == &op_indep.id
        ));

        assert_eq!(move_lookups.load(Ordering::SeqCst), 3);
        assert_eq!(rename_lookups.load(Ordering::SeqCst), 3);
        assert_eq!(trash_lookups.load(Ordering::SeqCst), 3);

        for (op_id, orig_key) in [
            (&op_move.id, &orig_move_key),
            (&op_rename.id, &orig_rename_key),
            (&op_trash.id, &orig_trash_key),
        ] {
            let row = engine.storage().get_pending_change(op_id).unwrap().unwrap();
            assert_eq!(row.state, STATE_FAILED);
            assert!(row.active_job_id.is_none(), "dead job_id must be cleared");
            assert_ne!(
                row.idempotency_key.as_deref(),
                Some(orig_key.as_str()),
                "Idempotency-Key must rotate when parking failed after missing job"
            );
        }

        server_task.abort();
    }

    #[tokio::test]
    async fn missing_s3_folder_jobs_complete_when_target_folder_itself_reflects_completion() {
        let (base_url, _recorded, server_task) = spawn_routed_http_server(move |req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("POST", "/api/v1/drive/items/transfer") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_fm"}"#)
                }
                ("POST", "/api/v1/drive/trash/impact") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"active_share_count":0,"affected_item_count":0}"#,
                ),
                ("POST", "/api/v1/drive/trash") => {
                    ScriptedHttpResponse::json("202 Accepted", r#"{"job_id":"job_ft"}"#)
                }
                ("GET", "/api/v1/jobs/job_fm" | "/api/v1/jobs/job_ft") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/fld_move") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"fld_move","parent_id":"fld_dest","name":"SrcFolder","kind":"folder","size_bytes":0,"path":"Dest/SrcFolder"}"#,
                    )
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items/fld_trash") => {
                    ScriptedHttpResponse::problem("410 Gone", r#"{"code":"gone"}"#)
                }
                _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_dest", "", "Dest", "Dest"),
                    sample_folder("fld_move", "", "SrcFolder", "SrcFolder"),
                    sample_folder("fld_trash", "", "TrashMe", "TrashMe"),
                ],
                1,
            )
            .unwrap();

        let _m = engine.queue_move("fld_move", Some("fld_dest")).unwrap();
        let _t = engine.queue_trash("fld_trash").unwrap().unwrap();

        let rep = engine.replay_all("tok").await.unwrap();
        assert!(rep.stopped_transient_error.is_none());
        assert!(rep.failed.is_empty());
        assert_eq!(rep.completed.len(), 2);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
        assert_eq!(
            engine
                .storage()
                .get_remote_item("fld_move")
                .unwrap()
                .unwrap()
                .parent_id,
            "fld_dest"
        );
        assert!(engine
            .storage()
            .get_remote_item("fld_trash")
            .unwrap()
            .is_none());

        server_task.abort();
    }

    #[tokio::test]
    async fn trash_impact_preflight_adheres_to_fail_closed_status_table() {
        // 1. Fail-closed per-item park-failed statuses (including 501 exception to 5xx-stops-pass
        //    and malformed/missing-count 2xx): NEVER send POST /api/v1/drive/trash, park ONLY the
        //    Trash op failed, and let unrelated subtrees finish in the same pass!
        let park_failed_cases: &[(&str, &str, &str)] = &[
            (
                "403 Forbidden",
                "application/problem+json",
                r#"{"code":"sharing_paused","detail":"paused"}"#,
            ),
            (
                "405 Method Not Allowed",
                "application/problem+json",
                r#"{"code":"method_not_allowed"}"#,
            ),
            ("410 Gone", "application/problem+json", r#"{"code":"gone"}"#),
            (
                "501 Not Implemented",
                "application/problem+json",
                r#"{"code":"not_implemented"}"#,
            ),
            ("200 OK", "application/json", "not-valid-json"),
            ("200 OK", "application/json", "{}"),
            ("200 OK", "application/json", r#"{"affected_item_count":0}"#),
        ];

        for &(status, ct, body) in park_failed_cases {
            let status_s = status.to_string();
            let ct_s = ct.to_string();
            let body_s = body.to_string();
            let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
                match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => ScriptedHttpResponse {
                        status: status_s.clone(),
                        headers: vec![("Content-Type".to_string(), ct_s.clone())],
                        body: body_s.clone().into_bytes(),
                    },
                    ("POST", "/api/v1/drive/items/folders") => ScriptedHttpResponse::json(
                        "201 Created",
                        r#"{"id":"fld_ok","parent_id":"","name":"Other","kind":"folder","size_bytes":0,"path":"Other"}"#,
                    ),
                    _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(
                rep.stopped_transient_error.is_none(),
                "trash/impact {status} ({body}) must NOT stop the pass"
            );
            assert_eq!(rep.failed.len(), 1, "case {status} ({body})");
            assert_eq!(rep.failed[0].0, op_trash.id);
            assert_eq!(
                rep.completed.len(),
                1,
                "unrelated op must complete for {status} ({body})"
            );
            assert!(matches!(
                &rep.completed[0],
                ReplayStepOutcome::Completed { op_id, .. } if op_id == &op_other.id
            ));
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_FAILED
            );
            assert!(
                !recorded
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|r| r.path == "/api/v1/drive/trash"),
                "POST /api/v1/drive/trash must NEVER be sent for {status} ({body})"
            );
            server_task.abort();
        }

        // 2. Transient stop-pass statuses (401, 429, 500, 503): NEVER send POST /api/v1/drive/trash,
        //    keep Trash op queued, and stop the pass so unrelated ops do NOT run!
        for &(status, body) in &[
            ("401 Unauthorized", r#"{"code":"unauthenticated"}"#),
            (
                "429 Too Many Requests",
                r#"{"code":"rate_limited","retry_after_seconds":5}"#,
            ),
            ("500 Internal Server Error", r#"{"code":"internal"}"#),
            (
                "503 Service Unavailable",
                r#"{"code":"service_unavailable"}"#,
            ),
        ] {
            let status_s = status.to_string();
            let body_s = body.to_string();
            let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
                match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => {
                        ScriptedHttpResponse::problem(&status_s, body_s.clone())
                    }
                    _ => ScriptedHttpResponse::problem(
                        "500 Internal Server Error",
                        r#"{"code":"unexpected"}"#,
                    ),
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let _op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(
                rep.stopped_transient_error.is_some(),
                "trash/impact {status} must stop the pass"
            );
            assert!(rep.completed.is_empty());
            assert!(rep.failed.is_empty());
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_QUEUED
            );
            assert!(!recorded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.path == "/api/v1/drive/trash"));
            server_task.abort();
        }

        // 3. 404 on trash/impact MUST verify absence via live GET /api/v1/drive/items/{id}:
        //    (a) live GET returns 200 (item still exists!) -> fail closed (park failed, no trash!)
        {
            let (base_url, recorded, server_task) = spawn_routed_http_server(|req| {
                match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    }
                    ("GET", p) if p.starts_with("/api/v1/drive/items/itm_t") => {
                        ScriptedHttpResponse::json(
                            "200 OK",
                            r#"{"id":"itm_t","parent_id":"","name":"t.md","kind":"file","size_bytes":5,"path":"t.md","write_etag":"\"etag-1\""}"#,
                        )
                    }
                    ("POST", "/api/v1/drive/items/folders") => ScriptedHttpResponse::json(
                        "201 Created",
                        r#"{"id":"fld_ok","parent_id":"","name":"Other","kind":"folder","size_bytes":0,"path":"Other"}"#,
                    ),
                    _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let _op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(rep.stopped_transient_error.is_none());
            assert!(rep.self_healed.is_empty());
            assert_eq!(rep.failed.len(), 1);
            assert_eq!(rep.failed[0].0, op_trash.id);
            assert_eq!(rep.completed.len(), 1);
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_FAILED
            );
            assert!(engine.storage().get_remote_item("itm_t").unwrap().is_some());
            let reqs = recorded.lock().unwrap();
            assert!(reqs
                .iter()
                .any(|r| r.method == "GET" && r.path.starts_with("/api/v1/drive/items/itm_t")));
            assert!(!reqs.iter().any(|r| r.path == "/api/v1/drive/trash"));
            server_task.abort();
        }

        //    (b) live GET returns 404 or 410 -> self-heals as already_removed_remotely!
        for &(get_status, get_body) in &[
            ("404 Not Found", r#"{"code":"not_found"}"#),
            ("410 Gone", r#"{"code":"gone"}"#),
        ] {
            let get_status_s = get_status.to_string();
            let get_body_s = get_body.to_string();
            let (base_url, recorded, server_task) = spawn_routed_http_server(move |req| {
                match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    }
                    ("GET", p) if p.starts_with("/api/v1/drive/items/itm_t") => {
                        ScriptedHttpResponse::problem(&get_status_s, get_body_s.clone())
                    }
                    _ => ScriptedHttpResponse::problem(
                        "500 Internal Server Error",
                        r#"{"code":"unexpected"}"#,
                    ),
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let _op_trash = engine.queue_trash("itm_t").unwrap().unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(rep.stopped_transient_error.is_none());
            assert!(rep.failed.is_empty());
            assert_eq!(rep.self_healed.len(), 1);
            assert!(engine.storage().list_pending_changes().unwrap().is_empty());
            assert!(engine.storage().get_remote_item("itm_t").unwrap().is_none());
            assert!(!recorded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.path == "/api/v1/drive/trash"));
            server_task.abort();
        }

        //    (c) live GET fails with transient 503 -> retains queued Trash and stops pass!
        {
            let (base_url, recorded, server_task) =
                spawn_routed_http_server(|req| match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    }
                    ("GET", p) if p.starts_with("/api/v1/drive/items/itm_t") => {
                        ScriptedHttpResponse::problem(
                            "503 Service Unavailable",
                            r#"{"code":"service_unavailable"}"#,
                        )
                    }
                    _ => ScriptedHttpResponse::problem(
                        "500 Internal Server Error",
                        r#"{"code":"unexpected"}"#,
                    ),
                })
                .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let _op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(rep.stopped_transient_error.is_some());
            assert!(rep.completed.is_empty());
            assert!(rep.failed.is_empty());
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_QUEUED
            );
            assert!(!recorded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.path == "/api/v1/drive/trash"));
            server_task.abort();
        }

        //    (d) live GET returns a generic proxy 404 (plain HTML without Outpost code: "not_found") ->
        //        MUST fail closed (never self-heal or delete durable offline bytes!).
        {
            let (base_url, recorded, server_task) = spawn_routed_http_server(|req| {
                match (req.method.as_str(), req.path.as_str()) {
                    ("POST", "/api/v1/drive/trash/impact") => {
                        ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                    }
                    ("GET", p) if p.starts_with("/api/v1/drive/items/itm_t") => {
                        ScriptedHttpResponse {
                            status: "404 Not Found".to_string(),
                            headers: vec![("Content-Type".to_string(), "text/html".to_string())],
                            body: b"<html>404 Not Found (nginx)</html>".to_vec(),
                        }
                    }
                    ("POST", "/api/v1/drive/items/folders") => ScriptedHttpResponse::json(
                        "201 Created",
                        r#"{"id":"fld_ok","parent_id":"","name":"Other","kind":"folder","size_bytes":0,"path":"Other"}"#,
                    ),
                    _ => ScriptedHttpResponse::problem("500 Internal Server Error", r#"{"code":"unexpected"}"#),
                }
            })
            .await;

            let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let _op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(rep.stopped_transient_error.is_none());
            assert!(rep.self_healed.is_empty());
            assert_eq!(rep.failed.len(), 1);
            assert_eq!(rep.failed[0].0, op_trash.id);
            assert_eq!(rep.completed.len(), 1);
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_FAILED
            );
            assert!(
                engine.storage().get_remote_item("itm_t").unwrap().is_some(),
                "generic proxy 404 must NOT delete cached/durable item"
            );
            assert!(!recorded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.path == "/api/v1/drive/trash"));
            server_task.abort();
        }

        // 4. Network error on trash/impact retains queued Trash and stops the pass cleanly!
        {
            // Bind and immediately drop a loopback listener so the port refuses connections.
            let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let dead_addr = dead_listener.local_addr().unwrap();
            drop(dead_listener);

            let (_tmp, mut engine) = make_engine(&format!("http://{dead_addr}"), 1_797_984_000);
            engine.set_config(ReplayConfig {
                storage_busy_retry_delay: Duration::ZERO,
                ..ReplayConfig::default()
            });
            engine
                .storage()
                .replace_remote_tree(&[sample_file("itm_t", "", "t.md", "t.md", "\"etag-1\"")], 1)
                .unwrap();
            let op_trash = engine.queue_trash("itm_t").unwrap().unwrap();
            let _op_other = engine.queue_create_folder(None, "Other").unwrap();

            let rep = engine.replay_all("tok").await.unwrap();
            assert!(rep.stopped_transient_error.is_some());
            assert!(rep.completed.is_empty());
            assert!(rep.failed.is_empty());
            assert_eq!(
                engine
                    .storage()
                    .get_pending_change(&op_trash.id)
                    .unwrap()
                    .unwrap()
                    .state,
                STATE_QUEUED
            );
        }
    }

    #[tokio::test]
    async fn create_name_collision_preserves_409_etag_when_listing_omits_colliding_item() {
        let (base_url, _recorded, server_task) = spawn_routed_http_server(|req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("POST", p) if p.starts_with("/api/v1/drive/items/upload") => {
                    ScriptedHttpResponse {
                        status: "409 Conflict".to_string(),
                        headers: vec![
                            ("Content-Type".to_string(), "application/problem+json".to_string()),
                            ("ETag".to_string(), "\"v1:existing-409\"".to_string()),
                        ],
                        body: br#"{"code":"already_exists","existing_name":"dup.txt","etag":"\"v1:existing-409\"","detail":"already exists"}"#
                            .to_vec(),
                    }
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items") => ScriptedHttpResponse {
                    status: "200 OK".to_string(),
                    headers: vec![
                        ("Content-Type".to_string(), "application/json".to_string()),
                        ("X-Outpost-Latest-Seq".to_string(), "1".to_string()),
                    ],
                    body: br#"{"items":[],"breadcrumbs":[],"next_cursor":"","has_more":false}"#
                        .to_vec(),
                },
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    r#"{"code":"unexpected"}"#,
                ),
            }
        })
        .await;

        let (_tmp, engine) = make_engine(&base_url, 1_797_984_000);
        let op = engine
            .queue_create_file(None, "dup.txt", b"local bytes")
            .unwrap();

        let report = engine.replay_all("tok").await.unwrap();
        assert_eq!(report.conflicts_held.len(), 1);
        assert_eq!(
            report.conflicts_held[0].reason,
            CONFLICT_REASON_NAME_COLLISION
        );
        assert_eq!(
            report.conflicts_held[0].server_write_etag.as_deref(),
            Some("\"v1:existing-409\"")
        );
        assert_eq!(
            engine
                .storage()
                .get_pending_change(&op.id)
                .unwrap()
                .unwrap()
                .state,
            STATE_CONFLICT
        );
        server_task.abort();
    }

    #[tokio::test]
    async fn failed_s3_job_completes_when_live_state_already_applied_mutation() {
        let (base_url, _recorded, server_task) = spawn_routed_http_server(|req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("PATCH", "/api/v1/drive/items/itm_r") => ScriptedHttpResponse::json(
                    "202 Accepted",
                    r#"{"job_id":"job_applied"}"#,
                ),
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_applied") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"id":"job_applied","kind":"drive.rename","status":"failed","last_error":"post-commit cleanup failed"}"#,
                ),
                ("GET", p) if p.starts_with("/api/v1/drive/items/itm_r") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"itm_r","parent_id":"","name":"renamed.md","kind":"file","size_bytes":4,"path":"renamed.md","write_etag":"\"etag-2\"","content_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#,
                    )
                }
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    r#"{"code":"unexpected"}"#,
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        let mut baseline = sample_file("itm_r", "", "orig.md", "orig.md", "\"etag-1\"");
        baseline.content_sha256 =
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string());
        engine
            .storage()
            .replace_remote_tree(&[baseline], 1)
            .unwrap();
        let op = engine.queue_rename("itm_r", "renamed.md").unwrap();

        let report = engine.replay_all("tok").await.unwrap();
        assert_eq!(report.completed.len(), 1);
        assert!(matches!(
            &report.completed[0],
            ReplayStepOutcome::Completed { op_id, .. } if op_id == &op.id
        ));
        assert!(report.conflicts_held.is_empty());
        assert!(report.failed.is_empty());
        assert!(engine
            .storage()
            .get_pending_change(&op.id)
            .unwrap()
            .is_none());
        let cached = engine.storage().get_remote_item("itm_r").unwrap().unwrap();
        assert_eq!(cached.name, "renamed.md");
        assert_eq!(cached.write_etag.as_deref(), Some("\"etag-2\""));
        server_task.abort();
    }

    #[tokio::test]
    async fn failed_s3_job_propagates_transient_collision_lookup_error_instead_of_parking_failed() {
        let (base_url, _recorded, server_task) = spawn_routed_http_server(|req| {
            match (req.method.as_str(), req.path.as_str()) {
                ("PATCH", "/api/v1/drive/items/itm_r") => ScriptedHttpResponse::json(
                    "202 Accepted",
                    r#"{"job_id":"job_transient"}"#,
                ),
                ("GET", p) if p.starts_with("/api/v1/events") => {
                    ScriptedHttpResponse::problem("404 Not Found", r#"{"code":"not_found"}"#)
                }
                ("GET", "/api/v1/jobs/job_transient") => ScriptedHttpResponse::json(
                    "200 OK",
                    r#"{"id":"job_transient","kind":"drive.rename","status":"failed","last_error":"opaque_error"}"#,
                ),
                ("GET", p) if p.starts_with("/api/v1/drive/items/itm_r") => {
                    ScriptedHttpResponse::json(
                        "200 OK",
                        r#"{"id":"itm_r","parent_id":"","name":"orig.md","kind":"file","size_bytes":4,"path":"orig.md","write_etag":"\"etag-1\""}"#,
                    )
                }
                ("GET", p) if p.starts_with("/api/v1/drive/items") => ScriptedHttpResponse::problem(
                    "503 Service Unavailable",
                    r#"{"code":"service_unavailable"}"#,
                ),
                _ => ScriptedHttpResponse::problem(
                    "500 Internal Server Error",
                    r#"{"code":"unexpected"}"#,
                ),
            }
        })
        .await;

        let (_tmp, mut engine) = make_engine(&base_url, 1_797_984_000);
        engine.set_config(ReplayConfig {
            storage_busy_retry_delay: Duration::ZERO,
            ..ReplayConfig::default()
        });
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_r", "", "orig.md", "orig.md", "\"etag-1\"")],
                1,
            )
            .unwrap();
        let op = engine.queue_rename("itm_r", "taken.md").unwrap();

        let report = engine.replay_all("tok").await.unwrap();
        assert!(
            report.stopped_transient_error.is_some(),
            "transient 503 during collision lookup must stop the pass for retry"
        );
        assert!(report.failed.is_empty(), "op must not be parked failed");
        assert!(report.conflicts_held.is_empty());
        let stored = engine
            .storage()
            .get_pending_change(&op.id)
            .unwrap()
            .unwrap();
        assert_ne!(stored.state, STATE_FAILED);
        server_task.abort();
    }
}
