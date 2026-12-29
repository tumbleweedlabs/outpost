import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesQuery, profileQuery } from '../api/queries';
import { eventRange, formatDate } from '../calendar/dates';
import { instantToWall, matchZones } from '../calendar/time-zones';
import {
  DEFAULT_DATE_TIME_PREFERENCES,
  bindDateTimePreferencesQueryClient,
  dateTimePrefsFromPreferences,
  dayOfWeek,
  formatClockTime,
  formatCompactTimestamp,
  formatDateRange,
  formatDateTime,
  formatFullDate,
  formatLongDate,
  formatMediumDate,
  formatMinutesOfDay,
  formatMonthYear,
  formatNumericDate,
  formatShortDate,
  formatSmartDate,
  formatTime,
  formatWeekday,
  formatWeekdayDate,
  getBrowserTimeZone,
  getDateTimePreferences,
  isSameDay,
  isValidTimeZone,
  listTimeZones,
  parseDateFormat,
  parseTimeFormat,
  parseWeekStart,
  resetDateTimePreferencesForTests,
  resolveDateTimePrefs,
  resolveTimeZone,
  setDateTimePreferences,
  subscribeDateTimePreferences,
  toDayKey,
  todayKey,
  toStrictWallClock,
  toWallClock,
} from './date-time';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('date-time preference normalization and snapshot store', () => {
  it('normalizes preference enums and falls back safely', () => {
    expect(parseDateFormat('auto')).toBe('auto');
    expect(parseDateFormat('mdy')).toBe('mdy');
    expect(parseDateFormat('dmy')).toBe('dmy');
    expect(parseDateFormat('ymd')).toBe('ymd');
    expect(parseDateFormat('invalid')).toBe('auto');
    expect(parseDateFormat(undefined)).toBe('auto');

    expect(parseTimeFormat('12h')).toBe('12h');
    expect(parseTimeFormat('24h')).toBe('24h');
    expect(parseTimeFormat('other')).toBe('12h');

    expect(parseWeekStart('sunday')).toBe('sunday');
    expect(parseWeekStart('monday')).toBe('monday');
    expect(parseWeekStart('tuesday')).toBe('sunday');

    expect(dateTimePrefsFromPreferences(null)).toEqual(DEFAULT_DATE_TIME_PREFERENCES);
    expect(
      dateTimePrefsFromPreferences({
        calendar_timezone: 'Asia/Tokyo',
        calendar_time_format: '24h',
        calendar_week_start: 'monday',
        date_format: 'dmy',
      }),
    ).toEqual({
      timezone: 'Asia/Tokyo',
      timeFormat: '24h',
      dateFormat: 'dmy',
      weekStart: 'monday',
    });
  });

  it('validates and resolves IANA time zones with browser fallback', () => {
    const browser = getBrowserTimeZone();
    expect(browser.length).toBeGreaterThan(0);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Asia/Tokyo')).toBe(true);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('Local')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);

    expect(resolveTimeZone('Europe/London', 'UTC')).toBe('Europe/London');
    expect(resolveTimeZone('', 'UTC')).toBe('UTC');
    expect(resolveTimeZone('Not/AZone', 'UTC')).toBe('UTC');
    expect(resolveTimeZone('', '')).toBe(browser);

    const zones = listTimeZones('America/Los_Angeles', 'Asia/Tokyo');
    expect(zones).toContain('UTC');
    expect(zones).toContain('America/Los_Angeles');
    expect(zones).toContain('Asia/Tokyo');
    expect(zones).toEqual([...zones].sort());
  });

  it('updates imperative snapshot, notifies subscribers only on change, and honors overrides', () => {
    const listener = vi.fn();
    const unsub = subscribeDateTimePreferences(listener);
    expect(getDateTimePreferences()).toEqual(DEFAULT_DATE_TIME_PREFERENCES);

    setDateTimePreferences({
      timezone: 'Europe/Paris',
      timeFormat: '24h',
      dateFormat: 'dmy',
      weekStart: 'monday',
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getDateTimePreferences()).toEqual({
      timezone: 'Europe/Paris',
      timeFormat: '24h',
      dateFormat: 'dmy',
      weekStart: 'monday',
    });

    // Identical update does not trigger extra notifications.
    setDateTimePreferences({
      timezone: 'Europe/Paris',
      timeFormat: '24h',
      dateFormat: 'dmy',
      weekStart: 'monday',
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Accepting API Preferences shape works too.
    setDateTimePreferences({
      calendar_timezone: 'UTC',
      calendar_time_format: '12h',
      calendar_week_start: 'sunday',
      date_format: 'ymd',
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getDateTimePreferences()).toEqual({
      timezone: 'UTC',
      timeFormat: '12h',
      dateFormat: 'ymd',
      weekStart: 'sunday',
    });

    // Explicit overrides win over snapshot while inheriting omitted fields.
    expect(resolveDateTimePrefs({ timeFormat: '24h' })).toMatchObject({
      timezone: 'UTC',
      configuredTimezone: 'UTC',
      timeFormat: '24h',
      dateFormat: 'ymd',
      weekStart: 'sunday',
    });

    // Formatting without explicit prefs reads the live snapshot.
    expect(formatNumericDate('2026-12-09')).toBe('2026-12-09');

    unsub();
    setDateTimePreferences(null);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getDateTimePreferences()).toEqual(DEFAULT_DATE_TIME_PREFERENCES);
  });
});

describe('timezone projection and civil date handling', () => {
  it('projects absolute instants into configured time zone including across DST', () => {
    // 2026-12-10T02:30:00Z is Dec 9 in New York (-5), Dec 10 in UTC, Dec 10 11:30 in Tokyo (+9).
    const instant = '2026-12-10T02:30:00Z';
    expect(toWallClock(instant, { timezone: 'America/New_York' })).toBe('2026-12-09T21:30:00');
    expect(toWallClock(instant, { timezone: 'UTC' })).toBe('2026-12-10T02:30:00');
    expect(toWallClock(instant, { timezone: 'Asia/Tokyo' })).toBe('2026-12-10T11:30:00');

    expect(toDayKey(instant, { timezone: 'America/New_York' })).toBe('2026-12-09');
    expect(toDayKey(instant, { timezone: 'UTC' })).toBe('2026-12-10');
    expect(toDayKey(instant, { timezone: 'Asia/Tokyo' })).toBe('2026-12-10');

    // DST spring forward in New York: 2027-03-14 06:30Z = 01:30 EST, 07:30Z = 03:30 EDT.
    expect(toWallClock('2027-03-14T06:30:00Z', { timezone: 'America/New_York' })).toBe(
      '2027-03-14T01:30:00',
    );
    expect(toWallClock('2027-03-14T07:30:00Z', { timezone: 'America/New_York' })).toBe(
      '2027-03-14T03:30:00',
    );

    // dayOfWeek & isSameDay respect configured timezone.
    expect(dayOfWeek(instant, { timezone: 'America/New_York' })).toBe(3); // Wednesday Dec 9
    expect(dayOfWeek(instant, { timezone: 'UTC' })).toBe(4); // Thursday Dec 10
    expect(
      isSameDay('2026-12-09T23:00:00Z', '2026-12-10T02:30:00Z', { timezone: 'America/New_York' }),
    ).toBe(true);
    expect(isSameDay('2026-12-09T23:00:00Z', '2026-12-10T02:30:00Z', { timezone: 'UTC' })).toBe(
      false,
    );
    expect(todayKey({ timezone: 'Asia/Tokyo' }, new Date('2026-12-09T16:00:00Z'))).toBe(
      '2026-12-10',
    );
  });

  it('keeps civil dates and floating wall-clock strings unshifted across time zones', () => {
    for (const tz of ['Pacific/Honolulu', 'America/Los_Angeles', 'UTC', 'Asia/Tokyo']) {
      expect(toDayKey('2026-12-09', { timezone: tz })).toBe('2026-12-09');
      expect(toWallClock('2026-12-09T14:30:00', { timezone: tz })).toBe('2026-12-09T14:30:00');
      expect(dayOfWeek('2026-12-09', { timezone: tz })).toBe(3);
    }
  });

  it('handles invalid inputs gracefully without throwing', () => {
    expect(toWallClock('')).toBe('');
    expect(toWallClock('not-a-date')).toBe('');
    expect(toWallClock('2026-02-30')).toBe('');
    expect(toDayKey(new Date(Number.NaN))).toBe('');
    expect(toDayKey(Number.NaN)).toBe('');
    expect(dayOfWeek('invalid')).toBe(-1);
    expect(isSameDay('invalid', 'invalid')).toBe(false);
    expect(formatNumericDate('invalid')).toBe('');
    expect(formatShortDate('')).toBe('');
    expect(formatTime('invalid')).toBe('');
    expect(formatDateTime('invalid')).toBe('');
    expect(formatMinutesOfDay(Number.NaN)).toBe('');
    expect(formatClockTime('25:00')).toBe('');
    expect(formatClockTime('bad')).toBe('');
  });
});

describe('date formatting modes (auto, mdy, dmy, ymd)', () => {
  const sample = '2026-12-09';
  const sampleInstant = '2026-12-09T14:30:05Z';

  it('formats numeric dates for mdy, dmy, ymd, and auto locales', () => {
    expect(formatNumericDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe('12/09/2026');
    expect(formatNumericDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe('09/12/2026');
    expect(formatNumericDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe('2026-12-09');
    expect(formatNumericDate(sample, { dateFormat: 'auto', locale: 'en-US' })).toBe('12/09/2026');
    expect(formatNumericDate(sample, { dateFormat: 'auto', locale: 'en-GB' })).toBe('09/12/2026');
  });

  it('formats short, medium, long, full, and weekday dates for every dateFormat', () => {
    expect(formatShortDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe('Dec 9');
    expect(
      formatShortDate(sample, { dateFormat: 'mdy', locale: 'en-US' }, { includeYear: true }),
    ).toBe('Dec 9, 2026');
    expect(formatMediumDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe('Dec 9, 2026');
    expect(formatLongDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe('December 9, 2026');
    expect(formatFullDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe(
      'Wednesday, December 9, 2026',
    );
    expect(formatWeekdayDate(sample, { dateFormat: 'mdy', locale: 'en-US' })).toBe(
      'Wednesday, December 9',
    );
    expect(
      formatWeekdayDate(
        sample,
        { dateFormat: 'mdy', locale: 'en-US' },
        { weekday: 'short', month: 'short' },
      ),
    ).toBe('Wed, Dec 9');

    expect(formatShortDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe('9 Dec');
    expect(
      formatShortDate(sample, { dateFormat: 'dmy', locale: 'en-US' }, { includeYear: true }),
    ).toBe('9 Dec 2026');
    expect(formatMediumDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe('9 Dec 2026');
    expect(formatLongDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe('9 December 2026');
    expect(formatFullDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe(
      'Wednesday, 9 December 2026',
    );
    expect(formatWeekdayDate(sample, { dateFormat: 'dmy', locale: 'en-US' })).toBe(
      'Wednesday, 9 December',
    );

    expect(formatShortDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe('2026-12-09');
    expect(formatMediumDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe('2026-12-09');
    expect(formatLongDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe('2026-12-09');
    expect(formatFullDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe(
      'Wednesday, 2026-12-09',
    );
    expect(formatWeekdayDate(sample, { dateFormat: 'ymd', locale: 'en-US' })).toBe(
      'Wednesday, 2026-12-09',
    );

    expect(formatShortDate(sample, { dateFormat: 'auto', locale: 'en-US' })).toBe('Dec 9');
    expect(formatShortDate(sample, { dateFormat: 'auto', locale: 'en-GB' })).toBe('9 Dec');
    expect(formatFullDate(sample, { dateFormat: 'auto', locale: 'en-US' })).toBe(
      'Wednesday, December 9, 2026',
    );
  });

  it('formats times, clock strings, minutes of day, and combined date+time', () => {
    expect(formatTime(sampleInstant, { timezone: 'UTC', timeFormat: '12h', locale: 'en-US' })).toBe(
      '2:30 PM',
    );
    expect(formatTime(sampleInstant, { timezone: 'UTC', timeFormat: '24h', locale: 'en-US' })).toBe(
      '14:30',
    );
    expect(
      formatTime(
        sampleInstant,
        { timezone: 'UTC', timeFormat: '24h', locale: 'en-US' },
        { seconds: true },
      ),
    ).toBe('14:30:05');
    expect(
      formatTime(sampleInstant, {
        timezone: 'America/New_York',
        timeFormat: '12h',
        locale: 'en-US',
      }),
    ).toBe('9:30 AM');
    expect(
      formatTime(sampleInstant, {
        timezone: 'America/New_York',
        timeFormat: '24h',
        locale: 'en-US',
      }),
    ).toBe('09:30');

    expect(formatMinutesOfDay(0, { timeFormat: '12h', locale: 'en-US' })).toBe('12:00 AM');
    expect(formatMinutesOfDay(0, { timeFormat: '24h', locale: 'en-US' })).toBe('00:00');
    expect(formatMinutesOfDay(870, { timeFormat: '12h', locale: 'en-US' })).toBe('2:30 PM');
    expect(formatMinutesOfDay(870, { timeFormat: '24h', locale: 'en-US' })).toBe('14:30');
    expect(formatMinutesOfDay(600.5, { timeFormat: '24h', locale: 'en-US' })).toBe('10:00');

    expect(formatClockTime('09:05', { timeFormat: '12h', locale: 'en-US' })).toBe('9:05 AM');
    expect(formatClockTime('09:05', { timeFormat: '24h', locale: 'en-US' })).toBe('09:05');
    expect(formatClockTime('00:00', { timeFormat: '24h', locale: 'en-US' })).toBe('00:00');
    expect(
      formatClockTime('14:30:15', { timeFormat: '24h', locale: 'en-US' }, { seconds: true }),
    ).toBe('14:30:15');

    expect(
      formatDateTime(
        sampleInstant,
        { timezone: 'UTC', dateFormat: 'mdy', timeFormat: '12h', locale: 'en-US' },
        { style: 'short' },
      ),
    ).toBe('Dec 9, 2:30 PM');
    expect(
      formatDateTime(
        sampleInstant,
        { timezone: 'UTC', dateFormat: 'dmy', timeFormat: '24h', locale: 'en-US' },
        { style: 'medium' },
      ),
    ).toBe('9 Dec 2026, 14:30');
    expect(
      formatDateTime(
        sampleInstant,
        { timezone: 'UTC', dateFormat: 'ymd', timeFormat: '24h', locale: 'en-US' },
        { style: 'numeric' },
      ),
    ).toBe('2026-12-09, 14:30');
    expect(
      formatDateTime(
        sampleInstant,
        { timezone: 'UTC', dateFormat: 'mdy', timeFormat: '12h', locale: 'en-US' },
        { style: 'numeric' },
      ),
    ).toBe('12/09/2026, 2:30 PM');
  });

  it('formats month/year, weekday, ranges, compact timestamps, and smart dates', () => {
    expect(formatMonthYear(sample, { locale: 'en-US' })).toBe('December 2026');
    expect(formatMonthYear(sample, { locale: 'en-US' }, { month: 'short' })).toBe('Dec 2026');
    expect(formatWeekday(sample, { locale: 'en-US' }, 'long')).toBe('Wednesday');
    expect(formatWeekday(sample, { locale: 'en-US' }, 'short')).toBe('Wed');

    expect(
      formatDateRange('2026-11-29', '2026-12-05', { dateFormat: 'mdy', locale: 'en-US' }),
    ).toBe('Nov 29 – Dec 5');
    expect(
      formatDateRange('2026-11-29', '2026-12-05', { dateFormat: 'dmy', locale: 'en-US' }),
    ).toBe('29 Nov – 5 Dec');
    expect(
      formatDateRange('2026-11-29', '2026-12-05', { dateFormat: 'ymd', locale: 'en-US' }),
    ).toBe('2026-11-29 – 2026-12-05');
    expect(
      formatDateRange('2026-12-09', '2026-12-09', { dateFormat: 'mdy', locale: 'en-US' }),
    ).toBe('Dec 9');

    const now = new Date('2026-12-09T18:00:00Z');
    const prefs = {
      timezone: 'UTC',
      dateFormat: 'dmy' as const,
      timeFormat: '24h' as const,
      locale: 'en-US',
    };
    expect(formatCompactTimestamp('2026-12-09T09:15:00Z', prefs, now)).toBe('09:15');
    expect(formatCompactTimestamp('2026-11-04T09:15:00Z', prefs, now)).toBe('4 Nov');
    expect(formatCompactTimestamp('2025-11-04T09:15:00Z', prefs, now)).toBe('4 Nov 2025');

    expect(formatSmartDate('2026-12-09', prefs, now)).toBe('Today');
    expect(formatSmartDate('2026-12-08', prefs, now)).toBe('Yesterday');
    expect(formatSmartDate('2026-12-10', prefs, now)).toBe('Tomorrow');
    expect(formatSmartDate('2026-12-25', prefs, now)).toBe('25 Dec');
    expect(formatSmartDate('2027-01-05', prefs, now)).toBe('5 Jan 2027');
  });
});

describe('calendar dates & time-zone integration', () => {
  it('applies configured dateFormat across Calendar formatDate and eventRange helpers', () => {
    expect(formatDate('2026-12-09', { month: 'short', day: 'numeric' }, 'mdy')).toBe('Dec 9');
    expect(formatDate('2026-12-09', { month: 'short', day: 'numeric' }, 'dmy')).toBe('9 Dec');
    expect(formatDate('2026-12-09', { month: 'short', day: 'numeric' }, 'ymd')).toBe('2026-12-09');
    expect(
      formatDate('2026-12-09', { month: 'long', day: 'numeric', year: 'numeric' }, 'dmy'),
    ).toBe('9 December 2026');
    expect(
      formatDate('2026-12-09', { month: 'long', day: 'numeric', year: 'numeric' }, 'ymd'),
    ).toBe('2026-12-09');

    expect(eventRange('2027-03-09', '2027-03-12', '12h', 'dmy')).toEqual({
      day: 'Tuesday, 9 March – Thursday, 11 March',
      time: 'All day',
    });
    expect(eventRange('2027-03-09', '2027-03-12', '12h', 'ymd')).toEqual({
      day: 'Tuesday, 2027-03-09 – Thursday, 2027-03-11',
      time: 'All day',
    });
    expect(eventRange('2027-03-09T22:00:00', '2027-03-10T09:00:00', '24h', 'ymd')).toEqual({
      day: '2027-03-09, 22:00 – 2027-03-10, 09:00',
      time: '',
    });

    // Reads live snapshot when dateFormat argument is omitted.
    setDateTimePreferences({ dateFormat: 'ymd' });
    expect(formatDate('2026-12-09', { month: 'short', day: 'numeric' })).toBe('2026-12-09');
  });

  it('matches IANA zone IDs with underscores as well as city names', () => {
    const zones = ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'UTC'];
    expect(matchZones(zones, 'America/New_York').map(({ zone }) => zone)).toEqual([
      'America/New_York',
    ]);
    expect(matchZones(zones, 'Asia/Tokyo').map(({ zone }) => zone)).toEqual(['Asia/Tokyo']);
  });

  it('throws loudly on unrecognized time zones in strict wall-clock conversions', () => {
    const ts = Date.parse('2026-12-09T14:30:00Z');
    expect(toStrictWallClock(ts, 'Asia/Tokyo')).toBe('2026-12-09T23:30:00');
    expect(() => toStrictWallClock(ts, 'Mars/Olympus')).toThrow(RangeError);
    expect(() => instantToWall(ts, 'Mars/Olympus')).toThrow(RangeError);
  });

  it('syncs snapshot from QueryClient preferences cache and resets on sign-out', () => {
    const queryClient = new QueryClient();
    const unbind = bindDateTimePreferencesQueryClient(queryClient);
    try {
      const key = ['settings', 'preferences', 'usr_alice'] as const;
      expect(key).toEqual(preferencesQuery('usr_alice').queryKey);
      queryClient.setQueryData(key, {
        calendar_timezone: 'Europe/London',
        calendar_time_format: '24h',
        calendar_week_start: 'monday',
        date_format: 'dmy',
      });
      expect(getDateTimePreferences()).toEqual({
        timezone: 'Europe/London',
        timeFormat: '24h',
        dateFormat: 'dmy',
        weekStart: 'monday',
      });
      expect(formatDate('2026-12-09', { month: 'short', day: 'numeric' })).toBe('9 Dec');

      // Clearing preferences on sign-out resets snapshot back to defaults.
      queryClient.removeQueries({ queryKey: key });
      expect(getDateTimePreferences()).toEqual(DEFAULT_DATE_TIME_PREFERENCES);

      // Clearing session profile to null also resets snapshot.
      queryClient.setQueryData(key, {
        calendar_timezone: 'Asia/Tokyo',
        calendar_time_format: '24h',
        calendar_week_start: 'monday',
        date_format: 'ymd',
      });
      expect(getDateTimePreferences().dateFormat).toBe('ymd');
      queryClient.setQueryData(profileQuery.queryKey, null);
      expect(getDateTimePreferences()).toEqual(DEFAULT_DATE_TIME_PREFERENCES);
    } finally {
      unbind();
      queryClient.clear();
    }
  });
});
