/** @jest-environment node */
import {
  BIRTHDAYS_CALENDAR_COLOR,
  CALENDAR_COLOR_PALETTE,
  DEFAULT_CALENDAR_COLOR,
  TASKS_CALENDAR_COLOR,
  calendarEventOverlapsRange,
  filterOccurrencesForRange,
  nextCalendarColor,
  type CalendarEventResource,
} from './projection';
import {
  BIRTHDAYS_CALENDAR_COLOR as SCREEN_BIRTHDAYS_CALENDAR_COLOR,
  CALENDAR_COLOR_PALETTE as SCREEN_CALENDAR_COLOR_PALETTE,
  DEFAULT_CALENDAR_COLOR as SCREEN_DEFAULT_CALENDAR_COLOR,
  TASKS_CALENDAR_COLOR as SCREEN_TASKS_CALENDAR_COLOR,
  calendarEventOverlapsRange as screenCalendarEventOverlapsRange,
  filterOccurrencesForRange as screenFilterOccurrencesForRange,
  nextCalendarColor as screenNextCalendarColor,
} from '../screens/calendar/calendar-projection';

function makeEvent(overrides: Partial<CalendarEventResource> = {}): CalendarEventResource {
  return {
    id: 'evt_1',
    calendar_id: 'cal_personal',
    summary: 'Standup',
    start: '2026-12-10T15:00:00Z',
    end: '2026-12-10T15:30:00Z',
    editable_start: true,
    recurring: false,
    etag: '"evt-1"',
    ...overrides,
  };
}

describe('calendar-primitives/projection', () => {
  it('exposes canonical Calendar color palette defaults and selects the next unused color', () => {
    expect(CALENDAR_COLOR_PALETTE).toHaveLength(8);
    expect(DEFAULT_CALENDAR_COLOR).toBe('#3b82f6');
    expect(BIRTHDAYS_CALENDAR_COLOR).toBe('#a855f7');
    expect(TASKS_CALENDAR_COLOR).toBe('#0891b2');

    expect(nextCalendarColor([])).toBe('#3b82f6');
    expect(nextCalendarColor([' #3B82F6 '])).toBe('#16a34a');
    expect(nextCalendarColor(CALENDAR_COLOR_PALETTE.map((entry) => entry.color))).toBe('#3b82f6');
    expect(nextCalendarColor([...CALENDAR_COLOR_PALETTE.map((e) => e.color), '#111111'])).toBe(
      '#16a34a',
    );
  });

  it('filters and deduplicates occurrences overlapping [start, endExclusive) in viewer timezone', () => {
    const events: CalendarEventResource[] = [
      // All-day event on Dec 10 (exclusive end Dec 11)
      makeEvent({ id: 'evt_allday', start: '2026-12-10', end: '2026-12-11' }),
      // Duplicate of all-day event (must be deduplicated)
      makeEvent({ id: 'evt_allday', start: '2026-12-10', end: '2026-12-11' }),
      // Dec 11 02:00Z is Dec 10 21:00 in America/New_York -> overlaps Dec 10 in NY, not UTC
      makeEvent({
        id: 'evt_late_ny',
        start: '2026-12-11T02:00:00Z',
        end: '2026-12-11T03:00:00Z',
      }),
      // Ends exactly at midnight UTC on Dec 10 -> belongs strictly to Dec 09, must not bleed into Dec 10
      makeEvent({
        id: 'evt_midnight_end',
        start: '2026-12-09T23:00:00Z',
        end: '2026-12-10T00:00:00Z',
      }),
      // Two distinct occurrences of the same recurring series
      makeEvent({
        id: 'evt_series',
        recurrence_id: '2026-12-10T10:00:00Z',
        start: '2026-12-10T10:00:00Z',
        end: '2026-12-10T10:30:00Z',
        recurring: true,
      }),
      makeEvent({
        id: 'evt_series',
        recurrence_id: '2026-12-11T10:00:00Z',
        start: '2026-12-11T10:00:00Z',
        end: '2026-12-11T10:30:00Z',
        recurring: true,
      }),
    ];

    const utcMatches = filterOccurrencesForRange(events, '2026-12-10', '2026-12-11', 'UTC');
    expect(utcMatches.map((e) => `${e.id}:${e.recurrence_id ?? ''}`)).toEqual([
      'evt_allday:',
      'evt_series:2026-12-10T10:00:00Z',
    ]);

    const nyMatches = filterOccurrencesForRange(
      events,
      '2026-12-10',
      '2026-12-11',
      'America/New_York',
    );
    expect(nyMatches.map((e) => `${e.id}:${e.recurrence_id ?? ''}`)).toEqual([
      'evt_allday:',
      'evt_late_ny:',
      'evt_series:2026-12-10T10:00:00Z',
    ]);

    expect(
      calendarEventOverlapsRange(events[3]!, '2026-12-10', '2026-12-11', 'UTC'),
    ).toBe(false);
    expect(
      calendarEventOverlapsRange(events[3]!, '2026-12-09', '2026-12-10', 'UTC'),
    ).toBe(true);
    expect(filterOccurrencesForRange(events, '2026-12-11', '2026-12-10', 'UTC')).toEqual([]);
    expect(filterOccurrencesForRange(events, 'invalid', '2026-12-11', 'UTC')).toEqual([]);
  });

  it('preserves backward-compatible re-exports on screens/calendar/calendar-projection', () => {
    expect(SCREEN_CALENDAR_COLOR_PALETTE).toBe(CALENDAR_COLOR_PALETTE);
    expect(SCREEN_DEFAULT_CALENDAR_COLOR).toBe(DEFAULT_CALENDAR_COLOR);
    expect(SCREEN_BIRTHDAYS_CALENDAR_COLOR).toBe(BIRTHDAYS_CALENDAR_COLOR);
    expect(SCREEN_TASKS_CALENDAR_COLOR).toBe(TASKS_CALENDAR_COLOR);
    expect(screenNextCalendarColor).toBe(nextCalendarColor);
    expect(screenCalendarEventOverlapsRange).toBe(calendarEventOverlapsRange);
    expect(screenFilterOccurrencesForRange).toBe(filterOccurrencesForRange);
  });
});
