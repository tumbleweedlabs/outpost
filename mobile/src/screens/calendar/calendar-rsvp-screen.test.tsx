import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { CalendarScreen } from './CalendarScreen';
import { resetCalendarViewPreferences } from './calendar-queries';

type CalendarTrashItemResource = components['schemas']['CalendarTrashItemResource'];
type CalendarTrashRestoreDocument = components['schemas']['CalendarTrashRestoreDocument'];

const LOCAL_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

const RSVP_V2_CAPS = [
  MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
  MOBILE_CAPABILITIES.CALENDAR_TRASH,
  MOBILE_CAPABILITIES.CALENDAR_RSVP_V2,
] as const;

function makeTrashedDeclinedItem(
  overrides: Partial<CalendarTrashItemResource> = {},
): CalendarTrashItemResource {
  return {
    id: 'evt_trashed_declined',
    calendar_id: LOCAL_CAL.id,
    calendar_name: LOCAL_CAL.name,
    calendar_color: LOCAL_CAL.color,
    summary: 'Vendor Demo',
    starts_at: '2026-12-28T17:00:00Z',
    ends_at: '2026-12-28T18:00:00Z',
    deleted_at: '2026-12-26T00:00:00Z',
    trash_kind: 'event',
    trash_reason: 'decline',
    ...overrides,
  };
}

function makeRestoreResponse(
  overrides: Partial<CalendarTrashRestoreDocument> = {},
): CalendarTrashRestoreDocument {
  return {
    id: 'evt_trashed_declined',
    calendar_id: LOCAL_CAL.id,
    summary: 'Vendor Demo',
    start: '2026-12-28T17:00:00Z',
    end: '2026-12-28T18:00:00Z',
    wall_start: '2026-12-28T17:00:00',
    wall_end: '2026-12-28T18:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"restored-1"',
    icalendar: '',
    alarm_offsets: [],
    other_alarms: 0,
    attendees: ['me@example.com'],
    can_counter: false,
    participation: 'declined',
    organizer: 'vendor@external.org',
    was_declined: true,
    is_past: false,
    organizer_cancelled: false,
    reconciliation_incomplete: false,
    ...overrides,
  };
}

const activeQueryClients: QueryClient[] = [];

async function renderScreen(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeQueryClients.push(client);
  const width = 1024;
  const height = 768;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  await render(
    <QueryClientProvider client={client}>
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width, height },
          insets: { top: 20, left: 0, right: 0, bottom: 20 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          {ui}
          <ToastHost />
        </ThemeProvider>
      </SafeAreaProvider>
    </QueryClientProvider>,
  );
  return { queryClient: client };
}

function buildCalendarScreenApi(options: {
  readonly trashItems: readonly CalendarTrashItemResource[];
  readonly restoreResponseById: Readonly<Record<string, CalendarTrashRestoreDocument>>;
  readonly onRespond?: (path: string, opts: unknown) => void;
}) {
  return {
    GET: jest.fn(async (reqPath: string) => {
      if (reqPath === '/api/v1/calendars') {
        return {
          data: { items: [LOCAL_CAL] },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }
      if (reqPath === '/api/v1/calendar/trash') {
        return {
          data: {
            items: [...options.trashItems],
            has_more: false,
            next_cursor: null,
            retention_days: 30,
          },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }
      if (reqPath === '/api/v1/calendar/trash/calendars') {
        return {
          data: { items: [], has_more: false, next_cursor: null, retention_days: 30 },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }
      if (reqPath === '/api/v1/preferences') {
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }
      return {
        data: { items: [], has_more: false, next_cursor: null },
        response: { ok: true, status: 200, headers: new Headers() },
      };
    }),
    POST: jest.fn(
      async (reqPath: string, opts: { params?: { path?: { id?: string } }; body?: unknown }) => {
        if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
          const id = opts?.params?.path?.id ?? '';
          return {
            data: options.restoreResponseById[id] ?? makeRestoreResponse({ id }),
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/events/{id}/response') {
          options.onRespond?.(reqPath, opts);
          return {
            data: makeRestoreResponse({ participation: 'accepted', etag: '"restored-2"' }),
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      },
    ),
  } as unknown as OutpostApiClient;
}

describe('Ticket #1435 — CalendarScreen Trash restore reconciliation & persistent toast', () => {
  afterEach(async () => {
    await cleanup();
    while (activeQueryClients.length > 0) {
      activeQueryClients.pop()?.clear();
    }
    resetCalendarViewPreferences();
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('restoring a non-past declined event from Calendar Trash shows persistent "Restored. You\'d declined this." toast and sends Accept on tap', async () => {
    const respondCalls: unknown[] = [];
    const apiClient = buildCalendarScreenApi({
      trashItems: [makeTrashedDeclinedItem()],
      restoreResponseById: {
        evt_trashed_declined: makeRestoreResponse(),
      },
      onRespond: (_path, opts) => respondCalls.push(opts),
    });

    await renderScreen(
      <CalendarScreen
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        initialDate="2026-12-28"
        initialView="agenda"
        isOffline={false}
      />,
    );

    // Open Calendar Trash from drawer
    await fireEvent.press(await screen.findByTestId('calendar-drawer-trash'));
    expect(await screen.findByTestId('calendar-trash-row-evt_trashed_declined')).toBeTruthy();
    expect(screen.getByText('Declined')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-trash-restore-evt_trashed_declined'));

    expect(await screen.findByText("Restored. You'd declined this.")).toBeTruthy();
    await fireEvent.press(screen.getByTestId('toast-action-accept'));

    await waitFor(() => {
      expect(respondCalls).toHaveLength(1);
    });
    expect(respondCalls[0]).toMatchObject({
      params: expect.objectContaining({
        path: { id: 'evt_trashed_declined' },
      }),
      body: { status: 'accepted' },
    });
  });

  it('shows canceled message (never "Event restored") when restoring an organizer_cancelled item and skips RSVP toast for past items', async () => {
    const apiClient = buildCalendarScreenApi({
      trashItems: [
        makeTrashedDeclinedItem({ id: 'evt_cancelled', summary: 'Canceled Sync' }),
        makeTrashedDeclinedItem({ id: 'evt_past', summary: 'Last Month Meeting' }),
      ],
      restoreResponseById: {
        evt_cancelled: makeRestoreResponse({
          id: 'evt_cancelled',
          summary: 'Canceled Sync',
          organizer_cancelled: true,
        }),
        evt_past: makeRestoreResponse({
          id: 'evt_past',
          summary: 'Last Month Meeting',
          was_declined: true,
          is_past: true,
          organizer_cancelled: false,
        }),
      },
    });

    await renderScreen(
      <CalendarScreen
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        initialDate="2026-12-28"
        initialView="agenda"
        isOffline={false}
      />,
    );

    await fireEvent.press(await screen.findByTestId('calendar-drawer-trash'));
    await fireEvent.press(await screen.findByTestId('calendar-trash-restore-evt_cancelled'));

    expect(await screen.findByText('This event was canceled by the organizer.')).toBeTruthy();
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
    expect(screen.queryByText(/Event restored/i)).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-trash-restore-evt_past'));
    await waitFor(() => {
      expect(apiClient.POST).toHaveBeenCalledWith(
        '/api/v1/calendar/trash/{id}/restore',
        expect.objectContaining({ params: { path: { id: 'evt_past' } } }),
      );
    });
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
  });

  it('tapping Undo after declining an event in CalendarScreen triggers restore reconciliation and shows persistent "Restored. You\'d declined this." toast', async () => {
    const inviteEvent = {
      id: 'evt_agenda_inv_1',
      calendar_id: LOCAL_CAL.id,
      summary: 'Design Critique',
      start: '2026-12-28T17:00:00Z',
      end: '2026-12-28T18:00:00Z',
      wall_start: '2026-12-28T17:00:00',
      wall_end: '2026-12-28T18:00:00',
      timezone: 'UTC',
      availability: 'busy' as const,
      editable_start: true,
      recurring: false,
      etag: '"inv-e1"',
      icalendar: '',
      alarm_offsets: [],
      other_alarms: 0,
      attendees: ['me@example.com'],
      attendee_statuses: [
        { email: 'me@example.com', name: 'Me', is_self: true, status: 'needs_action' as const },
      ],
      can_counter: false,
      participation: 'needs_action' as const,
      organizer: 'lead@external.org',
      has_guests: false,
      following_task_count: 0,
    };

    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return {
            data: { items: [LOCAL_CAL] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return {
            data: { items: [inviteEvent], has_more: false, next_cursor: null },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return {
            data: inviteEvent,
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/mail/accounts') {
          return {
            data: {
              items: [{ id: 'mac_1', email: 'me@example.com', has_smtp: true, state: 'ready' }],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/mail/identities') {
          return {
            data: {
              items: [
                { id: 'sid_1', account_id: 'mac_1', email: 'me@example.com', is_primary: true },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/preferences') {
          return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return {
          data: { items: [], has_more: false, next_cursor: null },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      POST: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendar/events/{id}/response') {
          return {
            data: { ...inviteEvent, participation: 'declined' },
            response: {
              ok: true,
              status: 200,
              headers: new Headers({ 'X-Outpost-Trash-Id': 'evt_agenda_inv_1' }),
            },
          };
        }
        if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
          return {
            data: makeRestoreResponse({
              id: 'evt_agenda_inv_1',
              summary: 'Design Critique',
            }),
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderScreen(
      <CalendarScreen
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        initialDate="2026-12-28"
        initialView="agenda"
        isOffline={false}
      />,
    );

    // Open event detail in tablet side panel
    await fireEvent.press(await screen.findByText('Design Critique'));
    await fireEvent.press(await screen.findByTestId('calendar-rsvp-declined'));
    await fireEvent.press(await screen.findByTestId('decline-option-send'));

    // Undo toast appears in CalendarScreen
    const undoBtn = await screen.findByText('Undo');
    await fireEvent.press(undoBtn);

    // Restoring pops the persistent "Restored. You'd declined this." toast
    expect(await screen.findByText("Restored. You'd declined this.")).toBeTruthy();
    expect(screen.getByTestId('toast-action-accept')).toBeTruthy();
    expect(screen.getByTestId('toast-action-maybe')).toBeTruthy();
    expect(screen.getByTestId('toast-action-keep-private')).toBeTruthy();
  });
});
