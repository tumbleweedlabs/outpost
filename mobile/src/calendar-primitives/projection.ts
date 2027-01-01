import { normalizeTimeZone, projectToViewerWallClock } from './timezone';
import type {
  BirthdayOccurrence,
  CalendarColorOption,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
} from './types';
import { addCivilDays, isValidCivilDate } from './wall-clock';

export type {
  BirthdayOccurrence,
  CalendarColorOption,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
};

/** Outpost Calendar color palette (shared order with server `internal/calendar/palette.go` and web). */
export const CALENDAR_COLOR_PALETTE: readonly CalendarColorOption[] = [
  { color: '#3b82f6', name: 'Blue' },
  { color: '#16a34a', name: 'Green' },
  { color: '#ea580c', name: 'Orange' },
  { color: '#db2777', name: 'Pink' },
  { color: '#0d9488', name: 'Teal' },
  { color: '#ca8a04', name: 'Amber' },
  { color: '#dc2626', name: 'Red' },
  { color: '#64748b', name: 'Slate' },
] as const;

export const BIRTHDAYS_CALENDAR_COLOR = '#a855f7';
export const TASKS_CALENDAR_COLOR = '#0891b2';
export const DEFAULT_CALENDAR_COLOR = '#3b82f6';

/** Returns the first palette color not currently used by any Calendar. */
export function nextCalendarColor(used: readonly string[]): string {
  const taken = new Set(used.map((color) => color.trim().toLowerCase()));
  const free = CALENDAR_COLOR_PALETTE.find(({ color }) => !taken.has(color));
  return (
    free ??
    CALENDAR_COLOR_PALETTE[used.length % CALENDAR_COLOR_PALETTE.length] ??
    CALENDAR_COLOR_PALETTE[0]!
  ).color;
}

function eventDaySpanInZone(
  event: Pick<CalendarEventResource, 'start' | 'end'>,
  zone: string,
): { readonly firstDay: string; readonly lastDay: string } | null {
  const rawStart = event.start?.trim() ?? '';
  if (!rawStart) {
    return null;
  }
  const rawEnd = event.end?.trim() || rawStart;
  const start = projectToViewerWallClock(rawStart, zone);
  const end = projectToViewerWallClock(rawEnd, zone);
  const firstDay = start.slice(0, 10);
  if (!isValidCivilDate(firstDay)) {
    return null;
  }
  const allDay = rawStart.length === 10;
  const endDay = end.slice(0, 10);
  const endsAtDayBoundary = allDay || end.slice(11, 19) === '00:00:00';
  const rawLastDay =
    isValidCivilDate(endDay) && endDay > firstDay && endsAtDayBoundary
      ? addCivilDays(endDay, -1)
      : isValidCivilDate(endDay)
        ? endDay
        : firstDay;
  const lastDay = rawLastDay < firstDay ? firstDay : rawLastDay;
  return { firstDay, lastDay };
}

/**
 * Returns true when `event` overlaps the half-open civil date window `[start, endExclusive)`
 * when projected into `timezone`.
 */
export function calendarEventOverlapsRange(
  event: Pick<CalendarEventResource, 'start' | 'end'>,
  start: string,
  endExclusive: string,
  timezone: string,
): boolean {
  if (!isValidCivilDate(start) || !isValidCivilDate(endExclusive) || start >= endExclusive) {
    return false;
  }
  const span = eventDaySpanInZone(event, normalizeTimeZone(timezone));
  if (!span) {
    return false;
  }
  return span.lastDay >= start && span.firstDay < endExclusive;
}

/**
 * Filters and deduplicates cached `CalendarEventResource` occurrences to those overlapping
 * `[start, endExclusive)` in `timezone`.
 */
export function filterOccurrencesForRange(
  events: readonly CalendarEventResource[],
  start: string,
  endExclusive: string,
  timezone: string,
): readonly CalendarEventResource[] {
  if (
    events.length === 0 ||
    !isValidCivilDate(start) ||
    !isValidCivilDate(endExclusive) ||
    start >= endExclusive
  ) {
    return [];
  }
  const zone = normalizeTimeZone(timezone);
  const seen = new Set<string>();
  const matched: CalendarEventResource[] = [];
  for (const event of events) {
    if (!calendarEventOverlapsRange(event, start, endExclusive, zone)) {
      continue;
    }
    const dedupeKey = `${event.id}::${event.recurrence_id ?? ''}::${event.start}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    matched.push(event);
  }
  return matched;
}
