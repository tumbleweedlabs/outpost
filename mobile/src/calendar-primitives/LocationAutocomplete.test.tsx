import type { OutpostApiClient } from '@outpost/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth/capabilities';
import { ThemeProvider } from '@/theme';

import {
  LocationAutocomplete,
  LocationFromTitleChip,
  LOCATION_SESSION_TOKEN_RE,
  type CalendarLocationSuggestionsResponse,
  type CalendarLocationRetrieveResponse,
  type LocationAutocompleteProps,
} from './index';

const SMART_LOCATION_CAPS = [
  MOBILE_CAPABILITIES.MOBILE_OAUTH,
  MOBILE_CAPABILITIES.CALENDAR_LOCATION_SUGGESTIONS,
] as const;

const LEGACY_CAPS = [
  MOBILE_CAPABILITIES.MOBILE_OAUTH,
  MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
] as const;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponse<T>(data: T) {
  return {
    data,
    response: { ok: true, status: 200, headers: new Headers() },
  };
}

function ControlledLocationAutocomplete({
  initialValue = '',
  onValueChange,
  ...rest
}: Omit<LocationAutocompleteProps, 'value' | 'onChangeText'> & {
  readonly initialValue?: string;
  readonly onValueChange?: (next: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <LocationAutocomplete
      {...rest}
      value={value}
      onChangeText={(next) => {
        setValue(next);
        onValueChange?.(next);
      }}
    />
  );
}

async function renderWithTheme(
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
  return await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <ThemeProvider initialPaletteId="graphite" initialMode={options?.mode ?? 'light'}>
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('LocationAutocomplete & LocationFromTitleChip (Spec #1426 / #1442)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('degrades cleanly to a plain Location TextInput with zero network calls on older Instances lacking calendar_location_suggestions', async () => {
    const getSpy = jest.fn();
    const postSpy = jest.fn();
    const apiClient = { GET: getSpy, POST: postSpy } as unknown as OutpostApiClient;
    const onValueChange = jest.fn();

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-input"
        apiClient={apiClient}
        capabilities={LEGACY_CAPS}
        isOffline={false}
        autoOpenQuery={{ id: 1, query: 'Tamarind Tree' }}
        onValueChange={onValueChange}
      />,
    );

    const input = screen.getByTestId('location-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    expect(onValueChange).toHaveBeenCalledWith('Tamarind');
    expect(getSpy).not.toHaveBeenCalled();
    expect(postSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('location-input-dropdown')).toBeNull();
  });

  it('enforces refocus privacy: does NOT query on focus when Location is pre-filled, but queries local-only q="" on focus when empty', async () => {
    const queries: { q?: string; session_token?: string }[] = [];
    const apiClient = {
      GET: jest.fn(
        async (
          _path: string,
          opts?: { params?: { query?: { q?: string; session_token?: string } } },
        ) => {
          queries.push(opts?.params?.query ?? {});
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'past_event',
                value: 'Blue Bottle Coffee',
                label: 'Blue Bottle Coffee',
              },
            ],
            outside_enabled: false,
          };
          return makeResponse(body);
        },
      ),
    } as unknown as OutpostApiClient;

    // 1. Pre-filled non-empty Location -> focus must NOT query!
    const prefilled = await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-prefilled"
        initialValue="123 Private Home St"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    await fireEvent(screen.getByTestId('location-prefilled'), 'focus');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(queries).toHaveLength(0);
    expect(screen.queryByTestId('location-prefilled-dropdown')).toBeNull();
    await prefilled.unmount();

    // 2. Empty Location -> focus queries local-only q=""
    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-empty"
        initialValue=""
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    await fireEvent(screen.getByTestId('location-empty'), 'focus');
    await waitFor(() => {
      expect(queries).toHaveLength(1);
    });
    expect(queries[0]?.q).toBe('');
    expect(screen.getByText('Blue Bottle Coffee')).toBeTruthy();
  });

  it('groups Contacts first (showing Contact name & address label while inserting ONLY clean street address value), then Past events, then Outside without attribution when outside_enabled is false', async () => {
    const apiClient = {
      GET: jest.fn(async () => {
        const body: CalendarLocationSuggestionsResponse = {
          items: [
            {
              source: 'contact',
              value: '742 Evergreen Terrace, Springfield, OR 97477',
              label: '742 Evergreen Terrace, Springfield, OR 97477',
              subtitle: 'Mom · Home',
              contact_name: 'Mom',
              address_label: 'Home',
              contact_id: 'cnt_mom',
            },
            {
              source: 'past_event',
              value: 'Victrola Coffee Roasters',
              label: 'Victrola Coffee Roasters',
            },
          ],
          outside_enabled: false,
        };
        return makeResponse(body);
      }),
    } as unknown as OutpostApiClient;

    const onValueChange = jest.fn();
    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-local"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
        onValueChange={onValueChange}
      />,
    );

    await fireEvent.changeText(screen.getByTestId('location-local'), 'Evergreen');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });

    await waitFor(() => {
      expect(screen.getByTestId('location-local-dropdown')).toBeTruthy();
    });

    // Contact name & label context shown in dropdown
    expect(screen.getByText('Contacts')).toBeTruthy();
    expect(screen.getByText('Past events')).toBeTruthy();
    expect(screen.getByText('Mom · Home')).toBeTruthy();
    expect(screen.getByText('Victrola Coffee Roasters')).toBeTruthy();
    // Outside lookup off -> zero attribution footer
    expect(screen.queryByTestId('location-local-attribution')).toBeNull();

    // Tapping Contact row inserts ONLY the clean street address (never "Mom" or "Home")
    await fireEvent.press(screen.getByTestId('location-local-item-0'));
    expect(screen.getByTestId('location-local').props.value).toBe(
      '742 Evergreen Terrace, Springfield, OR 97477',
    );
    expect(onValueChange).toHaveBeenLastCalledWith('742 Evergreen Terrace, Springfield, OR 97477');
    expect(screen.queryByTestId('location-local-dropdown')).toBeNull();
  });

  it('holds one ASCII UUIDv4 session_token across a typing session, applies immediate display fallback on two-step pick, upgrades on retrieve, renders provider attribution, and rotates token after selection or clear', async () => {
    const suggestionTokens: string[] = [];
    const retrieveCalls: { provider: string; place_id: string; session_token?: string }[] = [];
    const retrieveDeferred =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationRetrieveResponse>>>();

    const apiClient = {
      GET: jest.fn(
        async (
          _path: string,
          opts?: { params?: { query?: { q?: string; session_token?: string } } },
        ) => {
          const token = opts?.params?.query?.session_token ?? '';
          suggestionTokens.push(token);
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'outside',
                value: '',
                label: 'Tamarind Tree',
                subtitle: '1036 S Jackson St, Seattle, WA',
                retrieve: {
                  provider: 'google_places',
                  place_id: 'ChIJ_tamarind_123',
                  session_token: token,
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
        },
      ),
      POST: jest.fn(
        async (
          _path: string,
          opts?: { body?: { provider: string; place_id: string; session_token?: string } },
        ) => {
          if (opts?.body) {
            retrieveCalls.push(opts.body);
          }
          return retrieveDeferred.promise;
        },
      ),
    } as unknown as OutpostApiClient;

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-outside"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    const input = screen.getByTestId('location-outside');
    // Keystroke 1
    await fireEvent.changeText(input, 'Tam');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(suggestionTokens).toHaveLength(1));

    // Keystroke 2 in same typing session -> MUST hold exact same session_token
    await fireEvent.changeText(input, 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(suggestionTokens).toHaveLength(2));

    expect(suggestionTokens[0]).toMatch(LOCATION_SESSION_TOKEN_RE);
    expect(suggestionTokens[0]!.length).toBeLessThanOrEqual(36);
    expect(suggestionTokens[1]).toBe(suggestionTokens[0]);

    // Provider attribution footer is shown when outside lookup is active
    expect(screen.getByTestId('location-outside-attribution').props.children).toBe(
      'Suggestions from Google',
    );

    // Tap two-step suggestion -> immediately applies label fallback before retrieve resolves
    await fireEvent.press(screen.getByTestId('location-outside-item-0'));
    expect(screen.getByTestId('location-outside').props.value).toBe('Tamarind Tree');
    expect(retrieveCalls).toEqual([
      {
        provider: 'google_places',
        place_id: 'ChIJ_tamarind_123',
        session_token: suggestionTokens[0],
      },
    ]);

    // When retrieve resolves -> upgrades to "Name, Street Address"
    await act(async () => {
      retrieveDeferred.resolve(
        makeResponse({
          value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
          label: 'Tamarind Tree',
          subtitle: '1036 S Jackson St, Seattle, WA 98104',
          provider_attribution: {
            provider: 'google_places',
            label: 'Suggestions from Google',
          },
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('location-outside').props.value).toBe(
        'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
      );
    });

    // Next typing session after selection MUST rotate to a fresh session_token
    await fireEvent.changeText(input, 'Victrola');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(suggestionTokens).toHaveLength(3));
    expect(suggestionTokens[2]).toMatch(LOCATION_SESSION_TOKEN_RE);
    expect(suggestionTokens[2]).not.toBe(suggestionTokens[0]);

    // Clearing input MUST also rotate to a fresh session_token
    await fireEvent.changeText(input, '');
    await fireEvent.changeText(input, 'Pike');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(suggestionTokens).toHaveLength(4));
    expect(suggestionTokens[3]).toMatch(LOCATION_SESSION_TOKEN_RE);
    expect(suggestionTokens[3]).not.toBe(suggestionTokens[2]);
  });

  it('cancels an in-flight two-step retrieve if the user edits input and rotates session_token without clobbering user text', async () => {
    const tokens: string[] = [];
    const retrieveDeferred =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationRetrieveResponse>>>();

    const apiClient = {
      GET: jest.fn(
        async (_path: string, opts?: { params?: { query?: { session_token?: string } } }) => {
          const token = opts?.params?.query?.session_token ?? '';
          tokens.push(token);
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'outside',
                value: '',
                label: 'Slow Cafe',
                retrieve: {
                  provider: 'mapbox',
                  place_id: 'mbx_slow_1',
                  session_token: token,
                },
              },
            ],
            outside_enabled: true,
            provider_attribution: { provider: 'mapbox', label: 'Suggestions from Mapbox' },
          };
          return makeResponse(body);
        },
      ),
      POST: jest.fn(() => retrieveDeferred.promise),
    } as unknown as OutpostApiClient;

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-cancel"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    const input = screen.getByTestId('location-cancel');
    await fireEvent.changeText(input, 'Slow');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(screen.getByTestId('location-cancel-item-0')).toBeTruthy());

    // Tap two-step suggestion -> retrieve starts
    await fireEvent.press(screen.getByTestId('location-cancel-item-0'));
    expect(screen.getByTestId('location-cancel').props.value).toBe('Slow Cafe');

    // User immediately edits before retrieve finishes
    await fireEvent.changeText(input, 'My Custom Room 4B');

    // Late retrieve resolves -> MUST NOT overwrite user's typed text
    await act(async () => {
      retrieveDeferred.resolve(
        makeResponse({
          value: 'Slow Cafe, 999 Wrong St',
          label: 'Slow Cafe',
        }),
      );
    });
    expect(screen.getByTestId('location-cancel').props.value).toBe('My Custom Room 4B');

    // Subsequent typing query uses rotated token
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(tokens).toHaveLength(2));
    expect(tokens[1]).not.toBe(tokens[0]);
  });

  it('ignores stale out-of-order suggestion responses and clears stale list on error', async () => {
    const first =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationSuggestionsResponse>>>();
    const second =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationSuggestionsResponse>>>();
    let callIdx = 0;

    const apiClient = {
      GET: jest.fn(() => {
        callIdx += 1;
        if (callIdx === 1) return first.promise;
        if (callIdx === 2) return second.promise;
        return Promise.reject(new Error('network down'));
      }),
    } as unknown as OutpostApiClient;

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-race"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    const input = screen.getByTestId('location-race');
    await fireEvent.changeText(input, 'Sea');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await fireEvent.changeText(input, 'Seattle');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });

    // Resolve newer request first
    await act(async () => {
      second.resolve(
        makeResponse({
          items: [
            {
              source: 'past_event',
              value: 'Seattle Public Library',
              label: 'Seattle Public Library',
            },
          ],
          outside_enabled: false,
        }),
      );
    });
    await waitFor(() => expect(screen.getByText('Seattle Public Library')).toBeTruthy());

    // Now resolve older request late -> MUST be ignored
    await act(async () => {
      first.resolve(
        makeResponse({
          items: [{ source: 'past_event', value: 'Stale Seaport', label: 'Stale Seaport' }],
          outside_enabled: false,
        }),
      );
    });
    expect(screen.getByText('Seattle Public Library')).toBeTruthy();
    expect(screen.queryByText('Stale Seaport')).toBeNull();

    // Third query errors -> clears stale dropdown cleanly
    await fireEvent.changeText(input, 'Seattle Center');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('location-race-dropdown')).toBeNull();
    });
  });

  it('honors effectiveSurface (phone vs flat on tablet) and Light/Dark theme tokens on chip and autocomplete', async () => {
    const onAccept = jest.fn();
    const onDismiss = jest.fn();

    const tablet = await renderWithTheme(
      <>
        <LocationFromTitleChip
          suggestedLocation="Tamarind Tree"
          onAccept={onAccept}
          onDismiss={onDismiss}
          testID="title-chip"
        />
        <ControlledLocationAutocomplete
          testID="location-tablet"
          capabilities={LEGACY_CAPS as CapabilitySource}
        />
      </>,
      { tablet: true, mode: 'dark' },
    );

    expect(screen.getByText('Use "Tamarind Tree" as location?')).toBeTruthy();
    // Tablet locks to Flat Architectural -> sharp radii.xs (4) instead of phone radii.sm (8)
    const flatChipStyle = screen.getByTestId('title-chip').props.style;
    const flatChipRadius = Array.isArray(flatChipStyle)
      ? Object.assign({}, ...flatChipStyle.filter(Boolean)).borderRadius
      : flatChipStyle?.borderRadius;
    expect(flatChipRadius).toBe(4);

    await fireEvent.press(screen.getByTestId('title-chip-accept'));
    expect(onAccept).toHaveBeenCalledWith('Tamarind Tree');
    await fireEvent.press(screen.getByTestId('title-chip-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await tablet.unmount();

    await renderWithTheme(
      <LocationFromTitleChip
        suggestedLocation="Tamarind Tree"
        onAccept={onAccept}
        onDismiss={onDismiss}
        testID="title-chip-phone"
      />,
      { tablet: false, mode: 'light' },
    );
    const phoneChipStyle = screen.getByTestId('title-chip-phone').props.style;
    const phoneChipRadius = Array.isArray(phoneChipStyle)
      ? Object.assign({}, ...phoneChipStyle.filter(Boolean)).borderRadius
      : phoneChipStyle?.borderRadius;
    expect(phoneChipRadius).toBeGreaterThan(4);
  });

  it('cancels pending debounce/in-flight suggestions and closes dropdown on blur, while keeping in-flight two-step retrieve alive and letting row taps complete', async () => {
    const firstDeferred =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationSuggestionsResponse>>>();
    const retrieveDeferred =
      createDeferred<ReturnType<typeof makeResponse<CalendarLocationRetrieveResponse>>>();
    const getQueries: string[] = [];
    let getCallCount = 0;

    const apiClient = {
      GET: jest.fn(
        (_path: string, opts?: { params?: { query?: { q?: string; session_token?: string } } }) => {
          getCallCount += 1;
          getQueries.push(opts?.params?.query?.q ?? '');
          if (getCallCount === 1) {
            return firstDeferred.promise;
          }
          return Promise.resolve(
            makeResponse({
              items: [
                {
                  source: 'outside',
                  value: '',
                  label: 'Tamarind Tree',
                  retrieve: {
                    provider: 'google_places',
                    place_id: 'ChIJ_blur_retrieve',
                    session_token: opts?.params?.query?.session_token,
                  },
                },
              ],
              outside_enabled: true,
              provider_attribution: {
                provider: 'google_places',
                label: 'Suggestions from Google',
              },
            } satisfies CalendarLocationSuggestionsResponse),
          );
        },
      ),
      POST: jest.fn(() => retrieveDeferred.promise),
    } as unknown as OutpostApiClient;

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-blur"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    const input = screen.getByTestId('location-blur');

    // 1. Typing then blurring BEFORE debounce elapses sends ZERO requests.
    await fireEvent(input, 'focus');
    // Note: focusing empty input triggers call 1 (q=""). Blur before it resolves!
    await fireEvent(input, 'blur');
    await act(async () => {
      firstDeferred.resolve(
        makeResponse({
          items: [{ source: 'past_event', value: 'Stale After Blur', label: 'Stale After Blur' }],
          outside_enabled: false,
        }),
      );
    });
    // Late response arriving after blur MUST NOT open dropdown.
    expect(screen.queryByTestId('location-blur-dropdown')).toBeNull();

    // Typing then blurring before 180ms debounce fires sends ZERO additional requests.
    await fireEvent.changeText(input, 'Sea');
    await fireEvent(input, 'blur');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    expect(getQueries).toEqual(['']);

    // 2. Open dropdown, then blur -> closes dropdown cleanly.
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'Tamarind');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(screen.getByTestId('location-blur-dropdown')).toBeTruthy());
    await fireEvent(input, 'blur');
    expect(screen.queryByTestId('location-blur-dropdown')).toBeNull();

    // 3. Reopen, tap row even if blur fires between pressIn and press, and blur during in-flight retrieve -> field STILL upgrades!
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'Tamarind Tree');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(screen.getByTestId('location-blur-item-0')).toBeTruthy());

    const row = screen.getByTestId('location-blur-item-0');
    await fireEvent(row, 'pressIn');
    await fireEvent(input, 'blur');
    await fireEvent(row, 'pressOut');
    await fireEvent.press(row);

    expect(screen.getByTestId('location-blur').props.value).toBe('Tamarind Tree');
    expect(screen.queryByTestId('location-blur-dropdown')).toBeNull();

    // Blurring again while two-step retrieve is in flight MUST NOT cancel retrieve.
    await fireEvent(input, 'blur');
    await act(async () => {
      retrieveDeferred.resolve(
        makeResponse({
          value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
          label: 'Tamarind Tree',
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('location-blur').props.value).toBe(
        'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
      );
    });
  });

  it('re-queries local empty-field suggestions (q="") and rotates session_token when Clear button is pressed while focused', async () => {
    const calls: { q?: string; session_token?: string }[] = [];
    const apiClient = {
      GET: jest.fn(
        async (
          _path: string,
          opts?: { params?: { query?: { q?: string; session_token?: string } } },
        ) => {
          calls.push(opts?.params?.query ?? {});
          const body: CalendarLocationSuggestionsResponse = {
            items: [
              {
                source: 'contact',
                value: '742 Evergreen Terrace, Springfield, OR 97477',
                label: '742 Evergreen Terrace, Springfield, OR 97477',
                subtitle: 'Mom · Home',
                contact_name: 'Mom',
                address_label: 'Home',
                contact_id: 'cnt_mom',
              },
            ],
            outside_enabled: false,
          };
          return makeResponse(body);
        },
      ),
    } as unknown as OutpostApiClient;

    await renderWithTheme(
      <ControlledLocationAutocomplete
        testID="location-clear"
        initialValue="Draft Place"
        showClearButton
        clearButtonTestID="location-clear-btn"
        apiClient={apiClient}
        capabilities={SMART_LOCATION_CAPS}
        isOffline={false}
      />,
    );

    const input = screen.getByTestId('location-clear');
    await fireEvent(input, 'focus');
    // Refocus privacy: pre-filled non-empty location does not query on focus.
    expect(calls).toHaveLength(0);

    // Type to start a session, then press Clear while focused -> rotates token and immediately loads local q="".
    await fireEvent.changeText(input, 'Draft Place 2');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    await waitFor(() => expect(calls).toHaveLength(1));

    await fireEvent.press(screen.getByTestId('location-clear-btn'));
    expect(screen.getByTestId('location-clear').props.value).toBe('');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.q).toBe('');
    expect(calls[1]?.session_token).not.toBe(calls[0]?.session_token);
    expect(screen.getByText('Mom · Home')).toBeTruthy();
  });
});
