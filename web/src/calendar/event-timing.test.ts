import { describe, expect, it } from 'vitest';
import { createCalendarClock } from './dates';
import {
  allDayEndToExclusive,
  allDayEndToInclusive,
  desktopNewEventRange,
  toggleEventAllDay,
  validEventDuration,
  validateEventDraftTiming,
} from './event-timing';

describe('inclusive all-day End date conversion', () => {
  it('converts exclusive API all-day End dates to inclusive UI dates and back', () => {
    // Single-day event: Mar 16 - Mar 16 inclusive <-> Mar 16 - Mar 17 exclusive
    expect(allDayEndToInclusive('2027-03-17')).toBe('2027-03-16');
    expect(allDayEndToExclusive('2027-03-16')).toBe('2027-03-17');
    // Two-day event: Mar 16 - Mar 17 inclusive <-> Mar 16 - Mar 18 exclusive
    expect(allDayEndToInclusive('2027-03-18')).toBe('2027-03-17');
    expect(allDayEndToExclusive('2027-03-17')).toBe('2027-03-18');
    // Month and leap-year boundaries
    expect(allDayEndToInclusive('2028-03-01')).toBe('2028-02-29');
    expect(allDayEndToExclusive('2028-02-29')).toBe('2028-03-01');
    expect(allDayEndToInclusive('2027-01-01')).toBe('2026-12-31');
    expect(allDayEndToExclusive('2026-12-31')).toBe('2027-01-01');
    // Empty and invalid values stay empty
    expect(allDayEndToInclusive('')).toBe('');
    expect(allDayEndToExclusive('')).toBe('');
    expect(allDayEndToInclusive('2027-02-30')).toBe('');
    expect(allDayEndToExclusive('not-a-date')).toBe('');
  });
});

describe('toggleEventAllDay', () => {
  it('remembers prior timed Start/End clock times across an All day round-trip', () => {
    const toAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '2027-03-16T15:30:00', allDay: false },
      true,
    );
    expect(toAllDay.allDay).toBe(true);
    expect(toAllDay.start).toBe('2027-03-16');
    expect(toAllDay.end).toBe('2027-03-17'); // exclusive -> Mar 16 inclusive
    expect(toAllDay.remembered).toEqual({
      startTime: '14:00:00',
      endTime: '15:30:00',
      endsAtNextMidnight: false,
    });

    const backToTimed = toggleEventAllDay(toAllDay, false, toAllDay.remembered);
    expect(backToTimed.allDay).toBe(false);
    expect(backToTimed.start).toBe('2027-03-16T14:00:00');
    expect(backToTimed.end).toBe('2027-03-16T15:30:00');
  });

  it('preserves late-night next-day midnight end across All day round-trip', () => {
    const toAllDay = toggleEventAllDay(
      { start: '2027-03-16T23:00:00', end: '2027-03-17T00:00:00', allDay: false },
      true,
    );
    expect(toAllDay.start).toBe('2027-03-16');
    expect(toAllDay.end).toBe('2027-03-17');
    expect(toAllDay.remembered?.endsAtNextMidnight).toBe(true);

    const backToTimed = toggleEventAllDay(toAllDay, false, toAllDay.remembered);
    expect(backToTimed.start).toBe('2027-03-16T23:00:00');
    expect(backToTimed.end).toBe('2027-03-17T00:00:00');
  });

  it('never produces End < Start when unchecking All day on degenerate or shortened all-day ranges', () => {
    // Degenerate all-day event where end === start (previously produced addDays(start, -1)!)
    const degenerate = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-16', allDay: true },
      false,
    );
    expect(degenerate.start).toBe('2027-03-16T09:00:00');
    expect(degenerate.end).toBe('2027-03-16T10:00:00');
    expect(validEventDuration(degenerate.start, degenerate.end, false)).toBe(3_600_000);

    // Degenerate all-day event where end < start
    const inverted = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-14', allDay: true },
      false,
    );
    expect(inverted.start).toBe('2027-03-16T09:00:00');
    expect(inverted.end).toBe('2027-03-16T10:00:00');

    // Multi-day timed event (Mar 16 14:00 -> Mar 17 10:00) toggled to all-day, shortened to 1 day, then toggled back
    const multiAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '2027-03-17T10:00:00', allDay: false },
      true,
    );
    expect(multiAllDay.end).toBe('2027-03-18'); // exclusive -> Mar 17 inclusive
    const shortenedTimed = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-17', allDay: true },
      false,
      multiAllDay.remembered,
    );
    expect(shortenedTimed.start).toBe('2027-03-16T14:00:00');
    expect(shortenedTimed.end).toBe('2027-03-16T15:00:00');
    expect(validEventDuration(shortenedTimed.start, shortenedTimed.end, false)).toBe(3_600_000);

    // Empty End stays empty across toggle
    const emptyAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '', allDay: false },
      true,
    );
    expect(emptyAllDay.end).toBe('');
    const emptyTimed = toggleEventAllDay(emptyAllDay, false, emptyAllDay.remembered);
    expect(emptyTimed.start).toBe('2027-03-16T14:00:00');
    expect(emptyTimed.end).toBe('');
  });
});

describe('validateEventDraftTiming', () => {
  it('validates Start/End ordering for timed and all-day events while allowing empty End', () => {
    expect(
      validateEventDraftTiming({
        start: '2027-03-16T09:00:00',
        end: '2027-03-16T10:00:00',
        allDay: false,
      }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16T09:00:00', end: '', allDay: false }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '2027-03-17', allDay: true }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '', allDay: true }),
    ).toBeUndefined();

    expect(
      validateEventDraftTiming({
        start: '2027-03-16T10:00:00',
        end: '2027-03-16T09:00:00',
        allDay: false,
      }),
    ).toEqual({
      field: 'end',
      message: 'End must be after start.',
    });
    expect(
      validateEventDraftTiming({
        start: '2027-03-16T10:00:00',
        end: '2027-03-16T10:00:00',
        allDay: false,
      }),
    ).toEqual({
      field: 'end',
      message: 'End must be after start.',
    });
    // Exclusive end <= start corresponds to inclusive end < start.
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '2027-03-16', allDay: true }),
    ).toEqual({
      field: 'end',
      message: 'End date must be on or after the start date.',
    });
    expect(validateEventDraftTiming({ start: '', end: '', allDay: false })).toEqual({
      field: 'start',
      message: 'Choose a start date and time.',
    });
    expect(validateEventDraftTiming({ start: '', end: '', allDay: true })).toEqual({
      field: 'start',
      message: 'Choose a start date.',
    });
  });
});

describe('desktopNewEventRange', () => {
  it('seeds next whole hour with 1-hour duration on today when in view, or anchored to viewedDate otherwise', () => {
    const utc = createCalendarClock('UTC').wallClock;
    const now = new Date('2027-03-16T13:25:00Z');
    // Today in view -> exact nextWholeHourRange
    expect(
      desktopNewEventRange(
        now,
        utc,
        '2027-03-16',
        ['2027-03-15', '2027-03-16', '2027-03-17'],
        '2027-03-16',
      ),
    ).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
    // Viewing another week -> anchored to viewedDate with the next whole hour and 1-hour duration
    expect(desktopNewEventRange(now, utc, '2027-04-05', ['2027-04-05'], '2027-03-16')).toEqual({
      start: '2027-04-05T14:00:00',
      end: '2027-04-05T15:00:00',
    });
    // Late night 22:30 -> 23:00 to next day 00:00, preserved when anchored to viewedDate
    const late = new Date('2027-03-16T22:30:00Z');
    expect(desktopNewEventRange(late, utc, '2027-04-05', ['2027-04-05'], '2027-03-16')).toEqual({
      start: '2027-04-05T23:00:00',
      end: '2027-04-06T00:00:00',
    });
  });
});
