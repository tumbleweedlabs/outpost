import { isAPIError, parseLatestSeq } from '@outpost/api-client';

import { supportsCalendarOccurrenceBatch, type CapabilitySource } from '../../auth/capabilities';
import {
  getDeviceTimeZone,
  instantToWallClock,
  resolveTimeZone,
} from '../../calendar-primitives/timezone';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { AppTooOldDetails } from '../../core/contracts';
import { parseAppTooOld, parseAppTooOldResponse } from '../../core/http';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import { createLinkedAbortSignal } from '../core/index';
import {
  isKnownNonCalendarPushKind,
  isValidCalendarEventTargetId,
  isValidCalendarPushReference,
  resolveCalendarPushTarget,
} from './calendar-push-target';
import {
  fetchBirthdaysRangeInStore,
  fetchCalendarsInStore,
  fetchEventDetailInStore,
  fetchOccurrencesRangeInStore,
} from './calendar-read-fetch';
import {
  dedupeStrings,
  formatCalendarLatestSeq,
  isPlainRecord,
  MAX_BATCHED_OCCURRENCE_CHUNK_DAYS,
  MAX_OCCURRENCE_CHUNK_DAYS,
  mergeCalendarLatestSeq,
  persistCalendarCacheWriteSafely,
  resolveCalendarPersistedWriteStatus,
  selectCalendarApiClient,
  ZONED_TIMESTAMP_SUFFIX_RE,
  type CalendarCacheWriteStepStatus,
  type CalendarReadFetchDeps,
  type CalendarStoreApiClientMode,
} from './calendar-sql-core';
import {
  computeTimezoneSafeSweepBounds,
  nextCalendarSyncGeneration,
  sweepStaleCalendarWindowTx,
} from './calendar-sql-writes';

/** Full Calendar background prefetch spans 1 year back and 1 year ahead (#1326). */
export const CALENDAR_PREFETCH_PAST_DAYS = 365;
export const CALENDAR_PREFETCH_FUTURE_DAYS = 365;
/** Short daytime `BGAppRefreshTask` / quiet delta burst covers the near window. */
export const CALENDAR_SHORT_BUDGET_PAST_DAYS = 45;
export const CALENDAR_SHORT_BUDGET_FUTURE_DAYS = 45;
/** Cap on direct event detail fetches during a quiet foreground delta pass. */
export const MAX_CALENDAR_DELTA_EVENT_DETAIL_FETCHES = 10;
/** Leading padding (in civil days) when fetching an extra occurrence chunk for an out-of-window single event. */
export const CALENDAR_EXTRA_OCCURRENCE_CHUNK_PAD_DAYS = 15;

export type CalendarPrefetchBudget = 'short' | 'full';

export interface CalendarPrefetchRange {
  readonly today: string;
  /** Inclusive civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive civil date (`YYYY-MM-DD`). */
  readonly end: string;
  readonly timezone: string;
}

export type CalendarBackgroundPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

export type CalendarReminderPushWarmStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

/**
 * Incremental step payload emitted after each completed step of
 * `prefetchBackground` or `warmReminderPush` so thin caller adapters can update
 * in-memory caches and persist launch snapshots immediately (ensuring OS
 * background wake expiry never loses completed steps).
 */
export type CalendarPrefetchStepEvent =
  | {
      readonly kind: 'calendars';
      readonly calendars: readonly CalendarResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'occurrences';
      readonly items: readonly CalendarEventResource[];
      readonly rangeStart: string;
      readonly rangeEnd: string;
      readonly timezone: string;
      readonly incomplete: boolean;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'eventDetail';
      readonly eventId: string;
      readonly requestedRecurrenceId: string;
      readonly document: CalendarEventDocument;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'birthdays';
      readonly items: readonly BirthdayOccurrence[];
      readonly from: string;
      readonly to: string;
      readonly latestSeq: string | null;
    };

export interface CalendarPrefetchDeps extends CalendarReadFetchDeps {
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  readonly nowMs?: () => number;
}

export interface CalendarBackgroundPrefetchOptions {
  /** Optional capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /** Explicit IANA timezone override; falls back to `getPreferences().calendar_timezone` then device timezone. */
  readonly timezone?: string | null;
  /** `'full'` (±365d, default) or `'short'` (±45d). */
  readonly budget?: CalendarPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: string | (() => number | string);
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: CalendarStoreApiClientMode;
  /** Foreground deferral check (alias of `shouldDeferForForeground`). */
  readonly isForeground?: () => boolean;
  /** Foreground deferral check (alias of `isForeground`). */
  readonly shouldDeferForForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  /** Optional changed event IDs from quiet foreground delta catch-up to refresh directly. */
  readonly targetEventIds?: readonly string[];
  readonly onStep?: (step: CalendarPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface CalendarBackgroundPrefetchResult {
  readonly status: CalendarBackgroundPrefetchStatus;
  readonly timezone: string;
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly eventsHydrated: number;
  readonly birthdaysCount: number;
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

export interface WarmCalendarReminderPushOptions {
  readonly reference: string;
  /** Optional capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /** Explicit IANA timezone override; falls back to `getPreferences().calendar_timezone` then device timezone. */
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: string | (() => number | string);
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: CalendarStoreApiClientMode;
  /** Foreground deferral check (alias of `shouldDeferForForeground`). */
  readonly isForeground?: () => boolean;
  /** Foreground deferral check (alias of `isForeground`). */
  readonly shouldDeferForForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  readonly onStep?: (step: CalendarPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface WarmCalendarReminderPushResult {
  readonly status: CalendarReminderPushWarmStatus;
  readonly timezone: string;
  readonly reference: string;
  readonly resolvedEventId: string | null;
  readonly resolvedOccurrence: string | null;
  readonly notificationResolved: boolean;
  readonly eventCached: boolean;
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly eventsHydrated: number;
  readonly birthdaysCount: number;
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

interface CalendarPrefetchRunOptions {
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly client?: CalendarStoreApiClientMode;
  readonly isForeground?: () => boolean;
  readonly shouldDeferForForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  readonly onStep?: (step: CalendarPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

type FatalStepErrorOutcome = 'disk_full' | 'app_too_old' | 'unauthorized' | 'stopped' | null;

interface CalendarPrefetchRunContext {
  readonly diskFullGuard: DiskFullGuard;
  readonly clientMode: CalendarStoreApiClientMode;
  readonly runGeneration: number;
  readonly signal: AbortSignal | undefined;
  readonly isForegroundActive: () => boolean;
  readonly isStaleGeneration: () => boolean;
  readonly isAborted: () => boolean;
  readonly shouldStop: () => boolean;
  /**
   * Conditions that invalidate a step even if its SQLite write just committed
   * (excludes `isAborted()` so an abort arriving right as a step commits never
   * discards that step's count or `onStep` snapshot before stopping).
   */
  readonly shouldDiscardPostCommitStep: () => boolean;
  readonly resolveBaseStatus: (failedStepsCount: number) => CalendarBackgroundPrefetchStatus;
  readonly emitStep: (step: CalendarPrefetchStepEvent) => Promise<boolean>;
  readonly classifyFatalError: (error: unknown) => FatalStepErrorOutcome;
  readonly cleanup: () => void;
}

function todayCivilDateInTimeZone(timeZone: string, nowMs: number): string {
  const zone = resolveTimeZone(timeZone);
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const wall = instantToWallClock(safeMs, zone);
  const day = wall.slice(0, 10);
  if (isValidCivilDate(day)) {
    return day;
  }
  return new Date(safeMs).toISOString().slice(0, 10);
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
  const today = todayCivilDateInTimeZone(tz, nowMs);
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

function resolveNowMs(
  now: string | (() => number | string) | undefined,
  fallbackNowMs?: () => number,
): number {
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  } else if (typeof now === 'function') {
    const value = now();
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  const fallback = fallbackNowMs?.();
  return typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : Date.now();
}

function resolveExplicitNowIso(
  now: string | (() => number | string) | undefined,
): string | undefined {
  if (now === undefined) {
    return undefined;
  }
  if (typeof now === 'string') {
    return now;
  }
  const value = now();
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return undefined;
}

function buildOccurrenceChunks(
  start: string,
  end: string,
  maxChunkDays: number,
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

function occurrenceDedupeKey(
  item: Pick<CalendarEventResource, 'id' | 'recurrence_id' | 'start'>,
): string {
  return `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
}

function resolveEventCivilDay(detail: CalendarEventDocument, timezone: string): string {
  const rawStart = detail.start?.trim() ?? '';
  if (isValidCivilDate(rawStart as unknown)) {
    return rawStart;
  }
  if (rawStart && ZONED_TIMESTAMP_SUFFIX_RE.test(rawStart)) {
    const parsed = Date.parse(rawStart);
    if (Number.isFinite(parsed)) {
      const projected = instantToWallClock(parsed, timezone).slice(0, 10);
      if (isValidCivilDate(projected)) {
        return projected;
      }
    }
  }
  const wallDay = detail.wall_start?.trim().slice(0, 10) ?? '';
  if (isValidCivilDate(wallDay)) {
    return wallDay;
  }
  return rawStart.slice(0, 10);
}

function createCalendarPrefetchRunContext(
  deps: CalendarPrefetchDeps,
  options: CalendarPrefetchRunOptions | undefined,
): CalendarPrefetchRunContext {
  const diskFullGuard = options?.diskFullGuard ?? deps.core.createDiskFullGuard();
  const clientMode: CalendarStoreApiClientMode = options?.client ?? 'background';
  const runGeneration = deps.core.queue.captureGeneration();
  const linked = createLinkedAbortSignal(options?.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  const isForegroundActive = (): boolean =>
    Boolean(options?.isForeground?.()) || Boolean(options?.shouldDeferForForeground?.());
  const isStaleGeneration = (): boolean => deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isTeardownAborted = (): boolean => Boolean(deps.core.teardownSignal?.aborted);
  const isAborted = (): boolean => Boolean(signal?.aborted) || Boolean(options?.shouldAbort?.());
  const shouldDiscardPostCommitStep = (): boolean =>
    isForegroundActive() ||
    isStaleGeneration() ||
    diskFullGuard.isDiskFull() ||
    isTeardownAborted();
  const shouldStop = (): boolean => shouldDiscardPostCommitStep() || isAborted();

  const resolveBaseStatus = (failedStepsCount: number): CalendarBackgroundPrefetchStatus =>
    isForegroundActive()
      ? 'deferred_foreground'
      : isStaleGeneration()
        ? 'stale_generation'
        : isAborted()
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedStepsCount > 0
              ? 'failed'
              : 'completed';

  const emitStep = async (step: CalendarPrefetchStepEvent): Promise<boolean> => {
    if (!options?.onStep || shouldDiscardPostCommitStep()) {
      return !shouldDiscardPostCommitStep();
    }
    const res = await diskFullGuard.run(async () => {
      await options.onStep?.(step);
    });
    return res.ok && !shouldDiscardPostCommitStep();
  };

  const classifyFatalError = (error: unknown): FatalStepErrorOutcome => {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return 'disk_full';
    }
    if (isAPIError(error) && error.status === 426) {
      options?.onAppTooOld?.(parseAppTooOld(error.problem));
      return 'app_too_old';
    }
    if (isAPIError(error) && error.status === 401) {
      return 'unauthorized';
    }
    if (shouldStop()) {
      return 'stopped';
    }
    return null;
  };

  return {
    diskFullGuard,
    clientMode,
    runGeneration,
    signal,
    isForegroundActive,
    isStaleGeneration,
    isAborted,
    shouldStop,
    shouldDiscardPostCommitStep,
    resolveBaseStatus,
    emitStep,
    classifyFatalError,
    cleanup: linked.cleanup,
  };
}

async function resolvePrefetchTimeZone(
  deps: CalendarPrefetchDeps,
  explicitTimezone: string | null | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  if (deps.getPreferences && !signal?.aborted) {
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const prefsPromise = deps.getPreferences().catch(() => null);
      const prefs = abortPromise
        ? await Promise.race([prefsPromise, abortPromise])
        : await prefsPromise;
      if (prefs?.calendar_timezone && prefs.calendar_timezone.trim()) {
        return resolveTimeZone(prefs.calendar_timezone);
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }
  return resolveTimeZone(getDeviceTimeZone());
}

async function extractAppTooOldFromResponse(
  response: Response,
  errorBody: unknown,
): Promise<AppTooOldDetails> {
  if (isPlainRecord(errorBody)) {
    const parsed = parseAppTooOld(errorBody);
    if (parsed.minMobileProtocolRevision !== undefined) {
      return parsed;
    }
  }
  return parseAppTooOldResponse(response);
}

/**
 * Prefetches Calendars, occurrences across `'full'` (±365d) or `'short'` (±45d)
 * windows, targeted changed event details (up to 10 unique IDs) with auto-widening
 * and 15-day-padded extra occurrence chunks, foreground-safe full-range sweep
 * (including stale `calendar_search_items`), and batched Birthdays into `cache.db`.
 *
 * Emits typed `onStep` events incrementally after each SQLite commit and returns
 * partial progress cleanly on abort, foreground deferral, disk-full, HTTP `426`/`401`,
 * or rebuild-generation change.
 */
export async function prefetchCalendarBackgroundInStore(
  deps: CalendarPrefetchDeps,
  options?: CalendarBackgroundPrefetchOptions,
): Promise<CalendarBackgroundPrefetchResult> {
  const run = createCalendarPrefetchRunContext(deps, options);
  const effectiveCapabilities =
    options?.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
  const useBatched = supportsCalendarOccurrenceBatch(effectiveCapabilities);
  const chunkDays = useBatched ? MAX_BATCHED_OCCURRENCE_CHUNK_DAYS : MAX_OCCURRENCE_CHUNK_DAYS;

  const allUniqueTargetEventIds = dedupeStrings(options?.targetEventIds);
  const requestedBudget: CalendarPrefetchBudget = options?.budget ?? 'full';
  const effectiveBudget: CalendarPrefetchBudget =
    requestedBudget === 'short' &&
    allUniqueTargetEventIds.length > MAX_CALENDAR_DELTA_EVENT_DETAIL_FETCHES
      ? 'full'
      : requestedBudget;

  const nowMs = resolveNowMs(options?.now, deps.nowMs);
  let timezone = resolveTimeZone(
    options?.timezone && options.timezone.trim() ? options.timezone : getDeviceTimeZone(),
  );
  let range = resolveCalendarPrefetchRange(nowMs, timezone, effectiveBudget);
  let fullRange = resolveCalendarPrefetchRange(nowMs, timezone, 'full');

  const failedSteps: string[] = [];
  let calendarsCount = 0;
  let occurrencesCached = 0;
  let eventsHydrated = 0;
  let birthdaysCount = 0;

  const makeResult = (
    overrideStatus?: CalendarBackgroundPrefetchStatus,
  ): CalendarBackgroundPrefetchResult => {
    const status = overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
    return {
      status,
      timezone,
      calendarsCount,
      occurrencesCached,
      eventsHydrated,
      birthdaysCount,
      rangeStart: range.start,
      rangeEnd: range.end,
      stoppedOnDiskFull: run.diskFullGuard.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted(),
      failedSteps,
    };
  };

  const resultForFatal = (
    fatal: FatalStepErrorOutcome,
  ): CalendarBackgroundPrefetchResult | null => {
    if (!fatal) {
      return null;
    }
    return fatal === 'stopped' ? makeResult() : makeResult(fatal);
  };

  try {
    if (run.shouldStop()) {
      return makeResult();
    }

    timezone = await resolvePrefetchTimeZone(deps, options?.timezone, run.signal);
    range = resolveCalendarPrefetchRange(nowMs, timezone, effectiveBudget);
    fullRange = resolveCalendarPrefetchRange(nowMs, timezone, 'full');
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Calendars (`GET /api/v1/calendars`)
    const calendarNameById = new Map<string, string>();
    try {
      const calRes = await fetchCalendarsInStore(deps, {
        client: run.clientMode,
        priority: 'background',
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        now: resolveExplicitNowIso(options?.now),
      });
      if (run.shouldDiscardPostCommitStep()) {
        return makeResult();
      }
      for (const cal of calRes.data) {
        calendarNameById.set(cal.id, cal.name);
      }
      if (!calRes.cacheCommitted) {
        if (run.shouldStop()) {
          return makeResult();
        }
        if (calRes.cacheWriteOutcome === 'failed') {
          failedSteps.push('calendars');
        }
      } else {
        calendarsCount = calRes.data.length;
        if (
          !(await run.emitStep({
            kind: 'calendars',
            calendars: calRes.data,
            latestSeq: calRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      }
    } catch (error) {
      const fatal = resultForFatal(run.classifyFatalError(error));
      if (fatal) {
        return fatal;
      }
      failedSteps.push('calendars');
    }

    // Helper: run all occurrence chunks across `targetRange` with a shared syncGeneration
    // and ONE foreground-safe inner-intersection sweep at the end if all chunks succeeded
    // without `incomplete`.
    const runWindowRange = async (
      targetRange: CalendarPrefetchRange,
    ): Promise<
      | { readonly kind: 'ok'; readonly completedAllChunks: boolean }
      | { readonly kind: 'stop'; readonly result: CalendarBackgroundPrefetchResult }
    > => {
      const windowRunStartedAt = deps.watermarkClock.next(resolveExplicitNowIso(options?.now));
      const windowSyncGen = nextCalendarSyncGeneration(windowRunStartedAt);
      const chunks = buildOccurrenceChunks(targetRange.start, targetRange.end, chunkDays);

      const seen = new Set<string>();
      const collected: CalendarEventResource[] = [];
      let completedAllChunks = true;
      let anyIncomplete = false;
      let minSeq: bigint | undefined;

      for (const chunk of chunks) {
        if (run.shouldStop()) {
          return { kind: 'stop', result: makeResult() };
        }
        try {
          const chunkRes = await fetchOccurrencesRangeInStore(deps, {
            start: chunk.start,
            end: chunk.end,
            timezone,
            capabilities: effectiveCapabilities,
            calendarNameById,
            replaceWindow: false,
            syncGeneration: windowSyncGen,
            runStartedAt: windowRunStartedAt,
            client: run.clientMode,
            priority: 'background',
            signal: run.signal,
            diskFullGuard: run.diskFullGuard,
            now: resolveExplicitNowIso(options?.now),
          });
          if (run.shouldDiscardPostCommitStep()) {
            return { kind: 'stop', result: makeResult() };
          }
          if (chunkRes.cacheWriteOutcome === 'failed') {
            if (run.shouldStop()) {
              return { kind: 'stop', result: makeResult() };
            }
            completedAllChunks = false;
            failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
            continue;
          }
          if (chunkRes.data.items.length > 0 && !chunkRes.cacheCommitted) {
            if (run.shouldStop()) {
              return { kind: 'stop', result: makeResult() };
            }
            completedAllChunks = false;
            failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
            continue;
          }

          anyIncomplete ||= chunkRes.data.incomplete;
          minSeq = mergeCalendarLatestSeq(minSeq, parseLatestSeq(chunkRes.latestSeq));
          occurrencesCached += chunkRes.data.items.length;
          for (const item of chunkRes.data.items) {
            const key = occurrenceDedupeKey(item);
            if (!seen.has(key)) {
              seen.add(key);
              collected.push(item);
            }
          }

          if (run.shouldStop()) {
            // If an abort fired right as the LAST chunk committed and there is no sweep
            // needed (incomplete=true), still emit the completed window step before stopping.
            if (
              chunk === chunks[chunks.length - 1] &&
              completedAllChunks &&
              anyIncomplete &&
              !run.shouldDiscardPostCommitStep()
            ) {
              await run.emitStep({
                kind: 'occurrences',
                items: collected,
                rangeStart: targetRange.start,
                rangeEnd: targetRange.end,
                timezone,
                incomplete: true,
                latestSeq: formatCalendarLatestSeq(minSeq),
              });
            }
            return { kind: 'stop', result: makeResult() };
          }
        } catch (error) {
          const fatal = resultForFatal(run.classifyFatalError(error));
          if (fatal) {
            return { kind: 'stop', result: fatal };
          }
          completedAllChunks = false;
          failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
        }
      }

      if (completedAllChunks && !anyIncomplete && !run.shouldStop()) {
        const sweepBounds = computeTimezoneSafeSweepBounds(
          targetRange.start,
          targetRange.end,
          timezone,
        );
        if (sweepBounds !== null) {
          const sweepPersisted =
            await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
              deps,
              'calendar:occurrences',
              false,
              async (scope) => {
                const outcome = await scope.runTransaction(
                  (tx) =>
                    sweepStaleCalendarWindowTx(tx, {
                      rangeStartMs: sweepBounds.startMs,
                      rangeEndMs: sweepBounds.endMs,
                      timezone,
                      keepSyncGeneration: windowSyncGen,
                      runStartedAt: windowRunStartedAt,
                    }),
                  { useFtsLane: true },
                );
                if (!outcome.ok) {
                  return { committed: false, skipReason: outcome.reason };
                }
                deps.occurrenceSweepWatermarks.recordCompletedSweep(
                  sweepBounds.startMs,
                  sweepBounds.endMs,
                  windowRunStartedAt,
                  run.runGeneration,
                );
                return { committed: true };
              },
              {
                expectedGeneration: run.runGeneration,
                priority: 'background',
                signal: run.signal,
                diskFullGuard: run.diskFullGuard,
              },
            );
          const sweepStatus = resolveCalendarPersistedWriteStatus(sweepPersisted);
          if (run.shouldDiscardPostCommitStep()) {
            return { kind: 'stop', result: makeResult() };
          }
          if (sweepStatus.cacheWriteOutcome === 'failed') {
            if (run.shouldStop()) {
              return { kind: 'stop', result: makeResult() };
            }
            completedAllChunks = false;
            failedSteps.push(`occurrences:sweep:${targetRange.start}:${targetRange.end}`);
          } else if (!sweepStatus.cacheCommitted && run.shouldStop()) {
            return { kind: 'stop', result: makeResult() };
          }
        }
      }

      if (completedAllChunks && !run.shouldDiscardPostCommitStep()) {
        if (
          !(await run.emitStep({
            kind: 'occurrences',
            items: collected,
            rangeStart: targetRange.start,
            rangeEnd: targetRange.end,
            timezone,
            incomplete: anyIncomplete,
            latestSeq: formatCalendarLatestSeq(minSeq),
          })) ||
          run.shouldStop()
        ) {
          return { kind: 'stop', result: makeResult() };
        }
      }

      return { kind: 'ok', completedAllChunks };
    };

    // 2. Initial occurrence window (`full` or `short`)
    const initialRun = await runWindowRange(range);
    if (initialRun.kind === 'stop') {
      return initialRun.result;
    }

    // 3. Targeted changed event details (up to 10 unique IDs)
    const uniqueTargetEventIds = allUniqueTargetEventIds.slice(
      0,
      MAX_CALENDAR_DELTA_EVENT_DETAIL_FETCHES,
    );
    const extraChunkStarts = new Set<string>();
    let recurringSeriesChangedOutsideFull = false;

    for (const eventId of uniqueTargetEventIds) {
      if (run.shouldStop()) {
        return makeResult();
      }
      try {
        const detailRes = await fetchEventDetailInStore(deps, eventId, {
          client: run.clientMode,
          priority: 'background',
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          calendarNameById,
          now: resolveExplicitNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!detailRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          // Best-effort detail refresh: skip emitting onStep when cache write did not commit.
          continue;
        }

        eventsHydrated += 1;
        const doc = detailRes.data;
        if (
          !(await run.emitStep({
            kind: 'eventDetail',
            eventId: doc.id,
            requestedRecurrenceId: doc.recurrence_id ?? '',
            document: doc,
            latestSeq: detailRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }

        const isRecurringSeries = Boolean(doc.recurrence);
        if (isRecurringSeries && effectiveBudget === 'short') {
          recurringSeriesChangedOutsideFull = true;
        } else {
          const eventDay = resolveEventCivilDay(doc, timezone);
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
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort delta event detail refresh; deleted (404 already fenced/evicted) or
        // inaccessible events are ignored.
      }
    }

    // 4. Recurring-series widening OR 15-day-padded extra occurrence chunks for single events
    if (recurringSeriesChangedOutsideFull && !run.shouldStop()) {
      range = fullRange;
      const widenedRun = await runWindowRange(fullRange);
      if (widenedRun.kind === 'stop') {
        return widenedRun.result;
      }
    } else if (extraChunkStarts.size > 0) {
      const seenExtraRanges = new Set<string>();
      for (const eventDay of extraChunkStarts) {
        if (run.shouldStop()) {
          return makeResult();
        }
        const candidateStart = addCivilDays(eventDay, -CALENDAR_EXTRA_OCCURRENCE_CHUNK_PAD_DAYS);
        const chunkStart = candidateStart < fullRange.start ? fullRange.start : candidateStart;
        const candidateEnd = addCivilDays(chunkStart, chunkDays);
        const chunkEnd = candidateEnd > fullRange.end ? fullRange.end : candidateEnd;
        const rangeKey = `${chunkStart}..${chunkEnd}`;
        if (seenExtraRanges.has(rangeKey) || chunkStart >= chunkEnd) {
          continue;
        }
        seenExtraRanges.add(rangeKey);

        try {
          const extraRes = await fetchOccurrencesRangeInStore(deps, {
            start: chunkStart,
            end: chunkEnd,
            timezone,
            capabilities: effectiveCapabilities,
            calendarNameById,
            replaceWindow: true,
            client: run.clientMode,
            priority: 'background',
            signal: run.signal,
            diskFullGuard: run.diskFullGuard,
            now: resolveExplicitNowIso(options?.now),
          });
          if (run.shouldDiscardPostCommitStep()) {
            return makeResult();
          }
          if (extraRes.cacheWriteOutcome === 'failed') {
            if (run.shouldStop()) {
              return makeResult();
            }
            failedSteps.push(`occurrences:${chunkStart}:${chunkEnd}`);
            continue;
          }
          if (extraRes.data.items.length > 0 && !extraRes.cacheCommitted) {
            if (run.shouldStop()) {
              return makeResult();
            }
            failedSteps.push(`occurrences:${chunkStart}:${chunkEnd}`);
            continue;
          }

          occurrencesCached += extraRes.data.items.length;
          if (
            !(await run.emitStep({
              kind: 'occurrences',
              items: extraRes.data.items,
              rangeStart: chunkStart,
              rangeEnd: chunkEnd,
              timezone,
              incomplete: extraRes.data.incomplete,
              latestSeq: extraRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        } catch (error) {
          const fatal = resultForFatal(run.classifyFatalError(error));
          if (fatal) {
            return fatal;
          }
          failedSteps.push(`occurrences:${chunkStart}:${chunkEnd}`);
        }
      }
    }

    // 5. Batched Birthdays warming when `calendar_occurrence_batch` is advertised
    if (useBatched && !run.shouldStop()) {
      const inclusiveEnd = addCivilDays(range.end, -1);
      if (inclusiveEnd && inclusiveEnd >= range.start) {
        try {
          const bdayRes = await fetchBirthdaysRangeInStore(deps, {
            from: range.start,
            to: inclusiveEnd,
            capabilities: effectiveCapabilities,
            client: run.clientMode,
            priority: 'background',
            signal: run.signal,
            diskFullGuard: run.diskFullGuard,
            now: resolveExplicitNowIso(options?.now),
          });
          if (run.shouldDiscardPostCommitStep()) {
            return makeResult();
          }
          if (!bdayRes.cacheCommitted) {
            if (run.shouldStop()) {
              return makeResult();
            }
            // Best-effort birthdays prefetch: skip emitting onStep if not committed.
          } else {
            birthdaysCount = bdayRes.data.length;
            if (
              !(await run.emitStep({
                kind: 'birthdays',
                items: bdayRes.data,
                from: range.start,
                to: inclusiveEnd,
                latestSeq: bdayRes.latestSeq,
              })) ||
              run.shouldStop()
            ) {
              return makeResult();
            }
          }
        } catch (error) {
          const fatal = resultForFatal(run.classifyFatalError(error));
          if (fatal) {
            return fatal;
          }
          // Best-effort birthdays prefetch; keep occurrences & calendars green.
        }
      }
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}

/**
 * Visible-push Calendar reminder (`calendar_reminder`) cache warmer:
 * 1. Validates and resolves the opaque push `reference` via
 *    `GET /api/v1/push/notifications/{id}?type=calendar_reminder`, parsing the
 *    event ID & optional `occurrence` via `calendar-push-target.ts`.
 * 2. Warms the exact referenced event and specific `occurrence` detail FIRST so
 *    an immediate notification tap or OS wake expiry already finds the reminded
 *    event hot in `cache.db` (emitting `onStep`).
 * 3. Runs a `'short'` (±45d) near-window prefetch WITHOUT passing `targetEventIds`
 *    so a short push wake never widens recurring series to a heavy ±1-year backfill.
 *
 * Returns `'not_found'` cleanly on invalid references (0 HTTP calls) and on
 * `404`/`410` push references (after warming the short near-window), while
 * honoring `426 app_too_old`, `401`, `resolved`, foreground deferral, abort,
 * rebuild-generation safety, and disk-full containment.
 */
export async function warmCalendarReminderPushInStore(
  deps: CalendarPrefetchDeps,
  options: WarmCalendarReminderPushOptions,
): Promise<WarmCalendarReminderPushResult> {
  const reference = options.reference.trim();
  const run = createCalendarPrefetchRunContext(deps, options);

  const nowMs = resolveNowMs(options.now, deps.nowMs);
  let timezone = resolveTimeZone(
    options.timezone && options.timezone.trim() ? options.timezone : getDeviceTimeZone(),
  );
  let shortRange = resolveCalendarPrefetchRange(nowMs, timezone, 'short');

  const failedSteps: string[] = [];
  let resolvedEventId: string | null = null;
  let resolvedOccurrence: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let eventCached = false;
  let calendarsCount = 0;
  let occurrencesCached = 0;
  let eventsHydrated = 0;
  let birthdaysCount = 0;
  let rangeStart = shortRange.start;
  let rangeEnd = shortRange.end;

  const makeResult = (
    overrideStatus?: CalendarReminderPushWarmStatus,
  ): WarmCalendarReminderPushResult => {
    const status: CalendarReminderPushWarmStatus =
      overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
    return {
      status,
      timezone,
      reference,
      resolvedEventId,
      resolvedOccurrence,
      notificationResolved,
      eventCached,
      calendarsCount,
      occurrencesCached,
      eventsHydrated,
      birthdaysCount,
      rangeStart,
      rangeEnd,
      stoppedOnDiskFull: run.diskFullGuard.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted(),
      failedSteps,
    };
  };

  const resultForFatal = (fatal: FatalStepErrorOutcome): WarmCalendarReminderPushResult | null => {
    if (!fatal) {
      return null;
    }
    return fatal === 'stopped' ? makeResult() : makeResult(fatal);
  };

  try {
    if (!isValidCalendarPushReference(reference)) {
      return makeResult('not_found');
    }
    if (run.shouldStop()) {
      return makeResult();
    }

    timezone = await resolvePrefetchTimeZone(deps, options.timezone, run.signal);
    shortRange = resolveCalendarPrefetchRange(nowMs, timezone, 'short');
    rangeStart = shortRange.start;
    rangeEnd = shortRange.end;
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Resolve opaque push reference (`GET /api/v1/push/notifications/{id}?type=calendar_reminder`)
    const apiClient = selectCalendarApiClient(deps, run.clientMode);
    try {
      const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
        params: {
          path: { id: reference },
          query: { type: 'calendar_reminder' },
        },
        signal: run.signal,
      });
      if (run.shouldStop()) {
        return makeResult();
      }
      if (refRes.response.status === 426) {
        const details = await extractAppTooOldFromResponse(refRes.response, refRes.error);
        options.onAppTooOld?.(details);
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
        const resolvedTarget = resolveCalendarPushTarget({
          url: detail.url,
          target_kind: detail.target_kind,
          target_id: detail.target_id,
          occurrence: detail.occurrence,
          event_type: detail.event_type ?? detail.type ?? 'calendar_reminder',
        });
        if (resolvedTarget) {
          resolvedEventId = resolvedTarget.id;
          resolvedOccurrence = resolvedTarget.occurrence ?? null;
        } else if (
          !isKnownNonCalendarPushKind(detail.target_kind) &&
          typeof detail.id === 'string' &&
          isValidCalendarEventTargetId(detail.id.trim())
        ) {
          resolvedEventId = detail.id.trim();
          resolvedOccurrence =
            typeof detail.occurrence === 'string' && detail.occurrence.trim()
              ? detail.occurrence.trim()
              : null;
        }
      }
    } catch {
      if (run.shouldStop()) {
        return makeResult();
      }
      failedSteps.push('push:reference');
      return makeResult('failed');
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 2. Warm the exact referenced event and specific occurrence detail FIRST
    //    so an immediate notification tap or OS wake expiry lands on a hot SQLite record.
    if (!referenceNotFound && !notificationResolved && resolvedEventId && !run.shouldStop()) {
      try {
        const detailRes = await fetchEventDetailInStore(deps, resolvedEventId, {
          ...(resolvedOccurrence ? { recurrenceId: resolvedOccurrence } : {}),
          client: run.clientMode,
          priority: 'background',
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          now: resolveExplicitNowIso(options.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!detailRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          if (detailRes.cacheWriteOutcome === 'failed') {
            failedSteps.push(`calendar:event:${resolvedEventId}`);
          }
        } else {
          eventCached = true;
          eventsHydrated += 1;
          const doc = detailRes.data;
          if (
            !(await run.emitStep({
              kind: 'eventDetail',
              eventId: doc.id,
              requestedRecurrenceId: resolvedOccurrence ?? doc.recurrence_id ?? '',
              document: doc,
              latestSeq: detailRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        if (!(isAPIError(error) && error.status === 404)) {
          failedSteps.push(`calendar:event:${resolvedEventId}`);
        }
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 3. Warm Calendars and short near-window occurrences (NEVER passing `targetEventIds`
    //    so recurring series never widen a short push wake to ±1y).
    const calRes = await prefetchCalendarBackgroundInStore(deps, {
      capabilities: options.capabilities,
      timezone,
      budget: 'short',
      signal: run.signal,
      now: options.now,
      diskFullGuard: run.diskFullGuard,
      client: run.clientMode,
      isForeground: options.isForeground,
      shouldDeferForForeground: options.shouldDeferForForeground,
      shouldAbort: options.shouldAbort,
      onStep: options.onStep,
      onAppTooOld: options.onAppTooOld,
    });
    calendarsCount = calRes.calendarsCount;
    occurrencesCached = calRes.occurrencesCached;
    eventsHydrated += calRes.eventsHydrated;
    birthdaysCount = calRes.birthdaysCount;
    rangeStart = calRes.rangeStart;
    rangeEnd = calRes.rangeEnd;
    failedSteps.push(...calRes.failedSteps);

    if (
      calRes.status === 'app_too_old' ||
      calRes.status === 'unauthorized' ||
      calRes.status === 'deferred_foreground' ||
      calRes.status === 'stale_generation' ||
      calRes.status === 'disk_full' ||
      calRes.status === 'aborted'
    ) {
      return makeResult(calRes.status);
    }
    if (run.shouldStop()) {
      return makeResult();
    }
    if (referenceNotFound) {
      return makeResult('not_found');
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}
