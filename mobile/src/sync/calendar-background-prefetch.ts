import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import {
  calendarEventOverlapsRange,
  filterOccurrencesForRange,
} from '../calendar-primitives/projection';
import { CALENDAR_QUERY_KEYS } from '../calendar-primitives/query-keys';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
} from '../calendar-primitives/types';
import { isValidCivilDate } from '../calendar-primitives/wall-clock';
import type { AppTooOldDetails } from '../core/contracts';
import type { MobileAppStores } from '../core/runtime/app-stores';
import {
  CALENDAR_PREFETCH_FUTURE_DAYS,
  CALENDAR_PREFETCH_PAST_DAYS,
  CALENDAR_SHORT_BUDGET_FUTURE_DAYS,
  CALENDAR_SHORT_BUDGET_PAST_DAYS,
  resolveCalendarPrefetchRange,
  type CalendarBackgroundPrefetchResult,
  type CalendarPrefetchBudget,
  type CalendarPrefetchRange,
  type CalendarPrefetchStepEvent,
  type CalendarReminderPushWarmStatus,
  type DiskFullGuard,
  type WarmCalendarReminderPushResult,
} from '../stores';

export {
  CALENDAR_PREFETCH_FUTURE_DAYS,
  CALENDAR_PREFETCH_PAST_DAYS,
  CALENDAR_SHORT_BUDGET_FUTURE_DAYS,
  CALENDAR_SHORT_BUDGET_PAST_DAYS,
  resolveCalendarPrefetchRange,
  type CalendarBackgroundPrefetchResult,
  type CalendarPrefetchBudget,
  type CalendarPrefetchRange,
};
export type PushCalendarReminderPrefetchStatus = CalendarReminderPushWarmStatus;
export type PushCalendarReminderPrefetchResult = WarmCalendarReminderPushResult;

function resolveTimezoneHint(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string | null | undefined {
  if (explicitTimezone && explicitTimezone.trim()) {
    return explicitTimezone;
  }
  return queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    CALENDAR_QUERY_KEYS.preferences,
  )?.calendar_timezone;
}

/**
 * Bridges incremental `stores.calendar` prefetch/push-warm step completions into
 * `QueryClient` (patching all overlapping cached occurrence and birthday
 * windows with true `incomplete` status) and persists compact launch snapshots
 * immediately after each step so an OS background wake expiry never loses
 * partial progress.
 */
function createCalendarPrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
): ((step: CalendarPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }
  const occurrenceIdentityKey = (
    event: Pick<CalendarEventResource, 'id' | 'recurrence_id'>,
  ): string => `${event.id}\u0000${(event.recurrence_id ?? '').trim()}`;

  const patchPartiallyCoveredQuery = async <T>(key: QueryKey, next: T): Promise<void> => {
    const prior = queryClient.getQueryState(key);
    queryClient.setQueryData<T>(key, next, { updatedAt: prior?.dataUpdatedAt });
    if (prior?.isInvalidated) {
      await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
    }
  };

  return async (step) => {
    switch (step.kind) {
      case 'calendars':
        queryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, step.calendars);
        await onPersistQueryKey?.(CALENDAR_QUERY_KEYS.calendars);
        return;

      case 'eventDetail':
        queryClient.setQueryData(
          CALENDAR_QUERY_KEYS.eventDetail(step.eventId, step.requestedRecurrenceId),
          step.document,
        );
        if (step.document.id && step.document.id !== step.eventId) {
          queryClient.setQueryData(
            CALENDAR_QUERY_KEYS.eventDetail(step.document.id, step.requestedRecurrenceId),
            step.document,
          );
        }
        return;

      case 'occurrences': {
        const cachedQueries = queryClient.getQueriesData<CalendarOccurrencesRangeResult>({
          queryKey: CALENDAR_QUERY_KEYS.occurrencesRoot,
        });
        const stepIdentityKeys = new Set(step.items.map(occurrenceIdentityKey));
        for (const [key, existing] of cachedQueries) {
          if (!Array.isArray(key) || key.length < 5) {
            continue;
          }
          const qStart = typeof key[2] === 'string' ? key[2] : '';
          const qEnd = typeof key[3] === 'string' ? key[3] : '';
          const qTz = typeof key[4] === 'string' ? key[4] : step.timezone;
          if (
            !isValidCivilDate(qStart) ||
            !isValidCivilDate(qEnd) ||
            qStart >= qEnd ||
            qEnd <= step.rangeStart ||
            qStart >= step.rangeEnd
          ) {
            continue;
          }
          const fullyCovered = qStart >= step.rangeStart && qEnd <= step.rangeEnd;
          if (!fullyCovered && existing === undefined) {
            continue;
          }
          if (fullyCovered && !step.incomplete) {
            const filtered = filterOccurrencesForRange(step.items, qStart, qEnd, qTz);
            queryClient.setQueryData<CalendarOccurrencesRangeResult>(key, {
              items: filtered,
              incomplete: false,
            });
          } else {
            const retained = step.incomplete
              ? (existing?.items ?? []).filter(
                  (event) => !stepIdentityKeys.has(occurrenceIdentityKey(event)),
                )
              : (existing?.items ?? []).filter(
                  (event) =>
                    !stepIdentityKeys.has(occurrenceIdentityKey(event)) &&
                    !calendarEventOverlapsRange(
                      event,
                      step.rangeStart,
                      step.rangeEnd,
                      step.timezone,
                    ),
                );
            const merged = filterOccurrencesForRange(
              [...step.items, ...retained],
              qStart,
              qEnd,
              qTz,
            );
            await patchPartiallyCoveredQuery<CalendarOccurrencesRangeResult>(key, {
              items: merged,
              incomplete: Boolean(existing?.incomplete) || step.incomplete,
            });
          }
          await onPersistQueryKey?.(key);
        }
        return;
      }

      case 'birthdays': {
        const cachedBirthdays = queryClient.getQueriesData<readonly BirthdayOccurrence[]>({
          queryKey: CALENDAR_QUERY_KEYS.birthdaysRoot,
        });
        for (const [key, existing] of cachedBirthdays) {
          if (!Array.isArray(key) || key.length < 3) {
            continue;
          }
          const qFrom = typeof key[1] === 'string' ? key[1] : '';
          const qTo = typeof key[2] === 'string' ? key[2] : '';
          if (
            !isValidCivilDate(qFrom) ||
            !isValidCivilDate(qTo) ||
            qFrom > qTo ||
            qTo < step.from ||
            qFrom > step.to
          ) {
            continue;
          }
          const fullyCovered = qFrom >= step.from && qTo <= step.to;
          if (!fullyCovered && existing === undefined) {
            continue;
          }
          const stepMatches = step.items.filter((item) => item.date >= qFrom && item.date <= qTo);
          if (fullyCovered) {
            queryClient.setQueryData<readonly BirthdayOccurrence[]>(key, stepMatches);
          } else {
            const next = [
              ...(existing ?? []).filter(
                (item) =>
                  item.date >= qFrom &&
                  item.date <= qTo &&
                  (item.date < step.from || item.date > step.to),
              ),
              ...stepMatches,
            ];
            await patchPartiallyCoveredQuery<readonly BirthdayOccurrence[]>(key, next);
          }
          await onPersistQueryKey?.(key);
        }
        return;
      }
    }
  };
}

export interface RunCalendarBackgroundPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'calendar'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly budget?: CalendarPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  /** Optional changed event IDs from foreground delta catch-up to refresh directly. */
  readonly targetEventIds?: readonly string[];
}

export interface RunPushCalendarReminderPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'calendar'>;
  readonly reference: string;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

/**
 * Thin snapshot-bridge adapter delegating Calendar background prefetch to
 * `stores.calendar.prefetchBackground`, bridging typed `onStep` events into
 * `QueryClient` + `onPersistQueryKey` incrementally, and surfacing fatal
 * `unauthorized` / `app_too_old` / `stale_generation` outcomes in `failedSteps`.
 */
export async function runCalendarBackgroundPrefetch(
  options: RunCalendarBackgroundPrefetchOptions,
): Promise<CalendarBackgroundPrefetchResult> {
  const res = await options.stores.calendar.prefetchBackground({
    capabilities: options.capabilities,
    timezone: resolveTimezoneHint(options.queryClient, options.timezone),
    budget: options.budget,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    targetEventIds: options.targetEventIds,
    onAppTooOld: options.onAppTooOld,
    onStep: createCalendarPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
  const statusFailureStep =
    res.status === 'unauthorized' ||
    res.status === 'app_too_old' ||
    res.status === 'stale_generation'
      ? `calendar:${res.status}`
      : null;
  if (statusFailureStep && !res.failedSteps.includes(statusFailureStep)) {
    return {
      ...res,
      failedSteps: [...res.failedSteps, statusFailureStep],
    };
  }
  return res;
}

/**
 * Thin snapshot-bridge adapter delegating Calendar reminder (`calendar_reminder`)
 * visible-push warming to `stores.calendar.warmReminderPush` and persisting each
 * completed step's snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export function runPushCalendarReminderPrefetch(
  options: RunPushCalendarReminderPrefetchOptions,
): Promise<PushCalendarReminderPrefetchResult> {
  return options.stores.calendar.warmReminderPush({
    reference: options.reference,
    capabilities: options.capabilities,
    timezone: resolveTimezoneHint(options.queryClient, options.timezone),
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    onAppTooOld: options.onAppTooOld,
    onStep: createCalendarPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
}
