// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { changeEventTiming } from './event-mutation';

type CalendarEvent = components['schemas']['CalendarEventResource'];
type EventDocument = components['schemas']['CalendarEventDocument'];

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt-1',
    calendar_id: 'cal-1',
    summary: 'Team sync',
    start: '2027-03-10T15:00:00Z',
    end: '2027-03-10T16:00:00Z',
    recurring: false,
    editable_start: true,
    etag: '"v1"',
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<EventDocument> = {}): EventDocument {
  return {
    id: 'evt-1',
    calendar_id: 'cal-1',
    summary: 'Team sync',
    start: '2027-03-10T15:00:00Z',
    end: '2027-03-10T16:00:00Z',
    wall_start: '2027-03-10T10:00:00',
    wall_end: '2027-03-10T11:00:00',
    timezone: 'America/New_York',
    end_timezone: 'America/New_York',
    recurring: false,
    editable_start: true,
    etag: '"v1"',
    availability: 'busy',
    attendees: ['bob@example.com'],
    alarm_offsets: null,
    other_alarms: 0,
    can_counter: false,
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('changeEventTiming', () => {
  it('patches non-recurring event timing without invitation query params when omitted', async () => {
    const updated = makeSnapshot({ etag: '"v2"' });
    const patchSpy = vi
      .spyOn(apiClient, 'PATCH')
      .mockResolvedValue({ data: updated, response: new Response(null, { status: 200 }) } as never);

    const result = await changeEventTiming(
      makeEvent(),
      makeSnapshot(),
      { kind: 'move', start: '2027-03-10T11:30:00' },
      'America/New_York',
    );

    expect(result).toEqual(updated);
    expect(patchSpy).toHaveBeenCalledWith('/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-10T11:30:00', end: '2027-03-10T12:30:00' },
      params: {
        path: { id: 'evt-1' },
        query: undefined,
        header: { 'If-Match': '"v1"' },
      },
    });
  });

  it('forwards send_invitations_from and send_invitations_to on non-recurring timing edits', async () => {
    const updated = makeSnapshot({ etag: '"v2"' });
    const patchSpy = vi
      .spyOn(apiClient, 'PATCH')
      .mockResolvedValue({ data: updated, response: new Response(null, { status: 200 }) } as never);

    await changeEventTiming(
      makeEvent(),
      makeSnapshot(),
      { kind: 'resize', end: '2027-03-10T12:00:00' },
      'America/New_York',
      undefined,
      { from: 'sid_123', to: ['bob@example.com', 'carol@example.com'] },
    );

    expect(patchSpy).toHaveBeenCalledWith('/api/v1/calendar/events/{id}', {
      body: { end: '2027-03-10T12:00:00' },
      params: {
        path: { id: 'evt-1' },
        query: {
          send_invitations_from: 'sid_123',
          send_invitations_to: ['bob@example.com', 'carol@example.com'],
        },
        header: { 'If-Match': '"v1"' },
      },
    });
  });

  it('forwards send_invitations_from without send_invitations_to when recipients are omitted', async () => {
    const patchSpy = vi.spyOn(apiClient, 'PATCH').mockResolvedValue({
      data: makeSnapshot({ etag: '"v2"' }),
      response: new Response(null, { status: 200 }),
    } as never);

    await changeEventTiming(
      makeEvent(),
      makeSnapshot(),
      { kind: 'move', start: '2027-03-10T11:30:00' },
      'America/New_York',
      undefined,
      { from: 'sid_123' },
    );

    expect(patchSpy).toHaveBeenCalledWith('/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-10T11:30:00', end: '2027-03-10T12:30:00' },
      params: {
        path: { id: 'evt-1' },
        query: { send_invitations_from: 'sid_123' },
        header: { 'If-Match': '"v1"' },
      },
    });
  });

  it('omits invitation query params when sender id is empty or recipient list is explicitly empty', async () => {
    const patchSpy = vi.spyOn(apiClient, 'PATCH').mockResolvedValue({
      data: makeSnapshot({ etag: '"v2"' }),
      response: new Response(null, { status: 200 }),
    } as never);

    await changeEventTiming(
      makeEvent(),
      makeSnapshot(),
      { kind: 'move', start: '2027-03-10T11:30:00' },
      'America/New_York',
      undefined,
      { from: '', to: ['bob@example.com'] },
    );

    expect(patchSpy).toHaveBeenNthCalledWith(1, '/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-10T11:30:00', end: '2027-03-10T12:30:00' },
      params: {
        path: { id: 'evt-1' },
        query: undefined,
        header: { 'If-Match': '"v1"' },
      },
    });

    await changeEventTiming(
      makeEvent(),
      makeSnapshot(),
      { kind: 'move', start: '2027-03-10T11:30:00' },
      'America/New_York',
      undefined,
      { from: 'sid_123', to: [] },
    );

    expect(patchSpy).toHaveBeenNthCalledWith(2, '/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-10T11:30:00', end: '2027-03-10T12:30:00' },
      params: {
        path: { id: 'evt-1' },
        query: undefined,
        header: { 'If-Match': '"v1"' },
      },
    });
  });

  it('combines recurrence scope, recurrence_id, and invitation params on recurring timing edits', async () => {
    const patchSpy = vi.spyOn(apiClient, 'PATCH').mockResolvedValue({
      data: makeSnapshot({ recurring: true, etag: '"v2"' }),
      response: new Response(null, { status: 200 }),
    } as never);

    const recurringSelection = makeEvent({
      recurring: true,
      start: '2027-03-17T14:00:00Z',
      end: '2027-03-17T15:00:00Z',
      recurrence_id: '2027-03-17T14:00:00Z',
      occurrence_details: {
        wall_start: '2027-03-17T10:00:00',
        wall_end: '2027-03-17T11:00:00',
        timezone: 'America/New_York',
        end_timezone: 'America/New_York',
        alarm_offsets: null,
        attendees: ['bob@example.com'],
        availability: 'busy',
        other_alarms: 0,
      },
    });
    const seriesSnapshot = makeSnapshot({
      recurring: true,
      start: '2027-03-03T15:00:00Z',
      end: '2027-03-03T16:00:00Z',
      wall_start: '2027-03-03T10:00:00',
      wall_end: '2027-03-03T11:00:00',
    });

    await changeEventTiming(
      recurringSelection,
      seriesSnapshot,
      { kind: 'move', start: '2027-03-17T11:00:00' },
      'America/New_York',
      'occurrence',
      { from: 'sid_123', to: ['bob@example.com'] },
    );

    expect(patchSpy).toHaveBeenNthCalledWith(1, '/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-17T11:00:00', end: '2027-03-17T12:00:00' },
      params: {
        path: { id: 'evt-1' },
        query: {
          scope: 'occurrence',
          recurrence_id: '2027-03-17T14:00:00Z',
          send_invitations_from: 'sid_123',
          send_invitations_to: ['bob@example.com'],
        },
        header: { 'If-Match': '"v1"' },
      },
    });

    await changeEventTiming(
      recurringSelection,
      seriesSnapshot,
      { kind: 'move', start: '2027-03-17T11:00:00' },
      'America/New_York',
      'following',
      { from: 'sid_123', to: ['bob@example.com'] },
    );

    expect(patchSpy).toHaveBeenNthCalledWith(2, '/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-17T11:00:00', end: '2027-03-17T12:00:00' },
      params: {
        path: { id: 'evt-1' },
        query: {
          scope: 'following',
          recurrence_id: '2027-03-17T14:00:00Z',
          send_invitations_from: 'sid_123',
          send_invitations_to: ['bob@example.com'],
        },
        header: { 'If-Match': '"v1"' },
      },
    });

    await changeEventTiming(
      recurringSelection,
      seriesSnapshot,
      { kind: 'move', start: '2027-03-17T11:00:00' },
      'America/New_York',
      'series',
      { from: 'sid_123', to: ['bob@example.com'] },
    );

    expect(patchSpy).toHaveBeenNthCalledWith(3, '/api/v1/calendar/events/{id}', {
      body: { start: '2027-03-03T11:00:00', end: '2027-03-03T12:00:00' },
      params: {
        path: { id: 'evt-1' },
        query: {
          scope: 'series',
          send_invitations_from: 'sid_123',
          send_invitations_to: ['bob@example.com'],
        },
        header: { 'If-Match': '"v1"' },
      },
    });
  });

  it('rejects stale snapshots with 412 and incomplete recurring selections without calling PATCH', () => {
    const patchSpy = vi.spyOn(apiClient, 'PATCH');

    expect(() =>
      changeEventTiming(
        makeEvent({ etag: '"v1"' }),
        makeSnapshot({ etag: '"v2"' }),
        { kind: 'move', start: '2027-03-10T11:00:00' },
        'America/New_York',
      ),
    ).toThrow(APIError);

    expect(() =>
      changeEventTiming(
        makeEvent({ recurring: true }),
        makeSnapshot({ recurring: true }),
        { kind: 'move', start: '2027-03-10T11:00:00' },
        'America/New_York',
      ),
    ).toThrow(/Select the occurrence again/);

    expect(patchSpy).not.toHaveBeenCalled();
  });
});
