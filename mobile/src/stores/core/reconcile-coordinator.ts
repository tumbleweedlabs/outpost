import type { CacheStore } from '../../storage/cache-db';
import { runWithDiskFullGuard, type DiskFullGuard } from '../../storage/disk-full';
import type { SqliteTransaction } from '../../storage/types';
import type { TombstoneFenceRegistry } from './tombstone-fence';
import type { StoreAppId, StoreSyncChange, StoreWriteSkipReason } from './types';
import type { StoreWriteQueue } from './write-queue';

/** Shared FIFO lane key used by the sync-reconciliation coordinator on `StoreWriteQueue`. */
export const SYNC_RECONCILE_LANE_KEY = 'sync:reconcile';

/**
 * Callback notified when Drive items/folders are deleted or moved to Trash so
 * an in-flight Drive full-tree prefetch run (Spec 14) never resurrects them.
 */
export type DriveTombstoneHook = (deletedIds: readonly string[]) => void;

/** Result of the shared Drive ↔ Notes folder-path subtree eviction seam. */
export interface DriveAndNoteSubtreeEvictionResult {
  readonly driveEvicted: number;
  readonly notesEvicted: number;
  readonly recentItemsRemoved: number;
  readonly folderPath: string | null;
  /** Deleted/trashed Drive resource ID plus any cached descendant Drive IDs. */
  readonly affectedDriveIds: readonly string[];
  /** Cached descendant or same-ID Note IDs evicted alongside the Drive item/folder. */
  readonly affectedNoteIds: readonly string[];
}

/**
 * Execution context passed to per-App read-through store reconciliation delegates
 * inside the coordinator's chunked SQLite transaction and shared FTS5 write lane.
 */
export interface StoreSyncReconcileDelegateContext {
  /** Active SQLite transaction for the current bounded reconciliation chunk. */
  readonly tx: SqliteTransaction;
  /** Session-scoped tombstone fence registry (for fencing newly discovered cascaded child IDs). */
  readonly fences: TombstoneFenceRegistry;
  /** Shared Drive ↔ Notes folder-path lookup and cascade eviction seam (Specs 14–15). */
  readonly evictDriveAndNoteSubtree: (
    tx: SqliteTransaction,
    resourceId: string,
  ) => Promise<DriveAndNoteSubtreeEvictionResult>;
  /** Notifies registered Drive in-flight full-tree prefetch tombstone hooks (Spec 14). */
  readonly notifyDriveTombstones: (deletedIds: readonly string[]) => void;
}

/** Optional per-change counters returned by a per-App read-through store delegate. */
export interface StoreSyncReconcileDelegateResult {
  /** Rows evicted from this App's search/cache tables for this change. */
  readonly evicted?: number;
  /** Optional explicit Drive eviction count for cross-App Drive ↔ Notes cascades. */
  readonly driveEvicted?: number;
  /** Optional explicit Notes eviction count for cross-App Drive ↔ Notes cascades. */
  readonly notesEvicted?: number;
  /** Rows removed from `recent_opened_items` for this change. */
  readonly recentItemsRemoved?: number;
  /** Multi-message Mail threads that still have remaining messages and should be refetched. */
  readonly mailAffectedThreadIds?: readonly string[];
}

/**
 * Per-App read-through store reconciliation delegate invoked atomically inside
 * the coordinator's chunked SQLite transaction (`tx`) and shared FTS5 write lane.
 */
export type StoreSyncReconcileDelegate = (
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
) => Promise<StoreSyncReconcileDelegateResult | void>;

/** Pre-wired per-App store reconciliation delegate slots (Specs 11–16). */
export interface SyncReconcileStoreDelegates {
  readonly mail?: StoreSyncReconcileDelegate;
  readonly calendar?: StoreSyncReconcileDelegate;
  readonly contacts?: StoreSyncReconcileDelegate;
  readonly tasks?: StoreSyncReconcileDelegate;
  readonly drive?: StoreSyncReconcileDelegate;
  readonly notes?: StoreSyncReconcileDelegate;
}

/**
 * Structural sync change item with guaranteed numeric `seq` so existing `sync/`
 * legacy bulk reconcilers accepting `readonly SyncChangeItem[]` plug in directly
 * from `live-runtime.ts` without wrapper boilerplate or importing `sync/` in `stores/`.
 */
export interface LegacySyncChangeItem extends StoreSyncChange {
  readonly seq: number;
}

export interface LegacyMailBulkReconcileResult {
  readonly affectedThreadIds?: readonly string[];
}

export type LegacyMailBulkReconciler = (
  cache: CacheStore,
  changes: readonly LegacySyncChangeItem[],
) => Promise<LegacyMailBulkReconcileResult | void>;

export type LegacyPillarBulkReconciler = (
  cache: CacheStore,
  changes: readonly LegacySyncChangeItem[],
) => Promise<void>;

/**
 * Optional injected legacy bulk reconcilers for not-yet-migrated Apps (Specs 12–16).
 * Composed outside `mobile/src/stores/**` (e.g. `live-runtime.ts`) so `stores/**`
 * never imports `sync/`. Automatically skipped for any App that provides a
 * `storeDelegates[app]` delegate.
 */
export interface LegacyBulkReconcilerDelegates {
  readonly mail?: LegacyMailBulkReconciler;
  readonly calendar?: LegacyPillarBulkReconciler;
  readonly contacts?: LegacyPillarBulkReconciler;
  readonly tasks?: LegacyPillarBulkReconciler;
  readonly drive?: LegacyPillarBulkReconciler;
  readonly notes?: LegacyPillarBulkReconciler;
}

export interface ReconcileSyncChangesOptions {
  /** Expected `cache.getRebuildGeneration()` captured before fetching the delta batch. */
  readonly expectedGeneration?: number;
  /** Optional abort signal cancelling unstarted chunks and legacy bulk delegates. */
  readonly signal?: AbortSignal;
  /** Optional per-run `DiskFullGuard` (defaults to stateless session `onDiskFull`). */
  readonly diskFullGuard?: DiskFullGuard;
  /** Maximum coalesced changes processed per SQLite transaction chunk (defaults to `25`). */
  readonly chunkSize?: number;
  /**
   * Set `true` when the caller already invoked `markSyncTombstones(changes)` synchronously
   * before triggering active refetches. Automatically detected when the same `changes`
   * array reference was passed to `markSyncTombstones`.
   */
  readonly tombstonesAlreadyMarked?: boolean;
}

export interface ReconcileSyncChangesResult {
  /** `true` when every chunk and legacy bulk delegate completed without skipping. */
  readonly ok: boolean;
  /** `true` when execution skipped or stopped early (`teardown`, `aborted`, `stale_generation`, `disk_full`). */
  readonly skipped: boolean;
  /** Reason reconciliation stopped early, or `null` when completed cleanly. */
  readonly stoppedReason: StoreWriteSkipReason | null;
  /** Underlying disk-full error when `stoppedReason === 'disk_full'`. */
  readonly error?: unknown;
  /** Number of coalesced relevant changes processed across committed chunks. */
  readonly processedCount: number;
  /** Number of bounded SQLite chunk transactions committed. */
  readonly chunksCommitted: number;
  readonly mailEvicted: number;
  readonly contactsEvicted: number;
  readonly calendarEvicted: number;
  readonly tasksEvicted: number;
  readonly notesEvicted: number;
  readonly driveEvicted: number;
  readonly recentItemsRemoved: number;
  /** Multi-message Mail threads that still have remaining messages and should be refetched. */
  readonly mailAffectedThreadIds: readonly string[];
}

export interface CreateSyncReconcileCoordinatorOptions {
  readonly cache: CacheStore;
  readonly queue: StoreWriteQueue;
  readonly fences: TombstoneFenceRegistry;
  readonly onDiskFull?: (error: unknown) => void;
  /** Default bounded chunk size per SQLite transaction (defaults to `StoreWriteQueue`'s default `25`). */
  readonly defaultChunkSize?: number;
  /** Pre-wired per-App read-through store reconciliation delegates (Specs 11–16). */
  readonly storeDelegates?: SyncReconcileStoreDelegates;
  /** Optional injected legacy bulk reconcilers for not-yet-migrated Apps. */
  readonly legacyBulkReconcilers?: LegacyBulkReconcilerDelegates;
  /** Optional static Drive in-flight full-tree prefetch tombstone hook (Spec 14). */
  readonly onDriveTombstones?: DriveTombstoneHook;
}

export interface SyncReconcileCoordinator {
  /**
   * Synchronously records ID-scoped delete/trash tombstones in `TombstoneFenceRegistry`
   * (and notifies registered Drive in-flight prefetch tombstone hooks).
   * Call before `flushRecordedKeys()` triggers active refetches so stale in-flight
   * fetches cannot resurrect deleted rows while post-fence refetches proceed cleanly.
   *
   * Returns the number of tombstoned changes marked.
   */
  markSyncTombstones(changes: readonly StoreSyncChange[]): number;
  /**
   * Reconciles ordered delta changes atomically per resource inside bounded chunked
   * transactions on the shared `StoreWriteQueue` + `serializeCacheFtsWrite` lane,
   * followed by any injected legacy bulk reconcilers for not-yet-migrated Apps.
   */
  reconcileSyncChanges(
    changes: readonly StoreSyncChange[],
    options?: ReconcileSyncChangesOptions,
  ): Promise<ReconcileSyncChangesResult>;
  /**
   * Registers an in-flight Drive full-tree prefetch tombstone hook (Spec 14).
   * Returns an unsubscribe function to detach the hook when the prefetch ends.
   */
  registerDriveTombstoneHook(hook: DriveTombstoneHook): () => void;
  /**
   * Narrow internal seam (Spec 15) returning the subset of `ids` already indexed in
   * `drive_search_items` as folders or non-Markdown files so Notes delta hydration
   * skips non-Note Drive uploads without importing Drive's store or raw SQL.
   */
  lookupKnownNonNoteDriveIds(ids: readonly string[]): Promise<ReadonlySet<string>>;
}

interface ChunkTotals {
  mailEvicted: number;
  contactsEvicted: number;
  calendarEvicted: number;
  tasksEvicted: number;
  notesEvicted: number;
  driveEvicted: number;
  recentItemsRemoved: number;
  readonly mailAffectedThreadIds: string[];
}

function createEmptyChunkTotals(): ChunkTotals {
  return {
    mailEvicted: 0,
    contactsEvicted: 0,
    calendarEvicted: 0,
    tasksEvicted: 0,
    notesEvicted: 0,
    driveEvicted: 0,
    recentItemsRemoved: 0,
    mailAffectedThreadIds: [],
  };
}

function parseStoreAppPillar(pillar: string): StoreAppId | null {
  switch (pillar.trim().toLowerCase()) {
    case 'mail':
      return 'mail';
    case 'contacts':
      return 'contacts';
    case 'calendar':
      return 'calendar';
    case 'tasks':
      return 'tasks';
    case 'notes':
      return 'notes';
    case 'drive':
      return 'drive';
    default:
      return null;
  }
}

function isMailMessageResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_message' ||
    resourceType === 'message' ||
    (resourceType === '' && id.startsWith('msg_'))
  );
}

function isMailConversationResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_conversation' ||
    resourceType === 'conversation' ||
    resourceType === 'thread' ||
    (resourceType === '' && id.startsWith('thr_'))
  );
}

function isMailFolderResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_folder' ||
    resourceType === 'folder' ||
    (resourceType === '' && (id.startsWith('mfl_') || id.startsWith('fld_')))
  );
}

function isMailAccountResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_account' ||
    resourceType === 'account' ||
    (resourceType === '' && (id.startsWith('mac_') || id.startsWith('acc_')))
  );
}

function isContactGroupResourceType(resourceType: string): boolean {
  return resourceType === 'contact_group' || resourceType === 'group';
}

function isCalendarEventResourceType(resourceType: string): boolean {
  return resourceType === 'event' || resourceType === 'calendar_event';
}

function isTaskStageResourceType(resourceType: string): boolean {
  return resourceType === 'column' || resourceType === 'task_column' || resourceType === 'stage';
}

function isDriveItemResourceType(resourceType: string): boolean {
  return resourceType === 'item' || resourceType === 'drive_item' || resourceType === '';
}

function isNoteEntityResourceType(resourceType: string): boolean {
  return resourceType === 'note_metadata' || resourceType === 'note';
}

function canonicalizeResourceType(pillar: StoreAppId, resourceType: string, id: string): string {
  switch (pillar) {
    case 'mail':
      if (isMailMessageResourceType(resourceType, id)) {
        return 'mail_message';
      }
      if (isMailConversationResourceType(resourceType, id)) {
        return 'mail_conversation';
      }
      if (isMailFolderResourceType(resourceType, id)) {
        return 'mail_folder';
      }
      if (isMailAccountResourceType(resourceType, id)) {
        return 'mail_account';
      }
      return resourceType;
    case 'contacts':
      return isContactGroupResourceType(resourceType) ? 'contact_group' : resourceType;
    case 'calendar':
      return isCalendarEventResourceType(resourceType) ? 'event' : resourceType;
    case 'tasks':
      return isTaskStageResourceType(resourceType) ? 'column' : resourceType;
    case 'drive':
      return isDriveItemResourceType(resourceType) ? 'item' : resourceType;
    case 'notes':
      return isNoteEntityResourceType(resourceType) ? 'note' : resourceType;
  }
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function dedupeNonEmptyStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Coalesces repeated `upsert` changes for the same resource within one batch to
 * the latest change before ETag comparison while strictly preserving ordering
 * between reparenting upserts and deletes:
 *
 * - Repeated `upsert`s for the same `(pillar, canonicalResourceType, resourceId)`
 *   (with no intervening `delete` of that same resource) replace the FIRST
 *   occurrence's payload with the LATEST `upsert`, keeping reparenting upserts
 *   strictly before any subsequent delete of a former parent or folder.
 * - A `delete` (or `drive/trash_item` `upsert`) supersedes any earlier `upsert`
 *   of that same resource in the same batch so stale-ETag evictions never erase
 *   folder paths needed for subtree cascade lookup.
 * - Changes after an intervening `delete` of the same resource (for example
 *   `note_pin` pin -> unpin -> pin) remain ordered after that `delete`.
 */
export function coalesceSyncChanges(
  changes: readonly StoreSyncChange[],
): readonly StoreSyncChange[] {
  const output: (StoreSyncChange | null)[] = [];
  const activeUpsertIndexByKey = new Map<string, number>();

  for (const change of changes) {
    const pillar = parseStoreAppPillar(change.pillar);
    if (!pillar) {
      continue;
    }
    const resourceId = change.resource_id.trim();
    if (!resourceId) {
      continue;
    }
    const rawResourceType = change.resource_type.trim().toLowerCase();
    const canonicalType = canonicalizeResourceType(pillar, rawResourceType, resourceId);
    const op = change.op.trim().toLowerCase();
    const key = `${pillar}:${canonicalType}:${resourceId}`;

    if (op === 'upsert') {
      if (pillar === 'drive' && canonicalType === 'trash_item') {
        // Moving an item to Trash supersedes any earlier `drive/item` upsert for the same ID
        // so `drive_search_items` retains the folder path until subtree eviction runs.
        const driveItemKey = `drive:item:${resourceId}`;
        const priorDriveIdx = activeUpsertIndexByKey.get(driveItemKey);
        if (priorDriveIdx !== undefined) {
          output[priorDriveIdx] = null;
          activeUpsertIndexByKey.delete(driveItemKey);
        }
      }

      const existingIdx = activeUpsertIndexByKey.get(key);
      if (existingIdx !== undefined) {
        const previous = output[existingIdx];
        // For `tasks` and `drive`, omitted `parent_id` is semantically meaningful
        // (top-level Task / Workspace root), so always take the latest `parent_id` verbatim.
        // For `mail`, `contacts`, and `calendar`, preserve an earlier `parent_id` only if
        // the newer change omitted `parent_id` completely.
        const merged: StoreSyncChange =
          previous &&
          change.parent_id === undefined &&
          previous.parent_id !== undefined &&
          (pillar === 'mail' || pillar === 'contacts' || pillar === 'calendar')
            ? { ...change, parent_id: previous.parent_id }
            : change;
        output[existingIdx] = merged;
      } else {
        activeUpsertIndexByKey.set(key, output.length);
        output.push(change);
      }
      continue;
    }

    if (op === 'delete') {
      const priorIdx = activeUpsertIndexByKey.get(key);
      if (priorIdx !== undefined) {
        output[priorIdx] = null;
        activeUpsertIndexByKey.delete(key);
      }
      output.push(change);
      continue;
    }

    output.push(change);
  }

  return output.filter((item): item is StoreSyncChange => item !== null);
}

async function removeContactGroupTx(tx: SqliteTransaction, groupId: string): Promise<number> {
  const rows = await tx.getAll<{ contact_id: string; group_ids_json: string }>(
    `SELECT contact_id, group_ids_json
     FROM contacts_search_items
     WHERE EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)`,
    [groupId],
  );
  let updated = 0;
  for (const row of rows) {
    const nextGroups = parseJsonStringArray(row.group_ids_json).filter((id) => id !== groupId);
    const res = await tx.run(
      'UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?',
      [JSON.stringify(nextGroups), row.contact_id],
    );
    updated += res.changes;
  }
  return updated;
}

/**
 * Shared Drive ↔ Notes folder-path subtree lookup and atomic cascade eviction.
 *
 * Looks up the folder path BEFORE evicting either `drive_search_items` or
 * `notes_offline_text` (falling back to a direct child row when the folder
 * itself was not indexed in `drive_search_items`), deletes `recent_opened_items`
 * strictly before evicting `drive_search_items` and `notes_offline_text`, and
 * returns all affected Drive and Note IDs for tombstone hooks and fencing.
 */
export async function evictDriveAndNoteSubtreeInTx(
  tx: SqliteTransaction,
  resourceId: string,
): Promise<DriveAndNoteSubtreeEvictionResult> {
  const trimmedId = resourceId.trim();
  if (!trimmedId) {
    return {
      driveEvicted: 0,
      notesEvicted: 0,
      recentItemsRemoved: 0,
      folderPath: null,
      affectedDriveIds: [],
      affectedNoteIds: [],
    };
  }

  const folderRow = await tx.getFirst<{ kind: string; path: string }>(
    'SELECT kind, path FROM drive_search_items WHERE item_id = ?',
    [trimmedId],
  );
  let folderPath: string | null =
    folderRow && folderRow.kind === 'folder' && folderRow.path
      ? folderRow.path.replace(/\/+$/u, '')
      : null;

  // Fallback when the folder row itself was not cached in `drive_search_items`:
  // derive its path from any direct child in `notes_offline_text` or `drive_search_items`
  // so nested subfolder descendants are evicted cleanly too.
  if (!folderPath && (!folderRow || folderRow.kind === 'folder')) {
    const childNote = await tx.getFirst<{ path: string }>(
      'SELECT path FROM notes_offline_text WHERE parent_id = ? LIMIT 1',
      [trimmedId],
    );
    const childDrive = !childNote
      ? await tx.getFirst<{ path: string }>(
          'SELECT path FROM drive_search_items WHERE parent_id = ? LIMIT 1',
          [trimmedId],
        )
      : null;
    const sampleChildPath = childNote?.path ?? childDrive?.path ?? '';
    const lastSlash = sampleChildPath.lastIndexOf('/');
    if (lastSlash > 0) {
      folderPath = sampleChildPath.slice(0, lastSlash);
    }
  }

  const folderPathPrefix = folderPath ? `${escapeSqlLikePattern(folderPath)}/%` : null;

  const affectedDriveRows = folderPathPrefix
    ? await tx.getAll<{ item_id: string }>(
        `SELECT item_id FROM drive_search_items
         WHERE item_id = ? OR parent_id = ? OR path LIKE ? ESCAPE '\\'`,
        [trimmedId, trimmedId, folderPathPrefix],
      )
    : await tx.getAll<{ item_id: string }>(
        'SELECT item_id FROM drive_search_items WHERE item_id = ? OR parent_id = ?',
        [trimmedId, trimmedId],
      );

  const affectedNoteRows = folderPathPrefix
    ? await tx.getAll<{ note_id: string }>(
        `SELECT note_id FROM notes_offline_text
         WHERE note_id = ? OR parent_id = ? OR note_folder_id = ? OR path LIKE ? ESCAPE '\\'`,
        [trimmedId, trimmedId, trimmedId, folderPathPrefix],
      )
    : await tx.getAll<{ note_id: string }>(
        'SELECT note_id FROM notes_offline_text WHERE note_id = ? OR parent_id = ? OR note_folder_id = ?',
        [trimmedId, trimmedId, trimmedId],
      );

  const affectedDriveIds = dedupeNonEmptyStrings([
    trimmedId,
    ...affectedDriveRows.map((row) => row.item_id),
  ]);
  const affectedNoteIds = dedupeNonEmptyStrings(affectedNoteRows.map((row) => row.note_id));

  let recentItemsRemoved = 0;
  let driveEvicted = 0;
  let notesEvicted = 0;

  if (folderPathPrefix) {
    const recDrive = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'drive'
         AND (item_id = ? OR item_id IN (
           SELECT item_id FROM drive_search_items
           WHERE parent_id = ? OR path LIKE ? ESCAPE '\\'
         ))`,
      [trimmedId, trimmedId, folderPathPrefix],
    );
    recentItemsRemoved += recDrive.changes;

    const recNotes = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'notes'
         AND (item_id = ? OR item_id IN (
           SELECT note_id FROM notes_offline_text
           WHERE parent_id = ? OR note_folder_id = ? OR path LIKE ? ESCAPE '\\'
         ))`,
      [trimmedId, trimmedId, trimmedId, folderPathPrefix],
    );
    recentItemsRemoved += recNotes.changes;

    const delDrive = await tx.run(
      `DELETE FROM drive_search_items
       WHERE item_id = ? OR parent_id = ? OR path LIKE ? ESCAPE '\\'`,
      [trimmedId, trimmedId, folderPathPrefix],
    );
    driveEvicted += delDrive.changes;

    const delNotes = await tx.run(
      `DELETE FROM notes_offline_text
       WHERE note_id = ? OR parent_id = ? OR note_folder_id = ? OR path LIKE ? ESCAPE '\\'`,
      [trimmedId, trimmedId, trimmedId, folderPathPrefix],
    );
    notesEvicted += delNotes.changes;
  } else {
    const rec = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar IN ('drive', 'notes')
         AND (item_id = ?
           OR item_id IN (SELECT item_id FROM drive_search_items WHERE parent_id = ?)
           OR item_id IN (SELECT note_id FROM notes_offline_text WHERE parent_id = ? OR note_folder_id = ?))`,
      [trimmedId, trimmedId, trimmedId, trimmedId],
    );
    recentItemsRemoved += rec.changes;

    const delDrive = await tx.run(
      'DELETE FROM drive_search_items WHERE item_id = ? OR parent_id = ?',
      [trimmedId, trimmedId],
    );
    driveEvicted += delDrive.changes;

    const delNotes = await tx.run(
      'DELETE FROM notes_offline_text WHERE note_id = ? OR parent_id = ? OR note_folder_id = ?',
      [trimmedId, trimmedId, trimmedId],
    );
    notesEvicted += delNotes.changes;
  }

  return {
    driveEvicted,
    notesEvicted,
    recentItemsRemoved,
    folderPath,
    affectedDriveIds,
    affectedNoteIds,
  };
}

/**
 * Narrow internal seam (Spec 15) returning the subset of `ids` already indexed
 * in `drive_search_items` as folders or non-Markdown files so Notes delta
 * hydration skips non-Note Drive uploads without importing Drive's store.
 */
export async function lookupKnownNonNoteDriveIds(
  cache: CacheStore,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const normalized = dedupeNonEmptyStrings(ids);
  if (normalized.length === 0) {
    return new Set<string>();
  }
  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<{ item_id: string }>(
      `SELECT item_id
       FROM drive_search_items
       WHERE item_id IN (SELECT value FROM json_each(?))
         AND (kind <> 'file' OR (extension <> '' AND LOWER(extension) <> 'md'))`,
      [JSON.stringify(normalized)],
    );
    return new Set(rows.map((row) => row.item_id));
  });
}

function makeEmptyResult(
  overrides?: Partial<ReconcileSyncChangesResult>,
): ReconcileSyncChangesResult {
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    processedCount: 0,
    chunksCommitted: 0,
    mailEvicted: 0,
    contactsEvicted: 0,
    calendarEvicted: 0,
    tasksEvicted: 0,
    notesEvicted: 0,
    driveEvicted: 0,
    recentItemsRemoved: 0,
    mailAffectedThreadIds: [],
    ...overrides,
  };
}

function addDelegateResultToChunkTotals(
  pillar: StoreAppId,
  totals: ChunkTotals,
  res: StoreSyncReconcileDelegateResult | void,
): void {
  if (!res) {
    return;
  }
  const primary = res.evicted ?? 0;
  if (pillar === 'mail') {
    totals.mailEvicted += primary;
  } else if (pillar === 'contacts') {
    totals.contactsEvicted += primary;
  } else if (pillar === 'calendar') {
    totals.calendarEvicted += primary;
  } else if (pillar === 'tasks') {
    totals.tasksEvicted += primary;
  }
  totals.driveEvicted +=
    pillar === 'drive' ? (res.driveEvicted ?? primary) : (res.driveEvicted ?? 0);
  totals.notesEvicted +=
    pillar === 'notes' ? (res.notesEvicted ?? primary) : (res.notesEvicted ?? 0);

  if (res.recentItemsRemoved) {
    totals.recentItemsRemoved += res.recentItemsRemoved;
  }
  if (res.mailAffectedThreadIds && res.mailAffectedThreadIds.length > 0) {
    for (const threadId of res.mailAffectedThreadIds) {
      totals.mailAffectedThreadIds.push(threadId);
    }
  }
}

/**
 * Creates the shared sync-reconciliation coordinator (`stores.reconcileSyncChanges`
 * and `stores.markSyncTombstones`) shared by live foreground delta sync / SSE
 * invalidation and headless visible-push warmups.
 */
export function createSyncReconcileCoordinator(
  options: CreateSyncReconcileCoordinatorOptions,
): SyncReconcileCoordinator {
  const {
    cache,
    queue,
    fences,
    onDiskFull,
    defaultChunkSize,
    storeDelegates,
    legacyBulkReconcilers,
  } = options;

  const driveTombstoneHooks = new Set<DriveTombstoneHook>();
  if (options.onDriveTombstones) {
    driveTombstoneHooks.add(options.onDriveTombstones);
  }

  /**
   * Tracks `changes` batches whose tombstones were already synchronously marked
   * via `markSyncTombstones(changes)` before `flushRecordedKeys()`, so running
   * `reconcileSyncChanges(changes)` on the same batch does not advance fence
   * epochs past post-fence refetches.
   */
  const markedBatches = new WeakMap<readonly StoreSyncChange[], ReadonlySet<string>>();

  function notifyDriveTombstones(ids: readonly string[]): void {
    if (driveTombstoneHooks.size === 0) {
      return;
    }
    const deduped = dedupeNonEmptyStrings(ids);
    if (deduped.length === 0) {
      return;
    }
    for (const hook of [...driveTombstoneHooks]) {
      hook(deduped);
    }
  }

  function applyTombstoneFences(
    changes: readonly StoreSyncChange[],
    notifyHooksNow: boolean,
  ): { readonly markedCount: number; readonly driveNotifiedIds: ReadonlySet<string> } {
    let markedCount = 0;
    const driveIdsToNotify: string[] = [];

    for (const change of changes) {
      const pillar = parseStoreAppPillar(change.pillar);
      if (!pillar) {
        continue;
      }
      const id = change.resource_id.trim();
      if (!id) {
        continue;
      }
      const resourceType = change.resource_type.trim().toLowerCase();
      const op = change.op.trim().toLowerCase();

      if (pillar === 'mail' && op === 'delete') {
        if (
          isMailMessageResourceType(resourceType, id) ||
          isMailConversationResourceType(resourceType, id) ||
          isMailFolderResourceType(resourceType, id) ||
          isMailAccountResourceType(resourceType, id)
        ) {
          fences.fenceId('mail', id);
          markedCount += 1;
        }
      } else if (pillar === 'contacts' && op === 'delete') {
        if (resourceType === 'contact' || resourceType === 'address_book') {
          fences.fenceId('contacts', id);
          markedCount += 1;
        }
      } else if (pillar === 'calendar' && op === 'delete') {
        if (isCalendarEventResourceType(resourceType) || resourceType === 'calendar') {
          fences.fenceId('calendar', id);
          markedCount += 1;
        }
      } else if (pillar === 'tasks' && op === 'delete') {
        // Stage (`column`) deletes move Tasks rather than deleting them — never fence Tasks.
        if (resourceType === 'task') {
          fences.fenceId('tasks', id);
          markedCount += 1;
        }
      } else if (pillar === 'drive') {
        if (
          (isDriveItemResourceType(resourceType) && op === 'delete') ||
          (resourceType === 'trash_item' && op === 'upsert')
        ) {
          fences.fenceId('drive', id);
          fences.fenceId('notes', id);
          driveIdsToNotify.push(id);
          markedCount += 1;
        }
      } else if (pillar === 'notes' && op === 'delete') {
        // `note_pin` op='delete' means unpinned, NOT note deleted — never fence.
        if (isNoteEntityResourceType(resourceType) || resourceType === 'note_folder') {
          fences.fenceId('notes', id);
          markedCount += 1;
        }
      }
    }

    const notifiedSet = new Set<string>();
    if (notifyHooksNow && driveIdsToNotify.length > 0) {
      const deduped = dedupeNonEmptyStrings(driveIdsToNotify);
      notifyDriveTombstones(deduped);
      for (const id of deduped) {
        notifiedSet.add(id);
      }
    }

    return { markedCount, driveNotifiedIds: notifiedSet };
  }

  function markSyncTombstones(changes: readonly StoreSyncChange[]): number {
    const { markedCount, driveNotifiedIds } = applyTombstoneFences(changes, true);
    markedBatches.set(changes, driveNotifiedIds);
    return markedCount;
  }

  async function applyBuiltInChangeInTx(
    tx: SqliteTransaction,
    pillar: StoreAppId,
    change: StoreSyncChange,
    totals: ChunkTotals,
    alreadyNotifiedDriveIds: ReadonlySet<string>,
  ): Promise<void> {
    const resourceType = change.resource_type.trim().toLowerCase();
    const op = change.op.trim().toLowerCase();
    const resourceId = change.resource_id.trim();
    const parentId = (change.parent_id ?? '').trim();
    const etag = (change.etag ?? '').trim();

    if (!resourceId) {
      return;
    }

    if (pillar === 'mail') {
      if (isMailMessageResourceType(resourceType, resourceId)) {
        if (op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
            [resourceId],
          );
          totals.recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM mail_search_items WHERE message_id = ?', [
            resourceId,
          ]);
          totals.mailEvicted += del.changes;
        } else if (op === 'upsert' && parentId) {
          // A folder change (move, archive, trash, spam) changes `parent_id`.
          // Evict stale row while preserving grouped Unified View / Mail View rows whose `folder_id` is empty.
          const del = await tx.run(
            "DELETE FROM mail_search_items WHERE message_id = ? AND folder_id <> '' AND folder_id <> ?",
            [resourceId, parentId],
          );
          totals.mailEvicted += del.changes;
        }
      } else if (isMailConversationResourceType(resourceType, resourceId) && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'mail'
             AND (item_id = ? OR item_id IN (SELECT message_id FROM mail_search_items WHERE thread_id = ?))`,
          [resourceId, resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM mail_search_items WHERE thread_id = ?', [resourceId]);
        totals.mailEvicted += del.changes;
      } else if (isMailFolderResourceType(resourceType, resourceId) && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'mail'
             AND item_id IN (SELECT message_id FROM mail_search_items WHERE folder_id = ?)`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM mail_search_items WHERE folder_id = ?', [resourceId]);
        totals.mailEvicted += del.changes;
      } else if (isMailAccountResourceType(resourceType, resourceId) && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'mail'
             AND item_id IN (SELECT message_id FROM mail_search_items WHERE account_id = ?)`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM mail_search_items WHERE account_id = ?', [
          resourceId,
        ]);
        totals.mailEvicted += del.changes;
      }
      return;
    }

    if (pillar === 'contacts') {
      if (resourceType === 'contact') {
        if (op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items WHERE pillar = 'contacts' AND item_id = ?`,
            [resourceId],
          );
          totals.recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM contacts_search_items WHERE contact_id = ?', [
            resourceId,
          ]);
          totals.contactsEvicted += del.changes;
        } else if (op === 'upsert' && parentId) {
          const del = await tx.run(
            'DELETE FROM contacts_search_items WHERE contact_id = ? AND address_book_id <> ?',
            [resourceId, parentId],
          );
          totals.contactsEvicted += del.changes;
        }
      } else if (resourceType === 'address_book' && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'contacts'
             AND item_id IN (SELECT contact_id FROM contacts_search_items WHERE address_book_id = ?)`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM contacts_search_items WHERE address_book_id = ?', [
          resourceId,
        ]);
        totals.contactsEvicted += del.changes;
      } else if (isContactGroupResourceType(resourceType) && op === 'delete') {
        await removeContactGroupTx(tx, resourceId);
      }
      return;
    }

    if (pillar === 'calendar') {
      if (isCalendarEventResourceType(resourceType)) {
        if (op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items WHERE pillar = 'calendar' AND item_id = ?`,
            [resourceId],
          );
          totals.recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM calendar_search_items WHERE event_id = ?', [
            resourceId,
          ]);
          totals.calendarEvicted += del.changes;
        } else if (op === 'upsert') {
          if (parentId) {
            const delMove = await tx.run(
              'DELETE FROM calendar_search_items WHERE event_id = ? AND calendar_id <> ?',
              [resourceId, parentId],
            );
            totals.calendarEvicted += delMove.changes;
          }
          if (etag) {
            const delStale = await tx.run(
              "DELETE FROM calendar_search_items WHERE event_id = ? AND COALESCE(etag, '') <> ?",
              [resourceId, etag],
            );
            totals.calendarEvicted += delStale.changes;
          }
        }
      } else if (resourceType === 'calendar' && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'calendar'
             AND item_id IN (SELECT event_id FROM calendar_search_items WHERE calendar_id = ?)`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM calendar_search_items WHERE calendar_id = ?', [
          resourceId,
        ]);
        totals.calendarEvicted += del.changes;
      }
      return;
    }

    if (pillar === 'tasks') {
      if (resourceType === 'task') {
        if (op === 'delete') {
          const childRows = await tx.getAll<{ task_id: string }>(
            'SELECT task_id FROM tasks_search_items WHERE parent_id = ?',
            [resourceId],
          );
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'tasks'
               AND (item_id = ? OR item_id IN (SELECT task_id FROM tasks_search_items WHERE parent_id = ?))`,
            [resourceId, resourceId],
          );
          totals.recentItemsRemoved += rec.changes;
          const del = await tx.run(
            'DELETE FROM tasks_search_items WHERE task_id = ? OR parent_id = ?',
            [resourceId, resourceId],
          );
          totals.tasksEvicted += del.changes;
          if (childRows.length > 0) {
            fences.fenceIds(
              'tasks',
              childRows.map((row) => row.task_id),
            );
          }
        } else if (op === 'upsert') {
          // Handle reparenting (including omitted/empty `parent_id` when a Subtask is promoted
          // to top-level) BEFORE any same-batch parent delete cascade can match `parent_id`.
          const delReparent = await tx.run(
            "DELETE FROM tasks_search_items WHERE task_id = ? AND COALESCE(parent_id, '') <> ?",
            [resourceId, parentId],
          );
          totals.tasksEvicted += delReparent.changes;
          if (etag) {
            const delStale = await tx.run(
              "DELETE FROM tasks_search_items WHERE task_id = ? AND COALESCE(etag, '') <> ?",
              [resourceId, etag],
            );
            totals.tasksEvicted += delStale.changes;
          }
        }
      } else if (isTaskStageResourceType(resourceType) && op === 'delete') {
        // Stage (`column`) deletes move Tasks rather than deleting them — never cascade into `recent_opened_items`.
        const del = await tx.run('DELETE FROM tasks_search_items WHERE column_id = ?', [
          resourceId,
        ]);
        totals.tasksEvicted += del.changes;
      }
      return;
    }

    if (pillar === 'drive') {
      if (isDriveItemResourceType(resourceType)) {
        if (op === 'delete') {
          const evicted = await evictDriveAndNoteSubtreeInTx(tx, resourceId);
          totals.driveEvicted += evicted.driveEvicted;
          totals.notesEvicted += evicted.notesEvicted;
          totals.recentItemsRemoved += evicted.recentItemsRemoved;

          const descendantDriveIds = evicted.affectedDriveIds.filter((id) => id !== resourceId);
          if (descendantDriveIds.length > 0) {
            fences.fenceIds('drive', descendantDriveIds);
          }
          const descendantNoteIds = evicted.affectedNoteIds.filter((id) => id !== resourceId);
          if (descendantNoteIds.length > 0) {
            fences.fenceIds('notes', descendantNoteIds);
          }

          const hookIds = evicted.affectedDriveIds.filter((id) => !alreadyNotifiedDriveIds.has(id));
          if (hookIds.length > 0) {
            notifyDriveTombstones(hookIds);
          }
        } else if (op === 'upsert') {
          // Omitted `parent_id` means Workspace root; compare against `COALESCE(parent_id, '')`.
          const delDriveMove = await tx.run(
            "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(parent_id, '') <> ?",
            [resourceId, parentId],
          );
          totals.driveEvicted += delDriveMove.changes;
          const delNoteMove = await tx.run(
            "DELETE FROM notes_offline_text WHERE note_id = ? AND COALESCE(parent_id, '') <> ?",
            [resourceId, parentId],
          );
          totals.notesEvicted += delNoteMove.changes;
          if (etag) {
            const delDriveStale = await tx.run(
              "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(etag, '') <> ?",
              [resourceId, etag],
            );
            totals.driveEvicted += delDriveStale.changes;
          }
        }
      } else if (resourceType === 'trash_item' && op === 'upsert') {
        const evicted = await evictDriveAndNoteSubtreeInTx(tx, resourceId);
        totals.driveEvicted += evicted.driveEvicted;
        totals.notesEvicted += evicted.notesEvicted;
        totals.recentItemsRemoved += evicted.recentItemsRemoved;

        const descendantDriveIds = evicted.affectedDriveIds.filter((id) => id !== resourceId);
        if (descendantDriveIds.length > 0) {
          fences.fenceIds('drive', descendantDriveIds);
        }
        const descendantNoteIds = evicted.affectedNoteIds.filter((id) => id !== resourceId);
        if (descendantNoteIds.length > 0) {
          fences.fenceIds('notes', descendantNoteIds);
        }

        const hookIds = evicted.affectedDriveIds.filter((id) => !alreadyNotifiedDriveIds.has(id));
        if (hookIds.length > 0) {
          notifyDriveTombstones(hookIds);
        }
      }
      return;
    }

    if (pillar === 'notes') {
      if (resourceType === 'note_pin') {
        // Pin/unpin toggles `pinned` in place; `op: 'delete'` means unpinned, NOT note deleted.
        await tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
          op === 'delete' ? 0 : 1,
          resourceId,
        ]);
      } else if (resourceType === 'note_folder' && op === 'delete') {
        const childNotes = await tx.getAll<{ note_id: string }>(
          'SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?',
          [resourceId],
        );
        const rec = await tx.run(
          `DELETE FROM recent_opened_items
           WHERE pillar = 'notes'
             AND item_id IN (SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?)`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM notes_offline_text WHERE note_folder_id = ?', [
          resourceId,
        ]);
        totals.notesEvicted += del.changes;
        if (childNotes.length > 0) {
          fences.fenceIds(
            'notes',
            childNotes.map((row) => row.note_id),
          );
        }
      } else if (isNoteEntityResourceType(resourceType) && op === 'delete') {
        const rec = await tx.run(
          `DELETE FROM recent_opened_items WHERE pillar = 'notes' AND item_id = ?`,
          [resourceId],
        );
        totals.recentItemsRemoved += rec.changes;
        const del = await tx.run('DELETE FROM notes_offline_text WHERE note_id = ?', [resourceId]);
        totals.notesEvicted += del.changes;
      }
    }
  }

  async function runGuardedLegacyStep<T>(
    operation: () => Promise<T>,
    diskFullGuard: DiskFullGuard | undefined,
  ): Promise<
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
  > {
    if (diskFullGuard) {
      const res = await diskFullGuard.run(operation);
      return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error };
    }
    const res = await runWithDiskFullGuard(operation, { onDiskFull });
    return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error };
  }

  async function reconcileSyncChanges(
    changes: readonly StoreSyncChange[],
    reconcileOptions?: ReconcileSyncChangesOptions,
  ): Promise<ReconcileSyncChangesResult> {
    const coalesced = coalesceSyncChanges(changes);
    if (coalesced.length === 0) {
      return makeEmptyResult();
    }

    const expectedGeneration = reconcileOptions?.expectedGeneration ?? queue.captureGeneration();
    const signal = reconcileOptions?.signal;
    const diskFullGuard = reconcileOptions?.diskFullGuard;
    const chunkSize = reconcileOptions?.chunkSize ?? defaultChunkSize;

    const priorNotifiedDriveIds = markedBatches.get(changes);
    const alreadyMarked =
      Boolean(reconcileOptions?.tombstonesAlreadyMarked) || priorNotifiedDriveIds !== undefined;

    if (!alreadyMarked) {
      // Fence synchronously before async queueing so stale in-flight fetches are blocked
      // even when callers invoke `reconcileSyncChanges` directly without `markSyncTombstones`.
      // Drive tombstone hooks are notified with `[resourceId, ...descendants]` inside the
      // Drive eviction path so hooks fire once with complete IDs.
      applyTombstoneFences(coalesced, false);
    }

    const alreadyNotifiedDriveIds: ReadonlySet<string> = priorNotifiedDriveIds ?? new Set<string>();

    const enqueueOutcome = await queue.enqueue(
      SYNC_RECONCILE_LANE_KEY,
      async (scope): Promise<ReconcileSyncChangesResult> => {
        const committedChunkDeltas: ChunkTotals[] = [];

        const chunkedResult = await scope.runChunked({
          priority: 'background',
          useFtsLane: true,
          chunkSize,
          items: coalesced,
          writeChunk: async (tx, chunk) => {
            const chunkTotals = createEmptyChunkTotals();
            const delegateContext: StoreSyncReconcileDelegateContext = {
              tx,
              fences,
              evictDriveAndNoteSubtree: evictDriveAndNoteSubtreeInTx,
              notifyDriveTombstones,
            };

            for (const change of chunk) {
              const pillar = parseStoreAppPillar(change.pillar);
              if (!pillar) {
                continue;
              }
              const storeDelegate = storeDelegates?.[pillar];
              if (storeDelegate) {
                const delegateRes = await storeDelegate(change, delegateContext);
                addDelegateResultToChunkTotals(pillar, chunkTotals, delegateRes);
              } else {
                await applyBuiltInChangeInTx(
                  tx,
                  pillar,
                  change,
                  chunkTotals,
                  alreadyNotifiedDriveIds,
                );
              }
            }

            committedChunkDeltas.push(chunkTotals);
          },
        });

        // Sum ONLY chunks that actually committed (excluding any chunk rolled back on COMMIT error).
        let mailEvicted = 0;
        let contactsEvicted = 0;
        let calendarEvicted = 0;
        let tasksEvicted = 0;
        let notesEvicted = 0;
        let driveEvicted = 0;
        let recentItemsRemoved = 0;
        const mailAffectedThreadIds: string[] = [];

        for (
          let i = 0;
          i < chunkedResult.chunksCommitted && i < committedChunkDeltas.length;
          i += 1
        ) {
          const delta = committedChunkDeltas[i]!;
          mailEvicted += delta.mailEvicted;
          contactsEvicted += delta.contactsEvicted;
          calendarEvicted += delta.calendarEvicted;
          tasksEvicted += delta.tasksEvicted;
          notesEvicted += delta.notesEvicted;
          driveEvicted += delta.driveEvicted;
          recentItemsRemoved += delta.recentItemsRemoved;
          for (const threadId of delta.mailAffectedThreadIds) {
            mailAffectedThreadIds.push(threadId);
          }
        }

        if (!chunkedResult.ok) {
          return {
            ok: false,
            skipped: true,
            stoppedReason: chunkedResult.stoppedReason,
            ...(chunkedResult.error !== undefined ? { error: chunkedResult.error } : {}),
            processedCount: chunkedResult.processedCount,
            chunksCommitted: chunkedResult.chunksCommitted,
            mailEvicted,
            contactsEvicted,
            calendarEvicted,
            tasksEvicted,
            notesEvicted,
            driveEvicted,
            recentItemsRemoved,
            mailAffectedThreadIds: dedupeNonEmptyStrings(mailAffectedThreadIds),
          };
        }

        // Phase 2: Run injected legacy bulk reconcilers OUTSIDE `serializeCacheFtsWrite`
        // (so legacy helpers such as `reconcileDriveBulkCacheForSyncChanges`, which call
        // `evictDriveSearchItems` internally, never deadlock the FTS lane) while still
        // serialized on `SYNC_RECONCILE_LANE_KEY` and drained strictly before `storage.close()`.
        if (legacyBulkReconcilers) {
          const legacyByPillar = new Map<StoreAppId, LegacySyncChangeItem[]>();
          for (const change of coalesced) {
            const pillar = parseStoreAppPillar(change.pillar);
            if (!pillar) {
              continue;
            }
            if (storeDelegates?.[pillar]) {
              continue;
            }
            if (!legacyBulkReconcilers[pillar]) {
              continue;
            }
            let list = legacyByPillar.get(pillar);
            if (!list) {
              list = [];
              legacyByPillar.set(pillar, list);
            }
            list.push({ ...change, seq: change.seq ?? 0 });
          }

          for (const [pillar, pillarChanges] of legacyByPillar.entries()) {
            const skipReason = scope.getSkipReason();
            if (skipReason) {
              return {
                ok: false,
                skipped: true,
                stoppedReason: skipReason,
                ...(skipReason === 'disk_full' && diskFullGuard?.error() !== undefined
                  ? { error: diskFullGuard.error() }
                  : {}),
                processedCount: chunkedResult.processedCount,
                chunksCommitted: chunkedResult.chunksCommitted,
                mailEvicted,
                contactsEvicted,
                calendarEvicted,
                tasksEvicted,
                notesEvicted,
                driveEvicted,
                recentItemsRemoved,
                mailAffectedThreadIds: dedupeNonEmptyStrings(mailAffectedThreadIds),
              };
            }

            if (pillar === 'mail' && legacyBulkReconcilers.mail) {
              const mailLegacy = legacyBulkReconcilers.mail;
              const step = await runGuardedLegacyStep(
                () => mailLegacy(cache, pillarChanges),
                diskFullGuard,
              );
              if (!step.ok) {
                return {
                  ok: false,
                  skipped: true,
                  stoppedReason: 'disk_full',
                  error: step.error,
                  processedCount: chunkedResult.processedCount,
                  chunksCommitted: chunkedResult.chunksCommitted,
                  mailEvicted,
                  contactsEvicted,
                  calendarEvicted,
                  tasksEvicted,
                  notesEvicted,
                  driveEvicted,
                  recentItemsRemoved,
                  mailAffectedThreadIds: dedupeNonEmptyStrings(mailAffectedThreadIds),
                };
              }
              const affected = step.value?.affectedThreadIds;
              if (affected && affected.length > 0) {
                for (const threadId of affected) {
                  mailAffectedThreadIds.push(threadId);
                }
              }
            } else {
              const reconciler = legacyBulkReconcilers[pillar];
              if (reconciler) {
                const step = await runGuardedLegacyStep(
                  () => reconciler(cache, pillarChanges),
                  diskFullGuard,
                );
                if (!step.ok) {
                  return {
                    ok: false,
                    skipped: true,
                    stoppedReason: 'disk_full',
                    error: step.error,
                    processedCount: chunkedResult.processedCount,
                    chunksCommitted: chunkedResult.chunksCommitted,
                    mailEvicted,
                    contactsEvicted,
                    calendarEvicted,
                    tasksEvicted,
                    notesEvicted,
                    driveEvicted,
                    recentItemsRemoved,
                    mailAffectedThreadIds: dedupeNonEmptyStrings(mailAffectedThreadIds),
                  };
                }
              }
            }
          }
        }

        return {
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: chunkedResult.processedCount,
          chunksCommitted: chunkedResult.chunksCommitted,
          mailEvicted,
          contactsEvicted,
          calendarEvicted,
          tasksEvicted,
          notesEvicted,
          driveEvicted,
          recentItemsRemoved,
          mailAffectedThreadIds: dedupeNonEmptyStrings(mailAffectedThreadIds),
        };
      },
      {
        expectedGeneration,
        signal,
        diskFullGuard,
      },
    );

    if (enqueueOutcome.skipped) {
      return makeEmptyResult({
        ok: false,
        skipped: true,
        stoppedReason: enqueueOutcome.reason,
        ...(enqueueOutcome.error !== undefined ? { error: enqueueOutcome.error } : {}),
      });
    }

    return enqueueOutcome.value;
  }

  function registerDriveTombstoneHook(hook: DriveTombstoneHook): () => void {
    driveTombstoneHooks.add(hook);
    return () => {
      driveTombstoneHooks.delete(hook);
    };
  }

  return {
    markSyncTombstones,
    reconcileSyncChanges,
    registerDriveTombstoneHook,
    lookupKnownNonNoteDriveIds: (ids) => lookupKnownNonNoteDriveIds(cache, ids),
  };
}
