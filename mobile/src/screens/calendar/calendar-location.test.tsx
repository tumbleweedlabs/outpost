import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, ScrollView, TextInput } from 'react-native';
import * as RNGH from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth/capabilities';
import type {
  CalendarLocationRetrieveResponse,
  CalendarLocationSuggestionsResponse,
  CalendarResource,
  CalendarTitleLocationResponse,
} from '@/calendar-primitives';
import { ThemeProvider } from '@/theme';

import {
  CalendarCreateEventSheet,
  CalendarEventEditorSheet,
  type CalendarEventDocument,
} from './index';
import { buildMailCalendarSeedFromSuggestion } from '@/screens/tasks/cross-app-helpers';

const SMART_LOCATION_CAPS = [
  MOBILE_CAPABILITIES.MOBILE_OAUTH,
  MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
  MOBILE_CAPABILITIES.CALENDAR_LOCATION_SUGGESTIONS,
] as const;

const LEGACY_CAPS = [
  MOBILE_CAPABILITIES.MOBILE_OAUTH,
  MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
] as const;

const WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#2563eb',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

function makeResponse<T>(data: T, status = 200) {
  return {
    data,
    response: { ok: status >= 200 && status < 300, status, headers: new Headers() },
  };
}

function makeEventDocument(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_loc_1',
    calendar_id: 'cal_work',
    summary: 'Lunch at Tamarind Tree',
    start: '2026-12-12T12:00:00Z',
    end: '2026-12-12T13:00:00Z',
    wall_start: '2026-12-12T12:00:00',
    wall_end: '2026-12-12T13:00:00',
    timezone: 'UTC',
    location: '',
    availability: 'busy',
    editable_start: true,
    attendees: [],
    attendee_statuses: [],
    alarm_offsets: [],
    other_alarms: 0,
    recurring: false,
    can_counter: false,
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    etag: '"evt-loc-1"',
    ...overrides,
  };
}

async function renderCalendarSheet(
  ui: React.ReactElement,
  options?: { readonly tablet?: boolean; readonly mode?: 'light' | 'dark' },
) {
  const width = options?.tablet ? 1024 : 390;
  const height = options?.tablet ? 768 : 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 47, right: 0, bottom: 34, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider initialPaletteId="graphite" initialMode={options?.mode ?? 'light'}>
          {ui}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

describe('Mobile Calendar Location-from-title chips & Smart Location autocomplete (#1442)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    (RNGH as unknown as { __clearMockGestures: () => void }).__clearMockGestures();
    jest.restoreAllMocks();
  });

  it('shows debounced Location-from-title chip in Quick-create, clears stale chip immediately on title edit, and on accept populates Location & immediately opens autocomplete suggestions to pick a full address and save', async () => {
    const titleCalls: string[] = [];
    const suggestionCalls: { q?: string; session_token?: string }[] = [];
    const postedBodies: Record<string, unknown>[] = [];

    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (path === '/api/v1/calendar/locations/from-title') {
          const title = opts?.params?.query?.title ?? '';
          titleCalls.push(title);
          if (title.includes('Tamarind Tree')) {
            const body: CalendarTitleLocationResponse = {
              matched: true,
              location: 'Tamarind Tree',
            };
            return makeResponse(body);
          }
          if (title.includes('Victrola')) {
            const body: CalendarTitleLocationResponse = {
              matched: true,
              location: 'Victrola',
            };
            return makeResponse(body);
          }
          return makeResponse({ matched: false } satisfies CalendarTitleLocationResponse);
        }
        if (path === '/api/v1/calendar/locations/suggestions') {
          const query = opts?.params?.query ?? {};
          suggestionCalls.push({ q: query.q, session_token: query.session_token });
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'past_event',
                value: 'Victrola Coffee Roasters, 411 15th Ave E',
                label: 'Victrola Coffee Roasters, 411 15th Ave E',
              },
              {
                source: 'outside',
                value: 'Victrola Coffee Roasters, 310 E Pike St, Seattle, WA',
                label: 'Victrola Coffee Roasters',
                subtitle: '310 E Pike St, Seattle, WA',
              },
            ],
            outside_enabled: true,
            provider_attribution: {
              provider: 'photon_public',
              label: 'Suggestions from Photon',
            },
          };
          return makeResponse(body);
        }
        return makeResponse({ items: [] });
      }),
      POST: jest.fn(async (path: string, opts?: { body?: Record<string, unknown> }) => {
        if (path === '/api/v1/calendar/events') {
          postedBodies.push(opts?.body ?? {});
          return makeResponse(
            makeEventDocument({
              summary: String(opts?.body?.summary ?? ''),
              location: String(opts?.body?.location ?? ''),
            }),
            201,
          );
        }
        return makeResponse({});
      }),
    } as unknown as OutpostApiClient;

    const onSaved = jest.fn();
    const onClose = jest.fn();

    await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );

    // Type title with place -> debounced chip appears
    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Lunch at Tamarind Tree',
    );
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Use "Tamarind Tree" as location?')).toBeTruthy();
    });

    // Changing title MUST immediately clear stale chip before new debounce fires
    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Coffee @ Victrola',
    );
    expect(screen.queryByText('Use "Tamarind Tree" as location?')).toBeNull();

    // Debounce completes -> new chip appears
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Use "Victrola" as location?')).toBeTruthy();
    });

    const scrollToSpy = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    const focusSpy = jest.spyOn(TextInput.prototype, 'focus').mockImplementation(() => {});

    // Simulate layout measurement for the Location field inside Quick-create ScrollView
    await fireEvent(screen.getByTestId('calendar-quick-location-field'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 240, width: 350, height: 64 } },
    });

    // Accepting the chip populates Location, scrolls Location into view, focuses it, and immediately surfaces suggestions
    await fireEvent.press(screen.getByTestId('calendar-quick-location-chip-accept'));
    expect(screen.getByTestId('calendar-quick-create-location').props.value).toBe('Victrola');
    expect(scrollToSpy).toHaveBeenCalledWith({ y: 228, animated: true });
    expect(focusSpy).toHaveBeenCalled();
    // Simulate native focus firing right after imperative focus() -> non-empty refocus guard prevents duplicate lookup!
    await fireEvent(screen.getByTestId('calendar-quick-create-location'), 'focus');
    await waitFor(() => {
      expect(screen.getByTestId('calendar-quick-create-location-dropdown')).toBeTruthy();
    });
    expect(suggestionCalls).toHaveLength(1);
    expect(suggestionCalls[0]?.q).toBe('Victrola');
    expect(screen.getByTestId('calendar-quick-create-location-attribution').props.children).toBe(
      'Suggestions from Photon',
    );

    // Pick the outside full street address right in Quick-create and save without opening Full editor
    await fireEvent.press(screen.getByTestId('calendar-quick-create-location-item-1'));
    expect(screen.getByTestId('calendar-quick-create-location').props.value).toBe(
      'Victrola Coffee Roasters, 310 E Pike St, Seattle, WA',
    );

    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(postedBodies[0]).toMatchObject({
      summary: 'Coffee @ Victrola',
      location: 'Victrola Coffee Roasters, 310 E Pike St, Seattle, WA',
    });
  });

  it('persists dismissed title suggestions across Quick-create -> More options / Full editor transitions and never overwrites non-empty Location', async () => {
    const titleCalls: string[] = [];

    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (path === '/api/v1/calendar/locations/from-title') {
          const title = opts?.params?.query?.title ?? '';
          titleCalls.push(title);
          if (title.includes('Tamarind Tree')) {
            return makeResponse({
              matched: true,
              location: 'Tamarind Tree',
            } satisfies CalendarTitleLocationResponse);
          }
          if (title.includes('Canlis')) {
            return makeResponse({
              matched: true,
              location: 'Canlis',
            } satisfies CalendarTitleLocationResponse);
          }
          return makeResponse({ matched: false } satisfies CalendarTitleLocationResponse);
        }
        return makeResponse({ items: [], outside_enabled: false });
      }),
    } as unknown as OutpostApiClient;

    await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // Trigger chip in Quick-create and dismiss it
    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Lunch at Tamarind Tree',
    );
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Use "Tamarind Tree" as location?')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('calendar-quick-location-chip-dismiss'));
    expect(screen.queryByText('Use "Tamarind Tree" as location?')).toBeNull();
    const callsAfterDismiss = titleCalls.length;

    // Expand to Full editor via "More options" -> MUST NOT re-prompt for the same dismissed title!
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(screen.queryByText('Use "Tamarind Tree" as location?')).toBeNull();
    expect(titleCalls.length).toBe(callsAfterDismiss);

    // Editing to a NEW title prompts fresh in Full editor
    await fireEvent.changeText(screen.getByTestId('calendar-editor-title'), 'Dinner at Canlis');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Use "Canlis" as location?')).toBeTruthy();
    });

    // Typing a non-empty Location hides the chip and never overwrites Location
    await fireEvent.changeText(screen.getByTestId('calendar-editor-location'), 'Home Kitchen');
    expect(screen.queryByText('Use "Canlis" as location?')).toBeNull();
    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-title'),
      'Lunch at Tamarind Tree again',
    );
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(screen.getByTestId('calendar-editor-location').props.value).toBe('Home Kitchen');
    expect(screen.queryByTestId('calendar-editor-location-chip')).toBeNull();
  });

  it('wires Full Event Editor (edit mode) with Contacts street-only insertion, outside two-step retrieve, refocus privacy, and tablet Flat Architectural surface', async () => {
    const suggestionCalls: { q?: string; session_token?: string }[] = [];
    const retrieveCalls: Record<string, unknown>[] = [];

    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (path === '/api/v1/calendar/locations/suggestions') {
          const query = opts?.params?.query ?? {};
          suggestionCalls.push({ q: query.q, session_token: query.session_token });
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'contact',
                value: '500 Terry Ave N, Seattle, WA 98109',
                label: '500 Terry Ave N, Seattle, WA 98109',
                subtitle: 'Alex Rivera · Work',
                contact_name: 'Alex Rivera',
                address_label: 'Work',
                contact_id: 'cnt_alex',
              },
              {
                source: 'outside',
                value: '',
                label: 'Tamarind Tree',
                subtitle: '1036 S Jackson St, Seattle, WA',
                retrieve: {
                  provider: 'google_places',
                  place_id: 'place_tamarind',
                  session_token: query.session_token,
                },
              },
            ],
            outside_enabled: true,
            provider_attribution: {
              provider: 'google_places',
              label: 'Suggestions from Google',
            },
          };
          return makeResponse(body);
        }
        return makeResponse({ items: [] });
      }),
      POST: jest.fn(async (path: string, opts?: { body?: Record<string, unknown> }) => {
        if (path === '/api/v1/calendar/locations/retrieve') {
          retrieveCalls.push(opts?.body ?? {});
          const body: CalendarLocationRetrieveResponse = {
            value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
            label: 'Tamarind Tree',
            provider_attribution: {
              provider: 'google_places',
              label: 'Suggestions from Google',
            },
          };
          return makeResponse(body);
        }
        return makeResponse({});
      }),
    } as unknown as OutpostApiClient;

    await renderCalendarSheet(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={makeEventDocument({ location: 'Existing Private Venue' })}
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onClose={jest.fn()}
      />,
      { tablet: true, mode: 'dark' },
    );

    // Focusing pre-filled Location MUST NOT dial /suggestions (refocus privacy)
    const locInput = screen.getByTestId('calendar-editor-location');
    await fireEvent(locInput, 'focus');
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    expect(suggestionCalls).toHaveLength(0);

    // Active typing triggers suggestions
    await fireEvent.changeText(locInput, 'Terry');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Alex Rivera · Work')).toBeTruthy();
      expect(screen.getByTestId('calendar-editor-location-attribution').props.children).toBe(
        'Suggestions from Google',
      );
    });

    // Picking Contact inserts ONLY street address
    await fireEvent.press(screen.getByTestId('calendar-editor-location-item-0'));
    expect(screen.getByTestId('calendar-editor-location').props.value).toBe(
      '500 Terry Ave N, Seattle, WA 98109',
    );

    // Typing again and picking two-step outside item resolves via /retrieve with fresh session token
    await fireEvent.changeText(locInput, 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => expect(screen.getByTestId('calendar-editor-location-item-1')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('calendar-editor-location-item-1'));
    await waitFor(() => {
      expect(screen.getByTestId('calendar-editor-location').props.value).toBe(
        'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
      );
    });
    expect(retrieveCalls).toHaveLength(1);
    expect(suggestionCalls[1]?.session_token).not.toBe(suggestionCalls[0]?.session_token);
  });

  it('degrades cleanly on older Outpost Instances lacking calendar_location_suggestions with zero location endpoint calls across Quick-create and Full editor', async () => {
    const getSpy = jest.fn(async (_path: string) => makeResponse({ items: [] }));
    const postSpy = jest.fn(async (_path: string) => makeResponse({}));
    const apiClient = { GET: getSpy, POST: postSpy } as unknown as OutpostApiClient;

    await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={LEGACY_CAPS as CapabilitySource}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Lunch at Tamarind Tree',
    );
    await fireEvent(screen.getByTestId('calendar-quick-create-location'), 'focus');
    await fireEvent.changeText(screen.getByTestId('calendar-quick-create-location'), 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    expect(screen.queryByTestId('calendar-quick-location-chip')).toBeNull();
    expect(screen.queryByTestId('calendar-quick-create-location-dropdown')).toBeNull();

    // Expand to Full editor -> still zero location endpoint calls
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
    await fireEvent.changeText(screen.getByTestId('calendar-editor-title'), 'Coffee @ Victrola');
    await fireEvent(screen.getByTestId('calendar-editor-location'), 'focus');
    await fireEvent.changeText(screen.getByTestId('calendar-editor-location'), 'Victrola');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    const locationPaths = getSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((p) => p.includes('/calendar/locations/'));
    expect(locationPaths).toEqual([]);
    expect(postSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('calendar-editor-location-chip')).toBeNull();
    expect(screen.queryByTestId('calendar-editor-location-dropdown')).toBeNull();
  });

  it('disables title chip and autocomplete network calls while offline even when capability is advertised', async () => {
    const getSpy = jest.fn(async (_path: string) => makeResponse({ items: [] }));
    const postSpy = jest.fn(async (_path: string) => makeResponse({}));
    const apiClient = { GET: getSpy, POST: postSpy } as unknown as OutpostApiClient;

    await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Lunch at Tamarind Tree',
    );
    await fireEvent(screen.getByTestId('calendar-quick-create-location'), 'focus');
    await fireEvent.changeText(screen.getByTestId('calendar-quick-create-location'), 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    expect(getSpy).not.toHaveBeenCalled();
    expect(postSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('calendar-quick-location-chip')).toBeNull();
    expect(screen.queryByTestId('calendar-quick-create-location-dropdown')).toBeNull();
  });

  it('scrolls Location into view and focuses LocationAutocomplete without duplicate lookup when accepting title chip in Full Event Editor', async () => {
    const suggestionCalls: string[] = [];
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (path === '/api/v1/calendar/locations/from-title') {
          return makeResponse({
            matched: true,
            location: 'Tamarind Tree',
          } satisfies CalendarTitleLocationResponse);
        }
        if (path === '/api/v1/calendar/locations/suggestions') {
          suggestionCalls.push(opts?.params?.query?.q ?? '');
          return makeResponse({
            items: [
              {
                source: 'past_event',
                value: 'Tamarind Tree, 1036 S Jackson St',
                label: 'Tamarind Tree, 1036 S Jackson St',
              },
            ],
            outside_enabled: false,
          } satisfies CalendarLocationSuggestionsResponse);
        }
        return makeResponse({ items: [] });
      }),
    } as unknown as OutpostApiClient;

    const scrollToSpy = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    const focusSpy = jest.spyOn(TextInput.prototype, 'focus').mockImplementation(() => {});

    await renderCalendarSheet(
      <CalendarEventEditorSheet
        visible
        mode="create"
        calendars={[WORK_CAL]}
        defaultCalendarId="cal_work"
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // Measure Details section and Location field inside it
    await fireEvent(screen.getByTestId('calendar-editor-details-section'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 620, width: 350, height: 320 } },
    });
    await fireEvent(screen.getByTestId('calendar-editor-location-field'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 16, width: 350, height: 64 } },
    });

    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-title'),
      'Lunch at Tamarind Tree',
    );
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(screen.getByText('Use "Tamarind Tree" as location?')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('calendar-editor-location-chip-accept'));
    expect(screen.getByTestId('calendar-editor-location').props.value).toBe('Tamarind Tree');
    // 620 + 16 - 12 = 624
    expect(scrollToSpy).toHaveBeenCalledWith({ y: 624, animated: true });
    expect(focusSpy).toHaveBeenCalled();

    // Simulate native focus callback after imperative focus -> non-empty guard avoids duplicate lookup
    await fireEvent(screen.getByTestId('calendar-editor-location'), 'focus');
    await waitFor(() => {
      expect(screen.getByTestId('calendar-editor-location-dropdown')).toBeTruthy();
    });
    expect(suggestionCalls).toEqual(['Tamarind Tree']);
  });

  it('maps Mail location_suggestion as an opt-in chip and respects server-withheld suggestions when explicit Location URL is present', async () => {
    const subjectSeed = buildMailCalendarSeedFromSuggestion({
      messageId: 'msg_1',
      subject: 'Coffee at Victrola',
      defaultTimeZone: 'UTC',
      suggestion: {
        inferred: true,
        all_day: false,
        location_suggestion: 'Victrola',
      },
    });
    expect(subjectSeed.location).toBeUndefined();
    expect(subjectSeed.locationSuggestion).toBe('Victrola');
    expect(subjectSeed.locationSuggestionSuppressed).toBeUndefined();
    expect(subjectSeed.inferred).toBe(true);

    const explicitLocationSeed = buildMailCalendarSeedFromSuggestion({
      messageId: 'msg_2',
      subject: 'Coffee at Victrola',
      defaultTimeZone: 'UTC',
      suggestion: {
        inferred: true,
        all_day: false,
        location: 'Room 4B',
        location_suggestion: 'Victrola',
      },
    });
    expect(explicitLocationSeed.location).toBe('Room 4B');
    expect(explicitLocationSeed.locationSuggestion).toBeUndefined();

    const withheldUrlSeed = buildMailCalendarSeedFromSuggestion({
      messageId: 'msg_3',
      subject: 'Sync at Zoom',
      defaultTimeZone: 'UTC',
      suggestion: {
        inferred: true,
        all_day: false,
        url: 'https://zoom.us/j/123456',
      },
    });
    expect(withheldUrlSeed.location).toBeUndefined();
    expect(withheldUrlSeed.locationSuggestion).toBeUndefined();
    expect(withheldUrlSeed.locationSuggestionSuppressed).toBe(true);

    const fromTitleSpy = jest.fn(async () =>
      makeResponse({ matched: true, location: 'Zoom', confidence: 'high' }),
    );
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendar/locations/from-title') return fromTitleSpy();
        return makeResponse({ items: [] });
      }),
      POST: jest.fn(async () => makeResponse({})),
    } as unknown as OutpostApiClient;

    // 1. Server-withheld suggestion (explicit Location: URL) suppresses /from-title for initial subject.
    const first = await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialSummary={withheldUrlSeed.summary}
        initialLocation={withheldUrlSeed.location}
        initialLocationSuggestion={withheldUrlSeed.locationSuggestion}
        suppressInitialTitleLocation={withheldUrlSeed.locationSuggestionSuppressed}
        initialUrl={withheldUrlSeed.url}
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    expect(fromTitleSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('calendar-quick-location-chip')).toBeNull();
    first.unmount();

    // 2. Subject-inferred location_suggestion shows immediately without calling /from-title.
    await renderCalendarSheet(
      <CalendarCreateEventSheet
        visible
        initialSummary={subjectSeed.summary}
        initialLocation={subjectSeed.location}
        initialLocationSuggestion={subjectSeed.locationSuggestion}
        suppressInitialTitleLocation={subjectSeed.locationSuggestionSuppressed}
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByText('Use "Victrola" as location?')).toBeTruthy();
    expect(fromTitleSpy).not.toHaveBeenCalled();
  });
});
