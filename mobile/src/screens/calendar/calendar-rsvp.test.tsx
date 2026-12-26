import type { components, OutpostApiClient } from '@outpost/api-client';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { ToastHost, resetToastStore } from '@/surfaces';
import { getToastSnapshot } from '@/surfaces/toast-store';
import { ThemeProvider } from '@/theme';

import {
  deleteCalendarEvent,
  respondToCalendarEventWithMeta,
  restoreCalendarTrashItem,
} from './calendar-queries';
import {
  canDeleteAlreadyDeclinedImmediately,
  handleCalendarTrashRestoreResult,
  isLocalInviteSmtpUnavailable,
} from './calendar-rsvp';

type CalendarTrashRestoreDocument = components['schemas']['CalendarTrashRestoreDocument'];

function makeRestoreDoc(
  overrides: Partial<CalendarTrashRestoreDocument> = {},
): CalendarTrashRestoreDocument {
  return {
    id: 'evt_restored_1',
    calendar_id: 'cal_work',
    summary: 'Quarterly Planning',
    start: '2026-12-28T17:00:00Z',
    end: '2026-12-28T18:00:00Z',
    wall_start: '2026-12-28T17:00:00',
    wall_end: '2026-12-28T18:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"restored-etag-1"',
    icalendar: '',
    alarm_offsets: [],
    other_alarms: 0,
    attendees: ['me@example.com'],
    can_counter: false,
    participation: 'declined',
    organizer: 'lead@example.org',
    was_declined: true,
    is_past: false,
    organizer_cancelled: false,
    reconciliation_incomplete: false,
    ...overrides,
  };
}

async function mountToastHost() {
  const width = 390;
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
        <ToastHost />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Calendar RSVP v2 API helpers & restore reconciliation toast', () => {
  afterEach(async () => {
    await cleanup();
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('sends decline JSON body + Idempotency-Key on deleteCalendarEvent and extracts X-Outpost-Trash-Id on respondToCalendarEventWithMeta', async () => {
    const deleteMock = jest.fn(async () => ({
      data: undefined,
      response: {
        ok: true,
        status: 204,
        headers: new Headers({ 'X-Outpost-Trash-Id': 'trash_decline_1' }),
      },
    }));
    const postMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/calendar/events/{id}/response') {
        return {
          data: { id: 'evt_1', participation: 'declined', etag: '"e2"' },
          response: {
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Outpost-Trash-Id': 'trash_rsvp_1' }),
          },
        };
      }
      return {
        data: makeRestoreDoc(),
        response: { ok: true, status: 200, headers: new Headers() },
      };
    });
    const apiClient = { DELETE: deleteMock, POST: postMock } as unknown as OutpostApiClient;

    const delRes = await deleteCalendarEvent(apiClient, 'evt_1', {
      ifMatch: '"e1"',
      scope: 'occurrence',
      recurrenceId: '2026-12-28T17:00:00Z',
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      decline: { notify: true, comment: 'Out of office' },
    });
    expect(delRes).toEqual({ trashId: 'trash_decline_1' });
    expect(deleteMock).toHaveBeenCalledWith(
      '/api/v1/calendar/events/{id}',
      expect.objectContaining({
        params: expect.objectContaining({
          path: { id: 'evt_1' },
          header: {
            'If-Match': '"e1"',
            'Idempotency-Key': '11111111-1111-4111-8111-111111111111',
          },
          query: {
            scope: 'occurrence',
            recurrence_id: '2026-12-28T17:00:00Z',
          },
        }),
        body: { notify: true, comment: 'Out of office' },
      }),
    );

    const rsvpRes = await respondToCalendarEventWithMeta(
      apiClient,
      'evt_1',
      { status: 'declined', notify: false },
      { ifMatch: '"e1"', idempotencyKey: '22222222-2222-4222-8222-222222222222' },
    );
    expect(rsvpRes.trashId).toBe('trash_rsvp_1');

    const restored = await restoreCalendarTrashItem(apiClient, 'trash_rsvp_1');
    expect(restored.was_declined).toBe(true);
    expect(restored.is_past).toBe(false);
    expect(restored.organizer_cancelled).toBe(false);
  });

  it('shows persistent "Restored. You\'d declined this." toast with Accept / Maybe / Keep private, sends scoped RSVP on Accept, and sends nothing on Keep private', async () => {
    await mountToastHost();

    const postMock = jest.fn(async () => ({
      data: makeRestoreDoc({ participation: 'accepted', etag: '"restored-etag-2"' }),
      response: { ok: true, status: 200, headers: new Headers() },
    }));
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;
    const onInvalidate = jest.fn();
    const onRsvpUpdated = jest.fn();

    // 1) Partial recurring occurrence restore with reconciliation_incomplete -> Accept sends scope: 'occurrence' + recurrence_id
    await act(async () => {
      handleCalendarTrashRestoreResult(
        makeRestoreDoc({
          id: 'evt_series_1',
          recurring: true,
          recurrence_id: '2026-12-28T17:00:00Z',
          reconciliation_incomplete: true,
        }),
        {
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_RSVP_V2],
          getLiveConnection: () => ({ apiClient, isOffline: false }),
          onInvalidate,
          onRsvpUpdated,
        },
      );
    });

    expect(await screen.findByText("Restored. You'd declined this.")).toBeTruthy();
    expect(screen.getByText(/Some newer organizer emails/i)).toBeTruthy();
    const [toast] = getToastSnapshot();
    expect(toast?.persistent).toBe(true);
    expect(toast?.duration).toBe(0);
    expect(screen.getByTestId('toast-action-accept')).toBeTruthy();
    expect(screen.getByTestId('toast-action-maybe')).toBeTruthy();
    expect(screen.getByTestId('toast-action-keep-private')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('toast-action-accept'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/calendar/events/{id}/response',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'evt_series_1' },
            header: expect.objectContaining({
              'If-Match': '"restored-etag-1"',
              'Idempotency-Key': expect.any(String),
            }),
          }),
          body: {
            status: 'accepted',
            scope: 'occurrence',
            recurrence_id: '2026-12-28T17:00:00Z',
          },
        }),
      );
      expect(onRsvpUpdated).toHaveBeenCalledTimes(1);
      expect(onInvalidate).toHaveBeenCalledTimes(1);
    });

    // 2) Keep private sends nothing and closes the toast
    postMock.mockClear();
    await act(async () => {
      handleCalendarTrashRestoreResult(makeRestoreDoc({ id: 'evt_private_1' }), {
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_RSVP_V2],
        getLiveConnection: () => ({ apiClient, isOffline: false }),
      });
    });
    expect(await screen.findByText("Restored. You'd declined this.")).toBeTruthy();
    await fireEvent.press(screen.getByTestId('toast-action-keep-private'));
    expect(postMock).not.toHaveBeenCalled();
    expect(getToastSnapshot().every((t) => t.closing)).toBe(true);
  });

  it('shows canceled notice on organizer_cancelled (never "Event restored"), skips RSVP toast on past events, and gates on calendar_rsvp_v2', async () => {
    await mountToastHost();

    // 1) organizer_cancelled -> clear canceled message, no Accept/Maybe/Keep private
    await act(async () => {
      handleCalendarTrashRestoreResult(
        makeRestoreDoc({
          id: 'evt_cancelled_1',
          summary: 'Canceled All-Hands',
          organizer_cancelled: true,
        }),
        {
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_RSVP_V2],
          getLiveConnection: () => ({ apiClient: null, isOffline: false }),
        },
      );
    });
    expect(await screen.findByText(/organizer canceled/i)).toBeTruthy();
    expect(screen.queryByText(/Event restored/i)).toBeNull();
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
    await act(async () => {
      resetToastStore();
    });

    // 2) is_past -> skips RSVP toast
    await act(async () => {
      handleCalendarTrashRestoreResult(
        makeRestoreDoc({ id: 'evt_past_1', is_past: true }),
        {
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_RSVP_V2],
          getLiveConnection: () => ({ apiClient: null, isOffline: false }),
        },
      );
    });
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
    expect(getToastSnapshot()).toHaveLength(0);

    // 3) Older Instance lacking calendar_rsvp_v2 -> skips v2 toast
    await act(async () => {
      handleCalendarTrashRestoreResult(makeRestoreDoc({ id: 'evt_old_server' }), {
        capabilities: [],
        getLiveConnection: () => ({ apiClient: null, isOffline: false }),
      });
    });
    expect(getToastSnapshot()).toHaveLength(0);
  });

  it('identifies already-declined immediate delete and local SMTP unavailability accurately', () => {
    expect(
      canDeleteAlreadyDeclinedImmediately(
        {
          recurring: false,
          participation: 'declined',
          organizer: 'boss@external.org',
          following_task_count: 0,
        },
        ['me@example.com'],
      ),
    ).toBe(true);
    expect(
      canDeleteAlreadyDeclinedImmediately(
        {
          recurring: false,
          participation: 'accepted',
          organizer: 'boss@external.org',
          following_task_count: 0,
        },
        ['me@example.com'],
      ),
    ).toBe(false);
    expect(
      canDeleteAlreadyDeclinedImmediately(
        {
          recurring: true,
          participation: 'declined',
          organizer: 'boss@external.org',
        },
        ['me@example.com'],
      ),
    ).toBe(false);

    expect(
      isLocalInviteSmtpUnavailable({ checked: false, hasOutboundSmtp: false, accounts: [] }, []),
    ).toBe(false);
    expect(
      isLocalInviteSmtpUnavailable({ checked: true, hasOutboundSmtp: false, accounts: [] }, []),
    ).toBe(true);
    expect(
      isLocalInviteSmtpUnavailable(
        {
          checked: true,
          hasOutboundSmtp: true,
          accounts: [
            { id: 'acc_1', email: 'me@example.com', has_smtp: false, state: 'ready' },
            { id: 'acc_2', email: 'other@example.com', has_smtp: true, state: 'ready' },
          ],
        },
        ['me@example.com'],
      ),
    ).toBe(true);
    expect(
      isLocalInviteSmtpUnavailable(
        {
          checked: true,
          hasOutboundSmtp: true,
          accounts: [{ id: 'acc_1', email: 'me@example.com', has_smtp: true, state: 'ready' }],
        },
        ['me@example.com'],
      ),
    ).toBe(false);
  });
});
