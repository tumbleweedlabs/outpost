import type { OutpostApiClient } from '@outpost/api-client';
import { Clock, Globe, MapPin, User, X } from 'lucide-react-native';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  supportsCalendarLocationSuggestions,
  type CapabilitySource,
} from '@/auth/capabilities';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  DEFAULT_LOCATION_SUGGESTIONS_DEBOUNCE_MS,
  fetchCalendarLocationSuggestions,
  formatContactLocationContext,
  groupLocationSuggestions,
  newLocationSessionToken,
  retrieveCalendarLocation,
  type CalendarLocationAttribution,
  type CalendarLocationSuggestion,
} from './location-lookup';

export interface LocationAutoOpenQuery {
  readonly id: number;
  readonly query: string;
}

export interface LocationAutocompleteHandle {
  focus: () => void;
}

export interface LocationAutocompleteProps {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder?: string;
  readonly calendarId?: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly capabilities?: CapabilitySource;
  readonly isOffline?: boolean;
  /**
   * When updated with a new `id`, immediately queries `/api/v1/calendar/locations/suggestions`
   * for `query` and opens the dropdown (used when accepting a Location-from-title chip).
   */
  readonly autoOpenQuery?: LocationAutoOpenQuery | null;
  readonly debounceMs?: number;
  readonly limit?: number;
  readonly compact?: boolean;
  readonly showLeadingIcon?: boolean;
  readonly showClearButton?: boolean;
  readonly clearButtonTestID?: string;
  readonly clearButtonAccessibilityLabel?: string;
  readonly containerTestID?: string;
  readonly testID?: string;
  readonly dropdownTestID?: string;
  readonly accessibilityLabel?: string;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
}

/**
 * Shared Smart Location autocomplete input & dropdown for Mobile Calendar
 * Quick-create and Full Event Editor (Spec #1426 / #1442):
 * - Capability-gated on `calendar_location_suggestions`: degrades cleanly to a
 *   plain Location `TextInput` with zero network calls on older Instances or offline.
 * - Privacy rule: focusing a pre-filled non-empty Location never queries; only
 *   active typing, accepting a title chip, or focusing an empty field (local-only `q=""`)
 *   queries `/api/v1/calendar/locations/suggestions`.
 * - Holds one ASCII UUIDv4 `session_token` across a typing session and passes it
 *   to `POST /api/v1/calendar/locations/retrieve` on two-step outside picks,
 *   rotating to a fresh UUID after selection, input clear, or cancelled retrieve.
 * - Two-step pick resilience: immediately applies the item's display fallback on
 *   tap so saving before retrieve resolves never loses the picked place, then
 *   upgrades to `Name, Street Address` once retrieve completes (unless edited).
 * - Groups local Contacts ADR first (showing Contact name & address label while
 *   inserting ONLY `item.value`), then past Calendar events, then optional outside hits.
 * - Displays subtle `provider_attribution.label` footer strictly when outside
 *   lookup is active (`outside_enabled === true`).
 * - Honors `effectiveSurface` (`'phone' | 'flat'`) and Light/Dark theme tokens.
 */
export const LocationAutocomplete = forwardRef<
  LocationAutocompleteHandle,
  LocationAutocompleteProps
>(function LocationAutocomplete(
  {
    value,
    onChangeText,
    placeholder = 'Add location',
    calendarId,
    apiClient,
    capabilities,
    isOffline = false,
    autoOpenQuery = null,
    debounceMs = DEFAULT_LOCATION_SUGGESTIONS_DEBOUNCE_MS,
    limit = 10,
    compact = false,
    showLeadingIcon = false,
    showClearButton = false,
    clearButtonTestID,
    clearButtonAccessibilityLabel = 'Clear location',
    containerTestID,
    testID = 'calendar-location-input',
    dropdownTestID,
    accessibilityLabel = 'Location',
    onFocus,
    onBlur,
  },
  ref,
) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const smartEnabled = Boolean(
    supportsCalendarLocationSuggestions(capabilities) && !isOffline && apiClient,
  );

  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<readonly CalendarLocationSuggestion[]>([]);
  const [outsideEnabled, setOutsideEnabled] = useState(false);
  const [providerAttribution, setProviderAttribution] =
    useState<CalendarLocationAttribution | null>(null);
  const [prevSmartEnabled, setPrevSmartEnabled] = useState(smartEnabled);

  if (smartEnabled !== prevSmartEnabled) {
    setPrevSmartEnabled(smartEnabled);
    if (!smartEnabled) {
      setItems([]);
      setOutsideEnabled(false);
      setProviderAttribution(null);
      setOpen(false);
    }
  }

  const inputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const sessionTokenRef = useRef<string>(newLocationSessionToken());
  const focusedRef = useRef(false);
  const activeInteractionRef = useRef(false);
  const selectingRowRef = useRef(false);
  const suggestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suggestSeqRef = useRef(0);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const retrieveSeqRef = useRef(0);
  const retrieveAbortRef = useRef<AbortController | null>(null);
  const retrieveInFlightRef = useRef(false);
  const lastAutoOpenIdRef = useRef<number | null>(null);
  const onChangeTextRef = useRef(onChangeText);
  useEffect(() => {
    onChangeTextRef.current = onChangeText;
  }, [onChangeText]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        inputRef.current?.focus();
      },
    }),
    [],
  );

  const rotateSessionToken = useCallback(() => {
    sessionTokenRef.current = newLocationSessionToken();
  }, []);

  const cancelPendingSuggestions = useCallback(() => {
    if (suggestTimerRef.current !== null) {
      clearTimeout(suggestTimerRef.current);
      suggestTimerRef.current = null;
    }
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    suggestSeqRef.current += 1;
  }, []);

  const cancelInFlightRetrieve = useCallback(
    (rotateIfCancelled: boolean) => {
      const wasInFlight = retrieveInFlightRef.current;
      retrieveInFlightRef.current = false;
      retrieveAbortRef.current?.abort();
      retrieveAbortRef.current = null;
      retrieveSeqRef.current += 1;
      if (wasInFlight && rotateIfCancelled) {
        rotateSessionToken();
      }
    },
    [rotateSessionToken],
  );

  const clearResults = useCallback(() => {
    setItems([]);
    setOutsideEnabled(false);
    setProviderAttribution(null);
    setOpen(false);
  }, []);

  const runSuggestionsQuery = useCallback(
    (queryText: string) => {
      if (!smartEnabled || !apiClient) {
        return;
      }
      cancelPendingSuggestions();
      const seq = suggestSeqRef.current;
      const controller = new AbortController();
      suggestAbortRef.current = controller;
      const token = sessionTokenRef.current;

      void fetchCalendarLocationSuggestions(apiClient, {
        query: queryText,
        calendarId: calendarId || undefined,
        limit,
        sessionToken: token,
        signal: controller.signal,
      })
        .then((res) => {
          if (
            suggestSeqRef.current !== seq ||
            controller.signal.aborted ||
            !activeInteractionRef.current
          ) {
            return;
          }
          const nextItems = res.items ?? [];
          setItems(nextItems);
          setOutsideEnabled(Boolean(res.outside_enabled));
          setProviderAttribution(res.outside_enabled ? (res.provider_attribution ?? null) : null);
          setOpen(nextItems.length > 0);
        })
        .catch(() => {
          if (suggestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          clearResults();
        });
    },
    [apiClient, calendarId, cancelPendingSuggestions, clearResults, limit, smartEnabled],
  );

  // Tear down timers and active requests when capability turns off, goes offline, or unmounts.
  useEffect(() => {
    if (!smartEnabled) {
      cancelPendingSuggestions();
      cancelInFlightRetrieve(false);
    }
  }, [cancelInFlightRetrieve, cancelPendingSuggestions, smartEnabled]);

  useEffect(() => {
    return () => {
      cancelPendingSuggestions();
      cancelInFlightRetrieve(false);
    };
  }, [cancelInFlightRetrieve, cancelPendingSuggestions]);

  // Immediately query & open suggestions when a Location-from-title chip is accepted.
  useEffect(() => {
    if (!autoOpenQuery || !smartEnabled) {
      return;
    }
    if (lastAutoOpenIdRef.current === autoOpenQuery.id) {
      return;
    }
    lastAutoOpenIdRef.current = autoOpenQuery.id;
    activeInteractionRef.current = true;
    cancelInFlightRetrieve(true);
    runSuggestionsQuery(autoOpenQuery.query);
  }, [autoOpenQuery, cancelInFlightRetrieve, runSuggestionsQuery, smartEnabled]);

  const handleFocus = useCallback(() => {
    focusedRef.current = true;
    activeInteractionRef.current = true;
    onFocus?.();
    if (!smartEnabled) {
      return;
    }
    // Privacy rule: NEVER query on simple focus when Location is already non-empty.
    if (value.trim().length > 0) {
      return;
    }
    runSuggestionsQuery('');
  }, [onFocus, runSuggestionsQuery, smartEnabled, value]);

  const handleBlur = useCallback(() => {
    focusedRef.current = false;
    onBlur?.();
    // If a suggestion row press is currently in progress, let onPress complete before closing.
    if (selectingRowRef.current) {
      return;
    }
    activeInteractionRef.current = false;
    // Cancel pending debounced/in-flight suggestion fetches and close dropdown,
    // while keeping any in-flight two-step /retrieve alive so the field still upgrades cleanly.
    cancelPendingSuggestions();
    setOpen(false);
  }, [cancelPendingSuggestions, onBlur]);

  const handleChangeText = useCallback(
    (next: string) => {
      activeInteractionRef.current = true;
      onChangeText(next);
      cancelInFlightRetrieve(true);

      if (!smartEnabled) {
        return;
      }

      cancelPendingSuggestions();

      if (next.trim().length === 0) {
        // Rotate session token when input is cleared.
        rotateSessionToken();
        if (focusedRef.current) {
          runSuggestionsQuery('');
        } else {
          clearResults();
        }
        return;
      }

      suggestTimerRef.current = setTimeout(() => {
        suggestTimerRef.current = null;
        if (!activeInteractionRef.current) {
          return;
        }
        runSuggestionsQuery(next);
      }, debounceMs);
    },
    [
      cancelInFlightRetrieve,
      cancelPendingSuggestions,
      clearResults,
      debounceMs,
      onChangeText,
      rotateSessionToken,
      runSuggestionsQuery,
      smartEnabled,
    ],
  );

  const handleClear = useCallback(() => {
    cancelPendingSuggestions();
    cancelInFlightRetrieve(false);
    rotateSessionToken();
    onChangeText('');
    if (smartEnabled && focusedRef.current) {
      activeInteractionRef.current = true;
      runSuggestionsQuery('');
    } else {
      clearResults();
    }
  }, [
    cancelInFlightRetrieve,
    cancelPendingSuggestions,
    clearResults,
    onChangeText,
    rotateSessionToken,
    runSuggestionsQuery,
    smartEnabled,
  ]);

  const handleSelectSuggestion = useCallback(
    (item: CalendarLocationSuggestion) => {
      cancelPendingSuggestions();
      cancelInFlightRetrieve(false);
      activeInteractionRef.current = focusedRef.current;
      setOpen(false);
      setItems([]);

      // Contacts MUST insert ONLY item.value (clean formatted street address, never private name/label).
      // Outside two-step items apply display fallback immediately so saving before retrieve resolves never loses the pick.
      const immediateValue =
        item.source === 'contact'
          ? item.value
          : item.value.trim().length > 0
            ? item.value
            : item.label;

      onChangeText(immediateValue);

      const activeToken = item.retrieve?.session_token?.trim() || sessionTokenRef.current;
      // Rotate session token immediately so subsequent typing sessions never reuse a billed token.
      rotateSessionToken();

      if (item.retrieve && smartEnabled && apiClient) {
        const seq = retrieveSeqRef.current + 1;
        retrieveSeqRef.current = seq;
        const controller = new AbortController();
        retrieveAbortRef.current = controller;
        retrieveInFlightRef.current = true;

        void retrieveCalendarLocation(
          apiClient,
          {
            provider: item.retrieve.provider,
            place_id: item.retrieve.place_id,
            ...(activeToken ? { session_token: activeToken } : {}),
          },
          { signal: controller.signal },
        )
          .then((retrieved) => {
            if (retrieveSeqRef.current !== seq || controller.signal.aborted) {
              return;
            }
            retrieveInFlightRef.current = false;
            const nextValue = retrieved.value?.trim();
            if (nextValue) {
              onChangeTextRef.current(nextValue);
            }
          })
          .catch(() => {
            if (retrieveSeqRef.current === seq) {
              retrieveInFlightRef.current = false;
            }
          });
      }
    },
    [
      apiClient,
      cancelInFlightRetrieve,
      cancelPendingSuggestions,
      onChangeText,
      rotateSessionToken,
      smartEnabled,
    ],
  );

  const groupedItems = useMemo(() => groupLocationSuggestions(items), [items]);
  const resolvedDropdownTestID = dropdownTestID ?? `${testID}-dropdown`;
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const showDropdown = smartEnabled && open && items.length > 0;
  const showAttribution =
    outsideEnabled && Boolean(providerAttribution?.label && providerAttribution.label.trim());

  const inputElement = (
    <TextInput
      ref={inputRef}
      testID={testID}
      value={value}
      onChangeText={handleChangeText}
      onFocus={handleFocus}
      onBlur={handleBlur}
      placeholder={placeholder}
      placeholderTextColor={colors.textMuted}
      accessibilityLabel={accessibilityLabel}
      style={[
        compact ? typography.secondary : typography.body,
        showLeadingIcon || showClearButton ? styles.embeddedInput : styles.standaloneInput,
        !(showLeadingIcon || showClearButton) && {
          color: colors.textPrimary,
          backgroundColor: colors.bgCanvas,
          borderColor: colors.borderStrong,
          borderRadius: controlRadius,
        },
        (showLeadingIcon || showClearButton) && {
          color: colors.textPrimary,
        },
      ]}
    />
  );

  let flatIndex = 0;

  return (
    <View testID={containerTestID} style={styles.root}>
      {showLeadingIcon || showClearButton ? (
        <View
          style={[
            styles.inputShell,
            compact && styles.inputShellCompact,
            {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: controlRadius,
            },
          ]}
        >
          {showLeadingIcon ? (
            <MapPin size={14} color={colors.textSecondary} strokeWidth={1.9} />
          ) : null}
          {inputElement}
          {showClearButton && value.trim().length > 0 ? (
            <Pressable
              testID={clearButtonTestID ?? `${testID}-clear`}
              onPress={handleClear}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={clearButtonAccessibilityLabel}
              style={styles.clearBtn}
            >
              <X size={14} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
      ) : (
        inputElement
      )}

      {showDropdown ? (
        <View
          testID={resolvedDropdownTestID}
          style={[
            styles.dropdown,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: controlRadius,
            },
          ]}
        >
          {groupedItems.map((group, groupIdx) => (
            <View
              key={group.source}
              testID={`${testID}-group-${group.source}`}
              style={
                groupIdx > 0
                  ? {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: colors.borderHairline,
                    }
                  : undefined
              }
            >
              <Text
                style={[
                  typography.micro,
                  styles.groupHeading,
                  { color: colors.textMuted },
                ]}
              >
                {group.heading}
              </Text>
              {group.items.map((item, itemIdx) => {
                const currentIndex = flatIndex++;
                const subtitle = formatContactLocationContext(item);
                const primaryText = item.label?.trim() || item.value;
                return (
                  <Pressable
                    key={`${item.source}:${item.contact_id ?? ''}:${item.retrieve?.place_id ?? ''}:${primaryText}:${itemIdx}`}
                    testID={`${testID}-item-${currentIndex}`}
                    onPressIn={() => {
                      selectingRowRef.current = true;
                    }}
                    onPressOut={() => {
                      queueMicrotask(() => {
                        if (selectingRowRef.current) {
                          selectingRowRef.current = false;
                          if (!focusedRef.current) {
                            activeInteractionRef.current = false;
                            cancelPendingSuggestions();
                            setOpen(false);
                          }
                        }
                      });
                    }}
                    onPress={() => {
                      selectingRowRef.current = false;
                      handleSelectSuggestion(item);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={
                      subtitle ? `${primaryText}, ${subtitle}` : primaryText
                    }
                    style={({ pressed }) => [
                      styles.itemRow,
                      itemIdx < group.items.length - 1 && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: colors.borderHairline,
                      },
                      pressed && { backgroundColor: colors.bgHover },
                    ]}
                  >
                    <View style={styles.itemIcon}>
                      {item.source === 'contact' ? (
                        <User size={14} color={colors.textSecondary} strokeWidth={1.9} />
                      ) : item.source === 'past_event' ? (
                        <Clock size={14} color={colors.textSecondary} strokeWidth={1.9} />
                      ) : (
                        <Globe size={14} color={colors.textSecondary} strokeWidth={1.9} />
                      )}
                    </View>
                    <View style={styles.itemCopy}>
                      <Text
                        numberOfLines={1}
                        style={[
                          typography.secondary,
                          styles.itemPrimary,
                          { color: colors.textPrimary },
                        ]}
                      >
                        {primaryText}
                      </Text>
                      {subtitle ? (
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.textMuted }]}
                        >
                          {subtitle}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ))}

          {showAttribution ? (
            <View
              style={[
                styles.attributionRow,
                {
                  borderTopColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text
                testID={`${testID}-attribution`}
                style={[typography.micro, { color: colors.textMuted }]}
              >
                {providerAttribution?.label}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 6,
  },
  standaloneInput: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
  },
  inputShell: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingLeft: 10,
    paddingRight: 2,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inputShellCompact: {
    minHeight: designChromeMetrics.touchTargetMin,
  },
  embeddedInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 6,
  },
  clearBtn: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dropdown: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  groupHeading: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 4,
    fontWeight: '600',
  },
  itemRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  itemIcon: {
    width: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  itemCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  itemPrimary: {
    fontWeight: '500',
  },
  attributionRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 6,
    alignItems: 'flex-end',
  },
});
