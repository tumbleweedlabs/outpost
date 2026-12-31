import { APIError, type OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  type InfiniteData,
} from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';

import {
  createStaticWorkspaceRuntime,
  WorkspaceRuntimeProvider,
  type MobileAppStores,
} from '@/core';
import type { TasksReadThroughStore, TasksStoreFetchResult } from '@/stores';

import {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  findTaskInQueryClient,
  usePagedTasksQuery,
  useTaskCountsQuery,
  useTaskDetailQuery,
  useTaskStagesQuery,
  useTaskTagsQuery,
  useTasksViewQuery,
} from './tasks-queries';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TasksPageResource,
  TaskTagCountResource,
} from './types';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStage(id: string, name: string, role?: 'inbox' | 'done'): TaskColumnResource {
  return {
    id,
    name,
    position: 'a0',
    ...(role ? { role } : {}),
    task_count: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    etag: `"stage-${id}"`,
  };
}

function makeTask(id: string, title: string, extra: Partial<TaskResource> = {}): TaskResource {
  return {
    id,
    task_number: 1,
    ref: `T-${id}`,
    column_id: 'col_inbox',
    title,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    version: 1,
    etag: `"e-${id}"`,
    ...extra,
  };
}

function fetchOk<T>(data: T): TasksStoreFetchResult<T> {
  return {
    data,
    latestSeq: null,
    cacheCommitted: false,
    cacheWriteOutcome: 'scheduled',
  };
}

function createMockTasksStore(
  overrides: Partial<TasksReadThroughStore> = {},
): TasksReadThroughStore {
  return {
    readStages: jest.fn(async () => []),
    readCounts: jest.fn(async () => null),
    readTags: jest.fn(async () => []),
    readView: jest.fn(async () => []),
    readArchivePage1: jest.fn(async () => ({ items: [], has_more: false, next_cursor: null })),
    readTask: jest.fn(async () => null),
    readSubtasks: jest.fn(async () => []),
    readTasksByStage: jest.fn(async () => []),
    readCalendarRange: jest.fn(async () => []),
    fetchStages: jest.fn(async () => fetchOk([])),
    fetchCounts: jest.fn(async () =>
      fetchOk({ due_today_count: 0, overdue_count: 0, today_count: 0, upcoming_count: 0 }),
    ),
    fetchTags: jest.fn(async () => fetchOk([])),
    fetchView: jest.fn(async () => fetchOk([])),
    fetchPaged: jest.fn(async () => fetchOk({ items: [], has_more: false, next_cursor: null })),
    fetchTask: jest.fn(async () => fetchOk(makeTask('tsk_default', 'Default'))),
    fetchCalendarRange: jest.fn(async () => fetchOk([])),
    captureFenceToken: jest.fn(() => 0 as never),
    upsertCachedTasks: jest.fn(async () => ({ ok: true, count: 0 }) as never),
    projectLocalLifecycle: jest.fn(async () => ({ ok: true }) as never),
    evictTasks: jest.fn(async () => ({ ok: true }) as never),
    evictViewOrder: jest.fn(async () => ({ ok: true }) as never),
    ingestSearchHits: jest.fn(async () => ({ ok: true }) as never),
    reconcileSyncChanges: jest.fn(async () => ({}) as never),
    prefetchBackground: jest.fn(async () => ({}) as never),
    warmReminderPush: jest.fn(async () => ({}) as never),
    ...overrides,
  };
}

describe('Tasks query hooks wiring onto stores.tasks & shared useSeedQueryFromCache (#1701)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    jest.restoreAllMocks();
  });

  it('seeds all 6 hooks from WorkspaceRuntimeProvider stores.tasks via useSeedQueryFromCache and passes backgroundCacheWrite: true on live fetches', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const stagesDef = createDeferred<TasksStoreFetchResult<readonly TaskColumnResource[]>>();
    const countsDef = createDeferred<TasksStoreFetchResult<TaskCountsResource>>();
    const tagsDef = createDeferred<TasksStoreFetchResult<readonly TaskTagCountResource[]>>();
    const allDef = createDeferred<TasksStoreFetchResult<readonly TaskResource[]>>();
    const todayDef = createDeferred<TasksStoreFetchResult<readonly TaskResource[]>>();
    const upcomingDef = createDeferred<TasksStoreFetchResult<readonly TaskResource[]>>();
    const archiveDef = createDeferred<TasksStoreFetchResult<TasksPageResource>>();
    const detailDef = createDeferred<TasksStoreFetchResult<TaskResource>>();

    const tasksStore = createMockTasksStore({
      readStages: jest.fn(async () => [makeStage('col_inbox', 'Cached Inbox', 'inbox')]),
      readCounts: jest.fn(async () => ({
        due_today_count: 1,
        overdue_count: 0,
        today_count: 1,
        upcoming_count: 2,
      })),
      readTags: jest.fn(async () => [{ path: 'cached-tag', count: 1 }]),
      readView: jest.fn(async (view) => [makeTask(`t_${view}`, `Cached ${view}`)]),
      readArchivePage1: jest.fn(async () => ({
        items: [makeTask('t_arch', 'Cached Archived', { archived_at: '2026-12-19T00:00:00Z' })],
        has_more: false,
        next_cursor: null,
      })),
      readTask: jest.fn(async () => makeTask('t_det', 'Cached Detail', { ref: 'T-77' })),
      fetchStages: jest.fn(() => stagesDef.promise),
      fetchCounts: jest.fn(() => countsDef.promise),
      fetchTags: jest.fn(() => tagsDef.promise),
      fetchView: jest.fn((opts) => {
        if (opts.view === 'today') return todayDef.promise;
        if (opts.view === 'upcoming') return upcomingDef.promise;
        return allDef.promise;
      }),
      fetchPaged: jest.fn(() => archiveDef.promise),
      fetchTask: jest.fn(() => detailDef.promise),
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: {
        stores: { tasks: tasksStore } as unknown as MobileAppStores,
      },
    });

    function Probe() {
      const stages = useTaskStagesQuery(apiClient, 'UTC');
      const counts = useTaskCountsQuery(apiClient, 'UTC');
      const tags = useTaskTagsQuery(apiClient);
      const allView = useTasksViewQuery(apiClient, { view: 'all', timezone: 'UTC' });
      const todayView = useTasksViewQuery(apiClient, { view: 'today', timezone: 'UTC' });
      const upcomingView = useTasksViewQuery(apiClient, { view: 'upcoming', timezone: 'UTC' });
      const archiveView = usePagedTasksQuery(apiClient, { view: 'archive', timezone: 'UTC' });
      const detail = useTaskDetailQuery(apiClient, { idOrRef: 'T-77', timezone: 'UTC' });

      return (
        <View>
          <Text testID="stages">{stages.data?.map((s) => s.name).join(',') ?? 'loading'}</Text>
          <Text testID="counts">{String(counts.data?.today_count ?? 'loading')}</Text>
          <Text testID="tags">{tags.data?.map((t) => t.path).join(',') ?? 'loading'}</Text>
          <Text testID="all">{allView.data?.map((t) => t.title).join(',') ?? 'loading'}</Text>
          <Text testID="today">{todayView.data?.map((t) => t.title).join(',') ?? 'loading'}</Text>
          <Text testID="upcoming">
            {upcomingView.data?.map((t) => t.title).join(',') ?? 'loading'}
          </Text>
          <Text testID="archive">
            {archiveView.data?.pages[0]?.items?.map((t) => t.title).join(',') ?? 'loading'}
          </Text>
          <Text testID="detail">{detail.data?.title ?? 'loading'}</Text>
        </View>
      );
    }

    const rendered = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      // Frame-1 SQLite-first seed renders while live fetches are still pending.
      await waitFor(() => {
        expect(screen.getByTestId('stages').props.children).toBe('Cached Inbox');
        expect(screen.getByTestId('counts').props.children).toBe('1');
        expect(screen.getByTestId('tags').props.children).toBe('cached-tag');
        expect(screen.getByTestId('all').props.children).toBe('Cached all');
        expect(screen.getByTestId('today').props.children).toBe('Cached today');
        expect(screen.getByTestId('upcoming').props.children).toBe('Cached upcoming');
        expect(screen.getByTestId('archive').props.children).toBe('Cached Archived');
        expect(screen.getByTestId('detail').props.children).toBe('Cached Detail');
      });

      // Every foreground store fetch passes backgroundCacheWrite: true and does not hit raw apiClient.
      expect(tasksStore.fetchStages).toHaveBeenCalledWith(
        expect.objectContaining({ timezone: 'UTC', backgroundCacheWrite: true }),
      );
      expect(tasksStore.fetchCounts).toHaveBeenCalledWith(
        expect.objectContaining({ timezone: 'UTC', backgroundCacheWrite: true }),
      );
      expect(tasksStore.fetchTags).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(tasksStore.fetchView).toHaveBeenCalledWith(
        expect.objectContaining({ view: 'all', timezone: 'UTC', backgroundCacheWrite: true }),
      );
      expect(tasksStore.fetchPaged).toHaveBeenCalledWith(
        expect.objectContaining({ view: 'archive', timezone: 'UTC', backgroundCacheWrite: true }),
      );
      expect(tasksStore.fetchTask).toHaveBeenCalledWith(
        expect.objectContaining({ idOrRef: 'T-77', timezone: 'UTC', backgroundCacheWrite: true }),
      );
      expect(apiClient.GET).not.toHaveBeenCalled();

      // Reconcile quietly when live store fetches resolve.
      await act(async () => {
        stagesDef.resolve(fetchOk([makeStage('col_inbox', 'Live Inbox', 'inbox')]));
        countsDef.resolve(
          fetchOk({ due_today_count: 5, overdue_count: 1, today_count: 6, upcoming_count: 3 }),
        );
        tagsDef.resolve(fetchOk([{ path: 'live-tag', count: 4 }]));
        allDef.resolve(fetchOk([makeTask('t_all', 'Live all')]));
        todayDef.resolve(fetchOk([makeTask('t_today', 'Live today')]));
        upcomingDef.resolve(fetchOk([makeTask('t_upcoming', 'Live upcoming')]));
        archiveDef.resolve(
          fetchOk({
            items: [makeTask('t_arch', 'Live Archived')],
            has_more: false,
            next_cursor: null,
          }),
        );
        detailDef.resolve(fetchOk(makeTask('t_det', 'Live Detail', { ref: 'T-77', version: 2 })));
      });

      await waitFor(() => {
        expect(screen.getByTestId('stages').props.children).toBe('Live Inbox');
        expect(screen.getByTestId('counts').props.children).toBe('6');
        expect(screen.getByTestId('tags').props.children).toBe('live-tag');
        expect(screen.getByTestId('all').props.children).toBe('Live all');
        expect(screen.getByTestId('today').props.children).toBe('Live today');
        expect(screen.getByTestId('upcoming').props.children).toBe('Live upcoming');
        expect(screen.getByTestId('archive').props.children).toBe('Live Archived');
        expect(screen.getByTestId('detail').props.children).toBe('Live Detail');
      });
    } finally {
      await rendered.unmount();
      qc.clear();
    }
  });

  it('provides synchronous findTaskInQueryClient placeholderData, guards newer in-memory versions & tag filters, and clears seeded detail on 404', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const subTask = makeTask('sub_sync', 'Sync Subtask', {
      parent_id: 'tsk_main',
      ref: 'T-501',
      version: 1,
    });
    const mainTaskV2 = makeTask('tsk_main', 'Optimistic Main v2', {
      ref: 'T-500',
      version: 2,
      tags: ['work/mobile'],
      subtasks: [subTask],
    });
    const archivedTask = makeTask('tsk_arch', 'Archived Mem Task', {
      ref: 'T-600',
      archived_at: '2026-12-19T00:00:00Z',
    });

    qc.setQueryData<readonly TaskResource[]>(TASKS_QUERY_KEYS.list('all', 'UTC'), [mainTaskV2]);
    qc.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
      TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
      {
        pages: [{ items: [archivedTask], has_more: false, next_cursor: null }],
        pageParams: [undefined],
      },
    );

    const readTaskDone = createDeferred<void>();
    const detail404Def = createDeferred<TasksStoreFetchResult<TaskResource>>();
    const tasksStore = createMockTasksStore({
      readTask: jest.fn(async (idOrRef) => {
        if (idOrRef.toLowerCase() === 't-500') {
          try {
            return makeTask('tsk_main', 'Stale Disk v1', { ref: 'T-500', version: 1 });
          } finally {
            readTaskDone.resolve();
          }
        }
        if (idOrRef.toLowerCase() === 't-902') {
          return makeTask('tsk_gone', 'Soon Deleted', { ref: 'T-902', version: 1 });
        }
        return null;
      }),
      readView: jest.fn(async () => [
        makeTask('tsk_main', 'Stale Disk v1', { tags: ['work/mobile'] }),
      ]),
      fetchTask: jest.fn((opts) => {
        if (opts.idOrRef === 'T-902') {
          return detail404Def.promise;
        }
        return new Promise(() => undefined);
      }),
      fetchView: jest.fn(() => new Promise(() => undefined)),
    });
    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;

    let firstMainSnapshot: {
      title?: string;
      isPlaceholderData: boolean;
      isLoading: boolean;
    } | null = null;

    function Probe() {
      const mainDetail = useTaskDetailQuery(apiClient, {
        idOrRef: 't-500',
        timezone: 'UTC',
        tasksStore,
      });
      const subDetail = useTaskDetailQuery(apiClient, {
        idOrRef: 'T-501',
        timezone: 'UTC',
        tasksStore,
      });
      const archDetail = useTaskDetailQuery(apiClient, {
        idOrRef: 'tsk_arch',
        timezone: 'UTC',
        tasksStore,
      });
      const filtered = useTasksViewQuery(apiClient, {
        view: 'all',
        timezone: 'UTC',
        tags: ['work'],
        tasksStore,
      });
      const goneDetail = useTaskDetailQuery(apiClient, {
        idOrRef: 'T-902',
        timezone: 'UTC',
        tasksStore,
      });

      if (!firstMainSnapshot) {
        firstMainSnapshot = {
          title: mainDetail.data?.title,
          isPlaceholderData: mainDetail.isPlaceholderData,
          isLoading: mainDetail.isLoading,
        };
      }

      return (
        <View>
          <Text testID="main">{mainDetail.data?.title ?? 'none'}</Text>
          <Text testID="sub">{subDetail.data?.title ?? 'none'}</Text>
          <Text testID="arch">{archDetail.data?.title ?? 'none'}</Text>
          <Text testID="filtered">{filtered.data?.map((t) => t.title).join(',') ?? 'none'}</Text>
          <Text testID="gone">
            {goneDetail.data?.title ?? (goneDetail.isError ? 'error' : 'none')}
          </Text>
        </View>
      );
    }

    const rendered = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      // Frame-0 synchronous placeholderData from QueryClient (list, nested subtask, Archive).
      expect(firstMainSnapshot).toEqual({
        title: 'Optimistic Main v2',
        isPlaceholderData: true,
        isLoading: false,
      });
      expect(screen.getByTestId('sub').props.children).toBe('Sync Subtask');
      expect(screen.getByTestId('arch').props.children).toBe('Archived Mem Task');
      expect(screen.getByTestId('filtered').props.children).toBe('Optimistic Main v2');

      // After stale disk v1 read completes, v2 in-memory copy is never regressed.
      await act(async () => {
        await readTaskDone.promise;
      });
      expect(screen.getByTestId('main').props.children).toBe('Optimistic Main v2');
      expect(tasksStore.readView).not.toHaveBeenCalled();

      // Seeded T-902 appears from stores.tasks.readTask, then HTTP 404 clears it cleanly.
      await waitFor(() => {
        expect(screen.getByTestId('gone').props.children).toBe('Soon Deleted');
      });

      await act(async () => {
        detail404Def.reject(new APIError(404, 'not_found', 'Task not found'));
      });

      await waitFor(() => {
        expect(screen.getByTestId('gone').props.children).toBe('error');
        expect(qc.getQueryData(TASKS_QUERY_KEYS.detail('T-902'))).toBeUndefined();
      });

      // findTaskInQueryClient tie-breaks to the highest version across stale detail & fresher list.
      qc.setQueryData(
        TASKS_QUERY_KEYS.detail('tsk_main'),
        makeTask('tsk_main', 'Stale Detail v1', { ref: 'T-500', version: 1 }),
      );
      expect(findTaskInQueryClient(qc, 'T-500')?.title).toBe('Optimistic Main v2');
    } finally {
      await rendered.unmount();
      qc.clear();
    }
  });

  it('falls back to online-only apiClient when stores === null, never poisons QueryClient offline when stores === null, seeds on null -> ready, and re-seeds on store swap via seedVersion', async () => {
    // Part A: Online with stores === null (signed_in_hydrating / storage_error) -> hits apiClient directly.
    const onlineQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const onlineApi = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        if (url === '/api/v1/tasks/columns') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [makeStage('s1', 'Online Inbox', 'inbox')] },
          };
        }
        if (url === '/api/v1/tasks/counts') {
          return {
            response: new Response(null, { status: 200 }),
            data: { due_today_count: 2, overdue_count: 0, today_count: 2, upcoming_count: 1 },
          };
        }
        if (url === '/api/v1/tasks/tags') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ path: 'online', count: 2 }] },
          };
        }
        if (url === '/api/v1/tasks') {
          const view = String(opts?.params?.query?.view ?? '');
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [makeTask(`online_${view}`, `Online ${view}`)],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/tasks/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: makeTask('tsk_online', 'Online Detail', { ref: 'T-42' }),
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    function HookSuite({
      api,
      tasksStore,
    }: {
      readonly api: OutpostApiClient | null;
      readonly tasksStore: TasksReadThroughStore | null;
    }) {
      const stages = useTaskStagesQuery(api, 'UTC', { tasksStore });
      const counts = useTaskCountsQuery(api, 'UTC', { tasksStore });
      const tags = useTaskTagsQuery(api, { tasksStore });
      const allView = useTasksViewQuery(api, { view: 'all', timezone: 'UTC', tasksStore });
      const archiveView = usePagedTasksQuery(api, { view: 'archive', timezone: 'UTC', tasksStore });
      const detail = useTaskDetailQuery(api, { idOrRef: 'T-42', timezone: 'UTC', tasksStore });
      return (
        <View>
          <Text testID="s-stages">{stages.data?.map((s) => s.name).join(',') ?? 'empty'}</Text>
          <Text testID="s-counts">{String(counts.data?.today_count ?? 'empty')}</Text>
          <Text testID="s-tags">{tags.data?.map((t) => t.path).join(',') ?? 'empty'}</Text>
          <Text testID="s-all">{allView.data?.map((t) => t.title).join(',') ?? 'empty'}</Text>
          <Text testID="s-archive">
            {archiveView.data?.pages[0]?.items?.map((t) => t.title).join(',') ?? 'empty'}
          </Text>
          <Text testID="s-detail">{detail.data?.title ?? 'empty'}</Text>
        </View>
      );
    }

    const onlineRender = await render(
      <QueryClientProvider client={onlineQc}>
        <HookSuite api={onlineApi} tasksStore={null} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('s-stages').props.children).toBe('Online Inbox');
        expect(screen.getByTestId('s-counts').props.children).toBe('2');
        expect(screen.getByTestId('s-tags').props.children).toBe('online');
        expect(screen.getByTestId('s-all').props.children).toBe('Online board');
        expect(screen.getByTestId('s-archive').props.children).toBe('Online archive');
        expect(screen.getByTestId('s-detail').props.children).toBe('Online Detail');
      });
    } finally {
      await onlineRender.unmount();
      onlineQc.clear();
    }

    // Part B: Offline with stores === null must NOT poison QueryClient, then null -> ready seeds immediately.
    const offlineQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const offlineApi = { GET: jest.fn() } as unknown as OutpostApiClient;
    onlineManager.setOnline(false);

    const makeSeededStore = (label: string, tag: string, count: number) =>
      createMockTasksStore({
        readStages: jest.fn(async () => [makeStage(`s_${tag}`, `${label} Inbox`, 'inbox')]),
        readCounts: jest.fn(async () => ({
          due_today_count: count,
          overdue_count: 0,
          today_count: count,
          upcoming_count: 0,
        })),
        readTags: jest.fn(async () => [{ path: tag, count }]),
        readView: jest.fn(async () => [makeTask(`t_${tag}`, `${label} Task`)]),
        readArchivePage1: jest.fn(async () => ({
          items: [makeTask(`a_${tag}`, `${label} Archived`)],
          has_more: false,
          next_cursor: null,
        })),
        readTask: jest.fn(async () => makeTask(`d_${tag}`, `${label} Detail`, { ref: 'T-42' })),
      });
    const storeA = makeSeededStore('StoreA', 'store-a', 3);

    const transitionRender = await render(
      <QueryClientProvider client={offlineQc}>
        <HookSuite api={offlineApi} tasksStore={null} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(offlineQc.getQueryState(TASKS_QUERY_KEYS.stages('UTC'))?.status).toBe('error');
        expect(offlineQc.getQueryState(TASKS_QUERY_KEYS.counts('UTC'))?.status).toBe('error');
        expect(offlineQc.getQueryState(TASKS_QUERY_KEYS.tags)?.status).toBe('error');
        expect(offlineQc.getQueryState(TASKS_QUERY_KEYS.list('all', 'UTC'))?.status).toBe('error');
        expect(
          offlineQc.getQueryState(
            TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
          )?.status,
        ).toBe('error');
        expect(offlineQc.getQueryState(TASKS_QUERY_KEYS.detail('T-42'))?.status).toBe('error');
      });
      // QueryClient stays unpoisoned (`undefined`) so ready transition seeds cleanly.
      expect(offlineQc.getQueryData(TASKS_QUERY_KEYS.stages('UTC'))).toBeUndefined();
      expect(offlineQc.getQueryData(TASKS_QUERY_KEYS.counts('UTC'))).toBeUndefined();
      expect(offlineQc.getQueryData(TASKS_QUERY_KEYS.tags)).toBeUndefined();
      expect(offlineQc.getQueryData(TASKS_QUERY_KEYS.list('all', 'UTC'))).toBeUndefined();
      expect(
        offlineQc.getQueryData(TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT)),
      ).toBeUndefined();
      expect(offlineQc.getQueryData(TASKS_QUERY_KEYS.detail('T-42'))).toBeUndefined();

      // Transition stores: null -> ready (storeA) seeds all 6 hooks immediately via useSeedQueryFromCache.
      await transitionRender.rerender(
        <QueryClientProvider client={offlineQc}>
          <HookSuite api={offlineApi} tasksStore={storeA} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('s-stages').props.children).toBe('StoreA Inbox');
        expect(screen.getByTestId('s-counts').props.children).toBe('3');
        expect(screen.getByTestId('s-tags').props.children).toBe('store-a');
        expect(screen.getByTestId('s-all').props.children).toBe('StoreA Task');
        expect(screen.getByTestId('s-archive').props.children).toBe('StoreA Archived');
        expect(screen.getByTestId('s-detail').props.children).toBe('StoreA Detail');
      });
      expect(offlineApi.GET).not.toHaveBeenCalled();
    } finally {
      await transitionRender.unmount();
      offlineQc.clear();
    }

    // Part C: Swapping store instance (emptyStoreA -> storeB) on the exact same query keys
    // while online fetches are still pending (no removeQueries) re-triggers seeding via seedVersion.
    onlineManager.setOnline(true);
    const swapQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const swapApi = { GET: jest.fn() } as unknown as OutpostApiClient;
    const pendingFetch = () => new Promise<never>(() => undefined);
    const emptyStoreA = createMockTasksStore({
      fetchStages: jest.fn(pendingFetch),
      fetchCounts: jest.fn(pendingFetch),
      fetchTags: jest.fn(pendingFetch),
      fetchView: jest.fn(pendingFetch),
      fetchPaged: jest.fn(pendingFetch),
      fetchTask: jest.fn(pendingFetch),
    });
    const storeB = createMockTasksStore({
      readStages: jest.fn(async () => [makeStage('s_store-b', 'StoreB Inbox', 'inbox')]),
      readCounts: jest.fn(async () => ({
        due_today_count: 9,
        overdue_count: 0,
        today_count: 9,
        upcoming_count: 0,
      })),
      readTags: jest.fn(async () => [{ path: 'store-b', count: 9 }]),
      readView: jest.fn(async () => [makeTask('t_store-b', 'StoreB Task')]),
      readArchivePage1: jest.fn(async () => ({
        items: [makeTask('a_store-b', 'StoreB Archived')],
        has_more: false,
        next_cursor: null,
      })),
      readTask: jest.fn(async () => makeTask('d_store-b', 'StoreB Detail', { ref: 'T-42' })),
      fetchStages: jest.fn(pendingFetch),
      fetchCounts: jest.fn(pendingFetch),
      fetchTags: jest.fn(pendingFetch),
      fetchView: jest.fn(pendingFetch),
      fetchPaged: jest.fn(pendingFetch),
      fetchTask: jest.fn(pendingFetch),
    });

    const swapRender = await render(
      <QueryClientProvider client={swapQc}>
        <HookSuite api={swapApi} tasksStore={emptyStoreA} />
      </QueryClientProvider>,
    );
    try {
      // Wait for emptyStoreA's initial seed reads to finish while fetches stay pending.
      await waitFor(() => {
        expect(emptyStoreA.readStages).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readCounts).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readTags).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readView).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readArchivePage1).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readTask).toHaveBeenCalledTimes(1);
      });
      expect(screen.getByTestId('s-stages').props.children).toBe('empty');
      expect(screen.getByTestId('s-counts').props.children).toBe('empty');
      expect(screen.getByTestId('s-tags').props.children).toBe('empty');
      expect(screen.getByTestId('s-all').props.children).toBe('empty');
      expect(screen.getByTestId('s-archive').props.children).toBe('empty');
      expect(screen.getByTestId('s-detail').props.children).toBe('empty');

      // Swap store instance without removing queries -> seedVersion triggers re-seed from storeB
      // BEFORE the pending live fetches ever resolve.
      await swapRender.rerender(
        <QueryClientProvider client={swapQc}>
          <HookSuite api={swapApi} tasksStore={storeB} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('s-stages').props.children).toBe('StoreB Inbox');
        expect(screen.getByTestId('s-counts').props.children).toBe('9');
        expect(screen.getByTestId('s-tags').props.children).toBe('store-b');
        expect(screen.getByTestId('s-all').props.children).toBe('StoreB Task');
        expect(screen.getByTestId('s-archive').props.children).toBe('StoreB Archived');
        expect(screen.getByTestId('s-detail').props.children).toBe('StoreB Detail');
      });
      expect(swapApi.GET).not.toHaveBeenCalled();
    } finally {
      await swapRender.unmount();
      swapQc.clear();
    }
  });
});
