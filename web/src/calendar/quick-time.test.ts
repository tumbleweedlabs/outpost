import { describe, expect, it } from 'vitest';
import { createCalendarClock } from './dates';
import { durationLabel, endSuggestions, nextWholeHourRange, parseClockTime, wallTime } from './quick-time';

describe('quick create times', () => {
  it('reads typed times', () => {
    expect(parseClockTime('13:00')).toBe(780);
    expect(parseClockTime('1pm')).toBe(780);
    expect(parseClockTime('1:30 PM')).toBe(810);
    expect(parseClockTime('12:15 a.m.')).toBe(15);
    expect(parseClockTime('12 pm')).toBe(720);
    expect(parseClockTime('0930')).toBe(570);
    expect(parseClockTime('9')).toBe(540);
    expect(parseClockTime('24:00')).toBe(1440);
    for (const bad of ['', 'noon', '25:00', '13pm', '9:75', '0 am']) expect(parseClockTime(bad)).toBeUndefined();
  });

  it('labels end suggestions with the length', () => {
    expect(durationLabel(45)).toBe('45 min');
    expect(durationLabel(60)).toBe('1 hr');
    expect(durationLabel(90)).toBe('1 hr 30 min');
    const options = endSuggestions(675, '24h');
    expect(options[0]).toEqual({ value: '11:30', label: '15 min' });
    expect(options[3]).toEqual({ value: '12:15', label: '1 hr' });
    expect(endSuggestions(1410, '24h').map(({ value }) => value)).toEqual(['23:45', '00:00']);
  });

  it('writes wall times, with the end of the day on the next day', () => {
    expect(wallTime('2027-03-16', 675)).toBe('2027-03-16T11:15:00');
    expect(wallTime('2027-03-16', 1440)).toBe('2027-03-17T00:00:00');
  });

  it('computes the next whole hour with a 1-hour duration across midnight, year boundaries, and DST changes', () => {
    const utc = createCalendarClock('UTC').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-16T13:29:27Z'), utc)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T13:00:00Z'), utc)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T22:45:00Z'), utc)).toEqual({
      start: '2027-03-16T23:00:00',
      end: '2027-03-17T00:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T23:15:00Z'), utc)).toEqual({
      start: '2027-03-17T00:00:00',
      end: '2027-03-17T01:00:00',
    });
    expect(nextWholeHourRange(new Date('2026-12-31T23:59:59.500Z'), utc)).toEqual({
      start: '2027-01-01T00:00:00',
      end: '2027-01-01T01:00:00',
    });

    // Spring-forward in America/New_York (2027-03-14 01:30 EST -> 03:00 EDT; 02:00 does not exist).
    const ny = createCalendarClock('America/New_York').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-14T06:30:00Z'), ny)).toEqual({
      start: '2027-03-14T03:00:00',
      end: '2027-03-14T04:00:00',
    });

    // Half-hour offset timezone (Asia/Kolkata, UTC+05:30): 13:20 IST -> 14:00 to 15:00 IST.
    const ist = createCalendarClock('Asia/Kolkata').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-16T07:50:00Z'), ist)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
  });
});
