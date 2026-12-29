import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import { formatInvitationTime } from './invite-card';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('formatInvitationTime', () => {
  it('formats single-day and multi-day all-day invitations with exclusive end dates', () => {
    const mdy = { dateFormat: 'mdy' as const, locale: 'en-US' };
    expect(formatInvitationTime('2026-12-09', '2026-12-10', true, 'America/New_York', mdy)).toBe(
      'Dec 9, 2026 · All day',
    );
    expect(formatInvitationTime('2026-12-09', '2026-12-12', true, 'America/New_York', mdy)).toBe(
      'Dec 9, 2026 – Dec 11, 2026 · All day',
    );

    const dmy = { dateFormat: 'dmy' as const, locale: 'en-US' };
    expect(formatInvitationTime('2026-12-09', '2026-12-12', true, 'UTC', dmy)).toBe(
      '9 Dec 2026 – 11 Dec 2026 · All day',
    );

    const ymd = { dateFormat: 'ymd' as const, locale: 'en-US' };
    expect(formatInvitationTime('2026-12-09', '', true, 'UTC', ymd)).toBe('2026-12-09 · All day');
  });

  it('formats timed zoned invitations across same-day and multi-day spans respecting 12h/24h and dateFormat', () => {
    expect(
      formatInvitationTime(
        '2026-12-09T19:00:00Z',
        '2026-12-09T20:30:00Z',
        false,
        'America/New_York',
        {
          dateFormat: 'mdy',
          timeFormat: '12h',
          locale: 'en-US',
        },
      ),
    ).toBe('Dec 9, 2026 · 2:00 PM – 3:30 PM');

    expect(
      formatInvitationTime('2026-12-09T19:00:00Z', '2026-12-09T20:30:00Z', false, 'UTC', {
        dateFormat: 'dmy',
        timeFormat: '24h',
        locale: 'en-US',
      }),
    ).toBe('9 Dec 2026 · 19:00 – 20:30');

    expect(
      formatInvitationTime('2026-12-09T23:00:00Z', '2026-12-10T01:00:00Z', false, 'UTC', {
        dateFormat: 'ymd',
        timeFormat: '24h',
        locale: 'en-US',
      }),
    ).toBe('2026-12-09 23:00 – 2026-12-10 01:00');
  });

  it('keeps floating wall-clock invitation times unshifted regardless of viewer timezone', () => {
    expect(
      formatInvitationTime('2026-12-09T09:00:00', '2026-12-09T10:00:00', false, 'Asia/Tokyo', {
        dateFormat: 'mdy',
        timeFormat: '12h',
        locale: 'en-US',
      }),
    ).toBe('Dec 9, 2026 · 9:00 AM – 10:00 AM');
  });

  it('inherits timeFormat and dateFormat from shared preferences when omitted', () => {
    setDateTimePreferences({ timezone: 'UTC', timeFormat: '24h', dateFormat: 'ymd' });
    expect(
      formatInvitationTime('2026-12-09T14:00:00Z', '', false, 'UTC', { locale: 'en-US' }),
    ).toBe('2026-12-09 · 14:00');
  });
});
