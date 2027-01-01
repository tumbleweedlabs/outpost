import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import type { MobileAppStores } from '../core/runtime/app-stores';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  driveQueryKeys,
  type DriveItem,
  type DriveListing,
  type DriveTag,
} from '../drive';
import type { DiskFullGuard } from '../storage/disk-full';
import type {
  DriveBackgroundPrefetchResult,
  DriveBackgroundPrefetchStepEvent,
  DrivePrefetchBudget,
  DrivePrefetchStrategy,
} from '../stores';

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
 * Thin snapshot-bridge adapter delegating Drive background prefetch to
 * `stores.drive.prefetchBackground` and bridging each completed step's
 * snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export async function runDriveBackgroundPrefetch(
  options: RunDriveBackgroundPrefetchOptions,
): Promise<DriveBackgroundPrefetchResult> {
  return options.stores.drive.prefetchBackground({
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
}
