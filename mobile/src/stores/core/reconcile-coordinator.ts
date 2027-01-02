import type { CacheStore } from '../../storage/cache-db';
import { createDiskFullGuard, type DiskFullGuard } from '../../storage/disk-full';
import type { SqliteTransaction } from '../../storage/types';
import type { FenceToken, TombstoneFenceRegistry } from './tombstone-fence';
import type { StoreAppId, StoreSyncChange, StoreWriteSkipReason } from './types';
import type { StoreWriteQueue } from './write-queue';

/** Shared FIFO lane key used by the sync-reconciliation coordinator on `StoreWriteQueue`. */
export const SYNC_RECONCILE_LANE_KEY = 'sync:reconcile';

/**
 * Callback notified when Drive items/folders are deleted or moved to Trash so
 * an in-flight Drive full-tree prefetch run (Spec 14) never resurrects them.
 */
export type DriveTombstoneHook = (deletedIds: readonly string[]) => void;

/**
 * Callback notified immediately after a Phase 1 chunk commits live Drive `item` /
 * `drive_item` upserts so an in-flight Drive full-tree prefetch run (Spec 14)
 * clears mid-run restores from its `deletedDuringRun` set.
 */
export type DriveLiveUpsertHook = (upsertedIds: readonly string[]) => void;

/**
 * Token returned by synchronous `markSyncTombstones(changes)` capturing the
 * fence epoch and already-notified Drive IDs. Pass via `options.tombstoneMark`
 * to `reconcileSyncChanges` when calling with a copied/sliced changes array
 * (the exact same array reference is also matched automatically via `WeakMap`).
 */
export interface SyncTombstoneMarkToken {
  readonly markEpoch: FenceToken;
  readonly markedCount: number;
  readonly notifiedDriveIds: ReadonlySet<string>;
  readonly alreadyMarked: true;
}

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
  /**
   * Monotonic fence epoch captured synchronously for this batch (`markSyncTombstones`
   * or `reconcileSyncChanges` entry). Pass `{ atEpoch: ctx.markEpoch }` when fencing
   * newly discovered cascaded descendants so post-fence refetches are never falsely dropped.
   */
  readonly markEpoch: FenceToken;
  /**
   * Returns `true` when `entityId` has a later non-delete, non-trash `upsert` in
   * the same coalesced batch, so delegates skip fencing live restored/moved children.
   */
  readonly hasLaterLiveUpsert: (app: StoreAppId, entityId: string) => boolean;
  /** Shared Drive ↔ Notes folder-path lookup and cascade eviction seam (Specs 14–15). */
  readonly evictDriveAndNoteSubtree: (
    tx: SqliteTransaction,
    resourceId: string,
  ) => Promise<DriveAndNoteSubtreeEvictionResult>;
  /**
   * Buffers Drive tombstone IDs for the current chunk and notifies registered Drive
   * in-flight full-tree prefetch tombstone hooks (Spec 14) immediately after the chunk
   * transaction commits (never firing or marking IDs notified if the chunk rolls back).
   * The coordinator already buffers direct Drive delete/trash IDs (deduplicated against
   * `markSyncTombstones`), so delegates only need to call this for newly discovered
   * subtree descendant IDs (duplicate direct IDs are automatically deduplicated).
   */
  readonly notifyDriveTombstones: (deletedIds: readonly string[]) => void;
  /**
   * Registers a synchronous callback to execute in the coordinator's post-commit
   * chunk handler strictly after the current SQLite chunk transaction commits
   * (isolated per callback for synchronous throws so errors never disrupt
   * remaining callbacks or later chunks; never invoked when a chunk rolls back
   * or skips). Calls made after the current chunk's write callback finishes
   * (including from inside a post-commit callback) are ignored.
   */
  readonly onChunkCommitted: (callback: () => void) => void;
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
  /**
   * Mail threads completely evicted during this change (e.g. final message delete,
   * folder delete, or account delete), subtracted from the batch's final
   * `mailAffectedThreadIds` across chunks.
   */
  readonly mailEvictedThreadIds?: readonly string[];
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

export interface LegacyBulkReconcilerOptions {
  readonly diskFullGuard?: DiskFullGuard;
  readonly signal?: AbortSignal;
}

export interface LegacyMailBulkReconcileResult {
  readonly affectedThreadIds?: readonly string[];
}

export type LegacyMailBulkReconciler = (
  cache: CacheStore,
  changes: readonly LegacySyncChangeItem[],
  options?: LegacyBulkReconcilerOptions,
) => Promise<LegacyMailBulkReconcileResult | void>;

export type LegacyPillarBulkReconciler = (
  cache: CacheStore,
  changes: readonly LegacySyncChangeItem[],
  options?: LegacyBulkReconcilerOptions,
) => Promise<void>;

/**
 * Optional injected legacy bulk reconcilers for not-yet-migrated Apps (Specs 13–16).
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
   * Token returned by an earlier synchronous `markSyncTombstones(changes)` call.
   * Preserves `markEpoch` and avoids double-fencing or double-notifying Drive hooks
   * even when `changes` was copied or sliced before calling `reconcileSyncChanges`.
   */
  readonly tombstoneMark?: SyncTombstoneMarkToken;
  /**
   * Set `true` when the caller already invoked `markSyncTombstones(changes)` synchronously
   * without passing `tombstoneMark`. Automatically detected when the exact same `changes`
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
  /** Optional session teardown signal forwarded into legacy bulk reconcilers so in-flight steps abort cleanly. */
  readonly teardownSignal?: AbortSignal;
  /** Default bounded chunk size per SQLite transaction (defaults to `StoreWriteQueue`'s default `25`). */
  readonly defaultChunkSize?: number;
  /** Pre-wired per-App read-through store reconciliation delegates (Specs 11–16). */
  readonly storeDelegates?: SyncReconcileStoreDelegates;
  /** Optional injected legacy bulk reconcilers for not-yet-migrated Apps. */
  readonly legacyBulkReconcilers?: LegacyBulkReconcilerDelegates;
  /** Optional static Drive in-flight full-tree prefetch tombstone hook (Spec 14). */
  readonly onDriveTombstones?: DriveTombstoneHook;
  /** Optional static Drive in-flight full-tree prefetch live-upsert hook (Spec 14). */
  readonly onDriveLiveUpserts?: DriveLiveUpsertHook;
}

export interface SyncReconcileCoordinator {
  /**
   * Synchronously records ID-scoped delete/trash tombstones in `TombstoneFenceRegistry`
   * (and notifies registered Drive in-flight prefetch tombstone hooks).
   * Call before `flushRecordedKeys()` triggers active refetches so stale in-flight
   * fetches cannot resurrect deleted rows while post-fence refetches proceed cleanly.
   *
   * Returns a `SyncTombstoneMarkToken` that may be passed to `reconcileSyncChanges`
   * via `options.tombstoneMark` (or matched automatically when the same `changes`
   * array reference is passed).
   */
  markSyncTombstones(changes: readonly StoreSyncChange[]): SyncTombstoneMarkToken;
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
   * Registers an in-flight Drive full-tree prefetch live-upsert hook (Spec 14),
   * invoked strictly after each Phase 1 chunk commits live Drive `item`/`drive_item`
   * upserts so mid-run restores clear active prefetch `deletedDuringRun` entries.
   * Returns an unsubscribe function to detach the hook when the prefetch ends.
   */
  registerDriveLiveUpsertHook(hook: DriveLiveUpsertHook): () => void;
  /**
   * Narrow internal seam (Specs 14–15) returning the subset of `ids` already cached
   * in `drive_cached_items` or `drive_search_items` (bulk taking precedence on conflict)
   * as folders or non-Markdown files so Notes delta hydration skips non-Note Drive
   * uploads without importing Drive's store or raw SQL. Files with an empty/unknown
   * extension are never classified as non-Note.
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
  readonly mailEvictedThreadIds: string[];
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
    mailEvictedThreadIds: [],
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

function isDriveDirectTombstone(resourceType: string, op: string): boolean {
  return (
    (isDriveItemResourceType(resourceType) && op === 'delete') ||
    (resourceType === 'trash_item' && op === 'upsert')
  );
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

function normalizeParentId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDriveFolderPath(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/u, '');
  return trimmed.length > 0 ? trimmed : null;
}

function deriveParentPathFromChildPath(raw: string | null | undefined): string | null {
  const normalized = normalizeDriveFolderPath(raw);
  if (!normalized) {
    return null;
  }
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) {
    return null;
  }
  return normalized.slice(0, lastSlash);
}

function isPathUnderFolder(candidatePath: string, folderPath: string): boolean {
  return candidatePath === folderPath || candidatePath.startsWith(`${folderPath}/`);
}

function isDirectChildPath(candidatePath: string, folderPath: string): boolean {
  const prefix = `${folderPath}/`;
  if (!candidatePath.startsWith(prefix)) {
    return false;
  }
  const remainder = candidatePath.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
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
 * Computes the highest index in `changes` of a live (non-delete, non-trash,
 * non-pin) `upsert` for each `${app}:${resourceId}` so tombstones never fence
 * an entity or cascaded descendant that is restored or updated later in the
 * same batch.
 */
function indexLastLiveUpserts(changes: readonly StoreSyncChange[]): ReadonlyMap<string, number> {
  const lastIndexByKey = new Map<string, number>();

  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i]!;
    const pillar = parseStoreAppPillar(change.pillar);
    if (!pillar) {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    if (op !== 'upsert') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();

    if (pillar === 'drive') {
      if (isDriveItemResourceType(resourceType)) {
        lastIndexByKey.set(`drive:${id}`, i);
        // A restored/moved Drive Markdown file is also a Note under the same ID.
        lastIndexByKey.set(`notes:${id}`, i);
      }
    } else if (pillar === 'notes') {
      if (isNoteEntityResourceType(resourceType) || resourceType === 'note_folder') {
        lastIndexByKey.set(`notes:${id}`, i);
      }
    } else if (pillar === 'tasks') {
      if (resourceType === 'task') {
        lastIndexByKey.set(`tasks:${id}`, i);
      }
    } else if (pillar === 'calendar') {
      if (isCalendarEventResourceType(resourceType) || resourceType === 'calendar') {
        lastIndexByKey.set(`calendar:${id}`, i);
      }
    } else if (pillar === 'contacts') {
      if (resourceType === 'contact' || resourceType === 'address_book') {
        lastIndexByKey.set(`contacts:${id}`, i);
      }
    } else if (pillar === 'mail') {
      if (
        isMailMessageResourceType(resourceType, id) ||
        isMailConversationResourceType(resourceType, id) ||
        isMailFolderResourceType(resourceType, id) ||
        isMailAccountResourceType(resourceType, id)
      ) {
        lastIndexByKey.set(`mail:${id}`, i);
      }
    }
  }

  return lastIndexByKey;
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
 * - A `drive/trash_item` `delete` (permanent purge or restore from Trash) never
 *   cancels an earlier `drive/trash_item` `upsert`, since `trash_item` `delete`
 *   is a reconciliation no-op and cancelling the upsert would skip subtree eviction.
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
      // Do NOT cancel an earlier `drive/trash_item` upsert when a later `drive/trash_item`
      // delete arrives in the same batch (`trash_item` delete is a no-op and cancelling the
      // upsert would skip subtree eviction).
      if (!(pillar === 'drive' && canonicalType === 'trash_item')) {
        const priorIdx = activeUpsertIndexByKey.get(key);
        if (priorIdx !== undefined) {
          output[priorIdx] = null;
          activeUpsertIndexByKey.delete(key);
        }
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
 * Looks up the folder path across `drive_cached_items`, `drive_search_items`, and
 * direct children in `notes_offline_text`, `drive_search_items`, or `drive_cached_items`
 * BEFORE evicting either `drive_search_items` or `notes_offline_text`, unions both
 * Drive tables into `affectedDriveIds` and `recent_opened_items` cascade deletes
 * (strictly before row deletion), excludes any path-prefix match whose known
 * `parent_id` chain no longer passes through the deleted folder, and runs a
 * multi-level `parent_id` BFS across both Drive tables when no folder path exists.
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

  const bulkFolderRow = await tx.getFirst<{ readonly kind: string; readonly path: string }>(
    'SELECT kind, path FROM drive_cached_items WHERE item_id = ?',
    [trimmedId],
  );
  const searchFolderRow = await tx.getFirst<{ readonly kind: string; readonly path: string }>(
    'SELECT kind, path FROM drive_search_items WHERE item_id = ?',
    [trimmedId],
  );

  const mayBeFolder = bulkFolderRow
    ? bulkFolderRow.kind === 'folder'
    : searchFolderRow
      ? searchFolderRow.kind === 'folder'
      : true;

  let folderPath: string | null = null;
  if (mayBeFolder) {
    if (bulkFolderRow?.kind === 'folder') {
      folderPath = normalizeDriveFolderPath(bulkFolderRow.path);
    }
    if (!folderPath && searchFolderRow?.kind === 'folder') {
      folderPath = normalizeDriveFolderPath(searchFolderRow.path);
    }
  }

  // Helper to ensure a child-derived candidate folder path is not already owned by
  // a different cached folder (or contradicted by direct children belonging to another
  // folder ID), preventing a moved-in child with a stale old path from hijacking an
  // unrelated folder's subtree.
  const isChildDerivedPathOwnedByOtherFolder = async (candidatePath: string): Promise<boolean> => {
    const bulkOwner = await tx.getFirst<{ readonly item_id: string }>(
      `SELECT item_id FROM drive_cached_items
       WHERE kind = 'folder' AND item_id <> ? AND RTRIM(path, '/') = ?
       LIMIT 1`,
      [trimmedId, candidatePath],
    );
    if (bulkOwner) {
      return true;
    }
    const searchOwner = await tx.getFirst<{ readonly item_id: string }>(
      `SELECT item_id FROM drive_search_items
       WHERE kind = 'folder' AND item_id <> ? AND RTRIM(path, '/') = ?
       LIMIT 1`,
      [trimmedId, candidatePath],
    );
    if (searchOwner) {
      return true;
    }

    const candidatePrefix = `${escapeSqlLikePattern(candidatePath)}/%`;
    const bulkSiblings = await tx.getAll<{
      readonly parent_id: string;
      readonly path: string;
    }>(
      `SELECT parent_id, path FROM drive_cached_items
       WHERE path LIKE ? ESCAPE '\\'`,
      [candidatePrefix],
    );
    for (const row of bulkSiblings) {
      const normalized = normalizeDriveFolderPath(row.path);
      if (!normalized || !isDirectChildPath(normalized, candidatePath)) {
        continue;
      }
      const p = normalizeParentId(row.parent_id);
      if (p !== null && p !== trimmedId) {
        return true;
      }
    }

    const searchSiblings = await tx.getAll<{
      readonly item_id: string;
      readonly parent_id: string | null;
      readonly path: string;
    }>(
      `SELECT item_id, parent_id, path FROM drive_search_items
       WHERE path LIKE ? ESCAPE '\\'`,
      [candidatePrefix],
    );
    for (const row of searchSiblings) {
      const normalized = normalizeDriveFolderPath(row.path);
      if (!normalized || !isDirectChildPath(normalized, candidatePath)) {
        continue;
      }
      const p = normalizeParentId(row.parent_id);
      if (p !== null && p !== trimmedId) {
        return true;
      }
    }

    const noteSiblings = await tx.getAll<{
      readonly parent_id: string | null;
      readonly path: string;
    }>(
      `SELECT parent_id, path FROM notes_offline_text
       WHERE path LIKE ? ESCAPE '\\'`,
      [candidatePrefix],
    );
    for (const row of noteSiblings) {
      const normalized = normalizeDriveFolderPath(row.path);
      if (!normalized || !isDirectChildPath(normalized, candidatePath)) {
        continue;
      }
      const p = normalizeParentId(row.parent_id);
      if (p !== null && p !== trimmedId) {
        return true;
      }
    }

    return false;
  };

  // Fallback when the folder row itself was not cached with a path: derive its path
  // from any direct child in `drive_cached_items`, `notes_offline_text`, or
  // `drive_search_items` so nested subfolder descendants are evicted cleanly too.
  if (!folderPath && mayBeFolder) {
    const bulkChildren = await tx.getAll<{ readonly path: string }>(
      "SELECT path FROM drive_cached_items WHERE parent_id = ? AND path <> ''",
      [trimmedId],
    );
    for (const child of bulkChildren) {
      const candidate = deriveParentPathFromChildPath(child.path);
      if (candidate && !(await isChildDerivedPathOwnedByOtherFolder(candidate))) {
        folderPath = candidate;
        break;
      }
    }
  }
  if (!folderPath && mayBeFolder) {
    const noteChildren = await tx.getAll<{
      readonly note_id: string;
      readonly path: string;
    }>("SELECT note_id, path FROM notes_offline_text WHERE parent_id = ? AND path <> ''", [
      trimmedId,
    ]);
    for (const child of noteChildren) {
      const bulkSelf = await tx.getFirst<{ readonly parent_id: string }>(
        'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
        [child.note_id],
      );
      if (bulkSelf && normalizeParentId(bulkSelf.parent_id) !== trimmedId) {
        continue;
      }
      const candidate = deriveParentPathFromChildPath(child.path);
      if (candidate && !(await isChildDerivedPathOwnedByOtherFolder(candidate))) {
        folderPath = candidate;
        break;
      }
    }
  }
  if (!folderPath && mayBeFolder) {
    const searchChildren = await tx.getAll<{
      readonly item_id: string;
      readonly path: string;
    }>("SELECT item_id, path FROM drive_search_items WHERE parent_id = ? AND path <> ''", [
      trimmedId,
    ]);
    for (const child of searchChildren) {
      const bulkSelf = await tx.getFirst<{ readonly parent_id: string }>(
        'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
        [child.item_id],
      );
      if (bulkSelf && normalizeParentId(bulkSelf.parent_id) !== trimmedId) {
        continue;
      }
      const candidate = deriveParentPathFromChildPath(child.path);
      if (candidate && !(await isChildDerivedPathOwnedByOtherFolder(candidate))) {
        folderPath = candidate;
        break;
      }
    }
  }

  const bfsDriveIds = new Set<string>([trimmedId]);
  let frontier: string[] = [trimmedId];

  while (frontier.length > 0) {
    const frontierSet = new Set(frontier);
    const frontierJson = JSON.stringify(frontier);

    const bulkChildren = await tx.getAll<{ readonly item_id: string }>(
      `SELECT item_id FROM drive_cached_items
       WHERE parent_id IN (SELECT value FROM json_each(?))`,
      [frontierJson],
    );
    const searchChildren = await tx.getAll<{ readonly item_id: string }>(
      `SELECT item_id FROM drive_search_items
       WHERE parent_id IN (SELECT value FROM json_each(?))`,
      [frontierJson],
    );

    const bulkChildIds = new Set<string>();
    const nextFrontier: string[] = [];

    for (const row of bulkChildren) {
      const childId = row.item_id.trim();
      if (!childId) {
        continue;
      }
      bulkChildIds.add(childId);
      if (!bfsDriveIds.has(childId)) {
        bfsDriveIds.add(childId);
        nextFrontier.push(childId);
      }
    }

    const searchOnlyIds = dedupeNonEmptyStrings(
      searchChildren
        .map((row) => row.item_id)
        .filter((id) => !bulkChildIds.has(id) && !bfsDriveIds.has(id)),
    );

    if (searchOnlyIds.length > 0) {
      const bulkOverrideRows = await tx.getAll<{
        readonly item_id: string;
        readonly parent_id: string;
      }>(
        `SELECT item_id, parent_id FROM drive_cached_items
         WHERE item_id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(searchOnlyIds)],
      );
      const bulkOverrideById = new Map<string, string | null>();
      for (const row of bulkOverrideRows) {
        bulkOverrideById.set(row.item_id, normalizeParentId(row.parent_id));
      }

      for (const childId of searchOnlyIds) {
        const bulkParent = bulkOverrideById.get(childId);
        // If `drive_cached_items` has a row whose parent (including Drive root `null`)
        // is outside the current BFS frontier, bulk takes precedence (the item moved away).
        if (bulkParent !== undefined && (bulkParent === null || !frontierSet.has(bulkParent))) {
          continue;
        }
        if (!bfsDriveIds.has(childId)) {
          bfsDriveIds.add(childId);
          nextFrontier.push(childId);
        }
      }
    }

    frontier = nextFrontier;
  }

  const folderPathPrefix = folderPath ? `${escapeSqlLikePattern(folderPath)}/%` : null;

  interface CachedDriveNode {
    readonly found: boolean;
    readonly parentId: string | null;
    readonly path: string;
  }

  const driveNodeCache = new Map<string, CachedDriveNode>();
  const resolveDriveNode = async (id: string): Promise<CachedDriveNode> => {
    const cached = driveNodeCache.get(id);
    if (cached) {
      return cached;
    }
    const bulkRow = await tx.getFirst<{ readonly parent_id: string; readonly path: string }>(
      'SELECT parent_id, path FROM drive_cached_items WHERE item_id = ?',
      [id],
    );
    if (bulkRow) {
      const node: CachedDriveNode = {
        found: true,
        parentId: normalizeParentId(bulkRow.parent_id),
        path: normalizeDriveFolderPath(bulkRow.path) ?? '',
      };
      driveNodeCache.set(id, node);
      return node;
    }
    const searchRow = await tx.getFirst<{
      readonly parent_id: string | null;
      readonly path: string;
    }>('SELECT parent_id, path FROM drive_search_items WHERE item_id = ?', [id]);
    if (searchRow) {
      const node: CachedDriveNode = {
        found: true,
        parentId: normalizeParentId(searchRow.parent_id),
        path: normalizeDriveFolderPath(searchRow.path) ?? '',
      };
      driveNodeCache.set(id, node);
      return node;
    }
    const missing: CachedDriveNode = { found: false, parentId: null, path: '' };
    driveNodeCache.set(id, missing);
    return missing;
  };

  /**
   * Walks known `parent_id` pointers across `drive_cached_items` and `drive_search_items`
   * to verify whether a path-prefix (or stale `note_folder_id`) match is still inside the
   * deleted folder. Returns `false` if the known chain terminates at Drive root, loops
   * without hitting `bfsDriveIds`, reaches a cached folder outside `targetFolderPath`, or
   * contradicts a direct-child path of `targetFolderPath`.
   */
  const isCandidateStillUnderDeletedFolder = async (
    candidateId: string,
    initialParentId: string | null,
    initialPath: string,
    targetFolderPath: string | null,
  ): Promise<boolean> => {
    const visited = new Set<string>([candidateId]);
    let currentParentId = initialParentId;
    let currentPath = normalizeDriveFolderPath(initialPath) ?? '';

    while (true) {
      if (currentParentId !== null && bfsDriveIds.has(currentParentId)) {
        return true;
      }
      if (currentParentId === null) {
        return false;
      }
      if (visited.has(currentParentId)) {
        return false;
      }
      visited.add(currentParentId);

      const parentNode = await resolveDriveNode(currentParentId);
      if (!parentNode.found) {
        if (targetFolderPath) {
          if (currentPath !== '' && !isPathUnderFolder(currentPath, targetFolderPath)) {
            return false;
          }
          if (isDirectChildPath(currentPath, targetFolderPath)) {
            return false;
          }
        }
        return true;
      }

      currentParentId = parentNode.parentId;
      currentPath = parentNode.path;
    }
  };

  const affectedDriveSet = new Set<string>(bfsDriveIds);
  if (folderPath && folderPathPrefix) {
    const bulkPrefixRows = await tx.getAll<{
      readonly item_id: string;
      readonly parent_id: string;
      readonly path: string;
    }>(
      `SELECT item_id, parent_id, path FROM drive_cached_items
       WHERE path LIKE ? ESCAPE '\\'`,
      [folderPathPrefix],
    );
    const searchPrefixRows = await tx.getAll<{
      readonly item_id: string;
      readonly parent_id: string | null;
      readonly path: string;
    }>(
      `SELECT item_id, parent_id, path FROM drive_search_items
       WHERE path LIKE ? ESCAPE '\\'`,
      [folderPathPrefix],
    );

    // Seed node cache and merge path-prefix candidates with bulk taking precedence over search.
    const prefixCandidates = new Map<
      string,
      { readonly parentId: string | null; readonly path: string }
    >();
    for (const row of bulkPrefixRows) {
      const parentId = normalizeParentId(row.parent_id);
      const normalizedPath = normalizeDriveFolderPath(row.path) ?? '';
      driveNodeCache.set(row.item_id, { found: true, parentId, path: normalizedPath });
      if (!affectedDriveSet.has(row.item_id)) {
        prefixCandidates.set(row.item_id, { parentId, path: normalizedPath });
      }
    }
    for (const row of searchPrefixRows) {
      if (affectedDriveSet.has(row.item_id) || prefixCandidates.has(row.item_id)) {
        continue;
      }
      const existingBulk = await resolveDriveNode(row.item_id);
      if (existingBulk.found) {
        prefixCandidates.set(row.item_id, {
          parentId: existingBulk.parentId,
          path: existingBulk.path || normalizeDriveFolderPath(row.path) || '',
        });
      } else {
        const parentId = normalizeParentId(row.parent_id);
        const normalizedPath = normalizeDriveFolderPath(row.path) ?? '';
        driveNodeCache.set(row.item_id, { found: true, parentId, path: normalizedPath });
        prefixCandidates.set(row.item_id, { parentId, path: normalizedPath });
      }
    }

    for (const [candidateId, candidate] of prefixCandidates.entries()) {
      if (
        await isCandidateStillUnderDeletedFolder(
          candidateId,
          candidate.parentId,
          candidate.path,
          folderPath,
        )
      ) {
        affectedDriveSet.add(candidateId);
      }
    }
  }

  const bfsIdsJson = JSON.stringify([...bfsDriveIds]);
  const bfsNoteRows = await tx.getAll<{
    readonly note_id: string;
    readonly parent_id: string | null;
    readonly note_folder_id: string | null;
    readonly path: string;
  }>(
    `SELECT note_id, parent_id, note_folder_id, path FROM notes_offline_text
     WHERE note_id IN (SELECT value FROM json_each(?))
        OR parent_id IN (SELECT value FROM json_each(?))
        OR note_folder_id IN (SELECT value FROM json_each(?))`,
    [bfsIdsJson, bfsIdsJson, bfsIdsJson],
  );
  const affectedNoteSet = new Set<string>();
  const checkedNoteIds = new Set<string>();

  for (const row of bfsNoteRows) {
    checkedNoteIds.add(row.note_id);
    if (bfsDriveIds.has(row.note_id)) {
      affectedNoteSet.add(row.note_id);
      continue;
    }
    const bulkSelf = await tx.getFirst<{ readonly parent_id: string }>(
      'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
      [row.note_id],
    );
    const bulkSelfParent = bulkSelf ? normalizeParentId(bulkSelf.parent_id) : undefined;
    if (
      bulkSelfParent !== undefined &&
      (bulkSelfParent === null || !bfsDriveIds.has(bulkSelfParent))
    ) {
      if (
        bulkSelfParent !== null &&
        (await isCandidateStillUnderDeletedFolder(
          row.note_id,
          bulkSelfParent,
          row.path,
          folderPath,
        ))
      ) {
        affectedNoteSet.add(row.note_id);
      }
      continue;
    }
    const noteParentId = normalizeParentId(row.parent_id);
    if (noteParentId === null) {
      // Matched via `note_folder_id IN bfsDriveIds` with no `parent_id` override.
      affectedNoteSet.add(row.note_id);
      continue;
    }
    if (bfsDriveIds.has(noteParentId)) {
      affectedNoteSet.add(row.note_id);
      continue;
    }
    // Matched via `note_folder_id IN bfsDriveIds` while `parent_id` points elsewhere:
    // verify the known `parent_id` chain still passes through the deleted folder.
    if (await isCandidateStillUnderDeletedFolder(row.note_id, noteParentId, row.path, folderPath)) {
      affectedNoteSet.add(row.note_id);
    }
  }

  if (folderPath && folderPathPrefix) {
    const notePrefixRows = await tx.getAll<{
      readonly note_id: string;
      readonly parent_id: string | null;
      readonly note_folder_id: string | null;
      readonly path: string;
    }>(
      `SELECT note_id, parent_id, note_folder_id, path FROM notes_offline_text
       WHERE path LIKE ? ESCAPE '\\'`,
      [folderPathPrefix],
    );
    for (const row of notePrefixRows) {
      if (affectedNoteSet.has(row.note_id) || checkedNoteIds.has(row.note_id)) {
        continue;
      }
      const bulkSelf = await tx.getFirst<{ readonly parent_id: string }>(
        'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
        [row.note_id],
      );
      if (bulkSelf) {
        const bulkParentId = normalizeParentId(bulkSelf.parent_id);
        if (
          await isCandidateStillUnderDeletedFolder(row.note_id, bulkParentId, row.path, folderPath)
        ) {
          affectedNoteSet.add(row.note_id);
        }
        continue;
      }
      const noteParentId = normalizeParentId(row.parent_id);
      const noteFolderId = normalizeParentId(row.note_folder_id);
      const knownNoteParent = noteParentId ?? noteFolderId;
      if (knownNoteParent === null) {
        const searchSelf = await tx.getFirst<{ readonly parent_id: string | null }>(
          'SELECT parent_id FROM drive_search_items WHERE item_id = ?',
          [row.note_id],
        );
        if (!searchSelf) {
          // Note has no parent recorded anywhere (`parent_id` null, `note_folder_id` null,
          // and no Drive bulk/search row): treat ancestry as unknown so verified folder-path
          // eviction matches base behavior rather than falsely assuming Drive root.
          affectedNoteSet.add(row.note_id);
          continue;
        }
        if (
          await isCandidateStillUnderDeletedFolder(
            row.note_id,
            normalizeParentId(searchSelf.parent_id),
            row.path,
            folderPath,
          )
        ) {
          affectedNoteSet.add(row.note_id);
        }
        continue;
      }
      if (
        await isCandidateStillUnderDeletedFolder(row.note_id, knownNoteParent, row.path, folderPath)
      ) {
        affectedNoteSet.add(row.note_id);
      }
    }
  }

  const affectedDriveIds = dedupeNonEmptyStrings([trimmedId, ...affectedDriveSet]);
  const affectedNoteIds = dedupeNonEmptyStrings([...affectedNoteSet]);

  let recentItemsRemoved = 0;
  let driveEvicted = 0;
  let notesEvicted = 0;

  const affectedDriveIdsJson = JSON.stringify(affectedDriveIds);
  const recDrive = await tx.run(
    `DELETE FROM recent_opened_items
     WHERE pillar = 'drive'
       AND item_id IN (SELECT value FROM json_each(?))`,
    [affectedDriveIdsJson],
  );
  recentItemsRemoved += recDrive.changes;

  const recentNoteIds = dedupeNonEmptyStrings([...affectedDriveIds, ...affectedNoteIds]);
  const recNotes = await tx.run(
    `DELETE FROM recent_opened_items
     WHERE pillar = 'notes'
       AND item_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(recentNoteIds)],
  );
  recentItemsRemoved += recNotes.changes;

  const delDrive = await tx.run(
    `DELETE FROM drive_search_items
     WHERE item_id IN (SELECT value FROM json_each(?))`,
    [affectedDriveIdsJson],
  );
  driveEvicted += delDrive.changes;

  const noteIdsToDelete = dedupeNonEmptyStrings([trimmedId, ...affectedNoteIds]);
  const delNotes = await tx.run(
    `DELETE FROM notes_offline_text
     WHERE note_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(noteIdsToDelete)],
  );
  notesEvicted += delNotes.changes;

  return {
    driveEvicted,
    notesEvicted,
    recentItemsRemoved,
    folderPath,
    affectedDriveIds,
    affectedNoteIds,
  };
}

function extractDriveExtensionFromName(name: string): string {
  const trimmed = name.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return '';
  }
  return trimmed.slice(lastDot + 1).toLowerCase();
}

function isNonNoteBulkDriveRow(row: {
  readonly kind: string;
  readonly name: string;
  readonly path: string;
}): boolean {
  if (row.kind !== 'file') {
    return true;
  }
  const trimmedName = row.name.trim();
  const baseName = trimmedName || (row.path.trim().replace(/\/+$/u, '').split('/').pop() ?? '');
  const ext = extractDriveExtensionFromName(baseName);
  return ext !== '' && ext !== 'md';
}

function isNonNoteSearchDriveRow(row: {
  readonly kind: string;
  readonly extension: string;
}): boolean {
  if (row.kind !== 'file') {
    return true;
  }
  const ext = row.extension.trim().replace(/^\.+/u, '').toLowerCase();
  return ext !== '' && ext !== 'md';
}

/**
 * Narrow internal seam (Specs 14–15) returning the subset of `ids` already cached
 * in `drive_cached_items` or `drive_search_items` (bulk taking precedence on conflict)
 * as folders or non-Markdown files so Notes delta hydration skips non-Note Drive
 * uploads without importing Drive's store. Files with an empty/unknown extension
 * are never classified as non-Note.
 */
export async function lookupKnownNonNoteDriveIds(
  cache: CacheStore,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const normalized = dedupeNonEmptyStrings(ids);
  if (normalized.length === 0) {
    return new Set<string>();
  }
  const idsJson = JSON.stringify(normalized);
  return cache.withDatabase(async (db) => {
    const bulkRows = await db.getAll<{
      readonly item_id: string;
      readonly kind: string;
      readonly name: string;
      readonly path: string;
    }>(
      `SELECT item_id, kind, name, path
       FROM drive_cached_items
       WHERE item_id IN (SELECT value FROM json_each(?))`,
      [idsJson],
    );

    const resolvedByBulk = new Set<string>();
    const nonNoteIds = new Set<string>();

    for (const row of bulkRows) {
      resolvedByBulk.add(row.item_id);
      if (isNonNoteBulkDriveRow(row)) {
        nonNoteIds.add(row.item_id);
      }
    }

    const searchRows = await db.getAll<{
      readonly item_id: string;
      readonly kind: string;
      readonly extension: string;
    }>(
      `SELECT item_id, kind, extension
       FROM drive_search_items
       WHERE item_id IN (SELECT value FROM json_each(?))`,
      [idsJson],
    );

    for (const row of searchRows) {
      if (resolvedByBulk.has(row.item_id)) {
        continue;
      }
      if (isNonNoteSearchDriveRow(row)) {
        nonNoteIds.add(row.item_id);
      }
    }

    return nonNoteIds;
  });
}

function buildReconcileResult(params: {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly processedCount: number;
  readonly chunksCommitted: number;
  readonly totals: ChunkTotals;
  readonly deletedMailThreadIds?: ReadonlySet<string>;
}): ReconcileSyncChangesResult {
  const dedupedAffected = dedupeNonEmptyStrings(params.totals.mailAffectedThreadIds);
  let mailAffectedThreadIds = dedupedAffected;
  if (
    dedupedAffected.length > 0 &&
    ((params.deletedMailThreadIds && params.deletedMailThreadIds.size > 0) ||
      params.totals.mailEvictedThreadIds.length > 0)
  ) {
    const excluded = new Set<string>(params.deletedMailThreadIds ?? []);
    for (const threadId of dedupeNonEmptyStrings(params.totals.mailEvictedThreadIds)) {
      excluded.add(threadId);
    }
    mailAffectedThreadIds = dedupedAffected.filter((threadId) => !excluded.has(threadId));
  }
  return {
    ok: params.ok,
    skipped: params.skipped,
    stoppedReason: params.stoppedReason,
    ...(params.error !== undefined ? { error: params.error } : {}),
    processedCount: params.processedCount,
    chunksCommitted: params.chunksCommitted,
    mailEvicted: params.totals.mailEvicted,
    contactsEvicted: params.totals.contactsEvicted,
    calendarEvicted: params.totals.calendarEvicted,
    tasksEvicted: params.totals.tasksEvicted,
    notesEvicted: params.totals.notesEvicted,
    driveEvicted: params.totals.driveEvicted,
    recentItemsRemoved: params.totals.recentItemsRemoved,
    mailAffectedThreadIds,
  };
}

function collectDeletedMailThreadIds(
  coalesced: readonly StoreSyncChange[],
  lastLiveUpsertIndex: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const deleted = new Set<string>();
  for (let i = 0; i < coalesced.length; i += 1) {
    const change = coalesced[i]!;
    if (parseStoreAppPillar(change.pillar) !== 'mail') {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    if (op !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (!isMailConversationResourceType(resourceType, id)) {
      continue;
    }
    const lastLiveIdx = lastLiveUpsertIndex.get(`mail:${id}`);
    if (lastLiveIdx !== undefined && lastLiveIdx > i) {
      continue;
    }
    deleted.add(id);
  }
  return deleted;
}

function makeEmptyResult(
  overrides?: Partial<{
    readonly ok: boolean;
    readonly skipped: boolean;
    readonly stoppedReason: StoreWriteSkipReason | null;
    readonly error?: unknown;
  }>,
): ReconcileSyncChangesResult {
  return buildReconcileResult({
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    processedCount: 0,
    chunksCommitted: 0,
    totals: createEmptyChunkTotals(),
  });
}

function addDelegateResultToChunkTotals(
  pillar: StoreAppId,
  totals: ChunkTotals,
  res: StoreSyncReconcileDelegateResult | void,
  hasLaterLiveUpsert?: (app: StoreAppId, entityId: string) => boolean,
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
  if (res.mailEvictedThreadIds && res.mailEvictedThreadIds.length > 0) {
    for (const rawThreadId of res.mailEvictedThreadIds) {
      const threadId = rawThreadId.trim();
      if (threadId && !hasLaterLiveUpsert?.('mail', threadId)) {
        totals.mailEvictedThreadIds.push(threadId);
      }
    }
  }
}

function collectDirectDriveTombstoneIds(changes: readonly StoreSyncChange[]): string[] {
  const ids: string[] = [];
  for (const change of changes) {
    if (parseStoreAppPillar(change.pillar) !== 'drive') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    const op = change.op.trim().toLowerCase();
    if (isDriveDirectTombstone(resourceType, op)) {
      ids.push(id);
    }
  }
  return dedupeNonEmptyStrings(ids);
}

/**
 * Links up to two optional `AbortSignal`s into a single signal that aborts when
 * either input aborts, returning a `cleanup` callback to detach listeners.
 */
export function createLinkedAbortSignal(
  callerSignal?: AbortSignal,
  teardownSignal?: AbortSignal,
): { readonly signal?: AbortSignal; readonly cleanup: () => void } {
  if (!callerSignal && !teardownSignal) {
    return { signal: undefined, cleanup: () => undefined };
  }
  if (!callerSignal) {
    return { signal: teardownSignal, cleanup: () => undefined };
  }
  if (!teardownSignal || callerSignal === teardownSignal) {
    return { signal: callerSignal, cleanup: () => undefined };
  }

  const controller = new AbortController();
  if (callerSignal.aborted || teardownSignal.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }

  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  callerSignal.addEventListener('abort', onAbort, { once: true });
  teardownSignal.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener('abort', onAbort);
      teardownSignal.removeEventListener('abort', onAbort);
    },
  };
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
    teardownSignal,
    defaultChunkSize,
    storeDelegates,
    legacyBulkReconcilers,
  } = options;

  const driveTombstoneHooks = new Set<DriveTombstoneHook>();
  if (options.onDriveTombstones) {
    driveTombstoneHooks.add(options.onDriveTombstones);
  }
  const driveLiveUpsertHooks = new Set<DriveLiveUpsertHook>();
  if (options.onDriveLiveUpserts) {
    driveLiveUpsertHooks.add(options.onDriveLiveUpserts);
  }

  /**
   * Tracks `changes` batches whose tombstones were already synchronously marked
   * via `markSyncTombstones(changes)` before `flushRecordedKeys()`, so running
   * `reconcileSyncChanges(changes)` on the same batch preserves `markEpoch` and
   * never double-fences or double-notifies Drive hooks.
   */
  const markedBatches = new WeakMap<readonly StoreSyncChange[], SyncTombstoneMarkToken>();

  function notifyDriveTombstones(ids: readonly string[]): void {
    if (driveTombstoneHooks.size === 0) {
      return;
    }
    const deduped = dedupeNonEmptyStrings(ids);
    if (deduped.length === 0) {
      return;
    }
    for (const hook of [...driveTombstoneHooks]) {
      try {
        hook(deduped);
      } catch {
        // Isolate observer callback failures so remaining hooks and chunks still run.
      }
    }
  }

  function notifyDriveLiveUpserts(ids: readonly string[]): void {
    if (driveLiveUpsertHooks.size === 0) {
      return;
    }
    const deduped = dedupeNonEmptyStrings(ids);
    if (deduped.length === 0) {
      return;
    }
    for (const hook of [...driveLiveUpsertHooks]) {
      try {
        hook(deduped);
      } catch {
        // Isolate observer callback failures so remaining hooks and chunks still run.
      }
    }
  }

  function applyTombstoneFences(
    changes: readonly StoreSyncChange[],
    notifyHooksNow: boolean,
  ): SyncTombstoneMarkToken {
    const markEpoch = fences.captureFetchToken();
    const lastLiveUpsertIndex = indexLastLiveUpserts(changes);
    const hasLaterLive = (app: StoreAppId, id: string, idx: number): boolean => {
      const lastIdx = lastLiveUpsertIndex.get(`${app}:${id}`);
      return lastIdx !== undefined && lastIdx > idx;
    };

    let markedCount = 0;
    const driveIdsToNotify: string[] = [];

    for (let i = 0; i < changes.length; i += 1) {
      const change = changes[i]!;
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
          (isMailMessageResourceType(resourceType, id) ||
            isMailConversationResourceType(resourceType, id) ||
            isMailFolderResourceType(resourceType, id) ||
            isMailAccountResourceType(resourceType, id)) &&
          !hasLaterLive('mail', id, i)
        ) {
          fences.fenceId('mail', id, { atEpoch: markEpoch });
          markedCount += 1;
        }
      } else if (pillar === 'contacts' && op === 'delete') {
        if (
          (resourceType === 'contact' || resourceType === 'address_book') &&
          !hasLaterLive('contacts', id, i)
        ) {
          fences.fenceId('contacts', id, { atEpoch: markEpoch });
          markedCount += 1;
        }
      } else if (pillar === 'calendar' && op === 'delete') {
        if (
          (isCalendarEventResourceType(resourceType) || resourceType === 'calendar') &&
          !hasLaterLive('calendar', id, i)
        ) {
          fences.fenceId('calendar', id, { atEpoch: markEpoch });
          markedCount += 1;
        }
      } else if (pillar === 'tasks' && op === 'delete') {
        // Stage (`column`) deletes move Tasks rather than deleting them — never fence Tasks.
        if (resourceType === 'task' && !hasLaterLive('tasks', id, i)) {
          fences.fenceId('tasks', id, { atEpoch: markEpoch });
          markedCount += 1;
        }
      } else if (pillar === 'drive') {
        if (isDriveDirectTombstone(resourceType, op)) {
          let fencedAny = false;
          if (!hasLaterLive('drive', id, i)) {
            fences.fenceId('drive', id, { atEpoch: markEpoch });
            fencedAny = true;
            driveIdsToNotify.push(id);
          }
          if (!hasLaterLive('notes', id, i)) {
            fences.fenceId('notes', id, { atEpoch: markEpoch });
            fencedAny = true;
          }
          if (fencedAny) {
            markedCount += 1;
          }
        }
      } else if (pillar === 'notes' && op === 'delete') {
        // `note_pin` op='delete' means unpinned, NOT note deleted — never fence.
        if (
          (isNoteEntityResourceType(resourceType) || resourceType === 'note_folder') &&
          !hasLaterLive('notes', id, i)
        ) {
          fences.fenceId('notes', id, { atEpoch: markEpoch });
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

    return {
      markEpoch,
      markedCount,
      notifiedDriveIds: notifiedSet,
      alreadyMarked: true,
    };
  }

  function markSyncTombstones(changes: readonly StoreSyncChange[]): SyncTombstoneMarkToken {
    const token = applyTombstoneFences(changes, true);
    markedBatches.set(changes, token);
    return token;
  }

  async function applyBuiltInChangeInTx(
    tx: SqliteTransaction,
    pillar: StoreAppId,
    change: StoreSyncChange,
    totals: ChunkTotals,
    markEpoch: FenceToken,
    hasLaterLiveUpsert: (app: StoreAppId, entityId: string) => boolean,
    notifyDriveTombstonesOnce: (ids: readonly string[]) => void,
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
          const childIdsToFence = childRows
            .map((row) => row.task_id)
            .filter((id) => !hasLaterLiveUpsert('tasks', id));
          if (childIdsToFence.length > 0) {
            fences.fenceIds('tasks', childIdsToFence, { atEpoch: markEpoch });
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
      if (isDriveDirectTombstone(resourceType, op)) {
        const evicted = await evictDriveAndNoteSubtreeInTx(tx, resourceId);
        totals.driveEvicted += evicted.driveEvicted;
        totals.notesEvicted += evicted.notesEvicted;
        totals.recentItemsRemoved += evicted.recentItemsRemoved;

        const descendantDriveIds = evicted.affectedDriveIds.filter(
          (id) => id !== resourceId && !hasLaterLiveUpsert('drive', id),
        );
        if (descendantDriveIds.length > 0) {
          fences.fenceIds('drive', descendantDriveIds, { atEpoch: markEpoch });
        }
        const descendantNoteIds = evicted.affectedNoteIds.filter(
          (id) => id !== resourceId && !hasLaterLiveUpsert('notes', id),
        );
        if (descendantNoteIds.length > 0) {
          fences.fenceIds('notes', descendantNoteIds, { atEpoch: markEpoch });
        }

        const hookIds = evicted.affectedDriveIds.filter((id) => !hasLaterLiveUpsert('drive', id));
        if (hookIds.length > 0) {
          notifyDriveTombstonesOnce(hookIds);
        }
      } else if (isDriveItemResourceType(resourceType) && op === 'upsert') {
        // Omitted `parent_id` means Workspace root; compare against `COALESCE(parent_id, '')`.
        // Update `drive_cached_items.parent_id` and `item_json.parent_id` in place while
        // preserving `path` so a subsequent same-batch or cross-batch delete of the old
        // parent excludes the moved item via ancestry verification.
        const bulkRow = await tx.getFirst<{
          readonly parent_id: string;
          readonly item_json: string;
        }>('SELECT parent_id, item_json FROM drive_cached_items WHERE item_id = ?', [resourceId]);
        if (bulkRow && (bulkRow.parent_id ?? '').trim() !== parentId) {
          let nextItemJson = bulkRow.item_json;
          try {
            const parsed: unknown = JSON.parse(bulkRow.item_json);
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const nextRecord: Record<string, unknown> = {
                ...(parsed as Record<string, unknown>),
              };
              if (parentId) {
                nextRecord.parent_id = parentId;
              } else {
                delete nextRecord.parent_id;
              }
              nextItemJson = JSON.stringify(nextRecord);
            }
          } catch {
            // Preserve raw item_json when malformed.
          }
          await tx.run(
            'UPDATE drive_cached_items SET parent_id = ?, item_json = ? WHERE item_id = ?',
            [parentId, nextItemJson, resourceId],
          );
        }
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
        const childIdsToFence = childNotes
          .map((row) => row.note_id)
          .filter((id) => !hasLaterLiveUpsert('notes', id));
        if (childIdsToFence.length > 0) {
          fences.fenceIds('notes', childIdsToFence, { atEpoch: markEpoch });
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
    effectiveGuard: DiskFullGuard,
  ): Promise<
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
  > {
    const res = await effectiveGuard.run(operation);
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

    const explicitToken = reconcileOptions?.tombstoneMark ?? markedBatches.get(changes);
    let markEpoch: FenceToken;
    const notifiedDriveIdsInRun = new Set<string>();

    if (explicitToken) {
      markEpoch = explicitToken.markEpoch;
      for (const id of explicitToken.notifiedDriveIds) {
        notifiedDriveIdsInRun.add(id);
      }
    } else if (reconcileOptions?.tombstonesAlreadyMarked) {
      markEpoch = fences.currentEpoch() || fences.captureFetchToken();
      // Caller already ran `markSyncTombstones` without passing the token — avoid double-firing
      // Drive tombstone hooks for direct Drive tombstones while still allowing newly discovered
      // subtree descendants to notify hooks.
      for (const id of collectDirectDriveTombstoneIds(coalesced)) {
        notifiedDriveIdsInRun.add(id);
      }
    } else {
      // Fence synchronously before async queueing so stale in-flight fetches are blocked
      // even when callers invoke `reconcileSyncChanges` directly without `markSyncTombstones`.
      // Drive tombstone hooks are notified once inside Phase 1 with `[resourceId, ...descendants]`.
      const directToken = applyTombstoneFences(coalesced, false);
      markEpoch = directToken.markEpoch;
    }

    const notifyDriveTombstonesOnce = (ids: readonly string[]): void => {
      const fresh = dedupeNonEmptyStrings(ids).filter((id) => !notifiedDriveIdsInRun.has(id));
      if (fresh.length === 0) {
        return;
      }
      for (const id of fresh) {
        notifiedDriveIdsInRun.add(id);
      }
      notifyDriveTombstones(fresh);
    };

    const lastLiveUpsertIndex = indexLastLiveUpserts(coalesced);
    const deletedMailThreadIds = collectDeletedMailThreadIds(coalesced, lastLiveUpsertIndex);

    const enqueueOutcome = await queue.enqueue(
      SYNC_RECONCILE_LANE_KEY,
      async (scope): Promise<ReconcileSyncChangesResult> => {
        const committedChunkDeltas: ChunkTotals[] = [];
        let processedBeforeChunk = 0;

        type PendingChunkDriveNotification =
          | { readonly kind: 'tombstone'; readonly ids: readonly string[] }
          | { readonly kind: 'live_upsert'; readonly ids: string[] };
        let pendingChunkNotifications: PendingChunkDriveNotification[] = [];
        let pendingChunkCommitCallbacks: (() => void)[] = [];

        const bufferDriveTombstones = (ids: readonly string[]): void => {
          const deduped = dedupeNonEmptyStrings(ids);
          if (deduped.length > 0) {
            pendingChunkNotifications.push({ kind: 'tombstone', ids: deduped });
          }
        };

        const bufferDriveLiveUpsert = (id: string): void => {
          const trimmed = id.trim();
          if (!trimmed) {
            return;
          }
          const last = pendingChunkNotifications[pendingChunkNotifications.length - 1];
          if (last && last.kind === 'live_upsert') {
            last.ids.push(trimmed);
          } else {
            pendingChunkNotifications.push({ kind: 'live_upsert', ids: [trimmed] });
          }
        };

        const chunkedResult = await scope.runChunked({
          priority: 'background',
          useFtsLane: true,
          chunkSize,
          items: coalesced,
          writeChunk: async (tx, chunk) => {
            const chunkStartIdx = processedBeforeChunk;
            const chunkTotals = createEmptyChunkTotals();
            pendingChunkNotifications = [];
            const currentChunkCommitCallbacks: (() => void)[] = [];
            pendingChunkCommitCallbacks = currentChunkCommitCallbacks;
            let chunkOpen = true;
            const registerChunkCommitted = (callback: () => void): void => {
              if (chunkOpen) {
                currentChunkCommitCallbacks.push(callback);
              }
            };

            try {
              for (let localIdx = 0; localIdx < chunk.length; localIdx += 1) {
                const change = chunk[localIdx]!;
                const globalIdx = chunkStartIdx + localIdx;
                const pillar = parseStoreAppPillar(change.pillar);
                if (!pillar) {
                  continue;
                }
                const hasLaterLiveUpsert = (app: StoreAppId, entityId: string): boolean => {
                  const lastIdx = lastLiveUpsertIndex.get(`${app}:${entityId}`);
                  return lastIdx !== undefined && lastIdx > globalIdx;
                };

                const resourceId = change.resource_id.trim();
                const resourceType = change.resource_type.trim().toLowerCase();
                const op = change.op.trim().toLowerCase();

                const storeDelegate = storeDelegates?.[pillar];
                if (storeDelegate) {
                  // Ensure direct Drive delete/trash tombstones notify registered Drive
                  // tombstone hooks consistently after chunk commit even when a Drive
                  // store delegate owns eviction.
                  if (
                    pillar === 'drive' &&
                    resourceId &&
                    isDriveDirectTombstone(resourceType, op) &&
                    !hasLaterLiveUpsert('drive', resourceId)
                  ) {
                    bufferDriveTombstones([resourceId]);
                  }
                  const delegateContext: StoreSyncReconcileDelegateContext = {
                    tx,
                    fences,
                    markEpoch,
                    hasLaterLiveUpsert,
                    evictDriveAndNoteSubtree: evictDriveAndNoteSubtreeInTx,
                    notifyDriveTombstones: bufferDriveTombstones,
                    onChunkCommitted: registerChunkCommitted,
                  };
                  const delegateRes = await storeDelegate(change, delegateContext);
                  addDelegateResultToChunkTotals(
                    pillar,
                    chunkTotals,
                    delegateRes,
                    hasLaterLiveUpsert,
                  );
                } else {
                  await applyBuiltInChangeInTx(
                    tx,
                    pillar,
                    change,
                    chunkTotals,
                    markEpoch,
                    hasLaterLiveUpsert,
                    bufferDriveTombstones,
                  );
                }

                if (
                  pillar === 'drive' &&
                  resourceId &&
                  op === 'upsert' &&
                  isDriveItemResourceType(resourceType)
                ) {
                  bufferDriveLiveUpsert(resourceId);
                }
              }

              processedBeforeChunk += chunk.length;
              committedChunkDeltas.push(chunkTotals);
            } catch (error) {
              pendingChunkNotifications = [];
              pendingChunkCommitCallbacks = [];
              throw error;
            } finally {
              chunkOpen = false;
            }
          },
          onChunkCommitted: () => {
            const notifications = pendingChunkNotifications;
            pendingChunkNotifications = [];
            const commitCallbacks = pendingChunkCommitCallbacks;
            pendingChunkCommitCallbacks = [];
            for (const entry of notifications) {
              if (entry.kind === 'tombstone') {
                notifyDriveTombstonesOnce(entry.ids);
              } else {
                // Skip emitting live-upsert notifications for any ID that was fenced at or
                // after this batch's `markEpoch` (e.g. a newer overlapping delete batch),
                // so a stale queued upsert never clears a newer delete from `deletedDuringRun`.
                const liveUpserts = dedupeNonEmptyStrings(entry.ids).filter(
                  (id) => !fences.isIdFenced('drive', id, markEpoch),
                );
                if (liveUpserts.length > 0) {
                  for (const id of liveUpserts) {
                    notifiedDriveIdsInRun.delete(id);
                  }
                  notifyDriveLiveUpserts(liveUpserts);
                }
              }
            }
            for (const callback of commitCallbacks) {
              try {
                callback();
              } catch {
                // Isolate post-commit callback failures so remaining callbacks and chunks still run.
              }
            }
          },
        });

        // Sum ONLY chunks that actually committed (excluding any chunk rolled back on COMMIT error).
        const totals = createEmptyChunkTotals();
        for (
          let i = 0;
          i < chunkedResult.chunksCommitted && i < committedChunkDeltas.length;
          i += 1
        ) {
          const delta = committedChunkDeltas[i]!;
          totals.mailEvicted += delta.mailEvicted;
          totals.contactsEvicted += delta.contactsEvicted;
          totals.calendarEvicted += delta.calendarEvicted;
          totals.tasksEvicted += delta.tasksEvicted;
          totals.notesEvicted += delta.notesEvicted;
          totals.driveEvicted += delta.driveEvicted;
          totals.recentItemsRemoved += delta.recentItemsRemoved;
          for (const threadId of delta.mailAffectedThreadIds) {
            totals.mailAffectedThreadIds.push(threadId);
          }
          for (const threadId of delta.mailEvictedThreadIds) {
            totals.mailEvictedThreadIds.push(threadId);
          }
        }

        if (!chunkedResult.ok) {
          return buildReconcileResult({
            ok: false,
            skipped: true,
            stoppedReason: chunkedResult.stoppedReason,
            ...(chunkedResult.error !== undefined ? { error: chunkedResult.error } : {}),
            processedCount: chunkedResult.processedCount,
            chunksCommitted: chunkedResult.chunksCommitted,
            totals,
            deletedMailThreadIds,
          });
        }

        const checkLegacySkip = (
          activeGuard?: DiskFullGuard,
        ): {
          readonly reason: StoreWriteSkipReason;
          readonly error?: unknown;
        } | null => {
          if (queue.isTearingDown() || teardownSignal?.aborted) {
            return { reason: 'teardown' };
          }
          if (signal?.aborted) {
            return { reason: 'aborted' };
          }
          if (cache.getRebuildGeneration() !== expectedGeneration) {
            return { reason: 'stale_generation' };
          }
          if (activeGuard?.isDiskFull()) {
            return { reason: 'disk_full', error: activeGuard.error() };
          }
          const scopeSkip = scope.getSkipReason();
          if (scopeSkip) {
            return {
              reason: scopeSkip,
              ...(scopeSkip === 'disk_full' && activeGuard?.error() !== undefined
                ? { error: activeGuard.error() }
                : {}),
            };
          }
          return null;
        };

        // Phase 2: Run injected legacy bulk reconcilers OUTSIDE `serializeCacheFtsWrite`
        // (so legacy helpers that call flat FTS eviction helpers internally never deadlock
        // the FTS lane) while still serialized on `SYNC_RECONCILE_LANE_KEY` and drained
        // strictly before `storage.close()`.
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

          if (legacyByPillar.size > 0) {
            const effectiveLegacyGuard = diskFullGuard ?? createDiskFullGuard({ onDiskFull });
            const linkedSignal = createLinkedAbortSignal(signal, teardownSignal);
            const legacyOptions: LegacyBulkReconcilerOptions = {
              diskFullGuard: effectiveLegacyGuard,
              ...(linkedSignal.signal ? { signal: linkedSignal.signal } : {}),
            };

            try {
              for (const [pillar, pillarChanges] of legacyByPillar.entries()) {
                const preSkip = checkLegacySkip(effectiveLegacyGuard);
                if (preSkip) {
                  return buildReconcileResult({
                    ok: false,
                    skipped: true,
                    stoppedReason: preSkip.reason,
                    ...(preSkip.error !== undefined ? { error: preSkip.error } : {}),
                    processedCount: chunkedResult.processedCount,
                    chunksCommitted: chunkedResult.chunksCommitted,
                    totals,
                    deletedMailThreadIds,
                  });
                }

                if (pillar === 'mail' && legacyBulkReconcilers.mail) {
                  const mailLegacy = legacyBulkReconcilers.mail;
                  const step = await runGuardedLegacyStep(
                    () => mailLegacy(cache, pillarChanges, legacyOptions),
                    effectiveLegacyGuard,
                  );
                  if (!step.ok) {
                    return buildReconcileResult({
                      ok: false,
                      skipped: true,
                      stoppedReason: 'disk_full',
                      error: step.error,
                      processedCount: chunkedResult.processedCount,
                      chunksCommitted: chunkedResult.chunksCommitted,
                      totals,
                      deletedMailThreadIds,
                    });
                  }
                  const affected = step.value?.affectedThreadIds;
                  if (affected && affected.length > 0) {
                    for (const threadId of affected) {
                      totals.mailAffectedThreadIds.push(threadId);
                    }
                  }
                } else {
                  const reconciler = legacyBulkReconcilers[pillar];
                  if (reconciler) {
                    const step = await runGuardedLegacyStep(
                      () => reconciler(cache, pillarChanges, legacyOptions),
                      effectiveLegacyGuard,
                    );
                    if (!step.ok) {
                      return buildReconcileResult({
                        ok: false,
                        skipped: true,
                        stoppedReason: 'disk_full',
                        error: step.error,
                        processedCount: chunkedResult.processedCount,
                        chunksCommitted: chunkedResult.chunksCommitted,
                        totals,
                        deletedMailThreadIds,
                      });
                    }
                  }
                }

                // Re-check AFTER every legacy reconciler step (including the final step)
                // so a rebuild, abort, teardown, or tripped disk-full guard occurring during
                // the last legacy reconciler never silently reports `ok: true` while still
                // preserving any partial `mailAffectedThreadIds` collected before disk-full.
                const postSkip = checkLegacySkip(effectiveLegacyGuard);
                if (postSkip) {
                  return buildReconcileResult({
                    ok: false,
                    skipped: true,
                    stoppedReason: postSkip.reason,
                    ...(postSkip.error !== undefined ? { error: postSkip.error } : {}),
                    processedCount: chunkedResult.processedCount,
                    chunksCommitted: chunkedResult.chunksCommitted,
                    totals,
                    deletedMailThreadIds,
                  });
                }
              }
            } finally {
              linkedSignal.cleanup();
            }
          }
        }

        return buildReconcileResult({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: chunkedResult.processedCount,
          chunksCommitted: chunkedResult.chunksCommitted,
          totals,
          deletedMailThreadIds,
        });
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

  function registerDriveLiveUpsertHook(hook: DriveLiveUpsertHook): () => void {
    driveLiveUpsertHooks.add(hook);
    return () => {
      driveLiveUpsertHooks.delete(hook);
    };
  }

  return {
    markSyncTombstones,
    reconcileSyncChanges,
    registerDriveTombstoneHook,
    registerDriveLiveUpsertHook,
    lookupKnownNonNoteDriveIds: (ids) => lookupKnownNonNoteDriveIds(cache, ids),
  };
}
