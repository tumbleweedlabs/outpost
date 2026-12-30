import {
  addCivilDays,
  parseCivilDateUTC,
  parseWallDateTimeUTC,
  toStrictWallClock,
} from '../../lib/wall-clock';
import { shiftEndForStartChange, validEventDuration, type GridCreateTime } from '../shared-rules';
import type {
  CalendarEvent,
  EventTimingValidationError,
  QuickTimingValidationError,
  RememberedTimedClock,
} from './types';

export const DAY_MINUTES = 1440;

const HOUR_MS = 3_600_000;
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Converts an exclusive API all-day end date (`2027-03-17`) to the inclusive UI end date (`2027-03-16`). */
export function allDayEndToInclusive(exclusiveEnd: string): string {
  if (!exclusiveEnd || parseCivilDateUTC(exclusiveEnd) === undefined) return '';
  return addCivilDays(exclusiveEnd, -1);
}

/** Converts an inclusive UI all-day end date (`2027-03-16`) to the exclusive API end date (`2027-03-17`). */
export function allDayEndToExclusive(inclusiveEnd: string): string {
  if (!inclusiveEnd || parseCivilDateUTC(inclusiveEnd) === undefined) return '';
  return addCivilDays(inclusiveEnd, 1);
}

/** Appends `:00` seconds to `YYYY-MM-DDTHH:MM` wall-clock strings. */
export function normalizeWall(value: string): string {
  return value.length === 16 ? `${value}:00` : value;
}

/** API wall-clock value for minutes after midnight on a civil day (`1440` maps to `00:00:00` next day). */
export function wallTime(day: string, minutes: number): string {
  if (minutes >= DAY_MINUTES) return `${addCivilDays(day, 1)}T00:00:00`;
  const hh = pad2(Math.floor(minutes / 60));
  const mm = pad2(minutes % 60);
  return `${day}T${hh}:${mm}:00`;
}

/** Extracts fractional minutes after midnight from a `YYYY-MM-DDTHH:MM:SS` wall string. */
export function wallMinutes(value: string): number {
  return (
    Number(value.slice(11, 13)) * 60 +
    Number(value.slice(14, 16)) +
    Number(value.slice(17, 19)) / 60
  );
}

/** Projects an API timestamp into the viewer's IANA time zone wall clock; leaves civil dates and floating times intact. */
export function viewerWall(value: string, zone: string): string {
  if (value.length === 10) return value;
  return /(Z|[+-]\d\d:\d\d)$/i.test(value)
    ? toStrictWallClock(Date.parse(value), zone)
    : value.slice(0, 19);
}

function wallToInstant(wall: string, zone: string): number {
  const guess = Date.parse(`${wall.slice(0, 19)}Z`);
  const offset = (at: number) => Date.parse(`${toStrictWallClock(at, zone)}Z`) - at;
  const first = guess - offset(guess);
  return guess - offset(first);
}

/** Moves a wall-clock time between IANA time zones. Empty zones are floating and keep the wall clock. */
export function convertWall(wall: string, from: string, to: string): string {
  if (!from || !to || from === to || wall.length === 10) return wall;
  return toStrictWallClock(wallToInstant(wall, from), to);
}

/** True when an event fits inside a single civil day in the viewer's zone (eligible for quickEdit). */
export function quickEditFitsSingleDay(
  event: Pick<CalendarEvent, 'start' | 'end'>,
  viewerZone: string,
): boolean {
  if (!event.end) return false;
  const start = viewerWall(event.start, viewerZone);
  const end = viewerWall(event.end, viewerZone);
  if (!end) return false;
  const day = start.slice(0, 10);
  if (start.length === 10) return end === addCivilDays(day, 1);
  return end.slice(0, 10) === day || end === `${addCivilDays(day, 1)}T00:00:00`;
}

/**
 * Returns the next whole hour after `instant` in the caller's calendar clock
 * with a 1-hour duration, advancing past sub-hour DST landings.
 */
export function nextWholeHourRange(
  instant: Date,
  wallClock: (at: Date) => string,
): { start: string; end: string } {
  const nowWall = wallClock(instant);
  const minutes = Number(nowWall.slice(14, 16));
  const seconds = Number(nowWall.slice(17, 19));
  const msToNextHour = (60 - minutes) * 60_000 - seconds * 1_000 - instant.getUTCMilliseconds();
  let startMs = instant.getTime() + (msToNextHour > 0 ? msToNextHour : HOUR_MS);
  let startWall = wallClock(new Date(startMs));
  const startMinutes = Number(startWall.slice(14, 16));
  if (startMinutes !== 0) {
    startMs += (60 - startMinutes) * 60_000;
    startWall = wallClock(new Date(startMs));
  }
  return {
    start: startWall,
    end: wallClock(new Date(startMs + HOUR_MS)),
  };
}

function extractWallClockTime(wall: string): string {
  const match = WALL_RE.exec(wall);
  if (!match) return '';
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return '';
  return `${match[4]}:${match[5]}:${match[6] ?? '00'}`;
}

/**
 * Switches an event draft between timed and all-day modes (with exclusive API
 * all-day End dates). Remembers prior timed Start/End clock times across an
 * All day round-trip and guarantees unchecking All day never produces `End < Start`.
 */
export function toggleEventAllDay(
  current: { start: string; end: string; allDay: boolean },
  nextAllDay: boolean,
  remembered?: RememberedTimedClock,
): { start: string; end: string; allDay: boolean; remembered?: RememberedTimedClock } {
  const startDay = current.start.slice(0, 10);
  const endDay = current.end.slice(0, 10);
  const validStartDay = parseCivilDateUTC(startDay) !== undefined ? startDay : '';
  const validEndDay = parseCivilDateUTC(endDay) !== undefined ? endDay : '';

  if (nextAllDay) {
    const startClock = !current.allDay ? extractWallClockTime(current.start) : '';
    const endClock = !current.allDay ? extractWallClockTime(current.end) : '';
    const endsAtNextMidnight = Boolean(
      !current.allDay &&
      validStartDay &&
      validEndDay &&
      validEndDay > validStartDay &&
      endClock === '00:00:00',
    );
    const nextRemembered: RememberedTimedClock | undefined = !current.allDay
      ? {
          startTime: startClock || remembered?.startTime || '09:00:00',
          endTime: validEndDay ? endClock || remembered?.endTime || '10:00:00' : '',
          endsAtNextMidnight,
        }
      : remembered;
    let nextEnd = '';
    if (validEndDay) {
      if (endsAtNextMidnight) {
        nextEnd = validEndDay;
      } else if (validStartDay && validEndDay < validStartDay) {
        nextEnd = addCivilDays(validStartDay, 1);
      } else {
        nextEnd = addCivilDays(validEndDay, 1);
      }
    }
    return {
      start: validStartDay,
      end: nextEnd,
      allDay: true,
      remembered: nextRemembered,
    };
  }

  if (!validStartDay) {
    return { start: '', end: '', allDay: false, remembered };
  }

  const startTime = remembered?.startTime || '09:00:00';
  const nextStart = `${validStartDay}T${startTime}`;

  if (!validEndDay) {
    return { start: nextStart, end: '', allDay: false, remembered };
  }

  const inclusiveEndDay =
    validEndDay > validStartDay ? addCivilDays(validEndDay, -1) : validStartDay;

  let nextEnd: string;
  if (remembered?.endsAtNextMidnight && remembered.endTime === '00:00:00') {
    nextEnd = `${addCivilDays(inclusiveEndDay, 1)}T00:00:00`;
  } else {
    const endTime = remembered?.endTime || '10:00:00';
    const candidate = `${inclusiveEndDay}T${endTime}`;
    nextEnd =
      validEventDuration(nextStart, candidate, false) !== undefined
        ? candidate
        : shiftEndForStartChange('', '2000-01-01T01:00:00', nextStart, false, HOUR_MS);
  }

  return {
    start: nextStart,
    end: nextEnd,
    allDay: false,
    remembered,
  };
}

/** Validates editor Start/End ordering client-side before submission. */
export function validateEventDraftTiming(draft: {
  start: string;
  end: string;
  allDay: boolean;
}): EventTimingValidationError | undefined {
  const start = draft.start.trim();
  const end = draft.end.trim();
  if (
    !start ||
    (draft.allDay
      ? parseCivilDateUTC(start) === undefined
      : parseWallDateTimeUTC(start) === undefined)
  ) {
    return {
      field: 'start',
      message: draft.allDay ? 'Choose a start date.' : 'Choose a start date and time.',
    };
  }
  if (!end) return undefined;
  if (validEventDuration(start, end, draft.allDay) === undefined) {
    return {
      field: 'end',
      message: draft.allDay
        ? 'End date must be on or after the start date.'
        : 'End must be after start.',
    };
  }
  return undefined;
}

/**
 * Seeds Start and End for desktop `+ New event` and `c` using `nextWholeHourRange`:
 * uses today when today is in the visible period, or anchors the next whole hour
 * and 1-hour duration to `viewedDate` when browsing another period.
 */
export function desktopNewEventRange(
  instant: Date,
  wallClock: (at: Date) => string,
  viewedDate: string,
  visibleDays: readonly string[],
  today: string,
): GridCreateTime {
  const range = nextWholeHourRange(instant, wallClock);
  if (visibleDays.includes(today) || parseCivilDateUTC(viewedDate) === undefined) {
    return range;
  }
  const start = `${viewedDate}${range.start.slice(10)}`;
  return {
    start,
    end: shiftEndForStartChange(range.start, range.end, start, false),
  };
}

/**
 * Applies a QuickForm Start time change using the preserved desired duration
 * so midnight clamping never permanently shrinks the event's length.
 * Rejects `start < 0` or `start >= 1440` (`24:00`) by returning `undefined`.
 */
export function applyQuickStartChange(
  start: number,
  desiredDuration: number,
): { start: number; end: number } | undefined {
  if (!Number.isFinite(start) || start < 0 || start >= DAY_MINUTES) return undefined;
  const duration =
    Number.isFinite(desiredDuration) && desiredDuration > 0 ? Math.trunc(desiredDuration) : 60;
  return {
    start: Math.trunc(start),
    end: Math.min(DAY_MINUTES, Math.trunc(start) + duration),
  };
}

/**
 * Maps a typed/picked QuickForm End time in minutes. Midnight (`0`) after a
 * positive Start maps to next-day midnight (`1440`); any other value (including
 * `end <= start`) is preserved so validation catches it.
 */
export function resolveQuickEndChange(end: number, start: number): number {
  if (end === 0 && start > 0) return DAY_MINUTES;
  return end;
}

/** Validates QuickForm Start/End bounds client-side before submission. */
export function validateQuickTiming(timing: {
  start: number;
  end: number;
  allDay: boolean;
}): QuickTimingValidationError | undefined {
  if (timing.allDay) return undefined;
  if (!Number.isFinite(timing.start) || timing.start < 0 || timing.start >= DAY_MINUTES) {
    return { field: 'start', message: 'Start time must be before midnight.' };
  }
  if (!Number.isFinite(timing.end) || timing.end <= timing.start || timing.end > DAY_MINUTES) {
    return { field: 'end', message: 'End time must be after start time.' };
  }
  return undefined;
}
