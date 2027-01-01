import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import { createStaticWorkspaceRuntime, WorkspaceRuntimeProvider } from '@/core';
import { createDiskFullGuard, openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createMobileAppStores } from '@/stores';
import { runCalendarBackgroundPrefetch } from '@/sync/calendar-background-prefetch';
import { ThemeProvider } from '@/theme';

import { CalendarScreen } from './CalendarScreen';
import { resetCalendarViewPreferences } from './calendar-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

const WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work Schedule',
  slug: 'work',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"c1"',
};

function makeStores(
  cacheStore: Awaited<ReturnType<typeof openCacheDatabase>>['store'],
  apiClient: OutpostApiClient,
) {
  return createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.local', familyId: 'fam_cal', userId: 'usr_cal' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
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
}

describe('CalendarScreen offline & prefetch wiring onto stores.calendar (#1723)', () => {
  beforeEach(() => {
    resetCalendarViewPreferences();
  });

  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it('hydrates an unvisited offline CalendarScreen from runCalendarBackgroundPrefetch via stores.calendar, falls back on network failure, and refreshes on reconnect', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    const fixedNow = new Date('2026-12-20T12:00:00.000Z');

    let serverMode: 'prefetch' | 'offline_err' | 'reconnected' = 'prefetch';
    const apiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (serverMode === 'offline_err') {
          throw new TypeError('Network request failed');
        }
        if (url === '/api/v1/calendars') {
          return { response: new Response(null, { status: 200 }), data: { items: [WORK_CAL] } };
        }
        if (url === '/api/v1/calendar/occurrences') {
          const start = opts?.params?.query?.start ?? '';
          const end = opts?.params?.query?.end ?? '';
          const inWindow = start <= '2026-12-20' && end > '2026-12-20';
          const items = inWindow
            ? [
                {
                  id: serverMode === 'reconnected' ? 'evt_reconnected' : 'evt_prefetched_today',
                  calendar_id: 'cal_work',
                  summary:
                    serverMode === 'reconnected'
                      ? 'Fresh After Reconnect'
                      : 'Prefetched Board Review',
                  start: '2026-12-20T15:00:00Z',
                  end: '2026-12-20T16:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: serverMode === 'reconnected' ? '"e-fresh"' : '"e-prefetched"',
                },
              ]
            : [];
          return {
            response: new Response(null, { status: 200 }),
            data: { items, incomplete: false, next_cursor: null },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    try {
      // 1. Headless background prefetch warms stores.calendar.
      const stores = makeStores(cacheStore, apiClient);
      const prefetchRes = await runCalendarBackgroundPrefetch({
        stores,
        timezone: 'UTC',
        budget: 'full',
        now: () => fixedNow.getTime(),
      });
      expect(prefetchRes.stoppedOnDiskFull).toBe(false);
      expect(prefetchRes.failedSteps).toEqual([]);

      // 2. Unvisited CalendarScreen opens offline via stores.calendar with zero network calls.
      const offlineApi = {
        GET: jest.fn(async (url: string) => {
          throw new Error(`Network must not be called offline: ${url}`);
        }),
      } as unknown as OutpostApiClient;
      const offlineRuntime = createStaticWorkspaceRuntime({
        activeWorkspace: { stores: makeStores(cacheStore, offlineApi) },
      });
      const offlineQc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const offlineView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <WorkspaceRuntimeProvider runtime={offlineRuntime}>
              <QueryClientProvider client={offlineQc}>
                <CalendarScreen
                  apiClient={offlineApi}
                  isOffline
                  now={fixedNow}
                  deviceTimeZone="UTC"
                  initialView="agenda"
                />
              </QueryClientProvider>
            </WorkspaceRuntimeProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('Prefetched Board Review')).toBeTruthy();
        });
        expect(offlineApi.GET).not.toHaveBeenCalled();
      } finally {
        await offlineView.unmount();
        offlineQc.clear();
      }

      // 3. Transient network error while online falls back to stores.calendar and refreshes on reconnect.
      serverMode = 'offline_err';
      const reconnectRuntime = createStaticWorkspaceRuntime({
        activeWorkspace: { stores: makeStores(cacheStore, apiClient) },
      });
      const reconnectQc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const reconnectView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <WorkspaceRuntimeProvider runtime={reconnectRuntime}>
              <QueryClientProvider client={reconnectQc}>
                <CalendarScreen
                  apiClient={apiClient}
                  isOffline={false}
                  now={fixedNow}
                  deviceTimeZone="UTC"
                  initialView="agenda"
                />
              </QueryClientProvider>
            </WorkspaceRuntimeProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('Prefetched Board Review')).toBeTruthy();
        });
        serverMode = 'reconnected';
        await act(async () => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        await waitFor(() => {
          expect(screen.getByText('Fresh After Reconnect')).toBeTruthy();
        });
      } finally {
        await reconnectView.unmount();
        reconnectQc.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });
});
