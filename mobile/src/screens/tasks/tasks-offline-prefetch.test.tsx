import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { TasksReadThroughStore } from '@/stores';
import { ThemeProvider } from '@/theme';

import { TasksScreen } from './TasksScreen';
import { resetTasksListPreferences } from './tasks-queries';
import type { TaskColumnResource, TaskResource } from './types';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

const fixedNow = () => new Date('2026-12-20T12:00:00.000Z');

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

describe('TasksScreen offline & network-fallback wiring onto stores.tasks (#1701)', () => {
  beforeEach(() => {
    resetTasksListPreferences();
  });

  it('opens Today, Upcoming, All Tasks, and Archive offline from stores.tasks with zero network calls and falls back on network failure', async () => {
    const inboxStage: TaskColumnResource = {
      id: 'col_inbox',
      name: 'Inbox',
      position: 'a0',
      role: 'inbox',
      task_count: 2,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      etag: '"s1"',
    };
    const todayTask = makeTask('t_today', 'Prefetched Today Task', { due_date: '2026-12-20' });
    const upcomingTask = makeTask('t_upcoming', 'Prefetched Upcoming Task', {
      start_date: '2026-12-23',
      due_date: '2026-12-25',
    });
    const archivedTask = makeTask('t_archived', 'Prefetched Archived Task', {
      completed_at: '2026-12-18T10:00:00Z',
      archived_at: '2026-12-19T10:00:00Z',
    });

    const networkError = new TypeError('Network request failed');
    const tasksStore = {
      readStages: jest.fn(async () => [inboxStage]),
      readCounts: jest.fn(async () => ({
        due_today_count: 1,
        overdue_count: 0,
        today_count: 1,
        upcoming_count: 1,
      })),
      readTags: jest.fn(async () => []),
      readView: jest.fn(async (view: 'all' | 'today' | 'upcoming') => {
        if (view === 'today') return [todayTask];
        if (view === 'upcoming') return [upcomingTask];
        return [todayTask, upcomingTask];
      }),
      readArchivePage1: jest.fn(async () => ({
        items: [archivedTask],
        has_more: false,
        next_cursor: null,
      })),
      fetchStages: jest.fn(async () => {
        throw networkError;
      }),
      fetchCounts: jest.fn(async () => {
        throw networkError;
      }),
      fetchTags: jest.fn(async () => {
        throw networkError;
      }),
      fetchView: jest.fn(async () => {
        throw networkError;
      }),
      fetchPaged: jest.fn(async () => {
        throw networkError;
      }),
    } as unknown as TasksReadThroughStore;

    const offlineApiClient = {
      GET: jest.fn(async (url: string) => {
        throw new Error(`Network must not be called while offline: ${url}`);
      }),
    } as unknown as OutpostApiClient;

    const offlineCases: readonly {
      readonly view: 'today' | 'upcoming' | 'all' | 'archive';
      readonly expectedTitles: readonly string[];
    }[] = [
      { view: 'today', expectedTitles: ['Prefetched Today Task'] },
      { view: 'upcoming', expectedTitles: ['Prefetched Upcoming Task'] },
      {
        view: 'all',
        expectedTitles: ['Prefetched Today Task', 'Prefetched Upcoming Task'],
      },
      { view: 'archive', expectedTitles: ['Prefetched Archived Task'] },
    ];

    for (const c of offlineCases) {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const rendered = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc}>
              <TasksScreen
                apiClient={offlineApiClient}
                tasksStore={tasksStore}
                isOffline
                timezone="UTC"
                now={fixedNow}
                initialView={c.view}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => {
          for (const title of c.expectedTitles) {
            expect(screen.getByText(title)).toBeTruthy();
          }
        });
      } finally {
        await rendered.unmount();
        qc.clear();
      }
    }

    expect(offlineApiClient.GET).not.toHaveBeenCalled();

    // Network failure while online falls back cleanly to stores.tasks local reads.
    const networkFailClient = {
      GET: jest.fn(async () => {
        throw networkError;
      }),
    } as unknown as OutpostApiClient;
    const fallbackQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const fallbackRendered = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={fallbackQc}>
            <TasksScreen
              apiClient={networkFailClient}
              tasksStore={tasksStore}
              isOffline={false}
              timezone="UTC"
              now={fixedNow}
              initialView="today"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Today Task')).toBeTruthy();
      });
    } finally {
      await fallbackRendered.unmount();
      fallbackQc.clear();
    }
  });
});
