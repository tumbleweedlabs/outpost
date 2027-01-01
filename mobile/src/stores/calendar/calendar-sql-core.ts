import { LATEST_SEQ_HEADER, parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import {
  instantToWallClock,
  isValidTimeZone,
  normalizeTimeZone,
  wallClockToInstant,
} from '../../calendar-primitives/timezone';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { CacheOperationPriority, CacheStore } from '../../storage/cache-db';
import type { SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import {
  readCacheValueEnvelope,
  readCacheValueEnvelopeTx,
  writeCacheValueEnvelopeTx,
  type ReadCacheValueEnvelopeOptions,
  type ReadCacheValueEnvelopeResult,
} from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';

export const CALENDAR_CACHED_CALENDARS_KEY = 'calendar:cached:calendars';
export const CALENDAR_CACHED_BIRTHDAYS_KEY = 'calendar:cached:birthdays';

/** Max inclusive span per legacy `/api/v1/calendar/birthdays` request (legacy API limit is 61 days). */
export const MAX_BIRTHDAY_CHUNK_DAYS = 60;
/** Max inclusive span per batched `/api/v1/calendar/birthdays` request (`calendar_occurrence_batch`). */
export const MAX_BATCHED_BIRTHDAY_CHUNK_DAYS = 369;
/** Page limit on batched `/api/v1/calendar/birthdays` requests (`calendar_occurrence_batch`). */
export const BATCHED_BIRTHDAY_PAGE_LIMIT = 200;

/** Max days per legacy `/api/v1/calendar/occurrences` request (legacy API limit is 93). */
export const MAX_OCCURRENCE_CHUNK_DAYS = 90;
/** Max days per batched `/api/v1/calendar/occurrences` request (`calendar_occurrence_batch`). */
export const MAX_BATCHED_OCCURRENCE_CHUNK_DAYS = 370;
/** Page limit on batched `/api/v1/calendar/occurrences` requests (`calendar_occurrence_batch`). */
export const BATCHED_OCCURRENCE_PAGE_LIMIT = 1000;

export const SQL_IN_CHUNK_LIMIT = 200;
export const CALENDAR_DAY_MS = 24 * 60 * 60 * 1000;
export const ZONED_TIMESTAMP_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

export type CalendarStoreApiClientMode = 'foreground' | 'background';
export type CalendarStoreCacheWriteOutcome = 'committed' | 'scheduled' | 'skipped' | 'failed';

export interface CalendarStoreFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  /** `true` when the local SQLite cache write for this fetch committed cleanly. */
  readonly cacheCommitted: boolean;
  /** Detailed local SQLite write status for this fetch. */
  readonly cacheWriteOutcome: CalendarStoreCacheWriteOutcome;
}

export interface CalendarStoreFetchOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: CalendarStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
}

export interface CalendarCacheWriteStepStatus {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
}

export interface MonotonicWatermarkClock {
  /**
   * Returns a strictly monotonic ISO-8601 UTC watermark string (`YYYY-MM-DDTHH:mm:ss.sssZ`),
   * combining wall-clock time with an in-session +1ms increment so same-millisecond
   * requests and backward clock jumps remain strictly ordered in SQLite TEXT comparisons.
   *
   * When a valid `overrideNow` is explicitly provided (e.g. deterministic tests),
   * canonicalizes it to 24-char UTC ISO (`YYYY-MM-DDTHH:mm:ss.sssZ`) while advancing
   * the internal floor if newer. Invalid override strings fall back to the monotonic tick.
   */
  next(overrideNow?: string): string;
}

export interface CivilDateRange {
  readonly from: string;
  readonly to: string;
}

export interface BirthdayRangeWatermarkTracker {
  /**
   * Subtracts any committed `[from, to]` intervals for `generation` whose watermark
   * is strictly newer than `requestStartedAt`, returning the remaining uncovered
   * civil-date sub-ranges that `requestStartedAt` may safely replace.
   */
  computeUncoveredSubRanges(
    from: string,
    to: string,
    requestStartedAt: string,
    generation: number,
  ): readonly CivilDateRange[];
  /**
   * Records committed sub-ranges for `generation` at `requestStartedAt`, pruning
   * older entries subsumed by newer watermarks and resetting on rebuild generation changes.
   */
  recordCommittedRanges(
    ranges: readonly CivilDateRange[],
    requestStartedAt: string,
    generation: number,
  ): void;
}

export interface OccurrenceSweepWatermarkTracker {
  /**
   * Returns `true` when an occurrence interval `[startMs, endMs)` overlaps a
   * completed inner-intersection sweep recorded for `generation` whose
   * `runStartedAt` watermark is strictly newer than `requestStartedAt`.
   */
  isIntervalSweptAfter(
    startMs: number,
    endMs: number,
    requestStartedAt: string,
    generation: number,
  ): boolean;
  /**
   * Records a completed inner-intersection sweep `[startMs, endMs)` at
   * `runStartedAt` for `generation`, trimming older-or-equal subsumed intervals
   * and resetting automatically on rebuild generation changes.
   */
  recordCompletedSweep(
    startMs: number,
    endMs: number,
    runStartedAt: string,
    generation: number,
  ): void;
}

export interface CalendarReadFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities?: () => CapabilitySource;
  readonly watermarkClock: MonotonicWatermarkClock;
  readonly birthdayRangeWatermarks: BirthdayRangeWatermarkTracker;
  readonly occurrenceSweepWatermarks: OccurrenceSweepWatermarkTracker;
  readonly onBackgroundError?: (error: unknown) => void;
}

export type PersistCalendarCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

export interface PreparedCalendarOccurrenceRow {
  readonly occurrenceKey: string;
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly payload: CalendarEventResource;
  readonly etag: string | null;
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

export function dedupeStrings(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Creates a store-scoped monotonic ISO watermark generator.
 * Always emits canonical 24-char `YYYY-MM-DDTHH:mm:ss.sssZ` timestamps so SQLite
 * TEXT comparisons remain exact against both store-written and legacy ISO timestamps.
 */
export function createMonotonicWatermarkClock(
  nowMs: () => number = () => Date.now(),
): MonotonicWatermarkClock {
  let lastMs = Number.NEGATIVE_INFINITY;

  return {
    next(overrideNow?: string): string {
      if (typeof overrideNow === 'string' && overrideNow.trim().length > 0) {
        const parsed = Date.parse(overrideNow.trim());
        if (Number.isFinite(parsed)) {
          const ms = Math.floor(parsed);
          if (ms > lastMs) {
            lastMs = ms;
          }
          return new Date(ms).toISOString();
        }
      }

      const raw = nowMs();
      const wallMs = Number.isFinite(raw) ? Math.floor(raw) : Date.now();
      const nextMs = wallMs > lastMs ? wallMs : lastMs + 1;
      lastMs = nextMs;
      return new Date(nextMs).toISOString();
    },
  };
}

interface RecordedBirthdayRangeWatermark {
  readonly from: string;
  readonly to: string;
  readonly watermark: string;
}

const MAX_BIRTHDAY_WATERMARK_ENTRIES = 256;

function subtractCivilDateRange(
  ranges: readonly CivilDateRange[],
  subtract: CivilDateRange,
): CivilDateRange[] {
  const next: CivilDateRange[] = [];
  for (const current of ranges) {
    if (subtract.to < current.from || subtract.from > current.to) {
      next.push(current);
      continue;
    }
    if (subtract.from > current.from) {
      const leftEnd = addCivilDays(subtract.from, -1);
      if (leftEnd && leftEnd >= current.from) {
        next.push({ from: current.from, to: leftEnd });
      }
    }
    if (subtract.to < current.to) {
      const rightStart = addCivilDays(subtract.to, 1);
      if (rightStart && rightStart <= current.to) {
        next.push({ from: rightStart, to: current.to });
      }
    }
  }
  return next;
}

/**
 * Tracks committed Birthdays civil-date ranges and their `requestStartedAt`
 * watermarks per cache rebuild generation so out-of-order overlapping
 * `fetchBirthdaysRange` completions never overwrite newer dates while still
 * allowing non-overlapping sub-ranges to merge cleanly.
 */
export function createBirthdayRangeWatermarkTracker(): BirthdayRangeWatermarkTracker {
  let trackedGeneration: number | null = null;
  let entries: RecordedBirthdayRangeWatermark[] = [];

  function syncGeneration(generation: number): void {
    if (trackedGeneration !== generation) {
      trackedGeneration = generation;
      entries = [];
    }
  }

  return {
    computeUncoveredSubRanges(
      from: string,
      to: string,
      requestStartedAt: string,
      generation: number,
    ): readonly CivilDateRange[] {
      syncGeneration(generation);
      if (!isValidCivilDate(from) || !isValidCivilDate(to) || from > to) {
        return [];
      }
      let uncovered: CivilDateRange[] = [{ from, to }];
      for (const entry of entries) {
        if (entry.watermark > requestStartedAt) {
          uncovered = subtractCivilDateRange(uncovered, entry);
          if (uncovered.length === 0) {
            return [];
          }
        }
      }
      return uncovered;
    },

    recordCommittedRanges(
      ranges: readonly CivilDateRange[],
      requestStartedAt: string,
      generation: number,
    ): void {
      syncGeneration(generation);
      if (ranges.length === 0) {
        return;
      }

      // Trim any older-or-equal tracked intervals that are now superseded by `ranges`.
      let updated: RecordedBirthdayRangeWatermark[] = [];
      for (const existing of entries) {
        if (existing.watermark <= requestStartedAt) {
          let remaining: CivilDateRange[] = [{ from: existing.from, to: existing.to }];
          for (const added of ranges) {
            remaining = subtractCivilDateRange(remaining, added);
            if (remaining.length === 0) {
              break;
            }
          }
          for (const piece of remaining) {
            updated.push({ from: piece.from, to: piece.to, watermark: existing.watermark });
          }
        } else {
          updated.push(existing);
        }
      }

      for (const range of ranges) {
        if (isValidCivilDate(range.from) && isValidCivilDate(range.to) && range.from <= range.to) {
          updated.push({ from: range.from, to: range.to, watermark: requestStartedAt });
        }
      }

      if (updated.length > MAX_BIRTHDAY_WATERMARK_ENTRIES) {
        updated.sort((a, b) =>
          a.watermark === b.watermark
            ? a.from.localeCompare(b.from)
            : b.watermark.localeCompare(a.watermark),
        );
        updated = updated.slice(0, MAX_BIRTHDAY_WATERMARK_ENTRIES);
      }

      entries = updated;
    },
  };
}

interface RecordedOccurrenceSweepWatermark {
  readonly startMs: number;
  readonly endMs: number;
  readonly watermark: string;
}

const MAX_OCCURRENCE_SWEEP_WATERMARK_ENTRIES = 256;

function subtractMsInterval(
  ranges: readonly { readonly startMs: number; readonly endMs: number }[],
  subtract: { readonly startMs: number; readonly endMs: number },
): { readonly startMs: number; readonly endMs: number }[] {
  const next: { readonly startMs: number; readonly endMs: number }[] = [];
  for (const current of ranges) {
    if (subtract.endMs <= current.startMs || subtract.startMs >= current.endMs) {
      next.push(current);
      continue;
    }
    if (subtract.startMs > current.startMs) {
      next.push({ startMs: current.startMs, endMs: subtract.startMs });
    }
    if (subtract.endMs < current.endMs) {
      next.push({ startMs: subtract.endMs, endMs: current.endMs });
    }
  }
  return next;
}

/**
 * Tracks completed occurrence inner-intersection sweeps `[startMs, endMs)` and
 * their `runStartedAt` watermarks per cache rebuild generation so a slow older
 * `fetchOccurrencesRange` completing after a newer fetch swept a deleted event
 * cannot resurrect that event in `calendar_cached_occurrences` or
 * `calendar_search_items`.
 */
export function createOccurrenceSweepWatermarkTracker(): OccurrenceSweepWatermarkTracker {
  let trackedGeneration: number | null = null;
  let entries: RecordedOccurrenceSweepWatermark[] = [];

  function syncGeneration(generation: number): void {
    if (trackedGeneration !== generation) {
      trackedGeneration = generation;
      entries = [];
    }
  }

  return {
    isIntervalSweptAfter(
      startMs: number,
      endMs: number,
      requestStartedAt: string,
      generation: number,
    ): boolean {
      syncGeneration(generation);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        return false;
      }
      for (const entry of entries) {
        if (entry.watermark > requestStartedAt && startMs < entry.endMs && endMs > entry.startMs) {
          return true;
        }
      }
      return false;
    },

    recordCompletedSweep(
      startMs: number,
      endMs: number,
      runStartedAt: string,
      generation: number,
    ): void {
      syncGeneration(generation);
      const safeStart = Math.floor(startMs);
      const safeEnd = Math.floor(endMs);
      const watermark = runStartedAt.trim();
      if (
        !watermark ||
        !Number.isFinite(safeStart) ||
        !Number.isFinite(safeEnd) ||
        safeEnd <= safeStart
      ) {
        return;
      }

      const added = { startMs: safeStart, endMs: safeEnd };
      let updated: RecordedOccurrenceSweepWatermark[] = [];
      for (const existing of entries) {
        if (existing.watermark <= watermark) {
          const remaining = subtractMsInterval(
            [{ startMs: existing.startMs, endMs: existing.endMs }],
            added,
          );
          for (const piece of remaining) {
            updated.push({
              startMs: piece.startMs,
              endMs: piece.endMs,
              watermark: existing.watermark,
            });
          }
        } else {
          updated.push(existing);
        }
      }

      updated.push({ startMs: safeStart, endMs: safeEnd, watermark });

      if (updated.length > MAX_OCCURRENCE_SWEEP_WATERMARK_ENTRIES) {
        updated.sort((a, b) =>
          a.watermark === b.watermark
            ? a.startMs - b.startMs
            : b.watermark.localeCompare(a.watermark),
        );
        updated = updated.slice(0, MAX_OCCURRENCE_SWEEP_WATERMARK_ENTRIES);
      }

      entries = updated;
    },
  };
}

export function selectCalendarApiClient(
  deps: Pick<CalendarReadFetchDeps, 'apiClient' | 'backgroundApiClient'>,
  mode: CalendarStoreApiClientMode | undefined,
): OutpostApiClient {
  return mode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

export function resolveCalendarWritePriority(
  options: Pick<CalendarStoreFetchOptions, 'priority'> | undefined,
  defaultPriority: CacheOperationPriority,
): CacheOperationPriority {
  return options?.priority ?? defaultPriority;
}

export function extractCalendarLatestSeq(
  response: { readonly headers?: { get?(name: string): string | null } } | undefined,
): bigint | undefined {
  return parseLatestSeq(response?.headers?.get?.(LATEST_SEQ_HEADER));
}

export function mergeCalendarLatestSeq(
  current: bigint | undefined,
  candidate: bigint | undefined,
): bigint | undefined {
  if (candidate === undefined) {
    return current;
  }
  if (current === undefined || candidate < current) {
    return candidate;
  }
  return current;
}

export function formatCalendarLatestSeq(seq: bigint | undefined): string | null {
  return seq !== undefined ? seq.toString() : null;
}

/**
 * Schedules or awaits a local Calendar cache write while containing non-disk-full
 * SQLite errors so live server responses are never rejected by transient cache failures.
 */
export async function persistCalendarCacheWriteSafely<T = void>(
  deps: Pick<CalendarReadFetchDeps, 'core' | 'onBackgroundError'>,
  laneKey: string,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistCalendarCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(laneKey, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(laneKey, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

export function resolveCalendarPersistedWriteStatus(
  persisted: PersistCalendarCacheWriteResult<CalendarCacheWriteStepStatus>,
): {
  readonly cacheCommitted: boolean;
  readonly cacheWriteOutcome: CalendarStoreCacheWriteOutcome;
} {
  if (persisted.kind === 'scheduled') {
    return { cacheCommitted: false, cacheWriteOutcome: 'scheduled' };
  }
  if (persisted.kind === 'error') {
    return { cacheCommitted: false, cacheWriteOutcome: 'failed' };
  }
  if (!persisted.outcome.ok) {
    return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }
  if (persisted.outcome.value.committed) {
    return { cacheCommitted: true, cacheWriteOutcome: 'committed' };
  }
  return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
}

/* -------------------------------------------------------------------------- */
/* `cache_values` decoders & writers (Calendars & Birthdays)                  */
/* -------------------------------------------------------------------------- */

function isCalendarResourceEntry(value: unknown): value is CalendarResource {
  return isPlainRecord(value) && typeof value.id === 'string' && typeof value.name === 'string';
}

const RAW_CALENDARS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<readonly unknown[]> = {
  validate: (value): value is readonly unknown[] => Array.isArray(value),
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && Array.isArray(raw.calendars)) {
      return {
        value: raw.calendars,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

function sanitizeCachedCalendarsEnvelope(
  rawEnvelope: ReadCacheValueEnvelopeResult<readonly unknown[]> | null,
): ReadCacheValueEnvelopeResult<readonly CalendarResource[]> | null {
  if (!rawEnvelope) {
    return null;
  }
  const valid = rawEnvelope.value.filter(isCalendarResourceEntry);
  if (rawEnvelope.value.length > 0 && valid.length === 0) {
    return null;
  }
  return {
    ...rawEnvelope,
    value: valid,
  };
}

function isBirthdayOccurrenceEntry(value: unknown): value is BirthdayOccurrence {
  return (
    isPlainRecord(value) && typeof value.contact_id === 'string' && typeof value.date === 'string'
  );
}

const RAW_BIRTHDAYS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<readonly unknown[]> = {
  validate: (value): value is readonly unknown[] => Array.isArray(value),
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && Array.isArray(raw.items)) {
      return {
        value: raw.items,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

function sanitizeCachedBirthdaysEnvelope(
  rawEnvelope: ReadCacheValueEnvelopeResult<readonly unknown[]> | null,
): ReadCacheValueEnvelopeResult<readonly BirthdayOccurrence[]> | null {
  if (!rawEnvelope) {
    return null;
  }
  return {
    ...rawEnvelope,
    value: rawEnvelope.value.filter(isBirthdayOccurrenceEntry),
  };
}

export async function readCachedCalendarsEnvelope(
  cache: CacheStore,
): Promise<ReadCacheValueEnvelopeResult<readonly CalendarResource[]> | null> {
  const raw = await readCacheValueEnvelope(
    cache,
    CALENDAR_CACHED_CALENDARS_KEY,
    RAW_CALENDARS_ENVELOPE_OPTIONS,
  );
  return sanitizeCachedCalendarsEnvelope(raw);
}

export async function readCachedCalendarsEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<ReadCacheValueEnvelopeResult<readonly CalendarResource[]> | null> {
  const raw = await readCacheValueEnvelopeTx(
    db,
    CALENDAR_CACHED_CALENDARS_KEY,
    RAW_CALENDARS_ENVELOPE_OPTIONS,
  );
  return sanitizeCachedCalendarsEnvelope(raw);
}

export function writeCachedCalendarsEnvelopeTx(
  tx: SqliteTransaction,
  calendars: readonly CalendarResource[],
  now: string,
): Promise<void> {
  return writeCacheValueEnvelopeTx(tx, CALENDAR_CACHED_CALENDARS_KEY, calendars, { now });
}

export async function readCachedBirthdaysEnvelope(
  cache: CacheStore,
): Promise<ReadCacheValueEnvelopeResult<readonly BirthdayOccurrence[]> | null> {
  const raw = await readCacheValueEnvelope(
    cache,
    CALENDAR_CACHED_BIRTHDAYS_KEY,
    RAW_BIRTHDAYS_ENVELOPE_OPTIONS,
  );
  return sanitizeCachedBirthdaysEnvelope(raw);
}

export async function readCachedBirthdaysEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<ReadCacheValueEnvelopeResult<readonly BirthdayOccurrence[]> | null> {
  const raw = await readCacheValueEnvelopeTx(
    db,
    CALENDAR_CACHED_BIRTHDAYS_KEY,
    RAW_BIRTHDAYS_ENVELOPE_OPTIONS,
  );
  return sanitizeCachedBirthdaysEnvelope(raw);
}

export function writeCachedBirthdaysEnvelopeTx(
  tx: SqliteTransaction,
  birthdays: readonly BirthdayOccurrence[],
  now: string,
): Promise<void> {
  return writeCacheValueEnvelopeTx(tx, CALENDAR_CACHED_BIRTHDAYS_KEY, birthdays, { now });
}

/* -------------------------------------------------------------------------- */
/* Shared Calendar SQL & Fence Helpers (reused by #1714–#1716)                */
/* -------------------------------------------------------------------------- */

export function buildCalendarOccurrenceCacheKey(input: {
  readonly calendarId: string;
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly startIso: string;
}): string {
  return `${input.calendarId.trim()}|${input.eventId.trim()}|${(input.recurrenceId ?? '').trim()}|${input.startIso.trim()}`;
}

export function toPreparedCalendarOccurrenceRow(
  item: CalendarEventResource,
  timezone: string,
): PreparedCalendarOccurrenceRow | null {
  const eventId = item.id.trim();
  const calendarId = item.calendar_id.trim();
  const rawStart = item.start.trim();
  const rawEnd = item.end.trim();
  if (!eventId || !calendarId || !rawStart) {
    return null;
  }

  const recurrenceId = (item.recurrence_id ?? '').trim();
  const allDay = isValidCivilDate(rawStart);

  let startMs: number;
  let endMs: number;
  if (allDay) {
    startMs = Date.parse(`${rawStart}T00:00:00.000Z`);
    endMs = isValidCivilDate(rawEnd)
      ? Date.parse(`${rawEnd}T00:00:00.000Z`)
      : startMs + CALENDAR_DAY_MS;
  } else if (ZONED_TIMESTAMP_SUFFIX_RE.test(rawStart)) {
    startMs = Date.parse(rawStart);
    endMs = ZONED_TIMESTAMP_SUFFIX_RE.test(rawEnd) ? Date.parse(rawEnd) : startMs + 1;
  } else {
    const zone = item.start_zone?.trim() || timezone;
    let parsedStart = Number.NaN;
    let parsedEnd = Number.NaN;
    try {
      parsedStart = wallClockToInstant(rawStart, zone);
      parsedEnd = rawEnd ? wallClockToInstant(rawEnd, zone) : Number.NaN;
    } catch {
      parsedStart = Number.NaN;
      parsedEnd = Number.NaN;
    }
    startMs = Number.isFinite(parsedStart) ? parsedStart : Date.parse(`${rawStart}Z`);
    endMs = Number.isFinite(parsedEnd)
      ? parsedEnd
      : rawEnd
        ? Date.parse(`${rawEnd}Z`)
        : startMs + 1;
  }

  const safeStartMs = Number.isFinite(startMs) ? Math.floor(startMs) : 0;
  const safeEndMs =
    Number.isFinite(endMs) && endMs > safeStartMs ? Math.floor(endMs) : safeStartMs + 1;
  const endIso = rawEnd || rawStart;

  return {
    occurrenceKey: buildCalendarOccurrenceCacheKey({
      calendarId,
      eventId,
      recurrenceId,
      startIso: rawStart,
    }),
    eventId,
    recurrenceId,
    calendarId,
    startIso: rawStart,
    endIso,
    startMs: safeStartMs,
    endMs: safeEndMs,
    allDay,
    payload: item,
    etag: item.etag || null,
  };
}

/**
 * Checks both `('calendar', eventId)` and `('calendar', calendarId)` tombstone
 * fences so deleting either a single Event or an entire Calendar (O(1) calendar
 * fence) blocks stale pre-delete fetches from resurrecting rows.
 */
export function isCalendarEntityFencedForToken(
  fences: TombstoneFenceRegistry,
  target: { readonly eventId?: string | null; readonly calendarId?: string | null },
  fetchToken: FenceToken,
): boolean {
  const eventId = target.eventId?.trim() ?? '';
  if (eventId && fences.isIdFenced('calendar', eventId, fetchToken)) {
    return true;
  }
  const calendarId = target.calendarId?.trim() ?? '';
  if (calendarId && fences.isIdFenced('calendar', calendarId, fetchToken)) {
    return true;
  }
  return false;
}

export function dedupeStringsCaseInsensitive(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function canonicalizeIsoWatermark(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const parsed = Date.parse(raw.trim());
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return new Date(Math.floor(parsed)).toISOString();
}

export function normalizeFloatingDateTime(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00`;
  }
  return trimmed;
}

export interface RecurringMasterStartRowLike {
  readonly starts_at: string;
  readonly wall_start: string;
  readonly timezone: string;
  readonly excluded_dates_json: string;
}

/**
 * Returns `true` when a recurring master row's own `starts_at` / `wall_start`
 * is excluded by `excluded_dates_json` (handling civil-date EXDATEs in the
 * event's local timezone as well as exact/UTC instant EXDATEs).
 */
export function isRecurringMasterStartExcluded(
  row: RecurringMasterStartRowLike,
  resolvedStart: string,
  isAllDay: boolean,
): boolean {
  const excludedDates = parseJsonStringArray(row.excluded_dates_json);
  if (excludedDates.length === 0) {
    return false;
  }

  const startsAt = row.starts_at.trim();
  const wallStart = row.wall_start.trim();
  const exactCandidates = new Set<string>();
  const civilDateCandidates = new Set<string>();
  const instantMsCandidates = new Set<number>();

  const registerExactAndInstant = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    exactCandidates.add(trimmed);
    exactCandidates.add(normalizeFloatingDateTime(trimmed));
    if (ZONED_TIMESTAMP_SUFFIX_RE.test(trimmed)) {
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs)) {
        instantMsCandidates.add(parsedMs);
      }
    }
  };

  registerExactAndInstant(resolvedStart);
  registerExactAndInstant(startsAt);
  registerExactAndInstant(wallStart);

  if (isAllDay) {
    const datePrefix = resolvedStart.slice(0, 10);
    if (isValidCivilDate(datePrefix)) {
      civilDateCandidates.add(datePrefix);
    }
  } else {
    const wallPrefix = wallStart.slice(0, 10);
    if (isValidCivilDate(wallPrefix)) {
      civilDateCandidates.add(wallPrefix);
    } else if (
      row.timezone.trim() &&
      isValidTimeZone(row.timezone) &&
      startsAt &&
      ZONED_TIMESTAMP_SUFFIX_RE.test(startsAt)
    ) {
      const parsedMs = Date.parse(startsAt);
      if (Number.isFinite(parsedMs)) {
        const projectedWall = instantToWallClock(parsedMs, normalizeTimeZone(row.timezone));
        registerExactAndInstant(projectedWall);
        const projectedDate = projectedWall.slice(0, 10);
        if (isValidCivilDate(projectedDate)) {
          civilDateCandidates.add(projectedDate);
        }
      }
    } else {
      const fallbackPrefix = (resolvedStart || startsAt).slice(0, 10);
      if (isValidCivilDate(fallbackPrefix)) {
        civilDateCandidates.add(fallbackPrefix);
      }
    }
  }

  for (const rawEx of excludedDates) {
    const ex = rawEx.trim();
    if (!ex) {
      continue;
    }
    if (isValidCivilDate(ex)) {
      if (civilDateCandidates.has(ex)) {
        return true;
      }
      continue;
    }
    if (exactCandidates.has(ex) || exactCandidates.has(normalizeFloatingDateTime(ex))) {
      return true;
    }
    if (ZONED_TIMESTAMP_SUFFIX_RE.test(ex)) {
      const exMs = Date.parse(ex);
      if (Number.isFinite(exMs) && instantMsCandidates.has(exMs)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Loads a `calendarId -> calendarName` lookup map from `calendar:cached:calendars`
 * inside an open SQLite executor so occurrence/detail writers can automatically
 * populate `calendar_search_items.calendar_name` when callers omit an explicit map.
 */
export async function loadCachedCalendarNameMapTx(
  db: SqliteQueryExecutor,
): Promise<ReadonlyMap<string, string>> {
  const envelope = await readCachedCalendarsEnvelopeTx(db);
  const map = new Map<string, string>();
  if (envelope) {
    for (const cal of envelope.value) {
      const id = cal.id.trim();
      const name = cal.name.trim();
      if (id && name) {
        map.set(id, name);
      }
    }
  }
  return map;
}
