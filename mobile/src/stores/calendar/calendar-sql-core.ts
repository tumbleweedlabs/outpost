import { LATEST_SEQ_HEADER, parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import { wallClockToInstant } from '../../calendar-primitives/timezone';
import type {
  BirthdayOccurrence,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import { isValidCivilDate } from '../../calendar-primitives/wall-clock';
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
   * When `overrideNow` is explicitly provided (e.g. deterministic tests), returns that
   * exact timestamp while advancing the internal floor if `overrideNow` is newer.
   */
  next(overrideNow?: string): string;
}

export interface CalendarReadFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities?: () => CapabilitySource;
  readonly watermarkClock: MonotonicWatermarkClock;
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
        const trimmed = overrideNow.trim();
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > lastMs) {
          lastMs = Math.floor(parsed);
        }
        return trimmed;
      }

      const raw = nowMs();
      const wallMs = Number.isFinite(raw) ? Math.floor(raw) : Date.now();
      const nextMs = wallMs > lastMs ? wallMs : lastMs + 1;
      lastMs = nextMs;
      return new Date(nextMs).toISOString();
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

function isCalendarResourceArray(value: unknown): value is readonly CalendarResource[] {
  return Array.isArray(value) && value.every(isCalendarResourceEntry);
}

export const CACHED_CALENDARS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<
  readonly CalendarResource[]
> = {
  validate: isCalendarResourceArray,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && Array.isArray(raw.calendars)) {
      return {
        value: raw.calendars as readonly CalendarResource[],
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

function isBirthdayOccurrenceEntry(value: unknown): value is BirthdayOccurrence {
  return (
    isPlainRecord(value) && typeof value.contact_id === 'string' && typeof value.date === 'string'
  );
}

function isBirthdayOccurrenceArray(value: unknown): value is readonly BirthdayOccurrence[] {
  return Array.isArray(value) && value.every(isBirthdayOccurrenceEntry);
}

export const CACHED_BIRTHDAYS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<
  readonly BirthdayOccurrence[]
> = {
  validate: isBirthdayOccurrenceArray,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && Array.isArray(raw.items)) {
      return {
        value: raw.items as readonly BirthdayOccurrence[],
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

export function readCachedCalendarsEnvelope(
  cache: CacheStore,
): Promise<ReadCacheValueEnvelopeResult<readonly CalendarResource[]> | null> {
  return readCacheValueEnvelope(
    cache,
    CALENDAR_CACHED_CALENDARS_KEY,
    CACHED_CALENDARS_ENVELOPE_OPTIONS,
  );
}

export function readCachedCalendarsEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<ReadCacheValueEnvelopeResult<readonly CalendarResource[]> | null> {
  return readCacheValueEnvelopeTx(
    db,
    CALENDAR_CACHED_CALENDARS_KEY,
    CACHED_CALENDARS_ENVELOPE_OPTIONS,
  );
}

export function writeCachedCalendarsEnvelopeTx(
  tx: SqliteTransaction,
  calendars: readonly CalendarResource[],
  now: string,
): Promise<void> {
  return writeCacheValueEnvelopeTx(tx, CALENDAR_CACHED_CALENDARS_KEY, calendars, { now });
}

export function readCachedBirthdaysEnvelope(
  cache: CacheStore,
): Promise<ReadCacheValueEnvelopeResult<readonly BirthdayOccurrence[]> | null> {
  return readCacheValueEnvelope(
    cache,
    CALENDAR_CACHED_BIRTHDAYS_KEY,
    CACHED_BIRTHDAYS_ENVELOPE_OPTIONS,
  );
}

export function readCachedBirthdaysEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<ReadCacheValueEnvelopeResult<readonly BirthdayOccurrence[]> | null> {
  return readCacheValueEnvelopeTx(
    db,
    CALENDAR_CACHED_BIRTHDAYS_KEY,
    CACHED_BIRTHDAYS_ENVELOPE_OPTIONS,
  );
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
