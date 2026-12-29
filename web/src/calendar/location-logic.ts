import type { CalendarLocationSuggestion } from './location-api';

export type LocationSuggestionSource = CalendarLocationSuggestion['source'];

export interface GroupedLocationSuggestions {
  source: LocationSuggestionSource;
  heading: string;
  items: { item: CalendarLocationSuggestion; flatIndex: number }[];
}

export interface LocationSessionTracker {
  current: () => string;
  onQueryChange: (query: string) => string;
  rotate: () => string;
}

/**
 * Generates an opaque ASCII session token (`[A-Za-z0-9_-]`, `<= 36` chars)
 * suitable for Google Places and Mapbox Search Box billed autocomplete sessions.
 */
export function generateLocationSessionToken(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `loc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

/**
 * Holds one session token steady across a typing session and rotates to a fresh
 * token whenever a suggestion is selected or the input is cleared after typing.
 */
export function createLocationSessionTracker(
  nextToken: () => string = generateLocationSessionToken,
): LocationSessionTracker {
  let token = nextToken();
  let hadNonEmptyQuery = false;

  return {
    current: () => token,
    onQueryChange(query: string) {
      const trimmed = query.trim();
      if (trimmed === '') {
        if (hadNonEmptyQuery) {
          token = nextToken();
          hadNonEmptyQuery = false;
        }
        return token;
      }
      hadNonEmptyQuery = true;
      return token;
    },
    rotate() {
      token = nextToken();
      hadNonEmptyQuery = false;
      return token;
    },
  };
}

function normalizePhrase(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export type TitleChipDismissalState = ReadonlySet<string>;

export function titleLocationDismissalKey(title: string, place: string): string {
  return `${normalizePhrase(title)}\0${normalizePhrase(place)}`;
}

export function createTitleChipDismissalState(
  initialKeys?: readonly string[],
): TitleChipDismissalState {
  return new Set<string>(initialKeys ?? []);
}

export function dismissTitleLocationSuggestion(
  state: TitleChipDismissalState,
  title: string,
  place: string,
): TitleChipDismissalState {
  const next = new Set(state);
  next.add(titleLocationDismissalKey(title, place));
  return next;
}

export function appendDismissedTitleLocationKey(
  keys: readonly string[] | undefined,
  key: string,
): string[] {
  if (!keys || keys.length === 0) return [key];
  if (keys.includes(key)) return [...keys];
  return [...keys, key];
}

export function mergeDismissedTitleLocationKeys(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] {
  const merged = new Set<string>();
  if (a) for (const k of a) merged.add(k);
  if (b) for (const k of b) merged.add(k);
  return [...merged];
}

export function isTitleLocationDismissed(
  state: TitleChipDismissalState | readonly string[],
  title: string,
  place: string,
): boolean {
  const key = titleLocationDismissalKey(title, place);
  return Array.isArray(state) ? state.includes(key) : (state as ReadonlySet<string>).has(key);
}

const SOURCE_ORDER: readonly LocationSuggestionSource[] = ['contact', 'past_event', 'outside'];

const SOURCE_HEADINGS: Record<LocationSuggestionSource, string> = {
  contact: 'Contacts',
  past_event: 'Past events',
  outside: 'Outside suggestions',
};

/**
 * Groups suggestions in canonical order (Contacts -> Past events -> Outside)
 * while tracking each option's flattened index for keyboard navigation.
 */
export function groupLocationSuggestions(
  items: readonly CalendarLocationSuggestion[],
): GroupedLocationSuggestions[] {
  const buckets = new Map<LocationSuggestionSource, CalendarLocationSuggestion[]>();
  for (const item of items) {
    const list = buckets.get(item.source);
    if (list) list.push(item);
    else buckets.set(item.source, [item]);
  }
  const groups: GroupedLocationSuggestions[] = [];
  let flatIndex = 0;
  for (const source of SOURCE_ORDER) {
    const list = buckets.get(source);
    if (!list || list.length === 0) continue;
    groups.push({
      source,
      heading: SOURCE_HEADINGS[source],
      items: list.map((item) => ({ item, flatIndex: flatIndex++ })),
    });
  }
  return groups;
}

/**
 * Returns the clean location string inserted into the event LOCATION field for
 * single-step selections. For Contact ADR suggestions, strictly returns
 * `item.value` (the clean formatted postal address) so private Contact names
 * and labels never leak into shared events.
 */
export function resolveDirectSuggestionValue(item: CalendarLocationSuggestion): string {
  return item.value;
}

/**
 * Returns dropdown-only secondary context for a suggestion row (Contact name
 * and address label for Contacts, or address/locality context for outside hits).
 */
export function resolveSuggestionContextLabel(
  item: CalendarLocationSuggestion,
): string | undefined {
  if (item.subtitle?.trim()) return item.subtitle.trim();
  if (item.source === 'contact') {
    const parts = [item.contact_name?.trim(), item.address_label?.trim()].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }
  return undefined;
}
