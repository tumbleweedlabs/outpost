import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '@/core/runtime/app-stores';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTaskReplayRules,
} from '@/queue';
import {
  createDiskFullGuard,
  createDurableWave2StagingStore,
  openCacheDatabase,
  openDurableDatabase,
  recordRecentOpenedItem,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createMobileAppStores,
  type TasksReadThroughStore,
  type TasksStoreFetchResult,
} from '@/stores';

import {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  executeBulkTasks,
  executeEmptyTaskTrash,
  executeStageArchiveDone,
  executeTaskArchive,
  executeTaskDelete,
  executeTaskPermanentDelete,
  executeTaskRestore,
  executeTaskUnarchive,
  findTaskInQueryClient,
  restoreTasksIntoListCaches,
  safeProjectTaskLocalLifecycle,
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
    captureGeneration: jest.fn(() => 0),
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

describe('Tasks local lifecycle projections via stores.tasks (#1702)', () => {
  async function createLifecycleHarness(apiClient: OutpostApiClient) {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-lifecycle-'));
    const driver = createNodeSqliteDriver();
    const durable = await openDurableDatabase({ driver, dbPath: path.join(dir, 'durable.db') });
    const { store: cache } = await openCacheDatabase({
      driver,
      dbPath: path.join(dir, 'cache.db'),
    });
    const stagingStore = createDurableWave2StagingStore({ durableStore: durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore: durable });
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://demo.outpost.test',
      durableStore: durable,
      registry,
      authSession: {
        state: { status: 'signed_out', reason: 'initial' },
        getAccessToken: async () => null,
        refreshSession: async () => ({
          status: 'transient_error',
          error: new Error('offline'),
        }),
        signOut: async () => undefined,
      },
    });
    const teardowns = new Set<SessionTeardownCallback>();
    const stores = createMobileAppStores({
      scope: { instanceUrl: 'https://demo.outpost.test', familyId: 'fam_1', userId: 'usr_1' },
      storage: { cache },
      apiClient,
      backgroundApiClient: apiClient,
      getCapabilities: () => [],
      httpTransport: {
        instanceUrl: 'https://demo.outpost.test',
        getAccessToken: () => 'tok_1',
        fetchImpl: globalThis.fetch,
        protocolRevision: 1,
      },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardowns.add(fn);
        return () => {
          teardowns.delete(fn);
        };
      },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    return {
      cache,
      stores,
      queueEngine,
      stagingStore,
      queryClient,
      async cleanup() {
        queryClient.clear();
        await queueEngine.stop();
        for (const fn of teardowns) {
          await Promise.resolve(fn());
        }
        await cache.close();
        await durable.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  }

  it('projects Move to Trash, Restore, Archive, Unarchive, Permanent Delete, Empty Trash, Bulk, and Archive Done immediately into SQLite/FTS5/views with pre-DELETE detachment & symmetric rollback', async () => {
    const tAlpha = makeTask('tsk_alpha', 'AlphaProjectionToken', {
      task_number: 11,
      ref: 'T-11',
      etag: '"e-alpha"',
    });
    const tBeta = makeTask('tsk_beta', 'BetaProjectionToken', {
      task_number: 12,
      ref: 'T-12',
      etag: '"e-beta"',
    });
    const tGamma = makeTask('tsk_gamma', 'GammaProjectionToken', {
      task_number: 13,
      ref: 'T-13',
      etag: '"e-gamma"',
    });
    const tDelta = makeTask('tsk_delta', 'DeltaProjectionToken', {
      task_number: 14,
      ref: 'T-14',
      etag: '"e-delta"',
    });
    const tDone = makeTask('tsk_done', 'DoneProjectionToken', {
      task_number: 15,
      ref: 'T-15',
      column_id: 'col_done',
      completed_at: '2026-12-20T08:00:00Z',
      etag: '"e-done"',
    });

    let failDelete = false;
    let failPermDelete = false;
    let failEmptyTrash = false;
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [tAlpha, tBeta, tGamma, tDelta, tDone], has_more: false },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
      DELETE: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/{id}') {
          if (failDelete) {
            return {
              response: new Response(null, { status: 412 }),
              error: { code: 'precondition_failed', message: 'etag mismatch' },
            };
          }
          return { response: new Response(null, { status: 204 }) };
        }
        if (url === '/api/v1/tasks/{id}/permanent') {
          if (failPermDelete) {
            return {
              response: new Response(null, { status: 500 }),
              error: { code: 'internal_error', message: 'boom' },
            };
          }
          return { response: new Response(null, { status: 204 }) };
        }
        return { response: new Response(null, { status: 204 }) };
      }),
      POST: jest.fn(async (url: string, init?: { params?: { path?: { id?: string } } }) => {
        if (url === '/api/v1/tasks/{id}/archive') {
          return {
            response: new Response(null, { status: 200 }),
            data: { ...tBeta, archived_at: '2026-12-20T11:00:00Z' },
          };
        }
        if (url === '/api/v1/tasks/{id}/unarchive') {
          return {
            response: new Response(null, { status: 200 }),
            data: { ...tBeta, archived_at: undefined },
          };
        }
        if (url === '/api/v1/tasks/{id}/restore') {
          const id = init?.params?.path?.id;
          const base = id === 'tsk_beta' ? tBeta : tAlpha;
          return {
            response: new Response(null, { status: 200 }),
            data: { ...base, deleted_at: undefined },
          };
        }
        if (url === '/api/v1/tasks/trash/empty') {
          if (failEmptyTrash) {
            return {
              response: new Response(null, { status: 500 }),
              error: { code: 'internal_error', message: 'trash empty failed' },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { deleted_count: 2 },
          };
        }
        if (url === '/api/v1/tasks/bulk') {
          return {
            response: new Response(null, { status: 200 }),
            data: { action: 'delete', updated_count: 1, tasks: [] },
          };
        }
        if (url === '/api/v1/tasks/columns/{id}/archive-done') {
          return {
            response: new Response(null, { status: 200 }),
            data: { archived_count: 1, archived_task_ids: ['tsk_done'] },
          };
        }
        return { response: new Response(null, { status: 200 }), data: {} };
      }),
    } as unknown as OutpostApiClient;

    const h = await createLifecycleHarness(apiClient);
    try {
      // Seed active view & FTS5 through stores.tasks.fetchView.
      await h.stores.tasks.fetchView({ view: 'all', timezone: 'UTC' });
      await recordRecentOpenedItem(h.cache, {
        pillar: 'tasks',
        itemId: 'tsk_alpha',
        title: tAlpha.title,
        subtitle: tAlpha.ref,
      });

      const listKey = TASKS_QUERY_KEYS.list('all', 'UTC');
      h.queryClient.setQueryData(listKey, [tAlpha, tBeta, tGamma, tDelta, tDone]);
      h.queryClient.setQueryData(TASKS_QUERY_KEYS.detail('tsk_alpha'), tAlpha);

      // 1. Pre-DELETE failure rolls back TanStack Query symmetrically & leaves SQLite untouched.
      failDelete = true;
      const failedDel = await executeTaskDelete({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(failedDel.status).toBe('error');
      expect(
        (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).some(
          (t) => t.id === 'tsk_alpha',
        ),
      ).toBe(true);
      expect((await h.stores.tasks.readTask('tsk_alpha'))?.deleted_at).toBeUndefined();
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_alpha')).toBe(true);

      // 2. Successful Move to Trash projects immediately into SQLite, FTS5, and active views.
      failDelete = false;
      const trashRes = await executeTaskDelete({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(trashRes.status).toBe('sent');
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_alpha')).toBe(false);
      expect((await h.stores.tasks.readTask('tsk_alpha'))?.deleted_at).toBeTruthy();
      expect(await h.stores.search.searchTasks('AlphaProjectionToken')).toEqual([]);
      expect(
        (await h.stores.search.searchTasks('AlphaProjectionToken', { inTrash: true })).map(
          (hit) => hit.taskId,
        ),
      ).toEqual(['tsk_alpha']);

      // 3. Restore clears deleted_at in SQLite and restores default search visibility.
      const restoreRes = await executeTaskRestore({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(restoreRes.status).toBe('sent');
      expect((await h.stores.tasks.readTask('tsk_alpha'))?.deleted_at).toBeUndefined();
      expect(
        (await h.stores.search.searchTasks('AlphaProjectionToken')).map((hit) => hit.taskId),
      ).toEqual(['tsk_alpha']);

      // 4. Archive & Unarchive project immediately into SQLite, archive page 1, and FTS5.
      const archRes = await executeTaskArchive({
        apiClient,
        isOffline: false,
        task: tBeta,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(archRes.status).toBe('sent');
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_beta')).toBe(false);
      expect((await h.stores.tasks.readTask('tsk_beta'))?.archived_at).toBe('2026-12-20T11:00:00Z');
      expect(
        ((await h.stores.tasks.readArchivePage1()).items ?? []).some((t) => t.id === 'tsk_beta'),
      ).toBe(true);
      expect(await h.stores.search.searchTasks('BetaProjectionToken')).toEqual([]);
      expect(
        (await h.stores.search.searchTasks('BetaProjectionToken', { inArchive: true })).map(
          (hit) => hit.taskId,
        ),
      ).toEqual(['tsk_beta']);

      const unarchRes = await executeTaskUnarchive({
        apiClient,
        isOffline: false,
        task: tBeta,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(unarchRes.status).toBe('sent');
      expect((await h.stores.tasks.readTask('tsk_beta'))?.archived_at).toBeUndefined();
      expect(
        ((await h.stores.tasks.readArchivePage1()).items ?? []).some((t) => t.id === 'tsk_beta'),
      ).toBe(false);
      expect(
        (await h.stores.search.searchTasks('BetaProjectionToken')).map((hit) => hit.taskId),
      ).toEqual(['tsk_beta']);

      // 5. Offline Move to Trash & Offline Archive project immediately into SQLite/FTS5.
      const offlineTrashRes = await executeTaskDelete({
        apiClient: null,
        queueEngine: h.queueEngine,
        stagingStore: h.stagingStore,
        isOffline: true,
        task: tGamma,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(offlineTrashRes.status).toBe('queued');
      expect((await h.stores.tasks.readTask('tsk_gamma'))?.deleted_at).toBeTruthy();
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_gamma')).toBe(false);

      // 6. Stage Archive Done projects archived_task_ids immediately.
      const stageArchRes = await executeStageArchiveDone({
        apiClient,
        isOffline: false,
        stage: makeStage('col_done', 'Done', 'done'),
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(stageArchRes.status).toBe('sent');
      expect((await h.stores.tasks.readTask('tsk_done'))?.archived_at).toBeTruthy();
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_done')).toBe(false);

      // 7. Bulk Delete projects immediately into Trash.
      const bulkDelRes = await executeBulkTasks({
        apiClient,
        isOffline: false,
        tasks: [tDelta],
        action: 'delete',
        timezone: 'UTC',
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(bulkDelRes.status).toBe('sent');
      expect((await h.stores.tasks.readTask('tsk_delta'))?.deleted_at).toBeTruthy();
      expect((await h.stores.tasks.readView('all')).some((t) => t.id === 'tsk_delta')).toBe(false);

      // 8. Permanent Delete: failed DELETE rolls back detail & trash cache and leaves SQLite intact;
      //    successful DELETE evicts SQLite, FTS5, and recents.
      const trashPageKey = TASKS_QUERY_KEYS.paged('trash', 'UTC', DEFAULT_PAGED_TASKS_LIMIT);
      await executeTaskDelete({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      h.queryClient.setQueryData(TASKS_QUERY_KEYS.detail('tsk_alpha'), {
        ...tAlpha,
        deleted_at: '2026-12-20T12:00:00Z',
      });
      h.queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
        trashPageKey,
        {
          pages: [{ items: [tAlpha], has_more: false, next_cursor: null }],
          pageParams: [undefined],
        },
      );

      failPermDelete = true;
      const permErr = await executeTaskPermanentDelete({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(permErr.status).toBe('error');
      expect(h.queryClient.getQueryData(TASKS_QUERY_KEYS.detail('tsk_alpha'))).toBeDefined();
      expect(
        h.queryClient
          .getQueryData<InfiniteData<TasksPageResource, string | undefined>>(trashPageKey)
          ?.pages[0]?.items?.map((t) => t.id),
      ).toEqual(['tsk_alpha']);
      expect(await h.stores.tasks.readTask('tsk_alpha')).not.toBeNull();

      failPermDelete = false;
      const permOk = await executeTaskPermanentDelete({
        apiClient,
        isOffline: false,
        task: tAlpha,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(permOk.status).toBe('sent');
      expect(await h.stores.tasks.readTask('tsk_alpha')).toBeNull();
      expect(await h.stores.search.searchTasks('AlphaProjectionToken', { inTrash: true })).toEqual(
        [],
      );

      // 9. Empty Trash: failed POST rolls back trash cache & preserves SQLite;
      //    successful POST evicts all trashed tasks (including unloaded tGamma & tDelta) while keeping active tBeta & archived tDone.
      h.queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
        trashPageKey,
        {
          pages: [{ items: [tDelta], has_more: false, next_cursor: null }],
          pageParams: [undefined],
        },
      );
      failEmptyTrash = true;
      const emptyErr = await executeEmptyTaskTrash({
        apiClient,
        isOffline: false,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(emptyErr.status).toBe('error');
      expect(
        h.queryClient
          .getQueryData<InfiniteData<TasksPageResource, string | undefined>>(trashPageKey)
          ?.pages[0]?.items?.map((t) => t.id),
      ).toEqual(['tsk_delta']);
      expect(await h.stores.tasks.readTask('tsk_delta')).not.toBeNull();

      failEmptyTrash = false;
      const emptyOk = await executeEmptyTaskTrash({
        apiClient,
        isOffline: false,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      expect(emptyOk.status).toBe('sent');
      expect(await h.stores.tasks.readTask('tsk_delta')).toBeNull();
      expect(await h.stores.tasks.readTask('tsk_gamma')).toBeNull();
      expect(await h.stores.search.searchTasks('GammaProjectionToken', { inTrash: true })).toEqual(
        [],
      );
      expect(await h.stores.search.searchTasks('DeltaProjectionToken', { inTrash: true })).toEqual(
        [],
      );
      // Active and archived tasks survive Empty Trash!
      expect((await h.stores.tasks.readTask('tsk_beta'))?.id).toBe('tsk_beta');
      expect((await h.stores.tasks.readTask('tsk_done'))?.id).toBe('tsk_done');
    } finally {
      await h.cleanup();
    }
  });

  it('restores offline-deleted archived tasks into Archive paged caches (never active lists) on Undo and preserves SQLite archive view', async () => {
    const activeTask = makeTask('tsk_act_keep', 'Active Keep', {
      task_number: 21,
      ref: 'T-21',
    });
    const archivedTask = makeTask('tsk_arch_undo', 'Archived Undo Target', {
      task_number: 22,
      ref: 'T-22',
      archived_at: '2026-12-18T09:00:00Z',
    });
    const apiClient = {
      GET: jest.fn(async () => ({
        response: new Response(null, { status: 200 }),
        data: { items: [] },
      })),
    } as unknown as OutpostApiClient;

    const h = await createLifecycleHarness(apiClient);
    try {
      await h.stores.tasks.upsertCachedTasks([activeTask, archivedTask]);
      await h.stores.tasks.projectLocalLifecycle({
        taskIds: ['tsk_arch_undo'],
        action: 'archive',
        timestamp: '2026-12-18T09:00:00Z',
      });

      const listKey = TASKS_QUERY_KEYS.list('all', 'UTC');
      const archiveKey = TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT);
      h.queryClient.setQueryData(listKey, [activeTask]);
      h.queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(archiveKey, {
        pages: [{ items: [archivedTask], has_more: false, next_cursor: null }],
        pageParams: [undefined],
      });

      // Offline delete removes the archived task from Archive cache & SQLite archive view.
      const delRes = await executeTaskDelete({
        apiClient: null,
        queueEngine: h.queueEngine,
        stagingStore: h.stagingStore,
        tasksStore: h.stores.tasks,
        isOffline: true,
        task: archivedTask,
        queryClient: h.queryClient,
      });
      expect(delRes.status).toBe('queued');
      expect(
        h.queryClient
          .getQueryData<InfiniteData<TasksPageResource, string | undefined>>(archiveKey)
          ?.pages[0]?.items?.map((t) => t.id),
      ).toEqual([]);
      expect((await h.stores.tasks.readArchivePage1()).items).toEqual([]);

      // Undo cancels the offline delete: restores into Archive paged cache + SQLite archive view,
      // and NEVER inserts the archived task into active list queries!
      restoreTasksIntoListCaches(h.queryClient, [archivedTask]);
      await safeProjectTaskLocalLifecycle(h.stores.tasks, {
        taskIds: [archivedTask.id],
        action: 'restore',
        preserveArchived: true,
      });

      expect(
        (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).map((t) => t.id),
      ).toEqual(['tsk_act_keep']);
      expect(
        h.queryClient
          .getQueryData<InfiniteData<TasksPageResource, string | undefined>>(archiveKey)
          ?.pages[0]?.items?.map((t) => t.id),
      ).toEqual(['tsk_arch_undo']);
      expect(((await h.stores.tasks.readArchivePage1()).items ?? []).map((t) => t.id)).toEqual([
        'tsk_arch_undo',
      ]);
      expect((await h.stores.tasks.readTask('tsk_arch_undo'))?.archived_at).toBe(
        '2026-12-18T09:00:00Z',
      );
      expect((await h.stores.tasks.readTask('tsk_arch_undo'))?.deleted_at).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it('handles offline queue disk-full failures on single & partial bulk delete with targeted rollback preserving concurrent unrelated deletions', async () => {
    const tOne = makeTask('tsk_q_1', 'Queue One', { task_number: 31, ref: 'T-31' });
    const tTwo = makeTask('tsk_q_2', 'Queue Two', { task_number: 32, ref: 'T-32' });
    const tThree = makeTask('tsk_q_3', 'Queue Three', { task_number: 33, ref: 'T-33' });
    const tConcurrentDrop = makeTask('tsk_q_concurrent', 'Concurrent Drop', {
      task_number: 34,
      ref: 'T-34',
    });

    const deleteDeferred = createDeferred<{
      response: Response;
      error: { code: string; message: string };
    }>();
    const apiClient = {
      GET: jest.fn(async () => ({
        response: new Response(null, { status: 200 }),
        data: { items: [tOne, tTwo, tThree, tConcurrentDrop], has_more: false },
      })),
      DELETE: jest.fn(() => deleteDeferred.promise),
      POST: jest.fn(async () => {
        throw new TypeError('Network request failed');
      }),
    } as unknown as OutpostApiClient;

    const h = await createLifecycleHarness(apiClient);
    try {
      await h.stores.tasks.fetchView({ view: 'all', timezone: 'UTC' });
      const listKey = TASKS_QUERY_KEYS.list('all', 'UTC');
      h.queryClient.setQueryData(listKey, [tOne, tTwo, tThree, tConcurrentDrop]);

      // 1. Targeted rollback on failed online DELETE preserves concurrent unrelated deletions.
      const pendingDelete = executeTaskDelete({
        apiClient,
        isOffline: false,
        task: tOne,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });
      await waitFor(() => {
        expect(
          (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).map((t) => t.id),
        ).toEqual(['tsk_q_2', 'tsk_q_3', 'tsk_q_concurrent']);
      });

      // Unrelated concurrent deletion removes tConcurrentDrop while tOne's DELETE is in flight.
      h.queryClient.setQueryData<readonly TaskResource[]>(listKey, (prev) =>
        (prev ?? []).filter((t) => t.id !== 'tsk_q_concurrent'),
      );

      deleteDeferred.resolve({
        response: new Response(null, { status: 412 }),
        error: { code: 'precondition_failed', message: 'stale etag' },
      });
      const delErr = await pendingDelete;
      expect(delErr.status).toBe('error');
      // tOne is restored at its original index, while tConcurrentDrop stays deleted!
      expect(
        (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).map((t) => t.id),
      ).toEqual(['tsk_q_1', 'tsk_q_2', 'tsk_q_3']);

      // 2. Single offline delete when queueEngine.enqueue throws (disk full) returns error & leaves cache + SQLite intact.
      const diskFullApi = {
        ...apiClient,
        DELETE: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
      } as unknown as OutpostApiClient;
      const originalEnqueue = h.queueEngine.enqueue.bind(h.queueEngine);
      const enqueueSpy = jest
        .spyOn(h.queueEngine, 'enqueue')
        .mockRejectedValueOnce(new Error('ENOSPC: disk full'));

      const singleQueueFail = await executeTaskDelete({
        apiClient: diskFullApi,
        queueEngine: h.queueEngine,
        stagingStore: h.stagingStore,
        tasksStore: h.stores.tasks,
        isOffline: false,
        task: tOne,
        queryClient: h.queryClient,
      });
      expect(singleQueueFail.status).toBe('error');
      if (singleQueueFail.status === 'error') {
        expect(singleQueueFail.message).toContain('disk full');
      }
      expect(
        (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).map((t) => t.id),
      ).toEqual(['tsk_q_1', 'tsk_q_2', 'tsk_q_3']);
      expect((await h.stores.tasks.readTask('tsk_q_1'))?.deleted_at).toBeUndefined();

      // 3. Partial bulk delete queue failure: 1st task queues & projects to SQLite Trash,
      //    2nd task throws disk full -> 1st stays removed & trashed, 2nd & 3rd roll back & stay active!
      let callCount = 0;
      enqueueSpy.mockImplementation((input) => {
        callCount += 1;
        if (callCount === 2) {
          return Promise.reject(new Error('ENOSPC: disk full on second item'));
        }
        return originalEnqueue(input);
      });

      const partialBulk = await executeBulkTasks({
        apiClient,
        queueEngine: h.queueEngine,
        stagingStore: h.stagingStore,
        tasksStore: h.stores.tasks,
        isOffline: false,
        tasks: [tOne, tTwo, tThree],
        action: 'delete',
        timezone: 'UTC',
        queryClient: h.queryClient,
      });
      expect(partialBulk.status).toBe('error');
      if (partialBulk.status === 'error') {
        expect(partialBulk.message).toContain('disk full on second item');
      }
      // tOne succeeded -> stays removed from list cache AND projected to Trash in SQLite.
      // tTwo & tThree failed -> rolled back into list cache AND still active in SQLite.
      expect(
        (h.queryClient.getQueryData<readonly TaskResource[]>(listKey) ?? []).map((t) => t.id),
      ).toEqual(['tsk_q_2', 'tsk_q_3']);
      expect((await h.stores.tasks.readTask('tsk_q_1'))?.deleted_at).toBeTruthy();
      expect((await h.stores.tasks.readTask('tsk_q_2'))?.deleted_at).toBeUndefined();
      expect((await h.stores.tasks.readTask('tsk_q_3'))?.deleted_at).toBeUndefined();

      enqueueSpy.mockRestore();
    } finally {
      await h.cleanup();
    }
  });

  it('symmetrically rolls back a failed subtask DELETE inside cached parent detailRoot queries without clobbering concurrent unrelated subtask edits or deletions (#1685)', async () => {
    const sub1 = makeTask('tsk_sub_1', 'First Subtask', {
      task_number: 51,
      ref: 'T-51',
      parent_id: 'tsk_parent_det',
    });
    const sub2 = makeTask('tsk_sub_2', 'Second Subtask', {
      task_number: 52,
      ref: 'T-52',
      parent_id: 'tsk_parent_det',
    });
    const sub3 = makeTask('tsk_sub_3', 'Third Subtask', {
      task_number: 53,
      ref: 'T-53',
      parent_id: 'tsk_parent_det',
    });
    const parent = makeTask('tsk_parent_det', 'Parent Task', {
      task_number: 50,
      ref: 'T-50',
      subtasks: [sub1, sub2, sub3],
    });

    const deleteDeferred = createDeferred<{
      response: Response;
      error: { code: string; message: string };
    }>();
    const apiClient = {
      GET: jest.fn(async () => ({
        response: new Response(null, { status: 200 }),
        data: { items: [parent], has_more: false },
      })),
      DELETE: jest.fn(() => deleteDeferred.promise),
      POST: jest.fn(async () => ({
        response: new Response(null, { status: 200 }),
        data: {},
      })),
    } as unknown as OutpostApiClient;

    const h = await createLifecycleHarness(apiClient);
    try {
      const parentByIdKey = TASKS_QUERY_KEYS.detail(parent.id);
      const parentByRefKey = TASKS_QUERY_KEYS.detail(parent.ref);
      h.queryClient.setQueryData(parentByIdKey, parent);
      h.queryClient.setQueryData(parentByRefKey, parent);

      // 1. Online subtask DELETE fails with 412 while sub1 is edited and sub3 is concurrently deleted.
      const pendingDelete = executeTaskDelete({
        apiClient,
        isOffline: false,
        task: sub2,
        queryClient: h.queryClient,
        tasksStore: h.stores.tasks,
      });

      await waitFor(() => {
        expect(
          h.queryClient.getQueryData<TaskResource>(parentByIdKey)?.subtasks?.map((s) => s.id),
        ).toEqual(['tsk_sub_1', 'tsk_sub_3']);
        expect(
          h.queryClient.getQueryData<TaskResource>(parentByRefKey)?.subtasks?.map((s) => s.id),
        ).toEqual(['tsk_sub_1', 'tsk_sub_3']);
      });

      // Concurrent unrelated edit to sub1 + deletion of sub3 in both cached parent detail queries.
      for (const key of [parentByIdKey, parentByRefKey]) {
        h.queryClient.setQueryData<TaskResource>(key, (prev) =>
          prev
            ? {
                ...prev,
                subtasks: (prev.subtasks ?? [])
                  .filter((s) => s.id !== 'tsk_sub_3')
                  .map((s) => (s.id === 'tsk_sub_1' ? { ...s, title: 'Edited Subtask 1' } : s)),
              }
            : prev,
        );
      }

      deleteDeferred.resolve({
        response: new Response(null, { status: 412 }),
        error: { code: 'precondition_failed', message: 'stale subtask etag' },
      });
      const res = await pendingDelete;
      expect(res.status).toBe('error');

      for (const key of [parentByIdKey, parentByRefKey]) {
        const restoredParent = h.queryClient.getQueryData<TaskResource>(key);
        expect(restoredParent?.subtasks?.map((s) => `${s.id}:${s.title}`)).toEqual([
          'tsk_sub_1:Edited Subtask 1',
          'tsk_sub_2:Second Subtask',
        ]);
      }

      // 2. Network error falling back to offline queue write that throws (disk full) also restores subtask in parent detailRoot.
      const diskFullApi = {
        ...apiClient,
        DELETE: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
      } as unknown as OutpostApiClient;
      const enqueueSpy = jest
        .spyOn(h.queueEngine, 'enqueue')
        .mockRejectedValueOnce(new Error('ENOSPC: subtask queue full'));

      const queueFailRes = await executeTaskDelete({
        apiClient: diskFullApi,
        queueEngine: h.queueEngine,
        stagingStore: h.stagingStore,
        tasksStore: h.stores.tasks,
        isOffline: false,
        task: sub2,
        queryClient: h.queryClient,
      });
      expect(queueFailRes.status).toBe('error');
      expect(
        h.queryClient.getQueryData<TaskResource>(parentByIdKey)?.subtasks?.map((s) => s.id),
      ).toEqual(['tsk_sub_1', 'tsk_sub_2']);
      enqueueSpy.mockRestore();
    } finally {
      await h.cleanup();
    }
  });

  it('cancels Trash queries before capturing priorTrash snapshot in executeEmptyTaskTrash so a settling fetch is preserved on failure (#1685)', async () => {
    const existingTrashed = makeTask('tsk_tr_old', 'Old Trashed', {
      deleted_at: '2026-12-19T00:00:00Z',
    });
    const newlySettledTrashed = makeTask('tsk_tr_new', 'Settled During Cancel', {
      deleted_at: '2026-12-20T00:00:00Z',
    });

    const apiClient = {
      GET: jest.fn(),
      DELETE: jest.fn(),
      POST: jest.fn(async () => ({
        response: new Response(null, { status: 500 }),
        error: { code: 'internal', message: 'Empty trash failed' },
      })),
    } as unknown as OutpostApiClient;

    const h = await createLifecycleHarness(apiClient);
    try {
      const trashKey = TASKS_QUERY_KEYS.paged('trash', 'UTC', DEFAULT_PAGED_TASKS_LIMIT);
      h.queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(trashKey, {
        pages: [{ items: [existingTrashed], has_more: false, next_cursor: null }],
        pageParams: [undefined],
      });

      const originalCancel = h.queryClient.cancelQueries.bind(h.queryClient);
      const cancelSpy = jest
        .spyOn(h.queryClient, 'cancelQueries')
        .mockImplementation(async (filters, options) => {
          // Simulate an in-flight Trash fetch settling right as Trash queries are cancelled.
          if (
            Array.isArray(filters?.queryKey) &&
            filters.queryKey[0] === 'tasks' &&
            filters.queryKey[1] === 'paged' &&
            filters.queryKey[2] === 'trash'
          ) {
            h.queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
              trashKey,
              {
                pages: [
                  {
                    items: [existingTrashed, newlySettledTrashed],
                    has_more: false,
                    next_cursor: null,
                  },
                ],
                pageParams: [undefined],
              },
            );
          }
          return originalCancel(filters, options);
        });

      const res = await executeEmptyTaskTrash({
        apiClient,
        tasksStore: h.stores.tasks,
        isOffline: false,
        queryClient: h.queryClient,
      });
      expect(res.status).toBe('error');
      const rolledBack =
        h.queryClient.getQueryData<InfiniteData<TasksPageResource, string | undefined>>(trashKey);
      expect(rolledBack?.pages[0]?.items?.map((t) => t.id)).toEqual(['tsk_tr_old', 'tsk_tr_new']);
      cancelSpy.mockRestore();
    } finally {
      await h.cleanup();
    }
  });
});
