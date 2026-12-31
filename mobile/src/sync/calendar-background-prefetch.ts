import type { OutpostApiClient } from '@outpost/api-client';
import { isAPIError, requireData } from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import { supportsCalendarOccurrenceBatch, type CapabilitySource } from '../auth/capabilities';
import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import { resolvePushTargetFields } from '../navigation/link-router';
import { fetchCalendars } from '../calendar-primitives/calendars';
import {
  getDeviceTimeZone,
  resolveTimeZone,
  wallClockToInstant,
} from '../calendar-primitives/timezone';
import type { CalendarResource } from '../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../calendar-primitives/wall-clock';
import {
  filterOccurrencesForRange,
  type CalendarEventResource,
} from '../screens/calendar/calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  fetchBirthdayOccurrencesRange,
  fetchCalendarEventDetail,
  readCachedCalendarsFromDb,
  toCalendarCachedOccurrenceInput,
  writeCachedCalendarsToDb,
  type CalendarOccurrencesRangeResult,
} from '../screens/calendar/calendar-cache';
import { todayDateKeyInTimeZone } from '../screens/tasks/types';
import {
  createDiskFullGuard,
  deleteCachedCalendarEvent,
  deleteCachedCalendarEventsByCalendar,
  deleteCachedCalendarOccurrencesByCalendar,
  deleteCachedCalendarOccurrencesByEvent,
  isDiskFullError,
  pruneStaleCachedCalendarEvent,
  replaceCachedCalendarOccurrencesInRange,
  runWithDiskFullGuard,
  sweepStaleCachedCalendarOccurrencesInRange,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { upsertCalendarOccurrences } from '../storage/search-index';
import type { SyncChangeItem } from './types';

/** Full Calendar background prefetch spans 1 year back and 1 year ahead (#1326). */
export const CALENDAR_PREFETCH_PAST_DAYS = 365;
export const CALENDAR_PREFETCH_FUTURE_DAYS = 365;
/** Short daytime `BGAppRefreshTask` / quiet delta burst covers the near window. */
export const CALENDAR_SHORT_BUDGET_PAST_DAYS = 45;
export const CALENDAR_SHORT_BUDGET_FUTURE_DAYS = 45;
/** Max days per legacy `/api/v1/calendar/occurrences` request (API limit is 93). */
const CALENDAR_PREFETCH_CHUNK_DAYS = 90;
/** Max days per batched `/api/v1/calendar/occurrences` request (`calendar_occurrence_batch`). */
const CALENDAR_BATCHED_PREFETCH_CHUNK_DAYS = 370;
const CALENDAR_BATCHED_PREFETCH_LIMIT = 1000;
const MAX_DELTA_EVENT_DETAIL_FETCHES = 10;
const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

let calendarRunGenerationCounter = 0;

function nextCalendarRunGeneration(nowIso: string): string {
  calendarRunGenerationCounter += 1;
  return `cal:${nowIso}#${calendarRunGenerationCounter}`;
}

export type CalendarPrefetchBudget = 'short' | 'full';

export interface CalendarPrefetchRange {
  readonly today: string;
  /** Inclusive civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive civil date (`YYYY-MM-DD`). */
  readonly end: string;
  readonly timezone: string;
}

export function resolveCalendarPrefetchTimezone(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  const prefs = queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return resolveTimeZone(prefs?.calendar_timezone ?? getDeviceTimeZone());
}

/**
 * Resolves the inclusive-start / exclusive-end civil date window for Calendar
 * prefetch: ±1 year (`[-365d, +366d)`) on `'full'` budget, or near window
 * (`[-45d, +46d)`) on `'short'` daytime bursts.
 */
export function resolveCalendarPrefetchRange(
  nowMs: number,
  timezone: string,
  budget: CalendarPrefetchBudget = 'full',
): CalendarPrefetchRange {
  const tz = resolveTimeZone(timezone);
  const today = todayDateKeyInTimeZone(tz, new Date(nowMs));
  const pastDays =
    budget === 'short' ? CALENDAR_SHORT_BUDGET_PAST_DAYS : CALENDAR_PREFETCH_PAST_DAYS;
  const futureDays =
    budget === 'short' ? CALENDAR_SHORT_BUDGET_FUTURE_DAYS : CALENDAR_PREFETCH_FUTURE_DAYS;
  return {
    today,
    start: addCivilDays(today, -pastDays),
    // Exclusive end = today + futureDays + 1 so events on `today + futureDays` are included.
    end: addCivilDays(today, futureDays + 1),
    timezone: tz,
  };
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
  // Clamp inward ONLY on the outermost window edges so neither UTC-midnight all-day
  // events nor UTC±14 zoned events from strictly outside `[start, end)` are evicted.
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

export interface RunCalendarBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly budget?: CalendarPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Optional changed event IDs from foreground delta catch-up to refresh directly. */
  readonly targetEventIds?: readonly string[];
}

export interface CalendarBackgroundPrefetchResult {
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly eventsHydrated: number;
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Prefetches the calendars list plus occurrences across ±1 year (on `'full'` budget)
 * or the active near window (on `'short'` budget) into `cache.db`'s indexed
 * `calendar_cached_occurrences` table and `cache_values`, even when the Calendar
 * tab has never been visited. Never evicts past events once cached, sweeps stale
 * rows across the full completed range without interior chunk-boundary gaps, and
 * halts cleanly on disk-full (`SQLITE_FULL` / `ENOSPC`) errors.
 */
export async function runCalendarBackgroundPrefetch(
  options: RunCalendarBackgroundPrefetchOptions,
): Promise<CalendarBackgroundPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    capabilities,
    signal,
    isForeground,
    onPersistQueryKey,
  } = options;
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || Boolean(isForeground?.());
  const useBatched = supportsCalendarOccurrenceBatch(capabilities);
  const chunkDays = useBatched
    ? CALENDAR_BATCHED_PREFETCH_CHUNK_DAYS
    : CALENDAR_PREFETCH_CHUNK_DAYS;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const requestedBudget: CalendarPrefetchBudget = options.budget ?? 'full';
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const timezone = resolveCalendarPrefetchTimezone(queryClient, options.timezone);

  const allUniqueTargetEventIds = Array.from(
    new Set((options.targetEventIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  // If more than MAX_DELTA_EVENT_DETAIL_FETCHES events changed in a quiet foreground
  // delta batch, widen to the full ±1y window so changes beyond the first 10 are never missed.
  const effectiveBudget: CalendarPrefetchBudget =
    requestedBudget === 'short' && allUniqueTargetEventIds.length > MAX_DELTA_EVENT_DETAIL_FETCHES
      ? 'full'
      : requestedBudget;

  let range = resolveCalendarPrefetchRange(nowMs, timezone, effectiveBudget);
  const fullRange = resolveCalendarPrefetchRange(nowMs, timezone, 'full');

  const failedSteps: string[] = [];
  let calendarsCount = 0;
  let occurrencesCached = 0;
  let eventsHydrated = 0;

  const makeResult = (stoppedOnDiskFull: boolean): CalendarBackgroundPrefetchResult => ({
    calendarsCount,
    occurrencesCached,
    eventsHydrated,
    rangeStart: range.start,
    rangeEnd: range.end,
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

  const runWindowRange = async (
    targetRange: CalendarPrefetchRange,
  ): Promise<{
    readonly items: CalendarEventResource[];
    readonly stoppedOnDiskFull: boolean;
    readonly completedAllChunks: boolean;
  }> => {
    const runGeneration = nextCalendarRunGeneration(nowIso);
    const collected: CalendarEventResource[] = [];
    const chunks = buildChunks(targetRange.start, targetRange.end, chunkDays);
    let completedAllChunks = true;
    let anyIncomplete = false;

    for (const chunk of chunks) {
      if (shouldStop()) {
        completedAllChunks = false;
        break;
      }
      try {
        const chunkRes = await fetchOccurrencesChunk(
          apiClient,
          chunk,
          timezone,
          signal,
          useBatched,
        );
        if (shouldStop()) {
          completedAllChunks = false;
          break;
        }
        anyIncomplete ||= chunkRes.incomplete;
        const mapped = chunkRes.items.map((item) =>
          toCalendarCachedOccurrenceInput(item, timezone),
        );
        const writeRes = await upsertCachedCalendarOccurrences(cacheStore, mapped, {
          priority: 'background',
          diskFullGuard,
          now: nowIso,
          syncGeneration: runGeneration,
        });
        if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
          occurrencesCached += writeRes.writtenCount;
          return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
        }
        occurrencesCached += writeRes.writtenCount;
        collected.push(...chunkRes.items);

        if (chunkRes.items.length > 0) {
          const ftsRes = await diskFullGuard.run(() =>
            upsertCalendarOccurrences(cacheStore, chunkRes.items, { calendarNameById }),
          );
          if (!ftsRes.ok) {
            return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
        }
        completedAllChunks = false;
        if (!signal?.aborted) {
          failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
        }
      }
    }

    // Sweep stale rows once across the full completed range so interior chunk
    // boundaries never leave gaps while outer past/future boundaries stay safe.
    if (completedAllChunks && !anyIncomplete && !shouldStop()) {
      const { rangeStartMs, rangeEndMs } = resolveOuterSweepBoundsMs(
        targetRange.start,
        targetRange.end,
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
        return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
      }
    }

    return { items: collected, stoppedOnDiskFull: false, completedAllChunks };
  };

  let initialRun = await runWindowRange(range);
  if (initialRun.stoppedOnDiskFull) {
    return makeResult(true);
  }
  let allPrefetchedOccurrences = initialRun.items;

  // Refresh specific changed events from quiet foreground deltas into `calendar_cached_events`.
  const uniqueTargetEventIds = allUniqueTargetEventIds.slice(0, MAX_DELTA_EVENT_DETAIL_FETCHES);
  const extraChunkStarts = new Set<string>();
  let recurringSeriesChangedOutsideFull = false;

  for (const eventId of uniqueTargetEventIds) {
    if (shouldStop()) {
      break;
    }
    try {
      const detail = await fetchCalendarEventDetail(apiClient, eventId, { signal });
      if (signal?.aborted) {
        break;
      }
      const writeRes = await upsertCachedCalendarEvents(
        cacheStore,
        [
          {
            eventId: detail.id,
            recurrenceId: detail.recurrence_id ?? '',
            calendarId: detail.calendar_id,
            payload: detail,
            etag: detail.etag || null,
          },
        ],
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      eventsHydrated += writeRes.writtenCount;
      if (queryClient) {
        queryClient.setQueryData(
          CALENDAR_QUERY_KEYS.eventDetail(detail.id, detail.recurrence_id ?? ''),
          detail,
        );
      }

      const isRecurringSeries = Boolean(detail.recurrence);
      if (isRecurringSeries && effectiveBudget === 'short') {
        recurringSeriesChangedOutsideFull = true;
      } else {
        const eventDay = detail.start?.slice(0, 10) ?? '';
        if (
          isValidCivilDate(eventDay) &&
          (eventDay < range.start || eventDay >= range.end) &&
          eventDay >= fullRange.start &&
          eventDay < fullRange.end
        ) {
          extraChunkStarts.add(eventDay);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort delta event detail refresh; deleted or inaccessible events are ignored.
    }
  }

  // If a recurring series changed during a short delta pass, widen to full ±1y so
  // occurrences outside the near window (for an old master start date) stay fresh.
  if (recurringSeriesChangedOutsideFull && !shouldStop()) {
    range = fullRange;
    initialRun = await runWindowRange(fullRange);
    if (initialRun.stoppedOnDiskFull) {
      return makeResult(true);
    }
    allPrefetchedOccurrences = initialRun.items;
  } else {
    for (const eventDay of extraChunkStarts) {
      if (shouldStop()) {
        break;
      }
      const candidateStart = addCivilDays(eventDay, -15);
      const chunkStart = candidateStart < fullRange.start ? fullRange.start : candidateStart;
      const candidateEnd = addCivilDays(chunkStart, chunkDays);
      const chunkEnd = candidateEnd > fullRange.end ? fullRange.end : candidateEnd;
      try {
        const chunkRes = await fetchOccurrencesChunk(
          apiClient,
          { start: chunkStart, end: chunkEnd },
          timezone,
          signal,
          useBatched,
        );
        if (signal?.aborted) {
          break;
        }
        const mapped = chunkRes.items.map((item) =>
          toCalendarCachedOccurrenceInput(item, timezone),
        );
        const { rangeStartMs, rangeEndMs } = resolveOuterSweepBoundsMs(
          chunkStart,
          chunkEnd,
          timezone,
        );
        const writeRes = await replaceCachedCalendarOccurrencesInRange(cacheStore, mapped, {
          rangeStartMs,
          rangeEndMs,
          priority: 'background',
          diskFullGuard,
          now: nowIso,
        });
        if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
          occurrencesCached += writeRes.writtenCount;
          return makeResult(true);
        }
        occurrencesCached += writeRes.writtenCount;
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
        if (!signal?.aborted) {
          failedSteps.push(`occurrences:${chunkStart}:${chunkEnd}`);
        }
      }
    }
  }

  // Update any already-cached active QueryClient occurrence windows covered by this pass.
  if (queryClient && !shouldStop() && initialRun.completedAllChunks && failedSteps.length === 0) {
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
      const filtered = filterOccurrencesForRange(allPrefetchedOccurrences, qStart, qEnd, qTz);
      queryClient.setQueryData<CalendarOccurrencesRangeResult>(key, {
        items: filtered,
        incomplete: false,
      });
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() => onPersistQueryKey(key));
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  }

  // When the server supports batched 370-day windows (`calendar_occurrence_batch`),
  // also warm Birthdays across the active prefetch range in 1–2 calls so Birthdays
  // render immediately from `cache.db` on frame 1 while online or offline.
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
        // Best-effort birthdays prefetch; keep occurrences & calendars green.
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
  const calRes = await runCalendarBackgroundPrefetch({
    apiClient,
    cacheStore,
    queryClient,
    capabilities,
    timezone,
    budget: 'short',
    signal,
    now: options.now,
    diskFullGuard,
    isForeground,
    onPersistQueryKey,
  });
  calendarsCount = calRes.calendarsCount;
  occurrencesCached = calRes.occurrencesCached;
  eventsHydrated += calRes.eventsHydrated;
  failedSteps.push(...calRes.failedSteps);

  if (calRes.stoppedOnDiskFull || shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }

  return makeResult();
}
