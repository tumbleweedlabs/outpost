import { describe, expect, it } from 'vitest';
import { gridTimingPatch, shiftEndForStartChange, validEventDuration } from './event-timing';

// 2027-03-10: New York is UTC-5 and Berlin UTC+1. New York starts daylight
// saving on 2027-03-14 at 02:00, so 02:30 that day never happens there.
const berlinMeeting = {
  start: '2027-03-10T15:00:00Z', end: '2027-03-10T16:00:00Z',
  wall_start: '2027-03-10T16:00:00', wall_end: '2027-03-10T17:00:00',
  timezone: 'Europe/Berlin', end_timezone: 'Europe/Berlin',
};

describe('gridTimingPatch', () => {
  it('moves a zoned event to the dropped grid time, written in its own zone', () => {
    expect(gridTimingPatch(berlinMeeting, { kind: 'move', start: '2027-03-10T11:30:00' }, 'America/New_York'))
      .toEqual({ start: '2027-03-10T17:30:00', end: '2027-03-10T18:30:00' });
  });

  it('resizes a zoned event end in its own zone', () => {
    expect(gridTimingPatch(berlinMeeting, { kind: 'resize', end: '2027-03-10T12:15:00' }, 'America/New_York'))
      .toEqual({ end: '2027-03-10T18:15:00' });
  });

  it('moves a floating event by wall time and keeps its length', () => {
    const floating = { start: '2027-03-10T09:00:00', end: '2027-03-10T10:00:00',
      wall_start: '2027-03-10T09:00:00', wall_end: '2027-03-10T10:00:00' };
    expect(gridTimingPatch(floating, { kind: 'move', start: '2027-03-11T14:00:00' }, 'America/New_York'))
      .toEqual({ start: '2027-03-11T14:00:00', end: '2027-03-11T15:00:00' });
  });

  it('refuses a grid time skipped by a daylight-saving change', () => {
    const local = { ...berlinMeeting, start: '2027-03-14T05:00:00Z', end: '2027-03-14T06:00:00Z',
      wall_start: '2027-03-14T00:00:00', wall_end: '2027-03-14T01:00:00',
      timezone: 'America/New_York', end_timezone: 'America/New_York' };
    expect(() => gridTimingPatch(local, { kind: 'move', start: '2027-03-14T02:30:00' }, 'America/New_York'))
      .toThrow(/clock change/);
  });

  it('refuses an end at or before the start', () => {
    expect(() => gridTimingPatch(berlinMeeting, { kind: 'resize', end: '2027-03-10T10:00:00' }, 'America/New_York'))
      .toThrow(/after the start/);
  });

  // A weekly 10:00 New York series that began on 2027-03-03, before daylight
  // saving. The selected occurrence on 2027-03-17 is at 14:00Z.
  const occurrence = { start: '2027-03-17T14:00:00Z', end: '2027-03-17T15:00:00Z',
    wall_start: '2027-03-17T10:00:00', wall_end: '2027-03-17T11:00:00',
    timezone: 'America/New_York', end_timezone: 'America/New_York' };
  const series = { start: '2027-03-03T15:00:00Z', end: '2027-03-03T16:00:00Z',
    wall_start: '2027-03-03T10:00:00', wall_end: '2027-03-03T11:00:00',
    timezone: 'America/New_York', end_timezone: 'America/New_York' };

  it('shifts the whole series by the wall-time change of the dragged occurrence', () => {
    expect(gridTimingPatch(occurrence, { kind: 'move', start: '2027-03-17T11:00:00' }, 'America/New_York', series))
      .toEqual({ start: '2027-03-03T11:00:00', end: '2027-03-03T12:00:00' });
  });

  it('applies a resized occurrence length to the series master', () => {
    expect(gridTimingPatch(occurrence, { kind: 'resize', end: '2027-03-17T11:30:00' }, 'America/New_York', series))
      .toEqual({ end: '2027-03-03T11:30:00' });
  });
});

describe('shiftEndForStartChange', () => {
  it('shifts timed End by the current duration across hours and midnight', () => {
    // 1-hour default preserved
    expect(
      shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-14T10:00:00', '2027-03-15T14:00:00', false),
    ).toBe('2027-03-15T15:00:00');
    // Custom 90-minute duration crossing midnight
    expect(
      shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-14T10:30:00', '2027-03-14T23:00:00', false),
    ).toBe('2027-03-15T00:30:00');
    // Multi-day timed span preserved
    expect(
      shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-16T11:15:00', '2027-03-20T10:00:00', false),
    ).toBe('2027-03-22T12:15:00');
  });

  it('shifts all-day End using DST-safe civil-day arithmetic', () => {
    // 1-day all-day event
    expect(
      shiftEndForStartChange('2027-03-14', '2027-03-15', '2027-03-20', true),
    ).toBe('2027-03-21');
    // Multi-day all-day event crossing spring-forward and fall-back DST boundaries
    expect(
      shiftEndForStartChange('2027-03-13', '2027-03-17', '2027-11-05', true),
    ).toBe('2027-11-09');
    // Leap-year boundary
    expect(
      shiftEndForStartChange('2028-02-27', '2028-03-01', '2028-02-28', true),
    ).toBe('2028-03-02');
  });

  it('falls back to 1 hour / 1 day when End was manually placed at or before Start', () => {
    expect(
      shiftEndForStartChange('2027-03-14T14:00:00', '2027-03-14T10:00:00', '2027-03-14T15:00:00', false),
    ).toBe('2027-03-14T16:00:00');
    expect(
      shiftEndForStartChange('2027-03-14T14:00:00', '2027-03-14T14:00:00', '2027-03-14T15:00:00', false),
    ).toBe('2027-03-14T16:00:00');
    expect(
      shiftEndForStartChange('2027-03-14', '2027-03-12', '2027-03-18', true),
    ).toBe('2027-03-19');
    expect(
      shiftEndForStartChange('2027-03-14', '2027-03-14', '2027-03-18', true),
    ).toBe('2027-03-19');
  });

  it('leaves End untouched on empty End or invalid/partial Start input and preserves custom duration across cleared Start', () => {
    expect(shiftEndForStartChange('2027-03-14T09:00:00', '', '2027-03-15T10:00:00', false)).toBe('');
    expect(shiftEndForStartChange('2027-03-14', '', '2027-03-15', true)).toBe('');
    expect(shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-14T11:00:00', '', false)).toBe('2027-03-14T11:00:00');
    expect(shiftEndForStartChange('2027-03-14T09:00:00', '2027-03-14T11:00:00', '2027-02-30T10:00:00', false)).toBe('2027-03-14T11:00:00');
    expect(shiftEndForStartChange('2027-03-14', '2027-03-17', '2027-02-30', true)).toBe('2027-03-17');

    // Recovering from a temporarily cleared Start preserves the prior 2-hour / 3-day duration.
    const timed2h = validEventDuration('2027-03-14T09:00:00', '2027-03-14T11:00:00', false);
    expect(shiftEndForStartChange('', '2027-03-14T11:00:00', '2027-03-15T14:00:00', false, timed2h)).toBe('2027-03-15T16:00:00');
    const allDay3d = validEventDuration('2027-03-14', '2027-03-17', true);
    expect(shiftEndForStartChange('', '2027-03-17', '2027-03-20', true, allDay3d)).toBe('2027-03-23');
  });
});
