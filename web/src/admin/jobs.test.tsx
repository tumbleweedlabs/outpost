import {
  InfiniteQueryObserver,
  QueryClient,
  onlineManager,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../api/schema';
import { ListEnd, shouldFetchNextPage, type PagedList } from '../components/ui/list-end';
import {
  applyBulkClearToPages,
  applyJobUpdateToPages,
  buildAdminJobsPagedList,
  createAdminJobsSSEReconciler,
  createNextPageErrorTracker,
  getNextAdminJobsCursor,
} from './jobs';

type AdminJob = components['schemas']['AdminJob'];
type AdminJobQueueCounts = components['schemas']['AdminJobQueueCounts'];
type AdminJobsPage = components['schemas']['AdminJobsPage'];

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function makeQueues(
  overrides: Partial<Record<'io' | 'maintenance', Partial<AdminJobQueueCounts>>> = {},
): AdminJobQueueCounts[] {
  return [
    {
      queue: 'io',
      queued: 0,
      running: 0,
      failed: 105,
      cancelled: 0,
      succeeded: 0,
      ...overrides.io,
    },
    {
      queue: 'maintenance',
      queued: 0,
      running: 0,
      failed: 0,
      cancelled: 0,
      succeeded: 1,
      ...overrides.maintenance,
    },
  ];
}

function makeJob(id: string, overrides: Partial<AdminJob> = {}): AdminJob {
  return {
    id,
    kind: 'mail.sync',
    queue: 'io',
    status: 'failed',
    attempts: 5,
    max_attempts: 5,
    run_at: '2026-01-01T12:00:00.000Z',
    created_at: '2026-01-01T12:00:00.000Z',
    updated_at: '2026-01-01T12:00:00.000Z',
    error_summary: 'connection timed out',
    cancel_requested: false,
    ...overrides,
  };
}

function makePage(
  items: AdminJob[],
  nextCursor: string | null,
  queues: AdminJobQueueCounts[] = makeQueues(),
): AdminJobsPage {
  return {
    items,
    queues,
    has_more: nextCursor !== null,
    next_cursor: nextCursor,
  };
}

function toPagedList(
  observer: InfiniteQueryObserver<
    AdminJobsPage,
    Error,
    InfiniteData<AdminJobsPage>,
    QueryKey,
    string | undefined
  >,
  failedCursor: string | undefined,
): PagedList {
  return buildAdminJobsPagedList(observer.getCurrentResult(), failedCursor);
}

describe('AdminJobs next-page error preservation across SSE setQueryData writes', () => {
  it('preserves the failed cursor and Try again state across unrelated and matching SSE updates, and recovers on Try again', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let failPage3 = true;
    const requestedCursors: Array<string | undefined> = [];

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async ({ pageParam }) => {
        requestedCursors.push(pageParam);
        if (pageParam === undefined) {
          return makePage([makeJob('job-1')], 'cursor-2');
        }
        if (pageParam === 'cursor-2') {
          return makePage([makeJob('job-2')], 'cursor-3');
        }
        if (pageParam === 'cursor-3') {
          if (failPage3) throw new Error('Internal Server Error');
          return makePage([makeJob('job-3')], null);
        }
        throw new Error(`unexpected cursor: ${pageParam}`);
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const tracker = createNextPageErrorTracker(queryClient, queryKey, getNextAdminJobsCursor);
    const trackerNotifications = vi.fn();
    cleanups.push(tracker.subscribe(trackerNotifications));
    cleanups.push(observer.subscribe(() => {}));

    // Load page 1 and page 2, then fail on page 3.
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();

    expect(requestedCursors).toEqual([undefined, 'cursor-2', 'cursor-3']);
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(true);
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(trackerNotifications).toHaveBeenCalledTimes(1);

    // Simulate an unrelated background maintenance.* SSE job.updated cache write.
    const updatedQueues = makeQueues({ maintenance: { succeeded: 2 } });
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(queryKey, (current) =>
      applyJobUpdateToPages(
        current,
        makeJob('job-maint-1', {
          kind: 'maintenance.cleanup',
          queue: 'maintenance',
          status: 'succeeded',
        }),
        updatedQueues,
        'failed',
        'all',
      ),
    );

    // TanStack Query's setQueryData dispatches type:"success" and clears raw isFetchNextPageError,
    // while our tracker keeps the failed cursor so ListEnd stays in Try again without auto-retrying.
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(false);
    expect(observer.getCurrentResult().data?.pages[0]?.queues[1]?.succeeded).toBe(2);
    expect(tracker.getFailedCursor()).toBe('cursor-3');

    const listAfterMaintenanceSSE = toPagedList(observer, tracker.getFailedCursor());
    expect(listAfterMaintenanceSSE.isFetchNextPageError).toBe(true);
    expect(shouldFetchNextPage(true, listAfterMaintenanceSSE)).toBe(false);

    const errorHtml = renderToStaticMarkup(
      <ListEnd
        list={listAfterMaintenanceSSE}
        loading="Loading more jobs…"
        error="Could not load more jobs."
        compact
        testID="admin-jobs-list-end"
      />,
    );
    expect(errorHtml).toContain('Could not load more jobs.');
    expect(errorHtml).toContain('>Try again</button>');

    // A matching failed job arriving via SSE updates page 1 but still preserves the page-3 error.
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(queryKey, (current) =>
      applyJobUpdateToPages(
        current,
        makeJob('job-new-failed', { updated_at: '2026-01-01T12:05:00.000Z' }),
        makeQueues({ io: { failed: 106 }, maintenance: { succeeded: 2 } }),
        'failed',
        'all',
      ),
    );
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.id).toBe('job-new-failed');
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, tracker.getFailedCursor()))).toBe(false);
    expect(requestedCursors).toEqual([undefined, 'cursor-2', 'cursor-3']);

    // Explicitly clicking Try again when page 3 still fails re-records cursor-3 and stays preserved across SSE.
    await observer.fetchNextPage();
    expect(requestedCursors).toEqual([undefined, 'cursor-2', 'cursor-3', 'cursor-3']);
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(queryKey, (current) =>
      applyJobUpdateToPages(
        current,
        makeJob('job-maint-2', {
          kind: 'maintenance.cleanup',
          queue: 'maintenance',
          status: 'succeeded',
        }),
        makeQueues({ maintenance: { succeeded: 3 } }),
        'failed',
        'all',
      ),
    );
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(false);
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, tracker.getFailedCursor()))).toBe(false);

    // Explicitly clicking Try again once page 3 succeeds clears the error and loads the remaining page.
    failPage3 = false;
    await observer.fetchNextPage();
    expect(requestedCursors).toEqual([undefined, 'cursor-2', 'cursor-3', 'cursor-3', 'cursor-3']);
    expect(tracker.getFailedCursor()).toBeUndefined();

    const recoveredList = toPagedList(observer, tracker.getFailedCursor());
    expect(recoveredList.isFetchNextPageError).toBe(false);
    expect(recoveredList.hasNextPage).toBe(false);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    const recoveredHtml = renderToStaticMarkup(
      <ListEnd
        list={recoveredList}
        loading="Loading more jobs…"
        error="Could not load more jobs."
        compact
        testID="admin-jobs-list-end"
      />,
    );
    expect(recoveredHtml).toBe(
      '<div class="list-end" data-compact="true" data-testid="admin-jobs-list-end"></div>',
    );
  });

  it('clears the preserved error on filter change, bulk clear, or refetch cursor change while preserving across same-cursor refetches', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const failedKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let page2NextCursor: string | null = 'cursor-3';

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey: failedKey,
      initialPageParam: undefined,
      queryFn: async ({ pageParam }) => {
        if (pageParam === undefined) {
          return makePage([makeJob('job-1')], 'cursor-2');
        }
        if (pageParam === 'cursor-2') {
          return makePage([makeJob('job-2')], page2NextCursor);
        }
        throw new Error('page 3 failed');
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const failedTracker = createNextPageErrorTracker(
      queryClient,
      failedKey,
      getNextAdminJobsCursor,
    );
    cleanups.push(failedTracker.subscribe(() => {}));
    cleanups.push(observer.subscribe(() => {}));

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(failedTracker.getFailedCursor()).toBe('cursor-3');

    // Switching to another filter and returning to the original filter starts
    // with a fresh tracker that clears the old failed cursor consistently.
    const runningTracker = createNextPageErrorTracker(
      queryClient,
      ['admin', 'jobs', 'admin-1', 'running', 'all'],
      getNextAdminJobsCursor,
    );
    cleanups.push(runningTracker.subscribe(() => {}));
    expect(runningTracker.getFailedCursor()).toBeUndefined();

    const returnedFailedTracker = createNextPageErrorTracker(
      queryClient,
      failedKey,
      getNextAdminJobsCursor,
    );
    cleanups.push(returnedFailedTracker.subscribe(() => {}));
    expect(returnedFailedTracker.getFailedCursor()).toBeUndefined();

    // A background/window-focus refetch where page 2 still ends at cursor-3 keeps the error preserved.
    await observer.refetch();
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(false);
    expect(failedTracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, failedTracker.getFailedCursor()))).toBe(
      false,
    );

    // If a refetch advances or drops the last page's next cursor, the stale failed cursor clears.
    page2NextCursor = 'cursor-3-shifted';
    await observer.refetch();
    expect(failedTracker.getFailedCursor()).toBeUndefined();
    expect(shouldFetchNextPage(true, toPagedList(observer, failedTracker.getFailedCursor()))).toBe(
      true,
    );

    // Fail on the new cursor, then verify bulk clear clears the preserved error immediately.
    await observer.fetchNextPage();
    expect(failedTracker.getFailedCursor()).toBe('cursor-3-shifted');

    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(failedKey, (current) =>
      applyBulkClearToPages(
        current,
        '2026-01-01T13:00:00.000Z',
        makeQueues({ io: { failed: 0 } }),
        'failed',
      ),
    );
    expect(failedTracker.getFailedCursor()).toBeUndefined();
    expect(toPagedList(observer, failedTracker.getFailedCursor()).isFetchNextPageError).toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 1000, interval: 1 });
}

describe('AdminJobs SSE reconciliation across initial fetch and in-flight refetches', () => {
  it('reconciles coalesced SSE job.updated events that arrive while the initial fetch is still in flight', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    const failedJob1 = makeJob('job-failed-1', { updated_at: '2026-01-01T12:01:00.000Z' });
    const failedJob2 = makeJob('job-failed-2', { updated_at: '2026-01-01T12:02:00.000Z' });
    const firstFetch = deferred<AdminJobsPage>();
    let fetchCount = 0;

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return firstFetch.promise;
        }
        return makePage([failedJob2, failedJob1], null, makeQueues({ io: { failed: 2 } }));
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    // Initial GET /api/v1/admin/jobs is in flight (data === undefined).
    expect(fetchCount).toBe(1);
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');

    // Stream opens normally while initial fetch is in flight: should not double-fetch yet.
    reconciler.handleStreamOpened(false);
    await Promise.resolve();
    expect(fetchCount).toBe(1);

    // Two SSE job.updated frames arrive before the initial fetch settles.
    reconciler.handleJobUpdated({
      job: failedJob1,
      queues: makeQueues({ io: { failed: 1 } }),
    });
    reconciler.handleJobUpdated({
      job: failedJob2,
      queues: makeQueues({ io: { failed: 2 } }),
    });
    expect(fetchCount).toBe(1);

    // Stale initial GET (captured before the failures) resolves with 0 failed jobs.
    firstFetch.resolve(makePage([], null, makeQueues({ io: { failed: 0 } })));

    // Reconciler coalesces both missed SSE frames into exactly one follow-up fetch
    // once the initial fetch settles, bringing the page to 2 failed jobs.
    await waitForCondition(() => {
      expect(fetchCount).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(2);
    });
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-failed-2',
      'job-failed-1',
    ]);

    // Subsequent SSE updates when idle patch in place with zero extra fetches.
    const failedJob3 = makeJob('job-failed-3', { updated_at: '2026-01-01T12:03:00.000Z' });
    reconciler.handleJobUpdated({
      job: failedJob3,
      queues: makeQueues({ io: { failed: 3 } }),
    });
    await Promise.resolve();
    expect(fetchCount).toBe(2);
    expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(3);
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-failed-3',
      'job-failed-2',
      'job-failed-1',
    ]);
  });

  it('reconciles SSE job.updated arriving when initial data is missing and idle, and when a stale refetch overwrites a mid-flight patch', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    const job1 = makeJob('job-1', { updated_at: '2026-01-01T12:01:00.000Z' });
    const job2 = makeJob('job-2', { updated_at: '2026-01-01T12:02:00.000Z' });
    let fetchCount = 0;
    const staleRefetch = deferred<AdminJobsPage>();

    const queryFn = async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return makePage([job1], null, makeQueues({ io: { failed: 1 } }));
      }
      if (fetchCount === 2) {
        return staleRefetch.promise;
      }
      return makePage([job2, job1], null, makeQueues({ io: { failed: 2 } }));
    };

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      enabled: false,
      initialPageParam: undefined,
      queryFn,
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    // Query exists in cache with no data and idle (pending): SSE marks it invalidated.
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    reconciler.handleJobUpdated({
      job: job1,
      queues: makeQueues({ io: { failed: 1 } }),
    });
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);

    // Re-enable and load page 1.
    observer.setOptions({
      queryKey,
      enabled: true,
      initialPageParam: undefined,
      queryFn,
      getNextPageParam: getNextAdminJobsCursor,
    });
    await waitForCondition(() => {
      expect(fetchCount).toBe(1);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
        'job-1',
      ]);
    });

    // Start a background refetch (e.g. window focus) that holds a pre-event snapshot.
    const refetchPromise = observer.refetch();
    expect(fetchCount).toBe(2);
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');

    // While that refetch is in flight, job-2 arrives over SSE and patches the UI immediately.
    reconciler.handleJobUpdated({
      job: job2,
      queues: makeQueues({ io: { failed: 2 } }),
    });
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-2',
      'job-1',
    ]);

    // The in-flight refetch finishes with stale pre-job-2 data, overwriting cache briefly;
    // the reconciler immediately schedules one follow-up fetch that restores job-2.
    staleRefetch.resolve(makePage([job1], null, makeQueues({ io: { failed: 1 } })));
    await refetchPromise;

    await waitForCondition(() => {
      expect(fetchCount).toBe(3);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(2);
    });
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-2',
      'job-1',
    ]);
  });

  it('reconciles cleared_all_failed and stream open/reconnect races without breaking preserved #1471 next-page errors', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    const initialFetch = deferred<AdminJobsPage>();
    const page3Attempt2 = deferred<AdminJobsPage>();
    let page1Fetches = 0;
    let page3Fetches = 0;

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async ({ pageParam }) => {
        if (pageParam === undefined) {
          page1Fetches += 1;
          if (page1Fetches === 1) return initialFetch.promise;
          return makePage([makeJob('job-1')], 'cursor-2');
        }
        if (pageParam === 'cursor-2') {
          return makePage([makeJob('job-2')], 'cursor-3');
        }
        if (pageParam === 'cursor-3') {
          page3Fetches += 1;
          if (page3Fetches === 1) throw new Error('Internal Server Error');
          return page3Attempt2.promise;
        }
        throw new Error(`unexpected cursor: ${pageParam}`);
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const tracker = createNextPageErrorTracker(queryClient, queryKey, getNextAdminJobsCursor);
    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(tracker.subscribe(() => {}));
    cleanups.push(observer.subscribe(() => {}));

    // Bulk clear arriving during an in-flight initial fetch waits for settle then reconciles.
    reconciler.handleJobUpdated({
      job: makeJob('job-cleared', { cleared_at: '2026-01-01T12:05:00.000Z' }),
      cleared_all_failed: true,
      cleared_count: 1,
      cleared_at: '2026-01-01T12:05:00.000Z',
      queues: makeQueues({ io: { failed: 0 } }),
    });
    initialFetch.resolve(makePage([makeJob('job-stale')], null, makeQueues({ io: { failed: 1 } })));
    await waitForCondition(() => {
      expect(page1Fetches).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.next_cursor).toBe('cursor-2');
    });

    // Load page 2 and fail page 3 to enter #1471 preserved next-page error state.
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(page1Fetches).toBe(2);

    // Steady-state SSE update while idle MUST NOT invalidate or clear the preserved cursor.
    reconciler.handleJobUpdated({
      job: makeJob('job-maint-1', {
        kind: 'maintenance.cleanup',
        queue: 'maintenance',
        status: 'succeeded',
      }),
      queues: makeQueues({ maintenance: { succeeded: 2 } }),
    });
    await Promise.resolve();
    expect(page1Fetches).toBe(2);
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, tracker.getFailedCursor()))).toBe(false);

    // SSE update arriving mid-fetchNextPage() when page 3 fails again MUST drop pending
    // reconciliation on error so the preserved #1471 Try again state is untouched.
    const retryPromise = observer.fetchNextPage();
    reconciler.handleJobUpdated({
      job: makeJob('job-maint-2', {
        kind: 'maintenance.cleanup',
        queue: 'maintenance',
        status: 'succeeded',
      }),
      queues: makeQueues({ maintenance: { succeeded: 3 } }),
    });
    page3Attempt2.reject(new Error('Internal Server Error'));
    await retryPromise;
    await Promise.resolve();

    expect(page1Fetches).toBe(2);
    expect(tracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, tracker.getFailedCursor()))).toBe(false);
  });

  it('reconciles once when SSE opens after an initial GET already resolved while idle', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let fetchCount = 0;

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return makePage([], null, makeQueues({ io: { failed: 0 } }));
        }
        return makePage([makeJob('job-missed-pre-sse')], null, makeQueues({ io: { failed: 1 } }));
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    // Initial GET resolves BEFORE SSE finishes opening.
    await waitForCondition(() => {
      expect(fetchCount).toBe(1);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(0);
    });

    // SSE opens after the initial GET already completed -> reconciles once to catch gap events.
    reconciler.handleStreamOpened(false);
    await waitForCondition(() => {
      expect(fetchCount).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(1);
    });
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-missed-pre-sse',
    ]);
  });

  it('reconciles once when SSE opens while the initial GET is still in flight even with no later frame', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    const initialFetch = deferred<AdminJobsPage>();
    let fetchCount = 0;

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async () => {
        fetchCount += 1;
        if (fetchCount === 1) return initialFetch.promise;
        return makePage(
          [makeJob('job-missed-between-get-and-sse')],
          null,
          makeQueues({ io: { failed: 1 } }),
        );
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    expect(fetchCount).toBe(1);
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');

    // Stream finishes opening while the initial GET is still running; no SSE frame arrives afterward.
    reconciler.handleStreamOpened(false);
    expect(fetchCount).toBe(1);

    initialFetch.resolve(makePage([], null, makeQueues({ io: { failed: 0 } })));

    await waitForCondition(() => {
      expect(fetchCount).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.queues[0]?.failed).toBe(1);
    });
    expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
      'job-missed-between-get-and-sse',
    ]);
  });

  it('recovers an errored initial load on SSE reconnect and preserves reconnect refresh when an in-flight fetchNextPage fails', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let page1Fetches = 0;
    const nextPageFetch = deferred<AdminJobsPage>();

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async ({ pageParam }) => {
        if (pageParam === undefined) {
          page1Fetches += 1;
          if (page1Fetches === 1) throw new Error('server restarting');
          return makePage(
            [makeJob(`job-v${page1Fetches}`)],
            'cursor-2',
            makeQueues({ io: { failed: page1Fetches } }),
          );
        }
        return nextPageFetch.promise;
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    // Initial GET fails (no loaded pages yet).
    await waitForCondition(() => {
      expect(page1Fetches).toBe(1);
      expect(observer.getCurrentResult().status).toBe('error');
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    });

    // Reconnecting the stream recovers the errored initial load immediately.
    reconciler.handleStreamOpened(true);
    await waitForCondition(() => {
      expect(page1Fetches).toBe(2);
      expect(observer.getCurrentResult().status).toBe('success');
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    });

    // Now start fetchNextPage(), reconnect mid-flight, and fail the page-2 request (e.g. same network drop).
    const nextPagePromise = observer.fetchNextPage();
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');
    reconciler.handleStreamOpened(true);

    nextPageFetch.reject(new Error('network drop'));
    await nextPagePromise;

    // Pending reconnect must survive the fetch error and refresh page 1 to catch missed events.
    await waitForCondition(() => {
      expect(page1Fetches).toBe(3);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
        'job-v3',
      ]);
    });
  });

  it('throttles consecutive frame-triggered follow-up refetches so steady job traffic returns to idle', async () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let fetchCount = 0;
    const fetches: Array<ReturnType<typeof deferred<AdminJobsPage>>> = [];
    const idleObserved: number[] = [];

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async () => {
        fetchCount += 1;
        const next = deferred<AdminJobsPage>();
        fetches.push(next);
        return next.promise;
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1', {
      frameReconcileCooldownMs: 500,
    });
    cleanups.push(() => reconciler.dispose());
    cleanups.push(
      observer.subscribe((result) => {
        if (result.fetchStatus === 'idle') idleObserved.push(fetchCount);
      }),
    );

    // Initial fetch + immediate follow-up reconcile on first frame.
    reconciler.handleJobUpdated({
      job: makeJob('job-burst-0', { status: 'running' }),
      queues: makeQueues({ io: { failed: 1 } }),
    });
    fetches[0]?.resolve(
      makePage([makeJob('job-base')], 'cursor-2', makeQueues({ io: { failed: 1 } })),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCount).toBe(2);

    // Burst of 9 more frames: first arrives during fetch #2, remaining 8 arrive while idle during cooldown.
    reconciler.handleJobUpdated({
      job: makeJob('job-burst-1', { status: 'running' }),
      queues: makeQueues({ io: { failed: 1 } }),
    });
    fetches[1]?.resolve(
      makePage([makeJob('job-base')], 'cursor-2', makeQueues({ io: { failed: 1 } })),
    );
    await vi.advanceTimersByTimeAsync(0);

    // Query returned to idle after fetch #2 instead of starting fetch #3 immediately.
    expect(fetchCount).toBe(2);
    expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    expect(idleObserved).toContain(2);

    for (let i = 2; i < 10; i += 1) {
      reconciler.handleJobUpdated({
        job: makeJob(`job-burst-${i}`, { status: 'running' }),
        queues: makeQueues({ io: { failed: 1 } }),
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCount).toBe(2);

    // Once the cooldown elapses, exactly one trailing reconcile runs.
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchCount).toBe(3);
    fetches[2]?.resolve(
      makePage([makeJob('job-base')], 'cursor-2', makeQueues({ io: { failed: 1 } })),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().fetchStatus).toBe('idle');
  });

  it('cancels an in-flight fetchNextPage on bulk clear so cleared rows do not reappear', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let page1Fetches = 0;
    const staleNextPage = deferred<AdminJobsPage>();
    const postClearRefresh = deferred<AdminJobsPage>();

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async ({ pageParam }) => {
        if (pageParam !== undefined) {
          return staleNextPage.promise;
        }
        page1Fetches += 1;
        if (page1Fetches === 1) {
          return makePage([makeJob('job-1')], 'cursor-2', makeQueues({ io: { failed: 2 } }));
        }
        return postClearRefresh.promise;
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    await waitForCondition(() => {
      expect(page1Fetches).toBe(1);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    });

    // Start loading page 2, then receive cleared_all_failed before page 2 resolves.
    const nextPagePromise = observer.fetchNextPage();
    reconciler.handleJobUpdated({
      job: makeJob('job-1', { cleared_at: '2026-01-01T12:10:00.000Z' }),
      cleared_all_failed: true,
      cleared_count: 2,
      cleared_at: '2026-01-01T12:10:00.000Z',
      queues: makeQueues({ io: { failed: 0 } }),
    });

    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toHaveLength(0);

    // The cancelled page-2 request resolves with pre-clear rows; it must not resurrect them.
    staleNextPage.resolve(makePage([makeJob('job-2')], null, makeQueues({ io: { failed: 2 } })));
    await waitForCondition(() => {
      expect(page1Fetches).toBe(2);
    });
    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toHaveLength(0);

    postClearRefresh.resolve(makePage([], null, makeQueues({ io: { failed: 0 } })));
    await nextPagePromise;
    await waitForCondition(() => {
      expect(page1Fetches).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toHaveLength(0);
    });
  });

  it('queues and reconciles SSE updates that arrive while a fetch is paused offline', async () => {
    onlineManager.setOnline(false);
    cleanups.push(() => onlineManager.setOnline(true));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, networkMode: 'online' } },
    });
    queryClient.mount();
    cleanups.push(() => {
      queryClient.unmount();
      queryClient.clear();
    });

    const queryKey = ['admin', 'jobs', 'admin-1', 'failed', 'all'] as const;
    let fetchCount = 0;

    const observer = new InfiniteQueryObserver<
      AdminJobsPage,
      Error,
      InfiniteData<AdminJobsPage>,
      QueryKey,
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      queryFn: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return makePage([], null, makeQueues({ io: { failed: 0 } }));
        }
        return makePage([makeJob('job-after-pause')], null, makeQueues({ io: { failed: 1 } }));
      },
      getNextPageParam: getNextAdminJobsCursor,
    });

    const reconciler = createAdminJobsSSEReconciler(queryClient, 'admin-1');
    cleanups.push(() => reconciler.dispose());
    cleanups.push(observer.subscribe(() => {}));

    expect(observer.getCurrentResult().fetchStatus).toBe('paused');

    reconciler.handleJobUpdated({
      job: makeJob('job-after-pause'),
      queues: makeQueues({ io: { failed: 1 } }),
    });

    // Coming back online completes the paused initial GET and then runs the queued reconcile.
    onlineManager.setOnline(true);
    await waitForCondition(() => {
      expect(fetchCount).toBe(2);
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
      expect(observer.getCurrentResult().data?.pages[0]?.items.map((item) => item.id)).toEqual([
        'job-after-pause',
      ]);
    });
  });
});
