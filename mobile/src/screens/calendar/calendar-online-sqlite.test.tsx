import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { APIError, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import {
  createStaticWorkspaceRuntime,
  WorkspaceRuntimeProvider,
  type ActiveWorkspace,
  type MobileAppStores,
} from '@/core';
import {
  createDiskFullGuard,
  getCachedCalendarEvent,
  openCacheDatabase,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createMobileAppStores } from '@/stores';
import { runCalendarBackgroundPrefetch } from '@/sync/calendar-background-prefetch';
import { ThemeProvider } from '@/theme';

import { CalendarScreen } from './CalendarScreen';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarTaskResource,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  fetchBirthdayOccurrencesRange,
  fetchCalendarOccurrencesRange,
  readCachedBirthdaysFromDb,
  resetCalendarViewPreferences,
  toCalendarCachedOccurrenceInput,
  useCalendarBirthdaysQuery,
  useCalendarCalendarsQuery,
  useCalendarEventDetailQuery,
  useCalendarOccurrencesQuery,
  useCalendarTasksQuery,
  writeCachedBirthdaysToDb,
  writeCachedCalendarsToDb,
  type CalendarEventDocument,
} from './calendar-queries';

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

function makeCalendar(id: string, name: string): CalendarResource {
  return {
    id,
    name,
    slug: id,
    color: '#3b82f6',
    order: 0,
    hidden: false,
    read_only: false,
    dav_exposed: true,
    etag: `"c-${id}"`,
  };
}

function makeOccurrence(
  id: string,
  summary: string,
  start: string,
  end: string,
  extra: Partial<CalendarEventResource> = {},
): CalendarEventResource {
  return {
    id,
    calendar_id: 'cal_work',
    summary,
    start,
    end,
    editable_start: true,
    recurring: false,
    etag: `"e-${id}"`,
    ...extra,
  };
}

function makeEventDocument(
  id: string,
  summary: string,
  extra: Partial<CalendarEventDocument> = {},
): CalendarEventDocument {
  return {
    id,
    calendar_id: 'cal_work',
    summary,
    description: `Details for ${summary}`,
    location: 'Room 4A',
    start: '2026-12-20T15:00:00Z',
    end: '2026-12-20T16:00:00Z',
    wall_start: '2026-12-20T15:00:00',
    wall_end: '2026-12-20T16:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    alarm_offsets: null,
    attendees: null,
    can_counter: false,
    other_alarms: 0,
    etag: `"doc-${id}"`,
    ...extra,
  };
}

function makeCalendarTask(
  id: string,
  title: string,
  dueDate: string,
  extra: Partial<CalendarTaskResource> = {},
): CalendarTaskResource {
  return {
    id,
    task_number: 12,
    ref: `T-${id}`,
    column_id: 'col_inbox',
    title,
    description: `Task ${title}`,
    priority: 'medium',
    due_date: dueDate,
    position: 'a0',
    has_recurrence: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    version: 1,
    etag: `"t-${id}"`,
    ...extra,
  };
}

function createTestCalendarAppStores(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient,
): MobileAppStores {
  return createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
    httpTransport: {
      instanceUrl: 'https://outpost.local',
      getAccessToken: () => 'tok_test',
      fetchImpl: fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard,
    getPreferences: async () => ({
      calendar_timezone: 'UTC',
      show_hidden_files: false,
      mail_conversation_grouping: true,
      mail_hidden_views: [],
    }),
    registerSessionTeardown: () => () => undefined,
  });
}

describe('Online SQLite-first Mobile Calendar reads & 370-day batching (#1405)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetCalendarViewPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-online-sqlite-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('paints calendars, occurrences, event detail, birthdays, and Tasks calendar items immediately from cache.db while online with HTTP pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedCal = makeCalendar('cal_work', 'Cached Work Calendar');
      const liveCal = makeCalendar('cal_work', 'Live Work Calendar');
      const cachedOcc = makeOccurrence(
        'evt_cached',
        'Cached Quarterly Review',
        '2026-12-20T14:00:00Z',
        '2026-12-20T15:00:00Z',
      );
      const liveOcc = makeOccurrence(
        'evt_live',
        'Live Quarterly Review',
        '2026-12-20T14:00:00Z',
        '2026-12-20T15:00:00Z',
      );
      const cachedDetail = makeEventDocument('evt_cached', 'Cached Event Detail', {
        location: 'Cached Conference Room',
      });
      const liveDetail = makeEventDocument('evt_cached', 'Live Event Detail', {
        location: 'Live Conference Room',
      });
      const cachedBday: BirthdayOccurrence = {
        contact_id: 'cnt_ada',
        summary: 'Ada Lovelace (Cached)',
        date: '2026-12-20',
      };
      const liveBday: BirthdayOccurrence = {
        contact_id: 'cnt_ada',
        summary: 'Ada Lovelace (Live)',
        date: '2026-12-20',
      };
      const cachedTask = makeCalendarTask('task_1', 'Cached Calendar Task', '2026-12-20');
      const liveTask = makeCalendarTask('task_1', 'Live Calendar Task', '2026-12-20', {
        version: 2,
      });

      await writeCachedCalendarsToDb(cacheStore, [cachedCal]);
      await upsertCachedCalendarOccurrences(cacheStore, [
        toCalendarCachedOccurrenceInput(cachedOcc, 'UTC'),
      ]);
      await upsertCachedCalendarEvents(cacheStore, [
        {
          eventId: cachedDetail.id,
          recurrenceId: '',
          calendarId: cachedDetail.calendar_id,
          payload: cachedDetail,
          etag: cachedDetail.etag,
        },
      ]);
      await writeCachedBirthdaysToDb(cacheStore, [cachedBday], {
        from: '2026-12-01',
        to: '2026-12-31',
      });

      const calendarsGate = createDeferred<void>();
      const occurrencesGate = createDeferred<void>();
      const detailGate = createDeferred<void>();
      const birthdaysGate = createDeferred<void>();
      const tasksGate = createDeferred<void>();

      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/calendars') {
            await calendarsGate.promise;
            return { response: new Response(null, { status: 200 }), data: { items: [liveCal] } };
          }
          if (url === '/api/v1/calendar/occurrences') {
            await occurrencesGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveOcc], incomplete: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/calendar/events/{id}') {
            await detailGate.promise;
            return { response: new Response(null, { status: 200 }), data: liveDetail };
          }
          if (url === '/api/v1/calendar/birthdays') {
            await birthdaysGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveBday], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/tasks') {
            await tasksGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveTask], has_more: false, next_cursor: null },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const stores = createTestCalendarAppStores(cacheStore, apiClient);
      await stores.tasks.upsertCachedTasks([cachedTask]);
      await stores.tasks.ingestSearchHits(
        [
          {
            taskId: 'task_fts',
            taskNumber: 13,
            ref: 'T-13',
            columnId: 'col_inbox',
            title: 'Cached FTS Fallback Task',
            dueDate: '2026-12-22',
          },
        ],
        { fenceToken: stores.tasks.captureFenceToken() },
      );

      const runtime = createStaticWorkspaceRuntime({
        activeWorkspace: {
          stores,
        },
      });

      function Probe() {
        const cals = useCalendarCalendarsQuery(apiClient, { cacheStore, isOffline: false });
        const occs = useCalendarOccurrencesQuery(apiClient, {
          start: '2026-12-01',
          end: '2027-01-01',
          timezone: 'UTC',
          cacheStore,
          isOffline: false,
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        });
        const detail = useCalendarEventDetailQuery(apiClient, 'evt_cached', {
          cacheStore,
          isOffline: false,
        });
        const bdays = useCalendarBirthdaysQuery(apiClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          cacheStore,
          isOffline: false,
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        });
        const tasks = useCalendarTasksQuery(apiClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          isOffline: false,
        });

        return (
          <View>
            <Text testID="cal-name">{cals.data?.[0]?.name ?? 'none'}</Text>
            <Text testID="occ-summary">{occs.data?.items?.[0]?.summary ?? 'none'}</Text>
            <Text testID="detail-location">{detail.data?.location ?? 'none'}</Text>
            <Text testID="bday-summary">{bdays.data?.[0]?.summary ?? 'none'}</Text>
            <Text testID="task-titles">
              {(tasks.data ?? []).map((t) => t.title).join('|') || 'none'}
            </Text>
          </View>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <Probe />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      try {
        // Every Calendar read paints immediately from cache.db (including both bulk and
        // search-index fallback rows from stores.tasks.readCalendarRange) while all 5 live HTTP calls are held.
        await waitFor(() => {
          expect(screen.getByTestId('cal-name').props.children).toBe('Cached Work Calendar');
          expect(screen.getByTestId('occ-summary').props.children).toBe('Cached Quarterly Review');
          expect(screen.getByTestId('detail-location').props.children).toBe(
            'Cached Conference Room',
          );
          expect(screen.getByTestId('bday-summary').props.children).toBe('Ada Lovelace (Cached)');
          expect(screen.getByTestId('task-titles').props.children).toBe(
            'Cached Calendar Task|Cached FTS Fallback Task',
          );
        });

        // Release live HTTP responses: all 5 reconcile quietly to live server data.
        calendarsGate.resolve();
        occurrencesGate.resolve();
        detailGate.resolve();
        birthdaysGate.resolve();
        tasksGate.resolve();

        await waitFor(() => {
          expect(screen.getByTestId('cal-name').props.children).toBe('Live Work Calendar');
          expect(screen.getByTestId('occ-summary').props.children).toBe('Live Quarterly Review');
          expect(screen.getByTestId('detail-location').props.children).toBe('Live Conference Room');
          expect(screen.getByTestId('bday-summary').props.children).toBe('Ada Lovelace (Live)');
          expect(screen.getByTestId('task-titles').props.children).toBe('Live Calendar Task');
        });

        // Live hydration persisted the updated Task back into stores.tasks.
        await waitFor(async () => {
          const persisted = await stores.tasks.readCalendarRange({
            from: '2026-12-01',
            to: '2026-12-31',
          });
          expect(persisted.find((t) => t.id === 'task_1')?.title).toBe('Live Calendar Task');
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('uses 370-day batched chunks + limit 1000 for occurrences and 369-day chunks + limit 200 for birthdays when calendar_occurrence_batch is advertised, falling back to legacy 90d/60d chunks otherwise', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const occCalls: Record<string, unknown>[] = [];
      const bdayCalls: Record<string, unknown>[] = [];

      const apiClient = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            const query = opts?.params?.query ?? {};
            if (url === '/api/v1/calendars') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [makeCalendar('cal_work', 'Work')] },
              };
            }
            if (url === '/api/v1/calendar/occurrences') {
              occCalls.push(query);
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], incomplete: false, next_cursor: null },
              };
            }
            if (url === '/api/v1/calendar/birthdays') {
              bdayCalls.push(query);
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [{ contact_id: 'cnt_1', summary: 'Maya', date: '2026-06-15' }],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      // 1. With calendar_occurrence_batch: 365-day range fits in a single request!
      await fetchCalendarOccurrencesRange(apiClient, {
        start: '2026-01-01',
        end: '2027-01-01',
        timezone: 'UTC',
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
      });
      expect(occCalls).toHaveLength(1);
      expect(occCalls[0]).toMatchObject({
        start: '2026-01-01',
        end: '2027-01-01',
        limit: 1000,
      });

      await fetchBirthdayOccurrencesRange(apiClient, {
        from: '2026-01-01',
        to: '2026-12-31',
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        cacheStore,
      });
      expect(bdayCalls).toHaveLength(1);
      expect(bdayCalls[0]).toMatchObject({
        from: '2026-01-01',
        to: '2026-12-31',
        limit: 200,
      });

      // Persisted into cache.db for subsequent online/offline reads.
      const cachedBdays = await readCachedBirthdaysFromDb(cacheStore, {
        from: '2026-06-01',
        to: '2026-06-30',
      });
      expect(cachedBdays).toEqual([{ contact_id: 'cnt_1', summary: 'Maya', date: '2026-06-15' }]);

      // 2. Without calendar_occurrence_batch: falls back to legacy 90-day & 60-day chunks.
      occCalls.length = 0;
      bdayCalls.length = 0;

      await fetchCalendarOccurrencesRange(apiClient, {
        start: '2026-01-01',
        end: '2027-01-01',
        timezone: 'UTC',
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      });
      expect(occCalls.length).toBeGreaterThanOrEqual(4);
      expect(occCalls[0]?.limit).toBeUndefined();

      await fetchBirthdayOccurrencesRange(apiClient, {
        from: '2026-01-01',
        to: '2026-12-31',
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      });
      expect(bdayCalls.length).toBeGreaterThanOrEqual(6);

      // 3. Background ±1y prefetch uses 2 batched 370-day chunks (+ batched birthdays) when capability is present.
      occCalls.length = 0;
      bdayCalls.length = 0;
      const prefetchStores = createTestCalendarAppStores(cacheStore, apiClient);
      const prefetchRes = await runCalendarBackgroundPrefetch({
        stores: prefetchStores,
        timezone: 'UTC',
        budget: 'full',
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
      });
      expect(prefetchRes.failedSteps).toEqual([]);
      expect(occCalls).toHaveLength(2);
      expect(occCalls[0]?.limit).toBe(1000);
      expect(bdayCalls).toHaveLength(2);
      expect(bdayCalls[0]?.limit).toBe(200);
    } finally {
      await cacheStore.close();
    }
  });

  it('evicts stale cached event detail on live 404 and never overwrites a fully-covered in-memory occurrence window with older SQLite rows', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const staleDetail = makeEventDocument('evt_deleted', 'Deleted Event');
      await upsertCachedCalendarEvents(cacheStore, [
        {
          eventId: staleDetail.id,
          recurrenceId: '',
          calendarId: staleDetail.calendar_id,
          payload: staleDetail,
          etag: staleDetail.etag,
        },
      ]);

      const staleOcc = makeOccurrence(
        'evt_stale_disk',
        'Stale Disk Event',
        '2026-12-20T10:00:00Z',
        '2026-12-20T11:00:00Z',
      );
      await upsertCachedCalendarOccurrences(cacheStore, [
        toCalendarCachedOccurrenceInput(staleOcc, 'UTC'),
      ]);

      const detailGate = createDeferred<void>();
      const occGate = createDeferred<void>();

      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/calendar/events/{id}') {
            await detailGate.promise;
            throw new APIError(404, 'not_found', 'Event not found');
          }
          if (url === '/api/v1/calendar/occurrences') {
            await occGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], incomplete: false, next_cursor: null },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      // Seed a fresher overlapping RAM window covering the entire Dec 2026 range (with optimistic edit).
      queryClient.setQueryData(CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-15', 'UTC'), {
        items: [
          makeOccurrence(
            'evt_optimistic',
            'Optimistic In-Memory Event',
            '2026-12-20T10:00:00Z',
            '2026-12-20T11:00:00Z',
          ),
        ],
        incomplete: false,
      });

      function Probe() {
        const detail = useCalendarEventDetailQuery(apiClient, 'evt_deleted', {
          cacheStore,
          isOffline: false,
        });
        const occs = useCalendarOccurrencesQuery(apiClient, {
          start: '2026-12-10',
          end: '2026-12-25',
          timezone: 'UTC',
          cacheStore,
          isOffline: false,
        });
        return (
          <View>
            <Text testID="detail-state">
              {detail.isError ? 'error' : (detail.data?.summary ?? 'empty')}
            </Text>
            <Text testID="occ-list">
              {(occs.data?.items ?? []).map((item) => item.summary).join('|') || 'empty'}
            </Text>
          </View>
        );
      }

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        // Detail initially paints from cache.db; occurrences keep the fresher RAM window without being clobbered by stale SQLite.
        await waitFor(() => {
          expect(screen.getByTestId('detail-state').props.children).toBe('Deleted Event');
          expect(screen.getByTestId('occ-list').props.children).toBe('Optimistic In-Memory Event');
        });

        // Resolve 404 on detail: evicted from SQLite and QueryClient cache cleared.
        detailGate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('detail-state').props.children).toBe('error');
        });
        expect(await getCachedCalendarEvent(cacheStore, 'evt_deleted', '')).toBeNull();
        expect(
          queryClient.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_deleted', '')),
        ).toBeUndefined();

        occGate.resolve();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('renders CalendarScreen online immediately from cache.db while live HTTP is pending and reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const fixedNow = new Date('2026-12-20T12:00:00.000Z');
      const workCal = makeCalendar('cal_work', 'Work');
      await writeCachedCalendarsToDb(cacheStore, [workCal]);
      await upsertCachedCalendarOccurrences(cacheStore, [
        toCalendarCachedOccurrenceInput(
          makeOccurrence(
            'evt_screen_cached',
            'Instant Online Cached Event',
            '2026-12-20T15:00:00Z',
            '2026-12-20T16:00:00Z',
          ),
          'UTC',
        ),
      ]);

      const occGate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/calendars') {
            return { response: new Response(null, { status: 200 }), data: { items: [workCal] } };
          }
          if (url === '/api/v1/calendar/occurrences') {
            await occGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeOccurrence(
                    'evt_screen_live',
                    'Reconciled Live Event',
                    '2026-12-20T15:00:00Z',
                    '2026-12-20T16:00:00Z',
                  ),
                ],
                incomplete: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/me/preferences') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                calendar_timezone: 'UTC',
                calendar_birthdays_enabled: true,
                calendar_birthdays_visible: true,
                calendar_tasks_enabled: true,
                calendar_tasks_visible: true,
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <CalendarScreen
                apiClient={apiClient}
                cacheStore={cacheStore}
                capabilities={[MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH]}
                isOffline={false}
                now={fixedNow}
                deviceTimeZone="UTC"
                initialView="agenda"
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Instant Online Cached Event')).toBeTruthy();
        });
        expect(screen.queryByText('Reconciled Live Event')).toBeNull();

        occGate.resolve();
        await waitFor(() => {
          expect(screen.getByText('Reconciled Live Event')).toBeTruthy();
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('does not seed a series master document under an uncached occurrence key while online, and evicts both master and occurrence on 404', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const masterDoc = makeEventDocument('evt_series', 'Weekly Standup', {
        recurring: true,
        participation: 'accepted',
      });
      await upsertCachedCalendarEvents(cacheStore, [
        {
          eventId: masterDoc.id,
          recurrenceId: '',
          calendarId: masterDoc.calendar_id,
          payload: masterDoc,
          etag: masterDoc.etag,
        },
      ]);

      const gate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async () => {
          await gate.promise;
          throw new APIError(404, 'not_found', 'Event not found');
        }),
      } as unknown as OutpostApiClient;

      function Probe() {
        const detail = useCalendarEventDetailQuery(apiClient, 'evt_series', {
          recurrenceId: '20261227T150000Z',
          cacheStore,
          isOffline: false,
        });
        return (
          <Text testID="occ-detail-state">
            {detail.isError ? 'error' : (detail.data?.participation ?? 'pending')}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        // Wait for the live occurrence request to start and verify master RSVP was NOT seeded.
        await waitFor(() => {
          expect(apiClient.GET).toHaveBeenCalledTimes(1);
        });
        expect(screen.getByTestId('occ-detail-state').props.children).toBe('pending');

        // Resolve 404: the whole series master row is evicted from calendar_cached_events.
        gate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('occ-detail-state').props.children).toBe('error');
        });
        expect(await getCachedCalendarEvent(cacheStore, 'evt_series', '')).toBeNull();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('falls back cleanly to online-only apiClient when stores === null, re-seeds when stores becomes ready, and reads stores.tasks.readCalendarRange offline', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-tasks-fallback.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const hydratingGate = createDeferred<void>();
      const hydratingTask = makeCalendarTask(
        'task_hydrating',
        'Hydrating Online Task',
        '2026-12-20',
      );
      const onlineClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/tasks') {
            await hydratingGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [hydratingTask], has_more: false, next_cursor: null },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const stores = createTestCalendarAppStores(cacheStore, onlineClient);
      await stores.tasks.upsertCachedTasks([
        makeCalendarTask('task_ready_bulk', 'Ready Bulk Task', '2026-12-20'),
      ]);
      await stores.tasks.ingestSearchHits(
        [
          {
            taskId: 'task_ready_fts',
            taskNumber: 99,
            ref: 'T-99',
            columnId: 'col_inbox',
            title: 'Ready FTS Task',
            dueDate: '2026-12-21',
          },
        ],
        { fenceToken: stores.tasks.captureFenceToken() },
      );

      // 1. Start in `signed_in_hydrating` (stores === null): online fetch starts cleanly,
      //    and transitioning to `ready` triggers frame-1 cache seeding via seedVersion while HTTP is still pending.
      const runtime = createStaticWorkspaceRuntime({
        signedInSession: { apiClient: onlineClient },
      });
      const baseSnapshot = runtime.getSnapshot();
      const baseSession = baseSnapshot.signedInSession!;

      function TasksProbe({ isOffline = false }: { readonly isOffline?: boolean }) {
        const tasks = useCalendarTasksQuery(onlineClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          isOffline,
        });
        return (
          <Text testID="tasks-fallback-probe">
            {(tasks.data ?? []).map((t) => t.title).join('|') || 'pending'}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <TasksProbe />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      try {
        await waitFor(() => {
          expect(onlineClient.GET).toHaveBeenCalledTimes(1);
        });
        expect(screen.getByTestId('tasks-fallback-probe').props.children).toBe('pending');

        // Transition runtime to `ready` with real stores while HTTP is still held:
        // useSeedQueryFromCache re-triggers and paints cached bulk + FTS tasks immediately.
        await act(async () => {
          runtime.setPhase({
            kind: 'ready',
            scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
            session: baseSession,
            workspace: {
              scope: {
                instanceUrl: 'https://outpost.local',
                familyId: 'fam_cal',
                userId: 'usr_cal',
              },
              stores,
            } as unknown as ActiveWorkspace,
          });
        });

        await waitFor(() => {
          expect(screen.getByTestId('tasks-fallback-probe').props.children).toBe(
            'Ready Bulk Task|Ready FTS Task',
          );
        });

        // Release HTTP: online-only fallback fetch settles quietly to live server data.
        hydratingGate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('tasks-fallback-probe').props.children).toBe(
            'Hydrating Online Task',
          );
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }

      // 2. Pure stores === null online-only fetch (never transitions to ready) still resolves cleanly.
      const onlineOnlyClient = {
        GET: jest.fn(async () => ({
          response: new Response(null, { status: 200 }),
          data: {
            items: [makeCalendarTask('task_online_only', 'Online Only Task', '2026-12-20')],
            has_more: false,
            next_cursor: null,
          },
        })),
      } as unknown as OutpostApiClient;

      function OnlineOnlyProbe() {
        const tasks = useCalendarTasksQuery(onlineOnlyClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          tasksStore: null,
          isOffline: false,
        });
        return (
          <Text testID="online-only-tasks">
            {(tasks.data ?? []).map((t) => t.title).join('|') || 'pending'}
          </Text>
        );
      }

      const onlineOnlyQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const onlineOnlyView = await render(
        <QueryClientProvider client={onlineOnlyQC}>
          <OnlineOnlyProbe />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByTestId('online-only-tasks').props.children).toBe('Online Only Task');
        });
        expect(onlineOnlyClient.GET).toHaveBeenCalledTimes(1);
      } finally {
        await onlineOnlyView.unmount();
        onlineOnlyQC.clear();
      }

      // 3. Offline read uses stores.tasks.readCalendarRange (bulk + FTS) with zero network calls.
      const offlineApiClient = {
        GET: jest.fn(async (url: string) => {
          throw new Error(`Network must not be called offline: ${url}`);
        }),
      } as unknown as OutpostApiClient;

      function OfflineProbe() {
        const tasks = useCalendarTasksQuery(offlineApiClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          isOffline: true,
        });
        return (
          <Text testID="offline-tasks">
            {(tasks.data ?? []).map((t) => t.title).join('|') || 'empty'}
          </Text>
        );
      }

      const offlineQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const offlineView = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={offlineQC}>
            <OfflineProbe />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByTestId('offline-tasks').props.children).toBe(
            'Ready Bulk Task|Ready FTS Task',
          );
        });
        expect(offlineApiClient.GET).not.toHaveBeenCalled();
      } finally {
        await offlineView.unmount();
        offlineQC.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('does not poison QueryClient with [] when offline in signed_in_hydrating (stores === null), so saved Tasks paint immediately once stores becomes ready', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-offline-cold-start.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const offlineFailingClient = {
        GET: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
      } as unknown as OutpostApiClient;

      const stores = createTestCalendarAppStores(cacheStore, offlineFailingClient);
      await stores.tasks.upsertCachedTasks([
        makeCalendarTask('task_offline_saved', 'Offline Saved Task', '2026-12-20'),
      ]);

      const runtime = createStaticWorkspaceRuntime({
        signedInSession: { apiClient: offlineFailingClient },
      });
      const baseSession = runtime.getSnapshot().signedInSession!;

      function ColdOfflineProbe() {
        const tasks = useCalendarTasksQuery(offlineFailingClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          isOffline: true,
        });
        return (
          <Text testID="cold-offline-tasks">
            {tasks.data
              ? tasks.data.map((t) => t.title).join('|') || 'empty-array'
              : tasks.isError
                ? 'error'
                : 'pending'}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <ColdOfflineProbe />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      try {
        // Offline fetch fails while stores === null; QueryClient stays undefined (not poisoned with []).
        await waitFor(() => {
          expect(screen.getByTestId('cold-offline-tasks').props.children).toBe('error');
        });
        expect(
          queryClient.getQueryData(CALENDAR_QUERY_KEYS.tasks('2026-12-01', '2026-12-31', 'UTC')),
        ).toBeUndefined();
        expect(offlineFailingClient.GET).toHaveBeenCalledTimes(1);

        // Once stores becomes ready, useSeedQueryFromCache paints the saved Task immediately with zero extra network calls.
        await act(async () => {
          runtime.setPhase({
            kind: 'ready',
            scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
            session: baseSession,
            workspace: {
              scope: {
                instanceUrl: 'https://outpost.local',
                familyId: 'fam_cal',
                userId: 'usr_cal',
              },
              stores,
            } as unknown as ActiveWorkspace,
          });
        });

        await waitFor(() => {
          expect(screen.getByTestId('cold-offline-tasks').props.children).toBe(
            'Offline Saved Task',
          );
        });
        expect(offlineFailingClient.GET).toHaveBeenCalledTimes(1);
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('re-triggers cache seeding via seedVersion when stores.tasks is replaced with a new store instance on the same query key', async () => {
    const { store: cacheStoreA } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-store-a.db'),
      driver: createNodeSqliteDriver(),
    });
    const { store: cacheStoreB } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-store-b.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const httpGate = createDeferred<void>();
      const pendingClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/tasks') {
            await httpGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [makeCalendarTask('task_live_b', 'Live Store B Task', '2026-12-20')],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const rawStoresA = createTestCalendarAppStores(cacheStoreA, pendingClient);
      const rawStoresB = createTestCalendarAppStores(cacheStoreB, pendingClient);
      await rawStoresB.tasks.upsertCachedTasks([
        makeCalendarTask('task_cached_b', 'Store B Cached Task', '2026-12-20'),
      ]);

      const readASpy = jest.fn(rawStoresA.tasks.readCalendarRange);
      const readBSpy = jest.fn(rawStoresB.tasks.readCalendarRange);
      const storesA: MobileAppStores = {
        ...rawStoresA,
        tasks: { ...rawStoresA.tasks, readCalendarRange: readASpy },
      };
      const storesB: MobileAppStores = {
        ...rawStoresB,
        tasks: { ...rawStoresB.tasks, readCalendarRange: readBSpy },
      };

      const runtime = createStaticWorkspaceRuntime({
        activeWorkspace: { stores: storesA },
      });
      const baseSession = runtime.getSnapshot().signedInSession!;

      function StoreSwapProbe() {
        const tasks = useCalendarTasksQuery(pendingClient, {
          from: '2026-12-01',
          to: '2026-12-31',
          timezone: 'UTC',
          isOffline: false,
        });
        return (
          <Text testID="store-swap-tasks">
            {(tasks.data ?? []).map((t) => t.title).join('|') || 'pending'}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <StoreSwapProbe />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      try {
        // Store A is already ready (`enabled === true`), reads empty cache, and keeps UI pending while HTTP is held.
        await waitFor(() => {
          expect(readASpy).toHaveBeenCalledTimes(1);
        });
        expect(screen.getByTestId('store-swap-tasks').props.children).toBe('pending');

        // Replace storesA with storesB on the exact same query key (`enabled` remains true; only seedVersion changes).
        await act(async () => {
          runtime.setPhase({
            kind: 'ready',
            scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
            session: baseSession,
            workspace: {
              scope: {
                instanceUrl: 'https://outpost.local',
                familyId: 'fam_cal',
                userId: 'usr_cal',
              },
              stores: storesB,
            } as unknown as ActiveWorkspace,
          });
        });

        await waitFor(() => {
          expect(readBSpy).toHaveBeenCalledTimes(1);
          expect(screen.getByTestId('store-swap-tasks').props.children).toBe('Store B Cached Task');
        });

        // Release HTTP: live response still reconciles cleanly.
        httpGate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('store-swap-tasks').props.children).toBe('Live Store B Task');
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStoreA.close();
      await cacheStoreB.close();
    }
  });
});
