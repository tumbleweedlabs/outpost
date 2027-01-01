import { parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '../../auth/capabilities';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import { DriveRequestError, type DriveItem, type DriveListing, type DriveTag } from '../../drive';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import {
  createLinkedAbortSignal,
  type DriveLiveUpsertHook,
  type DriveTombstoneHook,
  type FenceToken,
  type StoreCoreBundle,
} from '../core';
import {
  DRIVE_RECURSIVE_DEFAULT_LIMIT,
  fetchDriveListingInStore,
  fetchDriveRecursivePageInStore,
  fetchDriveTagsInStore,
  toDriveRequestError,
  type DriveFetchDeps,
  type DriveStoreApiClientMode,
} from './drive-fetches';
import {
  evictDriveSubtreeInStore,
  markDriveFolderListedInStore,
  upsertCachedDriveItemsInStore,
  type DriveProjectionsReconcileDeps,
} from './drive-projections-reconcile';
import {
  readDriveFolderChildrenFromStore,
  readDriveItemFromStore,
  readDriveListingFromStore,
  readDriveTreeMetaFromStore,
} from './drive-reads';
import {
  clearDriveFolderTreeDirtyTx,
  dedupeDriveIds,
  deleteDriveBfsCheckpointTx,
  deleteDriveSearchItemsTx,
  driveCachedViewKey,
  evictDriveSubtreeInTx,
  isDriveFolderTreeDirty,
  readDriveBfsCheckpoint,
  readDriveFolderTreeDirtyMarker,
  readDriveFolderTreeDirtyMarkerTx,
  reconcileDriveBulkTreeTx,
  runDriveFtsTransaction,
  writeCachedDriveTreeMetaTx,
  writeCachedDriveViewSnapshotTx,
  writeDriveBfsCheckpointTx,
  type DriveBfsCheckpoint,
  type DriveFolderTreeDirtyMarker,
} from './drive-sqlite';
import type { DriveWriteOrderTracker } from './drive-write-epoch';

export const DRIVE_RECURSIVE_FULL_BUDGET_MAX_PAGES = 200;
export const DRIVE_RECURSIVE_SHORT_BUDGET_MAX_PAGES = 20;
export const DRIVE_BFS_DEFAULT_CONCURRENCY = 4;
export const DRIVE_BFS_PAGE_LIMIT = 200;
export const DRIVE_BFS_SHORT_BUDGET_MAX_FOLDERS = 25;
export const DRIVE_BFS_MAX_PAGES_PER_FOLDER = 25;
export const DRIVE_STARRED_MAX_PAGES = 20;
export const DRIVE_DELTA_REPLAY_PAGE_LIMIT = 200;
export const DRIVE_DELTA_REPLAY_MAX_PAGES = 50;
export const DRIVE_DELTA_REPLAY_MAX_UPSERTS = 250;
export const DRIVE_DELTA_FETCH_CONCURRENCY = 4;
export const MAX_TARGET_DRIVE_ITEM_FETCHES = 20;

/**
 * Unfenced sentinel ID used strictly to detect whether `TombstoneFenceRegistry`
 * overflowed its 2,048-entry cap (`evictedFloorEpoch >= pageFenceToken`), as
 * distinct from an explicit per-item tombstone fence.
 */
const FENCE_OVERFLOW_PROBE_ID = '\0__drive_fence_overflow_probe__';

export type DrivePrefetchBudget = 'short' | 'full';
export type DrivePrefetchStrategy = 'recursive' | 'bfs' | 'incremental';

/**
 * Incremental step payload emitted right after each Drive prefetch step commits
 * so thin snapshot-bridge adapters can update in-memory caches and persist
 * compact launch snapshots immediately (never losing progress on OS wake expiry).
 */
export type DriveBackgroundPrefetchStepEvent =
  | {
      readonly kind: 'recent';
      readonly showHidden: boolean;
      readonly listing: DriveListing;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'starred';
      readonly showHidden: boolean;
      readonly listing: DriveListing;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'tags';
      readonly tags: readonly DriveTag[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'root_listing';
      readonly showHidden: boolean;
      readonly listing: DriveListing;
    }
  | {
      readonly kind: 'root_folders';
      readonly showHidden: boolean;
      readonly items: readonly DriveItem[];
    };

export interface DriveBackgroundPrefetchOptions {
  /**
   * Server-advertised capabilities (`ADR-0037`). Defaults to `ctx.getCapabilities()`.
   * When `drive_recursive_list` is present, uses `GET /api/v1/drive/items?recursive=true`
   * + `#1284` delta replay; otherwise falls back to resumable capped-concurrency BFS.
   */
  readonly capabilities?: CapabilitySource;
  /**
   * Whether hidden files are enabled in user preferences (controls Recent/Starred
   * fetches and `root_listing`/`root_folders` launch snapshots). Defaults to
   * `ctx.getPreferences().show_hidden_files`. Full-tree metadata always fetches
   * with `show_hidden=true` so toggling hidden files works offline.
   */
  readonly showHidden?: boolean;
  readonly budget?: DrivePrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: string | (() => number | string);
  /** Per-run `DiskFullGuard` override (defaults to `ctx.createDiskFullGuard()`). */
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: DriveStoreApiClientMode;
  /** Optional changed Drive item IDs from quiet foreground delta catch-up. */
  readonly targetItemIds?: readonly string[];
  /** Incremental launch-snapshot callback emitted after each completed step. */
  readonly onStep?: (event: DriveBackgroundPrefetchStepEvent) => void | Promise<void>;
  /** Optional overrides for deterministic pagination/concurrency testing. */
  readonly recursivePageLimit?: number;
  readonly maxRecursivePages?: number;
  readonly bfsConcurrency?: number;
  readonly bfsPageLimit?: number;
  readonly maxBfsFolders?: number;
}

export interface DriveBackgroundPrefetchResult {
  readonly strategy: DrivePrefetchStrategy;
  readonly treeComplete: boolean;
  readonly itemsCached: number;
  readonly foldersVisited: number;
  readonly recursivePagesFetched: number;
  readonly deltaChangesReplayed: number;
  readonly recentCount: number;
  readonly starredCount: number;
  readonly tagsCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly staleGeneration: boolean;
  readonly skippedSweepDueToFenceDrop: boolean;
  readonly failedSteps: readonly string[];
}

export interface ActiveDrivePrefetchRunState {
  readonly deletedDuringRun: Set<string>;
  readonly deletedFromDelta: Set<string>;
  readonly liveUpsertedDuringRun: Set<string>;
}

export interface DrivePrefetchController {
  /** Serializes a prefetch run inside this session-scoped store instance. */
  readonly runSerialized: <T>(
    signal: AbortSignal | undefined,
    onAbortedBeforeStart: () => T,
    run: (runState: ActiveDrivePrefetchRunState) => Promise<T>,
  ) => Promise<T>;
  /** Notifies an active prefetch run of deleted/trashed Drive IDs so they are never resurrected. */
  readonly notifyDriveTombstones: DriveTombstoneHook;
  /** Notifies an active prefetch run of committed live Drive upserts so mid-run restores clear `deletedDuringRun` and `deletedFromDelta`. */
  readonly notifyDriveLiveUpserts: DriveLiveUpsertHook;
}

export interface DrivePrefetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly writeOrder: DriveWriteOrderTracker;
  readonly prefetchController: DrivePrefetchController;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  readonly onBackgroundError?: (error: unknown) => void;
}

/**
 * Creates a session-scoped prefetch mutex + mid-run tombstone/live-upsert state
 * isolated to a single `(Instance, User)` Drive store instance (`ADR-0036`) —
 * zero module-level `WeakMap`s.
 */
export function createDrivePrefetchController(): DrivePrefetchController {
  let runTail: Promise<void> = Promise.resolve();
  let activeRunState: ActiveDrivePrefetchRunState | null = null;

  const notifyDriveTombstones: DriveTombstoneHook = (deletedIds) => {
    if (!activeRunState || deletedIds.length === 0) {
      return;
    }
    for (const rawId of deletedIds) {
      const id = rawId.trim();
      if (id) {
        activeRunState.deletedDuringRun.add(id);
        activeRunState.liveUpsertedDuringRun.delete(id);
      }
    }
  };

  const notifyDriveLiveUpserts: DriveLiveUpsertHook = (upsertedIds) => {
    if (!activeRunState || upsertedIds.length === 0) {
      return;
    }
    for (const rawId of upsertedIds) {
      const id = rawId.trim();
      if (id) {
        activeRunState.deletedDuringRun.delete(id);
        activeRunState.deletedFromDelta.delete(id);
        activeRunState.liveUpsertedDuringRun.add(id);
      }
    }
  };

  async function runSerialized<T>(
    signal: AbortSignal | undefined,
    onAbortedBeforeStart: () => T,
    run: (runState: ActiveDrivePrefetchRunState) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      return onAbortedBeforeStart();
    }

    const previous = runTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    runTail = chained;

    let abortedWhileWaiting = false;
    if (signal) {
      let onAbort: (() => void) | undefined;
      const waitOutcome = await new Promise<'acquired' | 'aborted'>((resolve) => {
        if (signal.aborted) {
          resolve('aborted');
          return;
        }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => resolve('acquired'));
      });
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (waitOutcome === 'aborted' || signal.aborted) {
        abortedWhileWaiting = true;
      }
    } else {
      await previous;
    }

    if (abortedWhileWaiting) {
      // Release our queue slot as soon as `previous` settles without blocking the caller.
      void previous.then(() => {
        release();
      });
      return onAbortedBeforeStart();
    }

    const runState: ActiveDrivePrefetchRunState = {
      deletedDuringRun: new Set<string>(),
      deletedFromDelta: new Set<string>(),
      liveUpsertedDuringRun: new Set<string>(),
    };
    activeRunState = runState;
    try {
      return await run(runState);
    } finally {
      if (activeRunState === runState) {
        activeRunState = null;
      }
      release();
    }
  }

  return Object.freeze({
    runSerialized,
    notifyDriveTombstones,
    notifyDriveLiveUpserts,
  });
}

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

function resolveNowIso(now: string | (() => number | string) | undefined): string {
  if (typeof now === 'string') {
    return now;
  }
  if (typeof now === 'function') {
    const value = now();
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return new Date(value).toISOString();
    }
  }
  return new Date().toISOString();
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

function isSameDirtyMarker(
  current: DriveFolderTreeDirtyMarker | null,
  captured: DriveFolderTreeDirtyMarker | null,
): boolean {
  if (current === null) {
    return true;
  }
  if (captured === null) {
    return false;
  }
  if (current.markerId !== undefined || captured.markerId !== undefined) {
    return current.markerId === captured.markerId && current.markedAt === captured.markedAt;
  }
  return current.markedAt === captured.markedAt;
}

function selectClient(
  deps: Pick<DrivePrefetchDeps, 'apiClient' | 'backgroundApiClient'>,
  mode: DriveStoreApiClientMode,
): OutpostApiClient {
  return mode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function isDriveItemResourceType(resourceType: string): boolean {
  const normalized = resourceType.trim().toLowerCase();
  return normalized === 'item' || normalized === 'drive_item' || normalized === '';
}

function parseChangeSeq(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    return parseLatestSeq(value);
  }
  return undefined;
}

function deleteSubtreeFromSnapshot(snapshot: Map<string, DriveItem>, targetId: string): string[] {
  const existing = snapshot.get(targetId);
  const normalizedPath = existing?.path?.trim().replace(/\/+$/u, '') ?? '';
  const pathPrefix = normalizedPath ? `${normalizedPath}/` : '';
  const removed = new Set<string>([targetId]);

  if (pathPrefix) {
    for (const [id, item] of snapshot) {
      if (id === targetId || item.parent_id === targetId || item.path.startsWith(pathPrefix)) {
        removed.add(id);
      }
    }
  } else {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, item] of snapshot) {
        if (!removed.has(id) && item.parent_id && removed.has(item.parent_id)) {
          removed.add(id);
          changed = true;
        }
      }
    }
  }

  const out: string[] = [];
  for (const id of removed) {
    if (snapshot.delete(id)) {
      out.push(id);
    }
  }
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  shouldStop: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const poolSize = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      if (signal?.aborted || shouldStop()) {
        return;
      }
      const nextIndex = cursor;
      cursor += 1;
      await worker(items[nextIndex]!);
    }
  };

  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
}

async function resolveShowHidden(
  deps: DrivePrefetchDeps,
  explicitShowHidden: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (explicitShowHidden !== undefined) {
    return explicitShowHidden;
  }
  if (deps.getPreferences && !signal?.aborted) {
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const prefsPromise = deps.getPreferences().catch(() => null);
      const prefs = abortPromise
        ? await Promise.race([prefsPromise, abortPromise])
        : await prefsPromise;
      return Boolean(prefs?.show_hidden_files);
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }
  return false;
}

async function fetchRawDriveItemShowHidden(
  apiClient: OutpostApiClient,
  id: string,
  signal: AbortSignal | undefined,
): Promise<DriveItem> {
  const response = await apiClient.GET('/api/v1/drive/items/{id}', {
    signal,
    params: {
      path: { id },
      query: { show_hidden: true },
    },
  });
  if (response.response.ok && response.data !== undefined) {
    return response.data;
  }
  throw toDriveRequestError(response, 'Could not load this item.');
}

interface FetchedDriveItemWithToken {
  readonly item: DriveItem;
  readonly fenceToken: FenceToken;
}

interface ReplayDriveDeltaResult {
  readonly complete: boolean;
  readonly tooManyUpserts: boolean;
  readonly changesReplayed: number;
  readonly upsertedItems: readonly FetchedDriveItemWithToken[];
  readonly deletedIds: readonly string[];
}

/**
 * Replays `GET /api/v1/sync/changes?since=<page1_seq>&pillars=drive` after a
 * `recursive=true` or BFS listing completes, reconciling any concurrent
 * additions, renames, moves, deletes, or moves-to-Trash that occurred mid-listing.
 * Captures a fresh `fenceToken` strictly before each delta item GET.
 */
async function replayDriveDeltaChanges(options: {
  readonly apiClient: OutpostApiClient;
  readonly core: StoreCoreBundle;
  readonly sinceSeq: bigint;
  readonly snapshot: Map<string, DriveItem>;
  readonly deletedDuringRun: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<ReplayDriveDeltaResult> {
  const { apiClient, core, snapshot, deletedDuringRun, signal, shouldStop } = options;
  let currentSince = options.sinceSeq;
  let changesReplayed = 0;
  const effectiveOps = new Map<string, 'upsert' | 'delete'>();
  let complete = false;

  for (let page = 0; page < DRIVE_DELTA_REPLAY_MAX_PAGES; page += 1) {
    if (signal?.aborted || shouldStop()) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }
    const sinceParam =
      currentSince <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(currentSince)
        : (currentSince.toString() as unknown as number);
    const res = await apiClient.GET('/api/v1/sync/changes', {
      signal,
      params: {
        query: {
          since: sinceParam,
          pillars: 'drive',
          limit: DRIVE_DELTA_REPLAY_PAGE_LIMIT,
        },
      },
    });
    if (!res.response.ok || !res.data) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }

    const items = res.data.items ?? [];
    let maxPageSeq = currentSince;
    for (const change of items) {
      const chSeq = parseChangeSeq(change.seq);
      if (chSeq !== undefined && chSeq > maxPageSeq) {
        maxPageSeq = chSeq;
      }
      if (change.pillar.trim().toLowerCase() !== 'drive') {
        continue;
      }
      const resourceType = change.resource_type.trim().toLowerCase();
      const op = change.op.trim().toLowerCase();
      const id = change.resource_id.trim();
      if (!id) {
        continue;
      }
      if (resourceType === 'trash_item') {
        if (op === 'upsert') {
          effectiveOps.set(id, 'delete');
          changesReplayed += 1;
        }
        continue;
      }
      if (!isDriveItemResourceType(resourceType)) {
        continue;
      }
      if (op === 'delete') {
        effectiveOps.set(id, 'delete');
        changesReplayed += 1;
      } else if (op === 'upsert') {
        effectiveOps.set(id, 'upsert');
        changesReplayed += 1;
      }
    }

    if (!res.data.has_more) {
      complete = true;
      break;
    }
    if (maxPageSeq <= currentSince) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }
    currentSince = maxPageSeq;
  }

  if (!complete || signal?.aborted || shouldStop()) {
    return {
      complete: false,
      tooManyUpserts: false,
      changesReplayed,
      upsertedItems: [],
      deletedIds: [],
    };
  }

  const deletedIds: string[] = [];
  const upsertIds: string[] = [];
  for (const [id, op] of effectiveOps) {
    if (op === 'delete' || deletedDuringRun.has(id)) {
      deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
    } else {
      upsertIds.push(id);
    }
  }

  if (upsertIds.length > DRIVE_DELTA_REPLAY_MAX_UPSERTS) {
    return {
      complete: false,
      tooManyUpserts: true,
      changesReplayed,
      upsertedItems: [],
      deletedIds: Array.from(new Set(deletedIds)),
    };
  }

  const upsertedItems: FetchedDriveItemWithToken[] = [];
  let fetchFailed = false;
  await runWithConcurrency(
    upsertIds,
    DRIVE_DELTA_FETCH_CONCURRENCY,
    signal,
    shouldStop,
    async (id) => {
      if (deletedDuringRun.has(id)) {
        deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
        return;
      }
      const itemFenceToken = core.fences.captureFetchToken();
      try {
        const item = await fetchRawDriveItemShowHidden(apiClient, id, signal);
        if (deletedDuringRun.has(item.id)) {
          deletedIds.push(item.id, ...deleteSubtreeFromSnapshot(snapshot, item.id));
          return;
        }
        snapshot.set(item.id, item);
        upsertedItems.push({ item, fenceToken: itemFenceToken });
      } catch (error) {
        if (error instanceof DriveRequestError && error.status === 404) {
          deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
          return;
        }
        if (!signal?.aborted && !shouldStop()) {
          fetchFailed = true;
        }
      }
    },
  );

  if (fetchFailed || signal?.aborted || shouldStop()) {
    return {
      complete: false,
      tooManyUpserts: false,
      changesReplayed,
      upsertedItems,
      deletedIds: Array.from(new Set(deletedIds)),
    };
  }

  return {
    complete: true,
    tooManyUpserts: false,
    changesReplayed,
    upsertedItems,
    deletedIds: Array.from(new Set(deletedIds)),
  };
}

// -----------------------------------------------------------------------------
// Main background prefetch entry point
// -----------------------------------------------------------------------------

/**
 * Full-tree Drive background prefetch executed inside `stores.drive`:
 *
 * 1. Serialized per store instance via `prefetchController` (zero module-level `WeakMap`s)
 *    with session-scoped mid-run tombstone & live-upsert observers.
 * 2. Warms Recent and Starred (up to 20 pages) first so interrupted wakeups still keep
 *    fast views fresh.
 * 3. Takes an incremental target-item fast path when `budget === 'short'`, 1..20
 *    `targetItemIds`, `treeMeta.complete === true`, no BFS checkpoint, and no
 *    `drive:cached:folder-tree-dirty` marker — falling back to full-tree sync on folder
 *    path changes and routing target `404`s through `evictSubtree`.
 * 4. Walks the full tree via `recursive=true` + `#1284` delta replay (with 1 clean restart
 *    on `tooManyUpserts` and malformed-cursor non-sweep) OR resumable capped-concurrency
 *    BFS (`drive:cached:bfs:checkpoint` save/resume/clear, subfolder `404`, delta replay).
 * 5. Captures a fresh `fenceToken` per page/folder fetch; skips destructive sweep and
 *    leaves `treeMeta.complete` unset if the 2,048-entry fence cap overflows
 *    (`evictedFloorEpoch`) and drops any live row during the run.
 * 6. Runs verified-complete sweep (`onlyAtOrBeforeCachedAt` + FTS5 sweep +
 *    `treeMeta.complete = true` + clear `drive:cached:folder-tree-dirty`) atomically in
 *    one `useFtsLane: true` transaction.
 * 7. Fetches best-effort Drive tags and emits incremental `onStep` launch-snapshot events
 *    (`recent`, `starred`, `tags`, `root_listing`, `root_folders`).
 */
export async function prefetchDriveBackgroundInStore(
  deps: DrivePrefetchDeps,
  options: DriveBackgroundPrefetchOptions = {},
): Promise<DriveBackgroundPrefetchResult> {
  const capabilities = options.capabilities ?? deps.getCapabilities?.();
  const useRecursive = hasCapability(capabilities, MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST);
  const initialStrategy: DrivePrefetchStrategy = useRecursive ? 'recursive' : 'bfs';
  const linked = createLinkedAbortSignal(options.signal, deps.core.teardownSignal);

  const makeAbortedBeforeStart = (): DriveBackgroundPrefetchResult => ({
    strategy: initialStrategy,
    treeComplete: false,
    itemsCached: 0,
    foldersVisited: 0,
    recursivePagesFetched: 0,
    deltaChangesReplayed: 0,
    recentCount: 0,
    starredCount: 0,
    tagsCount: 0,
    stoppedOnDiskFull: Boolean(options.diskFullGuard?.isDiskFull()),
    aborted: true,
    staleGeneration: false,
    skippedSweepDueToFenceDrop: false,
    failedSteps: [],
  });

  try {
    return await deps.prefetchController.runSerialized(
      linked.signal,
      makeAbortedBeforeStart,
      (runState) =>
        runDriveBackgroundPrefetchSerialized(deps, options, useRecursive, linked.signal, runState),
    );
  } finally {
    linked.cleanup();
  }
}

async function runDriveBackgroundPrefetchSerialized(
  deps: DrivePrefetchDeps,
  options: DriveBackgroundPrefetchOptions,
  useRecursive: boolean,
  signal: AbortSignal | undefined,
  runState: ActiveDrivePrefetchRunState,
): Promise<DriveBackgroundPrefetchResult> {
  const { deletedDuringRun, deletedFromDelta, liveUpsertedDuringRun } = runState;
  const runGeneration = deps.core.queue.captureGeneration();
  const diskFullGuard = options.diskFullGuard ?? deps.core.createDiskFullGuard();
  const clientMode: DriveStoreApiClientMode = options.client ?? 'background';
  const apiClient = selectClient(deps, clientMode);
  const budget: DrivePrefetchBudget = options.budget ?? 'full';
  const nowIso = resolveNowIso(options.now);

  const fetchDeps: DriveFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    writeOrder: deps.writeOrder,
    onDriveTombstones: deps.prefetchController.notifyDriveTombstones,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const projectionDeps: DriveProjectionsReconcileDeps = {
    core: deps.core,
    writeOrder: deps.writeOrder,
    onDriveTombstones: deps.prefetchController.notifyDriveTombstones,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const readDeps = { cache: deps.core.cache };

  const isStaleGeneration = (): boolean => deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isTeardown = (): boolean =>
    Boolean(deps.core.teardownSignal?.aborted) || deps.core.queue.isTearingDown();
  const isAborted = (): boolean => Boolean(signal?.aborted);
  const shouldStop = (): boolean =>
    isAborted() || isTeardown() || isStaleGeneration() || diskFullGuard.isDiskFull();

  let strategy: DrivePrefetchStrategy = useRecursive ? 'recursive' : 'bfs';
  const failedSteps: string[] = [];
  let treeComplete = false;
  let itemsCached = 0;
  let foldersVisited = 0;
  let recursivePagesFetched = 0;
  let deltaChangesReplayed = 0;
  let recentCount = 0;
  let starredCount = 0;
  let tagsCount = 0;
  let skippedSweepDueToFenceDrop = false;

  const makeResult = (stoppedOnDiskFull: boolean): DriveBackgroundPrefetchResult => ({
    strategy,
    treeComplete,
    itemsCached,
    foldersVisited,
    recursivePagesFetched,
    deltaChangesReplayed,
    recentCount,
    starredCount,
    tagsCount,
    stoppedOnDiskFull: stoppedOnDiskFull || diskFullGuard.isDiskFull(),
    aborted: isAborted() || isTeardown(),
    staleGeneration: isStaleGeneration(),
    skippedSweepDueToFenceDrop,
    failedSteps,
  });

  if (shouldStop()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const showHidden = await resolveShowHidden(deps, options.showHidden, signal);
  if (shouldStop()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const emitStep = async (event: DriveBackgroundPrefetchStepEvent): Promise<boolean> => {
    if (!options.onStep || shouldStop()) {
      return !diskFullGuard.isDiskFull();
    }
    const res = await diskFullGuard.run(async () => {
      await options.onStep?.(event);
    });
    return res.ok;
  };

  const didFenceCapOverflowForToken = (token: FenceToken): boolean =>
    deps.core.fences.isIdFenced('drive', FENCE_OVERFLOW_PROBE_ID, token);

  /**
   * Checks whether any non-deleted, non-fenced item from a page that reported
   * `staleDroppedCount > 0` is actually missing from `drive_cached_items`
   * (e.g. rejected via `DriveWriteOrderTracker`'s LRU `evictedFloorToken` rather
   * than superseded by a fresher cached row for the same ID).
   */
  const hasMissingStaleDroppedItems = async (
    rawItems: readonly DriveItem[],
    pageFenceToken: FenceToken,
    staleDroppedCount: number,
  ): Promise<boolean> => {
    if (staleDroppedCount <= 0 || rawItems.length === 0) {
      return false;
    }
    const candidateIds = dedupeDriveIds(
      rawItems
        .filter(
          (item) =>
            !deletedDuringRun.has(item.id) &&
            !deps.core.fences.isIdFenced('drive', item.id, pageFenceToken),
        )
        .map((item) => item.id),
    );
    if (candidateIds.length === 0) {
      return false;
    }
    const existingCount = await deps.core.cache
      .withDatabase(async (db) => {
        const row = await db.getFirst<{ readonly cnt: number }>(
          `SELECT COUNT(*) AS cnt
           FROM drive_cached_items
           WHERE item_id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(candidateIds)],
        );
        return Number(row?.cnt ?? 0);
      })
      .catch(() => 0);
    return existingCount < candidateIds.length;
  };

  const persistSingleFetchedItem = async (
    entry: FetchedDriveItemWithToken,
  ): Promise<{
    readonly ok: boolean;
    readonly diskFull: boolean;
    readonly droppedByOverflow: boolean;
  }> => {
    if (deletedDuringRun.has(entry.item.id)) {
      return { ok: true, diskFull: false, droppedByOverflow: false };
    }
    const res = await upsertCachedDriveItemsInStore(projectionDeps, [entry.item], {
      fenceToken: entry.fenceToken,
      expectedGeneration: runGeneration,
      priority: 'background',
      signal,
      diskFullGuard,
      now: nowIso,
      excludeIds: deletedDuringRun,
    });
    itemsCached += res.writtenCount;
    if (res.stoppedReason === 'disk_full' || diskFullGuard.isDiskFull()) {
      return { ok: false, diskFull: true, droppedByOverflow: false };
    }
    if (!res.ok) {
      return { ok: false, diskFull: false, droppedByOverflow: false };
    }
    const droppedByOverflow =
      res.fencedDroppedCount > 0 &&
      !deletedDuringRun.has(entry.item.id) &&
      didFenceCapOverflowForToken(entry.fenceToken);
    return { ok: true, diskFull: false, droppedByOverflow };
  };

  const writeBfsCheckpointGuarded = async (
    checkpoint: DriveBfsCheckpoint | null,
    allowAfterCallerAbort: boolean,
  ): Promise<boolean> => {
    if (isTeardown() || isStaleGeneration() || diskFullGuard.isDiskFull()) {
      return !diskFullGuard.isDiskFull();
    }
    const outcome = await runDriveFtsTransaction(
      deps.core,
      async (tx) => {
        if (checkpoint === null) {
          await deleteDriveBfsCheckpointTx(tx);
        } else {
          await writeDriveBfsCheckpointTx(tx, checkpoint, nowIso);
        }
      },
      {
        expectedGeneration: runGeneration,
        priority: 'background',
        // When saving a checkpoint after caller abort, omit the already-aborted
        // caller signal so the checkpoint commits while teardownSignal & rebuild
        // generation remain strictly enforced by `StoreWriteQueue`.
        ...(allowAfterCallerAbort ? {} : { signal }),
        diskFullGuard,
      },
    );
    if (!outcome.ok && outcome.reason === 'disk_full') {
      return false;
    }
    return !diskFullGuard.isDiskFull();
  };

  // -------------------------------------------------------------------------
  // 1. Separate Recent & Starred queries FIRST (fast, survives short wakeups)
  // -------------------------------------------------------------------------
  if (!shouldStop()) {
    try {
      const recentFenceToken = deps.core.fences.captureFetchToken();
      const recentRes = await fetchDriveListingInStore(fetchDeps, {
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden,
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: recentFenceToken,
        now: nowIso,
        excludeIds: deletedDuringRun,
      });
      itemsCached += recentRes.cacheWrite.writtenCount;
      if (recentRes.cacheWrite.skipReason === 'disk_full' || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (
        recentRes.cacheWrite.skipReason === 'stale_generation' ||
        recentRes.cacheWrite.skipReason === 'teardown' ||
        recentRes.cacheWrite.skipReason === 'aborted' ||
        shouldStop()
      ) {
        return makeResult(false);
      }
      const recentItems = (recentRes.data.items ?? []).filter(
        (item) => !deletedDuringRun.has(item.id),
      );
      recentCount = recentItems.length;
      if (
        !(await emitStep({
          kind: 'recent',
          showHidden,
          listing: { ...recentRes.data, items: recentItems },
          latestSeq: recentRes.latestSeq,
        }))
      ) {
        return makeResult(true);
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!shouldStop()) {
        failedSteps.push('drive:recent');
      }
    }
  }

  if (!shouldStop()) {
    try {
      const allStarred: FetchedDriveItemWithToken[] = [];
      let starredCursor: string | null = null;
      let starredFirstPage: DriveListing | null = null;
      let starredFirstPageSeq: string | null = null;
      let starredHasMore = false;
      let starredPagesFetched = 0;
      let firstStarredFenceToken: FenceToken | null = null;

      const isStarredItemDeleted = (item: DriveItem): boolean => {
        if (deletedDuringRun.has(item.id)) {
          return true;
        }
        const parentId = item.parent_id?.trim() ?? '';
        return parentId.length > 0 && deletedDuringRun.has(parentId);
      };

      const isStarredEntryFenced = (entry: FetchedDriveItemWithToken): boolean => {
        if (deps.core.fences.isIdFenced('drive', entry.item.id, entry.fenceToken)) {
          return true;
        }
        const parentId = entry.item.parent_id?.trim() ?? '';
        return (
          parentId.length > 0 && deps.core.fences.isIdFenced('drive', parentId, entry.fenceToken)
        );
      };

      for (let pageIdx = 0; pageIdx < DRIVE_STARRED_MAX_PAGES; pageIdx += 1) {
        if (shouldStop()) {
          starredHasMore = true;
          break;
        }
        const pageFenceToken = deps.core.fences.captureFetchToken();
        if (firstStarredFenceToken === null) {
          firstStarredFenceToken = pageFenceToken;
        }
        const pageRes = await fetchDriveListingInStore(fetchDeps, {
          view: 'starred',
          sort: 'name',
          order: 'asc',
          showHidden,
          cursor: starredCursor,
          client: clientMode,
          priority: 'background',
          signal,
          diskFullGuard,
          expectedGeneration: runGeneration,
          fenceToken: pageFenceToken,
          now: nowIso,
          excludeIds: deletedDuringRun,
        });
        starredPagesFetched += 1;
        itemsCached += pageRes.cacheWrite.writtenCount;
        if (pageRes.cacheWrite.skipReason === 'disk_full' || diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
        if (
          pageRes.cacheWrite.skipReason === 'stale_generation' ||
          pageRes.cacheWrite.skipReason === 'teardown' ||
          pageRes.cacheWrite.skipReason === 'aborted' ||
          shouldStop()
        ) {
          return makeResult(false);
        }

        const pageItems = (pageRes.data.items ?? []).filter((item) => !isStarredItemDeleted(item));
        if (pageIdx === 0) {
          starredFirstPage = { ...pageRes.data, items: pageItems };
          starredFirstPageSeq = pageRes.latestSeq;
        }
        for (const item of pageItems) {
          allStarred.push({ item, fenceToken: pageFenceToken });
        }

        if (!pageRes.data.has_more) {
          starredHasMore = false;
          break;
        }
        if (!pageRes.data.next_cursor || pageRes.data.next_cursor === starredCursor) {
          starredHasMore = true;
          break;
        }
        starredHasMore = true;
        starredCursor = pageRes.data.next_cursor;
      }

      if (shouldStop()) {
        return makeResult(diskFullGuard.isDiskFull());
      }

      const finalStarredEntries = allStarred.filter((entry) => !isStarredItemDeleted(entry.item));
      starredCount = finalStarredEntries.length;

      // Page 0 already persisted page 1's snapshot; when Starred spanned multiple
      // pages, write the complete aggregated Starred snapshot atomically, validating
      // snapshot freshness against Page 1's token (`firstStarredFenceToken`) and
      // fencing each item + `parent_id` against its own page's token, while substituting
      // any fresher `drive_cached_items` rows and dropping items that are no longer
      // starred or allowed by `showHidden` (matching `fetchListing`).
      if (starredPagesFetched > 1 && firstStarredFenceToken !== null) {
        const snapshotKey = driveCachedViewKey('starred', showHidden);
        const snapshotFenceToken = firstStarredFenceToken;
        const snapshotOutcome = await runDriveFtsTransaction(
          deps.core,
          async (tx) => {
            if (deps.writeOrder.isMetadataStale(snapshotKey, snapshotFenceToken)) {
              return false;
            }
            const safeEntries = finalStarredEntries.filter(
              (entry) => !isStarredItemDeleted(entry.item) && !isStarredEntryFenced(entry),
            );
            // Never wipe an existing snapshot when every fetched item was dropped by fences.
            if (finalStarredEntries.length > 0 && safeEntries.length === 0) {
              return false;
            }

            const candidateIds = dedupeDriveIds(safeEntries.map((entry) => entry.item.id));
            const fresherById = new Map<string, DriveItem>();
            if (candidateIds.length > 0) {
              const cachedRows = await tx.getAll<{
                readonly item_id: string;
                readonly item_json: string;
              }>(
                `SELECT item_id, item_json
                 FROM drive_cached_items
                 WHERE item_id IN (SELECT value FROM json_each(?))`,
                [JSON.stringify(candidateIds)],
              );
              for (const row of cachedRows) {
                const parsed = safeParseDriveItemJson(row.item_json);
                if (parsed) {
                  fresherById.set(row.item_id, parsed);
                }
              }
            }

            const dedupedSnapshotItems: DriveItem[] = [];
            const seenSnapshotIds = new Set<string>();
            for (const entry of safeEntries) {
              const id = entry.item.id.trim();
              if (!id || seenSnapshotIds.has(id)) {
                continue;
              }
              seenSnapshotIds.add(id);
              const candidate = fresherById.get(id) ?? entry.item;
              if (!candidate.starred) {
                continue;
              }
              if (!showHidden && Boolean(candidate.hidden)) {
                continue;
              }
              dedupedSnapshotItems.push(candidate);
            }

            await writeCachedDriveViewSnapshotTx(
              tx,
              'starred',
              showHidden,
              { items: dedupedSnapshotItems, hasMore: starredHasMore },
              nowIso,
            );
            return true;
          },
          {
            expectedGeneration: runGeneration,
            priority: 'background',
            signal,
            diskFullGuard,
          },
        );
        if (!snapshotOutcome.ok) {
          if (snapshotOutcome.reason === 'disk_full' || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          return makeResult(false);
        }
        if (snapshotOutcome.value) {
          deps.writeOrder.recordMetadataCommitted(snapshotKey, snapshotFenceToken);
        }
      }

      if (starredFirstPage) {
        if (
          !(await emitStep({
            kind: 'starred',
            showHidden,
            listing: starredFirstPage,
            latestSeq: starredFirstPageSeq,
          }))
        ) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!shouldStop()) {
        failedSteps.push('drive:starred');
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Incremental fast path for small quiet foreground deltas when the cached
  //    tree is already complete, uncheckpointed, and not marked folder-tree-dirty
  // -------------------------------------------------------------------------
  const cleanTargetItemIds = Array.from(
    new Set(
      (options.targetItemIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && !deletedDuringRun.has(id)),
    ),
  );
  const [existingTreeMeta, existingBfsCheckpoint, existingFolderTreeDirty] = await Promise.all([
    readDriveTreeMetaFromStore(readDeps),
    readDriveBfsCheckpoint(deps.core.cache),
    isDriveFolderTreeDirty(deps.core.cache),
  ]);

  if (shouldStop()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  let handledIncrementally = false;
  if (
    budget === 'short' &&
    cleanTargetItemIds.length > 0 &&
    cleanTargetItemIds.length <= MAX_TARGET_DRIVE_ITEM_FETCHES &&
    Boolean(existingTreeMeta?.complete) &&
    existingBfsCheckpoint === null &&
    !existingFolderTreeDirty &&
    !shouldStop()
  ) {
    const fetchedTargets: FetchedDriveItemWithToken[] = [];
    const confirmed404Targets: string[] = [];
    let folderPathChanged = false;
    let targetFetchFailed = false;

    await runWithConcurrency(
      cleanTargetItemIds,
      DRIVE_DELTA_FETCH_CONCURRENCY,
      signal,
      shouldStop,
      async (id) => {
        if (deletedDuringRun.has(id)) {
          return;
        }
        const prev = await readDriveItemFromStore(readDeps, id).catch(() => null);
        const itemFenceToken = deps.core.fences.captureFetchToken();
        try {
          const item = await fetchRawDriveItemShowHidden(apiClient, id, signal);
          if (deletedDuringRun.has(item.id)) {
            return;
          }
          if (item.kind === 'folder' && prev && prev.path !== item.path) {
            // A folder rename/move changes descendant paths; fall back to full tree sync.
            folderPathChanged = true;
          }
          fetchedTargets.push({ item, fenceToken: itemFenceToken });
        } catch (error) {
          if (error instanceof DriveRequestError && error.status === 404) {
            confirmed404Targets.push(id);
            return;
          }
          if (!shouldStop()) {
            targetFetchFailed = true;
          }
        }
      },
    );

    if (shouldStop()) {
      return makeResult(diskFullGuard.isDiskFull());
    }

    // Confirmed 404 targets always route through `evictSubtree` so bulk, FTS5,
    // nested Notes, recents, and snapshots stay consistent even when falling back.
    if (confirmed404Targets.length > 0) {
      const evictRes = await evictDriveSubtreeInStore(projectionDeps, confirmed404Targets, {
        expectedGeneration: runGeneration,
        priority: 'background',
        signal,
        diskFullGuard,
        now: nowIso,
      });
      if (evictRes.stoppedReason === 'disk_full' || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (evictRes.stoppedReason === 'stale_generation' || shouldStop()) {
        return makeResult(false);
      }
    }

    if (!folderPathChanged && !targetFetchFailed && !shouldStop()) {
      let targetDroppedByOverflow = false;
      for (const entry of fetchedTargets) {
        if (shouldStop()) {
          return makeResult(diskFullGuard.isDiskFull());
        }
        const persisted = await persistSingleFetchedItem(entry);
        if (persisted.diskFull) {
          return makeResult(true);
        }
        if (!persisted.ok) {
          return makeResult(false);
        }
        if (persisted.droppedByOverflow) {
          targetDroppedByOverflow = true;
        }
      }
      if (targetDroppedByOverflow) {
        skippedSweepDueToFenceDrop = true;
      }
      strategy = 'incremental';
      treeComplete = !targetDroppedByOverflow;
      handledIncrementally = true;
    }
  }

  // -------------------------------------------------------------------------
  // 3. Full Drive tree metadata (`recursive=true` or resumable capped-BFS)
  // -------------------------------------------------------------------------
  if (!handledIncrementally && !shouldStop()) {
    const snapshot = new Map<string, DriveItem>();
    deletedFromDelta.clear();
    let sweepCutoffIso = nowIso;
    let skippedSweepDueToStaleDrop = false;
    let capturedDirtyMarker: DriveFolderTreeDirtyMarker | null =
      await readDriveFolderTreeDirtyMarker(deps.core.cache);
    let deltaReplayCutoffToken: FenceToken = deps.core.fences.captureFetchToken();

    if (useRecursive) {
      const pageLimit = options.recursivePageLimit ?? DRIVE_RECURSIVE_DEFAULT_LIMIT;
      const maxPages =
        options.maxRecursivePages ??
        (budget === 'short'
          ? DRIVE_RECURSIVE_SHORT_BUDGET_MAX_PAGES
          : DRIVE_RECURSIVE_FULL_BUDGET_MAX_PAGES);

      const maxAttempts = 2;
      let listingComplete = false;
      let deltaComplete = false;
      let attemptDroppedByOverflow = false;
      let attemptDroppedByStale = false;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (shouldStop()) {
          break;
        }
        snapshot.clear();
        deletedFromDelta.clear();
        listingComplete = false;
        deltaComplete = false;
        attemptDroppedByOverflow = false;
        attemptDroppedByStale = false;
        capturedDirtyMarker = await readDriveFolderTreeDirtyMarker(deps.core.cache);

        let cursor: string | null = null;
        let page1Seq: bigint | undefined;

        for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
          if (shouldStop()) {
            break;
          }
          try {
            // Capture a fresh `fenceToken` strictly before EVERY recursive page fetch.
            const pageFenceToken = deps.core.fences.captureFetchToken();
            const res = await fetchDriveRecursivePageInStore(fetchDeps, {
              showHidden: true,
              cursor,
              limit: pageLimit,
              client: clientMode,
              priority: 'background',
              signal,
              diskFullGuard,
              expectedGeneration: runGeneration,
              fenceToken: pageFenceToken,
              now: nowIso,
              excludeIds: deletedDuringRun,
            });
            recursivePagesFetched += 1;
            itemsCached += res.cacheWrite.writtenCount;

            if (res.cacheWrite.skipReason === 'disk_full' || diskFullGuard.isDiskFull()) {
              return makeResult(true);
            }
            if (
              res.cacheWrite.skipReason === 'stale_generation' ||
              res.cacheWrite.skipReason === 'teardown' ||
              res.cacheWrite.skipReason === 'aborted' ||
              shouldStop()
            ) {
              listingComplete = false;
              break;
            }
            if (res.cacheWrite.status === 'failed') {
              listingComplete = false;
              failedSteps.push('drive:recursive_list');
              break;
            }

            if (pageIdx === 0 && res.latestSeq !== null) {
              page1Seq = parseLatestSeq(res.latestSeq);
            }

            const rawItems = res.listing.items ?? [];
            const pageOverflowed = didFenceCapOverflowForToken(pageFenceToken);
            const nonDeletedRawCount = rawItems.reduce(
              (count, item) => count + (deletedDuringRun.has(item.id) ? 0 : 1),
              0,
            );
            if (pageOverflowed && res.cacheWrite.fencedDroppedCount > 0 && nonDeletedRawCount > 0) {
              attemptDroppedByOverflow = true;
            }
            if (
              res.cacheWrite.staleDroppedCount > 0 &&
              (await hasMissingStaleDroppedItems(
                rawItems,
                pageFenceToken,
                res.cacheWrite.staleDroppedCount,
              ))
            ) {
              attemptDroppedByStale = true;
            }

            for (const item of rawItems) {
              if (deletedDuringRun.has(item.id)) {
                continue;
              }
              if (
                !pageOverflowed &&
                deps.core.fences.isIdFenced('drive', item.id, pageFenceToken)
              ) {
                continue;
              }
              snapshot.set(item.id, item);
            }

            if (!res.listing.has_more) {
              listingComplete = true;
              break;
            }
            if (!res.listing.next_cursor || res.listing.next_cursor === cursor) {
              // Malformed pagination cursor: treat as incomplete, NEVER sweep.
              listingComplete = false;
              break;
            }
            cursor = res.listing.next_cursor;
          } catch (error) {
            if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              return makeResult(true);
            }
            if (!shouldStop()) {
              failedSteps.push('drive:recursive_list');
            }
            break;
          }
        }

        if (!listingComplete || shouldStop()) {
          break;
        }
        if (page1Seq === undefined) {
          // Missing `X-Outpost-Latest-Seq`: cannot guarantee replay consistency, so skip sweep.
          deltaComplete = false;
          break;
        }

        try {
          deltaReplayCutoffToken = deps.core.fences.captureFetchToken();
          const replay = await replayDriveDeltaChanges({
            apiClient,
            core: deps.core,
            sinceSeq: page1Seq,
            snapshot,
            deletedDuringRun,
            signal,
            shouldStop,
          });
          deltaChangesReplayed += replay.changesReplayed;
          for (const id of replay.deletedIds) {
            if (!liveUpsertedDuringRun.has(id)) {
              deletedFromDelta.add(id);
            }
          }
          let deltaPersistFailed = false;
          for (const entry of replay.upsertedItems) {
            if (shouldStop()) {
              break;
            }
            const persisted = await persistSingleFetchedItem(entry);
            if (persisted.diskFull) {
              return makeResult(true);
            }
            if (!persisted.ok) {
              deltaPersistFailed = true;
              break;
            }
            if (persisted.droppedByOverflow) {
              attemptDroppedByOverflow = true;
            }
          }
          if (shouldStop()) {
            break;
          }
          if (replay.tooManyUpserts && attempt + 1 < maxAttempts) {
            // Large folder move happened mid-listing; restart listing cleanly once.
            continue;
          }
          if (replay.complete && !deltaPersistFailed) {
            deltaComplete = true;
          } else if (!shouldStop()) {
            failedSteps.push('drive:delta_replay');
          }
          break;
        } catch (error) {
          if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          if (!shouldStop()) {
            failedSteps.push('drive:delta_replay');
          }
          break;
        }
      }

      if (attemptDroppedByOverflow) {
        skippedSweepDueToFenceDrop = true;
      }
      if (attemptDroppedByStale) {
        skippedSweepDueToStaleDrop = true;
      }
      treeComplete =
        listingComplete &&
        deltaComplete &&
        !shouldStop() &&
        !skippedSweepDueToFenceDrop &&
        !skippedSweepDueToStaleDrop;
    } else {
      // Older-Instance fallback: resumable capped-concurrency BFS folder listing.
      const concurrency = Math.max(
        1,
        Math.floor(options.bfsConcurrency ?? DRIVE_BFS_DEFAULT_CONCURRENCY),
      );
      const pageLimit = Math.max(
        1,
        Math.min(200, Math.floor(options.bfsPageLimit ?? DRIVE_BFS_PAGE_LIMIT)),
      );
      const maxFolders =
        options.maxBfsFolders !== undefined
          ? Math.max(1, Math.floor(options.maxBfsFolders))
          : budget === 'short'
            ? DRIVE_BFS_SHORT_BUDGET_MAX_FOLDERS
            : Number.POSITIVE_INFINITY;

      const resumed = existingBfsCheckpoint;
      const queue: (string | null)[] = resumed ? [...resumed.remainingQueue] : [null];
      const visited = new Set<string>(resumed ? resumed.visited : ['']);
      const observedIds = new Set<string>(resumed ? resumed.observedIds : []);
      let page1Seq: bigint | undefined = resumed?.page1Seq
        ? parseLatestSeq(resumed.page1Seq)
        : undefined;
      if (resumed) {
        sweepCutoffIso = resumed.startedAtIso;
      }

      let activeWorkers = 0;
      const inFlightParents = new Set<string | null>();
      let bfsComplete = true;
      let hitFolderCap = false;
      let hadFolderError = false;
      const waiters: (() => void)[] = [];

      const wakeAll = () => {
        while (waiters.length > 0) {
          waiters.shift()!();
        }
      };

      const onAbort = () => wakeAll();
      signal?.addEventListener('abort', onAbort, { once: true });

      const runBfsWorker = async () => {
        for (;;) {
          if (shouldStop()) {
            bfsComplete = false;
            return;
          }
          if (queue.length === 0) {
            if (activeWorkers === 0) {
              return;
            }
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
            });
            continue;
          }
          if (foldersVisited >= maxFolders) {
            hitFolderCap = true;
            bfsComplete = false;
            wakeAll();
            return;
          }

          const parentId = queue.shift()!;
          foldersVisited += 1;
          activeWorkers += 1;
          inFlightParents.add(parentId);
          let completedThisFolder = false;
          let folderFailed = false;
          try {
            let cursor: string | null = null;
            let folderPagesComplete = false;
            let folderHadMissingStaleDrop = false;
            let lastFolderPageFenceToken: FenceToken | undefined;

            for (let pageIdx = 0; pageIdx < DRIVE_BFS_MAX_PAGES_PER_FOLDER; pageIdx += 1) {
              if (shouldStop()) {
                bfsComplete = false;
                break;
              }
              // Capture a fresh `fenceToken` strictly before EVERY BFS folder page fetch.
              const pageFenceToken = deps.core.fences.captureFetchToken();
              lastFolderPageFenceToken = pageFenceToken;
              const res = await fetchDriveListingInStore(fetchDeps, {
                view: 'folder',
                folderId: parentId,
                showHidden: true,
                limit: pageLimit,
                cursor,
                client: clientMode,
                priority: 'background',
                signal,
                diskFullGuard,
                expectedGeneration: runGeneration,
                fenceToken: pageFenceToken,
                now: nowIso,
                excludeIds: deletedDuringRun,
              });
              itemsCached += res.cacheWrite.writtenCount;
              if (res.cacheWrite.skipReason === 'disk_full' || diskFullGuard.isDiskFull()) {
                bfsComplete = false;
                return;
              }
              if (
                res.cacheWrite.skipReason === 'stale_generation' ||
                res.cacheWrite.skipReason === 'teardown' ||
                res.cacheWrite.skipReason === 'aborted' ||
                shouldStop()
              ) {
                bfsComplete = false;
                break;
              }
              if (res.cacheWrite.status === 'failed') {
                bfsComplete = false;
                folderFailed = true;
                hadFolderError = true;
                failedSteps.push(`drive:bfs:${parentId ?? 'root'}`);
                break;
              }

              if (
                parentId === null &&
                pageIdx === 0 &&
                page1Seq === undefined &&
                res.latestSeq !== null
              ) {
                page1Seq = parseLatestSeq(res.latestSeq);
              }

              const rawItems = res.data.items ?? [];
              const pageOverflowed = didFenceCapOverflowForToken(pageFenceToken);
              const nonDeletedRawCount = rawItems.reduce(
                (count, item) => count + (deletedDuringRun.has(item.id) ? 0 : 1),
                0,
              );
              if (
                pageOverflowed &&
                res.cacheWrite.fencedDroppedCount > 0 &&
                nonDeletedRawCount > 0
              ) {
                skippedSweepDueToFenceDrop = true;
              }
              if (
                res.cacheWrite.staleDroppedCount > 0 &&
                (await hasMissingStaleDroppedItems(
                  rawItems,
                  pageFenceToken,
                  res.cacheWrite.staleDroppedCount,
                ))
              ) {
                folderHadMissingStaleDrop = true;
                skippedSweepDueToStaleDrop = true;
              }

              for (const item of rawItems) {
                if (deletedDuringRun.has(item.id)) {
                  continue;
                }
                if (
                  !pageOverflowed &&
                  deps.core.fences.isIdFenced('drive', item.id, pageFenceToken)
                ) {
                  continue;
                }
                snapshot.set(item.id, item);
                observedIds.add(item.id);
                if (item.kind === 'folder' && !visited.has(item.id)) {
                  visited.add(item.id);
                  queue.push(item.id);
                }
              }

              if (queue.length > 0) {
                wakeAll();
              }

              if (!res.data.has_more) {
                folderPagesComplete = true;
                break;
              }
              if (!res.data.next_cursor || res.data.next_cursor === cursor) {
                // Malformed or repeated cursor: treat as folder failure so the worker
                // never spins infinitely re-queuing the same broken folder.
                folderPagesComplete = false;
                folderFailed = true;
                hadFolderError = true;
                bfsComplete = false;
                failedSteps.push(`drive:bfs:${parentId ?? 'root'}`);
                break;
              }
              cursor = res.data.next_cursor;
            }

            if (folderPagesComplete) {
              completedThisFolder = true;
              if (!folderHadMissingStaleDrop && !skippedSweepDueToFenceDrop && !shouldStop()) {
                const listedRes = await markDriveFolderListedInStore(projectionDeps, parentId, {
                  ...(lastFolderPageFenceToken !== undefined
                    ? { fenceToken: lastFolderPageFenceToken }
                    : {}),
                  expectedGeneration: runGeneration,
                  priority: 'background',
                  signal,
                  diskFullGuard,
                  now: nowIso,
                });
                if (listedRes.stoppedReason === 'disk_full' || diskFullGuard.isDiskFull()) {
                  bfsComplete = false;
                  return;
                }
              }
            } else if (!folderFailed && !shouldStop()) {
              // Folder exceeded `DRIVE_BFS_MAX_PAGES_PER_FOLDER`: fail this folder cleanly
              // without re-queuing it infinitely.
              folderFailed = true;
              hadFolderError = true;
              bfsComplete = false;
              failedSteps.push(`drive:bfs:${parentId ?? 'root'}`);
            }
          } catch (error) {
            if (error instanceof DriveRequestError && error.status === 404 && parentId !== null) {
              // Subfolder was deleted/trashed between discovery and visit.
              completedThisFolder = true;
              if (!liveUpsertedDuringRun.has(parentId)) {
                deletedFromDelta.add(parentId);
              }
              observedIds.delete(parentId);
              for (const removedId of deleteSubtreeFromSnapshot(snapshot, parentId)) {
                if (!liveUpsertedDuringRun.has(removedId)) {
                  deletedFromDelta.add(removedId);
                }
                observedIds.delete(removedId);
              }
            } else if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              bfsComplete = false;
              return;
            } else if (!shouldStop()) {
              bfsComplete = false;
              folderFailed = true;
              hadFolderError = true;
              failedSteps.push(`drive:bfs:${parentId ?? 'root'}`);
            }
          } finally {
            inFlightParents.delete(parentId);
            if (
              !completedThisFolder &&
              !folderFailed &&
              !hadFolderError &&
              !isStaleGeneration() &&
              !isTeardown() &&
              !diskFullGuard.isDiskFull()
            ) {
              queue.unshift(parentId);
            }
            activeWorkers -= 1;
            wakeAll();
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: concurrency }, () => runBfsWorker()));
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }

      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (isTeardown() || isStaleGeneration()) {
        return makeResult(false);
      }

      const remainingToSave: (string | null)[] = Array.from(
        new Set<string | null>([...inFlightParents, ...queue]),
      );
      if (
        (hitFolderCap || isAborted()) &&
        remainingToSave.length > 0 &&
        !hadFolderError &&
        !skippedSweepDueToFenceDrop &&
        !skippedSweepDueToStaleDrop
      ) {
        const checkpointSaved = await writeBfsCheckpointGuarded(
          {
            remainingQueue: remainingToSave,
            visited: [...visited],
            observedIds: [...observedIds],
            page1Seq: page1Seq !== undefined ? page1Seq.toString() : null,
            startedAtIso: sweepCutoffIso,
          },
          true,
        );
        if (!checkpointSaved) {
          return makeResult(true);
        }
        treeComplete = false;
      } else if (bfsComplete && !hitFolderCap && !shouldStop()) {
        const cleared = await writeBfsCheckpointGuarded(null, false);
        if (!cleared) {
          return makeResult(true);
        }
        if (page1Seq !== undefined) {
          try {
            deltaReplayCutoffToken = deps.core.fences.captureFetchToken();
            const replay = await replayDriveDeltaChanges({
              apiClient,
              core: deps.core,
              sinceSeq: page1Seq,
              snapshot,
              deletedDuringRun,
              signal,
              shouldStop,
            });
            deltaChangesReplayed += replay.changesReplayed;
            for (const id of replay.deletedIds) {
              if (!liveUpsertedDuringRun.has(id)) {
                deletedFromDelta.add(id);
              }
              observedIds.delete(id);
            }
            let deltaPersistFailed = false;
            for (const entry of replay.upsertedItems) {
              if (shouldStop()) {
                break;
              }
              observedIds.add(entry.item.id);
              const persisted = await persistSingleFetchedItem(entry);
              if (persisted.diskFull) {
                return makeResult(true);
              }
              if (!persisted.ok) {
                deltaPersistFailed = true;
                break;
              }
              if (persisted.droppedByOverflow) {
                skippedSweepDueToFenceDrop = true;
              }
            }
            if (
              replay.complete &&
              !deltaPersistFailed &&
              !shouldStop() &&
              !skippedSweepDueToFenceDrop &&
              !skippedSweepDueToStaleDrop
            ) {
              treeComplete = true;
            } else if ((!replay.complete || deltaPersistFailed) && !shouldStop()) {
              failedSteps.push('drive:delta_replay');
              treeComplete = false;
            } else {
              treeComplete = false;
            }
          } catch (error) {
            if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              return makeResult(true);
            }
            if (!shouldStop()) {
              failedSteps.push('drive:delta_replay');
            }
            treeComplete = false;
          }
        } else {
          // Older Instance omitted `X-Outpost-Latest-Seq`: skip destructive sweep.
          treeComplete = false;
        }

        // Preserve every observed ID from resumed runs for sweep reconciliation.
        if (treeComplete) {
          for (const id of observedIds) {
            if (!snapshot.has(id) && !deletedFromDelta.has(id) && !deletedDuringRun.has(id)) {
              snapshot.set(id, {
                id,
                kind: 'file',
                name: '',
                path: '',
                hidden: false,
                starred: false,
                size_bytes: 0,
              });
            }
          }
        }
      } else {
        if (
          (skippedSweepDueToFenceDrop || skippedSweepDueToStaleDrop) &&
          existingBfsCheckpoint !== null
        ) {
          await writeBfsCheckpointGuarded(null, false);
        }
        treeComplete = false;
      }
    }

    // Reconcile explicit tombstones and run verified-complete sweep ONLY after a
    // verified complete tree walk + delta replay with zero fence-overflow or stale drops.
    if (!shouldStop()) {
      const liveIds = new Set<string>();
      for (const id of snapshot.keys()) {
        if (!deletedDuringRun.has(id)) {
          liveIds.add(id);
        }
      }
      for (const id of liveUpsertedDuringRun) {
        if (!deletedDuringRun.has(id)) {
          liveIds.add(id);
        }
      }

      const candidateDeltaDeletes = Array.from(deletedFromDelta).filter(
        (id) => !liveIds.has(id) && !deletedDuringRun.has(id) && !liveUpsertedDuringRun.has(id),
      );
      const candidateMidRunDeletes = Array.from(deletedDuringRun).filter(
        (id) => !liveUpsertedDuringRun.has(id),
      );

      if (candidateDeltaDeletes.length > 0 || candidateMidRunDeletes.length > 0) {
        let fencedDeltaAffectedIds: string[] = [];
        const evictOutcome = await runDriveFtsTransaction(
          deps.core,
          async (tx) => {
            fencedDeltaAffectedIds = [];
            // Recheck live-upsert notifications and per-ID write-order staleness
            // strictly INSIDE the transaction so an item restored & re-cached while
            // delta replay or queue wait was in flight is NEVER evicted or fenced.
            const safeDeltaDeletes = candidateDeltaDeletes.filter(
              (id) =>
                deletedFromDelta.has(id) &&
                !liveUpsertedDuringRun.has(id) &&
                !deps.writeOrder.isStale(id, deltaReplayCutoffToken),
            );
            const safeMidRunDeletes = candidateMidRunDeletes.filter(
              (id) =>
                deletedDuringRun.has(id) &&
                !liveUpsertedDuringRun.has(id) &&
                !deps.writeOrder.isStale(id, deltaReplayCutoffToken),
            );

            if (safeDeltaDeletes.length > 0) {
              const evicted = await evictDriveSubtreeInTx(tx, safeDeltaDeletes, { now: nowIso });
              fencedDeltaAffectedIds = dedupeDriveIds([
                ...safeDeltaDeletes,
                ...evicted.affectedDriveIds,
                ...evicted.affectedNoteIds,
              ]);
            }
            if (safeMidRunDeletes.length > 0) {
              await evictDriveSubtreeInTx(tx, safeMidRunDeletes, { now: nowIso });
            }
          },
          {
            expectedGeneration: runGeneration,
            priority: 'background',
            signal,
            diskFullGuard,
          },
        );
        if (!evictOutcome.ok) {
          if (evictOutcome.reason === 'disk_full' || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          return makeResult(false);
        }
        // Fence evicted delta deletes strictly at `deltaReplayCutoffToken` so
        // post-replay refetches or restores are never falsely dropped.
        const toFence = fencedDeltaAffectedIds.filter(
          (id) =>
            !liveUpsertedDuringRun.has(id) && !deps.writeOrder.isStale(id, deltaReplayCutoffToken),
        );
        if (toFence.length > 0) {
          deps.core.fences.fenceIds('drive', toFence, { atEpoch: deltaReplayCutoffToken });
          deps.core.fences.fenceIds('notes', toFence, { atEpoch: deltaReplayCutoffToken });
        }
      }

      if (
        treeComplete &&
        !skippedSweepDueToFenceDrop &&
        !skippedSweepDueToStaleDrop &&
        !shouldStop()
      ) {
        const sweepOutcome = await runDriveFtsTransaction(
          deps.core,
          async (tx) => {
            // Re-merge any live upserts that arrived while waiting for the sweep tx.
            const finalLiveIds = new Set(liveIds);
            for (const id of liveUpsertedDuringRun) {
              if (!deletedDuringRun.has(id)) {
                finalLiveIds.add(id);
              }
            }
            const reconcileRes = await reconcileDriveBulkTreeTx(tx, [...finalLiveIds], {
              onlyAtOrBeforeCachedAt: sweepCutoffIso,
            });
            if (reconcileRes.deletedIds.length > 0) {
              await deleteDriveSearchItemsTx(tx, reconcileRes.deletedIds);
            }
            await writeCachedDriveTreeMetaTx(
              tx,
              {
                complete: true,
                strategy: useRecursive ? 'recursive' : 'bfs',
                syncedAt: nowIso,
                itemCount: finalLiveIds.size,
              },
              nowIso,
            );
            // Clear `drive:cached:folder-tree-dirty` ONLY when no newer dirty marker
            // was written after this full-tree walk started.
            const currentDirtyMarker = await readDriveFolderTreeDirtyMarkerTx(tx);
            if (isSameDirtyMarker(currentDirtyMarker, capturedDirtyMarker)) {
              await clearDriveFolderTreeDirtyTx(tx);
            }
          },
          {
            expectedGeneration: runGeneration,
            priority: 'background',
            signal,
            diskFullGuard,
          },
        );
        if (!sweepOutcome.ok) {
          treeComplete = false;
          if (sweepOutcome.reason === 'disk_full' || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          return makeResult(false);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Best-effort Drive tags + root listing & root folder launch snapshots
  // -------------------------------------------------------------------------
  if (!shouldStop()) {
    try {
      const tagsFenceToken = deps.core.fences.captureFetchToken();
      const tagsRes = await fetchDriveTagsInStore(fetchDeps, {
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: tagsFenceToken,
        now: nowIso,
      });
      if (tagsRes.cacheWrite.skipReason === 'disk_full' || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (
        tagsRes.cacheWrite.skipReason === 'stale_generation' ||
        tagsRes.cacheWrite.skipReason === 'teardown' ||
        tagsRes.cacheWrite.skipReason === 'aborted' ||
        shouldStop()
      ) {
        return makeResult(false);
      }
      tagsCount = tagsRes.data.length;
      if (
        !(await emitStep({
          kind: 'tags',
          tags: tagsRes.data,
          latestSeq: tagsRes.latestSeq,
        }))
      ) {
        return makeResult(true);
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Tags are best-effort metadata; tree + Recent + Starred still succeed.
    }
  }

  if (options.onStep && !shouldStop()) {
    const cachedRoot = await readDriveListingFromStore(readDeps, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden,
    }).catch(() => null);
    if (cachedRoot?.hasCachedData && !shouldStop()) {
      try {
        if (
          !(await emitStep({
            kind: 'root_listing',
            showHidden,
            listing: cachedRoot.listing,
          }))
        ) {
          return makeResult(true);
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
        deps.onBackgroundError?.(error);
      }
    }

    const cachedRootFolders = await readDriveFolderChildrenFromStore(readDeps, {
      parentId: null,
      showHidden,
    }).catch(() => null);
    if (cachedRootFolders?.hasCachedData && !shouldStop()) {
      try {
        if (
          !(await emitStep({
            kind: 'root_folders',
            showHidden,
            items: cachedRootFolders.items,
          }))
        ) {
          return makeResult(true);
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
        deps.onBackgroundError?.(error);
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}
