import { MapPin, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { extractCalendarTitleLocation, type CalendarTitleLocationResponse } from './location-api';
import {
  createTitleChipDismissalState,
  dismissTitleLocationSuggestion,
  isTitleLocationDismissed,
  titleLocationDismissalKey,
  type TitleChipDismissalState,
} from './location-logic';
import './location.css';

const DEFAULT_DEBOUNCE_MS = 220;

export interface TitleLocationSyncInput {
  title: string;
  location: string;
  calendarId?: string;
  seededTitle?: string;
  seededSuggestion?: string;
  /** Draft-persisted dismissed `(title, place)` keys carried across editor transitions. */
  dismissedKeys?: readonly string[];
}

export interface TitleLocationState {
  suggestion: string | null;
  suggestionTitle: string | null;
}

export interface TitleLocationController {
  getState: () => TitleLocationState;
  subscribe: (listener: () => void) => () => void;
  sync: (input: TitleLocationSyncInput) => void;
  accept: () => string | null;
  dismiss: () => string | null;
  dispose: () => void;
}

function normalizeTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function createTitleLocationController(options?: {
  debounceMs?: number;
  extract?: (
    params: { title: string; calendarId?: string },
    signal?: AbortSignal,
  ) => Promise<CalendarTitleLocationResponse>;
}): TitleLocationController {
  const debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const extract = options?.extract ?? extractCalendarTitleLocation;

  let state: TitleLocationState = { suggestion: null, suggestionTitle: null };
  let localDismissed: TitleChipDismissalState = createTitleChipDismissalState();
  let externalDismissed: TitleChipDismissalState = createTitleChipDismissalState();
  let currentTitle = '';
  let lastFetchedKey = '';
  let requestSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setSuggestion = (next: string | null, forTitle: string | null = null) => {
    if (state.suggestion === next && state.suggestionTitle === forTitle) return;
    state = { suggestion: next, suggestionTitle: next ? forTitle : null };
    emit();
  };

  const isDismissed = (title: string, place: string): boolean =>
    isTitleLocationDismissed(localDismissed, title, place) ||
    isTitleLocationDismissed(externalDismissed, title, place);

  const cancelInFlight = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    requestSeq += 1;
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sync(input) {
      const trimmedLocation = input.location.trim();
      const trimmedTitle = normalizeTitle(input.title);
      const titleChanged = trimmedTitle !== currentTitle;
      currentTitle = trimmedTitle;
      externalDismissed = createTitleChipDismissalState(input.dismissedKeys);

      // Never suggest or fetch when Location already has text, or when title is empty.
      if (trimmedLocation !== '' || trimmedTitle === '') {
        cancelInFlight();
        lastFetchedKey = '';
        setSuggestion(null);
        return;
      }

      // Immediately clear any stale chip from an earlier title so accepting or
      // dismissing during debounce never applies or records against the wrong title.
      if (titleChanged && state.suggestionTitle !== trimmedTitle) {
        setSuggestion(null);
      }

      // Mail -> "Add to calendar" subject-inferred suggestion shows immediately
      // while the title still matches the seeded subject.
      const seededTitle = input.seededTitle ? normalizeTitle(input.seededTitle) : '';
      const seededPlace = input.seededSuggestion?.trim() ?? '';
      if (seededPlace !== '' && seededTitle !== '' && trimmedTitle === seededTitle) {
        cancelInFlight();
        lastFetchedKey = `seed:${trimmedTitle}`;
        if (isDismissed(trimmedTitle, seededPlace)) {
          setSuggestion(null);
        } else {
          setSuggestion(seededPlace, trimmedTitle);
        }
        return;
      }

      const fetchKey = `${input.calendarId ?? ''}\0${trimmedTitle}`;
      if (fetchKey === lastFetchedKey) {
        if (state.suggestion && isDismissed(trimmedTitle, state.suggestion)) {
          setSuggestion(null);
        }
        return;
      }

      cancelInFlight();
      lastFetchedKey = fetchKey;
      const seq = requestSeq;

      timer = setTimeout(() => {
        timer = null;
        const controller = new AbortController();
        abortController = controller;
        void extract({ title: trimmedTitle, calendarId: input.calendarId }, controller.signal)
          .then((res) => {
            if (seq !== requestSeq || controller.signal.aborted || trimmedTitle !== currentTitle)
              return;
            const place = res.matched ? (res.location?.trim() ?? '') : '';
            if (place === '' || isDismissed(trimmedTitle, place)) {
              setSuggestion(null);
              return;
            }
            setSuggestion(place, trimmedTitle);
          })
          .catch(() => {
            if (seq !== requestSeq || controller.signal.aborted) return;
            setSuggestion(null);
          });
      }, debounceMs);
    },
    accept() {
      const { suggestion: place, suggestionTitle } = state;
      if (!place || suggestionTitle !== currentTitle) return null;
      cancelInFlight();
      setSuggestion(null);
      return place;
    },
    dismiss() {
      const { suggestion: place, suggestionTitle } = state;
      if (!place || !suggestionTitle || suggestionTitle !== currentTitle) return null;
      localDismissed = dismissTitleLocationSuggestion(localDismissed, suggestionTitle, place);
      const key = titleLocationDismissalKey(suggestionTitle, place);
      cancelInFlight();
      setSuggestion(null);
      return key;
    },
    dispose() {
      cancelInFlight();
      lastFetchedKey = '';
      listeners.clear();
    },
  };
}

export function TitleLocationChipView({
  place,
  disabled = false,
  onAccept,
  onDismiss,
}: {
  place: string;
  disabled?: boolean;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      className="calendar-title-location-chip"
      role="group"
      aria-label={`Suggested place: ${place}`}
      data-testid="calendar-title-location-chip"
    >
      <button
        type="button"
        className="calendar-title-location-accept"
        disabled={disabled}
        data-testid="calendar-title-location-accept"
        onClick={onAccept}
      >
        <MapPin size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="calendar-title-location-accept-text">
          Use &quot;{place}&quot; as location?
        </span>
      </button>
      <button
        type="button"
        className="calendar-title-location-dismiss"
        disabled={disabled}
        aria-label={`Dismiss suggestion ${place}`}
        data-testid="calendar-title-location-dismiss"
        onClick={onDismiss}
      >
        <X size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Debounced opt-in chip suggesting a place extracted from the event title (or
 * seeded from Mail -> "Add to calendar" subject fallback) whenever Location is empty.
 */
export function TitleLocationChip({
  title,
  location,
  calendarId,
  seededTitle,
  seededSuggestion,
  dismissedKeys,
  disabled = false,
  onAccept,
  onDismissKey,
  onAfterDismiss,
}: {
  title: string;
  location: string;
  calendarId?: string;
  seededTitle?: string;
  seededSuggestion?: string;
  dismissedKeys?: readonly string[];
  disabled?: boolean;
  onAccept: (place: string) => void;
  onDismissKey?: (key: string) => void;
  /** Called after dismissing so focus can move cleanly back to the title input. */
  onAfterDismiss?: () => void;
}) {
  const controllerRef = useRef<TitleLocationController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createTitleLocationController();
  }
  const controller = controllerRef.current;
  const [, setVersion] = useState(0);

  useEffect(() => {
    const unsub = controller.subscribe(() => setVersion((v) => v + 1));
    return () => {
      unsub();
      controller.dispose();
    };
  }, [controller]);

  useEffect(() => {
    controller.sync({ title, location, calendarId, seededTitle, seededSuggestion, dismissedKeys });
  }, [controller, title, location, calendarId, seededTitle, seededSuggestion, dismissedKeys]);

  const place = controller.getState().suggestion;
  if (!place || location.trim() !== '') return null;

  return (
    <TitleLocationChipView
      place={place}
      disabled={disabled}
      onAccept={() => {
        const accepted = controller.accept();
        if (accepted) onAccept(accepted);
      }}
      onDismiss={() => {
        const key = controller.dismiss();
        if (key) onDismissKey?.(key);
        onAfterDismiss?.();
      }}
    />
  );
}
