import { APIError, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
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
import { clearPendingOpenInAppTargets, emitOverlayOpenInApp } from '@/navigation';
import { createDiskFullGuard, openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createMobileAppStores,
  type CalendarReadThroughStore,
  type CalendarStoreFetchResult,
  type TasksReadThroughStore,
  type TasksStoreFetchResult,
} from '@/stores';
import { ThemeProvider } from '@/theme';

import { CalendarEventDetailPane } from './CalendarEventDetailPane';
import { CalendarScreen } from './CalendarScreen';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarTaskResource,
  ProjectedEventItem,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  fetchCalendarEventDetail,
  resetCalendarViewPreferences,
  useCalendarBirthdaysQuery,
  useCalendarCalendarsQuery,
  useCalendarEventDetailQuery,
  useCalendarOccurrencesQuery,
  useCalendarTasksQuery,
  type CalendarEventDocument,
  type CalendarOccurrencesRangeResult,
} from './calendar-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

function createDeferred<T>() {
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

function calFetchOk<T>(data: T): CalendarStoreFetchResult<T> {
  return { data, latestSeq: null, cacheCommitted: false, cacheWriteOutcome: 'scheduled' };
}

function taskFetchOk<T>(data: T): TasksStoreFetchResult<T> {
  return { data, latestSeq: null, cacheCommitted: false, cacheWriteOutcome: 'scheduled' };
}

function createMockCalendarStore(
  overrides: Partial<CalendarReadThroughStore> = {},
): CalendarReadThroughStore {
  return {
    readCalendars: jest.fn(async () => []),
    readOccurrencesRange: jest.fn(async () => ({ items: [], incomplete: false })),
    readBirthdaysRange: jest.fn(async () => []),
    readEventDetail: jest.fn(async () => null),
    fetchCalendars: jest.fn(async () => calFetchOk([])),
    fetchOccurrencesRange: jest.fn(async () => calFetchOk({ items: [], incomplete: false })),
    fetchBirthdaysRange: jest.fn(async () => calFetchOk([])),
    fetchEventDetail: jest.fn(async () => calFetchOk(makeEventDocument('evt_default', 'Default'))),
    captureFenceToken: jest.fn(() => 0 as never),
    captureGeneration: jest.fn(() => 0),
    upsertCachedEventDocuments: jest.fn(async () => ({ ok: true }) as never),
    upsertCachedOccurrences: jest.fn(async () => ({ ok: true }) as never),
    evictEvents: jest.fn(async () => ({ ok: true }) as never),
    evictCalendars: jest.fn(async () => ({ ok: true }) as never),
    ingestSearchHits: jest.fn(async () => ({ ok: true }) as never),
    reconcileSyncChanges: jest.fn(async () => ({}) as never),
    prefetchBackground: jest.fn(async () => ({}) as never),
    warmReminderPush: jest.fn(async () => ({}) as never),
    ...overrides,
  };
}

function createMockTasksStore(
  overrides: Partial<TasksReadThroughStore> = {},
): TasksReadThroughStore {
  return {
    readCalendarRange: jest.fn(async () => []),
    fetchCalendarRange: jest.fn(async () => taskFetchOk([])),
    ...overrides,
  } as unknown as TasksReadThroughStore;
}

describe('Calendar query hooks & screen wiring onto stores.calendar (#1723)', () => {
  beforeEach(() => {
    resetCalendarViewPreferences();
    clearPendingOpenInAppTargets();
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    clearPendingOpenInAppTargets();
    jest.restoreAllMocks();
  });

  it('seeds all 4 Calendar hooks + Tasks hook from WorkspaceRuntimeProvider via useSeedQueryFromCache and passes backgroundCacheWrite: true on live fetches', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const calsDef = createDeferred<CalendarStoreFetchResult<readonly CalendarResource[]>>();
    const occsDef = createDeferred<CalendarStoreFetchResult<CalendarOccurrencesRangeResult>>();
    const bdaysDef = createDeferred<CalendarStoreFetchResult<readonly BirthdayOccurrence[]>>();
    const detailDef = createDeferred<CalendarStoreFetchResult<CalendarEventDocument>>();
    const tasksDef = createDeferred<TasksStoreFetchResult<readonly CalendarTaskResource[]>>();

    const calendarStore = createMockCalendarStore({
      readCalendars: jest.fn(async () => [makeCalendar('cal_work', 'Cached Work')]),
      readOccurrencesRange: jest.fn(async () => ({
        items: [
          makeOccurrence(
            'evt_cached',
            'Cached Quarterly Review',
            '2026-12-20T14:00:00Z',
            '2026-12-20T15:00:00Z',
          ),
        ],
        incomplete: false,
      })),
      readBirthdaysRange: jest.fn(async () => [
        { contact_id: 'cnt_ada', summary: 'Ada (Cached)', date: '2026-12-20' },
      ]),
      readEventDetail: jest.fn(async () =>
        makeEventDocument('evt_cached', 'Cached Detail', { location: 'Cached Room' }),
      ),
      fetchCalendars: jest.fn(() => calsDef.promise),
      fetchOccurrencesRange: jest.fn(() => occsDef.promise),
      fetchBirthdaysRange: jest.fn(() => bdaysDef.promise),
      fetchEventDetail: jest.fn(() => detailDef.promise),
    });

    const tasksStore = createMockTasksStore({
      readCalendarRange: jest.fn(async () => [
        makeCalendarTask('task_1', 'Cached Calendar Task', '2026-12-20'),
      ]),
      fetchCalendarRange: jest.fn(() => tasksDef.promise),
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: {
        stores: { calendar: calendarStore, tasks: tasksStore } as unknown as MobileAppStores,
      },
    });

    function Probe() {
      const cals = useCalendarCalendarsQuery(apiClient, { isOffline: false });
      const occs = useCalendarOccurrencesQuery(apiClient, {
        start: '2026-12-01',
        end: '2027-01-01',
        timezone: 'UTC',
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        isOffline: false,
      });
      const bdays = useCalendarBirthdaysQuery(apiClient, {
        from: '2026-12-01',
        to: '2026-12-31',
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        isOffline: false,
      });
      const detail = useCalendarEventDetailQuery(apiClient, 'evt_cached', {
        recurrenceId: '20261220T140000Z',
        isOffline: false,
      });
      const tasks = useCalendarTasksQuery(apiClient, {
        from: '2026-12-01',
        to: '2026-12-31',
        timezone: 'UTC',
        isOffline: false,
      });

      return (
        <View>
          <Text testID="cals">{cals.data?.[0]?.name ?? 'loading'}</Text>
          <Text testID="occs">{occs.data?.items?.[0]?.summary ?? 'loading'}</Text>
          <Text testID="bdays">{bdays.data?.[0]?.summary ?? 'loading'}</Text>
          <Text testID="detail">{detail.data?.location ?? 'loading'}</Text>
          <Text testID="tasks">{tasks.data?.[0]?.title ?? 'loading'}</Text>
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
      await waitFor(() => {
        expect(screen.getByTestId('cals').props.children).toBe('Cached Work');
        expect(screen.getByTestId('occs').props.children).toBe('Cached Quarterly Review');
        expect(screen.getByTestId('bdays').props.children).toBe('Ada (Cached)');
        expect(screen.getByTestId('detail').props.children).toBe('Cached Room');
        expect(screen.getByTestId('tasks').props.children).toBe('Cached Calendar Task');
      });

      // Online event detail seeding MUST forbid master fallback and search-index synthesis so an
      // occurrence never flashes unstripped series-master participation or a thin search-index row.
      expect(calendarStore.readEventDetail).toHaveBeenCalledWith('evt_cached', {
        recurrenceId: '20261220T140000Z',
        allowMasterFallback: false,
        fallbackToSearchIndex: false,
      });
      expect(calendarStore.fetchCalendars).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(calendarStore.fetchOccurrencesRange).toHaveBeenCalledWith(
        expect.objectContaining({
          start: '2026-12-01',
          end: '2027-01-01',
          timezone: 'UTC',
          backgroundCacheWrite: true,
        }),
      );
      expect(calendarStore.fetchBirthdaysRange).toHaveBeenCalledWith(
        expect.objectContaining({
          from: '2026-12-01',
          to: '2026-12-31',
          backgroundCacheWrite: true,
        }),
      );
      expect(calendarStore.fetchEventDetail).toHaveBeenCalledWith(
        'evt_cached',
        expect.objectContaining({
          recurrenceId: '20261220T140000Z',
          backgroundCacheWrite: true,
        }),
      );
      expect(tasksStore.fetchCalendarRange).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(apiClient.GET).not.toHaveBeenCalled();

      await act(async () => {
        calsDef.resolve(calFetchOk([makeCalendar('cal_work', 'Live Work')]));
        occsDef.resolve(
          calFetchOk({
            items: [
              makeOccurrence(
                'evt_live',
                'Live Quarterly Review',
                '2026-12-20T14:00:00Z',
                '2026-12-20T15:00:00Z',
              ),
            ],
            incomplete: false,
          }),
        );
        bdaysDef.resolve(
          calFetchOk([{ contact_id: 'cnt_ada', summary: 'Ada (Live)', date: '2026-12-20' }]),
        );
        detailDef.resolve(
          calFetchOk(makeEventDocument('evt_cached', 'Live Detail', { location: 'Live Room' })),
        );
        tasksDef.resolve(
          taskFetchOk([makeCalendarTask('task_1', 'Live Calendar Task', '2026-12-20')]),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('cals').props.children).toBe('Live Work');
        expect(screen.getByTestId('occs').props.children).toBe('Live Quarterly Review');
        expect(screen.getByTestId('bdays').props.children).toBe('Ada (Live)');
        expect(screen.getByTestId('detail').props.children).toBe('Live Room');
        expect(screen.getByTestId('tasks').props.children).toBe('Live Calendar Task');
      });
    } finally {
      await rendered.unmount();
      qc.clear();
    }
  });

  it('guards fully-covered in-memory windows, clears seeded detail on 404, and uses allowMasterFallback: true only offline / on network fallback', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    qc.setQueryData(CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-15', 'UTC'), {
      items: [
        makeOccurrence(
          'evt_optimistic',
          'Optimistic RAM Event',
          '2026-12-20T10:00:00Z',
          '2026-12-20T11:00:00Z',
        ),
      ],
      incomplete: false,
    });

    const detail404Def = createDeferred<CalendarStoreFetchResult<CalendarEventDocument>>();
    const calendarStore = createMockCalendarStore({
      readOccurrencesRange: jest.fn(async () => ({
        items: [
          makeOccurrence(
            'evt_disk',
            'Stale Disk Event',
            '2026-12-20T10:00:00Z',
            '2026-12-20T11:00:00Z',
          ),
        ],
        incomplete: false,
      })),
      fetchOccurrencesRange: jest.fn(() => new Promise(() => undefined)),
      readEventDetail: jest.fn(async (eventId, opts) => {
        if (eventId === 'evt_gone') {
          return makeEventDocument('evt_gone', 'Soon Deleted');
        }
        if (eventId === 'evt_series') {
          return opts?.allowMasterFallback
            ? makeEventDocument('evt_series', 'Stripped Master Fallback', {
                recurring: true,
                can_counter: false,
              })
            : null;
        }
        return null;
      }),
      fetchEventDetail: jest.fn((eventId) => {
        if (eventId === 'evt_gone') return detail404Def.promise;
        return Promise.reject(new TypeError('Network request failed'));
      }),
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;

    function Probe() {
      const occs = useCalendarOccurrencesQuery(apiClient, {
        start: '2026-12-10',
        end: '2026-12-25',
        timezone: 'UTC',
        calendarStore,
      });
      const gone = useCalendarEventDetailQuery(apiClient, 'evt_gone', { calendarStore });
      const fallback = useCalendarEventDetailQuery(apiClient, 'evt_series', {
        recurrenceId: '20261227T150000Z',
        calendarStore,
      });
      return (
        <View>
          <Text testID="occs">{occs.data?.items?.map((i) => i.summary).join('|') ?? 'none'}</Text>
          <Text testID="gone">{gone.isError ? 'error' : (gone.data?.summary ?? 'none')}</Text>
          <Text testID="fallback">{fallback.data?.summary ?? 'none'}</Text>
        </View>
      );
    }

    const rendered = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('occs').props.children).toBe('Optimistic RAM Event');
        expect(screen.getByTestId('gone').props.children).toBe('Soon Deleted');
        expect(screen.getByTestId('fallback').props.children).toBe('Stripped Master Fallback');
      });

      // Fully-covered in-memory window skips stale SQLite read.
      expect(calendarStore.readOccurrencesRange).not.toHaveBeenCalled();

      // Series occurrence: online seed used allowMasterFallback: false, network-error fallback used
      // allowMasterFallback: true, and neither synthesizes a search-index document.
      expect(calendarStore.readEventDetail).toHaveBeenCalledWith('evt_series', {
        recurrenceId: '20261227T150000Z',
        allowMasterFallback: false,
        fallbackToSearchIndex: false,
      });
      expect(calendarStore.readEventDetail).toHaveBeenCalledWith('evt_series', {
        recurrenceId: '20261227T150000Z',
        allowMasterFallback: true,
        fallbackToSearchIndex: false,
      });

      // HTTP 404 clears the seeded QueryClient entry cleanly.
      await act(async () => {
        detail404Def.reject(new APIError(404, 'not_found', 'Event not found'));
      });
      await waitFor(() => {
        expect(screen.getByTestId('gone').props.children).toBe('error');
        expect(qc.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_gone', ''))).toBeUndefined();
      });
    } finally {
      await rendered.unmount();
      qc.clear();
    }
  });

  it('falls back to online-only apiClient when stores === null, never poisons QueryClient offline when stores === null, seeds on null -> ready, and re-seeds on store swap via seedVersion', async () => {
    // Part A: Online with stores === null -> hits apiClient directly.
    const onlineQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const onlineApi = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/calendars') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [makeCalendar('cal_1', 'Online Cal')] },
          };
        }
        if (url === '/api/v1/calendar/occurrences') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                makeOccurrence(
                  'evt_online',
                  'Online Occ',
                  '2026-12-20T14:00:00Z',
                  '2026-12-20T15:00:00Z',
                ),
              ],
              incomplete: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/calendar/birthdays') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [{ contact_id: 'cnt_1', summary: 'Online Bday', date: '2026-12-20' }],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/calendar/events/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: makeEventDocument('evt_online', 'Online Detail'),
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    function HookSuite({
      api,
      calendarStore,
      isOffline = false,
    }: {
      readonly api: OutpostApiClient | null;
      readonly calendarStore: CalendarReadThroughStore | null;
      readonly isOffline?: boolean;
    }) {
      const cals = useCalendarCalendarsQuery(api, { calendarStore, isOffline });
      const occs = useCalendarOccurrencesQuery(api, {
        start: '2026-12-01',
        end: '2027-01-01',
        timezone: 'UTC',
        calendarStore,
        isOffline,
      });
      const bdays = useCalendarBirthdaysQuery(api, {
        from: '2026-12-01',
        to: '2026-12-31',
        calendarStore,
        isOffline,
      });
      const detail = useCalendarEventDetailQuery(api, 'evt_online', { calendarStore, isOffline });
      return (
        <View>
          <Text testID="s-cals">{cals.data?.[0]?.name ?? 'empty'}</Text>
          <Text testID="s-occs">{occs.data?.items?.[0]?.summary ?? 'empty'}</Text>
          <Text testID="s-bdays">{bdays.data?.[0]?.summary ?? 'empty'}</Text>
          <Text testID="s-detail">{detail.data?.summary ?? 'empty'}</Text>
        </View>
      );
    }

    const onlineRender = await render(
      <QueryClientProvider client={onlineQc}>
        <HookSuite api={onlineApi} calendarStore={null} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('s-cals').props.children).toBe('Online Cal');
        expect(screen.getByTestId('s-occs').props.children).toBe('Online Occ');
        expect(screen.getByTestId('s-bdays').props.children).toBe('Online Bday');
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
    const offlineFailingApi = {
      GET: jest.fn(async () => {
        throw new TypeError('Network request failed');
      }),
    } as unknown as OutpostApiClient;
    onlineManager.setOnline(false);

    const storeA = createMockCalendarStore({
      readCalendars: jest.fn(async () => [makeCalendar('cal_a', 'StoreA Cal')]),
      readOccurrencesRange: jest.fn(async () => ({
        items: [
          makeOccurrence('evt_a', 'StoreA Occ', '2026-12-20T14:00:00Z', '2026-12-20T15:00:00Z'),
        ],
        incomplete: false,
      })),
      readBirthdaysRange: jest.fn(async () => [
        { contact_id: 'cnt_a', summary: 'StoreA Bday', date: '2026-12-20' },
      ]),
      readEventDetail: jest.fn(async () => makeEventDocument('evt_online', 'StoreA Detail')),
    });

    const offlineRender = await render(
      <QueryClientProvider client={offlineQc}>
        <HookSuite api={offlineFailingApi} calendarStore={null} isOffline />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(offlineQc.getQueryState(CALENDAR_QUERY_KEYS.calendars)?.status).toBe('error');
        expect(
          offlineQc.getQueryState(
            CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'UTC'),
          )?.status,
        ).toBe('error');
        expect(
          offlineQc.getQueryState(CALENDAR_QUERY_KEYS.birthdays('2026-12-01', '2026-12-31'))
            ?.status,
        ).toBe('error');
        expect(offlineQc.getQueryState(CALENDAR_QUERY_KEYS.eventDetail('evt_online'))?.status).toBe(
          'error',
        );
      });
      expect(offlineQc.getQueryData(CALENDAR_QUERY_KEYS.calendars)).toBeUndefined();
      expect(
        offlineQc.getQueryData(CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'UTC')),
      ).toBeUndefined();
      expect(
        offlineQc.getQueryData(CALENDAR_QUERY_KEYS.birthdays('2026-12-01', '2026-12-31')),
      ).toBeUndefined();
      expect(offlineQc.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_online'))).toBeUndefined();

      await offlineRender.rerender(
        <QueryClientProvider client={offlineQc}>
          <HookSuite api={offlineFailingApi} calendarStore={storeA} isOffline />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('s-cals').props.children).toBe('StoreA Cal');
        expect(screen.getByTestId('s-occs').props.children).toBe('StoreA Occ');
        expect(screen.getByTestId('s-bdays').props.children).toBe('StoreA Bday');
        expect(screen.getByTestId('s-detail').props.children).toBe('StoreA Detail');
      });
    } finally {
      await offlineRender.unmount();
      offlineQc.clear();
    }

    // Part C: Swapping store instance (emptyStoreA -> storeB) on the same query keys re-seeds via seedVersion.
    onlineManager.setOnline(true);
    const swapQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const swapApi = { GET: jest.fn() } as unknown as OutpostApiClient;
    const pendingFetch = () => new Promise<never>(() => undefined);
    const emptyStoreA = createMockCalendarStore({
      fetchCalendars: jest.fn(pendingFetch),
      fetchOccurrencesRange: jest.fn(pendingFetch),
      fetchBirthdaysRange: jest.fn(pendingFetch),
      fetchEventDetail: jest.fn(pendingFetch),
    });
    const storeB = createMockCalendarStore({
      readCalendars: jest.fn(async () => [makeCalendar('cal_b', 'StoreB Cal')]),
      readOccurrencesRange: jest.fn(async () => ({
        items: [
          makeOccurrence('evt_b', 'StoreB Occ', '2026-12-20T14:00:00Z', '2026-12-20T15:00:00Z'),
        ],
        incomplete: false,
      })),
      readBirthdaysRange: jest.fn(async () => [
        { contact_id: 'cnt_b', summary: 'StoreB Bday', date: '2026-12-20' },
      ]),
      readEventDetail: jest.fn(async () => makeEventDocument('evt_online', 'StoreB Detail')),
      fetchCalendars: jest.fn(pendingFetch),
      fetchOccurrencesRange: jest.fn(pendingFetch),
      fetchBirthdaysRange: jest.fn(pendingFetch),
      fetchEventDetail: jest.fn(pendingFetch),
    });

    const swapRender = await render(
      <QueryClientProvider client={swapQc}>
        <HookSuite api={swapApi} calendarStore={emptyStoreA} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(emptyStoreA.readCalendars).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readOccurrencesRange).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readBirthdaysRange).toHaveBeenCalledTimes(1);
        expect(emptyStoreA.readEventDetail).toHaveBeenCalledTimes(1);
      });

      await swapRender.rerender(
        <QueryClientProvider client={swapQc}>
          <HookSuite api={swapApi} calendarStore={storeB} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('s-cals').props.children).toBe('StoreB Cal');
        expect(screen.getByTestId('s-occs').props.children).toBe('StoreB Occ');
        expect(screen.getByTestId('s-bdays').props.children).toBe('StoreB Bday');
        expect(screen.getByTestId('s-detail').props.children).toBe('StoreB Detail');
      });
      expect(swapApi.GET).not.toHaveBeenCalled();
    } finally {
      await swapRender.unmount();
      swapQc.clear();
    }
  });

  it('wires CalendarEventDetailPane offline gating and CalendarScreen direct detail lookup onto stores.calendar', async () => {
    const workCal = makeCalendar('cal_work', 'Work');
    const detailDoc = makeEventDocument('evt_pane', 'Offline Pane Event', {
      location: 'Vault Room',
    });
    const navDoc = makeEventDocument('evt_nav', 'Deep Link Event', {
      start: '2026-12-22T15:00:00Z',
      end: '2026-12-22T16:00:00Z',
      wall_start: '2026-12-22T15:00:00',
      wall_end: '2026-12-22T16:00:00',
    });
    const calendarStore = createMockCalendarStore({
      readCalendars: jest.fn(async () => [workCal]),
      fetchCalendars: jest.fn(async () => calFetchOk([workCal])),
      fetchOccurrencesRange: jest.fn(async () =>
        calFetchOk({
          items: [
            makeOccurrence(
              'evt_nav',
              'Deep Link Event',
              '2026-12-22T15:00:00Z',
              '2026-12-22T16:00:00Z',
            ),
          ],
          incomplete: false,
        }),
      ),
      readEventDetail: jest.fn(async (eventId) => (eventId === 'evt_pane' ? detailDoc : null)),
      fetchEventDetail: jest.fn(async () => calFetchOk(navDoc)),
    });
    const tasksStore = createMockTasksStore();
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/me/preferences') {
          return {
            response: new Response(null, { status: 200 }),
            data: { calendar_timezone: 'UTC' },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    const runtime = createStaticWorkspaceRuntime({
      signedInSession: { apiClient },
      activeWorkspace: {
        stores: { calendar: calendarStore, tasks: tasksStore } as unknown as MobileAppStores,
      } as unknown as Partial<ActiveWorkspace>,
    });

    // 1. CalendarEventDetailPane gates offline reads on stores.calendar (no storage.cache needed).
    const paneQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const paneView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <WorkspaceRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={paneQc}>
              <CalendarEventDetailPane
                eventId="evt_pane"
                calendars={[workCal]}
                apiClient={null}
                isOffline
              />
            </QueryClientProvider>
          </WorkspaceRuntimeProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Offline Pane Event')).toBeTruthy();
        expect(screen.getByText('Vault Room')).toBeTruthy();
      });
      expect(calendarStore.readEventDetail).toHaveBeenCalledWith('evt_pane', {
        recurrenceId: null,
        allowMasterFallback: true,
        fallbackToSearchIndex: false,
      });
    } finally {
      await paneView.unmount();
      paneQc.clear();
    }

    // 2. CalendarScreen routes direct fetchCalendarEventDetail calls through stores.calendar.
    const screenQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const screenView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <WorkspaceRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={screenQc}>
              <CalendarScreen
                apiClient={apiClient}
                isOffline={false}
                now={new Date('2026-12-20T12:00:00Z')}
                deviceTimeZone="UTC"
                initialView="agenda"
              />
            </QueryClientProvider>
          </WorkspaceRuntimeProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await act(async () => {
        emitOverlayOpenInApp({
          appId: 'calendar',
          kind: 'calendar-event',
          id: 'evt_nav',
          canonicalPath: '/calendar/events/evt_nav',
        });
      });
      await waitFor(() => {
        expect(calendarStore.fetchEventDetail).toHaveBeenCalledWith(
          'evt_nav',
          expect.objectContaining({ recurrenceId: null, backgroundCacheWrite: true }),
        );
      });
      expect(
        (apiClient.GET as jest.Mock).mock.calls.some(
          ([url]) => url === '/api/v1/calendar/events/{id}',
        ),
      ).toBe(false);

      // Direct fetchCalendarEventDetail falls back cleanly to online-only apiClient when stores === null.
      const onlineOnlyApi = {
        GET: jest.fn(async () => ({
          response: new Response(null, { status: 200 }),
          data: navDoc,
        })),
      } as unknown as OutpostApiClient;
      const directDoc = await fetchCalendarEventDetail(onlineOnlyApi, 'evt_nav', {
        calendarStore: null,
      });
      expect(directDoc.summary).toBe('Deep Link Event');
      expect(onlineOnlyApi.GET).toHaveBeenCalledWith(
        '/api/v1/calendar/events/{id}',
        expect.objectContaining({ params: { path: { id: 'evt_nav' } } }),
      );
    } finally {
      await screenView.unmount();
      screenQc.clear();
    }
  });

  it('does not synthesize search-index rows into full event documents in useCalendarEventDetailQuery, keeping offline partial-doc Edit/Delete guards fail-closed', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    const workCal = makeCalendar('cal_work', 'Work');
    const guestOcc = makeOccurrence(
      'evt_guests_occ_only',
      'Board Review With Guests',
      '2026-12-20T15:00:00Z',
      '2026-12-20T16:00:00Z',
      { has_guests: true },
    );
    const offlineApi = {
      GET: jest.fn(async () => {
        throw new Error('offline');
      }),
    } as unknown as OutpostApiClient;

    try {
      const stores = createMobileAppStores({
        scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
        storage: { cache: cacheStore },
        apiClient: offlineApi,
        backgroundApiClient: offlineApi,
        getCapabilities: () => [],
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

      // Persist ONLY an occurrence row (populates calendar_cached_occurrences + calendar_search_items,
      // with NO full calendar_cached_events document).
      await stores.calendar.upsertCachedOccurrences([guestOcc], {
        timezone: 'UTC',
        calendarNameById: { cal_work: 'Work' },
      });

      // Confirm search-index row exists (readEventDetail with fallbackToSearchIndex: true finds it)
      // while fallbackToSearchIndex: false returns null.
      expect(
        await stores.calendar.readEventDetail(guestOcc.id, { fallbackToSearchIndex: true }),
      ).not.toBeNull();
      expect(
        await stores.calendar.readEventDetail(guestOcc.id, { fallbackToSearchIndex: false }),
      ).toBeNull();

      const runtime = createStaticWorkspaceRuntime({
        activeWorkspace: { stores },
      });
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const projectedItem: ProjectedEventItem = {
        kind: 'event',
        key: `event:${guestOcc.id}`,
        event: guestOcc,
        calendar: workCal,
        start: '2026-12-20T15:00:00',
        end: '2026-12-20T16:00:00',
        rawStart: guestOcc.start,
        rawEnd: guestOcc.end,
        firstDay: '2026-12-20',
        lastDay: '2026-12-20',
        allDay: false,
        color: workCal.color,
        calendarName: workCal.name,
        title: guestOcc.summary,
        location: null,
        recurring: false,
        readOnly: false,
        sourceZone: null,
      };

      const onEdit = jest.fn();
      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <WorkspaceRuntimeProvider runtime={runtime}>
              <QueryClientProvider client={qc}>
                <CalendarEventDetailPane
                  item={projectedItem}
                  calendars={[workCal]}
                  apiClient={null}
                  isOffline
                  onEdit={onEdit}
                />
              </QueryClientProvider>
            </WorkspaceRuntimeProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('calendar-detail-partial-notice')).toBeTruthy();
        });
        expect(
          screen.getByTestId('calendar-detail-edit-button').props.accessibilityState?.disabled,
        ).toBe(true);
        expect(
          screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
        ).toBe(true);
        expect(qc.getQueryData(CALENDAR_QUERY_KEYS.eventDetail(guestOcc.id, null))).toBeUndefined();
      } finally {
        await view.unmount();
        qc.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('rethrows online network errors in useCalendarCalendarsQuery when cached calendars are empty so error state surfaces', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    // Pre-populate QueryClient with an empty calendars array (`[]`), simulating an earlier empty response.
    qc.setQueryData<readonly CalendarResource[]>(CALENDAR_QUERY_KEYS.calendars, []);

    const calendarStore = createMockCalendarStore({
      readCalendars: jest.fn(async () => []),
      fetchCalendars: jest.fn(async () => {
        throw new TypeError('Network request failed');
      }),
    });
    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;

    function Probe() {
      const cals = useCalendarCalendarsQuery(apiClient, {
        calendarStore,
        isOffline: false,
      });
      return (
        <Text testID="online-empty-cal-status">
          {cals.isError ? `error:${cals.error.message}` : `ok:${cals.data?.length ?? 'none'}`}
        </Text>
      );
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('online-empty-cal-status').props.children).toBe(
          'error:Network request failed',
        );
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });
});
