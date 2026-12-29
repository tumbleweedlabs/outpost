import { describe, expect, it } from 'vitest';
import type { CalendarLocationSuggestion } from './location-api';
import {
  createLocationSessionTracker,
  createTitleChipDismissalState,
  dismissTitleLocationSuggestion,
  generateLocationSessionToken,
  groupLocationSuggestions,
  isTitleLocationDismissed,
  resolveDirectSuggestionValue,
  resolveSuggestionContextLabel,
} from './location-logic';

describe('location session token lifecycle', () => {
  it('generates an ASCII [A-Za-z0-9_-] token of at most 36 characters', () => {
    const tokenA = generateLocationSessionToken();
    const tokenB = generateLocationSessionToken();
    expect(tokenA).toMatch(/^[A-Za-z0-9_-]{8,36}$/);
    expect(tokenB).toMatch(/^[A-Za-z0-9_-]{8,36}$/);
    expect(tokenA).not.toBe(tokenB);
  });

  it('holds one session token steady while typing and rotates after pick or input clear', () => {
    const tokens = ['tok-1111', 'tok-2222', 'tok-3333'];
    let idx = 0;
    const tracker = createLocationSessionTracker(() => tokens[idx++]!);

    const first = tracker.current();
    expect(first).toBe('tok-1111');
    // Subsequent keystrokes reuse the same session token.
    expect(tracker.onQueryChange('Tam')).toBe('tok-1111');
    expect(tracker.onQueryChange('Tamarind')).toBe('tok-1111');
    expect(tracker.current()).toBe('tok-1111');

    // Picking a suggestion rotates to a fresh token for the next session.
    const afterPick = tracker.rotate();
    expect(afterPick).toBe('tok-2222');
    expect(tracker.current()).toBe('tok-2222');

    // Typing then clearing the input rotates to a fresh token.
    expect(tracker.onQueryChange('Victrola')).toBe('tok-2222');
    expect(tracker.onQueryChange('   ')).toBe('tok-3333');
    expect(tracker.current()).toBe('tok-3333');
  });
});

describe('title-to-location dismissal state', () => {
  it('never re-shows a dismissed suggestion for the same title, but allows a different title or place', () => {
    let state = createTitleChipDismissalState();
    expect(isTitleLocationDismissed(state, 'Lunch at Tamarind Tree', 'Tamarind Tree')).toBe(false);

    state = dismissTitleLocationSuggestion(state, 'Lunch at Tamarind Tree', 'Tamarind Tree');
    // Same title (even with whitespace/casing differences) stays dismissed.
    expect(isTitleLocationDismissed(state, 'Lunch at Tamarind Tree', 'Tamarind Tree')).toBe(true);
    expect(isTitleLocationDismissed(state, '  lunch   at tamarind tree ', 'tamarind tree')).toBe(
      true,
    );

    // Changing the title to another place is not dismissed.
    expect(isTitleLocationDismissed(state, 'Dinner at Canlis', 'Canlis')).toBe(false);

    // Returning to the original title keeps it dismissed.
    expect(isTitleLocationDismissed(state, 'Lunch at Tamarind Tree', 'Tamarind Tree')).toBe(true);
  });
});

describe('location suggestion grouping and Contact street-only insertion', () => {
  it('groups Contacts first, then past Calendar events, then outside suggestions', () => {
    const items: CalendarLocationSuggestion[] = [
      {
        source: 'contact',
        value: '1036 S Jackson St, Seattle, WA 98104',
        label: '1036 S Jackson St, Seattle, WA 98104',
        subtitle: 'Mom · Home',
        contact_name: 'Mom',
        address_label: 'Home',
        contact_id: 'con_1',
      },
      {
        source: 'past_event',
        value: 'Victrola Coffee Roasters, 411 15th Ave E',
        label: 'Victrola Coffee Roasters, 411 15th Ave E',
      },
      {
        source: 'outside',
        value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
        label: 'Tamarind Tree',
        subtitle: '1036 S Jackson St, Seattle, WA 98104',
      },
    ];

    const groups = groupLocationSuggestions(items);
    expect(groups.map((g) => g.source)).toEqual(['contact', 'past_event', 'outside']);
    expect(groups.map((g) => g.heading)).toEqual([
      'Contacts',
      'Past events',
      'Outside suggestions',
    ]);
    expect(groups[0]!.items).toHaveLength(1);
    expect(groups[1]!.items).toHaveLength(1);
    expect(groups[2]!.items).toHaveLength(1);
  });

  it('inserts only clean formatted street address for Contacts without private contact name or label', () => {
    const contactHit: CalendarLocationSuggestion = {
      source: 'contact',
      value: '742 Evergreen Terrace, Springfield, IL 62704',
      label: '742 Evergreen Terrace, Springfield, IL 62704',
      subtitle: 'Mom (Private) · Home',
      contact_name: 'Mom (Private)',
      address_label: 'Home',
      contact_id: 'con_mom',
    };

    const inserted = resolveDirectSuggestionValue(contactHit);
    expect(inserted).toBe('742 Evergreen Terrace, Springfield, IL 62704');
    expect(inserted).not.toContain('Mom');
    expect(inserted).not.toContain('Home');

    // Dropdown context still displays the helpful Contact name and address label.
    expect(resolveSuggestionContextLabel(contactHit)).toBe('Mom (Private) · Home');

    // Fallback context formatting when subtitle is omitted on a contact suggestion.
    const noSubtitleContact: CalendarLocationSuggestion = {
      source: 'contact',
      value: '100 Main St, Seattle, WA',
      label: '100 Main St, Seattle, WA',
      contact_name: 'Alice Mercer',
      address_label: 'Work',
    };
    expect(resolveSuggestionContextLabel(noSubtitleContact)).toBe('Alice Mercer · Work');
    expect(resolveDirectSuggestionValue(noSubtitleContact)).toBe('100 Main St, Seattle, WA');
  });
});
