import type { StoredRecurrenceRule } from '../../calendar-primitives/ical-recurrence';
import {
  normalizeRecurrenceRule,
  parseApiRecurrenceRule,
  weekdayCodeForDate,
} from '../../calendar-primitives/recurrence';
import {
  instantToWallClock,
  isValidTimeZone,
  normalizeTimeZone,
  wallClockToInstant,
} from '../../calendar-primitives/timezone';
import type { RecurrenceWeekday } from '../../calendar-primitives/types';
import {
  addCivilDays,
  diffCivilDays,
  firstOfWeek,
  formatCivilDateKey,
  isValidCivilDate,
  parseCivilDate,
  parseWallDateTime,
  splitWallDateTime,
  weekdayOfCivilDate,
} from '../../calendar-primitives/wall-clock';
import type { SearchCalendarOptions } from './types';

const MAX_RECURRENCE_EXPANSION_STEPS = 50_000;
const ZONED_TIMESTAMP_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

const MONDAY_FIRST_WEEKDAY_OFFSETS: Readonly<Record<RecurrenceWeekday, number>> = {
  MO: 0,
  TU: 1,
  WE: 2,
  TH: 3,
  FR: 4,
  SA: 5,
  SU: 6,
};

const WEEKDAY_INDEX_BY_CODE: Readonly<Record<RecurrenceWeekday, number>> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

export interface RawCalendarSearchRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly recurrence_json: string | null;
  readonly excluded_dates_json: string;
  readonly etag: string | null;
  readonly rank: number;
  readonly [key: string]: unknown;
}

export interface ResolvedCalendarDateWindow {
  readonly timezone: string;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly civilStart: string | null;
  readonly civilEnd: string | null;
  readonly empty: boolean;
}

export interface ExpandedOccurrenceMatch {
  readonly start: string;
  readonly end: string;
  readonly recurrenceId: string;
}

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function formatRfc3339Utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseStoredRecurrenceRule(raw: string | null): StoredRecurrenceRule | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const rule = parseApiRecurrenceRule(parsed);
    if (!rule || rule.frequency === 'none') {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const ordinal = record.monthly_by_ordinal;
    const weekday = record.monthly_by_weekday;
    if (
      rule.frequency === 'monthly' &&
      rule.monthly_by === 'weekday' &&
      typeof ordinal === 'number' &&
      Number.isInteger(ordinal) &&
      ordinal >= -5 &&
      ordinal <= 5 &&
      ordinal !== 0 &&
      typeof weekday === 'string' &&
      Object.hasOwn(WEEKDAY_INDEX_BY_CODE, weekday)
    ) {
      return {
        ...rule,
        monthly_by_ordinal: ordinal,
        monthly_by_weekday: weekday as RecurrenceWeekday,
      };
    }
    return rule;
  } catch {
    return null;
  }
}

function parseWindowBound(
  raw: string | undefined,
  timezone: string,
  isEnd: boolean,
): { readonly ms: number; readonly civilDate: string } | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return null;
  }
  if (isValidCivilDate(trimmed)) {
    const ms = wallClockToInstant(`${trimmed}T00:00:00`, timezone);
    return Number.isFinite(ms) ? { ms, civilDate: trimmed } : null;
  }
  if (ZONED_TIMESTAMP_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
      return null;
    }
    const wall = instantToWallClock(ms, timezone);
    const datePart = wall.slice(0, 10);
    const timePart = wall.slice(11, 19);
    const civilDate = isEnd && timePart > '00:00:00' ? addCivilDays(datePart, 1) : datePart;
    return { ms, civilDate };
  }
  const wallParts = parseWallDateTime(trimmed);
  if (wallParts) {
    const datePart = formatCivilDateKey(wallParts.year, wallParts.month, wallParts.day);
    const ms = wallClockToInstant(trimmed, timezone);
    const hasTime = wallParts.hour > 0 || wallParts.minute > 0 || wallParts.second > 0;
    const civilDate = isEnd && hasTime ? addCivilDays(datePart, 1) : datePart;
    return Number.isFinite(ms) ? { ms, civilDate } : null;
  }
  return null;
}

/**
 * Resolves `options.start` / `options.end` / `options.timezone` into a normalized
 * half-open date/instant window, or `null` when no date filter was requested.
 */
export function buildCalendarDateWindow(
  options?: SearchCalendarOptions,
): ResolvedCalendarDateWindow | null {
  const hasStart = Boolean(options?.start?.trim());
  const hasEnd = Boolean(options?.end?.trim());
  if (!hasStart && !hasEnd) {
    return null;
  }
  const timezone =
    options?.timezone && isValidTimeZone(options.timezone)
      ? normalizeTimeZone(options.timezone)
      : 'UTC';
  const startBound = parseWindowBound(options?.start, timezone, false);
  const endBound = parseWindowBound(options?.end, timezone, true);
  if ((hasStart && !startBound) || (hasEnd && !endBound)) {
    return {
      timezone,
      startMs: null,
      endMs: null,
      civilStart: null,
      civilEnd: null,
      empty: true,
    };
  }
  const empty = startBound !== null && endBound !== null && endBound.ms <= startBound.ms;
  return {
    timezone,
    startMs: startBound?.ms ?? null,
    endMs: endBound?.ms ?? null,
    civilStart: startBound?.civilDate ?? null,
    civilEnd: endBound?.civilDate ?? null,
    empty,
  };
}

function parseEventTimestampMs(raw: string, fallbackTimezone: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    return Number.NaN;
  }
  if (ZONED_TIMESTAMP_RE.test(trimmed)) {
    return Date.parse(trimmed);
  }
  if (parseWallDateTime(trimmed)) {
    return wallClockToInstant(trimmed, fallbackTimezone);
  }
  if (isValidCivilDate(trimmed)) {
    return wallClockToInstant(`${trimmed}T00:00:00`, fallbackTimezone);
  }
  return Date.parse(trimmed);
}

function allDayOverlapsWindow(
  startDate: string,
  exclusiveEndDate: string,
  window: ResolvedCalendarDateWindow,
): boolean {
  const effectiveEnd =
    exclusiveEndDate && isValidCivilDate(exclusiveEndDate) && exclusiveEndDate > startDate
      ? exclusiveEndDate
      : addCivilDays(startDate, 1);
  if (window.civilStart !== null && effectiveEnd <= window.civilStart) {
    return false;
  }
  if (window.civilEnd !== null && startDate >= window.civilEnd) {
    return false;
  }
  return true;
}

function timedOverlapsWindow(
  startMs: number,
  endMs: number,
  window: ResolvedCalendarDateWindow,
): boolean {
  if (!Number.isFinite(startMs)) {
    return false;
  }
  const effectiveEndMs = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs;
  if (effectiveEndMs === startMs) {
    if (window.startMs !== null && startMs < window.startMs) {
      return false;
    }
    if (window.endMs !== null && startMs >= window.endMs) {
      return false;
    }
    return true;
  }
  if (window.startMs !== null && effectiveEndMs <= window.startMs) {
    return false;
  }
  if (window.endMs !== null && startMs >= window.endMs) {
    return false;
  }
  return true;
}

function buildOccurrenceAtCivilDate(
  candidateDate: string,
  allDay: boolean,
  durationDays: number,
  baseStartTime: string,
  durationMs: number,
  eventTimezone: string,
  viewerTimezone: string,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  if (allDay) {
    const occEnd = addCivilDays(candidateDate, durationDays);
    if (!allDayOverlapsWindow(candidateDate, occEnd, window)) {
      return null;
    }
    return {
      start: candidateDate,
      end: occEnd,
      recurrenceId: candidateDate,
    };
  }

  const wallStart = `${candidateDate}T${baseStartTime}`;
  if (eventTimezone) {
    const startMs = wallClockToInstant(wallStart, eventTimezone);
    if (!Number.isFinite(startMs)) {
      return null;
    }
    const endMs = startMs + durationMs;
    if (!timedOverlapsWindow(startMs, endMs, window)) {
      return null;
    }
    const startIso = formatRfc3339Utc(startMs);
    const endIso = formatRfc3339Utc(endMs);
    return {
      start: startIso,
      end: endIso,
      recurrenceId: startIso,
    };
  }

  // Floating timed event (no explicit timezone): evaluate in viewer timezone.
  const startMs = wallClockToInstant(wallStart, viewerTimezone);
  if (!Number.isFinite(startMs)) {
    return null;
  }
  const endMs = startMs + durationMs;
  if (!timedOverlapsWindow(startMs, endMs, window)) {
    return null;
  }
  const endWall = instantToWallClock(endMs, viewerTimezone);
  return {
    start: wallStart,
    end: endWall,
    recurrenceId: wallStart,
  };
}

function isOccurrenceExcluded(
  candidateDate: string,
  match: ExpandedOccurrenceMatch,
  excludedSet: ReadonlySet<string>,
): boolean {
  if (excludedSet.size === 0) {
    return false;
  }
  return (
    excludedSet.has(match.recurrenceId) ||
    excludedSet.has(match.start) ||
    excludedSet.has(candidateDate)
  );
}

/**
 * Expands a cached repeating Calendar master row using `calendar-primitives/recurrence.ts`
 * and returns the first non-excluded occurrence overlapping `window` (or `null` if none overlaps).
 */
function findFirstRecurringOccurrenceInWindow(
  row: RawCalendarSearchRow,
  rule: StoredRecurrenceRule,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return null;
  }
  const excludedSet = new Set(parseJsonStringArray(row.excluded_dates_json));

  const allDay = row.all_day === 1 || parseCivilDate(row.starts_at) !== null;
  const eventTimezone =
    row.timezone && isValidTimeZone(row.timezone)
      ? normalizeTimeZone(row.timezone)
      : ZONED_TIMESTAMP_RE.test(row.starts_at)
        ? 'UTC'
        : '';

  let baseStartDate = '';
  let baseStartTime = '00:00:00';
  let durationDays = 1;
  let durationMs = 0;

  if (allDay) {
    baseStartDate = row.starts_at.slice(0, 10);
    if (!isValidCivilDate(baseStartDate)) {
      return null;
    }
    const endDay = row.ends_at ? row.ends_at.slice(0, 10) : '';
    const diff = endDay && isValidCivilDate(endDay) ? diffCivilDays(baseStartDate, endDay) : null;
    durationDays = diff !== null && diff > 0 ? diff : 1;
  } else {
    const rawWall = row.wall_start?.trim()
      ? row.wall_start.trim()
      : eventTimezone && ZONED_TIMESTAMP_RE.test(row.starts_at)
        ? instantToWallClock(Date.parse(row.starts_at), eventTimezone)
        : row.starts_at.trim();
    const split = splitWallDateTime(rawWall);
    baseStartDate = split.date;
    if (!isValidCivilDate(baseStartDate)) {
      return null;
    }
    const parsedTime = split.time || '00:00:00';
    baseStartTime = parsedTime.length === 5 ? `${parsedTime}:00` : parsedTime;

    const startMs = parseEventTimestampMs(row.starts_at, eventTimezone || window.timezone);
    const endMs = row.ends_at
      ? parseEventTimestampMs(row.ends_at, eventTimezone || window.timezone)
      : startMs;
    durationMs =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : 0;
  }

  const interval = normalized.interval ?? 1;
  const maxCount = normalized.count ?? 0;
  const untilDate = normalized.until ?? null;
  const durationBufferDays = allDay ? durationDays + 2 : Math.ceil(durationMs / 86_400_000) + 2;
  const openEndedLookaheadDays =
    normalized.frequency === 'yearly'
      ? Math.max(366, interval * 366 * 4)
      : Math.max(366, interval * 400);
  const upperStopDate = window.civilEnd
    ? addCivilDays(window.civilEnd, 2)
    : window.civilStart
      ? addCivilDays(window.civilStart, openEndedLookaheadDays)
      : null;

  let emitted = 0;
  let steps = 0;

  const testCandidate = (
    candidateDate: string,
  ): { readonly stop: boolean; readonly match: ExpandedOccurrenceMatch | null } => {
    if (untilDate !== null && candidateDate > untilDate) {
      return { stop: true, match: null };
    }
    if (upperStopDate !== null && candidateDate > upperStopDate) {
      return { stop: true, match: null };
    }
    emitted += 1;
    const match = buildOccurrenceAtCivilDate(
      candidateDate,
      allDay,
      durationDays,
      baseStartTime,
      durationMs,
      eventTimezone,
      window.timezone,
      window,
    );
    if (match && !isOccurrenceExcluded(candidateDate, match, excludedSet)) {
      return { stop: true, match };
    }
    if (maxCount > 0 && emitted >= maxCount) {
      return { stop: true, match: null };
    }
    return { stop: false, match: null };
  };

  if (normalized.frequency === 'daily') {
    const weekdaySet =
      normalized.weekdays && normalized.weekdays.length > 0
        ? new Set<string>(normalized.weekdays)
        : null;
    let cur = baseStartDate;

    if (!maxCount && !weekdaySet && window.civilStart) {
      const target = addCivilDays(window.civilStart, -durationBufferDays);
      const diff = diffCivilDays(baseStartDate, target);
      if (diff !== null && diff > 0) {
        const skip = Math.floor(diff / interval);
        cur = addCivilDays(baseStartDate, skip * interval);
      }
    }

    while (cur && steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      if (untilDate !== null && cur > untilDate) {
        break;
      }
      if (upperStopDate !== null && cur > upperStopDate) {
        break;
      }
      const code = weekdayCodeForDate(cur);
      if (!weekdaySet || (code !== null && weekdaySet.has(code))) {
        const res = testCandidate(cur);
        if (res.match) return res.match;
        if (res.stop) break;
      }
      cur = addCivilDays(cur, interval);
    }
    return null;
  }

  if (normalized.frequency === 'weekly') {
    const startWeekday = weekdayCodeForDate(baseStartDate);
    if (!startWeekday) {
      return null;
    }
    const rawWeekdays =
      normalized.weekdays && normalized.weekdays.length > 0
        ? (normalized.weekdays as RecurrenceWeekday[])
        : [startWeekday];
    const sortedOffsets = [...new Set(rawWeekdays)]
      .map((code) => MONDAY_FIRST_WEEKDAY_OFFSETS[code])
      .filter((offset): offset is number => typeof offset === 'number')
      .sort((a, b) => a - b);
    if (sortedOffsets.length === 0) {
      return null;
    }

    const week0Monday = firstOfWeek(baseStartDate, 'monday');
    if (!week0Monday) {
      return null;
    }
    let weekIndex = 0;
    if (!maxCount && window.civilStart) {
      const target = addCivilDays(window.civilStart, -durationBufferDays - 7);
      const diff = diffCivilDays(week0Monday, target);
      if (diff !== null && diff > 0) {
        weekIndex = Math.floor(diff / (interval * 7));
      }
    }

    while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      const weekMonday = addCivilDays(week0Monday, weekIndex * interval * 7);
      if (!weekMonday) {
        break;
      }
      if (untilDate !== null && weekMonday > untilDate) {
        break;
      }
      if (upperStopDate !== null && weekMonday > upperStopDate) {
        break;
      }
      for (const offset of sortedOffsets) {
        const candidate = addCivilDays(weekMonday, offset);
        if (!candidate || candidate < baseStartDate) {
          continue;
        }
        const res = testCandidate(candidate);
        if (res.match) return res.match;
        if (res.stop) return null;
      }
      weekIndex += 1;
    }
    return null;
  }

  if (normalized.frequency === 'monthly') {
    const startParts = parseCivilDate(baseStartDate);
    if (!startParts) {
      return null;
    }
    const startDow = weekdayOfCivilDate(baseStartDate);
    const startOrdinal = Math.floor((startParts.day - 1) / 7) + 1;
    let stepIndex = 0;

    if (!maxCount && window.civilStart) {
      const winParts = parseCivilDate(window.civilStart);
      if (winParts) {
        const monthDiff =
          (winParts.year - startParts.year) * 12 + (winParts.month - startParts.month) - 2;
        if (monthDiff > 0) {
          stepIndex = Math.floor(monthDiff / interval);
        }
      }
    }

    while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      const totalMonths = startParts.year * 12 + (startParts.month - 1) + stepIndex * interval;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      if (year > 9999) {
        break;
      }
      const firstOfMonth = formatCivilDateKey(year, month, 1);
      if (untilDate !== null && firstOfMonth > untilDate) {
        break;
      }
      if (upperStopDate !== null && firstOfMonth > upperStopDate) {
        break;
      }

      let candidate = '';
      if (normalized.monthly_by === 'weekday') {
        const targetDow =
          rule.monthly_by_weekday !== undefined
            ? WEEKDAY_INDEX_BY_CODE[rule.monthly_by_weekday]
            : startDow;
        const targetOrdinal = rule.monthly_by_ordinal ?? startOrdinal;
        if (targetDow >= 0) {
          if (targetOrdinal < 0) {
            const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
            const lastOfMonth = formatCivilDateKey(year, month, lastDay);
            const lastDow = weekdayOfCivilDate(lastOfMonth);
            if (lastDow >= 0) {
              const day =
                lastDay - ((lastDow - targetDow + 7) % 7) - (Math.abs(targetOrdinal) - 1) * 7;
              if (day >= 1) {
                const maybe = formatCivilDateKey(year, month, day);
                if (isValidCivilDate(maybe)) {
                  candidate = maybe;
                }
              }
            }
          } else {
            const firstDow = weekdayOfCivilDate(firstOfMonth);
            if (firstDow >= 0) {
              const day = 1 + ((targetDow - firstDow + 7) % 7) + (targetOrdinal - 1) * 7;
              const maybe = formatCivilDateKey(year, month, day);
              if (isValidCivilDate(maybe)) {
                candidate = maybe;
              }
            }
          }
        }
      } else {
        const maybe = formatCivilDateKey(year, month, startParts.day);
        if (isValidCivilDate(maybe)) {
          candidate = maybe;
        }
      }

      if (candidate && candidate >= baseStartDate) {
        const res = testCandidate(candidate);
        if (res.match) return res.match;
        if (res.stop) break;
      }
      stepIndex += 1;
    }
    return null;
  }

  // 'yearly'
  const startParts = parseCivilDate(baseStartDate);
  if (!startParts) {
    return null;
  }
  let stepIndex = 0;
  if (!maxCount && window.civilStart) {
    const winParts = parseCivilDate(window.civilStart);
    if (winParts) {
      const yearDiff = winParts.year - startParts.year - 1;
      if (yearDiff > 0) {
        stepIndex = Math.floor(yearDiff / interval);
      }
    }
  }

  while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
    steps += 1;
    const year = startParts.year + stepIndex * interval;
    if (year > 9999) {
      break;
    }
    const yearStart = formatCivilDateKey(year, 1, 1);
    if (untilDate !== null && yearStart > untilDate) {
      break;
    }
    if (upperStopDate !== null && yearStart > upperStopDate) {
      break;
    }
    const candidate = formatCivilDateKey(year, startParts.month, startParts.day);
    if (isValidCivilDate(candidate) && candidate >= baseStartDate) {
      const res = testCandidate(candidate);
      if (res.match) return res.match;
      if (res.stop) break;
    }
    stepIndex += 1;
  }
  return null;
}

/**
 * Evaluates whether a cached `calendar_search_items` row (single event,
 * concrete occurrence, or repeating master with `recurrence_json`) overlaps
 * `window`, returning the matched occurrence start/end/recurrenceId or `null`.
 */
export function rowMatchesCalendarWindow(
  row: RawCalendarSearchRow,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  if (row.recurring === 1 && row.recurrence_id === '' && row.recurrence_json) {
    const rule = parseStoredRecurrenceRule(row.recurrence_json);
    if (rule) {
      return findFirstRecurringOccurrenceInWindow(row, rule, window);
    }
  }

  const allDay = row.all_day === 1 || parseCivilDate(row.starts_at) !== null;
  if (allDay) {
    const startDate = row.starts_at.slice(0, 10);
    if (!isValidCivilDate(startDate)) {
      return null;
    }
    if (!allDayOverlapsWindow(startDate, row.ends_at.slice(0, 10), window)) {
      return null;
    }
    return {
      start: row.starts_at,
      end: row.ends_at,
      recurrenceId: row.recurrence_id,
    };
  }

  const eventTz =
    row.timezone && isValidTimeZone(row.timezone)
      ? normalizeTimeZone(row.timezone)
      : window.timezone;
  const startMs = parseEventTimestampMs(row.starts_at, eventTz);
  const endMs = row.ends_at ? parseEventTimestampMs(row.ends_at, eventTz) : startMs;
  if (!timedOverlapsWindow(startMs, endMs, window)) {
    return null;
  }
  return {
    start: row.starts_at,
    end: row.ends_at,
    recurrenceId: row.recurrence_id,
  };
}
