import { MapPin, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { extractCalendarTitleLocation, type CalendarTitleLocationResponse } from './location-api';
import {
  createTitleChipDismissalState,
  dismissTitleLocationSuggestion,
  isTitleLocationDismissed,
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
}

export interface TitleLocationState {
  suggestion: string | null;
}

export interface TitleLocationController {
  getState: () => TitleLocationState;
  subscribe: (listener: () => void) => () => void;
  sync: (input: TitleLocationSyncInput) => void;
  accept: () => string | null;
  dismiss: () => void;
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

  let state: TitleLocationState = { suggestion: null };
  let dismissed: TitleChipDismissalState = createTitleChipDismissalState();
  let currentTitle = '';
  let lastFetchedKey = '';
  let requestSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setSuggestion = (next: string | null) => {
    if (state.suggestion === next) return;
    state = { suggestion: next };
    emit();
  };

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
      currentTitle = trimmedTitle;

      // Never suggest or fetch when Location already has text, or when title is empty.
      if (trimmedLocation !== '' || trimmedTitle === '') {
        cancelInFlight();
        lastFetchedKey = '';
        setSuggestion(null);
        return;
      }

      // Mail -> "Add to calendar" subject-inferred suggestion shows immediately
      // while the title still matches the seeded subject.
      const seededTitle = input.seededTitle ? normalizeTitle(input.seededTitle) : '';
      const seededPlace = input.seededSuggestion?.trim() ?? '';
      if (seededPlace !== '' && seededTitle !== '' && trimmedTitle === seededTitle) {
        cancelInFlight();
        lastFetchedKey = `seed:${trimmedTitle}`;
        if (isTitleLocationDismissed(dismissed, trimmedTitle, seededPlace)) {
          setSuggestion(null);
        } else {
          setSuggestion(seededPlace);
        }
        return;
      }

      const fetchKey = `${input.calendarId ?? ''}\0${trimmedTitle}`;
      if (fetchKey === lastFetchedKey) {
        if (state.suggestion && isTitleLocationDismissed(dismissed, trimmedTitle, state.suggestion)) {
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
            if (seq !== requestSeq || controller.signal.aborted) return;
            const place = res.matched ? res.location?.trim() ?? '' : '';
            if (place === '' || isTitleLocationDismissed(dismissed, trimmedTitle, place)) {
              setSuggestion(null);
              return;
            }
            setSuggestion(place);
          })
          .catch(() => {
            if (seq !== requestSeq || controller.signal.aborted) return;
            setSuggestion(null);
          });
      }, debounceMs);
    },
    accept() {
      const place = state.suggestion;
      if (!place) return null;
      cancelInFlight();
      setSuggestion(null);
      return place;
    },
    dismiss() {
      const place = state.suggestion;
      if (!place) return;
      dismissed = dismissTitleLocationSuggestion(dismissed, currentTitle, place);
      cancelInFlight();
      setSuggestion(null);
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
  disabled = false,
  onAccept,
}: {
  title: string;
  location: string;
  calendarId?: string;
  seededTitle?: string;
  seededSuggestion?: string;
  disabled?: boolean;
  onAccept: (place: string) => void;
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
    controller.sync({ title, location, calendarId, seededTitle, seededSuggestion });
  }, [controller, title, location, calendarId, seededTitle, seededSuggestion]);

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
      onDismiss={() => controller.dismiss()}
    />
  );
}
