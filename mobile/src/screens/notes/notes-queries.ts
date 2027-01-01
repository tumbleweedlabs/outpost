import type { OutpostApiClient, components } from '@outpost/api-client';
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth/capabilities';
import {
  useOptionalMobileAppStores,
  useOptionalWorkspaceSelector,
  useSeedQueryFromCache,
  type WorkspaceRuntimeSnapshot,
} from '@/core';
import { MOBILE_REQUEST_PRIORITY_HEADER } from '@/core/http';
import { useMeCapabilitiesQuery } from '@/settings/me-capabilities';
import type { NotesReadThroughStore } from '@/stores';

import {
  ALL_NOTES_SCOPE,
  NEEDS_CONNECTION_LABEL,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  NOTES_PAGE_LIMIT,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_SCOPE,
  aggregateNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  countNoteItems,
  countNotesFromFolderList,
  deriveNoteFoldersFromItems,
  filterNoteItemsForScope,
  isFolderScope,
  isLikelyNotesNetworkError,
  isNoteTrashEntry,
  noteFolderLabel,
  noteItemFromListed,
  noteItemFromOffline,
  noteListPreview,
  noteMatchesAnyTag,
  normalizeTagPath,
  notesProblemMessage,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
  type ListedNote,
  type NoteCounts,
  type NoteFolder,
  type NoteFolderList,
  type NoteListItem,
  type NoteTrashItem,
  type NotesFolderTreeNode,
  type NotesLayout,
  type NotesListRequest,
  type NotesSort,
  type NotesTagCount,
} from '../../notes';

export {
  ALL_NOTES_SCOPE,
  NEEDS_CONNECTION_LABEL,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  NOTES_PAGE_LIMIT,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_SCOPE,
  aggregateNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  countNoteItems,
  countNotesFromFolderList,
  deriveNoteFoldersFromItems,
  filterNoteItemsForScope,
  isFolderScope,
  isLikelyNotesNetworkError,
  isNoteTrashEntry,
  noteFolderLabel,
  noteItemFromListed,
  noteItemFromOffline,
  noteListPreview,
  noteMatchesAnyTag,
  normalizeTagPath,
  notesProblemMessage,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
  type ListedNote,
  type NoteCounts,
  type NoteFolder,
  type NoteFolderList,
  type NoteListItem,
  type NoteTrashItem,
  type NotesFolderTreeNode,
  type NotesLayout,
  type NotesListRequest,
  type NotesSort,
  type NotesTagCount,
};

type ServerPreferences = components['schemas']['Preferences'];

/** RFC 3339 time as epoch ms (offsets and fractions compare correctly); 0 when unparsable. */
function timeMs(value: string | null | undefined): number {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

// -----------------------------------------------------------------------------
// Network
// -----------------------------------------------------------------------------

export async function fetchNoteFolders(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NoteFolderList> {
  const result = await apiClient.GET('/api/v1/notes/folders', { signal });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load Note folders.'),
    );
  }
  return result.data;
}

type FolderListingItem = { id: string; name: string; path: string; has_subfolders?: boolean };

async function fetchSubfolders(
  apiClient: OutpostApiClient,
  parentId: string,
  signal?: AbortSignal,
): Promise<FolderListingItem[]> {
  const out: FolderListingItem[] = [];
  let cursor: string | undefined;
  do {
    const result = await apiClient.GET('/api/v1/drive/items', {
      signal,
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
      params: { query: { parent_id: parentId, folders_only: true, ...(cursor ? { cursor } : {}) } },
    });
    if (result.response.status === 404) {
      // The folder went away between levels: skip it, keep the rest of the tree.
      return out;
    }
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not load Note folders.'),
      );
    }
    for (const item of result.data.items ?? []) {
      if (item.kind === 'folder') {
        out.push({
          id: item.id,
          name: item.name,
          path: item.path,
          has_subfolders: item.has_subfolders,
        });
      }
    }
    cursor = result.data.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

/**
 * The registered Note Folders (from `/api/v1/notes/folders`, with note counts)
 * followed by every folder inside them. The Notes endpoint lists only the
 * registered roots, so the folders inside come from the Drive folder listing,
 * level by level, as the web Notes tree loads them.
 */
export async function fetchNoteFolderTree(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NoteFolderList> {
  const list = await fetchNoteFolders(apiClient, signal);
  const roots = list.items ?? [];
  const seen = new Set(roots.map((folder) => folder.id));
  const inside: NoteFolder[] = [];
  let frontier = roots.map((folder) => folder.id);
  while (frontier.length > 0 && seen.size < NOTE_FOLDER_TREE_LIMIT) {
    const next: string[] = [];
    for (let i = 0; i < frontier.length; i += NOTE_FOLDER_LISTING_CONCURRENCY) {
      const batch = frontier.slice(i, i + NOTE_FOLDER_LISTING_CONCURRENCY);
      const levels = await Promise.all(batch.map((id) => fetchSubfolders(apiClient, id, signal)));
      for (const child of levels.flat()) {
        if (seen.has(child.id) || seen.size >= NOTE_FOLDER_TREE_LIMIT) {
          continue;
        }
        seen.add(child.id);
        inside.push({ id: child.id, name: child.name, path: child.path });
        if (child.has_subfolders !== false) {
          next.push(child.id);
        }
      }
    }
    frontier = next;
  }
  return { ...list, items: [...roots, ...inside] };
}

export async function fetchNotesPage(
  apiClient: OutpostApiClient,
  request: NotesListRequest,
  cursor: string | undefined,
  signal?: AbortSignal,
): Promise<components['schemas']['NoteList']> {
  const result = await apiClient.GET('/api/v1/notes', {
    signal,
    params: {
      query: buildNotesListQueryParams(request, cursor),
    },
  });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load notes.'),
    );
  }
  return result.data;
}

export async function fetchNoteTags(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NotesTagCount[]> {
  const result = await apiClient.GET('/api/v1/notes/tags', {
    signal,
    params: { query: { sort: 'count', limit: 200 } },
  });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load tags.'),
    );
  }
  return (result.data.items ?? []).map((tag) => ({ tag: tag.path, count: tag.count }));
}

const TRASH_PAGE_CAP = 10;

/** Recently deleted notes under the Notes folder, newest deletion first. */
export async function fetchNotesTrash(
  apiClient: OutpostApiClient,
  notesPath: string,
  signal?: AbortSignal,
): Promise<{ readonly items: NoteTrashItem[]; readonly retentionDays: number }> {
  const items: NoteTrashItem[] = [];
  let cursor: string | undefined;
  let retentionDays = 30;
  for (let page = 0; page < TRASH_PAGE_CAP; page += 1) {
    const result = await apiClient.GET('/api/v1/drive/trash', {
      signal,
      params: { query: { under: notesPath, limit: 200, ...(cursor ? { cursor } : {}) } },
    });
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not load Trash.'),
      );
    }
    retentionDays = result.data.retention_days;
    items.push(...(result.data.items ?? []).filter(isNoteTrashEntry));
    if (!result.data.has_more || !result.data.next_cursor) {
      break;
    }
    cursor = result.data.next_cursor;
  }
  items.sort((a, b) => timeMs(b.expires_at) - timeMs(a.expires_at));
  return { items, retentionDays };
}

// -----------------------------------------------------------------------------
// Library hook
// -----------------------------------------------------------------------------

export interface UseNotesLibraryOptions {
  readonly apiClient: OutpostApiClient | null;
  /** Optional Notes read-through store override (defaults to `useOptionalMobileAppStores()?.notes ?? null`). */
  readonly notesStore?: NotesReadThroughStore | null;
  readonly isOffline: boolean;
  readonly scopeId: string;
  readonly tags: readonly string[];
  /** Explicit capabilities override (tests); defaults to runtime/me-capabilities. */
  readonly capabilities?: CapabilitySource;
}

export interface NotesLibrary {
  /** `folders[0]` is the Workspace Notes folder; the rest are inside it. */
  readonly folders: readonly NoteFolder[] | null;
  readonly foldersById: ReadonlyMap<string, NoteFolder>;
  readonly notesFolder: NoteFolder | null;
  readonly unavailableReason: string | null;
  readonly counts: NoteCounts;
  readonly tags: readonly NotesTagCount[];
  readonly notes: readonly NoteListItem[];
  readonly sort: NotesSort;
  readonly layout: NotesLayout;
  /** Synced preferences (`null` until loaded, and while offline before any load). */
  readonly preferences: ServerPreferences | null;
  /** True while the first online preferences read is still in flight. */
  readonly preferencesPending: boolean;
  /** `'offline'` when rows come from the on-device text store. */
  readonly source: 'live' | 'offline';
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly hasNextPage: boolean;
  readonly fetchNextPage: () => void;
  readonly refetch: () => Promise<void>;
}

const selectAuthState = (snapshot: WorkspaceRuntimeSnapshot) => snapshot.authState;

/**
 * Live Notes data with the 500 MiB offline text store behind it.
 *
 * Every query here runs with `networkMode: 'always'`: the app tells TanStack Query
 * it is offline (`onlineManager`) when the Instance is unreachable, and a query in
 * the default mode would pause instead of reading SQLite. Network reads are turned
 * off by `enabled` when offline instead.
 */
export function useNotesLibrary({
  apiClient,
  notesStore: explicitNotesStore,
  isOffline,
  scopeId,
  tags,
  capabilities: explicitCapabilities,
}: UseNotesLibraryOptions): NotesLibrary {
  const sessionState = useOptionalWorkspaceSelector(selectAuthState);
  const appStores = useOptionalMobileAppStores();
  const notesStore =
    explicitNotesStore !== undefined ? explicitNotesStore : (appStores?.notes ?? null);
  const queryClient = useQueryClient();
  const live = !isOffline && apiClient !== null;

  const sessionCapabilities =
    sessionState?.status === 'signed_in' ? sessionState.capabilities : undefined;
  const capabilitiesQuery = useMeCapabilitiesQuery({
    apiClient,
    enabled: explicitCapabilities === undefined && live,
  });
  const effectiveCapabilities =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : (capabilitiesQuery.data?.capabilities ?? sessionCapabilities);
  const serverRecent = hasCapability(effectiveCapabilities, MOBILE_CAPABILITIES.NOTES_RECENT_VIEW);
  // Use TanStack Query v5 `isLoading` (`isPending && fetchStatus !== 'idle'`) so a
  // disabled capabilities query (e.g. standalone render without QueryClient/auth)
  // never leaves Recent stuck pending forever.
  const recentCapabilitiesPending =
    scopeId === RECENT_NOTES_SCOPE &&
    explicitCapabilities === undefined &&
    live &&
    capabilitiesQuery.data === undefined &&
    !(sessionCapabilities && sessionCapabilities.length > 0) &&
    capabilitiesQuery.isLoading;

  const preferencesQuery = useQuery<ServerPreferences | null>({
    queryKey: NOTES_QUERY_KEYS.preferences,
    networkMode: 'always',
    enabled: live,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const res = await apiClient!.GET('/api/v1/me/preferences', { signal });
      if (!res.response.ok) {
        throw new NotesRequestError(res.response.status, 'Could not load preferences.');
      }
      return res.data ?? null;
    },
  });
  const sort: NotesSort = preferencesQuery.data?.notes_sort ?? 'modified';
  const layout: NotesLayout = preferencesQuery.data?.notes_layout ?? 'comfortable';

  const foldersSnapshotKey = useMemo(() => [...NOTES_QUERY_KEYS.folders, 'snapshot'] as const, []);
  const foldersQueryKey = useMemo(
    () => [...NOTES_QUERY_KEYS.folders, live ? 'live' : 'offline'] as const,
    [live],
  );

  const foldersSnapshotQuery = useQuery<NoteFolderList | null>({
    queryKey: foldersSnapshotKey,
    networkMode: 'always',
    enabled: notesStore !== null,
    queryFn: async () =>
      notesStore ? await notesStore.readFolderTreeSnapshot().catch(() => null) : null,
  });

  useSeedQueryFromCache<NoteFolderList | null>({
    enabled: live && notesStore !== null,
    queryKey: foldersQueryKey,
    queryClient,
    seedVersion: notesStore,
    read: () => notesStore!.readFolderTreeSnapshot(),
  });

  const foldersQuery = useQuery<NoteFolderList | null>({
    queryKey: foldersQueryKey,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    enabled: live || notesStore !== null,
    queryFn: async ({ signal }) => {
      const readSnapshot = async () =>
        notesStore ? await notesStore.readFolderTreeSnapshot().catch(() => null) : null;
      if (!live) {
        return readSnapshot();
      }
      try {
        const list = notesStore
          ? (
              await notesStore.fetchFolderTree({
                signal,
                backgroundCacheWrite: true,
              })
            ).data
          : await fetchNoteFolderTree(apiClient!, signal);
        queryClient.setQueryData(foldersSnapshotKey, list);
        return list;
      } catch (error) {
        if (isLikelyNotesNetworkError(error)) {
          return readSnapshot();
        }
        throw error;
      }
    },
  });

  const offlineQueryFn = useCallback(
    async (): Promise<NoteListItem[]> =>
      notesStore ? (await notesStore.readOfflineSummaries()).map(noteItemFromOffline) : [],
    [notesStore],
  );

  const offlineQuery = useQuery<NoteListItem[]>({
    queryKey: NOTES_QUERY_KEYS.offline,
    networkMode: 'always',
    enabled: notesStore !== null,
    queryFn: offlineQueryFn,
  });

  const request = useMemo<NotesListRequest>(
    () => ({
      scopeId,
      tags: scopeId === RECENT_NOTES_SCOPE ? [] : tags,
      sort: scopeId === RECENT_NOTES_SCOPE ? 'modified' : sort,
      serverRecent: scopeId === RECENT_NOTES_SCOPE ? serverRecent : false,
    }),
    [scopeId, serverRecent, sort, tags],
  );
  const listQueryKey = useMemo(() => NOTES_QUERY_KEYS.list(request), [request]);
  const listEnabled =
    live &&
    scopeId !== SCRATCHPAD_SCOPE &&
    scopeId !== RECENTLY_DELETED_SCOPE &&
    !recentCapabilitiesPending;

  useSeedQueryFromCache<InfiniteData<components['schemas']['NoteList'], string | undefined>>({
    enabled: listEnabled && notesStore !== null,
    queryKey: listQueryKey,
    queryClient,
    seedVersion: notesStore,
    read: async () => {
      const offlineList = await queryClient.ensureQueryData<NoteListItem[]>({
        queryKey: NOTES_QUERY_KEYS.offline,
        queryFn: offlineQueryFn,
      });
      const filtered = filterNoteItemsForScope(
        offlineList,
        scopeId,
        scopeId === RECENT_NOTES_SCOPE ? [] : tags,
      );
      const ordered =
        scopeId === RECENT_NOTES_SCOPE
          ? [...filtered].sort(compareNotesByRecent)
          : sortNoteItems(filtered, sort);
      if (ordered.length === 0) {
        return null;
      }
      // Cap seeded page 1 at NOTES_PAGE_LIMIT so launch snapshot persistence stays bounded.
      const items: ListedNote[] = ordered.slice(0, NOTES_PAGE_LIMIT).map((item) => ({
        id: item.id,
        title: item.title,
        name: item.name,
        path: item.path,
        rel_path: item.relPath,
        parent_id: item.parentId ?? undefined,
        note_folder_id: item.noteFolderId ?? undefined,
        pinned: item.pinned,
        modified_at: item.modifiedAt,
        preview_markdown: item.preview,
        size_bytes: item.sizeBytes,
      }));
      return {
        pages: [{ items, has_more: false, next_cursor: null }],
        pageParams: [undefined],
      };
    },
    hasData: (data) => (data.pages[0]?.items?.length ?? 0) > 0,
  });

  const liveListQuery = useInfiniteQuery({
    queryKey: listQueryKey,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    enabled: listEnabled,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: components['schemas']['NoteList']) =>
      page.has_more && page.next_cursor ? page.next_cursor : undefined,
    queryFn: async ({ pageParam, signal }) =>
      notesStore
        ? (
            await notesStore.fetchNotesPage({
              request,
              cursor: pageParam,
              signal,
              capabilities: effectiveCapabilities,
            })
          ).data
        : await fetchNotesPage(apiClient!, request, pageParam, signal),
  });

  useSeedQueryFromCache<NotesTagCount[]>({
    enabled: live && notesStore !== null,
    queryKey: NOTES_QUERY_KEYS.tags,
    queryClient,
    seedVersion: notesStore,
    read: async () => {
      const offlineList = await queryClient.ensureQueryData<NoteListItem[]>({
        queryKey: NOTES_QUERY_KEYS.offline,
        queryFn: offlineQueryFn,
      });
      return aggregateNoteTags(offlineList);
    },
    hasData: (items) => items.length > 0,
  });

  const tagsQuery = useQuery<NotesTagCount[]>({
    queryKey: NOTES_QUERY_KEYS.tags,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    enabled: live,
    queryFn: async ({ signal }) =>
      notesStore
        ? (await notesStore.fetchTags({ signal })).data
        : await fetchNoteTags(apiClient!, signal),
  });

  const offlineItems = offlineQuery.data;
  const liveFailedOffline = liveListQuery.isError && isLikelyNotesNetworkError(liveListQuery.error);
  const useOfflineRows = !live || liveFailedOffline;
  // Seeded cache entries carry `dataUpdatedAt === 0`; only a real server response
  // (`dataUpdatedAt > 0`) counts as authoritative live list data.
  const hasLiveListData =
    live &&
    !liveFailedOffline &&
    liveListQuery.data !== undefined &&
    liveListQuery.dataUpdatedAt > 0;
  const source: 'live' | 'offline' = live && !liveFailedOffline ? 'live' : 'offline';

  const offlineScopedRows = useMemo<NoteListItem[]>(() => {
    if (scopeId === SCRATCHPAD_SCOPE || scopeId === RECENTLY_DELETED_SCOPE) {
      return [];
    }
    const filtered = filterNoteItemsForScope(
      offlineItems ?? [],
      scopeId,
      scopeId === RECENT_NOTES_SCOPE ? [] : tags,
    );
    if (scopeId === RECENT_NOTES_SCOPE) {
      return [...filtered].sort(compareNotesByRecent);
    }
    return sortNoteItems(filtered, sort);
  }, [offlineItems, scopeId, sort, tags]);

  // Instant cache-open even when online: while the live list request is still in flight
  // (cold start or switching folder/tag/Recent/Pinned), show cached rows from `cache.db`
  // immediately when this scope has cached items, and reconcile quietly once the server
  // responds. Undownloaded/empty scopes stay in loading state until the server confirms,
  // and non-network server errors clear the cached preview so the error state surfaces.
  const useCachedWhileLoading =
    !useOfflineRows &&
    !hasLiveListData &&
    !liveListQuery.isError &&
    notesStore !== null &&
    offlineItems !== undefined &&
    offlineScopedRows.length > 0;

  const notes = useMemo<NoteListItem[]>(() => {
    if (scopeId === SCRATCHPAD_SCOPE || scopeId === RECENTLY_DELETED_SCOPE) {
      return [];
    }
    if (useOfflineRows || useCachedWhileLoading) {
      return offlineScopedRows;
    }
    if (!hasLiveListData) {
      return [];
    }
    const tagsById = new Map((offlineItems ?? []).map((item) => [item.id, item.tags] as const));
    // A note that moved across a page boundary between fetches shows once.
    const seen = new Set<string>();
    const rows = (liveListQuery.data?.pages ?? [])
      .flatMap((page) => page.items ?? [])
      .filter((note) => !seen.has(note.id) && Boolean(seen.add(note.id)))
      .map((note) => noteItemFromListed(note, tagsById));
    return orderNotesForScope(rows, scopeId, serverRecent);
  }, [
    hasLiveListData,
    liveListQuery.data,
    offlineItems,
    offlineScopedRows,
    scopeId,
    serverRecent,
    useCachedWhileLoading,
    useOfflineRows,
  ]);

  const effectiveFolderList =
    live && !liveFailedOffline && foldersQuery.data
      ? foldersQuery.data
      : (foldersSnapshotQuery.data ?? foldersQuery.data ?? null);
  const savedFolders = effectiveFolderList?.items ?? null;
  const foldersSnapshotLoading =
    notesStore !== null ? foldersSnapshotQuery.isLoading : foldersQuery.isLoading;
  const folders = useMemo<readonly NoteFolder[] | null>(() => {
    if (savedFolders) {
      return savedFolders;
    }
    // Rebuild from note paths only once the saved snapshot has been read and
    // came back empty; deriving earlier would drop empty folders for a moment.
    if (!foldersSnapshotLoading && offlineItems && offlineItems.length > 0) {
      return deriveNoteFoldersFromItems(offlineItems);
    }
    return null;
  }, [foldersSnapshotLoading, offlineItems, savedFolders]);
  const foldersById = useMemo(
    () => new Map((folders ?? []).map((folder) => [folder.id, folder] as const)),
    [folders],
  );

  const counts = useMemo<NoteCounts>(() => {
    if (!useOfflineRows && effectiveFolderList) {
      return countNotesFromFolderList(effectiveFolderList);
    }
    return countNoteItems(offlineItems ?? []);
  }, [effectiveFolderList, offlineItems, useOfflineRows]);

  const tagCounts = useMemo<readonly NotesTagCount[]>(() => {
    if (live && tagsQuery.data && tagsQuery.dataUpdatedAt > 0 && !tagsQuery.isError) {
      return tagsQuery.data;
    }
    return offlineItems !== undefined ? aggregateNoteTags(offlineItems) : (tagsQuery.data ?? []);
  }, [live, offlineItems, tagsQuery.data, tagsQuery.dataUpdatedAt, tagsQuery.isError]);

  const listError =
    liveListQuery.isError && !liveFailedOffline
      ? liveListQuery.error instanceof Error
        ? liveListQuery.error.message
        : 'Could not load notes.'
      : null;

  const { fetchNextPage, hasNextPage, isFetchingNextPage, refetch: refetchList } = liveListQuery;
  const refetchFolders = foldersQuery.refetch;
  const refetchOffline = offlineQuery.refetch;
  const refetchTags = tagsQuery.refetch;

  const handleFetchNextPage = useCallback(() => {
    if (!useOfflineRows && !useCachedWhileLoading && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, useCachedWhileLoading, useOfflineRows]);

  const handleRefetch = useCallback(async () => {
    await Promise.all([
      refetchOffline(),
      live ? refetchFolders() : Promise.resolve(),
      listEnabled ? refetchList() : Promise.resolve(),
      live ? refetchTags() : Promise.resolve(),
    ]);
  }, [listEnabled, live, refetchFolders, refetchList, refetchOffline, refetchTags]);

  return {
    folders,
    foldersById,
    notesFolder: folders?.[0] ?? null,
    unavailableReason: effectiveFolderList?.unavailable?.trim() || null,
    counts,
    tags: tagCounts,
    notes,
    sort,
    layout,
    preferences: preferencesQuery.data ?? null,
    preferencesPending: live && preferencesQuery.isPending,
    source,
    isLoading: useOfflineRows
      ? offlineQuery.isPending && notesStore !== null
      : useCachedWhileLoading
        ? false
        : recentCapabilitiesPending || liveListQuery.isPending,
    error: listError,
    hasNextPage: !useOfflineRows && !useCachedWhileLoading && Boolean(hasNextPage),
    fetchNextPage: handleFetchNextPage,
    refetch: handleRefetch,
  };
}

export interface UseNotesTrashOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly notesPath: string | null;
  readonly enabled: boolean;
}

export function useNotesTrash({ apiClient, isOffline, notesPath, enabled }: UseNotesTrashOptions) {
  return useQuery({
    queryKey: NOTES_QUERY_KEYS.trash(notesPath ?? ''),
    networkMode: 'always',
    enabled: enabled && !isOffline && apiClient !== null && Boolean(notesPath),
    queryFn: ({ signal }) => fetchNotesTrash(apiClient!, notesPath!, signal),
  });
}
