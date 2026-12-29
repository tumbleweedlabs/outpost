import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import type { CalendarSearch as CalendarLocation } from './dates';

type SearchQuery = NonNullable<operations['searchCalendar']['parameters']['query']>;
export type CalendarSearchHit = components['schemas']['CalendarSearchHit'];

export async function searchCalendarRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/calendar/search', { params: { query }, signal }));
}

export function calendarResultLocation(
  hit: CalendarSearchHit,
  previous: CalendarLocation,
): CalendarLocation {
  const date = hit.start.slice(0, 10);
  return {
    ...previous,
    event: hit.id,
    occurrence: hit.recurrence_id,
    occurrenceDate: hit.recurrence_id ? date : undefined,
  };
}

/** The key a picked result selects on the grid: the event, or one occurrence of it. */
export function hitKey(hit: CalendarSearchHit) {
  return hit.recurrence_id ? hit.id + '/' + hit.recurrence_id : hit.id;
}
