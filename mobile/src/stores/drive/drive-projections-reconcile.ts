import type { DriveFolderLayout, DriveItem } from '../../drive';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { SqliteTransaction } from '../../storage/types';
import type { StoreCoreBundle } from '../core/index';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteSkipReason } from '../core/types';
import {
  DRIVE_FETCH_DEFAULT_CHUNK_SIZE,
  filterDriveItemsForWrite,
  persistDriveCacheWriteSafely,
} from './drive-fetches';
import {
  DRIVE_DEFAULT_WRITE_LANE,
  clearCachedDriveFolderListedTx,
  clearCachedDriveFoldersOnlyListedTx,
  clearCachedDriveTreeCompleteTx,
  dedupeDriveIds,
  deleteCachedDriveFolderLayoutTx,
  deleteDriveBulkItemsTx,
  driveCachedFolderLayoutKey,
  driveCachedFolderListedKey,
  driveCachedFoldersOnlyListedKey,
  evictDriveSubtreeInTx,
  markCachedDriveFolderListedTx,
  markCachedDriveFoldersOnlyListedTx,
  markDriveFolderTreeDirtyTx,
  pruneCachedDriveViewSnapshotsTx,
  upsertDriveBulkAndSearchItemsTx,
  writeCachedDriveFolderLayoutTx,
  type DriveSubtreeEvictionResult,
} from './drive-sqlite';
import type { DriveWriteOrderTracker } from './drive-write-epoch';

export interface DriveProjectionsReconcileDeps {
  readonly core: StoreCoreBundle;
  readonly writeOrder: DriveWriteOrderTracker;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /**
   * Optional post-commit tombstone observer invoked after `evictSubtree` commits
   * so an active Drive full-tree prefetch never resurrects evicted items or
   * descendants.
   */
  readonly onDriveTombstones?: (deletedIds: readonly string[]) => void;
  /**
   * Optional synchronous post-commit observer invoked strictly after a replayed
   * folder path-prefix rewrite commits updates to `notes_offline_text`,
   * receiving the rewritten Note IDs and write token (never firing when zero
   * Note rows changed or on transaction rollback).
   */
  readonly onNotePathsRewritten?: (noteIds: readonly string[], writeToken: FenceToken) => void;
}

export interface UpsertCachedDriveItemsOptions {
  readonly fenceToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
  readonly chunkSize?: number;
  readonly excludeIds?: ReadonlySet<string>;
  readonly syncGeneration?: string;
}

export interface UpsertCachedDriveItemsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly scheduled?: boolean;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
}

export interface ProjectReplayedDriveItemOptions {
  /** Monotonic fence token captured strictly before dispatching the replay request. */
  readonly fenceToken: FenceToken;
  /** Cache rebuild generation captured strictly before dispatching the replay request. */
  readonly expectedGeneration: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface ProjectReplayedDriveItemResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly invalidItem?: boolean;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
  readonly pathPrefixRewritten: boolean;
  readonly rewrittenBulkCount: number;
  readonly rewrittenSearchCount: number;
  readonly rewrittenNotesCount: number;
  readonly fallbackApplied: boolean;
}

export interface EvictDriveSubtreeOptions {
  /** When `true` (default), synchronously fences targets and discovered descendants in `'drive'` and `'notes'`. */
  readonly fence?: boolean;
  /** When `true` (default), prunes Recent/Starred snapshots atomically in the same transaction. */
  readonly pruneSnapshots?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface EvictDriveSubtreeResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly bulkDeleted: number;
  readonly searchDeleted: number;
  readonly notesDeleted: number;
  readonly recentItemsRemoved: number;
  readonly snapshotsUpdated: number;
  readonly affectedDriveIds: readonly string[];
  readonly affectedNoteIds: readonly string[];
  readonly deletedFolderPaths: readonly string[];
}

export interface MarkDriveTreeIncompleteOptions {
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
  /** Optional folder IDs (`null` for root) whose `folder-listed` and `folders-listed` markers should also be cleared. */
  readonly clearFolderListedIds?: readonly (string | null)[];
}

export interface DriveMetadataWriteResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly written: boolean;
  readonly droppedByFence: boolean;
  readonly droppedByStale: boolean;
}

export interface MarkDriveFolderListedOptions {
  /** When `true`, writes `drive:cached:folders-listed:*`; otherwise writes `drive:cached:folder-listed:*`. */
  readonly foldersOnly?: boolean;
  readonly fenceToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface WriteDriveFolderLayoutOptions {
  readonly fenceToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface DriveSyncReconcileDelegateDeps {
  readonly now?: () => string;
}

export interface DriveProjectionOperations {
  readonly upsertCachedItems: (
    items: readonly DriveItem[],
    options?: UpsertCachedDriveItemsOptions,
  ) => Promise<UpsertCachedDriveItemsResult>;
  readonly projectReplayedItem: (
    item: DriveItem,
    options: ProjectReplayedDriveItemOptions,
  ) => Promise<ProjectReplayedDriveItemResult>;
  readonly evictSubtree: (
    ids: readonly string[] | string,
    options?: EvictDriveSubtreeOptions,
  ) => Promise<EvictDriveSubtreeResult>;
  readonly markTreeIncomplete: (
    options?: MarkDriveTreeIncompleteOptions,
  ) => Promise<DriveMetadataWriteResult>;
  readonly markFolderListed: (
    folderId: string | null,
    options?: MarkDriveFolderListedOptions,
  ) => Promise<DriveMetadataWriteResult>;
  readonly writeFolderLayout: (
    folderId: string,
    layout: DriveFolderLayout | null | undefined,
    options?: WriteDriveFolderLayoutOptions,
  ) => Promise<DriveMetadataWriteResult>;
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;
}

// -----------------------------------------------------------------------------
// Shared pure normalization & validation helpers
// -----------------------------------------------------------------------------

function normalizeDrivePath(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().replace(/\/+$/u, '') : '';
}

function stripLeadingSlashes(value: string): string {
  return value.replace(/^\/+/u, '');
}

function normalizeParentId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isPathUnderFolderCanonical(candidatePath: string, folderPath: string): boolean {
  const canonicalCandidate = stripLeadingSlashes(normalizeDrivePath(candidatePath));
  const canonicalFolder = stripLeadingSlashes(normalizeDrivePath(folderPath));
  if (!canonicalCandidate || !canonicalFolder) {
    return false;
  }
  return (
    canonicalCandidate === canonicalFolder || canonicalCandidate.startsWith(`${canonicalFolder}/`)
  );
}

function isDirectChildPathCanonical(candidatePath: string, folderPath: string): boolean {
  const canonicalCandidate = stripLeadingSlashes(normalizeDrivePath(candidatePath));
  const canonicalFolder = stripLeadingSlashes(normalizeDrivePath(folderPath));
  if (!canonicalCandidate || !canonicalFolder) {
    return false;
  }
  const prefix = `${canonicalFolder}/`;
  if (!canonicalCandidate.startsWith(prefix)) {
    return false;
  }
  const remainder = canonicalCandidate.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
}

function rewritePathPrefix(rawPath: string, oldPath: string, newPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith(`${oldPath}/`)) {
    return `${newPath}${trimmed.slice(oldPath.length)}`;
  }
  const canonicalOld = stripLeadingSlashes(oldPath);
  const canonicalNew = stripLeadingSlashes(newPath);
  if (!canonicalOld || !canonicalNew) {
    return null;
  }
  const hadLeadingSlash = trimmed.startsWith('/');
  const canonicalRow = stripLeadingSlashes(trimmed);
  if (canonicalRow.startsWith(`${canonicalOld}/`)) {
    const rewrittenCanonical = `${canonicalNew}${canonicalRow.slice(canonicalOld.length)}`;
    return hadLeadingSlash ? `/${rewrittenCanonical}` : rewrittenCanonical;
  }
  return null;
}

function dedupeItemsLastWins(items: readonly DriveItem[]): DriveItem[] {
  if (items.length === 0) {
    return [];
  }
  const lastIndexById = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]?.id?.trim();
    if (id) {
      lastIndexById.set(id, i);
    }
  }
  const out: DriveItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const id = item?.id?.trim();
    if (item && id && lastIndexById.get(id) === i) {
      out.push(item);
    }
  }
  return out;
}

function commitDriveWriteTracking(
  deps: Pick<DriveProjectionsReconcileDeps, 'core' | 'writeOrder'>,
  itemIds: readonly string[],
  fenceToken: FenceToken,
): void {
  if (itemIds.length === 0) {
    return;
  }
  deps.writeOrder.recordCommitted(itemIds, fenceToken);
  for (const id of itemIds) {
    deps.core.fences.supersedeId('drive', id, fenceToken);
  }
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

/**
 * Runtime type guard verifying that a replay payload is a complete snake_case
 * `DriveItem` (rejecting partial camelCase recovery objects such as
 * `RemoteDriveItemInfo`, `{ id }`, `{ id, write_etag }`, or `202` job bodies).
 */
export function isCompleteDriveItem(value: unknown): value is DriveItem {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.trim().length === 0) {
    return false;
  }
  if (record.kind !== 'folder' && record.kind !== 'file') {
    return false;
  }
  if (typeof record.name !== 'string' || record.name.trim().length === 0) {
    return false;
  }
  if (
    typeof record.path !== 'string' ||
    stripLeadingSlashes(normalizeDrivePath(record.path)).length === 0
  ) {
    return false;
  }
  if (typeof record.hidden !== 'boolean' || typeof record.starred !== 'boolean') {
    return false;
  }
  if (
    typeof record.size_bytes !== 'number' ||
    !Number.isFinite(record.size_bytes) ||
    record.size_bytes < 0
  ) {
    return false;
  }
  if (
    record.parent_id !== undefined &&
    record.parent_id !== null &&
    typeof record.parent_id !== 'string'
  ) {
    return false;
  }
  return true;
}

// -----------------------------------------------------------------------------
// 1. upsertCachedItems
// -----------------------------------------------------------------------------

/**
 * Atomically upserts Drive items into both `drive_cached_items` and
 * `drive_search_items` inside bounded `useFtsLane: true` transactions on the
 * shared `StoreWriteQueue`, enforcing rebuild generation, `'drive'` tombstone
 * fences (self + `parent_id`), and per-ID write-order epochs.
 */
export async function upsertCachedDriveItemsInStore(
  deps: DriveProjectionsReconcileDeps,
  items: readonly DriveItem[],
  options?: UpsertCachedDriveItemsOptions,
): Promise<UpsertCachedDriveItemsResult> {
  const deduped = dedupeItemsLastWins(items);
  if (deduped.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<UpsertCachedDriveItemsResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options?.backgroundCacheWrite,
    async (scope) => {
      let totalWritten = 0;
      let totalFencedDropped = 0;
      let totalStaleDropped = 0;

      let pendingKeptIds: string[] = [];
      let pendingWritten = 0;
      let pendingFencedDropped = 0;
      let pendingStaleDropped = 0;

      const chunked = await scope.runChunked({
        items: deduped,
        chunkSize: options?.chunkSize ?? DRIVE_FETCH_DEFAULT_CHUNK_SIZE,
        writeChunk: async (tx, chunk) => {
          pendingKeptIds = [];
          pendingWritten = 0;
          pendingFencedDropped = 0;
          pendingStaleDropped = 0;

          const filtered = filterDriveItemsForWrite(
            chunk,
            fenceToken,
            fences,
            deps.writeOrder,
            options?.excludeIds,
          );
          pendingFencedDropped = filtered.fencedDropped.length;
          pendingStaleDropped = filtered.staleDropped.length;

          if (filtered.kept.length > 0) {
            pendingWritten = await upsertDriveBulkAndSearchItemsTx(tx, filtered.kept, {
              now,
              syncGeneration: options?.syncGeneration,
            });
            pendingKeptIds = filtered.kept.map((item) => item.id.trim());
          }
        },
        onChunkCommitted: () => {
          totalWritten += pendingWritten;
          totalFencedDropped += pendingFencedDropped;
          totalStaleDropped += pendingStaleDropped;
          commitDriveWriteTracking(deps, pendingKeptIds, fenceToken);
        },
      });

      if (!chunked.ok) {
        return {
          ok: false,
          skipped: true,
          stoppedReason: chunked.stoppedReason,
          ...(chunked.error !== undefined ? { error: chunked.error } : {}),
          writtenCount: totalWritten,
          fencedDroppedCount: totalFencedDropped,
          staleDroppedCount: totalStaleDropped,
          droppedByFence: totalFencedDropped > 0,
        };
      }

      return {
        ok: true,
        skipped: false,
        stoppedReason: null,
        writtenCount: totalWritten,
        fencedDroppedCount: totalFencedDropped,
        staleDroppedCount: totalStaleDropped,
        droppedByFence: totalFencedDropped > 0,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      scheduled: true,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    };
  }
  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    };
  }
  return persisted.outcome.value;
}

// -----------------------------------------------------------------------------
// 2. projectReplayedItem + atomic folder path-prefix rewrite
// -----------------------------------------------------------------------------

interface FolderDescendantBfsResult {
  /** Folder itself plus all confirmed `parent_id`-linked descendants across bulk + search. */
  readonly bfsDriveIds: ReadonlySet<string>;
  /** Descendant folder IDs (excluding `folderId` itself) discovered via `parent_id` BFS. */
  readonly descendantFolderIds: readonly string[];
}

async function discoverFolderDescendantsBfsTx(
  tx: SqliteTransaction,
  folderId: string,
): Promise<FolderDescendantBfsResult> {
  const bfsDriveIds = new Set<string>([folderId]);
  const descendantFolderSet = new Set<string>();
  let frontier: string[] = [folderId];

  while (frontier.length > 0) {
    const frontierSet = new Set(frontier);
    const frontierJson = JSON.stringify(frontier);

    const bulkChildren = await tx.getAll<{ readonly item_id: string; readonly kind: string }>(
      `SELECT item_id, kind FROM drive_cached_items
       WHERE parent_id IN (SELECT value FROM json_each(?))`,
      [frontierJson],
    );
    const searchChildren = await tx.getAll<{ readonly item_id: string; readonly kind: string }>(
      `SELECT item_id, kind FROM drive_search_items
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
      if (row.kind === 'folder') {
        descendantFolderSet.add(childId);
      }
      if (!bfsDriveIds.has(childId)) {
        bfsDriveIds.add(childId);
        nextFrontier.push(childId);
      }
    }

    const searchOnlyCandidates = searchChildren.filter((row) => {
      const id = row.item_id.trim();
      return id.length > 0 && !bulkChildIds.has(id) && !bfsDriveIds.has(id);
    });
    const searchOnlyIds = dedupeDriveIds(searchOnlyCandidates.map((row) => row.item_id));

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

      const kindBySearchId = new Map<string, string>();
      for (const row of searchOnlyCandidates) {
        kindBySearchId.set(row.item_id.trim(), row.kind);
      }

      for (const childId of searchOnlyIds) {
        const bulkParent = bulkOverrideById.get(childId);
        // If bulk has a newer `parent_id` pointing outside the frontier (including root `null`),
        // the item already moved away — do not treat it as a descendant.
        if (bulkParent !== undefined && (bulkParent === null || !frontierSet.has(bulkParent))) {
          continue;
        }
        if (kindBySearchId.get(childId) === 'folder') {
          descendantFolderSet.add(childId);
        }
        if (!bfsDriveIds.has(childId)) {
          bfsDriveIds.add(childId);
          nextFrontier.push(childId);
        }
      }
    }

    frontier = nextFrontier;
  }

  return {
    bfsDriveIds,
    descendantFolderIds: [...descendantFolderSet],
  };
}

interface FolderPathRewriteTxResult {
  readonly rewritten: boolean;
  readonly fallbackRequired: boolean;
  readonly bulkCount: number;
  readonly searchCount: number;
  readonly notesCount: number;
  readonly rewrittenDriveIds: readonly string[];
  readonly rewrittenNoteIds: readonly string[];
}

/**
 * Computes the updated `notes_offline_text.rel_path` (path relative to the
 * owning Note Folder) when a folder moves/renames from `oldPath` to `newPath`:
 * - If the moved folder IS the owning Note Folder (or an ancestor of it), the
 *   note's path relative to its owning Note Folder is unchanged.
 * - If the moved folder is a subfolder inside the owning Note Folder and stays
 *   within that Note Folder, rewrites the Note Folder-relative suffix so offline
 *   wikilink & Notes-list `rel_path` lookups stay accurate.
 * - If `rel_path` equaled the full workspace-relative path (root-relative),
 *   tracks `nextPath` directly.
 */
function computeRewrittenNoteRelPath(params: {
  readonly folderId: string;
  readonly oldFolderPath: string;
  readonly rowPath: string;
  readonly rowRelPath: string;
  readonly rowNoteFolderId: string | null;
  readonly nextPath: string;
}): string {
  const { folderId, oldFolderPath, rowPath, rowRelPath, rowNoteFolderId, nextPath } = params;
  const trimmedRelPath = rowRelPath.trim();
  if (!trimmedRelPath) {
    return rowRelPath;
  }
  if (rowNoteFolderId && rowNoteFolderId.trim() === folderId) {
    return rowRelPath;
  }

  const canonicalOldFolder = stripLeadingSlashes(normalizeDrivePath(oldFolderPath));
  const canonicalOldRowPath = stripLeadingSlashes(normalizeDrivePath(rowPath));
  const canonicalNextRowPath = stripLeadingSlashes(normalizeDrivePath(nextPath));
  const canonicalRelPath = stripLeadingSlashes(trimmedRelPath);
  if (!canonicalOldFolder || !canonicalOldRowPath || !canonicalNextRowPath || !canonicalRelPath) {
    return rowRelPath;
  }

  if (canonicalOldRowPath === canonicalRelPath) {
    return trimmedRelPath.startsWith('/') ? `/${canonicalNextRowPath}` : canonicalNextRowPath;
  }

  const suffix = `/${canonicalRelPath}`;
  if (!canonicalOldRowPath.endsWith(suffix)) {
    return rowRelPath;
  }

  const noteFolderPrefix = canonicalOldRowPath.slice(0, canonicalOldRowPath.length - suffix.length);
  if (
    noteFolderPrefix === canonicalOldFolder ||
    noteFolderPrefix.startsWith(`${canonicalOldFolder}/`)
  ) {
    // Moved folder IS the owning Note Folder or an ancestor of it — `rel_path` unchanged.
    return rowRelPath;
  }

  const noteFolderRootPrefix = `${noteFolderPrefix}/`;
  if (canonicalNextRowPath.startsWith(noteFolderRootPrefix)) {
    return canonicalNextRowPath.slice(noteFolderRootPrefix.length);
  }

  return rowRelPath;
}

/**
 * Atomically rewrites descendant path prefixes (`oldPath -> newPath`) across
 * `drive_cached_items` (`path` + `item_json.path`), `drive_search_items` (`path`,
 * firing FTS5 trigger), and `notes_offline_text` (`path` + derived `rel_path`,
 * firing FTS5 trigger), verifying ancestry and case-sensitive prefix matching
 * so unrelated, LIKE-wildcard-colliding, or moved-away rows are never corrupted.
 *
 * Validates all bulk `item_json` payloads BEFORE issuing any `UPDATE` so a
 * corrupt descendant row never produces half-rewritten tables; returns
 * `{ fallbackRequired: true }` so the caller clears `treeMeta.complete` and
 * affected `folder-listed`/`folders-listed` markers in the same transaction.
 */
async function rewriteDriveFolderPathPrefixInTx(
  tx: SqliteTransaction,
  params: {
    readonly folderId: string;
    readonly oldPath: string;
    readonly newPath: string;
    readonly bfsDriveIds: ReadonlySet<string>;
  },
): Promise<FolderPathRewriteTxResult> {
  const { folderId, oldPath, newPath, bfsDriveIds } = params;
  const canonicalOld = stripLeadingSlashes(oldPath);
  const likePatterns = dedupeDriveIds([
    `${escapeSqlLikePattern(oldPath)}/%`,
    `${escapeSqlLikePattern(canonicalOld)}/%`,
    `/${escapeSqlLikePattern(canonicalOld)}/%`,
  ]);

  const likeWhereClause = likePatterns.map(() => "path LIKE ? ESCAPE '\\'").join(' OR ');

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
        path: normalizeDrivePath(bulkRow.path),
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
        path: normalizeDrivePath(searchRow.path),
      };
      driveNodeCache.set(id, node);
      return node;
    }
    const missing: CachedDriveNode = { found: false, parentId: null, path: '' };
    driveNodeCache.set(id, missing);
    return missing;
  };

  const isCandidateUnderMovedFolder = async (
    candidateId: string,
    initialParentId: string | null,
    initialPath: string,
  ): Promise<boolean> => {
    const visited = new Set<string>([candidateId]);
    let currentParentId = initialParentId;
    let currentPath = normalizeDrivePath(initialPath);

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
        if (currentPath !== '' && !isPathUnderFolderCanonical(currentPath, oldPath)) {
          return false;
        }
        if (isDirectChildPathCanonical(currentPath, oldPath)) {
          return false;
        }
        return true;
      }

      currentParentId = parentNode.parentId;
      currentPath = parentNode.path;
    }
  };

  // 1. Collect and validate `drive_cached_items` updates BEFORE mutating any row.
  const bulkRows = await tx.getAll<{
    readonly item_id: string;
    readonly parent_id: string;
    readonly path: string;
    readonly item_json: string;
  }>(
    `SELECT item_id, parent_id, path, item_json
     FROM drive_cached_items
     WHERE item_id <> ?
       AND (${likeWhereClause})`,
    [folderId, ...likePatterns],
  );

  for (const row of bulkRows) {
    driveNodeCache.set(row.item_id, {
      found: true,
      parentId: normalizeParentId(row.parent_id),
      path: normalizeDrivePath(row.path),
    });
  }

  const bulkUpdates: {
    readonly itemId: string;
    readonly nextPath: string;
    readonly nextItemJson: string;
  }[] = [];

  for (const row of bulkRows) {
    const nextPath = rewritePathPrefix(row.path, oldPath, newPath);
    if (nextPath === null) {
      continue;
    }
    const belongs =
      bfsDriveIds.has(row.item_id) ||
      (await isCandidateUnderMovedFolder(row.item_id, normalizeParentId(row.parent_id), row.path));
    if (!belongs) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(row.item_json);
    } catch {
      return {
        rewritten: false,
        fallbackRequired: true,
        bulkCount: 0,
        searchCount: 0,
        notesCount: 0,
        rewrittenDriveIds: [],
        rewrittenNoteIds: [],
      };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        rewritten: false,
        fallbackRequired: true,
        bulkCount: 0,
        searchCount: 0,
        notesCount: 0,
        rewrittenDriveIds: [],
        rewrittenNoteIds: [],
      };
    }

    const nextItemJson = JSON.stringify({
      ...(parsed as Record<string, unknown>),
      path: nextPath,
    });
    bulkUpdates.push({ itemId: row.item_id, nextPath, nextItemJson });
  }

  // 2. Collect `drive_search_items` updates (preferring bulk `parent_id` over stale search `parent_id`).
  const searchRows = await tx.getAll<{
    readonly item_id: string;
    readonly parent_id: string | null;
    readonly path: string;
  }>(
    `SELECT item_id, parent_id, path
     FROM drive_search_items
     WHERE item_id <> ?
       AND (${likeWhereClause})`,
    [folderId, ...likePatterns],
  );

  const searchUpdates: { readonly itemId: string; readonly nextPath: string }[] = [];

  for (const row of searchRows) {
    const nextPath = rewritePathPrefix(row.path, oldPath, newPath);
    if (nextPath === null) {
      continue;
    }
    let belongs = bfsDriveIds.has(row.item_id);
    if (!belongs) {
      const bulkSelf = await resolveDriveNode(row.item_id);
      if (bulkSelf.found) {
        belongs = await isCandidateUnderMovedFolder(
          row.item_id,
          bulkSelf.parentId,
          bulkSelf.path || row.path,
        );
      } else {
        belongs = await isCandidateUnderMovedFolder(
          row.item_id,
          normalizeParentId(row.parent_id),
          row.path,
        );
      }
    }
    if (!belongs) {
      continue;
    }
    searchUpdates.push({ itemId: row.item_id, nextPath });
  }

  // 3. Collect `notes_offline_text` updates with ancestry verification and derived `rel_path`.
  const noteRows = await tx.getAll<{
    readonly note_id: string;
    readonly parent_id: string | null;
    readonly note_folder_id: string | null;
    readonly path: string;
    readonly rel_path: string;
  }>(
    `SELECT note_id, parent_id, note_folder_id, path, rel_path
     FROM notes_offline_text
     WHERE ${likeWhereClause}`,
    likePatterns,
  );

  const noteUpdates: {
    readonly noteId: string;
    readonly nextPath: string;
    readonly nextRelPath: string;
  }[] = [];

  for (const row of noteRows) {
    const nextPath = rewritePathPrefix(row.path, oldPath, newPath);
    if (nextPath === null) {
      continue;
    }
    let belongs = false;
    if (bfsDriveIds.has(row.note_id)) {
      belongs = true;
    } else {
      const bulkSelf = await tx.getFirst<{ readonly parent_id: string }>(
        'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
        [row.note_id],
      );
      if (bulkSelf) {
        belongs = await isCandidateUnderMovedFolder(
          row.note_id,
          normalizeParentId(bulkSelf.parent_id),
          row.path,
        );
      } else {
        const knownNoteParent =
          normalizeParentId(row.parent_id) ?? normalizeParentId(row.note_folder_id);
        if (knownNoteParent === null) {
          const searchSelf = await tx.getFirst<{ readonly parent_id: string | null }>(
            'SELECT parent_id FROM drive_search_items WHERE item_id = ?',
            [row.note_id],
          );
          if (!searchSelf) {
            // Note has no parent recorded anywhere; trust the verified folder-path prefix.
            belongs = true;
          } else {
            belongs = await isCandidateUnderMovedFolder(
              row.note_id,
              normalizeParentId(searchSelf.parent_id),
              row.path,
            );
          }
        } else {
          belongs = await isCandidateUnderMovedFolder(row.note_id, knownNoteParent, row.path);
        }
      }
    }
    if (!belongs) {
      continue;
    }
    const nextRelPath = computeRewrittenNoteRelPath({
      folderId,
      oldFolderPath: oldPath,
      rowPath: row.path,
      rowRelPath: row.rel_path,
      rowNoteFolderId: row.note_folder_id,
      nextPath,
    });
    noteUpdates.push({ noteId: row.note_id, nextPath, nextRelPath });
  }

  // 4. Execute all validated updates atomically inside this single transaction.
  for (const upd of bulkUpdates) {
    await tx.run('UPDATE drive_cached_items SET path = ?, item_json = ? WHERE item_id = ?', [
      upd.nextPath,
      upd.nextItemJson,
      upd.itemId,
    ]);
  }
  for (const upd of searchUpdates) {
    await tx.run('UPDATE drive_search_items SET path = ? WHERE item_id = ?', [
      upd.nextPath,
      upd.itemId,
    ]);
  }
  const updatedNoteIds: string[] = [];
  for (const upd of noteUpdates) {
    const res = await tx.run(
      'UPDATE notes_offline_text SET path = ?, rel_path = ? WHERE note_id = ?',
      [upd.nextPath, upd.nextRelPath, upd.noteId],
    );
    if (res.changes > 0) {
      updatedNoteIds.push(upd.noteId);
    }
  }
  const rewrittenNoteIds = dedupeDriveIds(updatedNoteIds);

  return {
    rewritten: true,
    fallbackRequired: false,
    bulkCount: bulkUpdates.length,
    searchCount: searchUpdates.length,
    notesCount: rewrittenNoteIds.length,
    rewrittenDriveIds: dedupeDriveIds([
      ...bulkUpdates.map((u) => u.itemId),
      ...searchUpdates.map((u) => u.itemId),
    ]),
    rewrittenNoteIds,
  };
}

async function hasDirectChildrenOutsidePathTx(
  tx: SqliteTransaction,
  folderId: string,
  newPath: string,
): Promise<boolean> {
  const bulkChildren = await tx.getAll<{ readonly item_id: string; readonly path: string }>(
    'SELECT item_id, path FROM drive_cached_items WHERE parent_id = ?',
    [folderId],
  );
  for (const row of bulkChildren) {
    if (!isPathUnderFolderCanonical(row.path, newPath)) {
      return true;
    }
  }

  const searchChildren = await tx.getAll<{ readonly item_id: string; readonly path: string }>(
    'SELECT item_id, path FROM drive_search_items WHERE parent_id = ?',
    [folderId],
  );
  for (const row of searchChildren) {
    const bulkOverride = await tx.getFirst<{ readonly parent_id: string }>(
      'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
      [row.item_id],
    );
    if (bulkOverride && normalizeParentId(bulkOverride.parent_id) !== folderId) {
      continue;
    }
    if (!isPathUnderFolderCanonical(row.path, newPath)) {
      return true;
    }
  }

  const noteChildren = await tx.getAll<{
    readonly note_id: string;
    readonly note_folder_id: string | null;
    readonly path: string;
  }>(
    'SELECT note_id, note_folder_id, path FROM notes_offline_text WHERE parent_id = ? OR note_folder_id = ?',
    [folderId, folderId],
  );
  for (const row of noteChildren) {
    const bulkOverride = await tx.getFirst<{ readonly parent_id: string }>(
      'SELECT parent_id FROM drive_cached_items WHERE item_id = ?',
      [row.note_id],
    );
    if (
      bulkOverride &&
      normalizeParentId(bulkOverride.parent_id) !== folderId &&
      normalizeParentId(row.note_folder_id) !== folderId
    ) {
      continue;
    }
    if (!isPathUnderFolderCanonical(row.path, newPath)) {
      return true;
    }
  }

  return false;
}

async function clearAffectedFolderMarkersFallbackTx(
  tx: SqliteTransaction,
  folderIds: readonly (string | null)[],
  now: string,
): Promise<void> {
  await clearCachedDriveTreeCompleteTx(tx, now);
  await markDriveFolderTreeDirtyTx(tx, now);
  const seen = new Set<string>();
  for (const rawId of folderIds) {
    const key = rawId === null ? '__root__' : rawId.trim();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const normalizedId = rawId === null ? null : rawId.trim() || null;
    await clearCachedDriveFolderListedTx(tx, normalizedId);
    await clearCachedDriveFoldersOnlyListedTx(tx, normalizedId);
  }
}

/**
 * Projects a verified complete replayed `DriveItem` atomically into
 * `drive_cached_items` and `drive_search_items` using pre-dispatch
 * `{ fenceToken, expectedGeneration }`, recording per-ID write-order epoch and
 * superseding `'drive'` fence strictly after commit.
 *
 * When a cached folder's normalized path changes (`oldPath -> newPath`),
 * atomically rewrites the path prefix across `drive_cached_items` (`path` +
 * `item_json.path`), `drive_search_items` (`path`, updating FTS5), and
 * `notes_offline_text` (`path` + derived `rel_path`, updating FTS5) in the same
 * transaction, and records rewritten descendant IDs in `writeOrder` after commit;
 * if the old path cannot be resolved cleanly, stale descendants remain outside
 * `newPath`, or rewrite fails, falls back to clearing `treeMeta.complete` and
 * affected `folder-listed` / `folders-listed` markers.
 */
export async function projectReplayedDriveItemInStore(
  deps: DriveProjectionsReconcileDeps,
  item: DriveItem,
  options: ProjectReplayedDriveItemOptions,
): Promise<ProjectReplayedDriveItemResult> {
  const { fences } = deps.core;
  const now = options?.now ?? new Date().toISOString();

  const validOptions =
    options !== null &&
    typeof options === 'object' &&
    Number.isFinite(options.fenceToken) &&
    options.fenceToken > 0 &&
    Number.isFinite(options.expectedGeneration) &&
    options.expectedGeneration >= 0;

  if (!validOptions || !isCompleteDriveItem(item)) {
    let fallbackApplied = false;
    if (
      options !== null &&
      typeof options === 'object' &&
      Number.isFinite(options.expectedGeneration) &&
      options.expectedGeneration >= 0
    ) {
      const fb = await markDriveTreeIncompleteInStore(deps, {
        expectedGeneration: options.expectedGeneration,
        priority: options.priority ?? 'normal',
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
        now,
      });
      fallbackApplied = fb.ok && fb.written;
    }
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      invalidItem: true,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      pathPrefixRewritten: false,
      rewrittenBulkCount: 0,
      rewrittenSearchCount: 0,
      rewrittenNotesCount: 0,
      fallbackApplied,
    };
  }

  const { fenceToken, expectedGeneration } = options;
  const priority: CacheOperationPriority = options.priority ?? 'normal';
  const itemId = item.id.trim();
  const newParentId = normalizeParentId(item.parent_id);
  const newPath = normalizeDrivePath(item.path);

  let affectedFallbackFolders: (string | null)[] = [itemId, newParentId];

  const runDiskFullFallback = async (): Promise<boolean> => {
    const fb = await markDriveTreeIncompleteInStore(deps, {
      expectedGeneration,
      priority,
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      now,
      ...(item.kind === 'folder' ? { clearFolderListedIds: affectedFallbackFolders } : {}),
    });
    return fb.ok && fb.written;
  };

  const persisted = await persistDriveCacheWriteSafely<ProjectReplayedDriveItemResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      let committedItemId: string | null = null;
      let committedRewrittenDriveIds: readonly string[] = [];
      let committedRewrittenNoteIds: readonly string[] = [];
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;
      let pathPrefixRewritten = false;
      let rewrittenBulkCount = 0;
      let rewrittenSearchCount = 0;
      let rewrittenNotesCount = 0;
      let fallbackApplied = false;

      const outcome = await scope.runTransaction(async (tx) => {
        committedItemId = null;
        committedRewrittenDriveIds = [];
        committedRewrittenNoteIds = [];
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;
        pathPrefixRewritten = false;
        rewrittenBulkCount = 0;
        rewrittenSearchCount = 0;
        rewrittenNotesCount = 0;
        fallbackApplied = false;
        affectedFallbackFolders = [itemId, newParentId];

        const filtered = filterDriveItemsForWrite([item], fenceToken, fences, deps.writeOrder);
        fencedDroppedCount = filtered.fencedDropped.length;
        staleDroppedCount = filtered.staleDropped.length;
        if (filtered.kept.length === 0) {
          // If the folder row was stale-dropped (NOT fenced) because a newer `fetchItem`
          // or listing already wrote the folder row at `newPath`, still verify whether
          // cached direct children sit outside the committed folder path so stale
          // descendants never survive under `treeMeta.complete = true`.
          if (
            filtered.fencedDropped.length === 0 &&
            filtered.staleDropped.length > 0 &&
            item.kind === 'folder'
          ) {
            const bulkCur = await tx.getFirst<{
              readonly kind: string;
              readonly parent_id: string;
              readonly path: string;
            }>('SELECT kind, parent_id, path FROM drive_cached_items WHERE item_id = ?', [itemId]);
            const searchCur = await tx.getFirst<{
              readonly kind: string;
              readonly parent_id: string | null;
              readonly path: string;
            }>('SELECT kind, parent_id, path FROM drive_search_items WHERE item_id = ?', [itemId]);

            const currentPath =
              (bulkCur?.kind === 'folder' && stripLeadingSlashes(normalizeDrivePath(bulkCur.path))
                ? normalizeDrivePath(bulkCur.path)
                : null) ??
              (searchCur?.kind === 'folder' &&
              stripLeadingSlashes(normalizeDrivePath(searchCur.path))
                ? normalizeDrivePath(searchCur.path)
                : null) ??
              newPath;
            const currentParentId =
              bulkCur?.kind === 'folder'
                ? normalizeParentId(bulkCur.parent_id)
                : searchCur?.kind === 'folder'
                  ? normalizeParentId(searchCur.parent_id)
                  : undefined;

            if (await hasDirectChildrenOutsidePathTx(tx, itemId, currentPath)) {
              const bfs = await discoverFolderDescendantsBfsTx(tx, itemId);
              affectedFallbackFolders = [
                itemId,
                ...(currentParentId !== undefined ? [currentParentId] : []),
                newParentId,
                ...bfs.descendantFolderIds,
              ];
              await clearAffectedFolderMarkersFallbackTx(tx, affectedFallbackFolders, now);
              fallbackApplied = true;
            }
          }
          return;
        }

        let oldPath: string | null = null;
        let hadPreviousFolderRow = false;
        let oldParentId: string | null | undefined;
        let bfsResult: FolderDescendantBfsResult | null = null;

        if (item.kind === 'folder') {
          const bulkPrev = await tx.getFirst<{
            readonly kind: string;
            readonly parent_id: string;
            readonly path: string;
          }>('SELECT kind, parent_id, path FROM drive_cached_items WHERE item_id = ?', [itemId]);
          const searchPrev = await tx.getFirst<{
            readonly kind: string;
            readonly parent_id: string | null;
            readonly path: string;
          }>('SELECT kind, parent_id, path FROM drive_search_items WHERE item_id = ?', [itemId]);

          if (bulkPrev?.kind === 'folder') {
            hadPreviousFolderRow = true;
            oldParentId = normalizeParentId(bulkPrev.parent_id);
            const norm = normalizeDrivePath(bulkPrev.path);
            if (stripLeadingSlashes(norm).length > 0) {
              oldPath = norm;
            }
          }
          if (!oldPath && searchPrev?.kind === 'folder') {
            hadPreviousFolderRow = true;
            if (oldParentId === undefined) {
              oldParentId = normalizeParentId(searchPrev.parent_id);
            }
            const norm = normalizeDrivePath(searchPrev.path);
            if (stripLeadingSlashes(norm).length > 0) {
              oldPath = norm;
            }
          }

          bfsResult = await discoverFolderDescendantsBfsTx(tx, itemId);
          affectedFallbackFolders = [
            itemId,
            ...(oldParentId !== undefined ? [oldParentId] : []),
            newParentId,
            ...bfsResult.descendantFolderIds,
          ];
        }

        writtenCount = await upsertDriveBulkAndSearchItemsTx(tx, [item], { now });
        committedItemId = itemId;

        if (item.kind === 'folder' && bfsResult !== null) {
          const canonicalOld = oldPath ? stripLeadingSlashes(oldPath) : '';
          const canonicalNew = stripLeadingSlashes(newPath);

          if (oldPath && canonicalOld !== canonicalNew) {
            const rewrite = await rewriteDriveFolderPathPrefixInTx(tx, {
              folderId: itemId,
              oldPath,
              newPath,
              bfsDriveIds: bfsResult.bfsDriveIds,
            });
            if (rewrite.fallbackRequired) {
              await clearAffectedFolderMarkersFallbackTx(tx, affectedFallbackFolders, now);
              fallbackApplied = true;
            } else {
              pathPrefixRewritten = true;
              rewrittenBulkCount = rewrite.bulkCount;
              rewrittenSearchCount = rewrite.searchCount;
              rewrittenNotesCount = rewrite.notesCount;
              committedRewrittenDriveIds = rewrite.rewrittenDriveIds;
              committedRewrittenNoteIds = rewrite.rewrittenNoteIds;
            }
          } else if (oldPath && canonicalOld === canonicalNew) {
            // Folder row was already cached at `newPath` (e.g. a listing wrote the
            // folder row first), yet cached direct children may still hold stale paths
            // under the pre-rename prefix. Clear completeness & affected markers so
            // stale descendants never survive under `treeMeta.complete = true`.
            if (await hasDirectChildrenOutsidePathTx(tx, itemId, newPath)) {
              await clearAffectedFolderMarkersFallbackTx(tx, affectedFallbackFolders, now);
              fallbackApplied = true;
            }
          } else if (!oldPath) {
            // Either a cached folder row existed with empty/unresolvable `path`, OR
            // the folder row wasn't cached while cached children still sit outside `newPath`.
            const unknownOldPath =
              hadPreviousFolderRow || (await hasDirectChildrenOutsidePathTx(tx, itemId, newPath));
            if (unknownOldPath) {
              await clearAffectedFolderMarkersFallbackTx(tx, affectedFallbackFolders, now);
              fallbackApplied = true;
            }
          }
        }
      });

      if (!outcome.ok) {
        return {
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
          pathPrefixRewritten: false,
          rewrittenBulkCount: 0,
          rewrittenSearchCount: 0,
          rewrittenNotesCount: 0,
          fallbackApplied: false,
        };
      }

      if (committedItemId) {
        commitDriveWriteTracking(deps, [committedItemId], fenceToken);
      }
      if (committedRewrittenDriveIds.length > 0) {
        // Record rewritten descendant IDs in write-order tracking (without superseding
        // tombstone fences) so an older pre-rename listing/recursive page cannot clobber
        // rewritten descendant paths back to `oldPath`.
        deps.writeOrder.recordCommitted(committedRewrittenDriveIds, fenceToken);
      }
      if (committedRewrittenNoteIds.length > 0 && deps.onNotePathsRewritten) {
        try {
          deps.onNotePathsRewritten(committedRewrittenNoteIds, fenceToken);
        } catch {
          // Isolate observer errors so completed path-prefix rewrites still report cleanly.
        }
      }

      return {
        ok: true,
        skipped: false,
        stoppedReason: null,
        writtenCount,
        fencedDroppedCount,
        staleDroppedCount,
        droppedByFence: fencedDroppedCount > 0,
        pathPrefixRewritten,
        rewrittenBulkCount,
        rewrittenSearchCount,
        rewrittenNotesCount,
        fallbackApplied,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    // Transaction rolled back (e.g. transient SQLite failure during folder prefix rewrite):
    // best-effort fallback clearing `treeMeta.complete` and affected `folder-listed` markers.
    let fallbackApplied = false;
    const fallbackPersisted = await persistDriveCacheWriteSafely<boolean>(
      deps,
      DRIVE_DEFAULT_WRITE_LANE,
      false,
      async (scope) => {
        const outcome = await scope.runTransaction(async (tx) => {
          await clearAffectedFolderMarkersFallbackTx(tx, affectedFallbackFolders, now);
        });
        return outcome.ok;
      },
      {
        expectedGeneration,
        priority,
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
      },
    );
    if (
      fallbackPersisted.kind === 'completed' &&
      fallbackPersisted.outcome.ok &&
      fallbackPersisted.outcome.value
    ) {
      fallbackApplied = true;
    }

    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      pathPrefixRewritten: false,
      rewrittenBulkCount: 0,
      rewrittenSearchCount: 0,
      rewrittenNotesCount: 0,
      fallbackApplied,
    };
  }

  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      pathPrefixRewritten: false,
      rewrittenBulkCount: 0,
      rewrittenSearchCount: 0,
      rewrittenNotesCount: 0,
      fallbackApplied: false,
    };
  }

  if (!persisted.outcome.ok) {
    const fallbackApplied =
      persisted.outcome.reason === 'disk_full' ? await runDiskFullFallback() : false;
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      pathPrefixRewritten: false,
      rewrittenBulkCount: 0,
      rewrittenSearchCount: 0,
      rewrittenNotesCount: 0,
      fallbackApplied,
    };
  }

  const innerResult = persisted.outcome.value;
  if (!innerResult.ok && innerResult.skipped && innerResult.stoppedReason === 'disk_full') {
    const fallbackApplied = await runDiskFullFallback();
    return {
      ...innerResult,
      fallbackApplied,
    };
  }

  return innerResult;
}

// -----------------------------------------------------------------------------
// 3. evictSubtree (multi-ID, dual 'drive'+'notes' fences, post-commit observer)
// -----------------------------------------------------------------------------

function makeEmptyEvictResult(
  overrides?: Partial<EvictDriveSubtreeResult>,
): EvictDriveSubtreeResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    bulkDeleted: overrides?.bulkDeleted ?? 0,
    searchDeleted: overrides?.searchDeleted ?? 0,
    notesDeleted: overrides?.notesDeleted ?? 0,
    recentItemsRemoved: overrides?.recentItemsRemoved ?? 0,
    snapshotsUpdated: overrides?.snapshotsUpdated ?? 0,
    affectedDriveIds: overrides?.affectedDriveIds ?? [],
    affectedNoteIds: overrides?.affectedNoteIds ?? [],
    deletedFolderPaths: overrides?.deletedFolderPaths ?? [],
  };
}

/**
 * Atomically evicts one or more Drive IDs (for example both `local_drv_*` and
 * resolved `serverId` on replayed Move to Trash) and all ancestry-verified
 * descendants across `recent_opened_items` -> `drive_search_items` ->
 * `notes_offline_text` -> `drive_cached_items` -> `folder-listed`/`folders-listed`
 * -> Recent/Starred snapshots, fencing BOTH `'drive'` and `'notes'` for targets
 * and discovered descendants, and notifying any active prefetch observer strictly
 * after the transaction commits.
 */
export async function evictDriveSubtreeInStore(
  deps: DriveProjectionsReconcileDeps,
  ids: readonly string[] | string,
  options?: EvictDriveSubtreeOptions,
): Promise<EvictDriveSubtreeResult> {
  const seedIds = dedupeDriveIds(typeof ids === 'string' ? [ids] : ids);
  if (seedIds.length === 0) {
    return makeEmptyEvictResult();
  }

  if (options?.signal?.aborted) {
    return makeEmptyEvictResult({ ok: false, skipped: true, stoppedReason: 'aborted' });
  }

  const { cache, queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  if (queue.isTearingDown()) {
    return makeEmptyEvictResult({ ok: false, skipped: true, stoppedReason: 'teardown' });
  }
  if (cache.getRebuildGeneration() !== expectedGeneration) {
    return makeEmptyEvictResult({ ok: false, skipped: true, stoppedReason: 'stale_generation' });
  }

  const shouldFence = options?.fence !== false;
  const fenceEpoch = shouldFence ? fences.fenceIds('drive', seedIds) : undefined;
  if (fenceEpoch !== undefined) {
    fences.fenceIds('notes', seedIds, { atEpoch: fenceEpoch });
  }

  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<
    | { readonly ok: true; readonly value: DriveSubtreeEvictionResult }
    | { readonly ok: false; readonly reason: StoreWriteSkipReason; readonly error?: unknown }
  >(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        const evicted = await evictDriveSubtreeInTx(tx, seedIds, {
          now,
          pruneSnapshots: options?.pruneSnapshots,
        });
        if (fenceEpoch !== undefined) {
          const discoveredIds = dedupeDriveIds([
            ...seedIds,
            ...evicted.affectedDriveIds,
            ...evicted.affectedNoteIds,
          ]);
          if (discoveredIds.length > 0) {
            fences.fenceIds('drive', discoveredIds, { atEpoch: fenceEpoch });
            fences.fenceIds('notes', discoveredIds, { atEpoch: fenceEpoch });
          }
        }
        return evicted;
      });
      if (!outcome.ok) {
        return {
          ok: false,
          reason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        };
      }
      return { ok: true, value: outcome.value };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return makeEmptyEvictResult({ ok: false, skipped: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeEmptyEvictResult();
  }
  if (!persisted.outcome.ok) {
    return makeEmptyEvictResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  const inner = persisted.outcome.value;
  if (!inner.ok) {
    return makeEmptyEvictResult({
      ok: false,
      skipped: true,
      stoppedReason: inner.reason,
      ...(inner.error !== undefined ? { error: inner.error } : {}),
    });
  }

  const evicted = inner.value;

  // Notify active prefetch observer strictly AFTER commit.
  if (deps.onDriveTombstones) {
    const notifyIds = dedupeDriveIds([
      ...seedIds,
      ...evicted.affectedDriveIds,
      ...evicted.affectedNoteIds,
    ]);
    if (notifyIds.length > 0) {
      try {
        deps.onDriveTombstones(notifyIds);
      } catch {
        // Isolate observer errors so completed eviction still reports cleanly.
      }
    }
  }

  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    bulkDeleted: evicted.bulkDeleted,
    searchDeleted: evicted.searchDeleted,
    notesDeleted: evicted.notesDeleted,
    recentItemsRemoved: evicted.recentItemsRemoved,
    snapshotsUpdated: evicted.snapshotsUpdated,
    affectedDriveIds: evicted.affectedDriveIds,
    affectedNoteIds: evicted.affectedNoteIds,
    deletedFolderPaths: evicted.deletedFolderPaths,
  };
}

// -----------------------------------------------------------------------------
// 4. markTreeIncomplete, markFolderListed, writeFolderLayout
// -----------------------------------------------------------------------------

function makeMetadataResult(
  overrides?: Partial<DriveMetadataWriteResult>,
): DriveMetadataWriteResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    written: overrides?.written ?? false,
    droppedByFence: overrides?.droppedByFence ?? false,
    droppedByStale: overrides?.droppedByStale ?? false,
  };
}

/**
 * Best-effort helper clearing `drive:cached:tree:meta.complete` (and optionally
 * specified `folder-listed` / `folders-listed` markers) when a post-replay
 * projection or refetch fails so offline reads never trust a stale complete flag.
 */
export async function markDriveTreeIncompleteInStore(
  deps: DriveProjectionsReconcileDeps,
  options?: MarkDriveTreeIncompleteOptions,
): Promise<DriveMetadataWriteResult> {
  const { queue } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<DriveMetadataWriteResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        await clearCachedDriveTreeCompleteTx(tx, now);
        if (options?.clearFolderListedIds && options.clearFolderListedIds.length > 0) {
          const seen = new Set<string>();
          for (const rawId of options.clearFolderListedIds) {
            const key = rawId === null ? '__root__' : rawId.trim();
            if (!key || seen.has(key)) {
              continue;
            }
            seen.add(key);
            const normalized = rawId === null ? null : rawId.trim() || null;
            await clearCachedDriveFolderListedTx(tx, normalized);
            await clearCachedDriveFoldersOnlyListedTx(tx, normalized);
          }
        }
      });
      if (!outcome.ok) {
        return makeMetadataResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      return makeMetadataResult({ ok: true, written: true });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  if (persisted.kind === 'error') {
    return makeMetadataResult({ ok: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeMetadataResult();
  }
  if (!persisted.outcome.ok) {
    return makeMetadataResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

/**
 * Marks a Drive folder (or root when `folderId === null`) as listed in
 * `cache_values`, respecting rebuild generation and `'drive'` tombstone fences.
 */
export async function markDriveFolderListedInStore(
  deps: DriveProjectionsReconcileDeps,
  folderId: string | null,
  options?: MarkDriveFolderListedOptions,
): Promise<DriveMetadataWriteResult> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();
  const normalizedFolderId = folderId?.trim() || null;

  const persisted = await persistDriveCacheWriteSafely<DriveMetadataWriteResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      let droppedByFence = false;
      const outcome = await scope.runTransaction(async (tx) => {
        droppedByFence = false;
        if (
          normalizedFolderId !== null &&
          fences.isIdFenced('drive', normalizedFolderId, fenceToken)
        ) {
          droppedByFence = true;
          return;
        }
        if (options?.foldersOnly) {
          await markCachedDriveFoldersOnlyListedTx(tx, normalizedFolderId, now);
        } else {
          await markCachedDriveFolderListedTx(tx, normalizedFolderId, now);
        }
      });

      if (!outcome.ok) {
        return makeMetadataResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      if (droppedByFence) {
        return makeMetadataResult({ ok: true, written: false, droppedByFence: true });
      }
      return makeMetadataResult({ ok: true, written: true });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  if (persisted.kind === 'error') {
    return makeMetadataResult({ ok: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeMetadataResult();
  }
  if (!persisted.outcome.ok) {
    return makeMetadataResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

/**
 * Persists or resets (`'default'` / `null` / `undefined`) a folder's cached
 * list/grid layout in `cache_values`, respecting rebuild generation, `'drive'`
 * tombstone fences, and metadata write-order epoch (`drive:cached:folder-layout:<id>`).
 */
export async function writeDriveFolderLayoutInStore(
  deps: DriveProjectionsReconcileDeps,
  folderId: string,
  layout: DriveFolderLayout | null | undefined,
  options?: WriteDriveFolderLayoutOptions,
): Promise<DriveMetadataWriteResult> {
  const cleanFolderId = folderId.trim();
  if (!cleanFolderId) {
    return makeMetadataResult({ ok: true, written: false });
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();
  const layoutKey = driveCachedFolderLayoutKey(cleanFolderId);

  const persisted = await persistDriveCacheWriteSafely<DriveMetadataWriteResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      let droppedByFence = false;
      let droppedByStale = false;

      const outcome = await scope.runTransaction(async (tx) => {
        droppedByFence = false;
        droppedByStale = false;

        if (fences.isIdFenced('drive', cleanFolderId, fenceToken)) {
          droppedByFence = true;
          return;
        }
        if (deps.writeOrder.isMetadataStale(layoutKey, fenceToken)) {
          droppedByStale = true;
          return;
        }

        if (layout === 'list' || layout === 'grid') {
          await writeCachedDriveFolderLayoutTx(tx, cleanFolderId, layout, now);
        } else {
          await deleteCachedDriveFolderLayoutTx(tx, cleanFolderId);
        }
      });

      if (!outcome.ok) {
        return makeMetadataResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      if (droppedByFence) {
        return makeMetadataResult({ ok: true, written: false, droppedByFence: true });
      }
      if (droppedByStale) {
        return makeMetadataResult({ ok: true, written: false, droppedByStale: true });
      }

      // Advance metadata write-order epoch strictly AFTER commit.
      deps.writeOrder.recordMetadataCommitted(layoutKey, fenceToken);

      return makeMetadataResult({ ok: true, written: true });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  if (persisted.kind === 'error') {
    return makeMetadataResult({ ok: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeMetadataResult();
  }
  if (!persisted.outcome.ok) {
    return makeMetadataResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

// -----------------------------------------------------------------------------
// 5. Phase 1 atomic-per-chunk Drive sync-reconciliation delegate
// -----------------------------------------------------------------------------

/**
 * Drive Phase 1 delta-sync reconciliation delegate (`SyncReconcileStoreDelegates['drive']`)
 * executed atomically inside `createSyncReconcileCoordinator`'s bounded SQLite
 * chunk transaction and shared FTS5 write lane.
 *
 * Implements the full Spec #1709 Drive Phase 1 operation matrix:
 * - `delete` on `item`/`drive_item` or `upsert` on `trash_item`: ancestry-verified
 *   subtree eviction across `recent_opened_items` -> `drive_search_items` ->
 *   `notes_offline_text` -> `drive_cached_items` -> `folder-listed`/`folders-listed`
 *   -> Recent/Starred snapshots, `'drive'` & `'notes'` tombstone fences at
 *   `context.markEpoch` (respecting `context.hasLaterLiveUpsert`), and buffered
 *   post-commit `context.notifyDriveTombstones`.
 * - `upsert` on `item`/`drive_item` with `parent_id` mismatch (move): updates
 *   `drive_cached_items.parent_id` and `item_json.parent_id` in place while
 *   preserving `path` (setting `drive:cached:folder-tree-dirty` when the cached
 *   row is a folder), evicts stale `drive_search_items` and `notes_offline_text`
 *   rows (`COALESCE(parent_id, '') <> ?`), keeps `recent_opened_items` and
 *   Recent/Starred snapshots untouched (live-upsert hook notified post-commit by
 *   the coordinator).
 * - `upsert` on `item`/`drive_item` with same `parent_id` and `etag` mismatch:
 *   preserves `drive_cached_items` row (setting `drive:cached:folder-tree-dirty`
 *   when the cached row is a folder), evicts stale `drive_search_items` row
 *   (`COALESCE(etag, '') <> ?`), keeps Notes, recents, and snapshots untouched.
 * - `storage` event or `trash_item` `delete`: no-op.
 */
export async function reconcileDriveSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
  deps?: DriveSyncReconcileDelegateDeps,
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'drive') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();

  // Explicit no-ops: storage quota events and permanent Trash purges / restores.
  if (resourceType === 'storage' || (resourceType === 'trash_item' && op === 'delete')) {
    return;
  }

  const { tx, fences, markEpoch, hasLaterLiveUpsert } = context;
  const now = deps?.now ? deps.now() : new Date().toISOString();

  if (isDriveDirectTombstone(resourceType, op)) {
    const evicted = await context.evictDriveAndNoteSubtree(tx, resourceId);
    const affectedDriveIds = dedupeDriveIds(evicted.affectedDriveIds);
    const affectedNoteIds = dedupeDriveIds(evicted.affectedNoteIds);

    const bulkDeleted = await deleteDriveBulkItemsTx(tx, affectedDriveIds);

    if (affectedDriveIds.length > 0) {
      const folderListedKeys = affectedDriveIds.flatMap((id) => [
        driveCachedFolderListedKey(id),
        driveCachedFoldersOnlyListedKey(id),
      ]);
      await tx.run(
        `DELETE FROM cache_values
         WHERE key IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(folderListedKeys)],
      );
    }

    await pruneCachedDriveViewSnapshotsTx(tx, {
      deletedIds: affectedDriveIds,
      deletedFolderPaths: evicted.folderPath ? [evicted.folderPath] : [],
      now,
    });

    const allAffectedIds = dedupeDriveIds([...affectedDriveIds, ...affectedNoteIds]);
    const driveIdsToFence = allAffectedIds.filter((id) => !hasLaterLiveUpsert('drive', id));
    if (driveIdsToFence.length > 0) {
      fences.fenceIds('drive', driveIdsToFence, { atEpoch: markEpoch });
    }
    const noteIdsToFence = allAffectedIds.filter((id) => !hasLaterLiveUpsert('notes', id));
    if (noteIdsToFence.length > 0) {
      fences.fenceIds('notes', noteIdsToFence, { atEpoch: markEpoch });
    }

    if (driveIdsToFence.length > 0) {
      context.notifyDriveTombstones(driveIdsToFence);
    }

    return {
      driveEvicted: evicted.driveEvicted + bulkDeleted,
      notesEvicted: evicted.notesEvicted,
      recentItemsRemoved: evicted.recentItemsRemoved,
    };
  }

  if (isDriveItemResourceType(resourceType) && op === 'upsert') {
    const incomingParentId = (change.parent_id ?? '').trim();
    const incomingEtag = (change.etag ?? '').trim();

    const bulkRow = await tx.getFirst<{
      readonly parent_id: string;
      readonly kind: string;
      readonly etag: string | null;
      readonly write_etag: string | null;
      readonly item_json: string;
    }>(
      'SELECT parent_id, kind, etag, write_etag, item_json FROM drive_cached_items WHERE item_id = ?',
      [resourceId],
    );

    let markFolderTreeDirty = false;
    if (bulkRow) {
      const prevParentId = (bulkRow.parent_id ?? '').trim();
      const prevEtag = (bulkRow.etag ?? bulkRow.write_etag ?? '').trim();
      if (prevParentId !== incomingParentId) {
        let nextItemJson = bulkRow.item_json;
        try {
          const parsed: unknown = JSON.parse(bulkRow.item_json);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const nextRecord: Record<string, unknown> = {
              ...(parsed as Record<string, unknown>),
            };
            if (incomingParentId) {
              nextRecord.parent_id = incomingParentId;
            } else {
              delete nextRecord.parent_id;
            }
            nextItemJson = JSON.stringify(nextRecord);
          }
        } catch {
          // Preserve raw `item_json` when malformed.
        }
        await tx.run(
          'UPDATE drive_cached_items SET parent_id = ?, item_json = ? WHERE item_id = ?',
          [incomingParentId, nextItemJson, resourceId],
        );
        if (bulkRow.kind === 'folder') {
          markFolderTreeDirty = true;
        }
      } else if (
        bulkRow.kind === 'folder' &&
        incomingEtag.length > 0 &&
        prevEtag !== incomingEtag
      ) {
        markFolderTreeDirty = true;
      }
    }

    if (markFolderTreeDirty) {
      await markDriveFolderTreeDirtyTx(tx, now);
    }

    let driveEvicted = 0;
    let notesEvicted = 0;

    const delDriveMove = await tx.run(
      "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(parent_id, '') <> ?",
      [resourceId, incomingParentId],
    );
    driveEvicted += delDriveMove.changes;

    const delNoteMove = await tx.run(
      "DELETE FROM notes_offline_text WHERE note_id = ? AND COALESCE(parent_id, '') <> ?",
      [resourceId, incomingParentId],
    );
    notesEvicted += delNoteMove.changes;

    if (incomingEtag) {
      const delDriveStale = await tx.run(
        "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(etag, '') <> ?",
        [resourceId, incomingEtag],
      );
      driveEvicted += delDriveStale.changes;
    }

    return {
      driveEvicted,
      notesEvicted,
      recentItemsRemoved: 0,
    };
  }
}

export function createDriveSyncReconcileDelegate(
  deps?: DriveSyncReconcileDelegateDeps,
): StoreSyncReconcileDelegate {
  return (change, context) => reconcileDriveSyncChangeInTx(change, context, deps);
}

/**
 * Binds all Drive local projection, eviction, metadata, and Phase 1 sync
 * reconciliation operations to one session-scoped `DriveProjectionsReconcileDeps`
 * bundle for direct composition into `createDriveReadThroughStore`.
 */
export function createDriveProjectionOperations(
  deps: DriveProjectionsReconcileDeps,
): DriveProjectionOperations {
  return Object.freeze({
    upsertCachedItems: (items: readonly DriveItem[], options?: UpsertCachedDriveItemsOptions) =>
      upsertCachedDriveItemsInStore(deps, items, options),
    projectReplayedItem: (item: DriveItem, options: ProjectReplayedDriveItemOptions) =>
      projectReplayedDriveItemInStore(deps, item, options),
    evictSubtree: (ids: readonly string[] | string, options?: EvictDriveSubtreeOptions) =>
      evictDriveSubtreeInStore(deps, ids, options),
    markTreeIncomplete: (options?: MarkDriveTreeIncompleteOptions) =>
      markDriveTreeIncompleteInStore(deps, options),
    markFolderListed: (folderId: string | null, options?: MarkDriveFolderListedOptions) =>
      markDriveFolderListedInStore(deps, folderId, options),
    writeFolderLayout: (
      folderId: string,
      layout: DriveFolderLayout | null | undefined,
      options?: WriteDriveFolderLayoutOptions,
    ) => writeDriveFolderLayoutInStore(deps, folderId, layout, options),
    reconcileSyncChanges: createDriveSyncReconcileDelegate(),
  });
}
