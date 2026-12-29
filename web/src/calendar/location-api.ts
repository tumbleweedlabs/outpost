import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type CalendarLocationSuggestion = components['schemas']['CalendarLocationSuggestion'];
export type CalendarLocationSuggestionsResponse =
  components['schemas']['CalendarLocationSuggestionsResponse'];
export type CalendarLocationRetrieveRequest =
  components['schemas']['CalendarLocationRetrieveRequest'];
export type CalendarLocationRetrieveResponse =
  components['schemas']['CalendarLocationRetrieveResponse'];
export type CalendarLocationAttribution = components['schemas']['CalendarLocationAttribution'];
export type CalendarTitleLocationResponse = components['schemas']['CalendarTitleLocationResponse'];

export async function fetchCalendarLocationSuggestions(
  params: {
    q: string;
    calendarId?: string;
    limit?: number;
    sessionToken?: string;
  },
  signal?: AbortSignal,
): Promise<CalendarLocationSuggestionsResponse> {
  return requireData(
    await apiClient.GET('/api/v1/calendar/locations/suggestions', {
      signal,
      params: {
        query: {
          q: params.q,
          ...(params.calendarId ? { calendar_id: params.calendarId } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.sessionToken ? { session_token: params.sessionToken } : {}),
        },
      },
    }),
  );
}

export async function retrieveCalendarLocation(
  body: CalendarLocationRetrieveRequest,
  signal?: AbortSignal,
): Promise<CalendarLocationRetrieveResponse> {
  return requireData(
    await apiClient.POST('/api/v1/calendar/locations/retrieve', {
      signal,
      body,
    }),
  );
}

export async function extractCalendarTitleLocation(
  params: {
    title: string;
    calendarId?: string;
  },
  signal?: AbortSignal,
): Promise<CalendarTitleLocationResponse> {
  return requireData(
    await apiClient.GET('/api/v1/calendar/locations/from-title', {
      signal,
      params: {
        query: {
          title: params.title,
          ...(params.calendarId ? { calendar_id: params.calendarId } : {}),
        },
      },
    }),
  );
}
