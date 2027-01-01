import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  AppPreferencesSnapshot,
  SessionTeardownCallback,
} from '../../core/runtime/app-stores';
import type { DriveFolderLayout, DriveItem, DriveListing, DriveTag } from '../../drive';
import type {
  DriveLiveUpsertHook,
  DriveTombstoneHook,
  FenceToken,
  StoreCoreBundle,
  StoreSyncReconcileDelegate,
} from '../core';
import {
  createDriveFetchOperations,
  type DriveStoreFetchResult,
  type DriveTaggedPage,
  type FetchDriveFolderChildrenOptions,
  type FetchDriveItemOptions,
  type FetchDriveListingOptions,
  type FetchDriveRecursivePageOptions,
  type FetchDriveRecursivePageResult,
  type FetchDriveTaggedOptions,
  type FetchDriveTagsOptions,
} from './drive-fetches';
import {
  createDrivePrefetchController,
  prefetchDriveBackgroundInStore,
  type DriveBackgroundPrefetchOptions,
  type DriveBackgroundPrefetchResult,
} from './drive-prefetch';
import {
  createDriveProjectionOperations,
  type DriveMetadataWriteResult,
  type EvictDriveSubtreeOptions,
  type EvictDriveSubtreeResult,
  type MarkDriveFolderListedOptions,
  type MarkDriveTreeIncompleteOptions,
  type ProjectReplayedDriveItemOptions,
  type ProjectReplayedDriveItemResult,
  type UpsertCachedDriveItemsOptions,
  type UpsertCachedDriveItemsResult,
  type WriteDriveFolderLayoutOptions,
} from './drive-projections-reconcile';
import {
  isDriveFolderListedFromStore,
  isDriveFoldersOnlyListedFromStore,
  lookupKnownNonNoteDriveIdsFromStore,
  readDriveFolderChildrenFromStore,
  readDriveFolderLayoutFromStore,
  readDriveItemFromStore,
  readDriveItemsByIdsFromStore,
  readDriveListingFromStore,
  readDriveParentIdFromStore,
  readDriveParentMapFromStore,
  readDriveTaggedFromStore,
  readDriveTagsFromStore,
  readDriveTreeMetaFromStore,
  type ReadDriveFolderChildrenOptions,
  type ReadDriveFolderChildrenResult,
  type ReadDriveListingOptions,
  type ReadDriveListingResult,
  type ReadDriveTaggedOptions,
  type ReadDriveTaggedResult,
} from './drive-reads';
import type { CachedDriveTreeMeta } from './drive-sqlite';
import {
  createDriveWriteOrderTracker,
  type CreateDriveWriteOrderTrackerOptions,
} from './drive-write-epoch';

export interface DriveReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /**
   * Optional coordinator hook registrars so `createDriveReadThroughStore` can
   * subscribe its session-scoped mid-run tombstone & live-upsert observers and
   * detach them automatically on session teardown.
   */
  readonly registerDriveTombstoneHook?: (hook: DriveTombstoneHook) => () => void;
  readonly registerDriveLiveUpsertHook?: (hook: DriveLiveUpsertHook) => () => void;
  readonly registerSessionTeardown?: (fn: SessionTeardownCallback) => () => void;
  /**
   * Optional synchronous post-commit observer invoked strictly after a replayed
   * folder path-prefix rewrite commits updates to `notes_offline_text`,
   * receiving the rewritten Note IDs and write token (never firing when zero
   * Note rows changed or on transaction rollback).
   */
  readonly onNotePathsRewritten?: (noteIds: readonly string[], writeToken: FenceToken) => void;
  /** Optional bounded write-order tracker configuration (for deterministic testing). */
  readonly writeOrder?: CreateDriveWriteOrderTrackerOptions;
}

/**
 * Framework-free Drive read-through store (`stores.drive`) owning instant
 * frame-1 local SQLite reads, Instance fetch-and-cache operations, hidden-aware
 * HTTP `404` fencing and subtree eviction, normalized Pending Changes replay
 * projections + atomic folder path-prefix rewrites, Phase 1 atomic delta-sync
 * reconciliation, canonical two-table non-Note Drive ID lookup, and full-tree
 * background prefetch with session-scoped mutex and tombstone/live-upsert hooks.
 */
export interface DriveReadThroughStore {
  // Tombstone fence & rebuild-generation capture (strictly before dispatch)
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // Instant frame-1 local reads
  readonly readListing: (options: ReadDriveListingOptions) => Promise<ReadDriveListingResult>;
  readonly readFolderChildren: (
    options: ReadDriveFolderChildrenOptions,
  ) => Promise<ReadDriveFolderChildrenResult>;
  readonly readTags: () => Promise<DriveTag[] | null>;
  readonly readTagged: (options: ReadDriveTaggedOptions) => Promise<ReadDriveTaggedResult>;
  readonly readItem: (id: string) => Promise<DriveItem | null>;
  readonly readItemsByIds: (ids: readonly string[]) => Promise<DriveItem[]>;
  readonly readTreeMeta: () => Promise<CachedDriveTreeMeta | null>;
  readonly readFolderLayout: (folderId: string) => Promise<DriveFolderLayout | undefined>;
  readonly isFolderListed: (folderId: string | null) => Promise<boolean>;
  readonly isFoldersOnlyListed: (folderId: string | null) => Promise<boolean>;
  readonly readParentMap: () => Promise<ReadonlyMap<string, string | null>>;
  readonly readParentId: (itemId: string) => Promise<string | null | undefined>;
  readonly lookupKnownNonNoteDriveIds: (ids: readonly string[]) => Promise<ReadonlySet<string>>;

  // Instance fetch-and-cache operations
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

  // Local projections, replay normalization & metadata helpers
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

  // Phase 1 sync reconciliation delegate & session-scoped prefetch observers
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;
  readonly notifyDriveTombstones: DriveTombstoneHook;
  readonly notifyDriveLiveUpserts: DriveLiveUpsertHook;

  // Full-tree & incremental background prefetch
  readonly prefetchBackground: (
    options?: DriveBackgroundPrefetchOptions,
  ) => Promise<DriveBackgroundPrefetchResult>;
}

/**
 * Creates a frozen, session-scoped `DriveReadThroughStore` isolated to a single
 * `(Instance, User)` workspace bundle (`ADR-0036`).
 */
export function createDriveReadThroughStore(
  deps: DriveReadThroughStoreDeps,
): DriveReadThroughStore {
  const writeOrder = createDriveWriteOrderTracker(deps.writeOrder);
  const prefetchController = createDrivePrefetchController();
  const readDeps = { cache: deps.core.cache };

  const fetches = createDriveFetchOperations({
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    writeOrder,
    onDriveTombstones: prefetchController.notifyDriveTombstones,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  const projections = createDriveProjectionOperations({
    core: deps.core,
    writeOrder,
    onDriveTombstones: prefetchController.notifyDriveTombstones,
    ...(deps.onNotePathsRewritten ? { onNotePathsRewritten: deps.onNotePathsRewritten } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  const prefetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    writeOrder,
    prefetchController,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.getPreferences ? { getPreferences: deps.getPreferences } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };

  // Subscribe optional coordinator tombstone & live-upsert observers and detach cleanly on teardown.
  const hookCleanups: (() => void)[] = [];
  if (deps.registerDriveTombstoneHook) {
    hookCleanups.push(deps.registerDriveTombstoneHook(prefetchController.notifyDriveTombstones));
  }
  if (deps.registerDriveLiveUpsertHook) {
    hookCleanups.push(deps.registerDriveLiveUpsertHook(prefetchController.notifyDriveLiveUpserts));
  }
  if (hookCleanups.length > 0) {
    let detached = false;
    let removeTeardownListener: (() => void) | undefined;
    const detachHooks = () => {
      if (detached) {
        return;
      }
      detached = true;
      for (const unsubscribe of hookCleanups) {
        unsubscribe();
      }
      if (removeTeardownListener) {
        removeTeardownListener();
        removeTeardownListener = undefined;
      }
    };

    if (deps.registerSessionTeardown) {
      deps.registerSessionTeardown(() => {
        detachHooks();
      });
    }
    const teardownSignal = deps.core.teardownSignal;
    if (teardownSignal) {
      if (teardownSignal.aborted) {
        detachHooks();
      } else {
        const onAbort = () => detachHooks();
        teardownSignal.addEventListener('abort', onAbort, { once: true });
        removeTeardownListener = () => teardownSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  return Object.freeze({
    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),

    readListing: (options: ReadDriveListingOptions) => readDriveListingFromStore(readDeps, options),
    readFolderChildren: (options: ReadDriveFolderChildrenOptions) =>
      readDriveFolderChildrenFromStore(readDeps, options),
    readTags: () => readDriveTagsFromStore(readDeps),
    readTagged: (options: ReadDriveTaggedOptions) => readDriveTaggedFromStore(readDeps, options),
    readItem: (id: string) => readDriveItemFromStore(readDeps, id),
    readItemsByIds: (ids: readonly string[]) => readDriveItemsByIdsFromStore(readDeps, ids),
    readTreeMeta: () => readDriveTreeMetaFromStore(readDeps),
    readFolderLayout: (folderId: string) => readDriveFolderLayoutFromStore(readDeps, folderId),
    isFolderListed: (folderId: string | null) => isDriveFolderListedFromStore(readDeps, folderId),
    isFoldersOnlyListed: (folderId: string | null) =>
      isDriveFoldersOnlyListedFromStore(readDeps, folderId),
    readParentMap: () => readDriveParentMapFromStore(readDeps),
    readParentId: (itemId: string) => readDriveParentIdFromStore(readDeps, itemId),
    lookupKnownNonNoteDriveIds: (ids: readonly string[]) =>
      lookupKnownNonNoteDriveIdsFromStore(readDeps, ids),

    fetchListing: fetches.fetchListing,
    fetchFolderChildren: fetches.fetchFolderChildren,
    fetchRecursivePage: fetches.fetchRecursivePage,
    fetchTags: fetches.fetchTags,
    fetchTagged: fetches.fetchTagged,
    fetchItem: fetches.fetchItem,

    upsertCachedItems: projections.upsertCachedItems,
    projectReplayedItem: projections.projectReplayedItem,
    evictSubtree: projections.evictSubtree,
    markTreeIncomplete: projections.markTreeIncomplete,
    markFolderListed: projections.markFolderListed,
    writeFolderLayout: projections.writeFolderLayout,

    reconcileSyncChanges: projections.reconcileSyncChanges,
    notifyDriveTombstones: prefetchController.notifyDriveTombstones,
    notifyDriveLiveUpserts: prefetchController.notifyDriveLiveUpserts,

    prefetchBackground: (options?: DriveBackgroundPrefetchOptions) =>
      prefetchDriveBackgroundInStore(prefetchDeps, options),
  });
}
