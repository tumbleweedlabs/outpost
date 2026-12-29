import type { QueryClient } from '@tanstack/react-query';
import type { components } from '../api/schema';
import { toWallClock } from '../lib/date-time';

type CalendarEventResource = components['schemas']['CalendarEventResource'];
type BirthdayOccurrence = components['schemas']['BirthdayOccurrence'];
type TaskResource = components['schemas']['TaskResource'];

export interface CalendarOccurrencesResult {
  readonly items: CalendarEventResource[];
  readonly incomplete: boolean;
}

export interface CoveringSlice<T> {
  readonly data: T;
  readonly dataUpdatedAt: number;
}

const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns true when a calendar occurrence overlaps the half-open civil date
 * range `[rangeStart, rangeEnd)` in `timezone`.
 */
export function calendarOccurrenceOverlapsRange(
  event: Pick<CalendarEventResource, 'start' | 'end'>,
  rangeStart: string,
  rangeEnd: string,
  timezone: string,
): boolean {
  if (!event.start) return false;
  if (CIVIL_DATE_RE.test(event.start)) {
    const endDate = event.end && CIVIL_DATE_RE.test(event.end) ? event.end : event.start;
    if (endDate <= event.start) {
      return event.start >= rangeStart && event.start < rangeEnd;
    }
    return event.start < rangeEnd && endDate > rangeStart;
  }

  const startWall = toWallClock(event.start, { timezone });
  if (!startWall) return false;
  const endWall = event.end ? toWallClock(event.end, { timezone }) : startWall;
  const startBound = `${rangeStart}T00:00:00`;
  const endBound = `${rangeEnd}T00:00:00`;

  if (startWall >= endBound) return false;
  if (endWall && endWall > startWall) {
    return endWall > startBound;
  }
  // Zero-duration timed event (e.g. 00:00:00..00:00:00): included iff start is within [startBound, endBound).
  return startWall >= startBound;
}

/**
 * Finds a fresh, non-invalidated cached occurrence query for `userID` and `timezone`
 * whose `[cachedStart, cachedEnd)` covers `[rangeStart, rangeEnd)` and slices the
 * overlapping events so Calendar range switches within ±6 months need 0 HTTP requests.
 */
export function findCoveringCalendarOccurrences(
  queryClient: QueryClient,
  userID: string,
  rangeStart: string,
  rangeEnd: string,
  timezone: string,
): CoveringSlice<CalendarOccurrencesResult> | undefined {
  if (!userID || !rangeStart || !rangeEnd || !timezone) return undefined;
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ['calendar', userID, 'occurrences'],
  });

  let best: CoveringSlice<CalendarOccurrencesResult> | undefined;
  for (const query of queries) {
    if (query.state.status !== 'success' || query.state.isInvalidated) continue;
    const key = query.queryKey;
    if (key.length < 6) continue;
    const cachedStart = key[3];
    const cachedEnd = key[4];
    const cachedZone = key[5];
    if (
      typeof cachedStart !== 'string' ||
      typeof cachedEnd !== 'string' ||
      cachedZone !== timezone
    ) {
      continue;
    }
    if (cachedStart > rangeStart || cachedEnd < rangeEnd) continue;
    const data = query.state.data as CalendarOccurrencesResult | undefined;
    if (!data || !Array.isArray(data.items) || data.incomplete) continue;
    const updatedAt = query.state.dataUpdatedAt;
    if (best && best.dataUpdatedAt >= updatedAt) continue;

    const sliced =
      cachedStart === rangeStart && cachedEnd === rangeEnd
        ? data.items
        : data.items.filter((item) =>
            calendarOccurrenceOverlapsRange(item, rangeStart, rangeEnd, timezone),
          );
    best = {
      data: { items: sliced, incomplete: false },
      dataUpdatedAt: updatedAt,
    };
  }
  return best;
}

/**
 * Finds a fresh, non-invalidated cached Birthdays query for `userID` whose
 * inclusive `[cachedFrom, cachedTo]` covers `[from, to]` and slices matching days.
 */
export function findCoveringCalendarBirthdays(
  queryClient: QueryClient,
  userID: string,
  from: string,
  to: string,
): CoveringSlice<BirthdayOccurrence[]> | undefined {
  if (!userID || !from || !to) return undefined;
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ['calendar-birthdays', userID],
  });

  let best: CoveringSlice<BirthdayOccurrence[]> | undefined;
  for (const query of queries) {
    if (query.state.status !== 'success' || query.state.isInvalidated) continue;
    const key = query.queryKey;
    if (key.length < 4) continue;
    const cachedFrom = key[2];
    const cachedTo = key[3];
    if (typeof cachedFrom !== 'string' || typeof cachedTo !== 'string') continue;
    if (cachedFrom > from || cachedTo < to) continue;
    const data = query.state.data as BirthdayOccurrence[] | undefined;
    if (!Array.isArray(data)) continue;
    const updatedAt = query.state.dataUpdatedAt;
    if (best && best.dataUpdatedAt >= updatedAt) continue;

    const sliced =
      cachedFrom === from && cachedTo === to
        ? data
        : data.filter((item) => item.date >= from && item.date <= to);
    best = {
      data: sliced,
      dataUpdatedAt: updatedAt,
    };
  }
  return best;
}

/**
 * Finds a fresh, non-invalidated cached Calendar-Tasks query for `userID` and
 * `timezone` whose inclusive `[cachedFrom, cachedTo]` covers `[from, to]` and
 * slices tasks whose `due_date` falls within `[from, to]`.
 */
export function findCoveringCalendarTasks(
  queryClient: QueryClient,
  userID: string,
  from: string,
  to: string,
  timezone: string,
): CoveringSlice<TaskResource[]> | undefined {
  if (!userID || !from || !to || !timezone) return undefined;
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ['tasks', userID, 'calendar'],
  });

  let best: CoveringSlice<TaskResource[]> | undefined;
  for (const query of queries) {
    if (query.state.status !== 'success' || query.state.isInvalidated) continue;
    const key = query.queryKey;
    if (key.length < 6) continue;
    const cachedFrom = key[3];
    const cachedTo = key[4];
    const cachedZone = key[5];
    if (typeof cachedFrom !== 'string' || typeof cachedTo !== 'string' || cachedZone !== timezone) {
      continue;
    }
    if (cachedFrom > from || cachedTo < to) continue;
    const data = query.state.data as TaskResource[] | undefined;
    if (!Array.isArray(data)) continue;
    const updatedAt = query.state.dataUpdatedAt;
    if (best && best.dataUpdatedAt >= updatedAt) continue;

    const sliced =
      cachedFrom === from && cachedTo === to
        ? data
        : data.filter(
            (task) => Boolean(task.due_date) && task.due_date! >= from && task.due_date! <= to,
          );
    best = {
      data: sliced,
      dataUpdatedAt: updatedAt,
    };
  }
  return best;
}
