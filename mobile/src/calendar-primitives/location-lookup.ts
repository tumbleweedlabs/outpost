import {
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type CalendarLocationAttribution = components['schemas']['CalendarLocationAttribution'];
export type CalendarLocationRetrieve = components['schemas']['CalendarLocationRetrieve'];
export type CalendarLocationRetrieveRequest =
  components['schemas']['CalendarLocationRetrieveRequest'];
export type CalendarLocationRetrieveResponse =
  components['schemas']['CalendarLocationRetrieveResponse'];
export type CalendarLocationSuggestion = components['schemas']['CalendarLocationSuggestion'];
export type CalendarLocationSuggestionsResponse =
  components['schemas']['CalendarLocationSuggestionsResponse'];
export type CalendarTitleLocationResponse = components['schemas']['CalendarTitleLocationResponse'];

export type CalendarLocationSource = CalendarLocationSuggestion['source'];

export interface LocationSuggestionGroup {
  readonly source: CalendarLocationSource;
  readonly heading: string;
  readonly items: readonly CalendarLocationSuggestion[];
}

/** Valid ASCII session token format accepted by two-step outside location providers (`<= 36` chars). */
export const LOCATION_SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{1,36}$/;

/** Default debounce delay (ms) before querying `/api/v1/calendar/locations/from-title`. */
export const DEFAULT_TITLE_LOCATION_DEBOUNCE_MS = 250;

/** Default debounce delay (ms) before querying `/api/v1/calendar/locations/suggestions` while typing. */
export const DEFAULT_LOCATION_SUGGESTIONS_DEBOUNCE_MS = 180;

/**
 * Generates an ASCII UUIDv4 session token (`[A-Za-z0-9_-]`, 36 chars) held steady
 * across a single autocomplete typing session and rotated on pick, clear, or cancel.
 */
export function newLocationSessionToken(): string {
  return newIdempotencyKey();
}

/**
 * Normalizes an event title into a stable key for tracking dismissed
 * Location-from-title suggestions across Quick-create <-> Full Editor transitions.
 */
export function normalizeLocationTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Formats dropdown-only Contact context (Contact name & vCard ADR label such as
 * `"Mom · Home"`). Never inserted into the event `LOCATION` field — selection
 * strictly inserts `item.value` (the clean formatted street address).
 */
export function formatContactLocationContext(item: CalendarLocationSuggestion): string | null {
  if (item.source !== 'contact') {
    return item.subtitle?.trim() || null;
  }
  const subtitle = item.subtitle?.trim();
  if (subtitle) {
    return subtitle;
  }
  const parts = [item.contact_name?.trim(), item.address_label?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Groups location suggestions in strict privacy-first order:
 * 1. Local Contacts (`contact`)
 * 2. Local past Calendar events (`past_event`)
 * 3. Optional outside provider hits (`outside`)
 */
export function groupLocationSuggestions(
  items: readonly CalendarLocationSuggestion[],
): readonly LocationSuggestionGroup[] {
  const contacts: CalendarLocationSuggestion[] = [];
  const pastEvents: CalendarLocationSuggestion[] = [];
  const outside: CalendarLocationSuggestion[] = [];

  for (const item of items) {
    if (item.source === 'contact') {
      contacts.push(item);
    } else if (item.source === 'past_event') {
      pastEvents.push(item);
    } else {
      outside.push(item);
    }
  }

  const groups: LocationSuggestionGroup[] = [];
  if (contacts.length > 0) {
    groups.push({ source: 'contact', heading: 'Contacts', items: contacts });
  }
  if (pastEvents.length > 0) {
    groups.push({ source: 'past_event', heading: 'Past events', items: pastEvents });
  }
  if (outside.length > 0) {
    groups.push({ source: 'outside', heading: 'Places', items: outside });
  }
  return groups;
}

/**
 * Calls `GET /api/v1/calendar/locations/from-title` (deterministic Instance-only
 * place extractor; zero external calls).
 */
export async function fetchCalendarTitleLocation(
  apiClient: OutpostApiClient,
  options: {
    readonly title: string;
    readonly calendarId?: string;
    readonly signal?: AbortSignal;
  },
): Promise<CalendarTitleLocationResponse> {
  const result = await apiClient.GET('/api/v1/calendar/locations/from-title', {
    signal: options.signal,
    params: {
      query: {
        title: options.title,
        ...(options.calendarId ? { calendar_id: options.calendarId } : {}),
      },
    },
  });
  return requireData(result);
}

/**
 * Calls `GET /api/v1/calendar/locations/suggestions` for local Contacts ADR, past
 * Calendar event locations, and optional Admin/User-enabled outside suggestions.
 */
export async function fetchCalendarLocationSuggestions(
  apiClient: OutpostApiClient,
  options: {
    readonly query: string;
    readonly calendarId?: string;
    readonly limit?: number;
    readonly sessionToken?: string;
    readonly signal?: AbortSignal;
  },
): Promise<CalendarLocationSuggestionsResponse> {
  const result = await apiClient.GET('/api/v1/calendar/locations/suggestions', {
    signal: options.signal,
    params: {
      query: {
        q: options.query,
        ...(options.calendarId ? { calendar_id: options.calendarId } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
        ...(options.sessionToken ? { session_token: options.sessionToken } : {}),
      },
    },
  });
  return requireData(result);
}

/**
 * Calls `POST /api/v1/calendar/locations/retrieve` to resolve a two-step outside
 * suggestion (`google_places` or `mapbox`) into a clean formatted address.
 */
export async function retrieveCalendarLocation(
  apiClient: OutpostApiClient,
  body: CalendarLocationRetrieveRequest,
  options?: { readonly signal?: AbortSignal },
): Promise<CalendarLocationRetrieveResponse> {
  const result = await apiClient.POST('/api/v1/calendar/locations/retrieve', {
    body,
    signal: options?.signal,
  });
  return requireData(result);
}

export interface UseCalendarTitleLocationOptions {
  /** True only when `calendar_location_suggestions` is supported, online, and `apiClient` is ready. */
  readonly enabled: boolean;
  readonly title: string;
  readonly location: string;
  readonly calendarId?: string;
  readonly apiClient?: OutpostApiClient | null;
  /** Optional seeded title (e.g. from Mail "Add to calendar") paired with `seededSuggestion` or `suppressSeededTitle`. */
  readonly seededTitle?: string;
  /** Optional subject-inferred place suggestion returned by the server for `seededTitle`. */
  readonly seededSuggestion?: string;
  /** When true, withholds automatic `/from-title` lookup while `title` still matches `seededTitle`. */
  readonly suppressSeededTitle?: boolean;
  /** Normalized title keys already dismissed in this editing session (persisted across Quick <-> Full). */
  readonly dismissedTitleKeys?: readonly string[];
  /** Callback to persist a newly dismissed normalized title key. */
  readonly onDismissTitleKey?: (titleKey: string) => void;
  readonly debounceMs?: number;
}

export interface UseCalendarTitleLocationResult {
  readonly suggestedLocation: string | null;
  readonly dismiss: () => void;
  readonly clear: () => void;
}

/**
 * Debounced Location-from-title hook shared by Mobile Calendar Quick-create and
 * Full Event Editor:
 * - Queries `GET /api/v1/calendar/locations/from-title` ONLY when `enabled`,
 *   `location` is empty, `title` is non-empty, and `title` has not been dismissed.
 * - Immediately clears any stale chip when `title` changes or `location` becomes non-empty.
 * - Drops out-of-order responses and clears cleanly on error.
 */
export function useCalendarTitleLocation({
  enabled,
  title,
  location,
  calendarId,
  apiClient,
  seededTitle,
  seededSuggestion,
  suppressSeededTitle = false,
  dismissedTitleKeys,
  onDismissTitleKey,
  debounceMs = DEFAULT_TITLE_LOCATION_DEBOUNCE_MS,
}: UseCalendarTitleLocationOptions): UseCalendarTitleLocationResult {
  const [localDismissedKeys, setLocalDismissedKeys] = useState<readonly string[]>([]);
  const [resolved, setResolved] = useState<{
    readonly titleKey: string;
    readonly place: string;
  } | null>(null);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const trimmedTitle = title.trim();
  const titleKey = normalizeLocationTitleKey(title);
  const seededTitleKey = seededTitle ? normalizeLocationTitleKey(seededTitle) : '';
  const trimmedSeededSuggestion = seededSuggestion?.trim() ?? '';
  const matchesSeededTitle = Boolean(seededTitleKey && titleKey === seededTitleKey);
  const hasSeededPlace = matchesSeededTitle && trimmedSeededSuggestion.length > 0;
  const isSeededSuppressed = matchesSeededTitle && !hasSeededPlace && suppressSeededTitle;
  const hasLocation = location.trim().length > 0;

  const isDismissed = useMemo(() => {
    if (!titleKey) return false;
    if (dismissedTitleKeys?.includes(titleKey)) return true;
    return localDismissedKeys.includes(titleKey);
  }, [dismissedTitleKeys, localDismissedKeys, titleKey]);

  const canShowChip = Boolean(enabled && !hasLocation && trimmedTitle.length > 0 && !isDismissed);
  const canQuery = Boolean(
    canShowChip && apiClient && !hasSeededPlace && !isSeededSuppressed,
  );

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;

    if (!canQuery || !apiClient) {
      return;
    }

    const seq = requestSeqRef.current;
    const targetTitle = trimmedTitle;
    const targetKey = titleKey;

    const timer = setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      void fetchCalendarTitleLocation(apiClient, {
        title: targetTitle,
        calendarId: calendarId || undefined,
        signal: controller.signal,
      })
        .then((res) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          const place = res.matched ? res.location?.trim() : '';
          if (place) {
            setResolved({ titleKey: targetKey, place });
          } else {
            setResolved((prev) => (prev?.titleKey === targetKey ? null : prev));
          }
        })
        .catch(() => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          setResolved((prev) => (prev?.titleKey === targetKey ? null : prev));
        });
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [apiClient, calendarId, canQuery, debounceMs, titleKey, trimmedTitle]);

  const dismiss = useCallback(() => {
    if (titleKey) {
      if (onDismissTitleKey) {
        onDismissTitleKey(titleKey);
      } else {
        setLocalDismissedKeys((prev) => (prev.includes(titleKey) ? prev : [...prev, titleKey]));
      }
    }
    setResolved(null);
  }, [onDismissTitleKey, titleKey]);

  const clear = useCallback(() => {
    setResolved(null);
  }, []);

  // Immediately hide stale chips whenever title changes, location is populated,
  // feature is disabled, or the current title was dismissed.
  const suggestedLocation = !canShowChip
    ? null
    : hasSeededPlace
      ? trimmedSeededSuggestion
      : isSeededSuppressed
        ? null
        : canQuery && resolved && resolved.titleKey === titleKey
          ? resolved.place
          : null;

  return {
    suggestedLocation,
    dismiss,
    clear,
  };
}
