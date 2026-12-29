import {
  hashKey,
  type InfiniteData,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Download, RefreshCw } from 'lucide-react';
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActionError, SelectField } from '../account/controls';
import { DateTime } from '../account/pagination';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ListEnd, type PagedList } from '../components/ui/list-end';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream } from './events';
import { isRecurringJob, jobName } from './job-names';
import './jobs.css';

type AdminJob = components['schemas']['AdminJob'];
type AdminJobQueueCounts = components['schemas']['AdminJobQueueCounts'];
type AdminJobsPage = components['schemas']['AdminJobsPage'];
type AdminJobUpdatedEvent = components['schemas']['AdminJobUpdatedEvent'];
type StateFilter = 'failed' | 'queued' | 'running' | 'cancelled' | 'succeeded' | 'all';
type QueueFilter = 'all' | 'io' | 'maintenance';
type CountState = 'queued' | 'running' | 'failed';
type ReindexApp = 'all' | 'mail' | 'calendar' | 'contacts' | 'drive' | 'notes' | 'tasks';

const REINDEX_APP_OPTIONS: { value: ReindexApp; label: string }[] = [
  { value: 'all', label: 'All apps' },
  { value: 'mail', label: 'Mail' },
  { value: 'calendar', label: 'Calendar' },
  { value: 'contacts', label: 'Contacts' },
  { value: 'drive', label: 'Drive' },
  { value: 'notes', label: 'Notes' },
  { value: 'tasks', label: 'Tasks' },
];

function reindexAppLabel(app: ReindexApp): string {
  return REINDEX_APP_OPTIONS.find((opt) => opt.value === app)?.label ?? app;
}

const QUEUE_NAMES: Record<string, string> = {
  io: 'File work',
  maintenance: 'Maintenance',
};

/** A queue's plain name; an unknown queue shows its raw name. */
export function queueName(queue: string): string {
  return QUEUE_NAMES[queue] ?? queue;
}

const COUNT_STATES: CountState[] = ['queued', 'running', 'failed'];

const DEFAULT_QUEUES: AdminJobQueueCounts[] = [
  { queue: 'io', queued: 0, running: 0, failed: 0, cancelled: 0, succeeded: 0 },
  { queue: 'maintenance', queued: 0, running: 0, failed: 0, cancelled: 0, succeeded: 0 },
];

function isAdminJob(value: unknown): value is AdminJob {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.kind === 'string' &&
    typeof obj.queue === 'string' &&
    typeof obj.status === 'string' &&
    typeof obj.attempts === 'number' &&
    typeof obj.max_attempts === 'number' &&
    typeof obj.updated_at === 'string'
  );
}

function isAdminJobUpdatedEvent(value: unknown): value is AdminJobUpdatedEvent {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return isAdminJob(obj.job);
}

function jobMatchesFilters(
  job: AdminJob,
  stateFilter: StateFilter,
  queueFilter: QueueFilter,
): boolean {
  if (stateFilter === 'failed' && job.cleared_at) return false;
  if (stateFilter !== 'all' && job.status !== stateFilter) return false;
  if (queueFilter !== 'all' && job.queue !== queueFilter) return false;
  return true;
}

export function applyBulkClearToPages(
  current: InfiniteData<AdminJobsPage> | undefined,
  clearedAt: string | undefined,
  queues: AdminJobQueueCounts[] | null | undefined,
  stateFilter: StateFilter,
): InfiniteData<AdminJobsPage> | undefined {
  if (!current || current.pages.length === 0) return current;
  if (stateFilter === 'failed') {
    const first = current.pages[0];
    if (!first) return current;
    const nextQueues = queues && queues.length > 0 ? queues : first.queues;
    return {
      pageParams: current.pageParams.slice(0, 1),
      pages: [{ ...first, queues: nextQueues, items: [], next_cursor: null, has_more: false }],
    };
  }
  const pages = current.pages.map((page) => {
    const nextQueues = queues && queues.length > 0 ? queues : page.queues;
    if (stateFilter === 'all' && clearedAt) {
      const nextItems = page.items.map((item) =>
        item.status === 'failed' && !item.cleared_at ? { ...item, cleared_at: clearedAt } : item,
      );
      return { ...page, queues: nextQueues, items: nextItems };
    }
    if (nextQueues !== page.queues) {
      return { ...page, queues: nextQueues };
    }
    return page;
  });
  return { ...current, pages };
}

export function applyJobUpdateToPages(
  current: InfiniteData<AdminJobsPage> | undefined,
  job: AdminJob,
  queues: AdminJobQueueCounts[] | null | undefined,
  stateFilter: StateFilter,
  queueFilter: QueueFilter,
): InfiniteData<AdminJobsPage> | undefined {
  if (!current || current.pages.length === 0) return current;
  const matches = jobMatchesFilters(job, stateFilter, queueFilter);

  const pages = current.pages.map((page, index) => {
    const filtered = page.items.filter((item) => item.id !== job.id);
    const nextQueues = queues && queues.length > 0 ? queues : page.queues;
    if (index === 0 && matches) {
      const nextItems = [job, ...filtered].sort((a, b) => {
        if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
        return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
      });
      return { ...page, queues: nextQueues, items: nextItems };
    }
    if (filtered.length !== page.items.length || nextQueues !== page.queues) {
      return { ...page, queues: nextQueues, items: filtered };
    }
    return page;
  });

  return { ...current, pages };
}

export function getNextAdminJobsCursor(page: AdminJobsPage): string | undefined {
  return page.has_more ? (page.next_cursor ?? undefined) : undefined;
}

export function getNextAdminJobsCursorFromData(
  data: InfiniteData<AdminJobsPage> | undefined,
): string | undefined {
  const lastPage = data?.pages.at(-1);
  return lastPage ? getNextAdminJobsCursor(lastPage) : undefined;
}

export function hasPreservedNextPageError(
  isFetchNextPageError: boolean,
  failedCursor: string | undefined,
  nextCursor: string | undefined,
): boolean {
  return isFetchNextPageError || (failedCursor !== undefined && failedCursor === nextCursor);
}

export function buildAdminJobsPagedList(
  query: {
    data: InfiniteData<AdminJobsPage> | undefined;
    hasNextPage: boolean;
    isFetching: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => Promise<unknown>;
  },
  failedCursor: string | undefined,
): PagedList {
  const nextCursor = getNextAdminJobsCursorFromData(query.data);
  return {
    hasNextPage: query.hasNextPage,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: hasPreservedNextPageError(
      query.isFetchNextPageError,
      failedCursor,
      nextCursor,
    ),
    fetchNextPage: query.fetchNextPage,
  };
}

/**
 * Tracks the cursor of a failed `fetchNextPage()` for one infinite query key
 * so unrelated `queryClient.setQueryData` cache writes (which TanStack Query
 * dispatches as `type: "success"`, resetting `isFetchNextPageError` to `false`)
 * do not clear the inline `Try again` state or trigger automatic retries.
 * Each tracker instance starts clean so switching filters and returning clears
 * prior failed-cursor state consistently regardless of intervening SSE writes.
 */
export function createNextPageErrorTracker<TPage>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  getNextPageParam: (page: TPage) => string | undefined,
): {
  subscribe: (listener: () => void) => () => void;
  getFailedCursor: () => string | undefined;
} {
  const queryHash = hashKey(queryKey);
  const getNextCursor = (data: unknown): string | undefined => {
    const pages = (data as InfiniteData<TPage> | undefined)?.pages;
    const lastPage = pages?.at(-1);
    return lastPage ? getNextPageParam(lastPage) : undefined;
  };

  let failedCursor: string | undefined = undefined;
  const listeners = new Set<() => void>();
  let unsubscribeCache: (() => void) | null = null;

  const setFailedCursor = (next: string | undefined) => {
    if (failedCursor === next) return;
    failedCursor = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const handleCacheEvent = (event: QueryCacheNotifyEvent) => {
    if (event.query.queryHash !== queryHash) return;

    if (event.type === 'removed') {
      setFailedCursor(undefined);
      return;
    }

    if (event.type !== 'updated') return;

    const { action, query } = event;
    const direction = query.state.fetchMeta?.fetchMore?.direction;

    if (action.type === 'fetch') {
      if (direction === 'forward') {
        setFailedCursor(undefined);
      }
      return;
    }

    if (action.type === 'error') {
      if (direction === 'forward') {
        setFailedCursor(getNextCursor(query.state.data));
      }
      return;
    }

    if (action.type === 'success') {
      if (!action.manual && direction === 'forward') {
        setFailedCursor(undefined);
        return;
      }
      if (failedCursor !== undefined && getNextCursor(query.state.data) !== failedCursor) {
        setFailedCursor(undefined);
      }
      return;
    }

    if (action.type === 'setState') {
      if (query.state.status === 'error' && direction === 'forward') {
        setFailedCursor(getNextCursor(query.state.data));
      } else if (failedCursor !== undefined && getNextCursor(query.state.data) !== failedCursor) {
        setFailedCursor(undefined);
      }
    }
  };

  return {
    getFailedCursor: () => failedCursor,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (unsubscribeCache === null) {
        if (failedCursor !== undefined) {
          const existing = queryClient.getQueryCache().get(queryHash);
          if (!existing || getNextCursor(existing.state.data) !== failedCursor) {
            failedCursor = undefined;
          }
        }
        unsubscribeCache = queryClient.getQueryCache().subscribe(handleCacheEvent);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribeCache !== null) {
          unsubscribeCache();
          unsubscribeCache = null;
        }
      };
    },
  };
}

function hasLoadedAdminJobsPages(data: unknown): data is InfiniteData<AdminJobsPage> {
  const pages = (data as InfiniteData<AdminJobsPage> | undefined)?.pages;
  return Array.isArray(pages) && pages.length > 0;
}

type AdminJobsReconcileReason = 'frame' | 'stream-open' | 'bulk-clear' | 'reconnect';

const RECONCILE_REASON_PRIORITY: Record<AdminJobsReconcileReason, number> = {
  frame: 0,
  'stream-open': 1,
  'bulk-clear': 2,
  reconnect: 3,
};

const DEFAULT_FRAME_RECONCILE_COOLDOWN_MS = 500;

export interface AdminJobsSSEReconcilerOptions {
  /** Minimum delay before scheduling another follow-up refetch for consecutive SSE frames during fetches. */
  frameReconcileCooldownMs?: number;
}

/**
 * Reconciles Admin SSE `job.updated` frames (and stream opens/reconnects)
 * against cached `['admin', 'jobs', userID, ...]` infinite queries.
 *
 * - Idle queries with loaded pages are patched in-place via `setQueryData`
 *   without invalidation so `#1471` preserved next-page errors stay intact and
 *   steady-state SSE updates trigger zero redundant HTTP requests.
 * - Bulk clears (`cleared_all_failed`) on queries with loaded pages apply the
 *   cleared state immediately and call `invalidateQueries` (cancelling any
 *   in-flight `fetchNextPage` so stale pages cannot resurrect cleared rows).
 * - Queries with no loaded pages yet or with an active/paused fetch when a
 *   stream opens, reconnects, or receives an SSE frame cannot rely solely on
 *   `setQueryData`: patching `undefined` is a no-op, an in-flight fetch can
 *   resolve with a pre-event server snapshot and overwrite a mid-flight patch,
 *   and calling `invalidateQueries` while `data === undefined` reuses the stale
 *   in-flight promise in TanStack Query. Those queries are queued for one
 *   coalesced invalidation once their fetch settles:
 *   - `'reconnect'` refreshes even if the in-flight fetch errors (and recovers
 *     errored initial loads immediately when idle).
 *   - `'frame'` / `'stream-open'` drop on fetch error so failed `fetchNextPage`
 *     (`#1471`) and initial error states are not auto-retried, and consecutive
 *     `'frame'` follow-up refetches are throttled by `frameReconcileCooldownMs`
 *     so steady job traffic returns the query to `idle` instead of starving
 *     infinite scroll.
 */
export function createAdminJobsSSEReconciler(
  queryClient: QueryClient,
  userID: string,
  options: AdminJobsSSEReconcilerOptions = {},
): {
  handleJobUpdated: (parsed: AdminJobUpdatedEvent) => void;
  handleStreamOpened: (reconnected: boolean) => void;
  dispose: () => void;
} {
  const prefixKey = ['admin', 'jobs', userID] as const;
  const frameCooldownMs = options.frameReconcileCooldownMs ?? DEFAULT_FRAME_RECONCILE_COOLDOWN_MS;
  const pendingReconcile = new Map<
    string,
    { queryKey: QueryKey; reason: AdminJobsReconcileReason }
  >();
  const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastReconcileAt = new Map<string, number>();
  let disposed = false;

  const clearCooldownTimer = (queryHash: string) => {
    const timer = cooldownTimers.get(queryHash);
    if (timer !== undefined) {
      clearTimeout(timer);
      cooldownTimers.delete(queryHash);
    }
  };

  const queuePending = (
    queryHash: string,
    queryKey: QueryKey,
    reason: AdminJobsReconcileReason,
  ) => {
    const existing = pendingReconcile.get(queryHash);
    if (
      existing &&
      RECONCILE_REASON_PRIORITY[existing.reason] >= RECONCILE_REASON_PRIORITY[reason]
    ) {
      return;
    }
    pendingReconcile.set(queryHash, { queryKey, reason });
  };

  const runImmediateInvalidate = (queryHash: string, queryKey: QueryKey) => {
    clearCooldownTimer(queryHash);
    lastReconcileAt.set(queryHash, Date.now());
    queueMicrotask(() => {
      if (disposed) return;
      void queryClient.invalidateQueries({ queryKey, exact: true });
    });
  };

  const scheduleSettledInvalidate = (
    queryHash: string,
    queryKey: QueryKey,
    reason: AdminJobsReconcileReason,
  ) => {
    if (reason === 'frame' && frameCooldownMs > 0) {
      const last = lastReconcileAt.get(queryHash);
      if (last !== undefined) {
        const remaining = frameCooldownMs - (Date.now() - last);
        if (remaining > 0) {
          if (!cooldownTimers.has(queryHash)) {
            const timer = setTimeout(() => {
              cooldownTimers.delete(queryHash);
              if (disposed) return;
              const current = queryClient.getQueryCache().get(queryHash);
              if (!current) return;
              if (current.state.fetchStatus !== 'idle') {
                queuePending(queryHash, current.queryKey, 'frame');
                return;
              }
              lastReconcileAt.set(queryHash, Date.now());
              void queryClient.invalidateQueries({ queryKey: current.queryKey, exact: true });
            }, remaining);
            cooldownTimers.set(queryHash, timer);
          }
          return;
        }
      }
    }
    runImmediateInvalidate(queryHash, queryKey);
  };

  const reconcileQuery = (
    query: {
      queryHash: string;
      queryKey: QueryKey;
      state: { data: unknown; fetchStatus: string; status: string };
    },
    reason: AdminJobsReconcileReason,
  ) => {
    if (query.state.fetchStatus !== 'idle') {
      queuePending(query.queryHash, query.queryKey, reason);
      return;
    }
    if (
      (reason === 'frame' || reason === 'stream-open') &&
      query.state.status === 'error' &&
      !hasLoadedAdminJobsPages(query.state.data)
    ) {
      void queryClient.invalidateQueries({
        queryKey: query.queryKey,
        exact: true,
        refetchType: 'none',
      });
      return;
    }
    clearCooldownTimer(query.queryHash);
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
  };

  const unsubscribeCache = queryClient.getQueryCache().subscribe((cacheEvent) => {
    if (disposed) return;
    const { query } = cacheEvent;

    if (cacheEvent.type === 'removed') {
      pendingReconcile.delete(query.queryHash);
      clearCooldownTimer(query.queryHash);
      lastReconcileAt.delete(query.queryHash);
      return;
    }

    const pending = pendingReconcile.get(query.queryHash);
    if (!pending) return;
    if (cacheEvent.type !== 'updated') return;

    const { action } = cacheEvent;
    if (action.type === 'success' && !action.manual) {
      pendingReconcile.delete(query.queryHash);
      scheduleSettledInvalidate(query.queryHash, pending.queryKey, pending.reason);
      return;
    }
    if (action.type === 'error') {
      pendingReconcile.delete(query.queryHash);
      if (pending.reason === 'reconnect') {
        scheduleSettledInvalidate(query.queryHash, pending.queryKey, pending.reason);
      }
      return;
    }
    if (action.type === 'setState' && query.state.fetchStatus === 'idle') {
      pendingReconcile.delete(query.queryHash);
      if (query.state.status !== 'error' || pending.reason === 'reconnect') {
        scheduleSettledInvalidate(query.queryHash, pending.queryKey, pending.reason);
      }
    }
  });

  return {
    handleStreamOpened(reconnected: boolean) {
      if (disposed) return;
      const queries = queryClient.getQueryCache().findAll({ queryKey: prefixKey });
      for (const query of queries) {
        if (reconnected) {
          reconcileQuery(query, 'reconnect');
        } else if (query.state.fetchStatus !== 'idle') {
          // If the initial GET started before the SSE stream registered, events
          // between that GET snapshot and stream registration will not arrive as
          // SSE frames; reconcile once the in-flight GET settles.
          reconcileQuery(query, 'stream-open');
        } else if (hasLoadedAdminJobsPages(query.state.data)) {
          // If the initial GET resolved before the SSE stream finished opening,
          // events between that GET and stream registration could have been missed.
          clearCooldownTimer(query.queryHash);
          lastReconcileAt.set(query.queryHash, Date.now());
          void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
        }
      }
    },

    handleJobUpdated(parsed: AdminJobUpdatedEvent) {
      if (disposed) return;
      const queries = queryClient.getQueryCache().findAll({ queryKey: prefixKey });
      if (parsed.cleared_all_failed) {
        for (const query of queries) {
          const keyState = query.queryKey[3] as StateFilter | undefined;
          if (!keyState) continue;
          if (hasLoadedAdminJobsPages(query.state.data)) {
            pendingReconcile.delete(query.queryHash);
            clearCooldownTimer(query.queryHash);
            queryClient.setQueryData<InfiniteData<AdminJobsPage>>(query.queryKey, (current) =>
              applyBulkClearToPages(current, parsed.cleared_at, parsed.queues, keyState),
            );
            lastReconcileAt.set(query.queryHash, Date.now());
            void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
          } else {
            reconcileQuery(query, 'bulk-clear');
          }
        }
        return;
      }

      for (const query of queries) {
        const keyState = query.queryKey[3] as StateFilter | undefined;
        const keyQueue = query.queryKey[4] as QueueFilter | undefined;
        if (!keyState || !keyQueue) continue;

        const hasPages = hasLoadedAdminJobsPages(query.state.data);
        const isFetchActive = query.state.fetchStatus !== 'idle';

        if (hasPages) {
          queryClient.setQueryData<InfiniteData<AdminJobsPage>>(query.queryKey, (current) =>
            applyJobUpdateToPages(current, parsed.job, parsed.queues, keyState, keyQueue),
          );
        }

        if (!hasPages || isFetchActive) {
          reconcileQuery(query, 'frame');
        }
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      pendingReconcile.clear();
      for (const timer of cooldownTimers.values()) {
        clearTimeout(timer);
      }
      cooldownTimers.clear();
      lastReconcileAt.clear();
      unsubscribeCache();
    },
  };
}

function streamStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Live updates active';
    case 'reconnecting':
      return 'Reconnecting to live updates…';
    case 'closed':
      return 'Live updates paused';
    default:
      return 'Connecting to live updates…';
  }
}

function buildFailedJobsExportURL(format: 'json' | 'csv', check = false): string {
  const params = new URLSearchParams({ format });
  if (check) params.set('check', 'true');
  return `/api/v1/admin/jobs/export?${params.toString()}`;
}

export function AdminJobs({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const [stateFilter, setStateFilter] = useState<StateFilter>('failed');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [streamStatus, setStreamStatus] = useState<ConnectionStatus>('connecting');
  const [pendingJobs, setPendingJobs] = useState<Record<string, 'retry' | 'cancel' | 'clear'>>({});
  const [clearingAll, setClearingAll] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'json' | 'csv' | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const [reindexApp, setReindexApp] = useState<ReindexApp>('all');
  const listRef = useRef<HTMLElement>(null);
  const [reindexing, setReindexing] = useState(false);
  const [reindexError, setReindexError] = useState<Error | null>(null);
  const reindexKeyRef = useRef<string | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const lastStatusRef = useRef('');

  useEffect(() => () => exportRequest.current?.abort(), []);

  const announceStatus = useCallback((message: string) => {
    let next = message;
    if (next === lastStatusRef.current) next += '\u00A0';
    lastStatusRef.current = next;
    setStatusMessage(next);
  }, []);

  const queryKey = useMemo(
    () => ['admin', 'jobs', userID, stateFilter, queueFilter] as const,
    [userID, stateFilter, queueFilter],
  );

  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/admin/jobs', {
          signal,
          params: {
            query: {
              status: stateFilter === 'all' ? undefined : stateFilter,
              queue: queueFilter === 'all' ? undefined : queueFilter,
              cursor: pageParam,
            },
          },
        }),
      ),
    getNextPageParam: getNextAdminJobsCursor,
  });

  const nextPageErrorTracker = useMemo(
    () => createNextPageErrorTracker(queryClient, queryKey, getNextAdminJobsCursor),
    [queryClient, queryKey],
  );
  const failedNextPageCursor = useSyncExternalStore(
    nextPageErrorTracker.subscribe,
    nextPageErrorTracker.getFailedCursor,
    nextPageErrorTracker.getFailedCursor,
  );
  const {
    data: jobsData,
    hasNextPage: jobsHasNextPage,
    isFetching: jobsIsFetching,
    isFetchingNextPage: jobsIsFetchingNextPage,
    isFetchNextPageError: jobsIsFetchNextPageError,
    fetchNextPage: fetchNextJobsPage,
  } = query;
  const pagedList = useMemo<PagedList>(
    () =>
      buildAdminJobsPagedList(
        {
          data: jobsData,
          hasNextPage: jobsHasNextPage,
          isFetching: jobsIsFetching,
          isFetchingNextPage: jobsIsFetchingNextPage,
          isFetchNextPageError: jobsIsFetchNextPageError,
          fetchNextPage: fetchNextJobsPage,
        },
        failedNextPageCursor,
      ),
    [
      jobsData,
      jobsHasNextPage,
      jobsIsFetching,
      jobsIsFetchingNextPage,
      jobsIsFetchNextPageError,
      fetchNextJobsPage,
      failedNextPageCursor,
    ],
  );

  useEffect(() => {
    const reconciler = createAdminJobsSSEReconciler(queryClient, userID);
    const stop = startAdminEventStream({
      status(next) {
        setStreamStatus(next);
      },
      opened(reconnected) {
        reconciler.handleStreamOpened(reconnected);
      },
      event(ev) {
        if (ev.event !== 'job.updated' || !ev.data) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!isAdminJobUpdatedEvent(parsed)) return;
        reconciler.handleJobUpdated(parsed);
      },
      ended() {
        setStreamStatus('closed');
      },
    });
    return () => {
      stop();
      reconciler.dispose();
    };
  }, [queryClient, userID]);

  const queues = useMemo<AdminJobQueueCounts[]>(() => {
    const fromQuery = query.data?.pages[0]?.queues;
    if (fromQuery && fromQuery.length > 0) return fromQuery;
    return DEFAULT_QUEUES;
  }, [query.data]);

  const items = useMemo<AdminJob[]>(() => {
    const pages = query.data?.pages ?? [];
    const seen = new Set<string>();
    const merged: AdminJob[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [query.data]);

  const queueOptions = useMemo(() => queues.map((q) => q.queue), [queues]);
  const totalFailed = useMemo(() => queues.reduce((sum, q) => sum + q.failed, 0), [queues]);

  /** A count opens the jobs it counts; choosing the same count again shows every job. */
  function showCount(queue: string, state: CountState) {
    const selected = queueFilter === queue && stateFilter === state;
    setQueueFilter(selected ? 'all' : (queue as QueueFilter));
    setStateFilter(selected ? 'all' : state);
    listRef.current?.scrollIntoView({ block: 'nearest' });
  }

  async function retryJob(job: AdminJob) {
    if (pendingJobs[job.id] || clearingAll) return;
    setActionError(null);
    setPendingJobs((prev) => ({ ...prev, [job.id]: 'retry' }));
    const idempotencyKey = crypto.randomUUID();
    try {
      const updated = requireData(
        await apiClient.POST('/api/v1/admin/jobs/{id}/retry', {
          params: {
            path: { id: job.id },
            header: { 'Idempotency-Key': idempotencyKey },
          },
        }),
      );
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, stateFilter, queueFilter],
        (current) => applyJobUpdateToPages(current, updated, undefined, stateFilter, queueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(`Queued ${jobName(job.kind)} (${job.id}) for retry.`);
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error('Could not retry the job.'));
    } finally {
      setPendingJobs((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function cancelJob(job: AdminJob) {
    if (pendingJobs[job.id]) return;
    setActionError(null);
    setPendingJobs((prev) => ({ ...prev, [job.id]: 'cancel' }));
    try {
      const updated = requireData(
        await apiClient.POST('/api/v1/admin/jobs/{id}/cancel', {
          params: {
            path: { id: job.id },
          },
        }),
      );
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, stateFilter, queueFilter],
        (current) => applyJobUpdateToPages(current, updated, undefined, stateFilter, queueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(
        updated.status === 'cancelled'
          ? `Cancelled ${jobName(job.kind)} (${job.id}).`
          : `Requested cancellation for ${jobName(job.kind)} (${job.id}).`,
      );
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error('Could not cancel the job.'));
    } finally {
      setPendingJobs((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function clearJob(job: AdminJob) {
    if (pendingJobs[job.id] || clearingAll) return;
    setActionError(null);
    setPendingJobs((prev) => ({ ...prev, [job.id]: 'clear' }));
    try {
      const cleared = requireData(
        await apiClient.POST('/api/v1/admin/jobs/{id}/clear', {
          params: {
            path: { id: job.id },
          },
        }),
      );
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, stateFilter, queueFilter],
        (current) => applyJobUpdateToPages(current, cleared, undefined, stateFilter, queueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(`Cleared ${jobName(job.kind)} (${job.id}).`);
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error('Could not clear the job.'));
    } finally {
      setPendingJobs((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function clearAllFailedJobs() {
    if (clearingAll) return;
    setActionError(null);
    setClearingAll(true);
    try {
      const result = requireData(await apiClient.POST('/api/v1/admin/jobs/clear-failed'));
      for (const [key] of queryClient.getQueriesData<InfiniteData<AdminJobsPage>>({
        queryKey: ['admin', 'jobs', userID],
      })) {
        const keyState = key[3] as StateFilter | undefined;
        if (!keyState) continue;
        queryClient.setQueryData<InfiniteData<AdminJobsPage>>(key, (current) =>
          applyBulkClearToPages(current, result.cleared_at, result.queues, keyState),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(
        result.cleared_count === 0
          ? 'No failed jobs left to clear.'
          : `Cleared ${result.cleared_count} failed ${result.cleared_count === 1 ? 'job' : 'jobs'}.`,
      );
    } finally {
      setClearingAll(false);
    }
  }

  async function exportFailedJobs(format: 'json' | 'csv') {
    if (exportRequest.current || clearingAll) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportingFormat(format);
    setActionError(null);
    try {
      const response = await fetch(buildFailedJobsExportURL(format, true), {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) {
        checkResponse({ response, error: await response.json().catch(() => undefined) });
      }
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error('Unexpected export check response');
      }
      controller.signal.throwIfAborted();

      // Hand the transfer to the browser so large exports stream straight to disk.
      const link = document.createElement('a');
      link.href = buildFailedJobsExportURL(format);
      link.download = `outpost-failed-jobs.${format}`;
      link.click();
      announceStatus(`Started failed jobs export as ${format.toUpperCase()}.`);
    } catch (error) {
      if (!controller.signal.aborted) {
        setActionError(
          error instanceof APIError
            ? error
            : new Error('Could not start the failed jobs export. Try again.'),
        );
      }
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        setExportingFormat(null);
      }
    }
  }

  async function rebuildSearchIndex(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reindexing) return;
    setReindexError(null);
    setReindexing(true);
    const chosenApp = reindexApp;
    const idempotencyKey = (reindexKeyRef.current ??= crypto.randomUUID());
    try {
      const queued = requireData(
        await apiClient.POST('/api/v1/admin/jobs/search-reindex', {
          params: {
            header: { 'Idempotency-Key': idempotencyKey },
          },
          body: {
            pillar: chosenApp,
          },
        }),
      );
      reindexKeyRef.current = null;
      const nextStateFilter: StateFilter =
        stateFilter === 'failed' || stateFilter === 'cancelled' ? 'all' : stateFilter;
      const nextQueueFilter: QueueFilter = queueFilter === 'io' ? 'all' : queueFilter;
      if (nextStateFilter !== stateFilter) setStateFilter(nextStateFilter);
      if (nextQueueFilter !== queueFilter) setQueueFilter(nextQueueFilter);
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, nextStateFilter, nextQueueFilter],
        (current) =>
          applyJobUpdateToPages(current, queued, undefined, nextStateFilter, nextQueueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(`Queued a search rebuild for ${reindexAppLabel(chosenApp)}.`);
    } catch (error) {
      if (error instanceof APIError && error.status >= 400 && error.status < 500) {
        reindexKeyRef.current = null;
      }
      setReindexError(
        error instanceof Error ? error : new Error('Could not queue the search rebuild.'),
      );
    } finally {
      setReindexing(false);
    }
  }

  return (
    <div className="admin-jobs" data-testid="admin-jobs">
      <section className="admin-jobs-panel" aria-labelledby="jobs-queues-title">
        <div className="admin-jobs-header">
          <div className="admin-jobs-heading">
            <h2 id="jobs-queues-title">Background jobs</h2>
          </div>
          <span className="admin-jobs-stream-status" data-status={streamStatus}>
            {streamStatusLabel(streamStatus)}
          </span>
        </div>

        <p className="muted">
          Work Outpost does in the background. Choose a count to see those jobs. What a job contains
          is never shown.
        </p>

        <div className="admin-jobs-queues" data-testid="admin-jobs-queues">
          {queues.map((summary) => (
            <article
              key={summary.queue}
              className="admin-jobs-queue-card"
              aria-labelledby={`jobs-queue-${summary.queue}`}
            >
              <h3 id={`jobs-queue-${summary.queue}`} className="admin-jobs-queue-name">
                {queueName(summary.queue)}
                {queueName(summary.queue) !== summary.queue && (
                  <small className="admin-jobs-queue-code">{summary.queue}</small>
                )}
              </h3>
              <div className="admin-jobs-queue-counts">
                {COUNT_STATES.map((state) => {
                  const count = summary[state];
                  return (
                    <button
                      key={state}
                      type="button"
                      className="admin-jobs-count"
                      data-state={state}
                      data-alert={state === 'failed' && count > 0 ? 'true' : undefined}
                      aria-pressed={queueFilter === summary.queue && stateFilter === state}
                      aria-label={`${count} ${state} in ${queueName(summary.queue)}`}
                      onClick={() => showCount(summary.queue, state)}
                    >
                      <span className="admin-jobs-count-value">{count}</span>
                      <span className="admin-jobs-count-label">
                        {state}
                        <ChevronRight size={12} aria-hidden="true" />
                      </span>
                    </button>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      </section>

      <section
        className="admin-jobs-panel"
        aria-labelledby="jobs-reindex-title"
        data-testid="admin-jobs-reindex"
      >
        <div className="admin-jobs-header">
          <h2 id="jobs-reindex-title">Search</h2>
        </div>

        <p className="muted">
          Rebuild search from what is already stored. Files and messages are not changed.
        </p>

        <form
          className="admin-jobs-reindex-form"
          aria-labelledby="jobs-reindex-title"
          onSubmit={(event) => void rebuildSearchIndex(event)}
        >
          <SelectField
            label="App"
            name="reindex_app"
            value={reindexApp}
            disabled={reindexing}
            onChange={(event) => {
              reindexKeyRef.current = null;
              setReindexApp(event.currentTarget.value as ReindexApp);
            }}
          >
            {REINDEX_APP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </SelectField>
          <button
            type="submit"
            className="secondary-button admin-jobs-reindex-button"
            disabled={reindexing}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {reindexing ? 'Queuing…' : 'Rebuild search'}
          </button>
        </form>

        <ActionError error={reindexError} />
      </section>

      <section
        ref={listRef}
        className="admin-jobs-panel"
        aria-labelledby="jobs-list-title"
        data-testid="admin-jobs-list"
      >
        <div className="admin-jobs-header">
          <h2 id="jobs-list-title">Jobs</h2>
          <span className="muted">Updates as jobs change</span>
        </div>

        <div className="admin-jobs-toolbar">
          <search aria-label="Filter jobs">
            <div className="admin-jobs-filters">
              <SelectField
                label="State"
                name="job_state"
                value={stateFilter}
                onChange={(event) => setStateFilter(event.currentTarget.value as StateFilter)}
              >
                <option value="all">All states</option>
                <option value="queued">Queued</option>
                <option value="running">Running</option>
                <option value="failed">Failed</option>
                <option value="cancelled">Cancelled</option>
                <option value="succeeded">Succeeded</option>
              </SelectField>
              <SelectField
                label="Queue"
                name="job_queue"
                value={queueFilter}
                onChange={(event) => setQueueFilter(event.currentTarget.value as QueueFilter)}
              >
                <option value="all">All queues</option>
                {queueOptions.map((queue) => (
                  <option key={queue} value={queue}>
                    {queueName(queue)}
                  </option>
                ))}
              </SelectField>
            </div>
          </search>
          {totalFailed > 0 && (
            <div className="admin-jobs-bulk-actions">
              <Menu
                side="bottom"
                align="end"
                label="Export failed jobs"
                trigger={
                  <MenuTrigger
                    className="secondary-button admin-jobs-export-button"
                    disabled={exportingFormat !== null || clearingAll}
                  >
                    <Download size={14} aria-hidden="true" />
                    {exportingFormat
                      ? `Exporting ${exportingFormat.toUpperCase()}…`
                      : 'Export failed'}
                    <ChevronDown size={14} aria-hidden="true" />
                  </MenuTrigger>
                }
              >
                <MenuItem className="menu-item" onClick={() => void exportFailedJobs('json')}>
                  Export as JSON
                </MenuItem>
                <MenuItem className="menu-item" onClick={() => void exportFailedJobs('csv')}>
                  Export as CSV
                </MenuItem>
              </Menu>
              <button
                type="button"
                className="secondary-button"
                disabled={clearingAll || exportingFormat !== null}
                onClick={() => setConfirmClearAll(true)}
              >
                {clearingAll ? 'Clearing…' : 'Clear all failed'}
              </button>
            </div>
          )}
        </div>

        {!query.isFetchNextPageError && <ActionError error={query.error} />}
        <ActionError error={actionError} />
        {!query.isFetchNextPageError && query.error && items.length === 0 && (
          <div>
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
              Retry loading
            </button>
          </div>
        )}

        <div className="admin-jobs-table-wrap" role="region" aria-labelledby="jobs-list-title">
          <table className="admin-jobs-table">
            <caption>Background jobs matching the selected state and queue</caption>
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">Queue</th>
                <th scope="col">State</th>
                <th scope="col">Attempts</th>
                <th scope="col">Updated</th>
                <th scope="col">What went wrong</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {query.isPending ? (
                <tr>
                  <td colSpan={7} className="muted">
                    Loading jobs…
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    No jobs match the selected filters.
                  </td>
                </tr>
              ) : (
                items.map((job) => {
                  const pending = pendingJobs[job.id];
                  const cleared = Boolean(job.cleared_at);
                  const cancelling = job.status === 'running' && job.cancel_requested;
                  const canRetry = job.status === 'failed' && !cleared;
                  const canClear = job.status === 'failed' && !cleared;
                  const canCancel =
                    (job.status === 'queued' || job.status === 'running') &&
                    !isRecurringJob(job.kind);
                  const badgeState = cleared ? 'cleared' : cancelling ? 'cancelling' : job.status;
                  const name = jobName(job.kind);
                  return (
                    <tr key={job.id}>
                      <th scope="row">
                        <span className="admin-jobs-kind">{name}</span>
                        {name !== job.kind && (
                          <code className="admin-jobs-kind-code">{job.kind}</code>
                        )}
                      </th>
                      <td data-label="Queue">{queueName(job.queue)}</td>
                      <td data-label="State">
                        <span className="admin-jobs-badge" data-state={badgeState}>
                          {badgeState}
                        </span>
                      </td>
                      <td data-label="Attempts">
                        {job.attempts} / {job.max_attempts}
                      </td>
                      <td data-label="Updated" className="admin-jobs-times">
                        <DateTime value={job.updated_at} />
                        {job.status === 'queued' && (
                          <span className="admin-jobs-run-at">
                            Runs <DateTime value={job.run_at} />
                          </span>
                        )}
                        {job.cleared_at && (
                          <span className="admin-jobs-run-at">
                            Cleared <DateTime value={job.cleared_at} />
                          </span>
                        )}
                      </td>
                      <td
                        data-label="What went wrong"
                        className="admin-jobs-summary"
                        data-empty={job.error_summary ? undefined : ''}
                      >
                        {job.error_summary || '—'}
                      </td>
                      <td
                        data-label="Actions"
                        data-empty={canRetry || canClear || canCancel ? undefined : ''}
                      >
                        <div className="admin-jobs-row-actions">
                          {canRetry && (
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={pending !== undefined || clearingAll}
                              aria-label={`Retry ${name} ${job.id}`}
                              onClick={() => void retryJob(job)}
                            >
                              {pending === 'retry' ? 'Retrying…' : 'Retry'}
                            </button>
                          )}
                          {canClear && (
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={pending !== undefined || clearingAll}
                              aria-label={`Clear ${name} ${job.id}`}
                              onClick={() => void clearJob(job)}
                            >
                              {pending === 'clear' ? 'Clearing…' : 'Clear'}
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={pending !== undefined || cancelling}
                              aria-label={`Cancel ${name} ${job.id}`}
                              onClick={() => void cancelJob(job)}
                            >
                              {cancelling || pending === 'cancel' ? 'Cancelling…' : 'Cancel'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="admin-jobs-footer">
          <span>
            {query.isPending
              ? 'Loading…'
              : `Showing ${items.length} ${items.length === 1 ? 'job' : 'jobs'}`}
          </span>
          {!query.isPending && (
            <ListEnd
              list={pagedList}
              loading="Loading more jobs…"
              error="Could not load more jobs."
              compact
              testID="admin-jobs-list-end"
            />
          )}
        </div>

        <p role="status" className={statusMessage ? 'muted' : 'sr-only'}>
          {statusMessage}
        </p>
      </section>

      {confirmClearAll && (
        <ConfirmDialog
          title={`Clear all ${totalFailed} failed ${totalFailed === 1 ? 'job' : 'jobs'}?`}
          message="Cleared jobs leave the Failed view and count, and can no longer be retried."
          confirmLabel="Clear all failed"
          destructive
          onConfirm={clearAllFailedJobs}
          close={() => setConfirmClearAll(false)}
          testID="admin-jobs-clear-all-dialog"
        />
      )}
    </div>
  );
}
