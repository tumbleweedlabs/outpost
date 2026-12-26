import type { OutpostApiClient } from '@outpost/api-client';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import {
  MAIL_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerMailReplayRules,
} from '@/queue';
import {
  createDurableMailStagingStore,
  openCacheDatabase,
  openDurableDatabase,
} from '@/storage';
import { createNodeBinaryFileStore, createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createInstanceReachabilityTracker } from '@/sync';
import { ThemeProvider } from '@/theme';

import { InviteCard } from './InviteCard';
import type { MailInvitation } from './mail-queries';

const RSVP_V2_CAPS = [
  MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
  MOBILE_CAPABILITIES.CALENDAR_RSVP_V2,
] as const;

const LOCAL_CAL: CalendarResource = {
  id: 'cal_personal',
  name: 'Personal',
  slug: 'personal',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-1"',
};

const CALDAV_CAL: CalendarResource = {
  id: 'cal_icloud',
  name: 'iCloud',
  slug: 'icloud',
  color: '#0d9488',
  order: 1,
  hidden: false,
  read_only: false,
  dav_exposed: false,
  sync_connection_id: 'sync_caldav_1',
  etag: '"cal-2"',
};

function makeInvitation(overrides: Partial<MailInvitation> = {}): MailInvitation {
  return {
    uid: 'uid_arch_review_1',
    method: 'request',
    summary: 'Architecture Review',
    start: '2026-12-28T17:00:00Z',
    end: '2026-12-28T18:00:00Z',
    all_day: false,
    organizer: { name: 'Dana', address: 'dana@example.org' },
    state: 'new',
    status: 'needs_action',
    trusted: true,
    occurrence: false,
    can_reply: true,
    can_counter: false,
    can_apply: false,
    can_accept_counter: false,
    can_decline_counter: false,
    counter_decision: '',
    proposed_all_day: false,
    changes: null,
    clashes: null,
    ...overrides,
  };
}

async function renderCard(ui: React.ReactElement, width = 390) {
  const height = 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 44, left: 0, right: 0, bottom: 34 },
      }}
    >
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Ticket #1435 — Email InviteCard RSVP v2, collapsed Edit RSVP & Outlook-style decline', () => {
  afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
  });

  it('shows Accept / Maybe / Decline directly when unanswered and collapses answered invites to <status> beside Edit RSVP', async () => {
    const postMock = jest.fn(async () => ({
      response: { ok: true, status: 200 },
      data: {
        invitation: makeInvitation({ status: 'accepted', state: 'current' }),
      },
    }));
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    await renderCard(
      <InviteCard
        messageId="msg_unanswered"
        invitation={makeInvitation({ status: 'needs_action' })}
        calendars={[LOCAL_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );

    expect(screen.getByText('Accept')).toBeTruthy();
    expect(screen.getByText('Maybe')).toBeTruthy();
    expect(screen.getByText('Decline')).toBeTruthy();
    expect(screen.queryByTestId('invite-edit-rsvp')).toBeNull();

    // Tapping Accept updates status and collapses to "You're going" beside Edit RSVP
    await fireEvent.press(screen.getByTestId('invite-rsvp-accepted'));
    expect(await screen.findByText("You're going")).toBeTruthy();
    expect(screen.getByTestId('invite-edit-rsvp')).toBeTruthy();
    expect(screen.queryByTestId('invite-rsvp-accepted')).toBeNull();

    // Tapping Edit RSVP reveals Accept / Maybe / Decline
    await fireEvent.press(screen.getByTestId('invite-edit-rsvp'));
    expect(screen.getByTestId('invite-rsvp-accepted')).toBeTruthy();
    expect(screen.getByTestId('invite-rsvp-tentative')).toBeTruthy();
    expect(screen.getByTestId('invite-rsvp-declined')).toBeTruthy();
  });

  it('shows Outlook-style decline prompt on Decline with note & quiet choices online and offline, plus CalDAV caveat', async () => {
    const postCalls: unknown[] = [];
    const apiClient = {
      POST: jest.fn(async (_path: string, opts: unknown) => {
        postCalls.push(opts);
        return {
          response: { ok: true, status: 200 },
          data: {
            invitation: makeInvitation({
              status: 'declined',
              state: 'current',
              saved: {
                calendar_id: CALDAV_CAL.id,
                event_id: 'evt_1',
                synced: true,
                trashed: true,
              },
            }),
          },
        };
      }),
    } as unknown as OutpostApiClient;

    // 1) Synced CalDAV invite shows caveat and submits decline with note
    await renderCard(
      <InviteCard
        messageId="msg_caldav_1"
        invitation={makeInvitation({
          status: 'accepted',
          state: 'current',
          saved: { calendar_id: CALDAV_CAL.id, event_id: 'evt_1', synced: true },
        })}
        calendars={[LOCAL_CAL, CALDAV_CAL]}
        syncConnections={[{ id: 'sync_caldav_1', kind: 'caldav' }]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
      1024,
    );

    expect(screen.getByText("You're going")).toBeTruthy();
    await fireEvent.press(screen.getByTestId('invite-edit-rsvp'));
    await fireEvent.press(screen.getByTestId('invite-rsvp-declined'));

    expect(await screen.findByText('Decline & send')).toBeTruthy();
    expect(screen.getByText('Decline with a note…')).toBeTruthy();
    expect(screen.getByText('Decline without notifying')).toBeTruthy();
    expect(screen.getByTestId('decline-caldav-caveat')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('decline-option-note'));
    await fireEvent.changeText(screen.getByTestId('decline-note-input'), 'Double booked');
    await fireEvent.press(screen.getByTestId('decline-note-submit'));

    await waitFor(() => {
      expect(postCalls).toHaveLength(1);
    });
    expect(postCalls[0]).toMatchObject({
      params: expect.objectContaining({
        path: { id: 'msg_caldav_1' },
        header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      }),
      body: {
        status: 'declined',
        comment: 'Double booked',
      },
    });
    expect(await screen.findByText('You declined')).toBeTruthy();

    await cleanup();

    // 2) Offline single-event quiet decline queues notify: false in Pending Changes
    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({ driver, dbPath: ':memory:' });
    const db = await openDurableDatabase({ driver, dbPath: ':memory:' });
    const staging = createDurableMailStagingStore({
      durableStore: db,
      pendingUploadsDir: '/outpost-persistent/pending-uploads',
      durableFilesDir: '/outpost-persistent',
      automaticCacheDir: '/outpost-cache',
      binaryFiles: createNodeBinaryFileStore(),
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: db,
      stagingStore: staging,
      getCapabilities: () => RSVP_V2_CAPS,
    });
    const reachability = createInstanceReachabilityTracker();
    reachability.setOsNetworkConnected(false);
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.outpost.test',
      durableStore: db,
      cacheStore: cache,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://mail.outpost.test',
          familyId: 'fam_1',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [...RSVP_V2_CAPS],
        },
        getAccessToken: () => 'tok_test',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_test',
          accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        signOut: async () => undefined,
      },
      reachability,
    });

    try {
      await renderCard(
        <InviteCard
          messageId="msg_offline_quiet"
          invitation={makeInvitation({ status: 'needs_action' })}
          calendars={[LOCAL_CAL]}
          queueEngine={queueEngine}
          capabilities={RSVP_V2_CAPS}
          isOffline
        />,
      );

      await fireEvent.press(screen.getByTestId('invite-rsvp-declined'));
      await fireEvent.press(await screen.findByTestId('decline-option-quiet'));

      await waitFor(() => {
        const queued = queueEngine.getSnapshot().items;
        expect(queued).toHaveLength(1);
        expect(queued[0]?.action).toBe(MAIL_PENDING_ACTIONS.INVITATION_RESPOND);
        expect(queued[0]?.payload).toMatchObject({
          messageId: 'msg_offline_quiet',
          status: 'declined',
          notify: false,
          isRecurring: false,
        });
      });
    } finally {
      queueEngine.stop();
      await cache.close();
      await db.close();
    }
  });

  it('disables notify choices with inline explanation when local SMTP is unavailable while keeping Decline without notifying enabled', async () => {
    const postCalls: unknown[] = [];
    const apiClient = {
      POST: jest.fn(async (_path: string, opts: unknown) => {
        postCalls.push(opts);
        return {
          response: { ok: true, status: 200 },
          data: {
            invitation: makeInvitation({
              status: 'declined',
              can_reply: false,
              reply_blocked_reason:
                'Set up sending for me@example.com in Mail settings to answer invitations.',
            }),
          },
        };
      }),
    } as unknown as OutpostApiClient;

    await renderCard(
      <InviteCard
        messageId="msg_nosmtp_1"
        invitation={makeInvitation({
          status: 'needs_action',
          can_reply: false,
          reply_blocked_reason:
            'Set up sending for me@example.com in Mail settings to answer invitations.',
        })}
        calendars={[LOCAL_CAL]}
        apiClient={apiClient}
        capabilities={RSVP_V2_CAPS}
      />,
    );

    expect(screen.getByTestId('invite-rsvp-accepted').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByTestId('invite-rsvp-tentative').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByTestId('invite-rsvp-declined').props.accessibilityState?.disabled).toBe(
      false,
    );

    await fireEvent.press(screen.getByTestId('invite-rsvp-declined'));
    expect(await screen.findByTestId('decline-notify-disabled-notice')).toBeTruthy();
    expect(screen.getByTestId('decline-option-send').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-note').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-quiet').props.accessibilityState?.disabled).toBe(
      false,
    );

    await fireEvent.press(screen.getByTestId('decline-option-quiet'));
    await waitFor(() => {
      expect(postCalls).toHaveLength(1);
    });
    expect(postCalls[0]).toMatchObject({
      body: {
        status: 'declined',
        calendar_id: 'cal_personal',
        notify: false,
      },
    });
  });

  it('gates Outlook-style decline prompt on calendar_rsvp_v2 when connected to an older Instance', async () => {
    const postCalls: unknown[] = [];
    const apiClient = {
      POST: jest.fn(async (_path: string, opts: unknown) => {
        postCalls.push(opts);
        return {
          response: { ok: true, status: 200 },
          data: { invitation: makeInvitation({ status: 'declined', state: 'current' }) },
        };
      }),
    } as unknown as OutpostApiClient;

    await renderCard(
      <InviteCard
        messageId="msg_legacy_1"
        invitation={makeInvitation({ status: 'needs_action' })}
        calendars={[LOCAL_CAL]}
        apiClient={apiClient}
        capabilities={[MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY]}
      />,
    );

    await fireEvent.press(screen.getByTestId('invite-rsvp-declined'));
    expect(screen.queryByText('Decline & send')).toBeNull();
    await waitFor(() => {
      expect(postCalls).toHaveLength(1);
    });
    expect(postCalls[0]).toMatchObject({
      body: { status: 'declined', calendar_id: 'cal_personal' },
    });
    expect((postCalls[0] as { body?: Record<string, unknown> }).body).not.toHaveProperty('notify');
    expect((postCalls[0] as { body?: Record<string, unknown> }).body).not.toHaveProperty('comment');
  });
});
