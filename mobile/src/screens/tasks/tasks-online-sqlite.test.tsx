import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { EditorMode, MarkdownEditorDomRef } from '@/markdown-editor';
import {
  attachQueryCachePersistence,
  getCachedTaskItem,
  listCachedTasksForView,
  openCacheDatabase,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { runTasksBackgroundPrefetch } from '@/sync/tasks-background-prefetch';
import { ThemeProvider } from '@/theme';

import { TaskDetailPane } from './TaskDetailPane';
import {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  findTaskInQueryClient,
  resetTasksListPreferences,
  usePagedTasksQuery,
  useTaskCountsQuery,
  useTaskDetailQuery,
  useTaskStagesQuery,
  useTaskTagsQuery,
  useTasksViewQuery,
} from './tasks-queries';
import type { TaskColumnResource, TaskResource, TasksPageResource } from './types';

const mockEditorBridge = {
  currentDoc: '',
  triggerDocChange: (_doc: string, _rev: number) => undefined as void,
};

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View: RNView } = require('react-native') as typeof import('react-native');

  const MockDom = ReactMod.forwardRef<
    MarkdownEditorDomRef,
    {
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
      readonly onModeChange?: (mode: EditorMode) => void;
    }
  >(function MockDom(props, ref) {
    mockEditorBridge.triggerDocChange = (doc: string, rev: number) => {
      mockEditorBridge.currentDoc = doc;
      props.onDocChange(doc, rev);
    };
    const didReadyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!didReadyRef.current) {
        didReadyRef.current = true;
        props.onDomReady();
      }
    }, [props]);
    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson) => {
        if (typeof payloadJson === 'string') {
          try {
            const parsed = JSON.parse(payloadJson) as { doc?: string };
            if (typeof parsed.doc === 'string') {
              mockEditorBridge.currentDoc = parsed.doc;
            }
          } catch {
            // ignore
          }
        }
      },
      requestSnapshot: (requestId) => {
        if (typeof requestId === 'string') {
          props.onSnapshot(requestId, mockEditorBridge.currentDoc);
        }
      },
      setMode: (mode) => {
        if (typeof mode === 'string') {
          props.onModeChange?.(mode as EditorMode);
        }
      },
      execCommand: () => undefined,
      insertText: () => undefined,
      setReadOnly: () => undefined,
      setKeyboardInset: () => undefined,
      focusEditor: () => undefined,
      blurEditor: () => undefined,
      requestDiagnostics: () => undefined,
      simulateComposition: () => undefined,
      triggerAutocompleteProbe: () => undefined,
      deliverHostResponse: () => undefined,
      completeAttachment: () => undefined,
      beginAttachmentAtCursor: () => undefined,
      insertItemLink: () => undefined,
      openItemLinkPicker: () => undefined,
      revealSourceAt: () => undefined,
    }));
    return ReactMod.createElement(RNView, { testID: 'mock-markdown-dom' });
  });

  return { __esModule: true, default: MockDom };
});

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTask(id: string, title: string, extra: Partial<TaskResource> = {}): TaskResource {
  return {
    id,
    task_number: 42,
    ref: `T-${id}`,
    column_id: 'col_inbox',
    title,
    description: `Description for ${title}`,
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

function makeStage(
  id: string,
  name: string,
  role: TaskColumnResource['role'] = 'inbox',
): TaskColumnResource {
  return {
    id,
    name,
    position: 'a0',
    role,
    task_count: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    etag: `"s-${id}"`,
  };
}

describe('Online SQLite-first Tasks reads & synchronous Task detail placeholder (#1404)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetTasksListPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-online-sqlite-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('renders stages, counts, tags, views (all/today/upcoming), and Archive page 1 from cache.db while online with HTTP still pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedSubtask = makeTask('sub_1', 'Cached Subtask', {
        parent_id: 't_today',
        ref: 'T-101',
        tags: ['work/q4'],
      });
      const cachedToday = makeTask('t_today', 'Cached Today Task', {
        ref: 'T-100',
        due_date: '2026-12-24',
        tags: ['urgent'],
        subtasks: [cachedSubtask],
      });
      const cachedUpcoming = makeTask('t_upcoming', 'Cached Upcoming Task', {
        ref: 'T-200',
        start_date: '2026-12-28',
        due_date: '2026-12-30',
        tags: ['work'],
      });
      const cachedArchived = makeTask('t_arch', 'Cached Archived Task', {
        ref: 'T-300',
        completed_at: '2026-12-18T10:00:00Z',
        archived_at: '2026-12-19T10:00:00Z',
      });

      const prefetchApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/tasks/columns') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [makeStage('col_inbox', 'Cached Inbox')] },
              };
            }
            if (url === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today_count: 1, upcoming_count: 1, due_today_count: 1, overdue_count: 0 },
              };
            }
            if (url === '/api/v1/tasks/tags') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [{ path: 'urgent', count: 1 }] },
              };
            }
            if (url === '/api/v1/tasks') {
              const view = String(opts?.params?.query?.view ?? '');
              if (view === 'today') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: { items: [cachedToday], has_more: false, next_cursor: null },
                };
              }
              if (view === 'upcoming') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: { items: [cachedUpcoming], has_more: false, next_cursor: null },
                };
              }
              if (view === 'board') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [cachedToday, cachedUpcoming],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (view === 'archive') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [cachedArchived],
                    has_more: true,
                    next_cursor: 'cur_2',
                    retention_days: 90,
                  },
                };
              }
            }
            throw new Error(`Unexpected prefetch GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      await runTasksBackgroundPrefetch({
        apiClient: prefetchApi,
        cacheStore,
        timezone: 'UTC',
        budget: 'full',
      });

      // Verify bulk tables are populated and NO whole-view blobs exist in cache_values.
      expect(
        (await listCachedTasksForView(cacheStore, { viewName: 'all' })).map((r) => r.taskId),
      ).toEqual(['t_today', 't_upcoming']);
      expect(await getCachedTaskItem(cacheStore, 'T-101')).not.toBeNull();
      expect(await cacheStore.getValue('tasks:cached:view:all')).toBeNull();
      expect(await cacheStore.getValue('tasks:cached:view:today')).toBeNull();
      expect(await cacheStore.getValue('tasks:cached:view:upcoming')).toBeNull();

      // Now mount online hooks with deferred HTTP responses (slow network, empty QueryClient).
      const stagesDef = createDeferred<{
        response: Response;
        data: { items: TaskColumnResource[] };
      }>();
      const countsDef = createDeferred<{
        response: Response;
        data: {
          today_count: number;
          upcoming_count: number;
          due_today_count: number;
          overdue_count: number;
        };
      }>();
      const tagsDef = createDeferred<{
        response: Response;
        data: { items: { path: string; count: number }[] };
      }>();
      const allDef = createDeferred<{ response: Response; data: TasksPageResource }>();
      const todayDef = createDeferred<{ response: Response; data: TasksPageResource }>();
      const upcomingDef = createDeferred<{ response: Response; data: TasksPageResource }>();
      const archiveDef = createDeferred<{ response: Response; data: TasksPageResource }>();

      const onlineApi = {
        GET: jest.fn((url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          if (url === '/api/v1/tasks/columns') return stagesDef.promise;
          if (url === '/api/v1/tasks/counts') return countsDef.promise;
          if (url === '/api/v1/tasks/tags') return tagsDef.promise;
          if (url === '/api/v1/tasks') {
            const view = String(opts?.params?.query?.view ?? '');
            if (view === 'board') return allDef.promise;
            if (view === 'today') return todayDef.promise;
            if (view === 'upcoming') return upcomingDef.promise;
            if (view === 'archive') return archiveDef.promise;
          }
          throw new Error(`Unexpected online GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      function Probe({ store }: { readonly store: CacheStore }) {
        const stages = useTaskStagesQuery(onlineApi, 'UTC', {
          enabled: true,
          isOffline: false,
          cacheStore: store,
        });
        const counts = useTaskCountsQuery(onlineApi, 'UTC', {
          enabled: true,
          isOffline: false,
          cacheStore: store,
        });
        const tags = useTaskTagsQuery(onlineApi, {
          enabled: true,
          isOffline: false,
          cacheStore: store,
        });
        const allView = useTasksViewQuery(onlineApi, {
          view: 'all',
          timezone: 'UTC',
          cacheStore: store,
          isOffline: false,
        });
        const todayView = useTasksViewQuery(onlineApi, {
          view: 'today',
          timezone: 'UTC',
          cacheStore: store,
          isOffline: false,
        });
        const upcomingView = useTasksViewQuery(onlineApi, {
          view: 'upcoming',
          timezone: 'UTC',
          cacheStore: store,
          isOffline: false,
        });
        const archiveView = usePagedTasksQuery(onlineApi, {
          view: 'archive',
          timezone: 'UTC',
          cacheStore: store,
          isOffline: false,
        });

        return (
          <View>
            <Text testID="stages">{(stages.data ?? []).map((s) => s.name).join(',')}</Text>
            <Text testID="counts">
              {counts.data ? `${counts.data.today_count}/${counts.data.upcoming_count}` : 'none'}
            </Text>
            <Text testID="tags">{(tags.data ?? []).map((t) => t.path).join(',')}</Text>
            <Text testID="all">{(allView.data ?? []).map((t) => t.title).join(',')}</Text>
            <Text testID="today">{(todayView.data ?? []).map((t) => t.title).join(',')}</Text>
            <Text testID="upcoming">{(upcomingView.data ?? []).map((t) => t.title).join(',')}</Text>
            <Text testID="archive">
              {(archiveView.data?.pages.flatMap((p) => p.items ?? []) ?? [])
                .map((t) => t.title)
                .join(',')}
            </Text>
            <Text testID="archive-has-more">{String(Boolean(archiveView.hasNextPage))}</Text>
          </View>
        );
      }

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const rendered = await render(
        <QueryClientProvider client={qc}>
          <Probe store={cacheStore} />
        </QueryClientProvider>,
      );

      try {
        // Every hook renders cached SQLite data IMMEDIATELY while all HTTP promises are still pending!
        await waitFor(() => {
          expect(screen.getByTestId('stages').props.children).toBe('Cached Inbox');
          expect(screen.getByTestId('counts').props.children).toBe('1/1');
          expect(screen.getByTestId('tags').props.children).toBe('urgent');
          expect(screen.getByTestId('all').props.children).toBe(
            'Cached Today Task,Cached Upcoming Task',
          );
          expect(screen.getByTestId('today').props.children).toBe('Cached Today Task');
          expect(screen.getByTestId('upcoming').props.children).toBe('Cached Upcoming Task');
          expect(screen.getByTestId('archive').props.children).toBe('Cached Archived Task');
        });
        // Confirm live HTTP requests were fired in the background while online.
        expect(onlineApi.GET).toHaveBeenCalledTimes(7);

        // Now resolve all live HTTP responses with fresher server data.
        await act(async () => {
          stagesDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [makeStage('col_inbox', 'Live Inbox')] },
          });
          countsDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { today_count: 3, upcoming_count: 2, due_today_count: 2, overdue_count: 1 },
          });
          tagsDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [{ path: 'ship', count: 2 }] },
          });
          const liveToday = makeTask('t_today', 'Live Today Task', {
            version: 2,
            due_date: '2026-12-24',
          });
          const liveUpcoming = makeTask('t_upcoming', 'Live Upcoming Task', {
            version: 2,
            start_date: '2026-12-28',
          });
          const liveArchived = makeTask('t_arch', 'Live Archived Task', {
            version: 2,
            archived_at: '2026-12-19T10:00:00Z',
          });
          allDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [liveToday, liveUpcoming], has_more: false, next_cursor: null },
          });
          todayDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [liveToday], has_more: false, next_cursor: null },
          });
          upcomingDef.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [liveUpcoming], has_more: false, next_cursor: null },
          });
          archiveDef.resolve({
            response: new Response(null, { status: 200 }),
            data: {
              items: [liveArchived],
              has_more: true,
              next_cursor: 'cur_p2',
              retention_days: 90,
            },
          });
        });

        await waitFor(() => {
          expect(screen.getByTestId('stages').props.children).toBe('Live Inbox');
          expect(screen.getByTestId('counts').props.children).toBe('3/2');
          expect(screen.getByTestId('tags').props.children).toBe('ship');
          expect(screen.getByTestId('all').props.children).toBe(
            'Live Today Task,Live Upcoming Task',
          );
          expect(screen.getByTestId('today').props.children).toBe('Live Today Task');
          expect(screen.getByTestId('upcoming').props.children).toBe('Live Upcoming Task');
          expect(screen.getByTestId('archive').props.children).toBe('Live Archived Task');
          expect(screen.getByTestId('archive-has-more').props.children).toBe('true');
        });
      } finally {
        await rendered.unmount();
        qc.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('provides synchronous placeholderData on useTaskDetailQuery from cached lists, subtasks, and Archive while refreshing quietly online', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'placeholder.db'),
      driver: createNodeSqliteDriver(),
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const subTask = makeTask('sub_sync', 'Sync Subtask Placeholder', {
        parent_id: 'tsk_main',
        ref: 'T-501',
        version: 1,
      });
      const mainTask = makeTask('tsk_main', 'Main Cached Task', {
        ref: 'T-500',
        version: 2,
        subtasks: [subTask],
      });
      const archivedTask = makeTask('tsk_arch_mem', 'Archived Placeholder Task', {
        ref: 'T-600',
        archived_at: '2026-12-19T00:00:00Z',
      });

      qc.setQueryData<readonly TaskResource[]>(TASKS_QUERY_KEYS.list('all', 'UTC'), [mainTask]);
      qc.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
        TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
        {
          pages: [{ items: [archivedTask], has_more: false, next_cursor: null }],
          pageParams: [undefined],
        },
      );

      const detailDef = createDeferred<{ response: Response; data: TaskResource }>();
      const apiClient = {
        GET: jest.fn(() => detailDef.promise),
      } as unknown as OutpostApiClient;

      const observedFirstRender: {
        readonly idOrRef: string;
        readonly title: string | undefined;
        readonly isPlaceholderData: boolean;
        readonly isLoading: boolean;
      }[] = [];

      function DetailProbe({ idOrRef }: { readonly idOrRef: string }) {
        const query = useTaskDetailQuery(apiClient, {
          idOrRef,
          timezone: 'UTC',
          cacheStore,
          isOffline: false,
        });
        if (!observedFirstRender.some((entry) => entry.idOrRef === idOrRef)) {
          observedFirstRender.push({
            idOrRef,
            title: query.data?.title,
            isPlaceholderData: query.isPlaceholderData,
            isLoading: query.isLoading,
          });
        }
        return (
          <View>
            <Text testID={`title-${idOrRef}`}>{query.data?.title ?? 'missing'}</Text>
            <Text testID={`placeholder-${idOrRef}`}>{String(query.isPlaceholderData)}</Text>
            <Text testID={`loading-${idOrRef}`}>{String(query.isLoading)}</Text>
          </View>
        );
      }

      const rendered = await render(
        <QueryClientProvider client={qc}>
          <DetailProbe idOrRef="t-500" />
          <DetailProbe idOrRef="T-501" />
          <DetailProbe idOrRef="tsk_arch_mem" />
        </QueryClientProvider>,
      );

      try {
        // SYNCHRONOUS frame-0 check: every detail query had data on the very first render!
        expect(observedFirstRender).toEqual([
          {
            idOrRef: 't-500',
            title: 'Main Cached Task',
            isPlaceholderData: true,
            isLoading: false,
          },
          {
            idOrRef: 'T-501',
            title: 'Sync Subtask Placeholder',
            isPlaceholderData: true,
            isLoading: false,
          },
          {
            idOrRef: 'tsk_arch_mem',
            title: 'Archived Placeholder Task',
            isPlaceholderData: true,
            isLoading: false,
          },
        ]);

        // Resolve live HTTP with fresher detail and confirm quiet background reconciliation.
        await act(async () => {
          detailDef.resolve({
            response: new Response(null, { status: 200 }),
            data: makeTask('tsk_main', 'Live Reconciled Main Task', {
              ref: 'T-500',
              version: 3,
              description: 'Fresh from server',
            }),
          });
        });

        await waitFor(() => {
          expect(screen.getByTestId('title-t-500').props.children).toBe(
            'Live Reconciled Main Task',
          );
          expect(screen.getByTestId('placeholder-t-500').props.children).toBe('false');
        });

        // Fresh detail was also persisted into tasks_cached_items asynchronously.
        await waitFor(async () => {
          expect((await getCachedTaskItem<TaskResource>(cacheStore, 'T-500'))?.payload.title).toBe(
            'Live Reconciled Main Task',
          );
        });
      } finally {
        await rendered.unmount();
      }
    } finally {
      qc.clear();
      await cacheStore.close();
    }
  });

  it('opens TaskDetailPane immediately from tasks_cached_items on a cold QueryClient while online and keeps detail out of query_snapshots', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cold-detail.db'),
      driver: createNodeSqliteDriver(),
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const persistence = attachQueryCachePersistence(qc, cacheStore);

    try {
      const cachedTask = makeTask('tsk_cold', 'Cold SQLite Task Title', {
        ref: 'T-777',
        description: 'Loaded from tasks_cached_items before HTTP',
        version: 1,
      });

      // Populate tasks_cached_items via background prefetch (no QueryClient passed -> cold RAM).
      const prefetchApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/tasks/columns') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [makeStage('col_inbox', 'Inbox')] },
              };
            }
            if (url === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today: 1, upcoming: 0, all: 1, archive: 0, trash: 0 },
              };
            }
            if (url === '/api/v1/tasks/tags') {
              return { response: new Response(null, { status: 200 }), data: { items: [] } };
            }
            if (url === '/api/v1/tasks') {
              const view = String(opts?.params?.query?.view ?? '');
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: view === 'board' ? [cachedTask] : [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            throw new Error(`Unexpected prefetch GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      await runTasksBackgroundPrefetch({
        apiClient: prefetchApi,
        cacheStore,
        timezone: 'UTC',
      });

      const liveDetailDef = createDeferred<{ response: Response; data: TaskResource }>();
      const onlineApi = {
        GET: jest.fn((url: string) => {
          if (url === '/api/v1/tasks/{id}') {
            return liveDetailDef.promise;
          }
          return Promise.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [] },
          });
        }),
      } as unknown as OutpostApiClient;

      const rendered = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc}>
              <TaskDetailPane
                task={null}
                taskIdOrRef="T-777"
                stages={[makeStage('col_inbox', 'Inbox')]}
                knownTasks={[]}
                today="2026-12-24"
                timezone="UTC"
                presentation="panel"
                apiClient={onlineApi}
                cacheStore={cacheStore}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Renders cached title from tasks_cached_items while live HTTP is still pending!
        await waitFor(() => {
          expect(screen.getByDisplayValue('Cold SQLite Task Title')).toBeTruthy();
        });

        // Resolve live HTTP detail -> updates smoothly.
        await act(async () => {
          liveDetailDef.resolve({
            response: new Response(null, { status: 200 }),
            data: makeTask('tsk_cold', 'Fresh Live Task Title', {
              ref: 'T-777',
              description: 'Updated from server',
              version: 2,
            }),
          });
        });

        await waitFor(() => {
          expect(screen.getByDisplayValue('Fresh Live Task Title')).toBeTruthy();
        });

        await persistence.flush();
        const snapshots = await cacheStore.listQuerySnapshots();
        expect(snapshots.some((s) => s.queryKey[0] === 'tasks' && s.queryKey[1] === 'detail')).toBe(
          false,
        );
      } finally {
        await rendered.unmount();
      }
    } finally {
      await persistence.dispose();
      qc.clear();
      await cacheStore.close();
    }
  });

  it('supports tag-filtered online SQLite-first reads and never regresses newer in-memory task versions from stale cache.db rows', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'edge-online.db'),
      driver: createNodeSqliteDriver(),
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const staleOnDisk = makeTask('tsk_opt', 'Stale Disk Title', {
        ref: 'T-888',
        version: 1,
        tags: ['work/mobile'],
      });
      const otherTask = makeTask('tsk_other', 'Personal Errand', {
        ref: 'T-889',
        version: 1,
        tags: ['personal'],
      });

      const seedApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/tasks/columns') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [makeStage('col_inbox', 'Inbox')] },
              };
            }
            if (url === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today: 0, upcoming: 0, all: 2, archive: 0, trash: 0 },
              };
            }
            if (url === '/api/v1/tasks/tags') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [{ tag: 'work/mobile', count: 1 }] },
              };
            }
            if (url === '/api/v1/tasks') {
              const view = String(opts?.params?.query?.view ?? '');
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: view === 'board' ? [staleOnDisk, otherTask] : [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      await runTasksBackgroundPrefetch({
        apiClient: seedApi,
        cacheStore,
        timezone: 'UTC',
      });

      // Put a NEWER optimistic copy (version: 2) in QueryClient while disk still holds version: 1.
      const optimisticNewer = makeTask('tsk_opt', 'Optimistic Edited Title', {
        ref: 'T-888',
        version: 2,
        tags: ['work/mobile'],
      });
      qc.setQueryData<readonly TaskResource[]>(TASKS_QUERY_KEYS.list('all', 'UTC'), [
        optimisticNewer,
        otherTask,
      ]);

      const detailDef = createDeferred<{ response: Response; data: TaskResource }>();
      const tagListDef = createDeferred<{ response: Response; data: TasksPageResource }>();
      const onlineApi = {
        GET: jest.fn((url: string) => {
          if (url === '/api/v1/tasks/{id}') return detailDef.promise;
          if (url === '/api/v1/tasks') return tagListDef.promise;
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      // Instrument cacheStore so the test awaits the ACTUAL SQLite read completion (no tick guessing).
      const sqliteReadDone = createDeferred<void>();
      let dbReads = 0;
      const instrumentedStore: CacheStore = {
        ...cacheStore,
        withDatabase: async (fn) => {
          dbReads += 1;
          try {
            return await cacheStore.withDatabase(fn);
          } finally {
            sqliteReadDone.resolve();
          }
        },
      };

      function EdgeProbe({ offline }: { readonly offline: boolean }) {
        const detail = useTaskDetailQuery(onlineApi, {
          idOrRef: 'T-888',
          timezone: 'UTC',
          cacheStore: instrumentedStore,
          isOffline: offline,
        });
        const filtered = useTasksViewQuery(onlineApi, {
          view: 'all',
          timezone: 'UTC',
          tags: ['work'],
          cacheStore: instrumentedStore,
          isOffline: offline,
        });
        return (
          <View>
            <Text testID="opt-title">{detail.data?.title ?? 'none'}</Text>
            <Text testID="filtered-titles">
              {(filtered.data ?? []).map((t) => `${t.id}:${t.title}`).join(',')}
            </Text>
          </View>
        );
      }

      const rendered = await render(
        <QueryClientProvider client={qc}>
          <EdgeProbe offline={false} />
        </QueryClientProvider>,
      );

      try {
        // Immediately renders synchronous optimistic detail and synchronous hierarchical tag filter!
        expect(screen.getByTestId('opt-title').props.children).toBe('Optimistic Edited Title');
        expect(screen.getByTestId('filtered-titles').props.children).toBe(
          'tsk_opt:Optimistic Edited Title',
        );

        // Wait until the actual SQLite detail seed read completes; stale disk v1 must NEVER overwrite v2.
        await act(async () => {
          await sqliteReadDone.promise;
        });
        expect(dbReads).toBeGreaterThanOrEqual(1);
        expect(screen.getByTestId('opt-title').props.children).toBe('Optimistic Edited Title');
        expect(screen.getByTestId('filtered-titles').props.children).toBe(
          'tsk_opt:Optimistic Edited Title',
        );

        // Offline tag filter ALSO uses the fresher in-memory unfiltered list instead of stale disk rows.
        await rendered.rerender(
          <QueryClientProvider client={qc}>
            <EdgeProbe offline={true} />
          </QueryClientProvider>,
        );
        await waitFor(() => {
          expect(screen.getByTestId('filtered-titles').props.children).toBe(
            'tsk_opt:Optimistic Edited Title',
          );
        });
      } finally {
        await rendered.unmount();
      }

      // findTaskInQueryClient picks the highest version across stale detail and fresher list copies.
      qc.setQueryData<TaskResource>(
        TASKS_QUERY_KEYS.detail('tsk_opt'),
        makeTask('tsk_opt', 'Stale Detail Entry', { ref: 'T-888', version: 1 }),
      );
      expect(findTaskInQueryClient(qc, 'T-888')?.title).toBe('Optimistic Edited Title');
    } finally {
      qc.clear();
      await cacheStore.close();
    }
  });

  it('preserves base etag when Markdown editor opens on cached v1 before live v2 arrives, triggering 412 conflict dialog instead of silent overwrite, and evicts 404 tasks after seeding (#1404)', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'conflict-404.db'),
      driver: createNodeSqliteDriver(),
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const cachedV1 = makeTask('tsk_race', 'Race Task', {
        ref: 'T-901',
        description: 'Version 1 text',
        version: 1,
        etag: '"etag-v1"',
      });
      const cachedDeleted = makeTask('tsk_gone', 'Soon Deleted Task', {
        ref: 'T-902',
        version: 1,
        etag: '"etag-gone"',
      });

      const seedApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/tasks/columns') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [makeStage('col_inbox', 'Inbox')] },
              };
            }
            if (url === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today_count: 0, upcoming_count: 0, due_today_count: 0, overdue_count: 0 },
              };
            }
            if (url === '/api/v1/tasks/tags') {
              return { response: new Response(null, { status: 200 }), data: { items: [] } };
            }
            if (url === '/api/v1/tasks') {
              const view = String(opts?.params?.query?.view ?? '');
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: view === 'board' ? [cachedV1, cachedDeleted] : [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      await runTasksBackgroundPrefetch({
        apiClient: seedApi,
        cacheStore,
        timezone: 'UTC',
      });

      // Part 1: Hold detail GET, open Markdown editor on cached v1, deliver live v2, then save -> 412 conflict!
      const liveV2Def = createDeferred<{ response: Response; data: TaskResource }>();
      const seenIfMatchHeaders: (string | undefined)[] = [];
      const conflictApi = {
        GET: jest.fn((url: string, opts?: { params?: { path?: { id?: string } } }) => {
          if (url === '/api/v1/tasks/{id}' && opts?.params?.path?.id === 'T-901') {
            return liveV2Def.promise;
          }
          if (url === '/api/v1/tasks/{id}' && opts?.params?.path?.id === 'tsk_race') {
            return Promise.resolve({
              response: new Response(null, { status: 200 }),
              data: makeTask('tsk_race', 'Race Task', {
                ref: 'T-901',
                description: 'Remote device v2 text',
                version: 2,
                etag: '"etag-v2"',
              }),
            });
          }
          return Promise.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [] },
          });
        }),
        PATCH: jest.fn(
          async (_url: string, opts?: { params?: { header?: { 'If-Match'?: string } } }) => {
            const ifMatch = opts?.params?.header?.['If-Match'];
            seenIfMatchHeaders.push(ifMatch);
            if (ifMatch !== '"etag-v2"') {
              return {
                response: new Response(null, { status: 412 }),
                error: {
                  type: 'urn:outpost:error:precondition_failed',
                  title: 'Precondition Failed',
                  status: 412,
                  detail: 'ETag mismatch',
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: cachedV1,
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const conflictRender = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc}>
              <TaskDetailPane
                task={null}
                taskIdOrRef="T-901"
                stages={[makeStage('col_inbox', 'Inbox')]}
                knownTasks={[]}
                today="2026-12-24"
                timezone="UTC"
                presentation="panel"
                apiClient={conflictApi}
                cacheStore={cacheStore}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Cached v1 renders immediately while live v2 detail is still pending.
        await waitFor(() => {
          expect(screen.getByDisplayValue('Race Task')).toBeTruthy();
        });

        // User taps description to open Markdown editor while still on cached v1.
        await act(async () => {
          fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
        });
        expect(screen.getByTestId('task-detail-markdown-editor-overlay')).toBeTruthy();

        // While editor is open, live v2 arrives from another device with a newer etag & description!
        await act(async () => {
          liveV2Def.resolve({
            response: new Response(null, { status: 200 }),
            data: makeTask('tsk_race', 'Race Task', {
              ref: 'T-901',
              description: 'Remote device v2 text',
              version: 2,
              etag: '"etag-v2"',
            }),
          });
        });

        // User edits text in the editor and closes (Done) -> must send v1's etag and trigger 412 conflict!
        await act(async () => {
          mockEditorBridge.triggerDocChange('Local edit based on v1', 1);
          fireEvent.press(screen.getByTestId('md-sheet-done'));
        });

        await waitFor(() => {
          expect(seenIfMatchHeaders).toEqual(['"etag-v1"']);
          expect(screen.getByTestId('task-desc-conflict-modal')).toBeTruthy();
        });
      } finally {
        await conflictRender.unmount();
      }

      // Part 2: Task seeded from SQLite gets 404 from live server -> clears seeded task & evicts cache.db row.
      const notFoundDef = createDeferred<{ response: Response; error: unknown }>();
      const notFoundApi = {
        GET: jest.fn((url: string) => {
          if (url === '/api/v1/tasks/{id}') {
            return notFoundDef.promise;
          }
          return Promise.resolve({
            response: new Response(null, { status: 200 }),
            data: { items: [] },
          });
        }),
      } as unknown as OutpostApiClient;

      const qc404 = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const render404 = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc404}>
              <TaskDetailPane
                task={null}
                taskIdOrRef="T-902"
                stages={[makeStage('col_inbox', 'Inbox')]}
                knownTasks={[]}
                today="2026-12-24"
                timezone="UTC"
                presentation="panel"
                apiClient={notFoundApi}
                cacheStore={cacheStore}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByDisplayValue('Soon Deleted Task')).toBeTruthy();
        });

        await act(async () => {
          notFoundDef.resolve({
            response: new Response(null, { status: 404 }),
            error: {
              type: 'urn:outpost:error:not_found',
              title: 'Not Found',
              status: 404,
              detail: 'Task not found',
            },
          });
        });

        await waitFor(() => {
          expect(screen.getByText('Task not found.')).toBeTruthy();
        });
        expect(await getCachedTaskItem(cacheStore, 'tsk_gone')).toBeNull();
      } finally {
        await render404.unmount();
        qc404.clear();
      }
    } finally {
      qc.clear();
      await cacheStore.close();
    }
  });
});
