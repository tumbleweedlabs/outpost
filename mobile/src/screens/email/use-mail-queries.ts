import {
  parseLatestSeq,
  recordQuerySeq,
  recordQuerySeqValue,
  type OutpostApiClient,
} from '@outpost/api-client';
import {
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '@/auth/capabilities';
import {
  isAbortError,
  useOptionalActiveWorkspace,
  useOptionalSignedInSession,
  useSeedQueryFromCache,
} from '@/core';
import {
  CACHE_MAIL_CURSOR_PREFIX,
  MAIL_QUERY_KEYS,
  isCacheMailCursor,
  normalizeConversationSummary,
  normalizeMessageSummary,
  serializeMailSelection,
  type MailAccountResource,
  type MailConversation,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSelection,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '@/mail/domain';
import {
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '@/mail/html-pipeline';
import {
  DEFAULT_MAIL_FETCH_LIST_LIMIT,
  MailRequestError,
  type MailMetadataFetchOptions,
  type MailMetadataFetchResult,
  type MailReadThroughStore,
} from '@/stores';

const EMPTY_ACCOUNTS: readonly MailAccountResource[] = [];
const EMPTY_FOLDERS: readonly MailFolderResource[] = [];

const mailStoreSeedVersions = new WeakMap<MailReadThroughStore, number>();
let nextMailStoreSeedVersion = 1;

/**
 * Returns a referentially stable monotonic version token per `MailReadThroughStore`
 * instance (`0` when `null`) so `useSeedQueryFromCache` re-triggers cleanly on
 * `null -> ready` store hydration and workspace swaps without retaining closed stores.
 */
export function getMailStoreSeedVersion(mailStore: MailReadThroughStore | null): number {
  if (!mailStore) {
    return 0;
  }
  let version = mailStoreSeedVersions.get(mailStore);
  if (version === undefined) {
    version = nextMailStoreSeedVersion;
    nextMailStoreSeedVersion += 1;
    mailStoreSeedVersions.set(mailStore, version);
  }
  return version;
}

function subscribeOnlineManager(listener: () => void): () => void {
  return onlineManager.subscribe(() => {
    listener();
  });
}

function getOnlineManagerSnapshot(): boolean {
  return onlineManager.isOnline();
}

function useOnlineManagerIsOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnlineManager,
    getOnlineManagerSnapshot,
    getOnlineManagerSnapshot,
  );
}

function isMailEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function recordMailStoreSeq(
  queryClient: QueryClient,
  queryKey: QueryKey,
  latestSeq: string | null | undefined,
  options?: { readonly isNextPage?: boolean; readonly signal?: AbortSignal },
): void {
  const seq = parseLatestSeq(latestSeq);
  if (seq !== undefined) {
    recordQuerySeqValue(queryClient, queryKey, seq, options);
  }
}

function recordMailResponseSeq(
  response: Response | undefined,
  queryClient: QueryClient,
  queryKey: QueryKey,
  options?: { readonly isNextPage?: boolean; readonly signal?: AbortSignal },
): void {
  if (response && typeof response.headers?.get === 'function') {
    recordQuerySeq(response, {
      client: queryClient,
      queryKey,
      isNextPage: options?.isNextPage,
      signal: options?.signal,
    });
  }
}

function isMessageHtmlEndpointUrl(rawUrl: string, messageId: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const expectedPath = `/api/v1/mail/messages/${encodeURIComponent(messageId)}/html`;
    return parsed.pathname === expectedPath;
  } catch {
    return false;
  }
}

function useInvalidateOnOnlineTransition(
  queryClient: QueryClient,
  queryKey: QueryKey,
  explicitOffline: boolean,
  canRefetchOnline: boolean,
): void {
  const isOnline = useOnlineManagerIsOnline();
  const effectivelyOffline = Boolean(explicitOffline) || !isOnline;
  const prevOfflineRef = useRef(effectivelyOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = effectivelyOffline;
    if (wasOffline && !effectivelyOffline && canRefetchOnline) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [canRefetchOnline, effectivelyOffline, queryClient, queryKey]);
}

export interface UseMailQueryBaseOptions {
  /** Optional API client override (defaults to `useOptionalSignedInSession()?.apiClient ?? null`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional Mail read-through store override (defaults to `useOptionalActiveWorkspace()?.stores?.mail ?? null`). */
  readonly mailStore?: MailReadThroughStore | null;
  /** Optional explicit QueryClient override (defaults to enclosing `QueryClientProvider`). */
  readonly queryClient?: QueryClient;
  /** Optional explicit offline override (combined with `!onlineManager.isOnline()`). */
  readonly isOffline?: boolean;
  /** Optional query enable toggle (defaults to `true`). */
  readonly enabled?: boolean;
}

interface ResolvedMailQueryContext {
  readonly apiClient: OutpostApiClient | null;
  readonly mailStore: MailReadThroughStore | null;
  readonly queryClient: QueryClient;
  readonly explicitOffline: boolean;
  readonly explicitOfflineRef: { readonly current: boolean };
}

function useResolvedMailQueryContext(options?: UseMailQueryBaseOptions): ResolvedMailQueryContext {
  const signedInSession = useOptionalSignedInSession();
  const activeWorkspace = useOptionalActiveWorkspace();
  const queryClient = useQueryClient(options?.queryClient);
  const apiClient =
    options?.apiClient !== undefined ? options.apiClient : (signedInSession?.apiClient ?? null);
  const mailStore =
    options?.mailStore !== undefined ? options.mailStore : (activeWorkspace?.stores?.mail ?? null);
  const explicitOffline = Boolean(options?.isOffline);
  const explicitOfflineRef = useRef(explicitOffline);
  useLayoutEffect(() => {
    explicitOfflineRef.current = explicitOffline;
  }, [explicitOffline]);

  return {
    apiClient,
    mailStore,
    queryClient,
    explicitOffline,
    explicitOfflineRef,
  };
}

// -----------------------------------------------------------------------------
// 1–10. Thin metadata hooks backed by `stores.mail` + `useSeedQueryFromCache`
// -----------------------------------------------------------------------------

interface MailMetadataHookSpec<T> {
  readonly queryKey: QueryKey;
  readonly staleTime: number;
  readonly emptyDefault: () => T;
  readonly hasData?: (value: T) => boolean;
  readonly readFromStore: (store: MailReadThroughStore) => Promise<T | null>;
  readonly fetchFromStore: (
    store: MailReadThroughStore,
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<T>>;
  readonly fetchOnlineOnly: (
    apiClient: OutpostApiClient,
    signal?: AbortSignal,
  ) => Promise<{ readonly response: Response; readonly data: T | undefined }>;
}

function useMailMetadataQuery<T>(
  spec: MailMetadataHookSpec<T>,
  options?: UseMailQueryBaseOptions,
): UseQueryResult<T, Error> {
  const { apiClient, mailStore, queryClient, explicitOffline, explicitOfflineRef } =
    useResolvedMailQueryContext(options);
  const queryEnabled = (options?.enabled ?? true) && (Boolean(apiClient) || Boolean(mailStore));

  useSeedQueryFromCache<T>({
    enabled: queryEnabled && Boolean(mailStore),
    queryKey: spec.queryKey,
    queryClient,
    seedVersion: getMailStoreSeedVersion(mailStore),
    read: () => spec.readFromStore(mailStore!),
    ...(spec.hasData ? { hasData: spec.hasData } : {}),
  });

  const query = useQuery<T, Error>(
    {
      queryKey: spec.queryKey,
      networkMode: 'always',
      refetchOnReconnect: 'always',
      enabled: queryEnabled,
      staleTime: spec.staleTime,
      queryFn: async ({ signal }) => {
        if (!apiClient || isMailEffectivelyOffline(explicitOfflineRef.current)) {
          const cached = mailStore ? await spec.readFromStore(mailStore).catch(() => null) : null;
          return cached ?? queryClient.getQueryData<T>(spec.queryKey) ?? spec.emptyDefault();
        }

        if (mailStore) {
          try {
            const result = await spec.fetchFromStore(mailStore, {
              signal,
              backgroundCacheWrite: true,
            });
            if (!result.fromCache) {
              recordMailStoreSeq(queryClient, spec.queryKey, result.latestSeq, { signal });
            }
            return result.data;
          } catch (err) {
            if (queryClient.getQueryData(spec.queryKey) === undefined) {
              const cached = await spec.readFromStore(mailStore).catch(() => null);
              if (cached !== null && (!spec.hasData || spec.hasData(cached))) {
                queryClient.setQueryData(spec.queryKey, cached, { updatedAt: 0 });
              }
            }
            throw err;
          }
        }

        const res = await spec.fetchOnlineOnly(apiClient, signal);
        if (res.response.ok && res.data !== undefined) {
          recordMailResponseSeq(res.response, queryClient, spec.queryKey, { signal });
          return res.data;
        }
        throw new MailRequestError(
          res.response.status,
          `Could not load mail metadata (${res.response.status}).`,
        );
      },
    },
    queryClient,
  );

  useInvalidateOnOnlineTransition(
    queryClient,
    spec.queryKey,
    explicitOffline,
    queryEnabled && Boolean(apiClient),
  );

  return query;
}

const ACCOUNTS_METADATA_SPEC: MailMetadataHookSpec<readonly MailAccountResource[]> = {
  queryKey: MAIL_QUERY_KEYS.accounts,
  staleTime: 30_000,
  emptyDefault: () => [],
  hasData: (items) => items.length > 0,
  readFromStore: (store) => store.readAccounts(),
  fetchFromStore: (store, opts) => store.fetchAccounts(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/accounts', { signal });
    return { response: res.response, data: res.data ? (res.data.items ?? []) : undefined };
  },
};

const FOLDERS_METADATA_SPEC: MailMetadataHookSpec<readonly MailFolderResource[]> = {
  queryKey: MAIL_QUERY_KEYS.folders,
  staleTime: 30_000,
  emptyDefault: () => [],
  hasData: (items) => items.length > 0,
  readFromStore: (store) => store.readFolders(),
  fetchFromStore: (store, opts) => store.fetchFolders(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/folders', { signal });
    return { response: res.response, data: res.data ? (res.data.items ?? []) : undefined };
  },
};

const VIEWS_METADATA_SPEC: MailMetadataHookSpec<readonly MailViewResource[]> = {
  queryKey: MAIL_QUERY_KEYS.views,
  staleTime: 30_000,
  emptyDefault: () => [],
  hasData: (items) => items.length > 0,
  readFromStore: (store) => store.readViews(),
  fetchFromStore: (store, opts) => store.fetchViews(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/views', { signal });
    return { response: res.response, data: res.data ? (res.data.items ?? []) : undefined };
  },
};

const FOLLOW_UP_COUNTS_METADATA_SPEC: MailMetadataHookSpec<MailFollowUpCounts> = {
  queryKey: MAIL_QUERY_KEYS.followUpCounts,
  staleTime: 30_000,
  emptyDefault: () => ({ due_count: 0, waiting_count: 0 }),
  readFromStore: (store) => store.readFollowUpCounts(),
  fetchFromStore: (store, opts) => store.fetchFollowUpCounts(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/follow-ups/counts', { signal });
    return { response: res.response, data: res.data };
  },
};

const SNOOZE_COUNTS_METADATA_SPEC: MailMetadataHookSpec<MailSnoozeCounts> = {
  queryKey: MAIL_QUERY_KEYS.snoozeCounts,
  staleTime: 30_000,
  emptyDefault: () => ({ conversation_count: 0, message_count: 0 }),
  readFromStore: (store) => store.readSnoozeCounts(),
  fetchFromStore: (store, opts) => store.fetchSnoozeCounts(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/snoozes/counts', { signal });
    return { response: res.response, data: res.data };
  },
};

const DRAFTS_VIEW_METADATA_SPEC: MailMetadataHookSpec<MailDraftsViewPage> = {
  queryKey: MAIL_QUERY_KEYS.draftsView,
  staleTime: 30_000,
  emptyDefault: () => ({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
  readFromStore: (store) => store.readDraftsView(),
  fetchFromStore: (store, opts) => store.fetchDraftsView(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/drafts/view', { signal });
    return { response: res.response, data: res.data };
  },
};

const SCHEDULED_METADATA_SPEC: MailMetadataHookSpec<MailScheduledPage> = {
  queryKey: MAIL_QUERY_KEYS.scheduled,
  staleTime: 30_000,
  emptyDefault: () => ({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
  readFromStore: (store) => store.readScheduled(),
  fetchFromStore: (store, opts) => store.fetchScheduled(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/scheduled', { signal });
    return { response: res.response, data: res.data };
  },
};

const OUTBOX_METADATA_SPEC: MailMetadataHookSpec<readonly MailOutboxResource[]> = {
  queryKey: MAIL_QUERY_KEYS.outbox,
  staleTime: 15_000,
  emptyDefault: () => [],
  hasData: (items) => items.length > 0,
  readFromStore: (store) => store.readOutbox(),
  fetchFromStore: (store, opts) => store.fetchOutbox(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/outbox', { signal });
    return { response: res.response, data: res.data ? (res.data.items ?? []) : undefined };
  },
};

const VIPS_METADATA_SPEC: MailMetadataHookSpec<MailVIPListResponse> = {
  queryKey: MAIL_QUERY_KEYS.vips,
  staleTime: 60_000,
  emptyDefault: () => ({ items: [], resolved_emails: [] }),
  readFromStore: (store) => store.readVips(),
  fetchFromStore: (store, opts) => store.fetchVips(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/vips', { signal });
    return { response: res.response, data: res.data };
  },
};

const FOLLOW_UPS_METADATA_SPEC: MailMetadataHookSpec<MailFollowUpListResponse> = {
  queryKey: MAIL_QUERY_KEYS.followUps,
  staleTime: 20_000,
  emptyDefault: () => ({ due: [], waiting: [], due_count: 0, waiting_count: 0 }),
  readFromStore: (store) => store.readFollowUps(),
  fetchFromStore: (store, opts) => store.fetchFollowUps(opts),
  fetchOnlineOnly: async (apiClient, signal) => {
    const res = await apiClient.GET('/api/v1/mail/follow-ups', { signal });
    return { response: res.response, data: res.data };
  },
};

export function useMailAccountsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<readonly MailAccountResource[], Error> {
  return useMailMetadataQuery(ACCOUNTS_METADATA_SPEC, options);
}

export function useMailFoldersQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<readonly MailFolderResource[], Error> {
  return useMailMetadataQuery(FOLDERS_METADATA_SPEC, options);
}

export function useMailViewsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<readonly MailViewResource[], Error> {
  return useMailMetadataQuery(VIEWS_METADATA_SPEC, options);
}

export function useMailFollowUpCountsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailFollowUpCounts, Error> {
  return useMailMetadataQuery(FOLLOW_UP_COUNTS_METADATA_SPEC, options);
}

export function useMailSnoozeCountsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailSnoozeCounts, Error> {
  return useMailMetadataQuery(SNOOZE_COUNTS_METADATA_SPEC, options);
}

export function useMailDraftsViewQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailDraftsViewPage, Error> {
  return useMailMetadataQuery(DRAFTS_VIEW_METADATA_SPEC, options);
}

export function useMailScheduledQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailScheduledPage, Error> {
  return useMailMetadataQuery(SCHEDULED_METADATA_SPEC, options);
}

export function useMailOutboxQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<readonly MailOutboxResource[], Error> {
  return useMailMetadataQuery(OUTBOX_METADATA_SPEC, options);
}

export function useMailVipsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailVIPListResponse, Error> {
  return useMailMetadataQuery(VIPS_METADATA_SPEC, options);
}

export function useMailFollowUpsQuery(
  options?: UseMailQueryBaseOptions,
): UseQueryResult<MailFollowUpListResponse, Error> {
  return useMailMetadataQuery(FOLLOW_UPS_METADATA_SPEC, options);
}

// -----------------------------------------------------------------------------
// 11. `useMailListInfiniteQuery`
// -----------------------------------------------------------------------------

async function fetchMailListPageOnlineOnly(
  apiClient: OutpostApiClient,
  params: {
    readonly selection: MailSelection;
    readonly grouping: boolean;
    readonly sort: MailListSort;
    readonly serverCursor?: string;
    readonly limit: number;
    readonly queryClient: QueryClient;
    readonly queryKey: QueryKey;
    readonly isNextPage: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<MailListPageResult> {
  const {
    selection,
    grouping,
    sort,
    serverCursor,
    limit,
    queryClient,
    queryKey,
    isNextPage,
    signal,
  } = params;

  if (selection.kind === 'mail_view') {
    if (grouping) {
      const res = await apiClient.GET('/api/v1/mail/views/{id}/conversations', {
        params: {
          path: { id: selection.id },
          query: {
            ...(serverCursor ? { cursor: serverCursor } : {}),
            limit,
          },
        },
        signal,
      });
      if (!res.response.ok || !res.data) {
        throw new MailRequestError(
          res.response.status,
          `Could not load Mail View (${res.response.status}).`,
        );
      }
      recordMailResponseSeq(res.response, queryClient, queryKey, { isNextPage, signal });
      const raw = res.data.items ?? [];
      return {
        items: raw.map((c) => normalizeConversationSummary(c)),
        nextCursor: res.data.next_cursor ?? null,
        hasMore: Boolean(res.data.has_more),
        totalCount: raw.length,
      };
    }

    const res = await apiClient.GET('/api/v1/mail/views/{id}/messages', {
      params: {
        path: { id: selection.id },
        query: {
          ...(serverCursor ? { cursor: serverCursor } : {}),
          limit,
        },
      },
      signal,
    });
    if (!res.response.ok || !res.data) {
      throw new MailRequestError(
        res.response.status,
        `Could not load Mail View (${res.response.status}).`,
      );
    }
    recordMailResponseSeq(res.response, queryClient, queryKey, { isNextPage, signal });
    const raw = res.data.items ?? [];
    return {
      items: raw.map((m) => normalizeMessageSummary(m)),
      nextCursor: res.data.next_cursor ?? null,
      hasMore: Boolean(res.data.has_more),
      totalCount: raw.length,
    };
  }

  const folderId = selection.kind === 'folder' ? selection.id : '';
  const unifiedView = selection.kind === 'unified' ? selection.id : undefined;

  if (grouping) {
    const res = await apiClient.GET('/api/v1/mail/conversations', {
      params: {
        query: {
          ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
          ...(serverCursor ? { cursor: serverCursor } : {}),
          limit,
        },
      },
      signal,
    });
    if (!res.response.ok || !res.data) {
      throw new MailRequestError(
        res.response.status,
        `Could not load conversations (${res.response.status}).`,
      );
    }
    recordMailResponseSeq(res.response, queryClient, queryKey, { isNextPage, signal });
    const raw = res.data.items ?? [];
    return {
      items: raw.map((c) => normalizeConversationSummary(c, folderId)),
      nextCursor: res.data.next_cursor ?? null,
      hasMore: Boolean(res.data.has_more),
      totalCount: raw.length,
    };
  }

  const res = await apiClient.GET('/api/v1/mail/messages', {
    params: {
      query: {
        ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
        sort,
        ...(serverCursor ? { cursor: serverCursor } : {}),
        limit,
      },
    },
    signal,
  });
  if (!res.response.ok || !res.data) {
    throw new MailRequestError(
      res.response.status,
      `Could not load messages (${res.response.status}).`,
    );
  }
  recordMailResponseSeq(res.response, queryClient, queryKey, { isNextPage, signal });
  const raw = res.data.items ?? [];
  return {
    items: raw.map((m) => normalizeMessageSummary(m)),
    nextCursor: res.data.next_cursor ?? null,
    hasMore: Boolean(res.data.has_more),
    totalCount: raw.length,
  };
}

export interface UseMailListInfiniteQueryOptions extends UseMailQueryBaseOptions {
  readonly selection: MailSelection;
  readonly grouping: boolean;
  readonly sort?: MailListSort;
  readonly accounts?: readonly MailAccountResource[];
  readonly folders?: readonly MailFolderResource[];
  readonly capabilities?: CapabilitySource;
  readonly limit?: number;
}

export function useMailListInfiniteQuery(
  options: UseMailListInfiniteQueryOptions,
): UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error> {
  const {
    selection,
    grouping,
    sort = 'default',
    accounts = EMPTY_ACCOUNTS,
    folders = EMPTY_FOLDERS,
    capabilities,
    limit = DEFAULT_MAIL_FETCH_LIST_LIMIT,
  } = options;
  const { apiClient, mailStore, queryClient, explicitOffline, explicitOfflineRef } =
    useResolvedMailQueryContext(options);

  const selectionKey = serializeMailSelection(selection);
  const queryKey = useMemo(
    () => MAIL_QUERY_KEYS.list(selectionKey, grouping, sort),
    [grouping, selectionKey, sort],
  );
  const isStandardListSelection =
    selection.kind === 'folder' ||
    selection.kind === 'mail_view' ||
    (selection.kind === 'unified' && selection.id !== 'drafts');
  const queryEnabled =
    (options.enabled ?? true) &&
    isStandardListSelection &&
    (Boolean(apiClient) || Boolean(mailStore));

  // Instant online & offline SQLite-first open for standard lists and Mail Views:
  // seed page 1 from `stores.mail.readListPage` with `{ updatedAt: 0 }` so the list
  // renders immediately while the live network fetch reconciles quietly (#1402).
  useSeedQueryFromCache<InfiniteData<MailListPageResult, string | undefined>>({
    enabled: queryEnabled && Boolean(mailStore),
    queryKey,
    queryClient,
    seedVersion: `${getMailStoreSeedVersion(mailStore)}:${accounts.length}:${folders.length}`,
    read: async () => {
      const cachedPage = await mailStore!.readListPage({
        selection,
        grouping,
        sort,
        limit,
        accounts,
        folders,
      });
      if (cachedPage.items.length === 0) {
        return null;
      }
      return {
        pages: [cachedPage],
        pageParams: [undefined],
      };
    },
    hasData: (data) => (data.pages[0]?.items.length ?? 0) > 0,
  });

  const listQuery = useInfiniteQuery<
    MailListPageResult,
    Error,
    InfiniteData<MailListPageResult>,
    ReturnType<typeof MAIL_QUERY_KEYS.list>,
    string | undefined
  >(
    {
      queryKey,
      networkMode: 'always',
      refetchOnReconnect: 'always',
      enabled: queryEnabled,
      initialPageParam: undefined,
      getNextPageParam: (lastPage, allPages) => {
        if (!lastPage.hasMore || !lastPage.nextCursor) {
          return undefined;
        }
        const currentlyOffline = isMailEffectivelyOffline(explicitOfflineRef.current);
        if (!currentlyOffline && isCacheMailCursor(lastPage.nextCursor)) {
          // Never send a phone-only `cache:` offset marker to the live server.
          return undefined;
        }
        if (currentlyOffline && !isCacheMailCursor(lastPage.nextCursor)) {
          // Transitioned offline after loading live page(s): advance by loaded item count.
          const loadedCount = allPages.reduce((sum, page) => sum + page.items.length, 0);
          return `${CACHE_MAIL_CURSOR_PREFIX}${loadedCount}`;
        }
        return lastPage.nextCursor;
      },
      queryFn: async ({ pageParam, signal }) => {
        const existingData =
          queryClient.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(queryKey);
        const currentlyOffline = isMailEffectivelyOffline(explicitOfflineRef.current);
        const paramIndex =
          existingData && pageParam !== undefined
            ? existingData.pageParams.findIndex((p) => p === pageParam)
            : -1;
        let loadedItemCount = 0;
        if (existingData && pageParam !== undefined) {
          if (paramIndex >= 0) {
            loadedItemCount = existingData.pages
              .slice(0, paramIndex)
              .reduce((sum, page) => sum + page.items.length, 0);
          } else if (currentlyOffline || !apiClient) {
            loadedItemCount = existingData.pages.reduce((sum, page) => sum + page.items.length, 0);
          }
        }

        if (!apiClient || currentlyOffline) {
          const cached: MailListPageResult = mailStore
            ? await mailStore.readListPage({
                selection,
                grouping,
                sort,
                cursor: pageParam,
                loadedItemCount,
                limit,
                accounts,
                folders,
              })
            : { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
          if (cached.items.length > 0) {
            return cached;
          }
          // Preserve previously hydrated snapshot data if an offline page-1 refetch
          // finds an empty bulk table (e.g. immediately after upgrade or offline triage).
          if (!pageParam && existingData?.pages?.[0] && existingData.pages[0].items.length > 0) {
            return existingData.pages[0];
          }
          return cached;
        }

        const serverCursor = pageParam && !isCacheMailCursor(pageParam) ? pageParam : undefined;
        const isNextPage = Boolean(serverCursor);

        if (mailStore) {
          const result = await mailStore.fetchListPage({
            selection,
            grouping,
            sort,
            cursor: serverCursor,
            ...(pageParam === undefined || paramIndex >= 0 ? { loadedItemCount } : {}),
            limit,
            signal,
            accounts,
            folders,
            capabilities,
            backgroundCacheWrite: true,
          });
          if (result.fromCache) {
            const hasExistingItems = Boolean(
              existingData?.pages.some((page) => page.items.length > 0),
            );
            // If pages are already on screen (or this is a subsequent page), never overwrite
            // live pagination with a `cache:`-cursored fallback that would truncate later pages.
            if (hasExistingItems || pageParam !== undefined) {
              throw new MailRequestError(503, 'Could not refresh mail list.');
            }
            return result.page;
          }
          recordMailStoreSeq(queryClient, queryKey, result.latestSeq, { isNextPage, signal });
          return result.page;
        }

        return fetchMailListPageOnlineOnly(apiClient, {
          selection,
          grouping,
          sort,
          serverCursor,
          limit,
          queryClient,
          queryKey,
          isNextPage,
          signal,
        });
      },
    },
    queryClient,
  );

  useInvalidateOnOnlineTransition(
    queryClient,
    queryKey,
    explicitOffline,
    queryEnabled && Boolean(apiClient),
  );

  // When folders finish hydrating offline for a non-folder view (e.g. unified views)
  // that initially rendered empty, re-run the local cache read so folder-role filters resolve cleanly.
  const { refetch } = listQuery;
  const firstPageItemCount = listQuery.data?.pages?.[0]?.items.length ?? 0;
  const offlineFoldersHydratedRef = useRef(folders.length > 0);
  useEffect(() => {
    const hasFolders = folders.length > 0;
    const becameReady = hasFolders && !offlineFoldersHydratedRef.current;
    offlineFoldersHydratedRef.current = hasFolders;
    if (
      becameReady &&
      (isMailEffectivelyOffline(explicitOffline) || !apiClient) &&
      queryEnabled &&
      selection.kind !== 'folder' &&
      firstPageItemCount === 0
    ) {
      void refetch();
    }
  }, [
    apiClient,
    explicitOffline,
    firstPageItemCount,
    folders.length,
    queryEnabled,
    refetch,
    selection.kind,
  ]);

  return listQuery;
}

// -----------------------------------------------------------------------------
// 12. `useMailConversationQuery`
// -----------------------------------------------------------------------------

export interface UseMailConversationQueryOptions extends UseMailQueryBaseOptions {
  readonly threadId: string;
  /** Also return messages whose only copies are in Trash or Spam. */
  readonly includeTrash?: boolean;
  /** Invoked when the Instance confirms HTTP `404` for this conversation. */
  readonly onNotFound?: () => void;
  readonly capabilities?: CapabilitySource;
}

export function useMailConversationQuery(
  options: UseMailConversationQueryOptions,
): UseQueryResult<MailConversation | null, Error> {
  const { threadId, includeTrash, capabilities } = options;
  const { apiClient, mailStore, queryClient, explicitOffline, explicitOfflineRef } =
    useResolvedMailQueryContext(options);

  const cleanThreadId = threadId.trim();
  const queryKey = useMemo(() => MAIL_QUERY_KEYS.conversation(cleanThreadId), [cleanThreadId]);
  const queryEnabled =
    (options.enabled ?? true) &&
    Boolean(cleanThreadId) &&
    (Boolean(apiClient) || Boolean(mailStore));

  const onNotFoundRef = useRef(options.onNotFound);
  useLayoutEffect(() => {
    onNotFoundRef.current = options.onNotFound;
  }, [options.onNotFound]);

  useSeedQueryFromCache<MailConversation | null>({
    enabled: queryEnabled && Boolean(mailStore),
    queryKey,
    queryClient,
    seedVersion: getMailStoreSeedVersion(mailStore),
    read: () => mailStore!.readConversation(cleanThreadId),
  });

  const query = useQuery<MailConversation | null, Error>(
    {
      queryKey,
      networkMode: 'always',
      refetchOnReconnect: 'always',
      enabled: queryEnabled,
      staleTime: 20_000,
      queryFn: async ({ signal }) => {
        if (!cleanThreadId) {
          return null;
        }
        const currentlyOffline = isMailEffectivelyOffline(explicitOfflineRef.current);
        if (!apiClient || currentlyOffline) {
          const cached = mailStore ? await mailStore.readConversation(cleanThreadId) : null;
          if (cached) {
            return cached;
          }
          return queryClient.getQueryData<MailConversation | null>(queryKey) ?? null;
        }

        if (mailStore) {
          const result = await mailStore.fetchConversation({
            threadId: cleanThreadId,
            signal,
            capabilities,
            includeTrash: Boolean(includeTrash),
            onNotFound: () => onNotFoundRef.current?.(),
            backgroundCacheWrite: true,
          });
          if (!result.fromCache) {
            recordMailStoreSeq(queryClient, queryKey, result.latestSeq, { signal });
          }
          if (
            !result.conversation &&
            !result.notFound &&
            (isMailEffectivelyOffline(explicitOfflineRef.current) ||
              (result.status !== undefined && result.status >= 500))
          ) {
            return queryClient.getQueryData<MailConversation | null>(queryKey) ?? null;
          }
          return result.conversation;
        }

        const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
          signal,
          params: {
            path: { id: cleanThreadId },
            ...(includeTrash ? { query: { include_trash: true } } : {}),
          },
        });
        if (!res.response.ok) {
          if (res.response.status === 404) {
            onNotFoundRef.current?.();
            return null;
          }
          if (res.response.status >= 500) {
            return queryClient.getQueryData<MailConversation | null>(queryKey) ?? null;
          }
          return null;
        }
        recordMailResponseSeq(res.response, queryClient, queryKey, { signal });
        return res.data ?? null;
      },
    },
    queryClient,
  );

  useInvalidateOnOnlineTransition(
    queryClient,
    queryKey,
    explicitOffline,
    queryEnabled && Boolean(apiClient),
  );

  return query;
}

// -----------------------------------------------------------------------------
// 13. `useMailMessageDetailQuery`
// -----------------------------------------------------------------------------

export interface UseMailMessageDetailQueryOptions extends UseMailQueryBaseOptions {
  readonly messageId: string;
  /** Accepted for parity with `useMailConversationQuery` for Trash and Spam reads. */
  readonly includeTrash?: boolean;
  /** Invoked when the Instance confirms HTTP `404` for this message. */
  readonly onNotFound?: () => void;
  readonly capabilities?: CapabilitySource;
  /** Optional staleTime override (defaults to `20_000`; `MessageReaderCard` uses `30_000`). */
  readonly staleTime?: number;
}

export function useMailMessageDetailQuery(
  options: UseMailMessageDetailQueryOptions,
): UseQueryResult<MailMessageDetail | null, Error> {
  const { messageId, includeTrash, capabilities, staleTime = 20_000 } = options;
  const { apiClient, mailStore, queryClient, explicitOffline, explicitOfflineRef } =
    useResolvedMailQueryContext(options);

  const cleanMessageId = messageId.trim();
  const queryKey = useMemo(() => MAIL_QUERY_KEYS.message(cleanMessageId), [cleanMessageId]);
  const queryEnabled =
    (options.enabled ?? true) &&
    Boolean(cleanMessageId) &&
    (Boolean(apiClient) || Boolean(mailStore));

  const onNotFoundRef = useRef(options.onNotFound);
  useLayoutEffect(() => {
    onNotFoundRef.current = options.onNotFound;
  }, [options.onNotFound]);

  useSeedQueryFromCache<MailMessageDetail | null>({
    enabled: queryEnabled && Boolean(mailStore),
    queryKey,
    queryClient,
    seedVersion: getMailStoreSeedVersion(mailStore),
    read: () => mailStore!.readMessageDetail(cleanMessageId),
  });

  const query = useQuery<MailMessageDetail | null, Error>(
    {
      queryKey,
      networkMode: 'always',
      refetchOnReconnect: 'always',
      enabled: queryEnabled,
      staleTime,
      queryFn: async ({ signal }) => {
        if (!cleanMessageId) {
          return null;
        }
        const currentlyOffline = isMailEffectivelyOffline(explicitOfflineRef.current);
        if (!apiClient || currentlyOffline) {
          const cached = mailStore ? await mailStore.readMessageDetail(cleanMessageId) : null;
          if (cached) {
            return cached;
          }
          return queryClient.getQueryData<MailMessageDetail | null>(queryKey) ?? null;
        }

        if (mailStore) {
          const result = await mailStore.fetchMessageDetail({
            messageId: cleanMessageId,
            signal,
            capabilities,
            ...(includeTrash !== undefined ? { includeTrash } : {}),
            onNotFound: () => onNotFoundRef.current?.(),
            backgroundCacheWrite: true,
          });
          if (!result.fromCache) {
            recordMailStoreSeq(queryClient, queryKey, result.latestSeq, { signal });
          }
          if (
            !result.message &&
            !result.notFound &&
            (isMailEffectivelyOffline(explicitOfflineRef.current) ||
              (result.status !== undefined && result.status >= 500))
          ) {
            return queryClient.getQueryData<MailMessageDetail | null>(queryKey) ?? null;
          }
          return result.message;
        }

        const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
          signal,
          params: { path: { id: cleanMessageId } },
        });
        if (!res.response.ok) {
          if (res.response.status === 404) {
            onNotFoundRef.current?.();
            return null;
          }
          if (res.response.status >= 500) {
            return queryClient.getQueryData<MailMessageDetail | null>(queryKey) ?? null;
          }
          return null;
        }
        recordMailResponseSeq(res.response, queryClient, queryKey, { signal });
        return res.data ?? null;
      },
    },
    queryClient,
  );

  useInvalidateOnOnlineTransition(
    queryClient,
    queryKey,
    explicitOffline,
    queryEnabled && Boolean(apiClient),
  );

  return query;
}

// -----------------------------------------------------------------------------
// 14. `useMailMessageHtmlQuery` (Dual safe-HTML + ADR-0034 contract)
// -----------------------------------------------------------------------------

async function fetchMailMessageHtmlOnlineOnly(params: {
  readonly messageId: string;
  readonly loadRemote: boolean;
  readonly supportsInlineCid: boolean;
  readonly apiClient: OutpostApiClient | null;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly queryClient: QueryClient;
  readonly queryKey: QueryKey;
  readonly signal?: AbortSignal;
}): Promise<{ readonly html: PreparedMailHtml | null; readonly notFound: boolean }> {
  const {
    messageId,
    loadRemote,
    supportsInlineCid,
    apiClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    queryClient,
    queryKey,
    signal,
  } = params;
  const resolvedInstanceUrl = instanceUrl?.trim() || 'https://outpost.local';
  let prepared: PreparedMailHtml | null = null;

  if (instanceUrl?.trim() && getAccessToken) {
    const token = await getAccessToken();
    if (token) {
      let htmlResponseStatus: number | null = null;
      const baseFetch = fetchImpl ?? globalThis.fetch;
      const observingFetch: typeof fetch = async (input, init) => {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const response = await baseFetch(input, init);
        if (htmlResponseStatus === null && isMessageHtmlEndpointUrl(rawUrl, messageId)) {
          htmlResponseStatus = response.status;
          if (response.ok || response.status === 404) {
            recordMailResponseSeq(response, queryClient, queryKey, { signal });
          }
        }
        return response;
      };

      try {
        prepared = await fetchAndPrepareMailHtml({
          instanceUrl,
          messageId,
          accessToken: token,
          loadRemote,
          inlineCid: supportsInlineCid,
          signal,
          fetchImpl: observingFetch,
        });
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw err;
        }
        if (htmlResponseStatus === 404) {
          return { html: null, notFound: true };
        }
        if (htmlResponseStatus !== null) {
          if (htmlResponseStatus < 200 || htmlResponseStatus >= 300) {
            throw new MailRequestError(
              htmlResponseStatus,
              `Failed to fetch message HTML (${htmlResponseStatus}).`,
            );
          }
          throw err;
        }
        // Transport threw before receiving an HTTP response — fall through to `apiClient`.
        prepared = null;
      }
    }
  }

  if (!prepared && apiClient) {
    const query: { load_remote?: boolean; inline_cid?: boolean } = {};
    if (loadRemote) {
      query.load_remote = true;
    }
    if (supportsInlineCid) {
      query.inline_cid = true;
    }
    const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
      signal,
      params: {
        path: { id: messageId },
        ...(Object.keys(query).length > 0 ? { query } : {}),
      },
    });
    if (res.response.status === 404) {
      recordMailResponseSeq(res.response, queryClient, queryKey, { signal });
      return { html: null, notFound: true };
    }
    if (!res.response.ok || !res.data) {
      throw new MailRequestError(
        res.response.status,
        `Failed to fetch message HTML (${res.response.status}).`,
      );
    }
    recordMailResponseSeq(res.response, queryClient, queryKey, { signal });
    const rawDoc = res.data as unknown as MailMessageHtmlResource;
    prepared = prepareMailHtmlDocument(
      {
        ...rawDoc,
        inline_images: rawDoc.inline_images ?? [],
      },
      { instanceUrl: resolvedInstanceUrl },
    );
  }

  return { html: prepared, notFound: false };
}

export interface UseMailMessageHtmlQueryOptions extends UseMailQueryBaseOptions {
  readonly messageId: string;
  /** Whether the message is confirmed to have an HTML body (gates live/cached query execution). */
  readonly hasHtml: boolean;
  /**
   * Whether the message may have an HTML body before detail loads (gates frame-1
   * `useSeedQueryFromCache` read; defaults to `hasHtml`).
   */
  readonly mayHaveHtml?: boolean;
  /** Whether the User requested remote images (`load_remote=true`). */
  readonly loadRemote?: boolean;
  /** Optional parent IDs for parent-aware `'mail'` fencing on safe-HTML persistence. */
  readonly threadId?: string | null;
  readonly folderId?: string | null;
  readonly accountId?: string | null;
  /** Optional workspace ID included in `seedVersion` for safe-HTML cache seeding. */
  readonly workspaceId?: string;
  /** Optional server capabilities (used for `mail_html_inline_cid`). */
  readonly capabilities?: CapabilitySource;
  /** Optional direct HTTP transport fallback params when `ActiveWorkspace` is `null`. */
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}

export interface UseMailMessageHtmlQueryResult {
  readonly blockedHtmlQuery: UseQueryResult<PreparedMailHtml | null, Error>;
  readonly remoteHtmlQuery: UseQueryResult<PreparedMailHtml | null, Error>;
  readonly activeHtmlQuery: UseQueryResult<PreparedMailHtml | null, Error>;
  readonly preparedHtml: PreparedMailHtml | null;
  readonly effectiveLoadRemote: boolean;
}

export function useMailMessageHtmlQuery(
  options: UseMailMessageHtmlQueryOptions,
): UseMailMessageHtmlQueryResult {
  const {
    messageId,
    hasHtml,
    mayHaveHtml = hasHtml,
    loadRemote = false,
    threadId,
    folderId,
    accountId,
    workspaceId = '',
    capabilities,
    instanceUrl,
    getAccessToken,
    fetchImpl,
  } = options;
  const { apiClient, mailStore, queryClient, explicitOffline, explicitOfflineRef } =
    useResolvedMailQueryContext(options);

  const cleanMessageId = messageId.trim();
  const baseEnabled = (options.enabled ?? true) && Boolean(cleanMessageId);
  const isOnline = useOnlineManagerIsOnline();
  const effectivelyOffline = Boolean(explicitOffline) || !isOnline;
  const effectiveLoadRemote = !effectivelyOffline && Boolean(loadRemote);
  const hasLiveHtmlTransport = Boolean(apiClient) || Boolean(instanceUrl && getAccessToken);
  const supportsInlineCid = useMemo(
    () => hasCapability(capabilities, MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID),
    [capabilities],
  );

  const blockedQueryKey = useMemo(
    () => MAIL_QUERY_KEYS.messageHtml(cleanMessageId, false),
    [cleanMessageId],
  );
  const remoteQueryKey = useMemo(
    () => MAIL_QUERY_KEYS.messageHtml(cleanMessageId, true),
    [cleanMessageId],
  );

  const blockedEnabled =
    baseEnabled && hasHtml && !effectiveLoadRemote && (hasLiveHtmlTransport || Boolean(mailStore));
  const remoteEnabled = baseEnabled && hasHtml && effectiveLoadRemote && hasLiveHtmlTransport;

  // Frame-1 ADR-0034 safe-HTML seed runs even when `effectiveLoadRemote` is true so
  // `blockedHtmlQuery.data` provides an instant fallback until `remoteHtmlQuery` resolves
  // while `blockedHtmlQuery` itself stays disabled.
  useSeedQueryFromCache<PreparedMailHtml | null>({
    enabled: baseEnabled && mayHaveHtml && Boolean(mailStore),
    queryKey: blockedQueryKey,
    queryClient,
    seedVersion: `${getMailStoreSeedVersion(mailStore)}:${workspaceId}`,
    read: async () => (await mailStore!.readSafeHtml(cleanMessageId)) as PreparedMailHtml | null,
  });

  const blockedHtmlQuery = useQuery<PreparedMailHtml | null, Error>(
    {
      queryKey: blockedQueryKey,
      networkMode: 'always',
      refetchOnReconnect: (query) => (query.state.data == null ? 'always' : true),
      enabled: blockedEnabled,
      staleTime: 300_000,
      queryFn: async ({ signal }) => {
        if (!cleanMessageId) {
          return null;
        }
        if (isMailEffectivelyOffline(explicitOfflineRef.current) || !hasLiveHtmlTransport) {
          if (mailStore) {
            const cached = (await mailStore.readSafeHtml(
              cleanMessageId,
            )) as PreparedMailHtml | null;
            return (
              cached ?? queryClient.getQueryData<PreparedMailHtml | null>(blockedQueryKey) ?? null
            );
          }
          return queryClient.getQueryData<PreparedMailHtml | null>(blockedQueryKey) ?? null;
        }

        if (mailStore) {
          const result = await mailStore.fetchMessageHtml({
            messageId: cleanMessageId,
            loadRemote: false,
            signal,
            capabilities,
            ...(threadId !== undefined ? { threadId } : {}),
            ...(folderId !== undefined ? { folderId } : {}),
            ...(accountId !== undefined ? { accountId } : {}),
            backgroundCacheWrite: true,
          });
          if (!result.fromCache) {
            recordMailStoreSeq(queryClient, blockedQueryKey, result.latestSeq, { signal });
          }
          if (result.notFound) {
            return null;
          }
          if (!result.html) {
            throw new Error('Failed to load message HTML');
          }
          return result.html;
        }

        const { html, notFound } = await fetchMailMessageHtmlOnlineOnly({
          messageId: cleanMessageId,
          loadRemote: false,
          supportsInlineCid,
          apiClient,
          instanceUrl,
          getAccessToken,
          fetchImpl,
          queryClient,
          queryKey: blockedQueryKey,
          signal,
        });
        if (notFound) {
          return null;
        }
        if (!html) {
          throw new Error('Failed to load message HTML');
        }
        return html;
      },
    },
    queryClient,
  );

  const remoteHtmlQuery = useQuery<PreparedMailHtml | null, Error>(
    {
      queryKey: remoteQueryKey,
      networkMode: 'always',
      refetchOnReconnect: (query) => (query.state.data == null ? 'always' : true),
      enabled: remoteEnabled,
      staleTime: 60_000,
      queryFn: async ({ signal }) => {
        if (
          !cleanMessageId ||
          isMailEffectivelyOffline(explicitOfflineRef.current) ||
          !hasLiveHtmlTransport
        ) {
          return null;
        }

        if (mailStore) {
          // ADR-0034: strictly NEVER persist `load_remote=true` HTML.
          const result = await mailStore.fetchMessageHtml({
            messageId: cleanMessageId,
            loadRemote: true,
            signal,
            capabilities,
            persist: false,
          });
          if (!result.fromCache) {
            recordMailStoreSeq(queryClient, remoteQueryKey, result.latestSeq, { signal });
          }
          if (result.notFound) {
            return null;
          }
          if (!result.html) {
            throw new Error('Failed to load message HTML with remote images');
          }
          return result.html;
        }

        const { html, notFound } = await fetchMailMessageHtmlOnlineOnly({
          messageId: cleanMessageId,
          loadRemote: true,
          supportsInlineCid,
          apiClient,
          instanceUrl,
          getAccessToken,
          fetchImpl,
          queryClient,
          queryKey: remoteQueryKey,
          signal,
        });
        if (notFound) {
          return null;
        }
        if (!html) {
          throw new Error('Failed to load message HTML with remote images');
        }
        return html;
      },
    },
    queryClient,
  );

  useInvalidateOnOnlineTransition(
    queryClient,
    blockedQueryKey,
    explicitOffline,
    blockedEnabled && hasLiveHtmlTransport,
  );

  const preparedHtml = effectiveLoadRemote
    ? (remoteHtmlQuery.data ?? blockedHtmlQuery.data ?? null)
    : (blockedHtmlQuery.data ?? null);
  const activeHtmlQuery = effectiveLoadRemote ? remoteHtmlQuery : blockedHtmlQuery;

  return {
    blockedHtmlQuery,
    remoteHtmlQuery,
    activeHtmlQuery,
    preparedHtml,
    effectiveLoadRemote,
  };
}
