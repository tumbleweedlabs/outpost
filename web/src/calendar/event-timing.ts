import { nextWholeHourRange } from '../lib/clock-time';
import { parseCivilDateUTC, parseWallDateTimeUTC } from '../lib/wall-clock';
import { addDays } from './dates';
import { gridTimingPatch } from './grid-timing';
import {
  shiftEndForStartChange,
  validEventDuration,
  type GridCreateTime,
  type GridTimeChange,
} from './shared-rules';

export {
  gridTimingPatch,
  shiftEndForStartChange,
  validEventDuration,
  type GridCreateTime,
  type GridTimeChange,
};
export type EventTimingValidationError = { field: 'start' | 'end'; message: string };
export type RememberedTimedClock = {
  /** Clock portion (`HH:MM:SS`) of Start remembered before toggling All day on. */
  startTime: string;
  /** Clock portion (`HH:MM:SS`) of End remembered before toggling All day on, or `''` if End was empty. */
  endTime: string;
  /** True when timed End was midnight (`00:00:00`) on a day after Start (so exclusive all-day End matched End's date). */
  endsAtNextMidnight?: boolean;
};

const hours = 3_600_000;
const wallRe = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Converts an exclusive API all-day end date (`2027-03-17`) to the inclusive UI end date (`2027-03-16`). */
export function allDayEndToInclusive(exclusiveEnd: string): string {
  if (!exclusiveEnd || parseCivilDateUTC(exclusiveEnd) === undefined) return '';
  return addDays(exclusiveEnd, -1);
}

/** Converts an inclusive UI all-day end date (`2027-03-16`) to the exclusive API end date (`2027-03-17`). */
export function allDayEndToExclusive(inclusiveEnd: string): string {
  if (!inclusiveEnd || parseCivilDateUTC(inclusiveEnd) === undefined) return '';
  return addDays(inclusiveEnd, 1);
}

function extractWallClockTime(wall: string): string {
  const match = wallRe.exec(wall);
  if (!match) return '';
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return '';
  return `${match[4]}:${match[5]}:${match[6] ?? '00'}`;
}

/**
 * Switches an EventDialog draft between timed and all-day modes (with exclusive
 * API all-day End dates). Remembers prior timed Start/End clock times across an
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
        nextEnd = addDays(validStartDay, 1);
      } else {
        nextEnd = addDays(validEndDay, 1);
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

  // Exclusive all-day End -> inclusive last day, clamped to >= startDay so End never precedes Start.
  const inclusiveEndDay = validEndDay > validStartDay ? addDays(validEndDay, -1) : validStartDay;

  let nextEnd: string;
  if (remembered?.endsAtNextMidnight && remembered.endTime === '00:00:00') {
    nextEnd = `${addDays(inclusiveEndDay, 1)}T00:00:00`;
  } else {
    const endTime = remembered?.endTime || '10:00:00';
    const candidate = `${inclusiveEndDay}T${endTime}`;
    nextEnd =
      validEventDuration(nextStart, candidate, false) !== undefined
        ? candidate
        : shiftEndForStartChange('', '2000-01-01T01:00:00', nextStart, false, hours);
  }

  return {
    start: nextStart,
    end: nextEnd,
    allDay: false,
    remembered,
  };
}

/** Validates EventDialog Start/End ordering client-side before submission. */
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
