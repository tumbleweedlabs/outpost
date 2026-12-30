// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { gridTimingPatch } from './grid-timing';

// 2027-03-10: New York is UTC-5 and Berlin UTC+1. New York starts daylight
// saving on 2027-03-14 at 02:00, so 02:30 that day never happens there.
const berlinMeeting = {
  start: '2027-03-10T15:00:00Z',
  end: '2027-03-10T16:00:00Z',
  wall_start: '2027-03-10T16:00:00',
  wall_end: '2027-03-10T17:00:00',
  timezone: 'Europe/Berlin',
  end_timezone: 'Europe/Berlin',
};

describe('gridTimingPatch', () => {
  it('moves a zoned event to the dropped grid time, written in its own zone', () => {
    expect(
      gridTimingPatch(
        berlinMeeting,
        { kind: 'move', start: '2027-03-10T11:30:00' },
        'America/New_York',
      ),
    ).toEqual({ start: '2027-03-10T17:30:00', end: '2027-03-10T18:30:00' });
  });

  it('resizes a zoned event end in its own zone', () => {
    expect(
      gridTimingPatch(
        berlinMeeting,
        { kind: 'resize', end: '2027-03-10T12:15:00' },
        'America/New_York',
      ),
    ).toEqual({ end: '2027-03-10T18:15:00' });
  });

  it('moves a floating event by wall time and keeps its length', () => {
    const floating = {
      start: '2027-03-10T09:00:00',
      end: '2027-03-10T10:00:00',
      wall_start: '2027-03-10T09:00:00',
      wall_end: '2027-03-10T10:00:00',
    };
    expect(
      gridTimingPatch(floating, { kind: 'move', start: '2027-03-11T14:00:00' }, 'America/New_York'),
    ).toEqual({ start: '2027-03-11T14:00:00', end: '2027-03-11T15:00:00' });
  });

  it('refuses a grid time skipped or repeated by a daylight-saving change', () => {
    const local = {
      ...berlinMeeting,
      start: '2027-03-14T05:00:00Z',
      end: '2027-03-14T06:00:00Z',
      wall_start: '2027-03-14T00:00:00',
      wall_end: '2027-03-14T01:00:00',
      timezone: 'America/New_York',
      end_timezone: 'America/New_York',
    };
    expect(() =>
      gridTimingPatch(local, { kind: 'move', start: '2027-03-14T02:30:00' }, 'America/New_York'),
    ).toThrow(/clock change/);

    // Fall-back repeated hour in America/New_York (2027-11-07 01:30 happens twice).
    const fallBack = {
      ...berlinMeeting,
      start: '2027-11-07T04:00:00Z',
      end: '2027-11-07T05:00:00Z',
      wall_start: '2027-11-07T00:00:00',
      wall_end: '2027-11-07T01:00:00',
      timezone: 'America/New_York',
      end_timezone: 'America/New_York',
    };
    expect(() =>
      gridTimingPatch(fallBack, { kind: 'move', start: '2027-11-07T01:30:00' }, 'America/New_York'),
    ).toThrow(/clock change/);
  });

  it('refuses an end at or before the start', () => {
    expect(() =>
      gridTimingPatch(
        berlinMeeting,
        { kind: 'resize', end: '2027-03-10T10:00:00' },
        'America/New_York',
      ),
    ).toThrow(/after the start/);
  });

  // A weekly 10:00 New York series that began on 2027-03-03, before daylight
  // saving. The selected occurrence on 2027-03-17 is at 14:00Z.
  const occurrence = {
    start: '2027-03-17T14:00:00Z',
    end: '2027-03-17T15:00:00Z',
    wall_start: '2027-03-17T10:00:00',
    wall_end: '2027-03-17T11:00:00',
    timezone: 'America/New_York',
    end_timezone: 'America/New_York',
  };
  const series = {
    start: '2027-03-03T15:00:00Z',
    end: '2027-03-03T16:00:00Z',
    wall_start: '2027-03-03T10:00:00',
    wall_end: '2027-03-03T11:00:00',
    timezone: 'America/New_York',
    end_timezone: 'America/New_York',
  };

  it('shifts the whole series by the wall-time change of the dragged occurrence', () => {
    expect(
      gridTimingPatch(
        occurrence,
        { kind: 'move', start: '2027-03-17T11:00:00' },
        'America/New_York',
        series,
      ),
    ).toEqual({ start: '2027-03-03T11:00:00', end: '2027-03-03T12:00:00' });
  });

  it('applies a resized occurrence length to the series master', () => {
    expect(
      gridTimingPatch(
        occurrence,
        { kind: 'resize', end: '2027-03-17T11:30:00' },
        'America/New_York',
        series,
      ),
    ).toEqual({ end: '2027-03-03T11:30:00' });
  });
});
