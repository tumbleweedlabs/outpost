import type { OutpostApiClient } from '@outpost/api-client';
import { isAPIError, requireData } from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import { supportsCalendarOccurrenceBatch, type CapabilitySource } from '../auth/capabilities';
import { fetchCalendars } from '../calendar-primitives/calendars';
import {
  calendarEventOverlapsRange,
  filterOccurrencesForRange,
} from '../calendar-primitives/projection';
import { CALENDAR_QUERY_KEYS } from '../calendar-primitives/query-keys';
import {
  getDeviceTimeZone,
  resolveTimeZone,
  wallClockToInstant,
} from '../calendar-primitives/timezone';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
  CalendarResource,
} from '../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../calendar-primitives/wall-clock';
import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import type { MobileAppStores } from '../core/runtime/app-stores';
import { resolvePushTargetFields } from '../navigation/link-router';
import {
  fetchBirthdayOccurrencesRange,
  fetchCalendarEventDetail,
  readCachedCalendarsFromDb,
  toCalendarCachedOccurrenceInput,
  writeCachedCalendarsToDb,
} from '../screens/calendar/calendar-cache';
import {
  createDiskFullGuard,
  deleteCachedCalendarEvent,
  deleteCachedCalendarEventsByCalendar,
  deleteCachedCalendarOccurrencesByCalendar,
  deleteCachedCalendarOccurrencesByEvent,
  isDiskFullError,
  pruneStaleCachedCalendarEvent,
  runWithDiskFullGuard,
  sweepStaleCachedCalendarOccurrencesInRange,
  upsertCachedCalendarOccurrences,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { upsertCalendarOccurrences } from '../storage/search-index';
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
} from '../stores';
import type { SyncChangeItem } from './types';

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

/** Max days per legacy `/api/v1/calendar/occurrences` request (API limit is 93). */
const CALENDAR_PREFETCH_CHUNK_DAYS = 90;
/** Max days per batched `/api/v1/calendar/occurrences` request (`calendar_occurrence_batch`). */
const CALENDAR_BATCHED_PREFETCH_CHUNK_DAYS = 370;
const CALENDAR_BATCHED_PREFETCH_LIMIT = 1000;

let calendarRunGenerationCounter = 0;

function nextCalendarRunGeneration(nowIso: string): string {
  calendarRunGenerationCounter += 1;
  return `cal:${nowIso}#${calendarRunGenerationCounter}`;
}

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
 * Bridges incremental `stores.calendar` prefetch step completions into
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
          if (fullyCovered) {
            const filtered = filterOccurrencesForRange(step.items, qStart, qEnd, qTz);
            queryClient.setQueryData<CalendarOccurrencesRangeResult>(key, {
              items: filtered,
              incomplete: step.incomplete,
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

// Temporary legacy helper retained solely for `runPushCalendarReminderPrefetch`
// until Ticket #1719 migrates `runPushCalendarReminderPrefetch` onto
// `stores.calendar.warmReminderPush` and deletes this block alongside
// `reconcileCalendarBulkCacheForSyncChanges`.
function resolveLegacyCalendarPrefetchTimezone(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  const prefs = queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    CALENDAR_QUERY_KEYS.preferences,
  );
  return resolveTimeZone(prefs?.calendar_timezone ?? getDeviceTimeZone());
}

function buildChunks(
  start: string,
  end: string,
  maxChunkDays: number = CALENDAR_PREFETCH_CHUNK_DAYS,
): readonly { readonly start: string; readonly end: string }[] {
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return [];
  }
  const chunks: { readonly start: string; readonly end: string }[] = [];
  let cursor = start;
  while (cursor < end) {
    const candidateEnd = addCivilDays(cursor, maxChunkDays);
    const chunkEnd = candidateEnd && candidateEnd < end ? candidateEnd : end;
    chunks.push({ start: cursor, end: chunkEnd });
    if (chunkEnd === end) {
      break;
    }
    cursor = chunkEnd;
  }
  return chunks;
}

function safeWallClockToInstantMs(wall: string, timezone: string, fallbackMs: number): number {
  try {
    const ms = wallClockToInstant(wall, timezone);
    return Number.isFinite(ms) ? ms : fallbackMs;
  } catch {
    return fallbackMs;
  }
}

function resolveOuterSweepBoundsMs(
  start: string,
  end: string,
  timezone: string,
): { readonly rangeStartMs: number; readonly rangeEndMs: number } {
  const utcStartMs = Date.parse(`${start}T00:00:00.000Z`);
  const utcEndMs = Date.parse(`${end}T00:00:00.000Z`);
  const zonedStartMs = safeWallClockToInstantMs(`${start}T00:00:00`, timezone, utcStartMs);
  const zonedEndMs = safeWallClockToInstantMs(`${end}T00:00:00`, timezone, utcEndMs);
  const rangeStartMs = Math.max(utcStartMs, zonedStartMs);
  const rangeEndMs = Math.min(utcEndMs, zonedEndMs);
  return rangeEndMs > rangeStartMs
    ? { rangeStartMs, rangeEndMs }
    : { rangeStartMs: utcStartMs, rangeEndMs: utcEndMs };
}

async function fetchOccurrencesChunk(
  apiClient: OutpostApiClient,
  chunk: { readonly start: string; readonly end: string },
  timezone: string,
  signal: AbortSignal | undefined,
  useBatched: boolean,
): Promise<{ readonly items: CalendarEventResource[]; readonly incomplete: boolean }> {
  const seen = new Set<string>();
  const items: CalendarEventResource[] = [];
  let incomplete = false;
  let after: string | undefined;

  do {
    const result = await apiClient.GET('/api/v1/calendar/occurrences', {
      signal,
      params: {
        query: {
          start: chunk.start,
          end: chunk.end,
          timezone,
          ...(useBatched ? { limit: CALENDAR_BATCHED_PREFETCH_LIMIT } : {}),
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(result);
    incomplete ||= Boolean(page.incomplete);
    for (const item of page.items ?? []) {
      const dedupeKey = `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        items.push(item);
      }
    }
    after = page.next_cursor ?? undefined;
  } while (after && !signal?.aborted);

  return { items, incomplete };
}

async function runLegacyShortCalendarPrefetchForPush(options: {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}): Promise<{
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    capabilities,
    signal,
    isForeground,
    onPersistQueryKey,
  } = options;
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || Boolean(isForeground?.());
  const useBatched = supportsCalendarOccurrenceBatch(capabilities);
  const chunkDays = useBatched
    ? CALENDAR_BATCHED_PREFETCH_CHUNK_DAYS
    : CALENDAR_PREFETCH_CHUNK_DAYS;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const timezone = resolveLegacyCalendarPrefetchTimezone(queryClient, options.timezone);
  const range = resolveCalendarPrefetchRange(nowMs, timezone, 'short');

  const failedSteps: string[] = [];
  let calendarsCount = 0;
  let occurrencesCached = 0;

  const makeResult = (stoppedOnDiskFull: boolean) => ({
    calendarsCount,
    occurrencesCached,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (shouldStop()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const calendarNameById = new Map<string, string>();
  let calendars: readonly CalendarResource[] = [];

  try {
    calendars = await fetchCalendars(apiClient, { signal });
    if (shouldStop()) {
      return makeResult(diskFullGuard.isDiskFull());
    }
    calendarsCount = calendars.length;
    for (const cal of calendars) {
      calendarNameById.set(cal.id, cal.name);
    }
    const saved = await writeCachedCalendarsToDb(cacheStore, calendars, {
      diskFullGuard,
      now: nowIso,
    });
    if (!saved) {
      return makeResult(true);
    }
    if (queryClient && !shouldStop()) {
      queryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, calendars);
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() =>
          onPersistQueryKey(CALENDAR_QUERY_KEYS.calendars),
        );
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!shouldStop()) {
      failedSteps.push('calendars');
    }
  }

  const runGeneration = nextCalendarRunGeneration(nowIso);
  const collected: CalendarEventResource[] = [];
  const chunks = buildChunks(range.start, range.end, chunkDays);
  let completedAllChunks = true;
  let anyIncomplete = false;

  for (const chunk of chunks) {
    if (shouldStop()) {
      completedAllChunks = false;
      break;
    }
    try {
      const chunkRes = await fetchOccurrencesChunk(apiClient, chunk, timezone, signal, useBatched);
      if (shouldStop()) {
        completedAllChunks = false;
        break;
      }
      anyIncomplete ||= chunkRes.incomplete;
      const mapped = chunkRes.items.map((item) => toCalendarCachedOccurrenceInput(item, timezone));
      const writeRes = await upsertCachedCalendarOccurrences(cacheStore, mapped, {
        priority: 'background',
        diskFullGuard,
        now: nowIso,
        syncGeneration: runGeneration,
      });
      if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
        occurrencesCached += writeRes.writtenCount;
        return makeResult(true);
      }
      occurrencesCached += writeRes.writtenCount;
      collected.push(...chunkRes.items);

      if (chunkRes.items.length > 0) {
        const ftsRes = await diskFullGuard.run(() =>
          upsertCalendarOccurrences(cacheStore, chunkRes.items, { calendarNameById }),
        );
        if (!ftsRes.ok) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      completedAllChunks = false;
      if (!signal?.aborted) {
        failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
      }
    }
  }

  if (completedAllChunks && !anyIncomplete && !shouldStop()) {
    const { rangeStartMs, rangeEndMs } = resolveOuterSweepBoundsMs(
      range.start,
      range.end,
      timezone,
    );
    const sweepRes = await sweepStaleCachedCalendarOccurrencesInRange(cacheStore, {
      rangeStartMs,
      rangeEndMs,
      keepSyncGeneration: runGeneration,
      priority: 'background',
      diskFullGuard,
    });
    if (sweepRes.stoppedOnDiskFull) {
      return makeResult(true);
    }
  }

  if (queryClient && !shouldStop() && completedAllChunks && failedSteps.length === 0) {
    const cachedQueries = queryClient.getQueriesData<CalendarOccurrencesRangeResult>({
      queryKey: CALENDAR_QUERY_KEYS.occurrencesRoot,
    });
    for (const [key] of cachedQueries) {
      if (!Array.isArray(key) || key.length < 5) {
        continue;
      }
      const qStart = typeof key[2] === 'string' ? key[2] : '';
      const qEnd = typeof key[3] === 'string' ? key[3] : '';
      const qTz = typeof key[4] === 'string' ? key[4] : timezone;
      if (
        !isValidCivilDate(qStart) ||
        !isValidCivilDate(qEnd) ||
        qStart < range.start ||
        qEnd > range.end
      ) {
        continue;
      }
      const filtered = filterOccurrencesForRange(collected, qStart, qEnd, qTz);
      queryClient.setQueryData<CalendarOccurrencesRangeResult>(key, {
        items: filtered,
        incomplete: anyIncomplete,
      });
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() => onPersistQueryKey(key));
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  }

  if (useBatched && !shouldStop()) {
    const inclusiveEnd = addCivilDays(range.end, -1);
    if (inclusiveEnd >= range.start) {
      try {
        await fetchBirthdayOccurrencesRange(apiClient, {
          from: range.start,
          to: inclusiveEnd,
          signal,
          capabilities,
          cacheStore,
          diskFullGuard,
        });
        if (diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `calendar` delete tombstones AND `upsert` edits/moves from
 * `/api/v1/sync/changes` or SSE `item.changed` against `calendar_cached_occurrences`,
 * `calendar_cached_events`, and cached calendars metadata. Evicts old-time rows for
 * rescheduled/moved events immediately so stale copies never show offline.
 * Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileCalendarBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
  options?: {
    readonly diskFullGuard?: DiskFullGuard;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return;
  }
  const guard = options?.diskFullGuard;
  const signal = options?.signal;
  const shouldStop = (): boolean => Boolean(guard?.isDiskFull() || signal?.aborted);
  const runGuarded = <T>(op: () => Promise<T>) =>
    guard ? guard.run(op) : runWithDiskFullGuard(op);

  const deletedCalendarIds = new Set<string>();
  for (const change of changes) {
    if (shouldStop()) {
      return;
    }
    if (change.pillar.trim().toLowerCase() !== 'calendar') {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();

    if (op === 'delete') {
      if (resourceType === 'event' || resourceType === 'calendar_event') {
        await runGuarded(() => deleteCachedCalendarOccurrencesByEvent(cacheStore, id)).catch(
          () => undefined,
        );
        if (shouldStop()) {
          return;
        }
        await runGuarded(() => deleteCachedCalendarEvent(cacheStore, id)).catch(() => undefined);
      } else if (resourceType === 'calendar') {
        deletedCalendarIds.add(id);
        await runGuarded(() => deleteCachedCalendarOccurrencesByCalendar(cacheStore, id)).catch(
          () => undefined,
        );
        if (shouldStop()) {
          return;
        }
        await runGuarded(() => deleteCachedCalendarEventsByCalendar(cacheStore, id)).catch(
          () => undefined,
        );
      }
    } else if (op === 'upsert' && (resourceType === 'event' || resourceType === 'calendar_event')) {
      const parentId = (change.parent_id ?? '').trim();
      const etag = (change.etag ?? '').trim();
      if (parentId || etag) {
        await pruneStaleCachedCalendarEvent(cacheStore, id, {
          calendarId: parentId || null,
          etag: etag || null,
          ...(guard ? { diskFullGuard: guard } : {}),
        }).catch(() => undefined);
      }
    }
  }

  if (deletedCalendarIds.size > 0 && !shouldStop()) {
    const cachedCalendars = await readCachedCalendarsFromDb(cacheStore).catch(() => []);
    const remaining = cachedCalendars.filter((cal) => !deletedCalendarIds.has(cal.id));
    if (remaining.length !== cachedCalendars.length) {
      await writeCachedCalendarsToDb(
        cacheStore,
        remaining,
        guard ? { diskFullGuard: guard } : undefined,
      ).catch(() => undefined);
    }
  }
}

export type PushCalendarReminderPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'failed';

export interface RunPushCalendarReminderPrefetchOptions {
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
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

export interface PushCalendarReminderPrefetchResult {
  readonly status: PushCalendarReminderPrefetchStatus;
  readonly reference: string;
  readonly resolvedEventId: string | null;
  readonly resolvedOccurrence: string | null;
  readonly notificationResolved: boolean;
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly eventsHydrated: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Lightweight background Calendar reminder (`calendar_reminder`) visible-push
 * piggyback warm (#1407, ADR-0026, ADR-0040):
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{reference}?type=calendar_reminder`.
 * 2. Warms the calendars list, short near-window occurrences, and the referenced
 *    event (plus its specific recurring `occurrence` when present) into `cache.db`
 *    and `QueryClient` so tapping the reminder opens immediately from SQLite.
 */
export async function runPushCalendarReminderPrefetch(
  options: RunPushCalendarReminderPrefetchOptions,
): Promise<PushCalendarReminderPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    capabilities,
    timezone,
    signal,
    isForeground,
    onPersistQueryKey,
    onAppTooOld,
  } = options;
  const reference = options.reference.trim();
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const failedSteps: string[] = [];

  let resolvedEventId: string | null = null;
  let resolvedOccurrence: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let calendarsCount = 0;
  let occurrencesCached = 0;
  let eventsHydrated = 0;

  const isForegroundActive = (): boolean => Boolean(isForeground?.());
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || isForegroundActive();

  const makeResult = (
    overrideStatus?: PushCalendarReminderPrefetchStatus,
  ): PushCalendarReminderPrefetchResult => {
    const status: PushCalendarReminderPrefetchStatus =
      overrideStatus ??
      (isForegroundActive()
        ? 'deferred_foreground'
        : signal?.aborted
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedSteps.length > 0
              ? 'failed'
              : 'completed');
    return {
      status,
      reference,
      resolvedEventId,
      resolvedOccurrence,
      notificationResolved,
      calendarsCount,
      occurrencesCached,
      eventsHydrated,
      stoppedOnDiskFull: diskFullGuard.isDiskFull(),
      aborted: Boolean(signal?.aborted),
      failedSteps,
    };
  };

  if (!reference || /[\s\r\n#?/]/.test(reference)) {
    return makeResult('not_found');
  }
  if (shouldStop()) {
    return makeResult();
  }

  // 1. Resolve opaque push reference to identify the Calendar event & optional occurrence.
  try {
    const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
      params: {
        path: { id: reference },
        query: { type: 'calendar_reminder' },
      },
      signal,
    });
    if (shouldStop()) {
      return makeResult();
    }
    if (refRes.response.status === 426) {
      const details = await parseAppTooOldResponse(refRes.response);
      onAppTooOld?.(details);
      return makeResult('app_too_old');
    }
    if (refRes.response.status === 401) {
      return makeResult('unauthorized');
    }
    if (refRes.response.status === 404 || refRes.response.status === 410) {
      referenceNotFound = true;
    } else if (!refRes.response.ok || !refRes.data) {
      failedSteps.push('push:reference');
      return makeResult('failed');
    } else {
      const detail = refRes.data;
      notificationResolved = Boolean(detail.resolved);
      const resolvedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        occurrence: detail.occurrence,
        event_type: detail.event_type ?? detail.type ?? 'calendar_reminder',
      });
      if (resolvedTarget?.kind === 'calendar-event') {
        resolvedEventId = resolvedTarget.id;
        resolvedOccurrence = resolvedTarget.occurrence ?? null;
      } else if (typeof detail.id === 'string' && detail.id.trim()) {
        resolvedEventId = detail.id.trim();
        resolvedOccurrence =
          typeof detail.occurrence === 'string' && detail.occurrence.trim()
            ? detail.occurrence.trim()
            : null;
      }
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('push:reference');
    return makeResult('failed');
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 2. Warm the exact referenced event/occurrence detail FIRST so an immediate
  //    notification tap or OS wake expiry still lands on a hot SQLite record
  //    (never passing `targetEventIds` to `runCalendarBackgroundPrefetch`, which
  //    would widen recurring series to a heavy ±1-year backfill during a short push wake).
  if (!referenceNotFound && !notificationResolved && resolvedEventId && !shouldStop()) {
    const warmDetail = async (recurrenceId: string | null): Promise<void> => {
      try {
        const detail = await fetchCalendarEventDetail(apiClient, resolvedEventId!, {
          ...(recurrenceId ? { recurrenceId } : {}),
          signal,
          cacheStore,
          diskFullGuard,
        });
        if (diskFullGuard.isDiskFull() || shouldStop()) {
          return;
        }
        eventsHydrated += 1;
        if (queryClient) {
          queryClient.setQueryData(
            CALENDAR_QUERY_KEYS.eventDetail(detail.id, recurrenceId ?? detail.recurrence_id ?? ''),
            detail,
          );
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return;
        }
        if (!shouldStop() && !(isAPIError(error) && error.status === 404)) {
          failedSteps.push(`calendar:event:${resolvedEventId}`);
        }
      }
    };

    if (resolvedOccurrence) {
      await warmDetail(resolvedOccurrence);
    } else {
      await warmDetail(null);
    }
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 3. Warm calendars and short near-window occurrences without widening to ±1y.
  const calRes = await runLegacyShortCalendarPrefetchForPush({
    apiClient,
    cacheStore,
    queryClient,
    capabilities,
    timezone,
    signal,
    now: options.now,
    diskFullGuard,
    isForeground,
    onPersistQueryKey,
  });
  calendarsCount = calRes.calendarsCount;
  occurrencesCached = calRes.occurrencesCached;
  failedSteps.push(...calRes.failedSteps);

  if (calRes.stoppedOnDiskFull || shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }

  return makeResult();
}
