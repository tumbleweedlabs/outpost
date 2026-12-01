import { describe, expect, it } from 'vitest';
import { customZonedTime, formatScheduledTime, timePresets, userTimeZone, wallClockValue } from './time-presets';

describe('time-presets', () => {
  it('computes Later today, Tomorrow 9 AM, and Next week in the User timezone across DST', () => {
    // 2026-03-07 10:15 AM EST in New York; DST starts next morning (2026-03-08 2:00 AM -> 3:00 AM).
    const now = new Date('2026-03-07T15:15:00Z');
    const presets = timePresets(now, 'America/New_York');
    const byID = Object.fromEntries(presets.map((p) => [p.id, p]));

    expect(byID.later_today?.at?.toISOString()).toBe('2026-03-07T19:00:00.000Z'); // 2:00 PM EST
    expect(byID.tomorrow?.at?.toISOString()).toBe('2026-03-08T13:00:00.000Z'); // 9:00 AM EDT (UTC-4)
    expect(byID.next_week?.at?.toISOString()).toBe('2026-03-09T13:00:00.000Z'); // Mon 9:00 AM EDT
  });

  it('round-trips a custom wall-clock time in the User timezone', () => {
    const instant = customZonedTime('2026-12-24T09:30', 'America/Los_Angeles');
    expect(instant?.toISOString()).toBe('2026-12-24T17:30:00.000Z');
    expect(wallClockValue(instant!, 'America/Los_Angeles')).toBe('2026-12-24T09:30');
    expect(formatScheduledTime(instant!, 'America/Los_Angeles')).toMatch(/Dec 24/);
  });

  it('prefers the explicit User timezone preference when provided', () => {
    expect(userTimeZone('Europe/Paris')).toBe('Europe/Paris');
    expect(userTimeZone(undefined)).not.toBe('');
  });
});
