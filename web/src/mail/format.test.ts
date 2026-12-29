import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import { formatFullDate, formatShortDate } from './format';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('mail/format', () => {
  it('formats same-day, same-year, and prior-year timestamps respecting preferences', () => {
    const now = new Date('2026-12-09T18:00:00Z');
    const sameDay = '2026-12-09T14:30:00Z';
    const sameYear = '2026-10-05T14:30:00Z';
    const priorYear = '2025-10-05T14:30:00Z';

    const mdy12 = {
      timezone: 'UTC',
      timeFormat: '12h' as const,
      dateFormat: 'mdy' as const,
      locale: 'en-US',
    };
    expect(formatShortDate(sameDay, mdy12, now)).toBe('2:30 PM');
    expect(formatShortDate(sameYear, mdy12, now)).toBe('Oct 5');
    expect(formatShortDate(priorYear, mdy12, now)).toBe('Oct 5, 2025');

    const dmy24 = {
      timezone: 'UTC',
      timeFormat: '24h' as const,
      dateFormat: 'dmy' as const,
      locale: 'en-US',
    };
    expect(formatShortDate(sameDay, dmy24, now)).toBe('14:30');
    expect(formatShortDate(sameYear, dmy24, now)).toBe('5 Oct');
    expect(formatShortDate(priorYear, dmy24, now)).toBe('5 Oct 2025');

    const ymd24 = {
      timezone: 'UTC',
      timeFormat: '24h' as const,
      dateFormat: 'ymd' as const,
      locale: 'en-US',
    };
    expect(formatShortDate(sameYear, ymd24, now)).toBe('2026-10-05');
    expect(formatShortDate(priorYear, ymd24, now)).toBe('2025-10-05');
  });

  it('projects same-day checks into the configured timezone', () => {
    // 2026-12-09T03:00:00Z is Dec 9 in UTC but Dec 8 19:00 in America/Los_Angeles.
    const now = new Date('2026-12-09T06:00:00Z'); // Dec 8 22:00 LA, Dec 9 06:00 UTC
    const message = '2026-12-09T03:00:00Z';

    expect(
      formatShortDate(
        message,
        { timezone: 'America/Los_Angeles', timeFormat: '24h', dateFormat: 'mdy', locale: 'en-US' },
        now,
      ),
    ).toBe('19:00');
    expect(
      formatShortDate(
        '2026-12-08T06:00:00Z',
        { timezone: 'America/Los_Angeles', timeFormat: '24h', dateFormat: 'mdy', locale: 'en-US' },
        now,
      ),
    ).toBe('Dec 7');
  });

  it('formats full dates with dateFormat, timeFormat, and timezone', () => {
    const iso = '2026-12-09T19:05:00Z';
    expect(
      formatFullDate(iso, {
        timezone: 'America/New_York',
        timeFormat: '12h',
        dateFormat: 'mdy',
        locale: 'en-US',
      }),
    ).toBe('Dec 9, 2026, 2:05 PM');
    expect(
      formatFullDate(iso, {
        timezone: 'UTC',
        timeFormat: '24h',
        dateFormat: 'dmy',
        locale: 'en-US',
      }),
    ).toBe('9 Dec 2026, 19:05');
    expect(
      formatFullDate(iso, {
        timezone: 'UTC',
        timeFormat: '24h',
        dateFormat: 'ymd',
        locale: 'en-US',
      }),
    ).toBe('2026-12-09, 19:05');
  });

  it('reads from the shared preference snapshot and preserves invalid/empty fallback behavior', () => {
    setDateTimePreferences({ timezone: 'UTC', timeFormat: '24h', dateFormat: 'ymd' });
    expect(formatFullDate('2026-12-09T19:05:00Z', { locale: 'en-US' })).toBe('2026-12-09, 19:05');
    expect(formatShortDate('')).toBe('');
    expect(formatFullDate('')).toBe('');
    expect(formatShortDate('not-a-date')).toBe('not-a-date');
    expect(formatFullDate('not-a-date')).toBe('not-a-date');
  });
});
