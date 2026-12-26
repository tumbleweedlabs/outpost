import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CalendarLocationRetrieveRequest,
  CalendarLocationRetrieveResponse,
  CalendarLocationSuggestion,
  CalendarLocationSuggestionsResponse,
} from './location-api';
import {
  createLocationAutocompleteController,
  LocationAutocompleteDropdown,
} from './location-autocomplete';

afterEach(() => {
  vi.useRealTimers();
});

describe('LocationAutocompleteController', () => {
  it('holds one session_token across typing, sends it to retrieve on two-step pick, and rotates after pick or input clear', async () => {
    vi.useFakeTimers();
    const tokens = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ];
    let tokenIdx = 0;
    const suggestCalls: { q: string; sessionToken?: string }[] = [];
    const retrieveCalls: CalendarLocationRetrieveRequest[] = [];

    const googleItem: CalendarLocationSuggestion = {
      source: 'outside',
      value: 'Tamarind Tree',
      label: 'Tamarind Tree',
      subtitle: '1036 S Jackson St, Seattle, WA',
      retrieve: {
        provider: 'google_places',
        place_id: 'ChIJ_tamarind_123',
        session_token: tokens[0]!,
      },
    };

    const controller = createLocationAutocompleteController({
      debounceMs: 150,
      generateToken: () => tokens[tokenIdx++]!,
      suggest: async (params) => {
        suggestCalls.push({ q: params.q, sessionToken: params.sessionToken });
        return {
          items: [googleItem],
          outside_enabled: true,
          provider_attribution: { provider: 'google_places', label: 'Suggestions from Google' },
        };
      },
      retrieve: async (body): Promise<CalendarLocationRetrieveResponse> => {
        retrieveCalls.push(body);
        return {
          value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
          label: 'Tamarind Tree',
          subtitle: '1036 S Jackson St, Seattle, WA 98104',
          provider_attribution: { provider: 'google_places', label: 'Suggestions from Google' },
        };
      },
    });

    controller.onInputChange('Tam');
    await vi.advanceTimersByTimeAsync(150);
    controller.onInputChange('Tamarind');
    await vi.advanceTimersByTimeAsync(150);

    expect(suggestCalls).toEqual([
      { q: 'Tam', sessionToken: tokens[0] },
      { q: 'Tamarind', sessionToken: tokens[0] },
    ]);
    expect(controller.getState().open).toBe(true);
    expect(controller.getState().outsideEnabled).toBe(true);
    expect(controller.getState().providerAttribution?.label).toBe('Suggestions from Google');

    // Picking a two-step Google Places item calls retrieve with the same session_token,
    // inserts the retrieved full business + street address, and rotates the token.
    const picked = await controller.selectItem(googleItem);
    expect(picked).toBe('Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104');
    expect(retrieveCalls).toEqual([
      {
        provider: 'google_places',
        place_id: 'ChIJ_tamarind_123',
        session_token: tokens[0],
      },
    ]);
    expect(controller.getState().open).toBe(false);

    // Next typing session uses rotated token #2.
    controller.onInputChange('Victrola');
    await vi.advanceTimersByTimeAsync(150);
    expect(suggestCalls.at(-1)).toEqual({ q: 'Victrola', sessionToken: tokens[1] });

    // Clearing the input rotates to token #3 for the subsequent query.
    controller.onInputChange('');
    await vi.advanceTimersByTimeAsync(150);
    controller.onInputChange('Canlis');
    await vi.advanceTimersByTimeAsync(150);
    expect(suggestCalls.at(-1)).toEqual({ q: 'Canlis', sessionToken: tokens[2] });

    controller.dispose();
  });

  it('inserts only clean street address for Contacts ADR without calling retrieve', async () => {
    const retrieve = vi.fn();
    const contactItem: CalendarLocationSuggestion = {
      source: 'contact',
      value: '742 Evergreen Terrace, Springfield, IL 62704',
      label: '742 Evergreen Terrace, Springfield, IL 62704',
      subtitle: 'Mom · Home',
      contact_name: 'Mom',
      address_label: 'Home',
      contact_id: 'con_mom',
    };

    const controller = createLocationAutocompleteController({
      suggest: async () => ({
        items: [contactItem],
        outside_enabled: false,
      }),
      retrieve,
    });

    controller.openWithQuery('Mom');
    await Promise.resolve();
    expect(controller.getState().items).toHaveLength(1);
    expect(controller.getState().outsideEnabled).toBe(false);
    expect(controller.getState().providerAttribution).toBeNull();

    const picked = await controller.selectItem(contactItem);
    expect(picked).toBe('742 Evergreen Terrace, Springfield, IL 62704');
    expect(picked).not.toContain('Mom');
    expect(picked).not.toContain('Home');
    expect(retrieve).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('ignores stale out-of-order suggestion responses and prevents late fetches from re-opening after pick', async () => {
    vi.useFakeTimers();
    const resolvers = new Map<string, (res: CalendarLocationSuggestionsResponse) => void>();
    const controller = createLocationAutocompleteController({
      debounceMs: 100,
      suggest: ({ q }) =>
        new Promise<CalendarLocationSuggestionsResponse>((resolve) => {
          resolvers.set(q, resolve);
        }),
    });

    controller.onInputChange('Old');
    await vi.advanceTimersByTimeAsync(100);
    controller.onInputChange('New');
    await vi.advanceTimersByTimeAsync(100);

    // Newer resolves first.
    resolvers.get('New')!({
      items: [{ source: 'past_event', value: 'New Venue', label: 'New Venue' }],
      outside_enabled: false,
    });
    await Promise.resolve();
    expect(controller.getState().items.map((i) => i.value)).toEqual(['New Venue']);

    // Stale earlier response resolves late and is ignored.
    resolvers.get('Old')!({
      items: [{ source: 'past_event', value: 'Old Venue', label: 'Old Venue' }],
      outside_enabled: false,
    });
    await Promise.resolve();
    expect(controller.getState().items.map((i) => i.value)).toEqual(['New Venue']);

    // Start another query, pick immediately before it resolves -> late response must not re-open.
    controller.onInputChange('Pending');
    await vi.advanceTimersByTimeAsync(100);
    await controller.selectItem({ source: 'past_event', value: 'New Venue', label: 'New Venue' });
    expect(controller.getState().open).toBe(false);

    resolvers.get('Pending')!({
      items: [{ source: 'past_event', value: 'Late Venue', label: 'Late Venue' }],
      outside_enabled: false,
    });
    await Promise.resolve();
    expect(controller.getState().open).toBe(false);

    controller.dispose();
  });

  it('supports keyboard highlight cycling and starts unhighlighted so Enter keeps typed text unless navigated', async () => {
    const controller = createLocationAutocompleteController({
      suggest: async () => ({
        items: [
          { source: 'contact', value: '100 Main St', label: '100 Main St', subtitle: 'Alice · Work' },
          { source: 'past_event', value: 'Cafe Vita', label: 'Cafe Vita' },
        ],
        outside_enabled: false,
      }),
    });

    controller.openWithQuery('Main');
    await Promise.resolve();
    expect(controller.getState().activeIndex).toBe(-1);

    controller.moveHighlight(1);
    expect(controller.getState().activeIndex).toBe(0);
    controller.moveHighlight(1);
    expect(controller.getState().activeIndex).toBe(1);
    controller.moveHighlight(1);
    expect(controller.getState().activeIndex).toBe(0);
    controller.moveHighlight(-1);
    expect(controller.getState().activeIndex).toBe(1);

    controller.close();
    expect(controller.getState().open).toBe(false);
    expect(controller.getState().activeIndex).toBe(-1);

    controller.dispose();
  });
});

describe('LocationAutocompleteDropdown markup', () => {
  it('renders grouped local + outside results with provider attribution when outside lookup is active', () => {
    const html = renderToStaticMarkup(
      <LocationAutocompleteDropdown
        listboxId="loc-list"
        items={[
          {
            source: 'contact',
            value: '1036 S Jackson St, Seattle, WA 98104',
            label: '1036 S Jackson St, Seattle, WA 98104',
            subtitle: 'Mom · Home',
            contact_name: 'Mom',
            address_label: 'Home',
          },
          {
            source: 'past_event',
            value: 'Victrola Coffee Roasters',
            label: 'Victrola Coffee Roasters',
          },
          {
            source: 'outside',
            value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA',
            label: 'Tamarind Tree',
            subtitle: '1036 S Jackson St, Seattle, WA',
          },
        ]}
        activeIndex={0}
        retrieving={false}
        outsideEnabled
        providerAttribution={{ provider: 'photon_self_hosted', label: 'Suggestions from Photon' }}
        onHighlight={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('role="listbox"');
    expect(html).toContain('Contacts');
    expect(html).toContain('Past events');
    expect(html).toContain('Outside suggestions');
    expect(html).toContain('Mom · Home');
    expect(html).toContain('1036 S Jackson St, Seattle, WA 98104');
    expect(html).toContain('data-testid="calendar-location-attribution"');
    expect(html).toContain('Suggestions from Photon');
  });

  it('omits provider attribution footer completely when outside lookup is disabled', () => {
    const html = renderToStaticMarkup(
      <LocationAutocompleteDropdown
        listboxId="loc-list"
        items={[
          {
            source: 'past_event',
            value: 'Victrola Coffee Roasters',
            label: 'Victrola Coffee Roasters',
          },
        ]}
        activeIndex={-1}
        retrieving={false}
        outsideEnabled={false}
        providerAttribution={null}
        onHighlight={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('Victrola Coffee Roasters');
    expect(html).not.toContain('calendar-location-attribution');
    expect(html).not.toContain('Suggestions from');
  });
});
