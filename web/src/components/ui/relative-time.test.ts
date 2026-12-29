import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../../lib/date-time';
import { keyChipStrokes, keyChipText } from './key-chips';
import { formatDayTime, formatExactTime, formatRelativeTime } from './relative-time';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('formatRelativeTime', () => {
  const now = new Date(2026, 2, 12, 15, 0, 0); // Thursday 12 March 2026, 15:00
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);
  const cases: [string, Date, string][] = [
    ['seconds ago', at(-20_000), 'Just now'],
    ['minutes ago', at(-2 * 60_000), '2 minutes ago'],
    ['hours ago today', at(-3 * 3_600_000), '3 hours ago'],
    ['yesterday', new Date(2026, 2, 11, 9, 0), 'Yesterday'],
    ['this week', new Date(2026, 2, 9, 9, 0), 'Monday'],
    ['this year', new Date(2026, 0, 4, 9, 0), 'Jan 4'],
    ['an earlier year', new Date(2024, 11, 24, 9, 0), 'Dec 24, 2024'],
    ['in a few minutes', at(5 * 60_000), 'In 5 minutes'],
    ['tomorrow', new Date(2026, 2, 13, 9, 0), 'Tomorrow'],
  ];
  for (const [name, date, label] of cases) {
    it(name, () => expect(formatRelativeTime(date, now, 'en-US')).toBe(label));
  }
});

describe('formatDayTime', () => {
  const now = new Date(2026, 2, 12, 15, 0, 0);
  const cases: [string, Date, string][] = [
    ['earlier today', new Date(2026, 2, 12, 8, 16), 'Today, 8:16 AM'],
    ['yesterday', new Date(2026, 2, 11, 21, 5), 'Yesterday'],
    ['this week', new Date(2026, 2, 9, 9, 0), 'Mar 9'],
    ['an earlier year', new Date(2024, 11, 24, 9, 0), 'Dec 24, 2024'],
  ];
  for (const [name, date, label] of cases) {
    it(name, () => expect(formatDayTime(date, now, 'en-US')).toBe(label));
  }
});

describe('keyChipStrokes', () => {
  it('splits a modifier stroke', () => {
    expect(keyChipStrokes('mod+k', false)).toEqual([['Ctrl', 'K']]);
    expect(keyChipStrokes('mod+k', true)).toEqual([['⌘', 'K']]);
  });
  it('splits a chord into strokes', () => {
    expect(keyChipStrokes('g e', false)).toEqual([['G'], ['E']]);
  });
  it('names arrows and keeps symbols', () => {
    expect(keyChipStrokes('shift+arrowleft', false)).toEqual([['Shift', '←']]);
    expect(keyChipStrokes('?', false)).toEqual([['?']]);
    expect(keyChipStrokes('mod++', false)).toEqual([['Ctrl', '+']]);
  });
  it('reads as text', () => {
    expect(keyChipText('g e')).toBe('G then E');
    expect(keyChipText('')).toBe('');
  });
});

describe('formatRelativeTime midSentence', () => {
  const now = new Date(2026, 2, 10, 12, 0);
  it('keeps relative words in lower case and dates as they are', () => {
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 59, 50), now, 'en-US', true)).toBe(
      'just now',
    );
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 55), now, 'en-US', true)).toBe(
      '5 minutes ago',
    );
    expect(formatRelativeTime(new Date(2026, 2, 9, 12, 0), now, 'en-US', true)).toBe('yesterday');
    expect(formatRelativeTime(new Date(2026, 1, 1), now, 'en-US', true)).toBe('Feb 1');
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 59, 50), now, 'en-US')).toBe('Just now');
  });
});

describe('relative-time user date/time preferences', () => {
  it('respects dateFormat, timeFormat, and timezone across formatRelativeTime, formatDayTime, and formatExactTime', () => {
    // 2026-12-10T02:30:00Z is Dec 9 21:30 in New York (-5) and Dec 10 11:30 in Tokyo (+9).
    const instant = new Date('2026-12-10T02:30:00Z');
    const now = new Date('2026-12-10T04:00:00Z'); // Dec 9 23:00 NY, Dec 10 13:00 Tokyo.
    const earlierInstant = new Date('2026-01-15T14:30:00Z'); // Jan 15 09:30 NY, Jan 15 23:30 Tokyo.

    // Same instant is "Today, 21:30" in NY (24h) and "Today, 11:30 AM" in Tokyo (12h).
    expect(
      formatDayTime(instant, now, 'en-US', { timezone: 'America/New_York', timeFormat: '24h' }),
    ).toBe('Today, 21:30');
    expect(
      formatDayTime(instant, now, 'en-US', { timezone: 'Asia/Tokyo', timeFormat: '12h' }),
    ).toBe('Today, 11:30 AM');

    // Cross-midnight day boundary: 2026-12-09T20:00:00Z is Dec 9 15:00 in NY (same day as Dec 9 23:00 -> "Today"),
    // but Dec 10 05:00 in Tokyo (same day as Dec 10 13:00 -> "Today"); while 2026-12-09T14:00:00Z is
    // Dec 9 09:00 NY (Today) vs Dec 9 23:00 Tokyo (Yesterday relative to Dec 10 13:00 Tokyo!).
    const crossMidnight = new Date('2026-12-09T14:00:00Z');
    expect(
      formatDayTime(crossMidnight, now, 'en-US', {
        timezone: 'America/New_York',
        timeFormat: '24h',
      }),
    ).toBe('Today, 09:00');
    expect(
      formatDayTime(crossMidnight, now, 'en-US', { timezone: 'Asia/Tokyo', timeFormat: '24h' }),
    ).toBe('Yesterday');

    // Date format (dmy, ymd, mdy) applies to older dates and exact tooltips.
    expect(
      formatRelativeTime(earlierInstant, now, 'en-US', false, {
        timezone: 'UTC',
        dateFormat: 'dmy',
      }),
    ).toBe('15 Jan');
    expect(
      formatRelativeTime(earlierInstant, now, 'en-US', false, {
        timezone: 'UTC',
        dateFormat: 'ymd',
      }),
    ).toBe('2026-01-15');
    expect(
      formatDayTime(earlierInstant, now, 'en-US', { timezone: 'UTC', dateFormat: 'dmy' }),
    ).toBe('15 Jan');
    expect(
      formatDayTime(earlierInstant, now, 'en-US', { timezone: 'UTC', dateFormat: 'ymd' }),
    ).toBe('2026-01-15');

    expect(
      formatExactTime(earlierInstant, 'en-US', {
        timezone: 'Asia/Tokyo',
        dateFormat: 'dmy',
        timeFormat: '24h',
      }),
    ).toBe('Thursday, 15 January 2026, 23:30');
    expect(
      formatExactTime(earlierInstant, 'en-US', {
        timezone: 'UTC',
        dateFormat: 'ymd',
        timeFormat: '24h',
      }),
    ).toBe('Thursday, 2026-01-15, 14:30');
    expect(
      formatExactTime(earlierInstant, 'en-US', {
        timezone: 'UTC',
        dateFormat: 'mdy',
        timeFormat: '12h',
      }),
    ).toBe('Thursday, January 15, 2026, 2:30 PM');

    // Reads the live preference snapshot when explicit prefs are omitted.
    setDateTimePreferences({ timezone: 'Asia/Tokyo', dateFormat: 'dmy', timeFormat: '24h' });
    expect(formatDayTime(instant, now, 'en-US')).toBe('Today, 11:30');
    expect(formatExactTime(earlierInstant, 'en-US')).toBe('Thursday, 15 January 2026, 23:30');
  });
});
