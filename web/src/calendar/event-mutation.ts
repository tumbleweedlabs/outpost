import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CalendarEvent } from './dates';
import { gridTimingPatch, type GridTimeChange } from './event-timing';

export type RecurrenceScope = 'occurrence' | 'following' | 'series';
type CalendarEventPatch = components['schemas']['EditCalendarEventRequest'];
type EventDocument = components['schemas']['CalendarEventDocument'];

export function getCalendarEvent(id: string, signal?: AbortSignal, recurrenceID?: string) {
  return apiClient
    .GET('/api/v1/calendar/events/{id}', {
      params: {
        path: { id },
        ...(recurrenceID ? { query: { recurrence_id: recurrenceID } } : {}),
      },
      signal,
    })
    .then(requireData);
}

export function patchCalendarEvent(
  { id, etag }: Pick<CalendarEvent, 'id' | 'etag'>,
  body: CalendarEventPatch,
  query?: {
    scope?: RecurrenceScope;
    recurrence_id?: string;
    send_invitations_from?: string;
    send_invitations_to?: string[];
  },
) {
  return apiClient
    .PATCH('/api/v1/calendar/events/{id}', {
      body,
      params: { path: { id }, query, header: { 'If-Match': etag } },
    })
    .then(requireData);
}

export function changeEventTiming(
  selection: CalendarEvent,
  snapshot: EventDocument,
  change: GridTimeChange,
  viewZone: string,
  scope?: RecurrenceScope,
) {
  if (snapshot.etag !== selection.etag || snapshot.calendar_id !== selection.calendar_id) {
    throw new APIError(
      412,
      'precondition_failed',
      'This event changed. Try again with its latest time.',
    );
  }
  if (
    selection.recurring &&
    (!scope || !selection.recurrence_id || !selection.occurrence_details)
  ) {
    throw new Error('Select the occurrence again to change its time.');
  }
  const source = selection.occurrence_details
    ? { ...selection, ...selection.occurrence_details }
    : { ...snapshot, ...selection };
  const body = gridTimingPatch(source, change, viewZone, scope === 'series' ? snapshot : undefined);
  const query =
    scope === 'series'
      ? { scope }
      : scope
        ? { scope, recurrence_id: selection.recurrence_id }
        : undefined;
  return patchCalendarEvent(selection, body, query);
}
