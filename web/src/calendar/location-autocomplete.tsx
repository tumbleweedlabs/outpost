import { Clock, Contact, Loader2, MapPin, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import {
  fetchCalendarLocationSuggestions,
  retrieveCalendarLocation,
  type CalendarLocationAttribution,
  type CalendarLocationRetrieveRequest,
  type CalendarLocationRetrieveResponse,
  type CalendarLocationSuggestion,
  type CalendarLocationSuggestionsResponse,
} from './location-api';
import {
  createLocationSessionTracker,
  generateLocationSessionToken,
  groupLocationSuggestions,
  resolveDirectSuggestionValue,
  resolveSuggestionContextLabel,
} from './location-logic';
import './location.css';

const DEFAULT_SUGGEST_DEBOUNCE_MS = 180;
const DEFAULT_SUGGEST_LIMIT = 10;

export interface LocationAutocompleteState {
  open: boolean;
  loading: boolean;
  retrieving: boolean;
  items: CalendarLocationSuggestion[];
  activeIndex: number;
  outsideEnabled: boolean;
  outsideRateLimited: boolean;
  providerAttribution: CalendarLocationAttribution | null;
}

export interface LocationAutocompleteController {
  getState: () => LocationAutocompleteState;
  subscribe: (listener: () => void) => () => void;
  openWithQuery: (query: string, calendarId?: string) => void;
  onInputChange: (query: string, calendarId?: string) => void;
  selectItem: (item: CalendarLocationSuggestion) => Promise<string | null>;
  moveHighlight: (delta: 1 | -1) => void;
  setActiveIndex: (index: number) => void;
  close: () => void;
  dispose: () => void;
}

export interface LocationAutocompleteHandle {
  focus: () => void;
  focusAndSuggest: (query: string) => void;
}

export function createLocationAutocompleteController(options?: {
  debounceMs?: number;
  limit?: number;
  generateToken?: () => string;
  suggest?: (
    params: { q: string; calendarId?: string; limit?: number; sessionToken?: string },
    signal?: AbortSignal,
  ) => Promise<CalendarLocationSuggestionsResponse>;
  retrieve?: (
    body: CalendarLocationRetrieveRequest,
    signal?: AbortSignal,
  ) => Promise<CalendarLocationRetrieveResponse>;
}): LocationAutocompleteController {
  const debounceMs = options?.debounceMs ?? DEFAULT_SUGGEST_DEBOUNCE_MS;
  const limit = options?.limit ?? DEFAULT_SUGGEST_LIMIT;
  const suggestFn = options?.suggest ?? fetchCalendarLocationSuggestions;
  const retrieveFn = options?.retrieve ?? retrieveCalendarLocation;
  const session = createLocationSessionTracker(options?.generateToken ?? generateLocationSessionToken);

  let state: LocationAutocompleteState = {
    open: false,
    loading: false,
    retrieving: false,
    items: [],
    activeIndex: -1,
    outsideEnabled: false,
    outsideRateLimited: false,
    providerAttribution: null,
  };

  let requestSeq = 0;
  let retrieveSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let suggestAbort: AbortController | null = null;
  let retrieveAbort: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const patchState = (patch: Partial<LocationAutocompleteState>) => {
    state = { ...state, ...patch };
    emit();
  };

  const cancelSuggest = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (suggestAbort) {
      suggestAbort.abort();
      suggestAbort = null;
    }
    requestSeq += 1;
  };

  const cancelRetrieve = () => {
    if (retrieveAbort) {
      retrieveAbort.abort();
      retrieveAbort = null;
    }
    retrieveSeq += 1;
  };

  const runSuggest = (query: string, calendarId?: string) => {
    const seq = requestSeq;
    const abort = new AbortController();
    suggestAbort = abort;
    const sessionToken = session.current();
    patchState({ loading: true });

    void suggestFn(
      {
        q: query,
        calendarId,
        limit,
        sessionToken,
      },
      abort.signal,
    )
      .then((res) => {
        if (seq !== requestSeq || abort.signal.aborted) return;
        const nextItems = groupLocationSuggestions(res.items ?? []).flatMap((group) =>
          group.items.map((entry) => entry.item),
        );
        const outsideEnabled = Boolean(res.outside_enabled);
        const providerAttribution =
          outsideEnabled && res.provider_attribution?.label
            ? res.provider_attribution
            : null;
        patchState({
          loading: false,
          items: nextItems,
          activeIndex: -1,
          open: nextItems.length > 0,
          outsideEnabled,
          outsideRateLimited: Boolean(res.outside_rate_limited),
          providerAttribution,
        });
      })
      .catch(() => {
        if (seq !== requestSeq || abort.signal.aborted) return;
        patchState({
          loading: false,
        });
      });
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openWithQuery(query, calendarId) {
      cancelRetrieve();
      cancelSuggest();
      session.onQueryChange(query);
      if (state.retrieving) {
        patchState({ retrieving: false });
      }
      runSuggest(query, calendarId);
    },
    onInputChange(query, calendarId) {
      cancelRetrieve();
      cancelSuggest();
      session.onQueryChange(query);
      if (state.retrieving) {
        patchState({ retrieving: false });
      }
      timer = setTimeout(() => {
        timer = null;
        runSuggest(query, calendarId);
      }, debounceMs);
    },
    async selectItem(item) {
      cancelSuggest();
      cancelRetrieve();

      if (!item.retrieve) {
        const value = resolveDirectSuggestionValue(item);
        session.rotate();
        patchState({
          open: false,
          loading: false,
          retrieving: false,
          activeIndex: -1,
        });
        return value;
      }

      const seq = retrieveSeq;
      const abort = new AbortController();
      retrieveAbort = abort;
      const tokenToEcho = item.retrieve.session_token || session.current();
      patchState({
        open: true,
        loading: false,
        retrieving: true,
        activeIndex: -1,
      });

      try {
        const resolved = await retrieveFn(
          {
            provider: item.retrieve.provider,
            place_id: item.retrieve.place_id,
            session_token: tokenToEcho,
          },
          abort.signal,
        );
        if (seq !== retrieveSeq || abort.signal.aborted) {
          return null;
        }
        session.rotate();
        patchState({
          open: false,
          retrieving: false,
          activeIndex: -1,
        });
        return resolved.value?.trim() || resolveDirectSuggestionValue(item) || item.label;
      } catch {
        if (seq !== retrieveSeq || abort.signal.aborted) {
          return null;
        }
        session.rotate();
        patchState({
          open: false,
          retrieving: false,
          activeIndex: -1,
        });
        return resolveDirectSuggestionValue(item) || item.label;
      }
    },
    moveHighlight(delta) {
      const count = state.items.length;
      if (count === 0) return;
      const current = state.activeIndex;
      let next: number;
      if (current < 0) {
        next = delta > 0 ? 0 : count - 1;
      } else {
        next = (current + delta + count) % count;
      }
      patchState({ open: true, activeIndex: next });
    },
    setActiveIndex(index) {
      if (index === state.activeIndex) return;
      patchState({ activeIndex: index });
    },
    close() {
      cancelRetrieve();
      cancelSuggest();
      if (!state.open && !state.loading && !state.retrieving && state.activeIndex === -1) return;
      patchState({
        open: false,
        loading: false,
        retrieving: false,
        activeIndex: -1,
      });
    },
    dispose() {
      cancelRetrieve();
      cancelSuggest();
      listeners.clear();
    },
  };
}

function SuggestionIcon({ source }: { source: CalendarLocationSuggestion['source'] }) {
  if (source === 'contact') {
    return <Contact size={14} strokeWidth={1.75} className="calendar-location-option-icon" aria-hidden="true" />;
  }
  if (source === 'past_event') {
    return <Clock size={14} strokeWidth={1.75} className="calendar-location-option-icon" aria-hidden="true" />;
  }
  return <MapPin size={14} strokeWidth={1.75} className="calendar-location-option-icon" aria-hidden="true" />;
}

export function LocationAutocompleteDropdown({
  listboxId,
  items,
  activeIndex,
  retrieving,
  outsideEnabled,
  providerAttribution,
  onHighlight,
  onSelect,
}: {
  listboxId: string;
  items: readonly CalendarLocationSuggestion[];
  activeIndex: number;
  retrieving: boolean;
  outsideEnabled: boolean;
  providerAttribution: CalendarLocationAttribution | null;
  onHighlight: (index: number) => void;
  onSelect: (item: CalendarLocationSuggestion) => void;
}) {
  const groups = groupLocationSuggestions(items);
  const showAttribution = outsideEnabled && Boolean(providerAttribution?.label);

  return (
    <div
      className="calendar-location-dropdown"
      data-testid="calendar-location-dropdown"
      aria-busy={retrieving || undefined}
    >
      {retrieving ? (
        <div className="calendar-location-status" role="status" data-testid="calendar-location-retrieving">
          Looking up address…
        </div>
      ) : (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Location suggestions"
          className="calendar-location-listbox"
        >
          {groups.map((group) => {
            const headingId = `${listboxId}-group-${group.source}`;
            return (
              <div
                key={group.source}
                role="group"
                aria-labelledby={headingId}
                className="calendar-location-group"
                data-source={group.source}
              >
                <div id={headingId} className="calendar-location-group-heading">
                  {group.heading}
                </div>
                {group.items.map(({ item, flatIndex }) => {
                  const highlighted = flatIndex === activeIndex;
                  const contextLabel = resolveSuggestionContextLabel(item);
                  const primaryLabel = item.label || item.value;
                  return (
                    <div
                      key={`${item.source}-${flatIndex}-${item.value}-${item.retrieve?.place_id ?? ''}`}
                      id={`${listboxId}-opt-${flatIndex}`}
                      role="option"
                      aria-selected={highlighted}
                      data-highlighted={highlighted ? '' : undefined}
                      data-source={item.source}
                      data-testid={`calendar-location-option-${item.source}`}
                      className="calendar-location-option"
                      onPointerDown={(event) => {
                        event.preventDefault();
                      }}
                      onMouseEnter={() => onHighlight(flatIndex)}
                      onClick={() => onSelect(item)}
                    >
                      <SuggestionIcon source={item.source} />
                      <span className="calendar-location-option-text">
                        <span className="calendar-location-option-label">
                          <bdi>{primaryLabel}</bdi>
                        </span>
                        {contextLabel && (
                          <span className="calendar-location-option-sub">
                            <bdi>{contextLabel}</bdi>
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      {showAttribution && providerAttribution && (
        <div
          className="calendar-location-attribution"
          data-testid="calendar-location-attribution"
          data-provider={providerAttribution.provider}
        >
          <span>{providerAttribution.label}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Smart Location input with accessible combobox/listbox suggestions:
 * - Local Contacts ADR addresses (showing Contact name/label context while
 *   inserting ONLY clean formatted street address) and past Calendar events first.
 * - Optional outside results when enabled by Admin + User, with client session
 *   token + two-step retrieve for Google Places / Mapbox and subtle attribution footer.
 * - Renders suggestions in a top-layer `popover="manual"` so popovers and dialogs
 *   never clip the dropdown or mistake option clicks for outside click-aways.
 */
export function LocationAutocomplete({
  ref,
  id: explicitId,
  label = 'Location',
  hideLabel = false,
  placeholder = 'Add location',
  value,
  calendarId,
  disabled = false,
  compact = false,
  testID = 'calendar-location-input',
  onChange,
}: {
  ref?: Ref<LocationAutocompleteHandle>;
  id?: string;
  label?: string;
  hideLabel?: boolean;
  placeholder?: string;
  value: string;
  calendarId?: string;
  disabled?: boolean;
  compact?: boolean;
  testID?: string;
  onChange: (nextValue: string) => void;
}) {
  const generatedId = useId();
  const inputId = explicitId ?? generatedId;
  const listboxId = `${inputId}-listbox`;
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerInPopoverRef = useRef(false);
  const skipNextFocusOpenRef = useRef(false);
  const controllerRef = useRef<LocationAutocompleteController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createLocationAutocompleteController();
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
    if (disabled) controller.close();
  }, [controller, disabled]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        inputRef.current?.focus();
      },
      focusAndSuggest(query: string) {
        skipNextFocusOpenRef.current = true;
        inputRef.current?.focus();
        queueMicrotask(() => {
          skipNextFocusOpenRef.current = false;
        });
        if (!disabled) {
          controller.openWithQuery(query, calendarId);
        }
      },
    }),
    [calendarId, controller, disabled],
  );

  const state = controller.getState();
  const showDropdown = !disabled && state.open && (state.items.length > 0 || state.retrieving);
  const activeOptionId =
    showDropdown && state.activeIndex >= 0 && state.activeIndex < state.items.length
      ? `${listboxId}-opt-${state.activeIndex}`
      : undefined;

  const positionPopover = useCallback(() => {
    const input = inputRef.current;
    const popup = popoverRef.current;
    if (!input || !popup) return;
    const rect = input.getBoundingClientRect();
    const gap = 4;
    const pad = 8;
    const maxHeight = 240;
    const spaceBelow = window.innerHeight - rect.bottom - gap - pad;
    const spaceAbove = rect.top - gap - pad;
    const flipAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const availableHeight = Math.max(96, Math.min(maxHeight, Math.floor(flipAbove ? spaceAbove : spaceBelow)));
    const width = Math.min(Math.max(Math.round(rect.width), 220), Math.max(180, window.innerWidth - pad * 2));
    const left = Math.max(pad, Math.min(Math.round(rect.left), window.innerWidth - pad - width));
    popup.style.setProperty('--location-popover-max-height', `${availableHeight}px`);
    popup.style.left = `${left}px`;
    popup.style.right = 'auto';
    popup.style.inlineSize = `${width}px`;
    if (flipAbove) {
      popup.style.insetBlockStart = 'auto';
      popup.style.insetBlockEnd = `${Math.max(pad, Math.round(window.innerHeight - rect.top + gap))}px`;
    } else {
      popup.style.insetBlockStart = `${Math.max(pad, Math.round(rect.bottom + gap))}px`;
      popup.style.insetBlockEnd = 'auto';
    }
  }, []);

  useLayoutEffect(() => {
    const popup = popoverRef.current;
    if (!popup || typeof popup.showPopover !== 'function') return;
    if (showDropdown) {
      positionPopover();
      if (!popup.matches(':popover-open')) popup.showPopover();
    } else if (popup.matches(':popover-open')) {
      popup.hidePopover();
    }
  }, [positionPopover, showDropdown, state.items.length, state.retrieving]);

  useEffect(() => {
    if (!showDropdown) return undefined;
    const onMove = () => positionPopover();
    const onOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (fieldRef.current?.contains(target) || popoverRef.current?.contains(target))) {
        return;
      }
      pointerInPopoverRef.current = false;
      controller.close();
    };
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('pointerdown', onOutsidePointerDown, true);
    };
  }, [controller, positionPopover, showDropdown]);

  // Keep the highlighted option scrolled into view on keyboard navigation.
  useEffect(() => {
    if (!activeOptionId) return;
    const el = document.getElementById(activeOptionId);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeOptionId]);

  const handleSelect = useCallback(
    async (item: CalendarLocationSuggestion) => {
      const resolved = await controller.selectItem(item);
      if (resolved !== null) {
        onChange(resolved);
      }
    },
    [controller, onChange],
  );

  return (
    <div
      ref={fieldRef}
      className="calendar-location-field"
      data-compact={compact ? '' : undefined}
      onBlur={(event) => {
        if (pointerInPopoverRef.current) return;
        const nextFocus = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (nextFocus && (fieldRef.current?.contains(nextFocus) || popoverRef.current?.contains(nextFocus))) {
          return;
        }
        controller.close();
      }}
    >
      <label htmlFor={inputId} className={hideLabel ? 'sr-only' : undefined}>
        {label}
      </label>
      <div className="calendar-location-input-wrap">
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showDropdown}
          aria-controls={showDropdown ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          data-testid={testID}
          onFocus={() => {
            if (disabled || skipNextFocusOpenRef.current) return;
            controller.openWithQuery(value, calendarId);
          }}
          onChange={(event) => {
            const next = event.currentTarget.value;
            onChange(next);
            controller.onInputChange(next, calendarId);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              if (!showDropdown && state.items.length === 0) {
                controller.openWithQuery(value, calendarId);
              } else {
                controller.moveHighlight(1);
              }
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              if (!showDropdown && state.items.length === 0) {
                controller.openWithQuery(value, calendarId);
              } else {
                controller.moveHighlight(-1);
              }
              return;
            }
            if (event.key === 'Enter' && showDropdown && state.activeIndex >= 0) {
              const target = state.items[state.activeIndex];
              if (target) {
                event.preventDefault();
                void handleSelect(target);
              }
              return;
            }
            if (event.key === 'Escape' && showDropdown) {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopPropagation();
              controller.close();
              return;
            }
            if (event.key === 'Tab' && showDropdown) {
              controller.close();
            }
          }}
        />
        {state.retrieving ? (
          <span className="calendar-location-input-icon" aria-hidden="true">
            <Loader2 size={14} className="animate-spin" />
          </span>
        ) : value !== '' && !disabled ? (
          <button
            type="button"
            className="calendar-location-clear"
            aria-label="Clear address"
            data-testid={`${testID}-clear`}
            onClick={() => {
              onChange('');
              skipNextFocusOpenRef.current = true;
              inputRef.current?.focus();
              queueMicrotask(() => {
                skipNextFocusOpenRef.current = false;
              });
              controller.openWithQuery('', calendarId);
            }}
          >
            <X size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        ) : (
          <span className="calendar-location-input-icon" aria-hidden="true">
            <MapPin size={14} strokeWidth={1.75} />
          </span>
        )}
      </div>

      <div
        ref={popoverRef}
        popover="manual"
        className="calendar-location-popover"
        onPointerDown={() => {
          pointerInPopoverRef.current = true;
          const release = () => {
            pointerInPopoverRef.current = false;
          };
          window.addEventListener('pointerup', release, { once: true });
          window.addEventListener('pointercancel', release, { once: true });
        }}
      >
        {showDropdown && (
          <LocationAutocompleteDropdown
            listboxId={listboxId}
            items={state.items}
            activeIndex={state.activeIndex}
            retrieving={state.retrieving}
            outsideEnabled={state.outsideEnabled}
            providerAttribution={state.providerAttribution}
            onHighlight={(idx) => controller.setActiveIndex(idx)}
            onSelect={(item) => void handleSelect(item)}
          />
        )}
      </div>
    </div>
  );
}
