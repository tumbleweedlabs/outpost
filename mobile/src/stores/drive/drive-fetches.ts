import { LATEST_SEQ_HEADER, parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';

import {
  DriveRequestError,
  driveSearchSortFor,
  searchHitToDriveItem,
  type DriveItem,
  type DriveListing,
  type DriveOrder,
  type DriveSearchSort,
  type DriveSort,
  type DriveTag,
} from '../../drive';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { SqliteTransaction } from '../../storage/types';
import type { StoreCoreBundle } from '../core/index';
import { isLocalCacheCursor } from '../core/local-cursor';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';
import {
  DRIVE_CACHED_TAGS_KEY,
  DRIVE_DEFAULT_WRITE_LANE,
  dedupeDriveIds,
  deleteCachedDriveFolderLayoutTx,
  driveCachedFolderLayoutKey,
  driveCachedViewKey,
  evictDriveSubtreeInTx,
  markCachedDriveFolderListedTx,
  markCachedDriveFoldersOnlyListedTx,
  upsertDriveBulkAndSearchItemsTx,
  upsertDriveSearchItemsTx,
  writeCachedDriveFolderLayoutTx,
  writeCachedDriveTagsTx,
  writeCachedDriveViewSnapshotTx,
  type DriveSubtreeEvictionResult,
} from './drive-sqlite';
import { filterWriteEligibleDriveItems, type DriveWriteOrderTracker } from './drive-write-epoch';

export const DRIVE_RECURSIVE_DEFAULT_LIMIT = 500;
export const DRIVE_RECURSIVE_MAX_LIMIT = 1000;
export const DRIVE_FOLDER_CHILDREN_MAX_PAGES = 20;
export const DRIVE_TAGS_FETCH_LIMIT = 200;
export const DRIVE_FETCH_DEFAULT_CHUNK_SIZE = 25;
export const DRIVE_TAGS_WRITE_LANE = 'drive:tags';

export type DriveStoreApiClientMode = 'foreground' | 'background';
export type DriveStoreCacheWriteStatus = 'committed' | 'scheduled' | 'skipped' | 'failed';

export interface DriveStoreCacheWriteResult {
  readonly status: DriveStoreCacheWriteStatus;
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  /**
   * `true` when at least one row was dropped by `TombstoneFenceRegistry`
   * (including cap-overflow `evictedFloorEpoch`) or `excludeIds`, allowing
   * callers such as `prefetchBackground` to skip destructive tree sweeps.
   */
  readonly droppedByFence: boolean;
}

export interface DriveStoreFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  readonly cacheWrite: DriveStoreCacheWriteResult;
}

export interface DriveStoreFetchOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: DriveStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
  /** Optional pre-captured fence token (defaults to capturing strictly before network I/O). */
  readonly fenceToken?: FenceToken;
  /** Optional pre-captured rebuild generation (defaults to capturing strictly before network I/O). */
  readonly expectedGeneration?: number;
}

export interface FetchDriveListingOptions extends DriveStoreFetchOptions {
  readonly view?: 'folder' | 'recent' | 'starred';
  readonly folderId?: string | null;
  /** Alias for `folderId` for ergonomics with existing Drive API helpers. */
  readonly parentId?: string | null;
  readonly sort?: DriveSort;
  readonly order?: DriveOrder;
  readonly showHidden?: boolean;
  readonly foldersOnly?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number;
  /**
   * Optional set of IDs deleted during an enclosing prefetch run; excluded from
   * SQLite writes and view snapshots inside the transaction in addition to
   * `core.fences` and `writeOrder`.
   */
  readonly excludeIds?: ReadonlySet<string>;
}

export interface FetchDriveFolderChildrenOptions extends DriveStoreFetchOptions {
  readonly parentId: string | null;
  readonly showHidden?: boolean;
  readonly limit?: number;
  /** Maximum pages of `folders_only=true` to fetch (clamped to `1..20`, default `20`). */
  readonly maxPages?: number;
}

export interface FetchDriveRecursivePageOptions extends DriveStoreFetchOptions {
  readonly showHidden?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly chunkSize?: number;
  /**
   * Optional set of IDs deleted during an enclosing prefetch run; excluded from
   * SQLite writes inside each transaction in addition to `core.fences` and `writeOrder`.
   */
  readonly excludeIds?: ReadonlySet<string>;
}

export interface FetchDriveRecursivePageResult {
  readonly listing: DriveListing;
  readonly data: DriveListing;
  readonly latestSeq: string | null;
  readonly cacheWrite: DriveStoreCacheWriteResult;
}

export interface FetchDriveTagsOptions extends DriveStoreFetchOptions {
  readonly limit?: number;
}

export interface FetchDriveTaggedOptions extends DriveStoreFetchOptions {
  readonly tag: string;
  readonly showHidden?: boolean;
  readonly sort?: DriveSort;
  readonly order?: DriveOrder;
  readonly searchSort?: DriveSearchSort;
  readonly cursor?: string | null;
  readonly limit?: number;
}

export interface DriveTaggedPage {
  readonly items: DriveItem[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

export interface FetchDriveItemOptions extends DriveStoreFetchOptions {
  readonly id: string;
  readonly showHidden?: boolean;
}

export interface DriveFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly writeOrder: DriveWriteOrderTracker;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /**
   * Optional post-commit tombstone observer invoked after confirmed HTTP `404`
   * eviction commits so an active Drive full-tree prefetch never resurrects
   * evicted items or descendants.
   */
  readonly onDriveTombstones?: (deletedIds: readonly string[]) => void;
}

export interface DriveFetchOperations {
  readonly fetchListing: (
    options?: FetchDriveListingOptions,
  ) => Promise<DriveStoreFetchResult<DriveListing>>;
  readonly fetchFolderChildren: (
    options: FetchDriveFolderChildrenOptions,
  ) => Promise<DriveStoreFetchResult<DriveItem[]>>;
  readonly fetchRecursivePage: (
    options?: FetchDriveRecursivePageOptions,
  ) => Promise<FetchDriveRecursivePageResult>;
  readonly fetchTags: (
    options?: FetchDriveTagsOptions,
  ) => Promise<DriveStoreFetchResult<DriveTag[]>>;
  readonly fetchTagged: (
    options: FetchDriveTaggedOptions,
  ) => Promise<DriveStoreFetchResult<DriveTaggedPage>>;
  readonly fetchItem: (options: FetchDriveItemOptions) => Promise<DriveStoreFetchResult<DriveItem>>;
}

export type PersistDriveCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

export interface FilterDriveItemsForWriteResult {
  readonly kept: readonly DriveItem[];
  readonly fencedDropped: readonly DriveItem[];
  readonly staleDropped: readonly DriveItem[];
}

// -----------------------------------------------------------------------------
// Shared HTTP, fence-filtering, and safe cache-write helpers
// -----------------------------------------------------------------------------

function extractProblemDetail(error: unknown): {
  readonly detail: string | null;
  readonly code: string | null;
} {
  if (!error || typeof error !== 'object') {
    return { detail: null, code: null };
  }
  const record = error as Record<string, unknown>;
  const detail =
    (typeof record.detail === 'string' && record.detail.trim()) ||
    (typeof record.title === 'string' && record.title.trim()) ||
    null;
  return {
    detail,
    code: typeof record.code === 'string' ? record.code : null,
  };
}

export function toDriveRequestError(
  result: { readonly error?: unknown; readonly response: Response },
  fallback: string,
): DriveRequestError {
  const { detail, code } = extractProblemDetail(result.error);
  return new DriveRequestError(result.response.status, detail ?? fallback, code);
}

export function unwrapDriveResponse<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  fallback: string,
): T {
  if (result.response.ok && result.data !== undefined) {
    return result.data;
  }
  throw toDriveRequestError(result, fallback);
}

function extractLatestSeq(response: Response | undefined): bigint | undefined {
  return parseLatestSeq(response?.headers?.get(LATEST_SEQ_HEADER));
}

function mergePageLatestSeq(
  currentMin: bigint | undefined,
  nextSeq: bigint | undefined,
): bigint | undefined {
  if (nextSeq === undefined) {
    return currentMin;
  }
  if (currentMin === undefined) {
    return nextSeq;
  }
  return nextSeq < currentMin ? nextSeq : currentMin;
}

function formatLatestSeq(seq: bigint | undefined): string | null {
  return seq !== undefined ? seq.toString() : null;
}

function selectApiClient(
  deps: Pick<DriveFetchDeps, 'apiClient' | 'backgroundApiClient'>,
  clientMode: DriveStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveWritePriority(
  options: DriveStoreFetchOptions | undefined,
  defaultForegroundPriority: CacheOperationPriority = 'background',
): CacheOperationPriority {
  if (options?.priority) {
    return options.priority;
  }
  if (options?.client === 'background') {
    return 'background';
  }
  return defaultForegroundPriority;
}

function makeEmptyCacheWrite(
  status: DriveStoreCacheWriteStatus,
  skipReason?: StoreWriteSkipReason,
): DriveStoreCacheWriteResult {
  return {
    status,
    committed: status === 'committed',
    ...(skipReason ? { skipReason } : {}),
    writtenCount: 0,
    fencedDroppedCount: 0,
    staleDroppedCount: 0,
    droppedByFence: false,
  };
}

function dedupeItemsById(items: readonly DriveItem[]): DriveItem[] {
  if (items.length <= 1) {
    return items.filter((item) => typeof item?.id === 'string' && item.id.trim().length > 0);
  }
  const seen = new Set<string>();
  const out: DriveItem[] = [];
  for (const item of items) {
    const id = item?.id?.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(item);
  }
  return out;
}

function safeParseDriveItemJson(rawJson: string | null | undefined): DriveItem | null {
  if (!rawJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { readonly id?: unknown }).id === 'string'
    ) {
      return parsed as DriveItem;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pure read-only guard run INSIDE each SQLite transaction to filter out:
 * 1. Items in `excludeIds` (mid-run prefetch deletions),
 * 2. Items whose own ID or `parent_id` is fenced in `'drive'` at or after `writeToken`,
 * 3. Items whose `writeToken` is strictly older than a newer committed write in `writeOrder`.
 */
export function filterDriveItemsForWrite(
  items: readonly DriveItem[],
  writeToken: FenceToken,
  fences: TombstoneFenceRegistry,
  writeOrder: DriveWriteOrderTracker,
  excludeIds?: ReadonlySet<string>,
): FilterDriveItemsForWriteResult {
  const preFiltered: DriveItem[] = [];
  const preFencedDropped: DriveItem[] = [];

  for (const item of items) {
    const id = item?.id?.trim();
    if (!id) {
      continue;
    }
    const parentId = item.parent_id?.trim() || '';
    if (
      excludeIds?.has(id) ||
      (parentId.length > 0 && fences.isIdFenced('drive', parentId, writeToken))
    ) {
      preFencedDropped.push(item);
      continue;
    }
    preFiltered.push(item);
  }

  const eligibility = filterWriteEligibleDriveItems({
    items: preFiltered,
    writeToken,
    fences,
    writeOrder,
    extractId: (item) => item.id,
  });

  return {
    kept: eligibility.kept,
    fencedDropped: [...preFencedDropped, ...eligibility.fencedDropped],
    staleDropped: eligibility.staleDropped,
  };
}

/**
 * Schedules or awaits a Drive local cache write on `StoreWriteQueue` while
 * containing non-disk-full SQLite errors so valid server responses are never
 * rejected by transient local cache write failures.
 */
export async function persistDriveCacheWriteSafely<T = void>(
  deps: Pick<DriveFetchDeps, 'core' | 'onBackgroundError'>,
  laneKey: string,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistDriveCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(laneKey, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(laneKey, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

interface InternalStepResult {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
}

function toCacheWriteResult(
  persisted: PersistDriveCacheWriteResult<InternalStepResult>,
): DriveStoreCacheWriteResult {
  if (persisted.kind === 'scheduled') {
    return makeEmptyCacheWrite('scheduled');
  }
  if (persisted.kind === 'error') {
    return makeEmptyCacheWrite('failed');
  }
  if (!persisted.outcome.ok) {
    return makeEmptyCacheWrite('skipped', persisted.outcome.reason);
  }
  const step = persisted.outcome.value;
  if (!step.committed) {
    return {
      status: 'skipped',
      committed: false,
      ...(step.skipReason ? { skipReason: step.skipReason } : {}),
      writtenCount: step.writtenCount,
      fencedDroppedCount: step.fencedDroppedCount,
      staleDroppedCount: step.staleDroppedCount,
      droppedByFence: step.droppedByFence,
    };
  }
  return {
    status: 'committed',
    committed: true,
    writtenCount: step.writtenCount,
    fencedDroppedCount: step.fencedDroppedCount,
    staleDroppedCount: step.staleDroppedCount,
    droppedByFence: step.droppedByFence,
  };
}

function commitDriveWriteTracking(
  deps: Pick<DriveFetchDeps, 'core' | 'writeOrder'>,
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

/**
 * Verifies inside an active transaction that every ID in `ids` actually exists
 * in `drive_cached_items`. Prevents marking a folder as listed when items were
 * rejected only by `DriveWriteOrderTracker`'s LRU `evictedFloorToken` and are
 * not actually present in cache.
 */
async function allDriveIdsExistInBulkTx(
  tx: SqliteTransaction,
  ids: readonly string[],
): Promise<boolean> {
  const clean = dedupeDriveIds(ids);
  if (clean.length === 0) {
    return true;
  }
  const row = await tx.getFirst<{ readonly cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM drive_cached_items
     WHERE item_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(clean)],
  );
  return Number(row?.cnt ?? 0) === clean.length;
}

/**
 * Builds Recent/Starred snapshot items strictly excluding fenced items and
 * substituting any fresher `drive_cached_items` row for `staleDropped` items so
 * an older in-flight listing page never regresses a Recent/Starred snapshot
 * behind a newer committed item — while verifying view membership (`starred`
 * and `showHidden`) on the fresher row.
 */
async function buildFreshViewSnapshotItemsTx(
  tx: SqliteTransaction,
  rawItems: readonly DriveItem[],
  fencedDropped: readonly DriveItem[],
  staleDropped: readonly DriveItem[],
  context: { readonly view: 'recent' | 'starred'; readonly showHidden: boolean },
): Promise<DriveItem[]> {
  const fencedIds = new Set(fencedDropped.map((item) => item.id.trim()));
  const staleIds = dedupeDriveIds(staleDropped.map((item) => item.id));
  const fresherById = new Map<string, DriveItem>();

  if (staleIds.length > 0) {
    const rows = await tx.getAll<{ readonly item_id: string; readonly item_json: string }>(
      `SELECT item_id, item_json
       FROM drive_cached_items
       WHERE item_id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(staleIds)],
    );
    for (const row of rows) {
      const parsed = safeParseDriveItemJson(row.item_json);
      if (parsed) {
        fresherById.set(row.item_id, parsed);
      }
    }
  }

  const out: DriveItem[] = [];
  for (const item of rawItems) {
    const id = item.id.trim();
    if (!id || fencedIds.has(id)) {
      continue;
    }
    const candidate = fresherById.get(id) ?? item;
    if (context.view === 'starred' && !candidate.starred) {
      continue;
    }
    if (!context.showHidden && Boolean(candidate.hidden)) {
      continue;
    }
    out.push(candidate);
  }
  return out;
}

// -----------------------------------------------------------------------------
// 1. fetchListing
// -----------------------------------------------------------------------------

export async function fetchDriveListingInStore(
  deps: DriveFetchDeps,
  options: FetchDriveListingOptions = {},
): Promise<DriveStoreFetchResult<DriveListing>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const view = options.view ?? 'folder';
  const rawFolderId = view === 'folder' ? (options.folderId ?? options.parentId ?? null) : null;
  const effectiveFolderId = rawFolderId?.trim() || null;
  const rawCursor = options.cursor?.trim() ?? '';
  const serverCursor = rawCursor && !isLocalCacheCursor(rawCursor) ? rawCursor : null;
  const isFirstPage = serverCursor === null;
  const showHidden = Boolean(options.showHidden);

  const response = await apiClient.GET('/api/v1/drive/items', {
    signal: options.signal,
    params: {
      query: {
        view,
        ...(effectiveFolderId ? { parent_id: effectiveFolderId } : {}),
        ...(options.sort ? { sort: options.sort } : {}),
        ...(options.order ? { order: options.order } : {}),
        ...(showHidden ? { show_hidden: true } : {}),
        ...(options.foldersOnly ? { folders_only: true } : {}),
        ...(serverCursor ? { cursor: serverCursor } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    },
  });

  const listing = unwrapDriveResponse(response, 'Could not load this folder.');
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const rawItems = dedupeItemsById(listing.items ?? []);
  const now = options.now ?? new Date().toISOString();

  const isDefaultRecentSnapshot =
    isFirstPage &&
    view === 'recent' &&
    (options.sort === undefined || options.sort === 'modified') &&
    (options.order === undefined || options.order === 'desc');
  const isDefaultStarredSnapshot =
    isFirstPage &&
    view === 'starred' &&
    (options.sort === undefined || options.sort === 'name') &&
    (options.order === undefined || options.order === 'asc');
  const isFolderPage1 = isFirstPage && view === 'folder';

  if (
    rawItems.length === 0 &&
    !isDefaultRecentSnapshot &&
    !isDefaultStarredSnapshot &&
    !isFolderPage1
  ) {
    return {
      data: listing,
      latestSeq,
      cacheWrite: makeEmptyCacheWrite('committed'),
    };
  }

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let committedKeptIds: string[] = [];
      let committedMetadataKeys: string[] = [];
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;
      let folderFenced = false;

      const outcome = await scope.runTransaction(async (tx) => {
        // Reset per-attempt buffers in case a transaction callback is ever retried.
        committedKeptIds = [];
        committedMetadataKeys = [];
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;
        folderFenced = false;

        if (
          view === 'folder' &&
          effectiveFolderId !== null &&
          (fences.isIdFenced('drive', effectiveFolderId, fenceToken) ||
            Boolean(options.excludeIds?.has(effectiveFolderId)))
        ) {
          folderFenced = true;
          fencedDroppedCount = rawItems.length;
          return;
        }

        const filtered = filterDriveItemsForWrite(
          rawItems,
          fenceToken,
          fences,
          deps.writeOrder,
          options.excludeIds,
        );
        fencedDroppedCount = filtered.fencedDropped.length;
        staleDroppedCount = filtered.staleDropped.length;

        if (filtered.kept.length > 0) {
          writtenCount = await upsertDriveBulkAndSearchItemsTx(tx, filtered.kept, { now });
          committedKeptIds = filtered.kept.map((item) => item.id.trim());
        }

        if (isDefaultRecentSnapshot || isDefaultStarredSnapshot) {
          const snapshotView = isDefaultRecentSnapshot ? 'recent' : 'starred';
          const snapshotKey = driveCachedViewKey(snapshotView, showHidden);
          if (!deps.writeOrder.isMetadataStale(snapshotKey, fenceToken)) {
            const snapshotItems = await buildFreshViewSnapshotItemsTx(
              tx,
              rawItems,
              filtered.fencedDropped,
              filtered.staleDropped,
              { view: snapshotView, showHidden },
            );
            // Never wipe an existing snapshot when every incoming item was dropped by fences.
            const droppedEverythingByFence =
              rawItems.length > 0 && filtered.fencedDropped.length === rawItems.length;
            if (!droppedEverythingByFence) {
              await writeCachedDriveViewSnapshotTx(
                tx,
                snapshotView,
                showHidden,
                { items: snapshotItems, hasMore: Boolean(listing.has_more) },
                now,
              );
              committedMetadataKeys.push(snapshotKey);
            }
          }
        } else if (isFolderPage1) {
          const droppedEverythingByFence =
            rawItems.length > 0 && filtered.kept.length === 0 && filtered.staleDropped.length === 0;
          const staleItemsExistInBulk =
            filtered.staleDropped.length === 0
              ? true
              : await allDriveIdsExistInBulkTx(
                  tx,
                  filtered.staleDropped.map((item) => item.id),
                );
          if (!droppedEverythingByFence && staleItemsExistInBulk) {
            if (options.foldersOnly) {
              await markCachedDriveFoldersOnlyListedTx(tx, effectiveFolderId, now);
            } else {
              await markCachedDriveFolderListedTx(tx, effectiveFolderId, now);
            }
          }
          if (!droppedEverythingByFence && !options.foldersOnly && effectiveFolderId !== null) {
            const layoutKey = driveCachedFolderLayoutKey(effectiveFolderId);
            if (!deps.writeOrder.isMetadataStale(layoutKey, fenceToken)) {
              if (listing.folder_layout === 'list' || listing.folder_layout === 'grid') {
                await writeCachedDriveFolderLayoutTx(
                  tx,
                  effectiveFolderId,
                  listing.folder_layout,
                  now,
                );
              } else {
                await deleteCachedDriveFolderLayoutTx(tx, effectiveFolderId);
              }
              committedMetadataKeys.push(layoutKey);
            }
          }
        }
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      if (folderFenced) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount,
          staleDroppedCount: 0,
          droppedByFence: true,
        };
      }

      // Update write-order epochs, metadata tokens, and supersede fences ONLY after commit.
      commitDriveWriteTracking(deps, committedKeptIds, fenceToken);
      for (const metadataKey of committedMetadataKeys) {
        deps.writeOrder.recordMetadataCommitted(metadataKey, fenceToken);
      }

      return {
        committed: true,
        writtenCount,
        fencedDroppedCount,
        staleDroppedCount,
        droppedByFence: fencedDroppedCount > 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    data: listing,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 2. fetchFolderChildren
// -----------------------------------------------------------------------------

export async function fetchDriveFolderChildrenInStore(
  deps: DriveFetchDeps,
  options: FetchDriveFolderChildrenOptions,
): Promise<DriveStoreFetchResult<DriveItem[]>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const parentId = options.parentId?.trim() || null;
  const showHidden = Boolean(options.showHidden);
  const rawMaxPages = options.maxPages ?? DRIVE_FOLDER_CHILDREN_MAX_PAGES;
  const maxPages = Number.isFinite(rawMaxPages)
    ? Math.max(1, Math.min(DRIVE_FOLDER_CHILDREN_MAX_PAGES, Math.floor(rawMaxPages)))
    : DRIVE_FOLDER_CHILDREN_MAX_PAGES;

  const collected: DriveItem[] = [];
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  let minSeq: bigint | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const response = await apiClient.GET('/api/v1/drive/items', {
      signal: options.signal,
      params: {
        query: {
          view: 'folder',
          ...(parentId ? { parent_id: parentId } : {}),
          folders_only: true,
          sort: 'name',
          order: 'asc',
          ...(showHidden ? { show_hidden: true } : {}),
          ...(cursor ? { cursor } : {}),
          ...(options.limit ? { limit: options.limit } : {}),
        },
      },
    });
    const listing: DriveListing = unwrapDriveResponse(response, 'Could not load folders.');
    minSeq = mergePageLatestSeq(minSeq, extractLatestSeq(response.response));

    for (const item of listing.items ?? []) {
      const id = item?.id?.trim();
      if (!id || seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);
      collected.push(item);
    }

    if (!listing.has_more || !listing.next_cursor || listing.next_cursor === cursor) {
      break;
    }
    cursor = listing.next_cursor;
  }

  const latestSeq = formatLatestSeq(minSeq);
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let committedKeptIds: string[] = [];
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;
      let parentFenced = false;

      const outcome = await scope.runTransaction(async (tx) => {
        committedKeptIds = [];
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;
        parentFenced = false;

        if (parentId !== null && fences.isIdFenced('drive', parentId, fenceToken)) {
          parentFenced = true;
          fencedDroppedCount = collected.length;
          return;
        }

        const filtered = filterDriveItemsForWrite(collected, fenceToken, fences, deps.writeOrder);
        fencedDroppedCount = filtered.fencedDropped.length;
        staleDroppedCount = filtered.staleDropped.length;

        if (filtered.kept.length > 0) {
          writtenCount = await upsertDriveBulkAndSearchItemsTx(tx, filtered.kept, { now });
          committedKeptIds = filtered.kept.map((item) => item.id.trim());
        }

        const droppedEverythingByFence =
          collected.length > 0 && filtered.kept.length === 0 && filtered.staleDropped.length === 0;
        const staleItemsExistInBulk =
          filtered.staleDropped.length === 0
            ? true
            : await allDriveIdsExistInBulkTx(
                tx,
                filtered.staleDropped.map((item) => item.id),
              );
        if (!droppedEverythingByFence && staleItemsExistInBulk) {
          await markCachedDriveFoldersOnlyListedTx(tx, parentId, now);
        }
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      if (parentFenced) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount,
          staleDroppedCount: 0,
          droppedByFence: true,
        };
      }

      commitDriveWriteTracking(deps, committedKeptIds, fenceToken);

      return {
        committed: true,
        writtenCount,
        fencedDroppedCount,
        staleDroppedCount,
        droppedByFence: fencedDroppedCount > 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    data: collected,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 3. fetchRecursivePage (#1284 strict recursive=true contract)
// -----------------------------------------------------------------------------

export async function fetchDriveRecursivePageInStore(
  deps: DriveFetchDeps,
  options: FetchDriveRecursivePageOptions = {},
): Promise<FetchDriveRecursivePageResult> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const rawLimit = options.limit ?? DRIVE_RECURSIVE_DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(DRIVE_RECURSIVE_MAX_LIMIT, Math.floor(rawLimit)))
    : DRIVE_RECURSIVE_DEFAULT_LIMIT;
  const cursor = options.cursor?.trim() || null;

  // Strictly enforce #1284: NEVER send `parent_id`, `view`, `folders_only`, `sort`, or `order`.
  const response = await apiClient.GET('/api/v1/drive/items', {
    signal: options.signal,
    params: {
      query: {
        recursive: true,
        ...(options.showHidden ? { show_hidden: true } : {}),
        ...(cursor ? { cursor } : {}),
        limit,
      },
    },
  });

  const listing = unwrapDriveResponse(response, 'Could not load Drive tree.');
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const rawItems = dedupeItemsById(listing.items ?? []);
  const now = options.now ?? new Date().toISOString();

  if (rawItems.length === 0) {
    return {
      listing,
      data: listing,
      latestSeq,
      cacheWrite: makeEmptyCacheWrite('committed'),
    };
  }

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let totalWritten = 0;
      let totalFencedDropped = 0;
      let totalStaleDropped = 0;

      let pendingChunkKeptIds: string[] = [];
      let pendingChunkWritten = 0;
      let pendingChunkFencedDropped = 0;
      let pendingChunkStaleDropped = 0;

      const chunked = await scope.runChunked({
        items: rawItems,
        chunkSize: options.chunkSize ?? DRIVE_FETCH_DEFAULT_CHUNK_SIZE,
        writeChunk: async (tx, chunk) => {
          pendingChunkKeptIds = [];
          pendingChunkWritten = 0;
          pendingChunkFencedDropped = 0;
          pendingChunkStaleDropped = 0;

          const filtered = filterDriveItemsForWrite(
            chunk,
            fenceToken,
            fences,
            deps.writeOrder,
            options.excludeIds,
          );
          pendingChunkFencedDropped = filtered.fencedDropped.length;
          pendingChunkStaleDropped = filtered.staleDropped.length;

          if (filtered.kept.length > 0) {
            pendingChunkWritten = await upsertDriveBulkAndSearchItemsTx(tx, filtered.kept, { now });
            pendingChunkKeptIds = filtered.kept.map((item) => item.id.trim());
          }
        },
        onChunkCommitted: () => {
          totalWritten += pendingChunkWritten;
          totalFencedDropped += pendingChunkFencedDropped;
          totalStaleDropped += pendingChunkStaleDropped;
          commitDriveWriteTracking(deps, pendingChunkKeptIds, fenceToken);
        },
      });

      if (!chunked.ok) {
        return {
          committed: false,
          ...(chunked.stoppedReason ? { skipReason: chunked.stoppedReason } : {}),
          writtenCount: totalWritten,
          fencedDroppedCount: totalFencedDropped,
          staleDroppedCount: totalStaleDropped,
          droppedByFence: totalFencedDropped > 0,
        };
      }

      return {
        committed: true,
        writtenCount: totalWritten,
        fencedDroppedCount: totalFencedDropped,
        staleDroppedCount: totalStaleDropped,
        droppedByFence: totalFencedDropped > 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    listing,
    data: listing,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 4. fetchTags
// -----------------------------------------------------------------------------

export async function fetchDriveTagsInStore(
  deps: DriveFetchDeps,
  options: FetchDriveTagsOptions = {},
): Promise<DriveStoreFetchResult<DriveTag[]>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const rawLimit = options.limit ?? DRIVE_TAGS_FETCH_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.floor(rawLimit))
    : DRIVE_TAGS_FETCH_LIMIT;

  const response = await apiClient.GET('/api/v1/drive/tags', {
    signal: options.signal,
    params: {
      query: {
        sort: 'name',
        limit,
      },
    },
  });

  const data = unwrapDriveResponse(response, 'Could not load Drive tags.');
  const tags = [...(data.items ?? [])];
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_TAGS_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let skippedStale = false;
      const outcome = await scope.runTransaction(async (tx) => {
        skippedStale = false;
        if (deps.writeOrder.isMetadataStale(DRIVE_CACHED_TAGS_KEY, fenceToken)) {
          skippedStale = true;
          return;
        }
        await writeCachedDriveTagsTx(tx, tags, now);
      });
      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }
      if (skippedStale) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: tags.length,
          droppedByFence: false,
        };
      }
      deps.writeOrder.recordMetadataCommitted(DRIVE_CACHED_TAGS_KEY, fenceToken);
      return {
        committed: true,
        writtenCount: tags.length,
        fencedDroppedCount: 0,
        staleDroppedCount: 0,
        droppedByFence: false,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return {
    data: tags,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 5. fetchTagged (writes FTS5 `drive_search_items` ONLY)
// -----------------------------------------------------------------------------

export async function fetchDriveTaggedInStore(
  deps: DriveFetchDeps,
  options: FetchDriveTaggedOptions,
): Promise<DriveStoreFetchResult<DriveTaggedPage>> {
  const cleanTag = options.tag.trim();
  if (!cleanTag) {
    return {
      data: { items: [], next_cursor: null, has_more: false },
      latestSeq: null,
      cacheWrite: makeEmptyCacheWrite('committed'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const searchSort: DriveSearchSort =
    options.searchSort ?? driveSearchSortFor(options.sort ?? 'name', options.order ?? 'asc');
  const rawCursor = options.cursor?.trim() ?? '';
  const serverCursor = rawCursor && !isLocalCacheCursor(rawCursor) ? rawCursor : undefined;

  const response = await apiClient.GET('/api/v1/drive/search', {
    signal: options.signal,
    params: {
      query: {
        tag: [cleanTag],
        sort: searchSort,
        ...(options.showHidden ? { include_hidden: true } : {}),
        ...(serverCursor ? { cursor: serverCursor } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    },
  });

  const page = unwrapDriveResponse(response, 'Could not load tagged items.');
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const items = (page.items ?? []).map(searchHitToDriveItem);
  const dedupedItems = dedupeItemsById(items);
  const normalizedPage: DriveTaggedPage = {
    items,
    next_cursor: page.next_cursor ?? null,
    has_more: Boolean(page.has_more),
  };

  if (dedupedItems.length === 0) {
    return {
      data: normalizedPage,
      latestSeq,
      cacheWrite: makeEmptyCacheWrite('committed'),
    };
  }

  const now = options.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;

      const outcome = await scope.runTransaction(async (tx) => {
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;

        const filtered = filterDriveItemsForWrite(
          dedupedItems,
          fenceToken,
          fences,
          deps.writeOrder,
        );
        fencedDroppedCount = filtered.fencedDropped.length;
        staleDroppedCount = filtered.staleDropped.length;

        if (filtered.kept.length > 0) {
          // Write ONLY to `drive_search_items` — `searchHitToDriveItem` omits
          // `write_etag`, `mime_type`, `explicit_tags`, and folder summaries,
          // so never overwrite richer `drive_cached_items` rows.
          writtenCount = await upsertDriveSearchItemsTx(tx, filtered.kept, { now });
        }
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      // Intentionally do NOT record `writeOrder` OR call `fences.supersedeId`
      // after FTS-only tag writes: clearing a tombstone fence without recording
      // `writeOrder` would allow an older pre-delete bulk listing to overwrite a
      // restored item. Newer tokens already pass the fence (`token > fencedAt`)
      // and the next bulk write supersedes it cleanly.

      return {
        committed: true,
        writtenCount,
        fencedDroppedCount,
        staleDroppedCount,
        droppedByFence: fencedDroppedCount > 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    data: normalizedPage,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 6. fetchItem (with hidden-item 404 safety probe + atomic cascade/fence)
// -----------------------------------------------------------------------------

export async function fetchDriveItemInStore(
  deps: DriveFetchDeps,
  options: FetchDriveItemOptions,
): Promise<DriveStoreFetchResult<DriveItem>> {
  const cleanId = options.id.trim();
  if (!cleanId) {
    throw new DriveRequestError(400, 'Drive item ID is required.');
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);
  const showHidden = options.showHidden === true;

  const primaryResponse = await apiClient.GET('/api/v1/drive/items/{id}', {
    signal: options.signal,
    params: {
      path: { id: cleanId },
      query: showHidden ? { show_hidden: true } : {},
    },
  });

  if (!primaryResponse.response.ok || primaryResponse.data === undefined) {
    const primaryError = toDriveRequestError(primaryResponse, 'Could not load this item.');

    if (primaryError.status === 404) {
      let confirmed404 = showHidden;

      if (!showHidden) {
        // Hidden-item 404 safety: server returns 404 for live hidden items when
        // `show_hidden=true` is omitted. Probe with `show_hidden=true` before
        // fencing or evicting; if probe returns 200 (or fails without confirming 404),
        // leave cache untouched and still throw the original 404 without leaking.
        try {
          const probeResponse = await apiClient.GET('/api/v1/drive/items/{id}', {
            signal: options.signal,
            params: {
              path: { id: cleanId },
              query: { show_hidden: true },
            },
          });
          confirmed404 = probeResponse.response.status === 404;
        } catch {
          confirmed404 = false;
        }
      }

      if (confirmed404 && !deps.writeOrder.isStale(cleanId, fenceToken)) {
        // Synchronously fence BOTH `'drive'` and `'notes'` BEFORE awaiting SQLite
        // eviction so concurrent in-flight fetches captured prior to this 404
        // cannot resurrect the deleted item or Note.
        const fenceEpoch = fences.fenceId('drive', cleanId);
        fences.fenceId('notes', cleanId, { atEpoch: fenceEpoch });

        const now = options.now ?? new Date().toISOString();
        const persistedEviction =
          await persistDriveCacheWriteSafely<DriveSubtreeEvictionResult | null>(
            deps,
            DRIVE_DEFAULT_WRITE_LANE,
            false,
            async (scope) => {
              let result: DriveSubtreeEvictionResult | null = null;
              const outcome = await scope.runTransaction(async (tx) => {
                result = null;
                if (deps.writeOrder.isStale(cleanId, fenceEpoch)) {
                  return;
                }
                const evicted = await evictDriveSubtreeInTx(tx, [cleanId], { now });
                const discoveredIds = dedupeDriveIds([
                  cleanId,
                  ...evicted.affectedDriveIds,
                  ...evicted.affectedNoteIds,
                ]);
                if (discoveredIds.length > 0) {
                  fences.fenceIds('drive', discoveredIds, { atEpoch: fenceEpoch });
                  fences.fenceIds('notes', discoveredIds, { atEpoch: fenceEpoch });
                }
                result = evicted;
              });
              return outcome.ok ? result : null;
            },
            {
              expectedGeneration,
              priority: resolveWritePriority(options, 'normal'),
              diskFullGuard: options.diskFullGuard,
              useFtsLane: true,
            },
          );

        // Notify active prefetch observer strictly AFTER commit.
        if (
          persistedEviction.kind === 'completed' &&
          persistedEviction.outcome.ok &&
          persistedEviction.outcome.value !== null &&
          deps.onDriveTombstones
        ) {
          const notifyIds = dedupeDriveIds([
            cleanId,
            ...persistedEviction.outcome.value.affectedDriveIds,
            ...persistedEviction.outcome.value.affectedNoteIds,
          ]);
          if (notifyIds.length > 0) {
            try {
              deps.onDriveTombstones(notifyIds);
            } catch {
              // Isolate observer callback errors so the 404 still propagates cleanly.
            }
          }
        }
      }
    }

    throw primaryError;
  }

  const item = primaryResponse.data;
  const latestSeq = formatLatestSeq(extractLatestSeq(primaryResponse.response));
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistDriveCacheWriteSafely<InternalStepResult>(
    deps,
    DRIVE_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let committedKeptIds: string[] = [];
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;

      const outcome = await scope.runTransaction(async (tx) => {
        committedKeptIds = [];
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;

        const filtered = filterDriveItemsForWrite([item], fenceToken, fences, deps.writeOrder);
        fencedDroppedCount = filtered.fencedDropped.length;
        staleDroppedCount = filtered.staleDropped.length;

        if (filtered.kept.length > 0) {
          writtenCount = await upsertDriveBulkAndSearchItemsTx(tx, filtered.kept, { now });
          committedKeptIds = filtered.kept.map((entry) => entry.id.trim());
        }
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      commitDriveWriteTracking(deps, committedKeptIds, fenceToken);

      return {
        committed: true,
        writtenCount,
        fencedDroppedCount,
        staleDroppedCount,
        droppedByFence: fencedDroppedCount > 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    data: item,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

/**
 * Binds all six Drive Instance fetch-and-cache operations to one session-scoped
 * `DriveFetchDeps` bundle for direct composition into `createDriveReadThroughStore`.
 */
export function createDriveFetchOperations(deps: DriveFetchDeps): DriveFetchOperations {
  return Object.freeze({
    fetchListing: (options?: FetchDriveListingOptions) => fetchDriveListingInStore(deps, options),
    fetchFolderChildren: (options: FetchDriveFolderChildrenOptions) =>
      fetchDriveFolderChildrenInStore(deps, options),
    fetchRecursivePage: (options?: FetchDriveRecursivePageOptions) =>
      fetchDriveRecursivePageInStore(deps, options),
    fetchTags: (options?: FetchDriveTagsOptions) => fetchDriveTagsInStore(deps, options),
    fetchTagged: (options: FetchDriveTaggedOptions) => fetchDriveTaggedInStore(deps, options),
    fetchItem: (options: FetchDriveItemOptions) => fetchDriveItemInStore(deps, options),
  });
}
