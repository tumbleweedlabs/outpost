import {
  InfiniteQueryObserver,
  QueryClient,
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

function makeQueues(overrides: Partial<Record<'io' | 'maintenance', Partial<AdminJobQueueCounts>>> = {}): AdminJobQueueCounts[] {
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
  observer: InfiniteQueryObserver<AdminJobsPage, Error, InfiniteData<AdminJobsPage>, QueryKey, string | undefined>,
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
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
      queryKey,
      (current) => applyJobUpdateToPages(
        current,
        makeJob('job-maint-1', { kind: 'maintenance.cleanup', queue: 'maintenance', status: 'succeeded' }),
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
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
      queryKey,
      (current) => applyJobUpdateToPages(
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
    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
      queryKey,
      (current) => applyJobUpdateToPages(
        current,
        makeJob('job-maint-2', { kind: 'maintenance.cleanup', queue: 'maintenance', status: 'succeeded' }),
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
    expect(recoveredHtml).toBe('<div class="list-end" data-compact="true" data-testid="admin-jobs-list-end"></div>');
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

    const failedTracker = createNextPageErrorTracker(queryClient, failedKey, getNextAdminJobsCursor);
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

    const returnedFailedTracker = createNextPageErrorTracker(queryClient, failedKey, getNextAdminJobsCursor);
    cleanups.push(returnedFailedTracker.subscribe(() => {}));
    expect(returnedFailedTracker.getFailedCursor()).toBeUndefined();

    // A background/window-focus refetch where page 2 still ends at cursor-3 keeps the error preserved.
    await observer.refetch();
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(false);
    expect(failedTracker.getFailedCursor()).toBe('cursor-3');
    expect(shouldFetchNextPage(true, toPagedList(observer, failedTracker.getFailedCursor()))).toBe(false);

    // If a refetch advances or drops the last page's next cursor, the stale failed cursor clears.
    page2NextCursor = 'cursor-3-shifted';
    await observer.refetch();
    expect(failedTracker.getFailedCursor()).toBeUndefined();
    expect(shouldFetchNextPage(true, toPagedList(observer, failedTracker.getFailedCursor()))).toBe(true);

    // Fail on the new cursor, then verify bulk clear clears the preserved error immediately.
    await observer.fetchNextPage();
    expect(failedTracker.getFailedCursor()).toBe('cursor-3-shifted');

    queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
      failedKey,
      (current) => applyBulkClearToPages(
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
