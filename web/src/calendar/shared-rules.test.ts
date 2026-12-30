// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import * as sharedRules from './shared-rules';
import {
  buildEventResponseBody,
  classifyCalendarRestoreOutcome,
  getDefaultCalendarID,
  getInvitationCalendars,
  getWritableCalendars,
  isAnsweredParticipation,
  resolveInvitationCalendarID,
  selfParticipationStatusLabel,
  shiftEndForStartChange,
  validEventDuration,
} from './shared-rules';

type CalendarResource = components['schemas']['CalendarResource'];

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal-1',
    slug: 'personal',
    name: 'Personal',
    color: '#2563eb',
    hidden: false,
    order: 0,
    read_only: false,
    dav_exposed: true,
    etag: 'etag-1',
    ...overrides,
  };
}

const writableCal = makeCalendar({ id: 'cal-w', name: 'Work', hidden: false, read_only: false });
const secondWritableCal = makeCalendar({
  id: 'cal-p',
  name: 'Personal',
  hidden: false,
  read_only: false,
});
const syncedWritableCal = makeCalendar({
  id: 'cal-s',
  name: 'Google',
  hidden: false,
  read_only: false,
  sync_connection_id: 'scn-1',
});
const hiddenWritableCal = makeCalendar({
  id: 'cal-h',
  name: 'Hidden',
  hidden: true,
  read_only: false,
});
const readOnlyCal = makeCalendar({
  id: 'cal-ro',
  name: 'Holidays',
  hidden: false,
  read_only: true,
});

describe('calendar shared-rules', () => {
  it('exports strictly the settled cross-App runtime helpers', () => {
    expect(Object.keys(sharedRules).sort()).toEqual([
      'buildEventResponseBody',
      'classifyCalendarRestoreOutcome',
      'getDefaultCalendarID',
      'getInvitationCalendars',
      'getWritableCalendars',
      'isAnsweredParticipation',
      'resolveInvitationCalendarID',
      'selfParticipationStatusLabel',
      'shiftEndForStartChange',
      'validEventDuration',
    ]);
  });

  it('filters writable calendars and picks preferred default or falls back to first visible writable', () => {
    expect(
      getWritableCalendars([readOnlyCal, hiddenWritableCal, writableCal]).map((c) => c.id),
    ).toEqual(['cal-h', 'cal-w']);
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal, writableCal])).toBe('cal-w');
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal])).toBe('cal-h');
    expect(getDefaultCalendarID([readOnlyCal])).toBe('');

    // Preferred default calendar wins when writable (even if hidden or synced).
    const all = [readOnlyCal, writableCal, secondWritableCal, hiddenWritableCal, syncedWritableCal];
    expect(getDefaultCalendarID(all, 'cal-p')).toBe('cal-p');
    expect(getDefaultCalendarID(all, 'cal-h')).toBe('cal-h');
    expect(getDefaultCalendarID(all, 'cal-s')).toBe('cal-s');

    // Read-only, missing, or empty preferred calendar falls back quietly.
    expect(getDefaultCalendarID(all, 'cal-ro')).toBe('cal-w');
    expect(getDefaultCalendarID(all, 'cal-deleted')).toBe('cal-w');
    expect(getDefaultCalendarID(all, '')).toBe('cal-w');
  });

  it('resolves email invitation calendar with explicit pick > local default > last picked > first local', () => {
    const all = [readOnlyCal, syncedWritableCal, writableCal, secondWritableCal];
    expect(getInvitationCalendars(all).map((c) => c.id)).toEqual(['cal-w', 'cal-p']);

    // Default calendar wins over last picked when writable and local.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-p', lastPickedID: 'cal-w' })).toBe(
      'cal-p',
    );
    // Explicit one-off pick wins over default and last picked.
    expect(
      resolveInvitationCalendarID(all, {
        picked: 'cal-w',
        defaultID: 'cal-p',
        lastPickedID: 'cal-p',
      }),
    ).toBe('cal-w');
    // Synced, read-only, or deleted default falls back quietly to last picked.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-s', lastPickedID: 'cal-p' })).toBe(
      'cal-p',
    );
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-ro', lastPickedID: 'cal-p' })).toBe(
      'cal-p',
    );
    expect(
      resolveInvitationCalendarID(all, { defaultID: 'cal-deleted', lastPickedID: 'cal-p' }),
    ).toBe('cal-p');
    // Unusable default and unusable last picked fall back to first local writable calendar.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-s', lastPickedID: 'cal-ro' })).toBe(
      'cal-w',
    );
    expect(
      resolveInvitationCalendarID([readOnlyCal, syncedWritableCal], { defaultID: 'cal-s' }),
    ).toBe('');
  });

  it('formats collapsed self participation labels and detects answered invites', () => {
    expect(selfParticipationStatusLabel('accepted')).toBe("You're going");
    expect(selfParticipationStatusLabel('tentative')).toBe('Maybe');
    expect(selfParticipationStatusLabel('declined')).toBe('You declined');
    expect(selfParticipationStatusLabel('needs_action')).toBe('');

    expect(isAnsweredParticipation('accepted')).toBe(true);
    expect(isAnsweredParticipation('tentative')).toBe(true);
    expect(isAnsweredParticipation('declined')).toBe(true);
    expect(isAnsweredParticipation('needs_action')).toBe(false);
    expect(isAnsweredParticipation(undefined)).toBe(false);
  });

  it('builds RSVP and decline response payloads with scope and trimmed notify comments', () => {
    expect(buildEventResponseBody('declined', 'occurrence', '2027-03-16T10:00:00Z')).toEqual({
      status: 'declined',
      scope: 'occurrence',
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    // Series scope must omit recurrence_id so the backend accepts it.
    expect(buildEventResponseBody('accepted', 'series', '2027-03-16T10:00:00Z')).toEqual({
      status: 'accepted',
      scope: 'series',
    });
    expect(buildEventResponseBody('tentative')).toEqual({ status: 'tentative' });
    // Guard against occurrence scope without a recurrence_id.
    expect(buildEventResponseBody('declined', 'occurrence')).toEqual({ status: 'declined' });

    expect(buildEventResponseBody('declined', undefined, undefined, { notify: true })).toEqual({
      status: 'declined',
      notify: true,
    });
    expect(
      buildEventResponseBody('declined', 'occurrence', '2027-03-16T10:00:00Z', {
        notify: true,
        comment: '  Out of office  ',
      }),
    ).toEqual({
      status: 'declined',
      scope: 'occurrence',
      recurrence_id: '2027-03-16T10:00:00Z',
      notify: true,
      comment: 'Out of office',
    });
    // Quiet declines never attach a comment.
    expect(
      buildEventResponseBody('declined', 'series', '2027-03-16T10:00:00Z', {
        notify: false,
        comment: 'Should be omitted',
      }),
    ).toEqual({
      status: 'declined',
      scope: 'series',
      notify: false,
    });
  });

  it('classifies restore outcomes for organizer-canceled, future declined, partial occurrence, and past events', () => {
    const base = {
      id: 'evt-1',
      etag: '"v2"',
      summary: 'Weekly sync',
      start: '2027-03-15T10:00:00Z',
      end: '2027-03-15T11:00:00Z',
      recurring: false,
      was_declined: true,
      is_past: false,
      organizer_cancelled: false,
    };

    // Organizer-canceled takes precedence and skips RSVP toast.
    expect(
      classifyCalendarRestoreOutcome({ ...base, organizer_cancelled: true }, { fromUndo: false }),
    ).toEqual({
      kind: 'organizer_cancelled',
    });

    // Future declined whole event triggers persistent RSVP prompt.
    expect(
      classifyCalendarRestoreOutcome(base, {
        fromUndo: true,
        nowMs: Date.parse('2027-03-15T09:00:00Z'),
      }),
    ).toEqual({
      kind: 'declined_prompt',
      scope: undefined,
      recurrenceID: undefined,
      reconciliationIncomplete: false,
    });

    // Partial declined occurrence carries occurrence scope + recurrenceID.
    expect(
      classifyCalendarRestoreOutcome(
        {
          ...base,
          recurring: true,
          recurrence_id: '2027-03-15T10:00:00Z',
          reconciliation_incomplete: true,
        },
        {
          fromUndo: false,
          nowMs: Date.parse('2027-03-15T10:30:00Z'), // in-progress is NOT past
        },
      ),
    ).toEqual({
      kind: 'declined_prompt',
      scope: 'occurrence',
      recurrenceID: '2027-03-15T10:00:00Z',
      reconciliationIncomplete: true,
    });

    // Past event via server flag skips RSVP prompt.
    expect(
      classifyCalendarRestoreOutcome(
        { ...base, is_past: true },
        {
          fromUndo: false,
          nowMs: Date.parse('2027-03-15T09:00:00Z'),
        },
      ),
    ).toEqual({
      kind: 'restored',
      silent: false,
      reconciliationIncomplete: false,
    });

    // Past event via browser clock (e.g. Playwright page.clock) also skips RSVP prompt.
    expect(
      classifyCalendarRestoreOutcome(base, {
        fromUndo: false,
        nowMs: Date.parse('2027-03-15T12:00:00Z'),
      }),
    ).toEqual({
      kind: 'restored',
      silent: false,
      reconciliationIncomplete: false,
    });

    // All-day and floating wall-clock restored events honor the caller's timezone.
    expect(
      classifyCalendarRestoreOutcome(
        {
          ...base,
          start: '2027-03-15',
          end: '2027-03-16',
        },
        {
          fromUndo: false,
          // 2027-03-16T02:00:00Z is still 2027-03-15 22:00 in America/New_York (not past),
          // whereas in UTC it is already 2027-03-16 (past).
          nowMs: Date.parse('2027-03-16T02:00:00Z'),
          timezone: 'America/New_York',
        },
      ),
    ).toEqual({
      kind: 'declined_prompt',
      scope: undefined,
      recurrenceID: undefined,
      reconciliationIncomplete: false,
    });
    expect(
      classifyCalendarRestoreOutcome(
        {
          ...base,
          start: '2027-03-15',
          end: '2027-03-16',
        },
        {
          fromUndo: false,
          nowMs: Date.parse('2027-03-16T02:00:00Z'),
          timezone: 'UTC',
        },
      ),
    ).toEqual({
      kind: 'restored',
      silent: false,
      reconciliationIncomplete: false,
    });

    // Non-declined event skips RSVP prompt.
    expect(
      classifyCalendarRestoreOutcome(
        { ...base, was_declined: false },
        {
          fromUndo: true,
          nowMs: Date.parse('2027-03-15T09:00:00Z'),
        },
      ),
    ).toEqual({
      kind: 'restored',
      silent: true,
      reconciliationIncomplete: false,
    });
  });

  it('shifts timed End by the current duration across hours and midnight', () => {
    // 1-hour default preserved
    expect(
      shiftEndForStartChange(
        '2027-03-14T09:00:00',
        '2027-03-14T10:00:00',
        '2027-03-15T14:00:00',
        false,
      ),
    ).toBe('2027-03-15T15:00:00');
    // Custom 90-minute duration crossing midnight
    expect(
      shiftEndForStartChange(
        '2027-03-14T09:00:00',
        '2027-03-14T10:30:00',
        '2027-03-14T23:00:00',
        false,
      ),
    ).toBe('2027-03-15T00:30:00');
    // Multi-day timed span preserved
    expect(
      shiftEndForStartChange(
        '2027-03-14T09:00:00',
        '2027-03-16T11:15:00',
        '2027-03-20T10:00:00',
        false,
      ),
    ).toBe('2027-03-22T12:15:00');
  });

  it('shifts all-day End using DST-safe civil-day arithmetic', () => {
    // 1-day all-day event
    expect(shiftEndForStartChange('2027-03-14', '2027-03-15', '2027-03-20', true)).toBe(
      '2027-03-21',
    );
    // Multi-day all-day event crossing spring-forward and fall-back DST boundaries
    expect(shiftEndForStartChange('2027-03-13', '2027-03-17', '2027-11-05', true)).toBe(
      '2027-11-09',
    );
    // Leap-year boundary
    expect(shiftEndForStartChange('2028-02-27', '2028-03-01', '2028-02-28', true)).toBe(
      '2028-03-02',
    );
  });

  it('falls back to 1 hour / 1 day when End was manually placed at or before Start', () => {
    expect(
      shiftEndForStartChange(
        '2027-03-14T14:00:00',
        '2027-03-14T10:00:00',
        '2027-03-14T15:00:00',
        false,
      ),
    ).toBe('2027-03-14T16:00:00');
    expect(
      shiftEndForStartChange(
        '2027-03-14T14:00:00',
        '2027-03-14T14:00:00',
        '2027-03-14T15:00:00',
        false,
      ),
    ).toBe('2027-03-14T16:00:00');
    expect(shiftEndForStartChange('2027-03-14', '2027-03-12', '2027-03-18', true)).toBe(
      '2027-03-19',
    );
    expect(shiftEndForStartChange('2027-03-14', '2027-03-14', '2027-03-18', true)).toBe(
      '2027-03-19',
    );
  });

  it('leaves End untouched on empty End or invalid/partial Start input and preserves custom duration across cleared Start', () => {
    expect(shiftEndForStartChange('2027-03-14T09:00:00', '', '2027-03-15T10:00:00', false)).toBe(
      '',
    );
    expect(shiftEndForStartChange('2027-03-14', '', '2027-03-15', true)).toBe('');
    expect(shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-14T11:00:00', '', false)).toBe(
      '2027-03-14T11:00:00',
    );
    expect(
      shiftEndForStartChange(
        '2027-03-14T09:00:00',
        '2027-03-14T11:00:00',
        '2027-02-30T10:00:00',
        false,
      ),
    ).toBe('2027-03-14T11:00:00');
    expect(shiftEndForStartChange('2027-03-14', '2027-03-17', '2027-02-30', true)).toBe(
      '2027-03-17',
    );

    // Recovering from a temporarily cleared Start preserves the prior 2-hour / 3-day duration.
    const timed2h = validEventDuration('2027-03-14T09:00:00', '2027-03-14T11:00:00', false);
    expect(
      shiftEndForStartChange('', '2027-03-14T11:00:00', '2027-03-15T14:00:00', false, timed2h),
    ).toBe('2027-03-15T16:00:00');
    const allDay3d = validEventDuration('2027-03-14', '2027-03-17', true);
    expect(shiftEndForStartChange('', '2027-03-17', '2027-03-20', true, allDay3d)).toBe(
      '2027-03-23',
    );
  });
});
