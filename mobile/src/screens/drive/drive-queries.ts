import type { components, OutpostApiClient } from '@outpost/api-client';
import {
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { isAbortError } from '../../core/http';
import { useOptionalActiveWorkspace, useOptionalWorkspaceRuntime } from '../../core/runtime-react';
import { useSeedQueryFromCache } from '../../core/use-seed-query-from-cache';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  DriveRequestError,
  driveQueryKeys,
  driveSearchSortFor,
  type DriveSearchSort,
} from '../../drive';
import type { CacheStore } from '../../storage';
import {
  DEFAULT_DRIVE_LISTING_LIMIT,
  isLocalCacheCursor,
  type DriveReadThroughStore,
} from '../../stores';

import {
  acceptedJobId,
  searchHitToDriveItem,
  type DriveFolderLayout,
  type DriveItem,
  type DriveListing,
  type DriveOrder,
  type DriveS3Job,
  type DriveSort,
  type DriveTag,
  type DriveTrashListing,
} from './drive-logic';

export type DrivePreferences = components['schemas']['Preferences'];
export type DrivePreferencePatch = components['schemas']['PreferencePatch'];

export {
  DEFAULT_DRIVE_LISTING_LIMIT,
  DRIVE_PREFERENCES_QUERY_KEY,
  DriveRequestError,
  driveQueryKeys,
  driveSearchSortFor,
  type DriveSearchSort,
};

function problemDetail(error: unknown): { detail: string | null; code: string | null } {
  if (!error || typeof error !== 'object') {
    return { detail: null, code: null };
  }
  const record = error as Record<string, unknown>;
  const detail =
    (typeof record.detail === 'string' && record.detail.trim()) ||
    (typeof record.title === 'string' && record.title.trim()) ||
    null;
  return { detail, code: typeof record.code === 'string' ? record.code : null };
}

function fail(
  result: { readonly error?: unknown; readonly response: Response },
  fallback: string,
): never {
  const { detail, code } = problemDetail(result.error);
  throw new DriveRequestError(result.response.status, detail ?? fallback, code);
}

function unwrap<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  fallback: string,
): T {
  if (result.response.ok && result.data !== undefined) {
    return result.data;
  }
  return fail(result, fallback);
}

function requireOk(
  result: { readonly error?: unknown; readonly response: Response },
  fallback: string,
): void {
  if (!result.response.ok) {
    fail(result, fallback);
  }
}

export function driveErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Try again.',
): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

/** Result of a Drive write: done now, or accepted as a durable S3 job (`202`). */
export type DriveWriteOutcome<T = undefined> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'job'; readonly jobId: string };

function outcome<T>(data: unknown, value: T): DriveWriteOutcome<T> {
  const jobId = acceptedJobId(data);
  return jobId ? { kind: 'job', jobId } : { kind: 'done', value };
}

// --- Reads & Seed Version Helpers ------------------------------------------

const driveStoreSeedVersions = new WeakMap<DriveReadThroughStore, number>();
let nextDriveStoreSeedVersion = 1;

/**
 * Returns a referentially stable monotonic version token per `DriveReadThroughStore`
 * instance (`0` when `null`) so `useSeedQueryFromCache` re-triggers cleanly on
 * `null -> ready` store hydration and workspace swaps without retaining closed stores.
 */
export function getDriveStoreSeedVersion(driveStore: DriveReadThroughStore | null): number {
  if (!driveStore) {
    return 0;
  }
  let version = driveStoreSeedVersions.get(driveStore);
  if (version === undefined) {
    version = nextDriveStoreSeedVersion;
    nextDriveStoreSeedVersion += 1;
    driveStoreSeedVersions.set(driveStore, version);
  }
  return version;
}

function isDriveEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function isDriveNetworkFallbackError(error: unknown, explicitOffline?: boolean): boolean {
  if (isDriveEffectivelyOffline(explicitOffline)) {
    return true;
  }
  return !(error instanceof DriveRequestError) && !isAbortError(error);
}

export interface FetchDriveListingOptions {
  readonly view?: 'folder' | 'recent' | 'starred';
  readonly parentId?: string | null;
  readonly sort?: DriveSort;
  readonly order?: DriveOrder;
  readonly showHidden?: boolean;
  readonly foldersOnly?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export async function fetchDriveListing(
  apiClient: OutpostApiClient,
  options: FetchDriveListingOptions = {},
): Promise<DriveListing> {
  const result = await apiClient.GET('/api/v1/drive/items', {
    signal: options.signal,
    params: {
      query: {
        view: options.view ?? 'folder',
        ...(options.parentId ? { parent_id: options.parentId } : {}),
        ...(options.sort ? { sort: options.sort } : {}),
        ...(options.order ? { order: options.order } : {}),
        ...(options.showHidden ? { show_hidden: true } : {}),
        ...(options.foldersOnly ? { folders_only: true } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    },
  });
  return unwrap(result, 'Could not load this folder.');
}

async function fetchDriveTagsOnline(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<DriveTag[]> {
  const result = await apiClient.GET('/api/v1/drive/tags', {
    signal: options?.signal,
    params: { query: { sort: 'name', limit: 200 } },
  });
  return unwrap(result, 'Could not load Drive tags.').items ?? [];
}

async function fetchDriveFolderChildrenOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly parentId: string | null;
    readonly showHidden: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<DriveItem[]> {
  const items: DriveItem[] = [];
  let cursor: string | null = null;
  // Folder trees are small; page through so deep folders are never cut off.
  for (let page = 0; page < 20; page += 1) {
    const listing = await fetchDriveListing(apiClient, {
      parentId: options.parentId,
      foldersOnly: true,
      sort: 'name',
      order: 'asc',
      showHidden: options.showHidden,
      cursor,
      signal: options.signal,
    });
    items.push(...(listing.items ?? []));
    if (!listing.has_more || !listing.next_cursor) {
      break;
    }
    cursor = listing.next_cursor;
  }
  return items;
}

export function flattenDrivePages<T extends { readonly items: readonly unknown[] | null }>(
  data: InfiniteData<T> | undefined,
): NonNullable<T['items']> {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const page of data?.pages ?? []) {
    for (const item of page.items ?? []) {
      const id = (item as { id?: string }).id;
      if (id && seen.has(id)) {
        continue;
      }
      if (id) {
        seen.add(id);
      }
      out.push(item);
    }
  }
  return out as NonNullable<T['items']>;
}

export interface UseDriveListingOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly view: 'folder' | 'recent' | 'starred';
  readonly folderId: string | null;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly showHidden: boolean;
  /** Optional Drive read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.drive ?? null`). */
  readonly driveStore?: DriveReadThroughStore | null;
  /** Kept optional on hook signatures until `DriveScreen` migration completes (#1750). */
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}

/**
 * Paged `GET /api/v1/drive/items` for a folder, Recent or Starred.
 *
 * Thin TanStack Query wrapper over `stores.drive` backed by shared
 * `useSeedQueryFromCache`: paints immediately from SQLite on open while
 * refreshing quietly behind the screen, falls back cleanly to online-only reads
 * before `phase === 'ready'`, and opens cached folders offline with zero network calls.
 */
export function useDriveListingQuery(
  options: UseDriveListingOptions,
): UseInfiniteQueryResult<InfiniteData<DriveListing>, Error> {
  const { apiClient, view, folderId, sort, order, showHidden } = options;
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const workspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient();
  const driveStore =
    options.driveStore !== undefined ? options.driveStore : (workspace?.stores?.drive ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const enabled =
    (options.enabled ?? true) &&
    (apiClient !== null || Boolean(driveStore)) &&
    (!explicitOffline || Boolean(driveStore));
  const queryKey = useMemo(
    () => driveQueryKeys.listing(view, folderId, sort, order, showHidden),
    [view, folderId, sort, order, showHidden],
  );
  const effectiveFolderId = view === 'folder' ? folderId : null;

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient, queryKey]);

  useSeedQueryFromCache<InfiniteData<DriveListing, string | null>>({
    enabled: enabled && Boolean(driveStore),
    queryKey,
    queryClient,
    seedVersion: getDriveStoreSeedVersion(driveStore),
    read: async () => {
      const cached = await driveStore!.readListing({
        view,
        folderId: effectiveFolderId,
        sort,
        order,
        showHidden,
      });
      if (!cached.hasCachedData) {
        return null;
      }
      const online = !isDriveEffectivelyOffline(explicitOffline) && apiClient !== null;
      return {
        pages: [
          online ? { ...cached.listing, has_more: false, next_cursor: null } : cached.listing,
        ],
        pageParams: [null],
      };
    },
  });

  return useInfiniteQuery<
    DriveListing,
    Error,
    InfiniteData<DriveListing>,
    ReturnType<typeof driveQueryKeys.listing>,
    string | null
  >({
    queryKey,
    enabled,
    initialPageParam: null,
    staleTime: 15_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal, pageParam }) => {
      const existingData = queryClient.getQueryData<InfiniteData<DriveListing>>(queryKey);
      let loadedItemCount = 0;
      if (existingData && pageParam !== null) {
        const paramIndex = existingData.pageParams.findIndex((p) => p === pageParam);
        const pagesBefore =
          paramIndex >= 0 ? existingData.pages.slice(0, paramIndex) : existingData.pages;
        loadedItemCount = pagesBefore.reduce((sum, p) => sum + (p.items?.length ?? 0), 0);
      }
      const offline = isDriveEffectivelyOffline(explicitOffline);

      if (offline || !apiClient || (isLocalCacheCursor(pageParam) && driveStore)) {
        if (driveStore) {
          const cached = await driveStore.readListing({
            view,
            folderId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData || !existingData?.pages?.[0]) {
            return cached.listing;
          }
        }
        if (existingData && existingData.pages.length > 0 && pageParam === null) {
          return existingData.pages[0]!;
        }
        throw new Error('Drive listing is not available offline.');
      }

      const serverCursor = pageParam && !isLocalCacheCursor(pageParam) ? pageParam : null;
      let page: DriveListing;
      try {
        if (driveStore) {
          const result = await driveStore.fetchListing({
            view,
            folderId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: serverCursor,
            signal,
            backgroundCacheWrite: true,
          });
          page = result.data;
        } else {
          page = await fetchDriveListing(apiClient, {
            view,
            parentId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: serverCursor,
            signal,
          });
        }
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && driveStore) {
          const cached = await driveStore.readListing({
            view,
            folderId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData) {
            return cached.listing;
          }
        }
        throw err;
      }

      if (view === 'folder' && pageParam === null) {
        const snapshot = workspaceRuntime?.getSnapshot();
        const authState = snapshot?.authStore?.getState() ?? snapshot?.authState;
        const session = snapshot?.signedInSession;
        const storageScope = snapshot?.activeWorkspace?.storage?.layout?.scope;
        const publisher = session?.driveFolderSnapshotPublisher;
        const instanceUrl =
          storageScope?.instanceUrl ??
          session?.scope.instanceUrl ??
          (authState?.status === 'signed_in' ? authState.instanceUrl : null);
        const userId =
          storageScope?.userId ??
          session?.scope.userId ??
          (authState?.status === 'signed_in' ? authState.userId : null);
        if (publisher && instanceUrl && userId && authState?.status !== 'signed_out') {
          void publisher
            .publishFoldersFromItems({ instanceUrl, userId }, page.items ?? [], {
              mode: 'merge',
              ...(!page.has_more ? { refreshedParentId: folderId } : {}),
            })
            .catch(() => undefined);
        }
      }
      return page;
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

/** Subfolders of `parentId` (or the top of Drive) for the drawer's folder tree. */
export function useDriveFolderChildrenQuery(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly parentId: string | null;
  readonly showHidden: boolean;
  /** Optional Drive read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.drive ?? null`). */
  readonly driveStore?: DriveReadThroughStore | null;
  /** Kept optional on hook signatures until `DriveScreen` migration completes (#1750). */
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}): UseQueryResult<DriveItem[], Error> {
  const { apiClient, parentId, showHidden } = options;
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const workspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient();
  const driveStore =
    options.driveStore !== undefined ? options.driveStore : (workspace?.stores?.drive ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const enabled =
    (options.enabled ?? true) &&
    (apiClient !== null || Boolean(driveStore)) &&
    (!explicitOffline || Boolean(driveStore));
  const queryKey = useMemo(
    () => driveQueryKeys.folders(parentId, showHidden),
    [parentId, showHidden],
  );

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient, queryKey]);

  useSeedQueryFromCache<DriveItem[]>({
    enabled: enabled && Boolean(driveStore),
    queryKey,
    queryClient,
    seedVersion: getDriveStoreSeedVersion(driveStore),
    read: async () => {
      const cached = await driveStore!.readFolderChildren({ parentId, showHidden });
      return cached.hasCachedData ? cached.items : null;
    },
  });

  return useQuery<DriveItem[], Error>({
    queryKey,
    enabled,
    staleTime: 30_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        const existing = queryClient.getQueryData<DriveItem[]>(queryKey);
        if (driveStore) {
          const cached = await driveStore.readFolderChildren({ parentId, showHidden });
          if (cached.hasCachedData || !existing) {
            return cached.items;
          }
          return existing;
        }
        if (existing !== undefined) {
          return existing;
        }
        throw new Error('Drive folders are not available offline.');
      }

      let items: DriveItem[];
      try {
        if (driveStore) {
          const result = await driveStore.fetchFolderChildren({
            parentId,
            showHidden,
            signal,
            backgroundCacheWrite: true,
          });
          items = result.data;
        } else {
          items = await fetchDriveFolderChildrenOnline(apiClient, {
            parentId,
            showHidden,
            signal,
          });
        }
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && driveStore) {
          const cached = await driveStore.readFolderChildren({ parentId, showHidden });
          if (cached.hasCachedData) {
            return cached.items;
          }
        }
        throw err;
      }

      const snapshot = workspaceRuntime?.getSnapshot();
      const authState = snapshot?.authStore?.getState() ?? snapshot?.authState;
      const session = snapshot?.signedInSession;
      const storageScope = snapshot?.activeWorkspace?.storage?.layout.scope;
      const publisher = session?.driveFolderSnapshotPublisher;
      const instanceUrl =
        storageScope?.instanceUrl ??
        session?.scope.instanceUrl ??
        (authState?.status === 'signed_in' ? authState.instanceUrl : null);
      const userId =
        storageScope?.userId ??
        session?.scope.userId ??
        (authState?.status === 'signed_in' ? authState.userId : null);
      if (publisher && instanceUrl && userId && authState?.status !== 'signed_out') {
        void publisher
          .publishFoldersFromItems({ instanceUrl, userId }, items, {
            mode: 'merge',
            refreshedParentId: parentId,
          })
          .catch(() => undefined);
      }
      return items;
    },
  });
}

export function useDriveTagsQuery(
  apiClient: OutpostApiClient | null,
  options?: {
    /** Optional Drive read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.drive ?? null`). */
    readonly driveStore?: DriveReadThroughStore | null;
    /** Kept optional on hook signatures until `DriveScreen` migration completes (#1750). */
    readonly cacheStore?: CacheStore | null;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<DriveTag[], Error> {
  const workspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient();
  const driveStore =
    options?.driveStore !== undefined ? options.driveStore : (workspace?.stores?.drive ?? null);
  const explicitOffline = Boolean(options?.isOffline);
  const enabled =
    (options?.enabled ?? true) &&
    (apiClient !== null || Boolean(driveStore)) &&
    (!explicitOffline || Boolean(driveStore));

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey: driveQueryKeys.tags, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient]);

  useSeedQueryFromCache<DriveTag[]>({
    enabled: enabled && Boolean(driveStore),
    queryKey: driveQueryKeys.tags,
    queryClient,
    seedVersion: getDriveStoreSeedVersion(driveStore),
    read: () => driveStore!.readTags(),
  });

  return useQuery<DriveTag[], Error>({
    queryKey: driveQueryKeys.tags,
    enabled,
    staleTime: 60_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cachedInMemory = queryClient.getQueryData<DriveTag[]>(driveQueryKeys.tags);
      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (driveStore) {
          const fromDb = await driveStore.readTags();
          if (fromDb !== null) {
            return fromDb;
          }
          return cachedInMemory ?? [];
        }
        if (cachedInMemory !== undefined) {
          return cachedInMemory;
        }
        throw new Error('Drive tags are not available offline.');
      }
      try {
        if (driveStore) {
          const result = await driveStore.fetchTags({
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchDriveTagsOnline(apiClient, { signal });
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && driveStore) {
          const fromDb = await driveStore.readTags();
          if (fromDb !== null) {
            return fromDb;
          }
        }
        throw err;
      }
    },
  });
}

/**
 * Every item carrying `#tag` (through `GET /api/v1/drive/search?tag=`). Search sorts by
 * name, newest, oldest or size only, so pages arrive in the closest server order and the
 * screen finishes the exact Sort and direction over the loaded rows.
 */
export function useDriveTaggedQuery(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly tag: string | null;
  readonly showHidden: boolean;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  /** Optional Drive read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.drive ?? null`). */
  readonly driveStore?: DriveReadThroughStore | null;
  /** Kept optional on hook signatures until `DriveScreen` migration completes (#1750). */
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}): UseInfiniteQueryResult<
  InfiniteData<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>,
  Error
> {
  const { apiClient, tag, showHidden, sort, order } = options;
  const workspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient();
  const driveStore =
    options.driveStore !== undefined ? options.driveStore : (workspace?.stores?.drive ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const searchSort = driveSearchSortFor(sort, order);
  const queryKey = useMemo(
    () => driveQueryKeys.tagged(tag ?? '', showHidden, searchSort),
    [searchSort, showHidden, tag],
  );
  const enabled =
    (options.enabled ?? true) &&
    Boolean(tag) &&
    (apiClient !== null || Boolean(driveStore)) &&
    (!explicitOffline || Boolean(driveStore));

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient, queryKey]);

  useSeedQueryFromCache<
    InfiniteData<
      { items: DriveItem[]; next_cursor: string | null; has_more: boolean },
      string | null
    >
  >({
    enabled: enabled && Boolean(driveStore) && Boolean(tag),
    queryKey,
    queryClient,
    seedVersion: getDriveStoreSeedVersion(driveStore),
    read: async () => {
      const cached = await driveStore!.readTagged({
        tag: tag!,
        showHidden,
        sort,
        order,
      });
      if (!cached.hasCachedData) {
        return null;
      }
      const online = !isDriveEffectivelyOffline(explicitOffline) && apiClient !== null;
      return {
        pages: [
          {
            items: cached.items,
            has_more: online ? false : cached.has_more,
            next_cursor: online ? null : cached.next_cursor,
          },
        ],
        pageParams: [null],
      };
    },
  });

  return useInfiniteQuery<
    { items: DriveItem[]; next_cursor: string | null; has_more: boolean },
    Error,
    InfiniteData<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>,
    ReturnType<typeof driveQueryKeys.tagged>,
    string | null
  >({
    queryKey,
    enabled,
    initialPageParam: null,
    staleTime: 15_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal, pageParam }) => {
      if (!tag) {
        return { items: [], next_cursor: null, has_more: false };
      }
      const existingData =
        queryClient.getQueryData<
          InfiniteData<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>
        >(queryKey);
      let loadedItemCount = 0;
      if (existingData && pageParam !== null) {
        const paramIndex = existingData.pageParams.findIndex((p) => p === pageParam);
        const pagesBefore =
          paramIndex >= 0 ? existingData.pages.slice(0, paramIndex) : existingData.pages;
        loadedItemCount = pagesBefore.reduce((sum, p) => sum + (p.items?.length ?? 0), 0);
      }

      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient || (isLocalCacheCursor(pageParam) && driveStore)) {
        if (driveStore) {
          const cached = await driveStore.readTagged({
            tag,
            showHidden,
            sort,
            order,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData || !existingData?.pages?.[0]) {
            return {
              items: cached.items,
              has_more: cached.has_more,
              next_cursor: cached.next_cursor,
            };
          }
        }
        if (existingData && existingData.pages.length > 0 && pageParam === null) {
          return existingData.pages[0]!;
        }
        throw new Error('Tagged Drive items are not available offline.');
      }

      const serverCursor = pageParam && !isLocalCacheCursor(pageParam) ? pageParam : undefined;
      try {
        if (driveStore) {
          const result = await driveStore.fetchTagged({
            tag,
            showHidden,
            sort,
            order,
            searchSort,
            cursor: serverCursor,
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        const result = await apiClient.GET('/api/v1/drive/search', {
          signal,
          params: {
            query: {
              tag: [tag],
              sort: searchSort,
              ...(showHidden ? { include_hidden: true } : {}),
              ...(serverCursor ? { cursor: serverCursor } : {}),
            },
          },
        });
        const page = unwrap(result, 'Could not load tagged items.');
        const items = (page.items ?? []).map(searchHitToDriveItem);
        return { items, next_cursor: page.next_cursor ?? null, has_more: Boolean(page.has_more) };
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && driveStore) {
          const cached = await driveStore.readTagged({
            tag,
            showHidden,
            sort,
            order,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData) {
            return {
              items: cached.items,
              has_more: cached.has_more,
              next_cursor: cached.next_cursor,
            };
          }
        }
        throw err;
      }
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

export function useDriveTrashQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseInfiniteQueryResult<InfiniteData<DriveTrashListing>, Error> {
  return useInfiniteQuery<
    DriveTrashListing,
    Error,
    InfiniteData<DriveTrashListing>,
    typeof driveQueryKeys.trash,
    string | null
  >({
    queryKey: driveQueryKeys.trash,
    enabled: enabled && apiClient !== null,
    initialPageParam: null,
    staleTime: 15_000,
    queryFn: async ({ signal, pageParam }) => {
      if (!apiClient) {
        throw new Error('Not signed in');
      }
      const result = await apiClient.GET('/api/v1/drive/trash', {
        signal,
        params: { query: pageParam ? { cursor: pageParam } : {} },
      });
      return unwrap(result, 'Could not load Trash.');
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

export async function fetchDriveItem(
  apiClient: OutpostApiClient,
  id: string,
  options: {
    readonly showHidden?: boolean;
    readonly signal?: AbortSignal;
    readonly driveStore?: DriveReadThroughStore | null;
    readonly backgroundCacheWrite?: boolean;
  } = {},
): Promise<DriveItem> {
  if (options.driveStore) {
    const result = await options.driveStore.fetchItem({
      id,
      showHidden: options.showHidden,
      signal: options.signal,
      backgroundCacheWrite: options.backgroundCacheWrite,
    });
    return result.data;
  }
  const result = await apiClient.GET('/api/v1/drive/items/{id}', {
    signal: options.signal,
    params: { path: { id }, query: options.showHidden ? { show_hidden: true } : {} },
  });
  return unwrap(result, 'Could not load this item.');
}

export function useDriveItemDetailQuery(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly itemId: string | null;
  readonly placeholderItem?: DriveItem;
  readonly showHidden?: boolean;
  /** Optional Drive read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.drive ?? null`). */
  readonly driveStore?: DriveReadThroughStore | null;
  /** Kept optional on hook signatures until `DriveScreen` migration completes (#1750). */
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}): UseQueryResult<DriveItem | null, Error> {
  const { apiClient, itemId, placeholderItem, showHidden = true } = options;
  const workspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient();
  const driveStore =
    options.driveStore !== undefined ? options.driveStore : (workspace?.stores?.drive ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const queryKey = useMemo(() => driveQueryKeys.item(itemId ?? ''), [itemId]);
  const enabled =
    (options.enabled ?? true) &&
    Boolean(itemId) &&
    (apiClient !== null || Boolean(driveStore)) &&
    (!explicitOffline || Boolean(driveStore) || Boolean(placeholderItem));

  useSeedQueryFromCache<DriveItem | null>({
    enabled: enabled && Boolean(driveStore) && Boolean(itemId) && !placeholderItem,
    queryKey,
    queryClient,
    seedVersion: getDriveStoreSeedVersion(driveStore),
    read: () => driveStore!.readItem(itemId!),
  });

  return useQuery<DriveItem | null, Error>({
    queryKey,
    enabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: placeholderItem,
    staleTime: 10_000,
    queryFn: async ({ signal }) => {
      if (!itemId) {
        return null;
      }
      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (placeholderItem) {
          return placeholderItem;
        }
        if (driveStore) {
          const fromDb = await driveStore.readItem(itemId);
          if (fromDb) {
            return fromDb;
          }
          return queryClient.getQueryData<DriveItem | null>(queryKey) ?? null;
        }
        const existing = queryClient.getQueryData<DriveItem | null>(queryKey);
        if (existing !== undefined) {
          return existing;
        }
        throw new Error('Drive item is not available offline.');
      }
      try {
        if (driveStore) {
          const result = await driveStore.fetchItem({
            id: itemId,
            showHidden,
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchDriveItem(apiClient, itemId, { showHidden, signal });
      } catch (err) {
        if (err instanceof DriveRequestError && err.status === 404) {
          const existingQuery = queryClient.getQueryCache().find({ queryKey, exact: true });
          if (existingQuery) {
            existingQuery.setState({ data: undefined, dataUpdatedAt: 0 });
          }
          throw err;
        }
        if (isDriveNetworkFallbackError(err, explicitOffline)) {
          if (placeholderItem) {
            return placeholderItem;
          }
          if (driveStore) {
            const cached = await driveStore.readItem(itemId);
            if (cached) {
              return cached;
            }
          }
        }
        throw err;
      }
    },
  });
}

export function useDrivePreferencesQuery(
  apiClient: OutpostApiClient | null,
  options?: { readonly isOffline?: boolean },
): UseQueryResult<DrivePreferences | null, Error> {
  const queryClient = useQueryClient();
  const explicitOffline = Boolean(options?.isOffline);
  return useQuery<DrivePreferences | null, Error>({
    queryKey: DRIVE_PREFERENCES_QUERY_KEY,
    enabled: apiClient !== null && !explicitOffline,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient || isDriveEffectivelyOffline(explicitOffline)) {
        return (
          queryClient.getQueryData<DrivePreferences | null>(DRIVE_PREFERENCES_QUERY_KEY) ?? null
        );
      }
      const result = await apiClient.GET('/api/v1/me/preferences', { signal });
      return unwrap(result, 'Could not load preferences.');
    },
  });
}

/** `PATCH /api/v1/me/preferences` with the cached ETag, retrying once on `412`. */
export async function patchDrivePreferences(
  apiClient: OutpostApiClient,
  queryClient: QueryClient,
  patch: DrivePreferencePatch,
): Promise<DrivePreferences> {
  const send = (etag: string | undefined) =>
    apiClient.PATCH('/api/v1/me/preferences', {
      ...(etag ? { params: { header: { 'If-Match': etag } } } : {}),
      body: patch,
    });
  const cached = queryClient.getQueryData<DrivePreferences | null>(DRIVE_PREFERENCES_QUERY_KEY);
  let result = await send(cached?.etag?.trim() || undefined);
  if (result.response.status === 412) {
    const fresh = await apiClient.GET('/api/v1/me/preferences');
    const freshPrefs = unwrap(fresh, 'Could not refresh preferences.');
    queryClient.setQueryData(DRIVE_PREFERENCES_QUERY_KEY, freshPrefs);
    result = await send(freshPrefs.etag);
  }
  const saved = unwrap(result, 'Could not save Drive preferences.');
  queryClient.setQueryData(DRIVE_PREFERENCES_QUERY_KEY, saved);
  return saved;
}

// --- Writes ----------------------------------------------------------------

export async function setDriveFolderLayout(
  apiClient: OutpostApiClient,
  folderId: string,
  layout: DriveFolderLayout,
  showHidden: boolean,
  options?: {
    readonly driveStore?: DriveReadThroughStore | null;
    readonly queryClient?: QueryClient | null;
  },
): Promise<void> {
  const result = await apiClient.PUT('/api/v1/drive/items/{id}/layout', {
    params: { path: { id: folderId }, query: showHidden ? { show_hidden: true } : {} },
    body: { layout },
  });
  requireOk(result, 'Could not save this folder’s layout.');
  if (options?.driveStore) {
    await options.driveStore.writeFolderLayout(folderId, layout).catch(() => undefined);
  }
  if (options?.queryClient) {
    await invalidateDriveQueries(options.queryClient);
  }
}

export async function renameDriveItem(
  apiClient: OutpostApiClient,
  id: string,
  name: string,
): Promise<DriveWriteOutcome<DriveItem | null>> {
  const result = await apiClient.PATCH('/api/v1/drive/items/{id}', {
    params: { path: { id } },
    body: { name },
  });
  const data = unwrap(result, 'Could not rename this item.');
  return outcome(data, acceptedJobId(data) ? null : (data as DriveItem));
}

export async function transferDriveItems(
  apiClient: OutpostApiClient,
  operation: 'move' | 'copy',
  itemIds: readonly string[],
  destinationId: string | null,
): Promise<DriveWriteOutcome<DriveItem[]>> {
  const result = await apiClient.POST('/api/v1/drive/items/transfer', {
    body: {
      operation,
      item_ids: [...itemIds],
      ...(destinationId ? { destination_id: destinationId } : {}),
    },
  });
  const data = unwrap(
    result,
    operation === 'move' ? 'Could not move these items.' : 'Could not copy these items.',
  );
  return outcome(data, 'items' in data ? (data.items ?? []) : []);
}

export async function setDriveStars(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
  starred: boolean,
  showHidden: boolean,
): Promise<void> {
  const result = await apiClient.PUT('/api/v1/drive/items/stars', {
    body: { item_ids: [...itemIds], starred, ...(showHidden ? { show_hidden: true } : {}) },
  });
  requireOk(result, starred ? 'Could not star.' : 'Could not unstar.');
}

export async function setDriveItemTags(
  apiClient: OutpostApiClient,
  id: string,
  tags: readonly string[],
  showHidden: boolean,
): Promise<components['schemas']['ItemTags']> {
  const result = await apiClient.PUT('/api/v1/drive/items/{id}/tags', {
    params: { path: { id }, query: showHidden ? { show_hidden: true } : {} },
    body: { tags: [...tags] },
  });
  return unwrap(result, 'Could not save tags.');
}

export async function bulkUpdateDriveItemTags(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
  change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  showHidden: boolean,
): Promise<void> {
  const result = await apiClient.POST('/api/v1/drive/items/tags', {
    body: {
      item_ids: [...itemIds],
      ...(change.add?.length ? { add: [...change.add] } : {}),
      ...(change.remove?.length ? { remove: [...change.remove] } : {}),
      ...(showHidden ? { show_hidden: true } : {}),
    },
  });
  requireOk(result, 'Could not update tags.');
}

export async function createDriveFolder(
  apiClient: OutpostApiClient,
  name: string,
  parentId: string | null,
): Promise<DriveItem> {
  const result = await apiClient.POST('/api/v1/drive/items/folders', {
    body: { name, ...(parentId ? { parent_id: parentId } : {}) },
  });
  return unwrap(result, 'Could not create the folder.');
}

export async function trashDriveItems(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
): Promise<DriveWriteOutcome> {
  const result = await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: [...itemIds] } });
  requireOk(result, 'Could not move to Trash.');
  return outcome(result.data, undefined);
}

export async function restoreDriveTrashItem(
  apiClient: OutpostApiClient,
  id: string,
): Promise<DriveWriteOutcome<components['schemas']['RestoreResult'] | null>> {
  const result = await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
    params: { path: { id } },
  });
  const data = unwrap(result, 'Could not restore this item.');
  return outcome(
    data,
    acceptedJobId(data) ? null : (data as components['schemas']['RestoreResult']),
  );
}

export async function deleteDriveTrashItem(
  apiClient: OutpostApiClient,
  id: string,
): Promise<DriveWriteOutcome> {
  const result = await apiClient.DELETE('/api/v1/drive/trash/{id}', { params: { path: { id } } });
  requireOk(result, 'Could not delete this item permanently.');
  return outcome(result.data, undefined);
}

export async function emptyDriveTrash(apiClient: OutpostApiClient): Promise<DriveWriteOutcome> {
  const result = await apiClient.DELETE('/api/v1/drive/trash');
  requireOk(result, 'Could not empty Trash.');
  return outcome(result.data, undefined);
}

export async function fetchDriveJobs(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<DriveS3Job[]> {
  const result = await apiClient.GET('/api/v1/drive/jobs', { signal });
  return unwrap(result, 'Could not load Drive activity.').jobs ?? [];
}

export async function retryDriveJob(apiClient: OutpostApiClient, id: string): Promise<string> {
  const result = await apiClient.POST('/api/v1/drive/jobs/{id}/retry', {
    params: { path: { id } },
  });
  const data = unwrap(result, 'Could not retry this operation.');
  return acceptedJobId(data) ?? id;
}

export function invalidateDriveQueries(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: driveQueryKeys.all });
}
