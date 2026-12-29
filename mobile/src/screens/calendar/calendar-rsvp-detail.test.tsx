import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import {
  CALENDAR_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerCalendarReplayRules,
  type QueueAuthSession,
} from '@/queue';
import { createDurableWave2StagingStore, openDurableDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { CalendarEventDetailPane } from './CalendarEventDetailPane';
import type { CalendarSyncConnection } from './calendar-projection';

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
type CalendarTrashRestoreDocument = components['schemas']['CalendarTrashRestoreDocument'];

const SYNCED_GOOGLE_CAL: CalendarResource = {
  id: 'cal_google',
  name: 'Google Work',
  slug: 'google-work',
  color: '#16a34a',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: false,
  sync_connection_id: 'sync_google_1',
  etag: '"cal-google-1"',
};

const SYNCED_CALDAV_CAL: CalendarResource = {
  id: 'cal_icloud',
  name: 'iCloud Calendar',
  slug: 'icloud-calendar',
  color: '#0d9488',
  order: 1,
  hidden: false,
  read_only: false,
  dav_exposed: false,
  sync_connection_id: 'sync_caldav_1',
  etag: '"cal-icloud-1"',
};

const LOCAL_CAL: CalendarResource = {
  id: 'cal_local',
  name: 'Personal',
  slug: 'personal',
  color: '#3b82f6',
  order: 2,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-local-1"',
};

const GOOGLE_SYNC_CONN: CalendarSyncConnection = {
  id: 'sync_google_1',
  name: 'Google Work',
  kind: 'google',
  provider: 'google',
  calendar_id: '',
  origin: 'https://www.googleapis.com',
  refreshable: true,
  state: 'ready',
  account_label: 'alice@company.test',
};

const CALDAV_SYNC_CONN: CalendarSyncConnection = {
  id: 'sync_caldav_1',
  name: 'iCloud',
  kind: 'caldav',
  provider: 'icloud',
  calendar_id: '',
  origin: 'https://caldav.icloud.com',
  refreshable: true,
  state: 'ready',
  account_label: 'alice@icloud.test',
};

const RSVP_V2_CAPS = [
  MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
  MOBILE_CAPABILITIES.CALENDAR_TRASH,
  MOBILE_CAPABILITIES.CALENDAR_RSVP_V2,
] as const;

function makeReceivedInviteDoc(
  overrides: Partial<CalendarEventDocument> = {},
): CalendarEventDocument {
  return {
    id: 'evt_invite_1',
    calendar_id: SYNCED_GOOGLE_CAL.id,
    summary: 'Q1 Roadmap Review',
    start: '2026-12-28T17:00:00Z',
    end: '2026-12-28T18:00:00Z',
    wall_start: '2026-12-28T17:00:00',
    wall_end: '2026-12-28T18:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"inv-etag-1"',
    icalendar: '',
    alarm_offsets: [],
    other_alarms: 0,
    can_counter: false,
    organizer: 'organizer@external.org',
    participation: 'needs_action',
    has_guests: true,
    attendees: ['alice@company.test', 'bob@external.org', 'carol@external.org'],
    attendee_statuses: [
      { email: 'alice@company.test', name: 'Alice', is_self: true, status: 'needs_action' },
      { email: 'bob@external.org', name: 'Bob', is_self: false, status: 'accepted' },
      { email: 'carol@external.org', name: 'Carol', is_self: false, status: 'tentative' },
    ],
    following_task_count: 0,
    ...overrides,
  };
}

const activeQueryClients: QueryClient[] = [];

async function renderDetail(ui: React.ReactElement, width = 390) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeQueryClients.push(client);
  const height = 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  await render(
    <QueryClientProvider client={client}>
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width, height },
          insets: { top: 44, left: 0, right: 0, bottom: 34 },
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

async function createOfflineQueueHarness(capabilities: readonly string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-rsvp-detail-'));
  const driver = createNodeSqliteDriver();
  const db = await openDurableDatabase({
    driver,
    dbPath: path.join(dir, 'durable.db'),
  });
  const stagingStore = createDurableWave2StagingStore({ durableStore: db });
  const registry = createPendingChangesRegistry();
  registerCalendarReplayRules(registry, {
    stagingStore,
    getCapabilities: () => capabilities,
  });
  const authSession: QueueAuthSession = {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.test',
      familyId: 'fam_1',
      userId: 'usr_1',
      protocolStatus: 'compatible',
      capabilities: [...capabilities],
    },
    getAccessToken: () => 'tok_test',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_test',
      accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
    signOut: async () => undefined,
  };
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore: db,
    registry,
    authSession,
  });
  return {
    engine,
    stagingStore,
    dispose: async () => {
      engine.stop();
      await db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Ticket #1435 — CalendarEventDetailPane RSVP v2 & Delete Classification', () => {
  afterEach(async () => {
    await cleanup();
    while (activeQueryClients.length > 0) {
      activeQueryClients.pop()?.clear();
    }
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('REGRESSION: deleting a multi-guest Received Invitation on a synced Calendar shows the guest decline prompt and NEVER organizer cancellation copy', async () => {
    const deleteCalls: unknown[] = [];
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      DELETE: jest.fn(async (_path: string, opts: unknown) => {
        deleteCalls.push(opts);
        return {
          data: undefined,
          response: {
            ok: true,
            status: 204,
            headers: new Headers({ 'X-Outpost-Trash-Id': 'trash_multi_1' }),
          },
        };
      }),
    } as unknown as OutpostApiClient;

    const multiGuestSyncedInvite = makeReceivedInviteDoc({
      id: 'evt_multi_synced',
      calendar_id: SYNCED_GOOGLE_CAL.id,
      participation: 'accepted',
      has_guests: true,
    });

    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={multiGuestSyncedInvite}
        calendars={[SYNCED_GOOGLE_CAL]}
        syncConnections={[GOOGLE_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        ownEmails={['alice@company.test']}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));

    expect(await screen.findByText('Decline & send')).toBeTruthy();
    expect(screen.getByText('Decline with a note…')).toBeTruthy();
    expect(screen.getByText('Decline without notifying')).toBeTruthy();
    expect(screen.queryByText(/Notify guests about cancellation/i)).toBeNull();
    expect(screen.queryByText(/Delete & email guests/i)).toBeNull();

    await fireEvent.press(screen.getByTestId('decline-option-send'));
    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toMatchObject({
      params: expect.objectContaining({
        path: { id: 'evt_multi_synced' },
        header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      }),
      body: { notify: true },
    });
  });

  it('standardizes labels to Accept / Maybe / Decline when unanswered and collapses answered invites behind Edit RSVP', async () => {
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      POST: jest.fn(async () => ({
        data: makeReceivedInviteDoc({ participation: 'accepted', etag: '"inv-etag-2"' }),
        response: { ok: true, status: 200, headers: new Headers() },
      })),
    } as unknown as OutpostApiClient;

    // 1) Unanswered -> shows Accept / Maybe / Decline directly (never Yes / No)
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({ participation: 'needs_action' })}
        calendars={[SYNCED_GOOGLE_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );

    const rsvpBar = within(screen.getByTestId('calendar-detail-rsvp-bar'));
    expect(rsvpBar.getByText('Accept')).toBeTruthy();
    expect(rsvpBar.getByText('Maybe')).toBeTruthy();
    expect(rsvpBar.getByText('Decline')).toBeTruthy();
    expect(rsvpBar.queryByText('Yes')).toBeNull();
    expect(rsvpBar.queryByText('No')).toBeNull();
    expect(screen.queryByTestId('calendar-rsvp-edit-button')).toBeNull();

    // Tapping Accept collapses to "You're going" beside Edit RSVP
    await fireEvent.press(screen.getByTestId('calendar-rsvp-accepted'));
    expect(await screen.findByText("You're going")).toBeTruthy();
    expect(screen.getByTestId('calendar-rsvp-edit-button')).toBeTruthy();
    expect(screen.queryByTestId('calendar-rsvp-accepted')).toBeNull();

    // Tapping Edit RSVP reveals Accept / Maybe / Decline again
    await fireEvent.press(screen.getByTestId('calendar-rsvp-edit-button'));
    expect(screen.getByTestId('calendar-rsvp-accepted')).toBeTruthy();
    expect(screen.getByTestId('calendar-rsvp-tentative')).toBeTruthy();
    expect(screen.getByTestId('calendar-rsvp-declined')).toBeTruthy();

    await cleanup();

    // 2) Declined answered state shows "You declined" beside Edit RSVP
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({ participation: 'declined' })}
        calendars={[SYNCED_GOOGLE_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );
    expect(screen.getByText('You declined')).toBeTruthy();
    expect(screen.getByTestId('calendar-rsvp-edit-button')).toBeTruthy();
  });

  it('restricts recurring Received Invitation delete to This event only and All events (never following), shows CalDAV caveat, disables notify without SMTP, and skips prompt when already declined', async () => {
    const deleteMock = jest.fn(async (_path: string, _opts: unknown) => ({
      data: undefined,
      response: {
        ok: true,
        status: 204,
        headers: new Headers({ 'X-Outpost-Trash-Id': 'trash_occ_1' }),
      },
    }));
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/accounts') {
          return {
            data: {
              items: [{ id: 'mac_1', email: 'me@local.test', has_smtp: false, state: 'ready' }],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return {
          data: { items: [] },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    // 1) Recurring CalDAV Received Invitation -> 2 scopes only + CalDAV quiet caveat
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_rec_caldav',
          calendar_id: SYNCED_CALDAV_CAL.id,
          recurring: true,
          recurrence_id: '2026-12-28T17:00:00Z',
          participation: 'accepted',
        })}
        calendars={[SYNCED_CALDAV_CAL]}
        syncConnections={[CALDAV_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        ownEmails={['alice@icloud.test']}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(await screen.findByTestId('calendar-delete-scope-occurrence')).toBeTruthy();
    expect(screen.getByTestId('calendar-delete-scope-series')).toBeTruthy();
    expect(screen.queryByTestId('calendar-delete-scope-following')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-delete-scope-occurrence'));
    expect(await screen.findByTestId('decline-caldav-caveat')).toBeTruthy();
    expect(screen.getByText(/Some CalDAV servers still notify/i)).toBeTruthy();

    await cleanup();

    // 2) Local emailed invite without SMTP -> notify disabled, quiet decline enabled
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_local_nosmtp',
          calendar_id: LOCAL_CAL.id,
          participation: 'needs_action',
          attendees: ['me@local.test'],
          attendee_statuses: [
            { email: 'me@local.test', name: 'Me', is_self: true, status: 'needs_action' },
          ],
        })}
        calendars={[LOCAL_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        ownEmails={['me@local.test']}
      />,
    );

    await waitFor(() => {
      expect(apiClient.GET).toHaveBeenCalledWith('/api/v1/mail/accounts', expect.anything());
    });
    await fireEvent.press(screen.getByTestId('calendar-rsvp-declined'));
    expect(await screen.findByTestId('decline-notify-disabled-notice')).toBeTruthy();
    expect(screen.getByTestId('decline-option-send').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-note').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-quiet').props.accessibilityState?.disabled).toBe(
      false,
    );

    await cleanup();

    // 3) Already-declined Received Invitation deletes straight to Trash without re-prompting
    deleteMock.mockClear();
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_already_declined',
          calendar_id: LOCAL_CAL.id,
          participation: 'declined',
        })}
        calendars={[LOCAL_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
        ownEmails={['alice@company.test']}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(screen.queryByTestId('decline-option-send')).toBeNull();
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });
    // Plain DELETE with no decline JSON body
    expect(deleteMock.mock.calls[0]?.[1]).not.toHaveProperty('body');
  });

  it('wires offline single-event decline from Delete through enqueueCalendarEventDelete(..., { decline }) without followingTasksAction: "delete"', async () => {
    const harness = await createOfflineQueueHarness(RSVP_V2_CAPS);
    try {
      const doc = makeReceivedInviteDoc({
        id: 'evt_offline_decline_del',
        calendar_id: SYNCED_GOOGLE_CAL.id,
        participation: 'accepted',
        following_task_count: 2,
      });
      const onDeleted = jest.fn();

      await renderDetail(
        <CalendarEventDetailPane
          eventDocument={doc}
          calendars={[SYNCED_GOOGLE_CAL]}
          syncConnections={[GOOGLE_SYNC_CONN]}
          isOffline
          capabilities={RSVP_V2_CAPS}
          queueEngine={harness.engine}
          wave2StagingStore={harness.stagingStore}
          ownEmails={['alice@company.test']}
          onDeleted={onDeleted}
        />,
      );

      await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
      // Offline Received Invitation decline skips following-tasks delete prompt and goes straight to decline options
      expect(await screen.findByTestId('decline-option-note')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('decline-option-note'));
      await fireEvent.changeText(screen.getByTestId('decline-note-input'), 'Traveling');
      await fireEvent.press(screen.getByTestId('decline-note-submit'));

      await waitFor(() => {
        expect(onDeleted).toHaveBeenCalledWith(
          expect.objectContaining({
            eventId: 'evt_offline_decline_del',
            queuedOffline: true,
          }),
        );
      });

      const snap = await harness.engine.refreshSnapshot();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]!.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_RESPOND);
      expect(snap.items[0]!.payload).toMatchObject({
        serverEventId: 'evt_offline_decline_del',
        status: 'declined',
        comment: 'Traveling',
        isRecurring: false,
      });
    } finally {
      await harness.dispose();
    }
  });

  it('shows Undo toast after online decline and triggers persistent "Restored. You\'d declined this." toast on Undo', async () => {
    const restoreDoc: CalendarTrashRestoreDocument = {
      ...makeReceivedInviteDoc({
        id: 'evt_undo_decline',
        participation: 'declined',
        etag: '"etag-restored"',
      }),
      was_declined: true,
      is_past: false,
      organizer_cancelled: false,
    };
    const postMock = jest.fn(async (reqPath: string) => {
      if (reqPath === '/api/v1/calendar/events/{id}/response') {
        return {
          data: makeReceivedInviteDoc({ id: 'evt_undo_decline', participation: 'declined' }),
          response: {
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Outpost-Trash-Id': 'evt_undo_decline' }),
          },
        };
      }
      if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
        return {
          data: restoreDoc,
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }
      return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
    });
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      POST: postMock,
    } as unknown as OutpostApiClient;

    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_undo_decline',
          participation: 'needs_action',
        })}
        calendars={[SYNCED_GOOGLE_CAL]}
        syncConnections={[GOOGLE_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-rsvp-declined'));
    await fireEvent.press(await screen.findByTestId('decline-option-quiet'));

    // Trash toast with Undo appears
    const undoBtn = await screen.findByText('Undo');
    await fireEvent.press(undoBtn);

    // Undo restores and pops the persistent "Restored. You'd declined this." toast
    expect(await screen.findByText("Restored. You'd declined this.")).toBeTruthy();
    expect(screen.getByTestId('toast-action-accept')).toBeTruthy();
    expect(screen.getByTestId('toast-action-maybe')).toBeTruthy();
    expect(screen.getByTestId('toast-action-keep-private')).toBeTruthy();
  });

  it('gates RSVP v2 decline prompt cleanly on older Instances lacking calendar_rsvp_v2 without showing organizer cancellation copy', async () => {
    const postCalls: unknown[] = [];
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      POST: jest.fn(async (reqPath: string, opts: unknown) => {
        if (reqPath === '/api/v1/calendar/events/{id}/response') {
          postCalls.push(opts);
        }
        return {
          data: makeReceivedInviteDoc({ participation: 'declined' }),
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_legacy_server',
          calendar_id: SYNCED_GOOGLE_CAL.id,
          participation: 'needs_action',
          has_guests: true,
        })}
        calendars={[SYNCED_GOOGLE_CAL]}
        apiClient={apiClient}
        capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
      />,
    );

    // 1) Delete on multi-guest synced Received Invitation on older server NEVER shows organizer cancellation copy
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(await screen.findByTestId('calendar-delete-modal')).toBeTruthy();
    expect(screen.queryByText(/Notify guests about cancellation/i)).toBeNull();
    expect(screen.queryByText('Decline & send')).toBeNull();

    // Dismiss confirm sheet
    await fireEvent.press(screen.getByText('Cancel'));

    // 2) Tapping Decline on older server sends legacy { status: 'declined' } without opening v2 sheet or sending notify/comment
    await fireEvent.press(screen.getByTestId('calendar-rsvp-declined'));
    await waitFor(() => {
      expect(postCalls).toHaveLength(1);
    });
    expect(postCalls[0]).toMatchObject({
      body: { status: 'declined' },
    });
    expect((postCalls[0] as { body?: Record<string, unknown> }).body).not.toHaveProperty('notify');
    expect((postCalls[0] as { body?: Record<string, unknown> }).body).not.toHaveProperty('comment');

    await cleanup();

    // 3) Already-declined Received Invitation on older server (lacking calendar_rsvp_v2) keeps confirmation dialog
    const legacyDeleteMock = jest.fn(async () => ({
      data: undefined,
      response: { ok: true, status: 204, headers: new Headers() },
    }));
    const legacyClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      DELETE: legacyDeleteMock,
    } as unknown as OutpostApiClient;

    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({
          id: 'evt_legacy_declined',
          calendar_id: LOCAL_CAL.id,
          participation: 'declined',
        })}
        calendars={[LOCAL_CAL]}
        apiClient={legacyClient}
        capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
      />,
    );
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(await screen.findByTestId('calendar-delete-modal')).toBeTruthy();
    expect(legacyDeleteMock).not.toHaveBeenCalled();
  });

  it('shows inline error inside open DeclineInvitationSheet preserving the note and reuses the same Idempotency-Key across retries', async () => {
    const idempotencyKeys: string[] = [];
    let attempt = 0;
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      POST: jest.fn(
        async (reqPath: string, opts: { params?: { header?: Record<string, string> } }) => {
          if (reqPath === '/api/v1/calendar/events/{id}/response') {
            attempt += 1;
            const key = opts.params?.header?.['Idempotency-Key'];
            if (key) idempotencyKeys.push(key);
            if (attempt === 1) {
              throw new Error('Temporary network hiccup');
            }
            return {
              data: makeReceivedInviteDoc({ participation: 'declined' }),
              response: {
                ok: true,
                status: 200,
                headers: new Headers({ 'X-Outpost-Trash-Id': 'evt_retry_1' }),
              },
            };
          }
          return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
        },
      ),
    } as unknown as OutpostApiClient;

    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={makeReceivedInviteDoc({ id: 'evt_retry_1', participation: 'needs_action' })}
        calendars={[SYNCED_GOOGLE_CAL]}
        syncConnections={[GOOGLE_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-rsvp-declined'));
    await fireEvent.press(await screen.findByTestId('decline-option-note'));
    await fireEvent.changeText(screen.getByTestId('decline-note-input'), 'Traveling');
    await fireEvent.press(screen.getByTestId('decline-note-submit'));

    // Error appears inline inside the open sheet and preserves the typed note
    const declineError = await screen.findByTestId('decline-sheet-error');
    expect(declineError.props.children).toBe('Temporary network hiccup');
    expect(screen.getByTestId('decline-note-input').props.value).toBe('Traveling');

    // Retry reuses the exact same Idempotency-Key
    await fireEvent.press(screen.getByTestId('decline-note-submit'));
    await waitFor(() => {
      expect(idempotencyKeys).toHaveLength(2);
    });
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
  });

  it('checks scope-aware participation when deleting a declined recurring occurrence ("This event only" skips prompt; "All events" prompts)', async () => {
    const deleteMock = jest.fn(async () => ({
      data: undefined,
      response: {
        ok: true,
        status: 204,
        headers: new Headers({ 'X-Outpost-Trash-Id': 'trash_1' }),
      },
    }));
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    const declinedOccurrence = makeReceivedInviteDoc({
      id: 'evt_rec_declined_occ',
      calendar_id: SYNCED_GOOGLE_CAL.id,
      recurring: true,
      recurrence_id: '2026-12-28T17:00:00Z',
      participation: 'declined',
    });

    // 1) Picking "All events" prompts for decline because series participation is unknown / non-declined
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={declinedOccurrence}
        calendars={[SYNCED_GOOGLE_CAL]}
        syncConnections={[GOOGLE_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    await fireEvent.press(await screen.findByTestId('calendar-delete-scope-series'));
    expect(await screen.findByText('Decline & send')).toBeTruthy();
    expect(deleteMock).not.toHaveBeenCalled();

    await cleanup();

    // 2) Picking "This event only" on already-declined occurrence skips decline prompt and deletes directly
    await renderDetail(
      <CalendarEventDetailPane
        eventDocument={declinedOccurrence}
        calendars={[SYNCED_GOOGLE_CAL]}
        syncConnections={[GOOGLE_SYNC_CONN]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    await fireEvent.press(await screen.findByTestId('calendar-delete-scope-occurrence'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('Decline & send')).toBeNull();
  });
});
