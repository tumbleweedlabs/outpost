import type { OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import { DEFAULT_APP_PREFERENCES, type MobileAppStores } from '../core/runtime/app-stores';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  driveQueryKeys,
  type DriveItem,
  type DriveListing,
  type DriveTag,
} from '../drive';
import type { CacheStore } from '../storage/cache-db';
import { createDiskFullGuard, type DiskFullGuard } from '../storage/disk-full';
import {
  createMobileAppStores,
  type DriveBackgroundPrefetchResult,
  type DriveBackgroundPrefetchStepEvent,
  type DrivePrefetchBudget,
  type DrivePrefetchStrategy,
} from '../stores';
import type { SyncChangeItem } from './types';

export type { DriveBackgroundPrefetchResult, DrivePrefetchBudget, DrivePrefetchStrategy };

function resolveShowHiddenHint(
  queryClient: QueryClient | undefined,
  explicitShowHidden?: boolean,
): boolean | undefined {
  if (explicitShowHidden !== undefined) {
    return explicitShowHidden;
  }
  const prefs = queryClient?.getQueryData<{ readonly show_hidden_files?: boolean | null }>(
    DRIVE_PREFERENCES_QUERY_KEY,
  );
  return typeof prefs?.show_hidden_files === 'boolean' ? prefs.show_hidden_files : undefined;
}

/**
 * Safely seeds or invalidates a `QueryClient` entry:
 * - If empty (unvisited tab): seeds with `updatedAt: 0` so the screen renders
 *   cached data on the first frame while still refreshing quietly on open.
 * - If headless persistence is requested and an existing infinite query only
 *   holds page 1: updates with `updatedAt: 0` and persists to `query_snapshots`.
 * - If already loaded/scrolled in memory: invalidates instead of collapsing
 *   multi-page scroll state or marking stale data artificially fresh.
 */
async function syncQueryClientEntry<T>(options: {
  readonly queryClient: QueryClient;
  readonly queryKey: QueryKey;
  readonly data: T;
  readonly isInfinite?: boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { queryClient, queryKey, data, isInfinite, onPersistQueryKey, signal } = options;
  if (signal?.aborted) {
    return;
  }
  const existing = queryClient.getQueryData(queryKey);
  const existingPagesCount =
    isInfinite &&
    existing !== null &&
    typeof existing === 'object' &&
    Array.isArray((existing as { readonly pages?: unknown }).pages)
      ? (existing as { readonly pages: readonly unknown[] }).pages.length
      : 0;

  if (existing === undefined) {
    queryClient.setQueryData(queryKey, data, { updatedAt: 0 });
    await onPersistQueryKey?.(queryKey);
    return;
  }

  if (onPersistQueryKey && (!isInfinite || existingPagesCount <= 1)) {
    queryClient.setQueryData(queryKey, data, { updatedAt: 0 });
    await onPersistQueryKey(queryKey);
    return;
  }

  void queryClient.invalidateQueries({ queryKey, exact: true });
}

/**
 * Bridges incremental `stores.drive.prefetchBackground` step completions into
 * `QueryClient` and persists compact launch snapshots immediately after each
 * step so an OS background wake expiry never loses partial progress.
 */
function createDrivePrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
): ((step: DriveBackgroundPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }
  return async (step) => {
    switch (step.kind) {
      case 'recent':
        await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
          queryClient,
          queryKey: driveQueryKeys.listing('recent', null, 'modified', 'desc', step.showHidden),
          data: { pages: [step.listing], pageParams: [null] },
          isInfinite: true,
          onPersistQueryKey,
          signal,
        });
        return;
      case 'starred':
        await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
          queryClient,
          queryKey: driveQueryKeys.listing('starred', null, 'name', 'asc', step.showHidden),
          data: { pages: [step.listing], pageParams: [null] },
          isInfinite: true,
          onPersistQueryKey,
          signal,
        });
        return;
      case 'tags':
        await syncQueryClientEntry<readonly DriveTag[]>({
          queryClient,
          queryKey: driveQueryKeys.tags,
          data: step.tags,
          onPersistQueryKey,
          signal,
        });
        return;
      case 'root_listing':
        await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
          queryClient,
          queryKey: driveQueryKeys.listing('folder', null, 'name', 'asc', step.showHidden),
          data: { pages: [step.listing], pageParams: [null] },
          isInfinite: true,
          onPersistQueryKey,
          signal,
        });
        return;
      case 'root_folders':
        await syncQueryClientEntry<readonly DriveItem[]>({
          queryClient,
          queryKey: driveQueryKeys.folders(null, step.showHidden),
          data: step.items,
          onPersistQueryKey,
          signal,
        });
        return;
    }
  };
}

export interface RunDriveBackgroundPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'drive'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly showHidden?: boolean;
  readonly budget?: DrivePrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly targetItemIds?: readonly string[];
  readonly recursivePageLimit?: number;
  readonly maxRecursivePages?: number;
  readonly bfsConcurrency?: number;
  readonly bfsPageLimit?: number;
  readonly maxBfsFolders?: number;
}

/**
 * Temporary compatibility options for pre-migration Drive prefetch test suites
 * (`drive-offline-prefetch.test.tsx`, `drive-tree-prefetch.test.ts`); deleted in #1747.
 */
export interface LegacyRunDriveBackgroundPrefetchOptions
  extends Omit<RunDriveBackgroundPrefetchOptions, 'stores'> {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
}

function createCompatMobileAppStores(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient,
): MobileAppStores {
  return createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.local', familyId: 'compat', userId: 'compat' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://outpost.local',
      getAccessToken: () => null,
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: () => () => undefined,
  });
}

const LEGACY_COMPAT_CACHE_KEYS = [
  'drive:cached:tree:meta',
  'drive:cached:view:recent:visible',
  'drive:cached:view:recent:hidden',
  'drive:cached:view:starred:visible',
  'drive:cached:view:starred:hidden',
] as const;

async function unwrapLegacyCompatCacheValues(cacheStore: CacheStore): Promise<void> {
  if (typeof cacheStore.getValue !== 'function' || typeof cacheStore.setValue !== 'function') {
    return;
  }
  for (const key of LEGACY_COMPAT_CACHE_KEYS) {
    const raw = await cacheStore.getValue<unknown>(key).catch(() => null);
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw) {
      const envelope = raw as { readonly data?: unknown; readonly cachedAt?: unknown };
      if (envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)) {
        const cachedAt =
          typeof envelope.cachedAt === 'string' ? envelope.cachedAt : new Date().toISOString();
        await cacheStore
          .setValue(key, { ...(envelope.data as Record<string, unknown>), cachedAt }, cachedAt)
          .catch(() => undefined);
      }
    }
  }
}

/**
 * Thin snapshot-bridge adapter delegating Drive background prefetch to
 * `stores.drive.prefetchBackground` and bridging each completed step's
 * snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export function runDriveBackgroundPrefetch(
  options: RunDriveBackgroundPrefetchOptions,
): Promise<DriveBackgroundPrefetchResult>;
export function runDriveBackgroundPrefetch(
  options: LegacyRunDriveBackgroundPrefetchOptions,
): Promise<DriveBackgroundPrefetchResult>;
export async function runDriveBackgroundPrefetch(
  options: RunDriveBackgroundPrefetchOptions | LegacyRunDriveBackgroundPrefetchOptions,
): Promise<DriveBackgroundPrefetchResult> {
  const isLegacyCompat = !('stores' in options);
  const stores = isLegacyCompat
    ? createCompatMobileAppStores(options.cacheStore, options.apiClient)
    : options.stores;

  const result = await stores.drive.prefetchBackground({
    capabilities: options.capabilities,
    showHidden: resolveShowHiddenHint(options.queryClient, options.showHidden),
    budget: options.budget,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    targetItemIds: options.targetItemIds,
    recursivePageLimit: options.recursivePageLimit,
    maxRecursivePages: options.maxRecursivePages,
    bfsConcurrency: options.bfsConcurrency,
    bfsPageLimit: options.bfsPageLimit,
    maxBfsFolders: options.maxBfsFolders,
    onStep: createDrivePrefetchStepBridge(
      options.queryClient,
      options.onPersistQueryKey,
      options.signal,
    ),
  });

  if (isLegacyCompat && !result.stoppedOnDiskFull) {
    await unwrapLegacyCompatCacheValues(options.cacheStore);
  }
  return result;
}

/**
 * Temporary compatibility wrapper for pre-migration Drive integration tests
 * (`drive-tree-prefetch.test.ts`); deleted in #1747.
 */
export async function reconcileDriveBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
  options?: {
    readonly diskFullGuard?: DiskFullGuard;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return;
  }
  const stores = createCompatMobileAppStores(cacheStore, {} as OutpostApiClient);
  const res = await stores.reconcileSyncChanges(changes, {
    diskFullGuard: options?.diskFullGuard,
    signal: options?.signal,
  });
  if (res.ok) {
    await unwrapLegacyCompatCacheValues(cacheStore);
  }
}
