import {
  isAPIError,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import { supportsCalendarOccurrenceBatch, type CapabilitySource } from '../../auth/capabilities';
import { wallClockToInstant } from '../../calendar-primitives/timezone';
import type { CalendarResource } from '../../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../../calendar-primitives/wall-clock';
import {
  deleteCachedCalendarEvent,
  runWithDiskFullGuard,
  upsertCachedCalendarEvents,
  type CacheStore,
  type CalendarCachedOccurrenceInput,
  type DiskFullGuard,
  type SqliteRow,
} from '../../storage';

import {
  CALENDAR_COLOR_PALETTE,
  DEFAULT_CALENDAR_COLOR,
  type BirthdayOccurrence,
  type CalendarEventResource,
} from './calendar-projection';
import { CALENDAR_QUERY_KEYS } from './query-keys';

export { CALENDAR_QUERY_KEYS };

export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

export interface CalendarOccurrencesRangeResult {
  readonly items: readonly CalendarEventResource[];
  readonly incomplete: boolean;
}

/** Max inclusive span per legacy `/api/v1/calendar/birthdays` request (legacy API limit is 61 days after `from`). */
const MAX_BIRTHDAY_CHUNK_DAYS = 60;
/** Max inclusive span per batched `/api/v1/calendar/birthdays` request (`calendar_occurrence_batch`, 370 inclusive days). */
const MAX_BATCHED_BIRTHDAY_CHUNK_DAYS = 369;
/** Page limit on batched `/api/v1/calendar/birthdays` requests (`calendar_occurrence_batch`). */
const BATCHED_BIRTHDAY_PAGE_LIMIT = 200;

export const CALENDAR_CACHED_CALENDARS_KEY = 'calendar:cached:calendars';
export const CALENDAR_CACHED_BIRTHDAYS_KEY = 'calendar:cached:birthdays';
const CALENDAR_DAY_MS = 24 * 60 * 60 * 1000;
const ZONED_TIMESTAMP_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

const calendarCacheWriteLanesByStore = new WeakMap<CacheStore, Map<string, Promise<void>>>();

export function enqueueCalendarCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  task: () => Promise<void>,
): Promise<void> {
  let lanes = calendarCacheWriteLanesByStore.get(cacheStore);
  if (!lanes) {
    lanes = new Map();
    calendarCacheWriteLanesByStore.set(cacheStore, lanes);
  }
  const prev = lanes.get(laneKey) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(task)
    .catch(() => undefined);
  lanes.set(laneKey, next);
  return next;
}

export function scheduleOrAwaitCalendarCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  background: true,
  task: () => Promise<void>,
): void;
export function scheduleOrAwaitCalendarCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  background: boolean | undefined,
  task: () => Promise<void>,
): Promise<void> | void;
export function scheduleOrAwaitCalendarCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  background: boolean | undefined,
  task: () => Promise<void>,
): Promise<void> | void {
  const queued = enqueueCalendarCacheWrite(cacheStore, laneKey, task);
  if (background) {
    void queued;
    return;
  }
  return queued;
}

interface RawCachedCalendarRow extends SqliteRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
}

interface CachedCalendarsEnvelope {
  readonly calendars: readonly CalendarResource[];
  readonly cachedAt: string;
}

interface CachedBirthdaysEnvelope {
  readonly items: readonly BirthdayOccurrence[];
  readonly cachedAt: string;
}

function buildBirthdayChunks(
  from: string,
  to: string,
  maxChunkDays: number = MAX_BIRTHDAY_CHUNK_DAYS,
): readonly { readonly from: string; readonly to: string }[] {
  if (!isValidCivilDate(from) || !isValidCivilDate(to) || from > to) {
    return [];
  }
  const chunks: { readonly from: string; readonly to: string }[] = [];
  let cursor = from;
  while (cursor <= to) {
    const candidateTo = addCivilDays(cursor, maxChunkDays);
    const chunkTo = candidateTo && candidateTo < to ? candidateTo : to;
    chunks.push({ from: cursor, to: chunkTo });
    if (chunkTo === to) {
      break;
    }
    cursor = addCivilDays(chunkTo, 1);
  }
  return chunks;
}

/**
 * Persists Birthdays Calendar occurrences into `cache_values` (`calendar:cached:birthdays`),
 * replacing cached entries within `[from, to]` while retaining entries outside that range
 * so navigating across months and years keeps cached birthdays warm on frame 1.
 */
export async function writeCachedBirthdaysToDb(
  cacheStore: CacheStore,
  items: readonly BirthdayOccurrence[],
  options?: {
    readonly from?: string;
    readonly to?: string;
    readonly diskFullGuard?: DiskFullGuard;
    readonly now?: string;
  },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const from = options?.from && isValidCivilDate(options.from) ? options.from : null;
  const to = options?.to && isValidCivilDate(options.to) ? options.to : null;

  const existing: readonly BirthdayOccurrence[] =
    from && to && typeof cacheStore.getValue === 'function'
      ? await cacheStore
          .getValue<CachedBirthdaysEnvelope | readonly BirthdayOccurrence[]>(
            CALENDAR_CACHED_BIRTHDAYS_KEY,
          )
          .then((stored) => {
            if (Array.isArray(stored)) {
              return stored;
            }
            if (
              stored &&
              typeof stored === 'object' &&
              'items' in stored &&
              Array.isArray(stored.items)
            ) {
              return stored.items;
            }
            return [];
          })
          .catch(() => [])
      : [];

  const seen = new Set<string>();
  const merged: BirthdayOccurrence[] = [];
  for (const entry of existing) {
    if (!entry?.contact_id || !entry?.date) {
      continue;
    }
    if (from && to && entry.date >= from && entry.date <= to) {
      continue;
    }
    const key = `${entry.contact_id}::${entry.date}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
    }
  }
  for (const entry of items) {
    if (!entry?.contact_id || !entry?.date) {
      continue;
    }
    const key = `${entry.contact_id}::${entry.date}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
    }
  }
  merged.sort((a, b) =>
    a.date === b.date ? a.contact_id.localeCompare(b.contact_id) : a.date.localeCompare(b.date),
  );

  const payload: CachedBirthdaysEnvelope = { items: merged, cachedAt: now };
  const write = () => cacheStore.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, payload, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

/**
 * Reads cached Birthdays Calendar occurrences overlapping `[from, to]` from `cache.db`.
 */
export async function readCachedBirthdaysFromDb(
  cacheStore: CacheStore,
  options: { readonly from: string; readonly to: string },
): Promise<readonly BirthdayOccurrence[]> {
  if (
    typeof cacheStore.getValue !== 'function' ||
    !isValidCivilDate(options.from) ||
    !isValidCivilDate(options.to) ||
    options.from > options.to
  ) {
    return [];
  }
  const stored = await cacheStore
    .getValue<CachedBirthdaysEnvelope | readonly BirthdayOccurrence[]>(
      CALENDAR_CACHED_BIRTHDAYS_KEY,
    )
    .catch(() => null);
  const all: readonly BirthdayOccurrence[] = Array.isArray(stored)
    ? stored
    : stored && typeof stored === 'object' && 'items' in stored && Array.isArray(stored.items)
      ? stored.items
      : [];
  return all.filter((entry) => entry.date >= options.from && entry.date <= options.to);
}

/**
 * Persists the full `CalendarResource[]` list into `cache_values` so an unvisited
 * Calendar tab opens with real colors, visibility, and read-only flags while offline.
 * Returns `false` if halted by a disk-full error.
 */
export async function writeCachedCalendarsToDb(
  cacheStore: CacheStore,
  calendars: readonly CalendarResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const payload: CachedCalendarsEnvelope = { calendars, cachedAt: now };
  const write = () => cacheStore.setValue(CALENDAR_CACHED_CALENDARS_KEY, payload, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

/**
 * Converts a live `CalendarEventResource` into a `calendar_cached_occurrences`
 * bulk-cache row with deterministic epoch-ms bounds for range indexing.
 */
export function toCalendarCachedOccurrenceInput(
  item: CalendarEventResource,
  timezone: string,
): CalendarCachedOccurrenceInput {
  const rawStart = item.start.trim();
  const rawEnd = item.end.trim();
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

  return {
    eventId: item.id,
    recurrenceId: item.recurrence_id ?? '',
    calendarId: item.calendar_id,
    startIso: rawStart,
    endIso: rawEnd || rawStart,
    startMs: safeStartMs,
    endMs: safeEndMs,
    allDay,
    payload: item,
    etag: item.etag || null,
  };
}

/**
 * Reads cached Calendars from `cache.db`: prefers the full-fidelity list persisted
 * in `cache_values` (`calendar:cached:calendars`), falling back to distinct calendars
 * observed in `calendar_search_items` for legacy/partial caches.
 */
export async function readCachedCalendarsFromDb(
  cacheStore: CacheStore,
): Promise<readonly CalendarResource[]> {
  if (typeof cacheStore.getValue === 'function') {
    const stored = await cacheStore
      .getValue<CachedCalendarsEnvelope | readonly CalendarResource[]>(
        CALENDAR_CACHED_CALENDARS_KEY,
      )
      .catch(() => null);
    if (Array.isArray(stored)) {
      return stored;
    }
    if (
      stored &&
      typeof stored === 'object' &&
      'calendars' in stored &&
      Array.isArray(stored.calendars)
    ) {
      return stored.calendars;
    }
  }

  return cacheStore.withDatabase(async (db) => {
    const rows = await db.getAll<RawCachedCalendarRow>(
      `SELECT calendar_id, MAX(calendar_name) AS calendar_name
       FROM calendar_search_items
       WHERE calendar_id <> ''
       GROUP BY calendar_id
       ORDER BY calendar_name ASC, calendar_id ASC`,
    );
    return rows.map((row, idx) => ({
      id: row.calendar_id,
      name: row.calendar_name.trim() || 'Calendar',
      slug: row.calendar_id,
      color:
        CALENDAR_COLOR_PALETTE[idx % CALENDAR_COLOR_PALETTE.length]?.color ??
        DEFAULT_CALENDAR_COLOR,
      order: idx,
      hidden: false,
      read_only: false,
      dav_exposed: false,
      etag: '',
    }));
  });
}

export interface FetchBirthdayOccurrencesRangeOptions {
  /** Inclusive first civil date (`YYYY-MM-DD`). */
  readonly from: string;
  /** Inclusive last civil date (`YYYY-MM-DD`). */
  readonly to: string;
  readonly signal?: AbortSignal;
  /** Optional server capabilities; enables 369-day chunks & `limit=200` when `calendar_occurrence_batch` is advertised. */
  readonly capabilities?: CapabilitySource;
  /** Optional `cache.db` store hydrated with fetched birthdays for instant online & offline reads. */
  readonly cacheStore?: CacheStore | null;
  readonly diskFullGuard?: DiskFullGuard;
  /** When `true`, returns the live response immediately and queues SQLite writes in order. */
  readonly backgroundCacheWrite?: boolean;
}

/**
 * Fetches read-only Birthdays Calendar occurrences across `[from, to]` in either
 * 369-day batched chunks (`calendar_occurrence_batch`, `limit=200`) or legacy
 * <= 60-day chunks, always following `next_cursor` even when a page returns empty items.
 */
export async function fetchBirthdayOccurrencesRange(
  apiClient: OutpostApiClient,
  options: FetchBirthdayOccurrencesRangeOptions,
): Promise<readonly BirthdayOccurrence[]> {
  const useBatched = supportsCalendarOccurrenceBatch(options.capabilities);
  const chunks = buildBirthdayChunks(
    options.from,
    options.to,
    useBatched ? MAX_BATCHED_BIRTHDAY_CHUNK_DAYS : MAX_BIRTHDAY_CHUNK_DAYS,
  );
  if (chunks.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const items: BirthdayOccurrence[] = [];

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      const result = await apiClient.GET('/api/v1/calendar/birthdays', {
        signal: options.signal,
        params: {
          query: {
            from: chunk.from,
            to: chunk.to,
            ...(useBatched ? { limit: BATCHED_BIRTHDAY_PAGE_LIMIT } : {}),
            ...(after ? { after } : {}),
          },
        },
      });
      const page = requireData(result);
      for (const item of page.items ?? []) {
        const dedupeKey = `${item.contact_id}::${item.date}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          items.push(item);
        }
      }
      after = page.next_cursor ?? undefined;
    } while (after);
  }

  if (options.cacheStore && !options.signal?.aborted) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitCalendarCacheWrite(
      cacheStore,
      'birthdays',
      options.backgroundCacheWrite,
      async () => {
        if (options.signal?.aborted) {
          return;
        }
        await writeCachedBirthdaysToDb(cacheStore, items, {
          from: options.from,
          to: options.to,
          diskFullGuard: options.diskFullGuard,
        });
      },
    );
  }

  return items;
}

/** Fetches the full `CalendarEventDocument` (`GET /api/v1/calendar/events/{id}`). */
export async function fetchCalendarEventDetail(
  apiClient: OutpostApiClient,
  eventId: string,
  options?: {
    readonly recurrenceId?: string | null;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
    readonly backgroundCacheWrite?: boolean;
  },
): Promise<CalendarEventDocument> {
  let doc: CalendarEventDocument;
  try {
    const result = await apiClient.GET('/api/v1/calendar/events/{id}', {
      signal: options?.signal,
      params: {
        path: { id: eventId },
        ...(options?.recurrenceId ? { query: { recurrence_id: options.recurrenceId } } : {}),
      },
    });
    doc = requireData(result);
  } catch (err) {
    if (
      isAPIError(err) &&
      err.status === 404 &&
      options?.cacheStore &&
      typeof options.cacheStore.withTransaction === 'function'
    ) {
      const cacheStore = options.cacheStore;
      // `GET /api/v1/calendar/events/{id}` returns 404 only when the whole event row is gone,
      // so evict all cached rows (master + occurrences) in the same ordered write lane.
      await enqueueCalendarCacheWrite(cacheStore, `event:${eventId}`, async () => {
        await deleteCachedCalendarEvent(cacheStore, eventId);
      });
    }
    throw err;
  }

  if (
    options?.cacheStore &&
    typeof options.cacheStore.withTransaction === 'function' &&
    !options?.signal?.aborted
  ) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitCalendarCacheWrite(
      cacheStore,
      `event:${doc.id}`,
      options.backgroundCacheWrite,
      async () => {
        if (options?.signal?.aborted || options?.diskFullGuard?.isDiskFull()) {
          return;
        }
        const write = () =>
          upsertCachedCalendarEvents(
            cacheStore,
            [
              {
                eventId: doc.id,
                recurrenceId: options?.recurrenceId ?? doc.recurrence_id ?? '',
                calendarId: doc.calendar_id,
                payload: doc,
                etag: doc.etag || null,
              },
            ],
            { priority: 'background', diskFullGuard: options?.diskFullGuard },
          );
        if (options?.diskFullGuard) {
          await options.diskFullGuard.run(write);
        } else {
          await runWithDiskFullGuard(write).catch(() => undefined);
        }
      },
    );
  }
  return doc;
}
