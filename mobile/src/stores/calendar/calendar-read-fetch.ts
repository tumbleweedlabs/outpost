import { isAPIError, requireData } from '@outpost/api-client';

import { supportsCalendarOccurrenceBatch, type CapabilitySource } from '../../auth/capabilities';
import { fetchCalendarsPages } from '../../calendar-primitives/calendars-api';
import {
  filterOccurrencesForRange,
  CALENDAR_COLOR_PALETTE,
  DEFAULT_CALENDAR_COLOR,
} from '../../calendar-primitives/projection';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
  CalendarResource,
  RecurrenceRule,
} from '../../calendar-primitives/types';
import { addCivilDays, isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { SqliteQueryExecutor } from '../../storage/types';
import {
  compareDistinctCachedSearchCalendars,
  listDistinctCachedSearchCalendars,
} from '../core/calendar-fallback';
import {
  BATCHED_BIRTHDAY_PAGE_LIMIT,
  BATCHED_OCCURRENCE_PAGE_LIMIT,
  canonicalizeIsoWatermark,
  dedupeStrings,
  extractCalendarLatestSeq,
  formatCalendarLatestSeq,
  isCalendarEntityFencedForToken,
  isRecurringMasterStartExcluded,
  MAX_BATCHED_BIRTHDAY_CHUNK_DAYS,
  MAX_BATCHED_OCCURRENCE_CHUNK_DAYS,
  MAX_BIRTHDAY_CHUNK_DAYS,
  MAX_OCCURRENCE_CHUNK_DAYS,
  mergeCalendarLatestSeq,
  parseJsonStringArray,
  persistCalendarCacheWriteSafely,
  readCachedBirthdaysEnvelope,
  readCachedBirthdaysEnvelopeTx,
  readCachedCalendarsEnvelope,
  readCachedCalendarsEnvelopeTx,
  resolveCalendarPersistedWriteStatus,
  resolveCalendarWritePriority,
  safeJsonParse,
  selectCalendarApiClient,
  SQL_IN_CHUNK_LIMIT,
  writeCachedBirthdaysEnvelopeTx,
  writeCachedCalendarsEnvelopeTx,
  ZONED_TIMESTAMP_SUFFIX_RE,
  type CalendarCacheWriteStepStatus,
  type CalendarReadFetchDeps,
  type CalendarStoreFetchOptions,
  type CalendarStoreFetchResult,
  type CivilDateRange,
} from './calendar-sql-core';
import {
  computeTimezoneSafeSweepBounds,
  evictCalendarEventsTx,
  nextCalendarSyncGeneration,
  sweepStaleCalendarWindowTx,
  upsertCalendarEventDocumentTx,
  upsertCalendarOccurrencesCombinedTx,
  type CalendarNameLookup,
} from './calendar-sql-writes';

export interface ReadCalendarOccurrencesRangeOptions {
  /** Inclusive start civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive end civil date (`YYYY-MM-DD`). */
  readonly end: string;
  /** Viewer IANA timezone. */
  readonly timezone: string;
}

export interface ReadCalendarBirthdaysRangeOptions {
  /** Inclusive first civil date (`YYYY-MM-DD`). */
  readonly from: string;
  /** Inclusive last civil date (`YYYY-MM-DD`). */
  readonly to: string;
}

export interface ReadCalendarEventDetailOptions {
  readonly recurrenceId?: string | null;
  readonly allowMasterFallback?: boolean;
  readonly fallbackToSearchIndex?: boolean;
}

export type FetchCalendarCalendarsOptions = CalendarStoreFetchOptions;

export interface FetchCalendarBirthdaysRangeOptions extends CalendarStoreFetchOptions {
  /** Inclusive first civil date (`YYYY-MM-DD`). */
  readonly from: string;
  /** Inclusive last civil date (`YYYY-MM-DD`). */
  readonly to: string;
  /** Optional capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
}

export interface FetchCalendarOccurrencesRangeOptions extends CalendarStoreFetchOptions {
  /** Inclusive start civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive end civil date (`YYYY-MM-DD`). */
  readonly end: string;
  /** Viewer IANA timezone in which range bounds are interpreted. */
  readonly timezone: string;
  /** Optional capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /** Optional explicit calendar-name map; omits fall back to cached `calendar:cached:calendars`. */
  readonly calendarNameById?: CalendarNameLookup;
  /**
   * When `true` (default), runs the foreground-safe inner-intersection sweep after
   * all chunks commit (only when `!incomplete` and `!aborted`). Set `false` to
   * upsert without sweeping.
   */
  readonly replaceWindow?: boolean;
  /** Optional caller-provided sync generation marker (e.g. for multi-step prefetch). */
  readonly syncGeneration?: string;
  /**
   * Optional monotonic ISO watermark captured at the start of a multi-step run.
   * Rows with `cached_at >= runStartedAt` / `indexed_at >= runStartedAt` are never
   * evicted by this call's sweep. Defaults to `requestStartedAt`.
   */
  readonly runStartedAt?: string;
  /** Optional SQLite chunk size override for bounded write transactions. */
  readonly chunkSize?: number;
}

export interface FetchCalendarEventDetailOptions extends CalendarStoreFetchOptions {
  /** Optional occurrence identity (`recurrence_id`) requested from the server. */
  readonly recurrenceId?: string | null;
  /** Optional explicit calendar-name map; omits fall back to cached `calendar:cached:calendars`. */
  readonly calendarNameById?: CalendarNameLookup;
}

export async function readCalendarsFromStore(
  deps: Pick<CalendarReadFetchDeps, 'core'>,
): Promise<readonly CalendarResource[]> {
  const envelope = await readCachedCalendarsEnvelope(deps.core.cache);
  if (envelope !== null) {
    return envelope.value;
  }

  try {
    const distinct = await listDistinctCachedSearchCalendars(deps.core.cache);
    const resolved = distinct
      .map((cal) => ({
        id: cal.id,
        name: cal.name || 'Calendar',
      }))
      .sort(compareDistinctCachedSearchCalendars);

    return resolved.map((cal, idx) => ({
      id: cal.id,
      name: cal.name,
      slug: cal.id,
      color:
        CALENDAR_COLOR_PALETTE[idx % CALENDAR_COLOR_PALETTE.length]?.color ??
        DEFAULT_CALENDAR_COLOR,
      order: idx,
      hidden: false,
      read_only: false,
      dav_exposed: false,
      etag: '',
    }));
  } catch {
    return [];
  }
}

interface RawCalendarBulkOccurrenceRow {
  readonly payload_json: string;
  readonly [key: string]: unknown;
}

interface RawCalendarSearchOccurrenceRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly summary: string;
  readonly location: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly excluded_dates_json: string;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

interface RawEventIdRow {
  readonly event_id: string;
  readonly [key: string]: unknown;
}

export function occurrenceDedupeKey(
  item: Pick<CalendarEventResource, 'id' | 'recurrence_id' | 'start'>,
): string {
  return `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
}

function mergeCalendarOccurrences(
  primary: readonly CalendarEventResource[],
  secondary: readonly CalendarEventResource[],
): readonly CalendarEventResource[] {
  if (secondary.length === 0) {
    return primary;
  }
  if (primary.length === 0) {
    return secondary;
  }
  const seen = new Set<string>();
  const out: CalendarEventResource[] = [];
  for (const item of primary) {
    const key = occurrenceDedupeKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  for (const item of secondary) {
    const key = occurrenceDedupeKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

async function queryEventsWithConcreteInstancesGlobalTx(
  db: SqliteQueryExecutor,
  candidateEventIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const uniqueIds = dedupeStrings(candidateEventIds);
  if (uniqueIds.length === 0) {
    return new Set();
  }
  const result = new Set<string>();
  for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await db.getAll<RawEventIdRow>(
      `SELECT DISTINCT event_id FROM calendar_cached_occurrences
       WHERE event_id IN (${placeholders}) AND TRIM(recurrence_id) <> ''
       UNION
       SELECT DISTINCT event_id FROM calendar_search_items
       WHERE event_id IN (${placeholders}) AND TRIM(recurrence_id) <> ''`,
      [...chunk, ...chunk],
    );
    for (const row of rows) {
      if (row.event_id) {
        result.add(row.event_id);
      }
    }
  }
  return result;
}

export async function readOccurrencesRangeFromStore(
  deps: Pick<CalendarReadFetchDeps, 'core'>,
  options: ReadCalendarOccurrencesRangeOptions,
): Promise<CalendarOccurrencesRangeResult> {
  if (
    !isValidCivilDate(options.start) ||
    !isValidCivilDate(options.end) ||
    options.start >= options.end
  ) {
    return { items: [], incomplete: false };
  }

  const sqlStart = addCivilDays(options.start, -2);
  const sqlEnd = addCivilDays(options.end, 2);
  const startMs = Date.parse(`${sqlStart}T00:00:00.000Z`);
  const endMs = Date.parse(`${sqlEnd}T00:00:00.000Z`);

  try {
    return await deps.core.cache.withDatabase(async (db) => {
      const bulkPayloads: CalendarEventResource[] = [];
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        const bulkRows = await db.getAll<RawCalendarBulkOccurrenceRow>(
          `SELECT payload_json
           FROM calendar_cached_occurrences
           WHERE start_ms < ? AND end_ms > ?
           ORDER BY start_ms ASC, event_id ASC, recurrence_id ASC`,
          [Math.floor(endMs), Math.floor(startMs)],
        );
        for (const row of bulkRows) {
          const parsed = safeJsonParse<CalendarEventResource>(row.payload_json);
          if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
            bulkPayloads.push(parsed);
          }
        }
      }

      const bulkItems =
        bulkPayloads.length > 0
          ? filterOccurrencesForRange(bulkPayloads, options.start, options.end, options.timezone)
          : [];

      const searchRows = await db.getAll<RawCalendarSearchOccurrenceRow>(
        `SELECT
          event_id,
          recurrence_id,
          calendar_id,
          summary,
          location,
          starts_at,
          ends_at,
          wall_start,
          wall_end,
          timezone,
          all_day,
          recurring,
          excluded_dates_json,
          etag
         FROM calendar_search_items
         WHERE (starts_at <> '' OR wall_start <> '')
           AND (
             (starts_at <> '' AND substr(starts_at, 1, 10) < ? AND substr(CASE WHEN ends_at <> '' THEN ends_at ELSE starts_at END, 1, 10) >= ?)
             OR (wall_start <> '' AND substr(wall_start, 1, 10) < ? AND substr(CASE WHEN wall_end <> '' THEN wall_end ELSE wall_start END, 1, 10) >= ?)
           )
         ORDER BY starts_at ASC, event_id ASC`,
        [sqlEnd, sqlStart, sqlEnd, sqlStart],
      );

      // Collect candidate recurring master rows and check globally across BOTH
      // `calendar_cached_occurrences` and `calendar_search_items` whether any
      // concrete instance exists for that event_id.
      const candidateMasterIds: string[] = [];
      for (const row of searchRows) {
        if (row.recurring === 1 && row.recurrence_id.trim() === '') {
          candidateMasterIds.push(row.event_id);
        }
      }
      const eventsWithConcreteInstances =
        candidateMasterIds.length > 0
          ? await queryEventsWithConcreteInstancesGlobalTx(db, candidateMasterIds)
          : new Set<string>();

      const mappedSearch: CalendarEventResource[] = [];
      for (const row of searchRows) {
        const recurrenceId = row.recurrence_id.trim();
        const isRecurringMaster = row.recurring === 1 && recurrenceId === '';
        if (isRecurringMaster && eventsWithConcreteInstances.has(row.event_id)) {
          continue;
        }

        const isAllDay = row.all_day === 1 || isValidCivilDate(row.starts_at.trim());
        const start = isAllDay
          ? isValidCivilDate(row.wall_start.slice(0, 10))
            ? row.wall_start.slice(0, 10)
            : row.starts_at.slice(0, 10)
          : row.starts_at.trim() || row.wall_start.trim();
        if (!start) {
          continue;
        }

        if (isRecurringMaster && isRecurringMasterStartExcluded(row, start, isAllDay)) {
          continue;
        }

        const end = isAllDay
          ? isValidCivilDate(row.wall_end.slice(0, 10))
            ? row.wall_end.slice(0, 10)
            : isValidCivilDate(row.ends_at.slice(0, 10))
              ? row.ends_at.slice(0, 10)
              : addCivilDays(start, 1)
          : row.ends_at.trim() || row.wall_end.trim() || start;

        // Attach `start_zone` ONLY for floating/unresolved starts so zoned UTC
        // instants and all-day events never surface spurious timezone labels offline.
        const trimmedZone = row.timezone.trim();
        const includeStartZone =
          Boolean(trimmedZone) && !isAllDay && !ZONED_TIMESTAMP_SUFFIX_RE.test(start);

        mappedSearch.push({
          id: row.event_id,
          calendar_id: row.calendar_id,
          summary: row.summary,
          start,
          end,
          ...(includeStartZone ? { start_zone: trimmedZone } : {}),
          ...(recurrenceId ? { recurrence_id: recurrenceId } : {}),
          editable_start: true,
          recurring: row.recurring === 1,
          etag: row.etag ?? '',
          ...(row.location
            ? {
                occurrence_details: {
                  location: row.location,
                  alarm_offsets: null,
                  attendees: null,
                  availability: 'busy' as const,
                  other_alarms: 0,
                  wall_start: row.wall_start || start,
                },
              }
            : {}),
        });
      }

      const fromSearch = filterOccurrencesForRange(
        mappedSearch,
        options.start,
        options.end,
        options.timezone,
      );

      return {
        items: mergeCalendarOccurrences(bulkItems, fromSearch),
        incomplete: false,
      };
    });
  } catch {
    return { items: [], incomplete: false };
  }
}

export async function readBirthdaysRangeFromStore(
  deps: Pick<CalendarReadFetchDeps, 'core'>,
  options: ReadCalendarBirthdaysRangeOptions,
): Promise<readonly BirthdayOccurrence[]> {
  if (
    !isValidCivilDate(options.from) ||
    !isValidCivilDate(options.to) ||
    options.from > options.to
  ) {
    return [];
  }
  const envelope = await readCachedBirthdaysEnvelope(deps.core.cache);
  if (!envelope) {
    return [];
  }
  return envelope.value.filter((entry) => entry.date >= options.from && entry.date <= options.to);
}

interface RawCalendarCachedEventRow {
  readonly payload_json: string;
  readonly [key: string]: unknown;
}

interface RawCalendarSearchDetailRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly recurrence_json: string | null;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

function isCalendarEventDocument(value: unknown): value is CalendarEventDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { readonly id?: unknown }).id === 'string' &&
    typeof (value as { readonly calendar_id?: unknown }).calendar_id === 'string'
  );
}

function stripMasterFallbackParticipation(doc: CalendarEventDocument): CalendarEventDocument {
  const {
    participation: _omittedParticipation,
    attendee_statuses: _omittedAttendeeStatuses,
    ...rest
  } = doc;
  return {
    ...rest,
    can_counter: false,
  };
}

function synthesizeEventDocumentFromSearchRow(
  row: RawCalendarSearchDetailRow,
): CalendarEventDocument {
  const attendees = parseJsonStringArray(row.attendees_json);
  const isAllDay = row.all_day === 1 || isValidCivilDate(row.starts_at.trim());
  const start = isAllDay
    ? isValidCivilDate(row.wall_start.slice(0, 10))
      ? row.wall_start.slice(0, 10)
      : row.starts_at.slice(0, 10)
    : row.starts_at.trim() || row.wall_start.trim();
  const end = isAllDay
    ? isValidCivilDate(row.wall_end.slice(0, 10))
      ? row.wall_end.slice(0, 10)
      : isValidCivilDate(row.ends_at.slice(0, 10))
        ? row.ends_at.slice(0, 10)
        : start
          ? addCivilDays(start, 1)
          : ''
    : row.ends_at.trim() || row.wall_end.trim() || start;

  const wallStart = row.wall_start.trim() || start;
  const wallEnd = row.wall_end.trim();
  const timezone = row.timezone.trim();
  const includeStartZone = Boolean(timezone) && !isAllDay && !ZONED_TIMESTAMP_SUFFIX_RE.test(start);
  const parsedRecurrence = safeJsonParse<RecurrenceRule>(row.recurrence_json);
  const recurrenceId = row.recurrence_id.trim();

  return {
    id: row.event_id,
    calendar_id: row.calendar_id,
    summary: row.summary,
    start,
    end,
    wall_start: wallStart,
    ...(wallEnd ? { wall_end: wallEnd } : {}),
    ...(timezone ? { timezone } : {}),
    ...(includeStartZone ? { start_zone: timezone } : {}),
    ...(row.location ? { location: row.location } : {}),
    ...(row.description ? { description: row.description } : {}),
    availability: 'busy',
    editable_start: true,
    recurring: row.recurring === 1,
    ...(parsedRecurrence &&
    typeof parsedRecurrence === 'object' &&
    'frequency' in parsedRecurrence &&
    typeof parsedRecurrence.frequency === 'string'
      ? { recurrence: parsedRecurrence }
      : {}),
    ...(recurrenceId ? { recurrence_id: recurrenceId } : {}),
    etag: row.etag ?? '',
    icalendar: '',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: attendees.length > 0 ? attendees : null,
    can_counter: false,
  };
}

export async function readEventDetailFromStore(
  deps: Pick<CalendarReadFetchDeps, 'core'>,
  eventId: string,
  options?: ReadCalendarEventDetailOptions,
): Promise<CalendarEventDocument | null> {
  const trimmedId = eventId.trim();
  if (!trimmedId) {
    return null;
  }
  const requestedRecId = (options?.recurrenceId ?? '').trim();
  const allowMasterFallback = Boolean(options?.allowMasterFallback);
  const fallbackToSearchIndex = Boolean(options?.fallbackToSearchIndex);

  try {
    return await deps.core.cache.withDatabase(async (db) => {
      // 1. Exact `(eventId, recurrenceId ?? '')` lookup in `calendar_cached_events`.
      const exactRow = await db.getFirst<RawCalendarCachedEventRow>(
        `SELECT payload_json
         FROM calendar_cached_events
         WHERE event_id = ? AND recurrence_id = ?`,
        [trimmedId, requestedRecId],
      );
      if (exactRow) {
        const parsed = safeJsonParse<unknown>(exactRow.payload_json);
        if (isCalendarEventDocument(parsed)) {
          return parsed;
        }
      }

      // 2. Master `(eventId, '')` fallback ONLY when explicitly allowed, with
      //    interactive participation fields stripped.
      if (allowMasterFallback && requestedRecId !== '') {
        const masterRow = await db.getFirst<RawCalendarCachedEventRow>(
          `SELECT payload_json
           FROM calendar_cached_events
           WHERE event_id = ? AND recurrence_id = ''`,
          [trimmedId],
        );
        if (masterRow) {
          const parsed = safeJsonParse<unknown>(masterRow.payload_json);
          if (isCalendarEventDocument(parsed)) {
            return stripMasterFallbackParticipation(parsed);
          }
        }
      }

      // 3. Optional strict search-index fallback: exact `recurrence_id`, then
      //    master `''` ONLY when `allowMasterFallback` is true (never an arbitrary
      //    other occurrence).
      if (fallbackToSearchIndex) {
        const selectSql = `SELECT event_id, recurrence_id, calendar_id, summary, location,
                description, attendees_json, starts_at, ends_at, wall_start, wall_end,
                timezone, all_day, recurring, recurrence_json, etag
         FROM calendar_search_items
         WHERE event_id = ? AND recurrence_id = ?
         LIMIT 1`;
        const exactSearchRow = await db.getFirst<RawCalendarSearchDetailRow>(selectSql, [
          trimmedId,
          requestedRecId,
        ]);
        if (exactSearchRow) {
          return synthesizeEventDocumentFromSearchRow(exactSearchRow);
        }
        if (allowMasterFallback && requestedRecId !== '') {
          const masterSearchRow = await db.getFirst<RawCalendarSearchDetailRow>(selectSql, [
            trimmedId,
            '',
          ]);
          if (masterSearchRow) {
            return synthesizeEventDocumentFromSearchRow(masterSearchRow);
          }
        }
      }

      return null;
    });
  } catch {
    return null;
  }
}

function buildBirthdayChunks(
  from: string,
  to: string,
  maxChunkDays: number,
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

export async function fetchCalendarsInStore(
  deps: CalendarReadFetchDeps,
  options?: FetchCalendarCalendarsOptions,
): Promise<CalendarStoreFetchResult<readonly CalendarResource[]>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fenceToken = fences.captureFetchToken();
  const requestStartedAt = deps.watermarkClock.next(options?.now);
  const apiClient = selectCalendarApiClient(deps, options?.client);

  const { items, latestSeq } = await fetchCalendarsPages(apiClient, {
    signal: options?.signal,
  });

  const persisted = await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
    deps,
    'calendar:calendars',
    options?.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        const existing = await readCachedCalendarsEnvelopeTx(tx);
        if (existing?.cachedAt && existing.cachedAt > requestStartedAt) {
          return { committed: false as const, unfencedIds: [] as string[] };
        }
        const unfenced = items.filter((cal) => !fences.isIdFenced('calendar', cal.id, fenceToken));
        await writeCachedCalendarsEnvelopeTx(tx, unfenced, requestStartedAt);
        return {
          committed: true as const,
          unfencedIds: unfenced.map((cal) => cal.id),
        };
      });

      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value.committed) {
        return { committed: false };
      }
      for (const calId of outcome.value.unfencedIds) {
        fences.supersedeId('calendar', calId, fenceToken);
      }
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveCalendarWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  const visibleItems = items.filter((cal) => !fences.isIdFenced('calendar', cal.id, fenceToken));

  return {
    data: visibleItems,
    latestSeq,
    ...resolveCalendarPersistedWriteStatus(persisted),
  };
}

function isDateInAnyCivilRange(date: string, ranges: readonly CivilDateRange[]): boolean {
  for (const range of ranges) {
    if (date >= range.from && date <= range.to) {
      return true;
    }
  }
  return false;
}

export async function fetchBirthdaysRangeInStore(
  deps: CalendarReadFetchDeps,
  options: FetchCalendarBirthdaysRangeOptions,
): Promise<CalendarStoreFetchResult<readonly BirthdayOccurrence[]>> {
  if (
    !isValidCivilDate(options.from) ||
    !isValidCivilDate(options.to) ||
    options.from > options.to
  ) {
    return { data: [], latestSeq: null, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const { queue } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const requestStartedAt = deps.watermarkClock.next(options.now);
  const apiClient = selectCalendarApiClient(deps, options.client);
  const effectiveCapabilities =
    options.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
  const useBatched = supportsCalendarOccurrenceBatch(effectiveCapabilities);
  const chunks = buildBirthdayChunks(
    options.from,
    options.to,
    useBatched ? MAX_BATCHED_BIRTHDAY_CHUNK_DAYS : MAX_BIRTHDAY_CHUNK_DAYS,
  );
  if (chunks.length === 0) {
    return { data: [], latestSeq: null, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const seen = new Set<string>();
  const items: BirthdayOccurrence[] = [];
  let minSeq: bigint | undefined;

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      const response = await apiClient.GET('/api/v1/calendar/birthdays', {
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
      const page = requireData(response);
      minSeq = mergeCalendarLatestSeq(minSeq, extractCalendarLatestSeq(response.response));
      for (const item of page.items ?? []) {
        if (!item?.contact_id || !item?.date) {
          continue;
        }
        const dedupeKey = `${item.contact_id}::${item.date}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          items.push(item);
        }
      }
      const nextCursor = page.next_cursor?.trim();
      after = nextCursor ? nextCursor : undefined;
    } while (after);
  }

  const persisted = await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
    deps,
    'calendar:birthdays',
    options.backgroundCacheWrite,
    async (scope) => {
      let committedRanges: readonly CivilDateRange[] = [];
      const outcome = await scope.runTransaction(async (tx) => {
        const uncovered = deps.birthdayRangeWatermarks.computeUncoveredSubRanges(
          options.from,
          options.to,
          requestStartedAt,
          expectedGeneration,
        );
        if (uncovered.length === 0) {
          return { committed: false as const };
        }

        const existingEnvelope = await readCachedBirthdaysEnvelopeTx(tx);
        const existing = existingEnvelope?.value ?? [];

        const mergedSeen = new Set<string>();
        const merged: BirthdayOccurrence[] = [];
        for (const entry of existing) {
          if (!entry?.contact_id || !entry?.date) {
            continue;
          }
          // Replace only dates inside uncovered sub-ranges; retain dates outside
          // `[from, to]` AND dates already committed by a newer overlapping request.
          if (isDateInAnyCivilRange(entry.date, uncovered)) {
            continue;
          }
          const key = `${entry.contact_id}::${entry.date}`;
          if (!mergedSeen.has(key)) {
            mergedSeen.add(key);
            merged.push(entry);
          }
        }
        for (const entry of items) {
          if (!isDateInAnyCivilRange(entry.date, uncovered)) {
            continue;
          }
          const key = `${entry.contact_id}::${entry.date}`;
          if (!mergedSeen.has(key)) {
            mergedSeen.add(key);
            merged.push(entry);
          }
        }
        merged.sort((a, b) =>
          a.date === b.date
            ? a.contact_id.localeCompare(b.contact_id)
            : a.date.localeCompare(b.date),
        );

        const envelopeTimestamp =
          existingEnvelope?.cachedAt && existingEnvelope.cachedAt > requestStartedAt
            ? existingEnvelope.cachedAt
            : requestStartedAt;
        await writeCachedBirthdaysEnvelopeTx(tx, merged, envelopeTimestamp);
        committedRanges = uncovered;
        return { committed: true as const };
      });

      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value.committed) {
        return { committed: false };
      }
      deps.birthdayRangeWatermarks.recordCommittedRanges(
        committedRanges,
        requestStartedAt,
        expectedGeneration,
      );
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveCalendarWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return {
    data: items,
    latestSeq: formatCalendarLatestSeq(minSeq),
    ...resolveCalendarPersistedWriteStatus(persisted),
  };
}

export function buildOccurrenceChunks(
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

export async function fetchOccurrencesRangeInStore(
  deps: CalendarReadFetchDeps,
  options: FetchCalendarOccurrencesRangeOptions,
): Promise<CalendarStoreFetchResult<CalendarOccurrencesRangeResult>> {
  if (
    !isValidCivilDate(options.start) ||
    !isValidCivilDate(options.end) ||
    options.start >= options.end
  ) {
    return {
      data: { items: [], incomplete: false },
      latestSeq: null,
      cacheCommitted: false,
      cacheWriteOutcome: 'skipped',
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fenceToken = fences.captureFetchToken();
  const requestStartedAt = deps.watermarkClock.next(options.now);
  const explicitRunStartedAt = canonicalizeIsoWatermark(options.runStartedAt);
  const sweepWatermark =
    explicitRunStartedAt && explicitRunStartedAt <= requestStartedAt
      ? explicitRunStartedAt
      : requestStartedAt;
  const keepSyncGeneration =
    options.syncGeneration?.trim() || nextCalendarSyncGeneration(requestStartedAt);

  const apiClient = selectCalendarApiClient(deps, options.client);
  const effectiveCapabilities =
    options.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
  const useBatched = supportsCalendarOccurrenceBatch(effectiveCapabilities);
  const chunks = buildOccurrenceChunks(
    options.start,
    options.end,
    useBatched ? MAX_BATCHED_OCCURRENCE_CHUNK_DAYS : MAX_OCCURRENCE_CHUNK_DAYS,
  );
  if (chunks.length === 0) {
    return {
      data: { items: [], incomplete: false },
      latestSeq: null,
      cacheCommitted: false,
      cacheWriteOutcome: 'skipped',
    };
  }

  const seen = new Set<string>();
  const items: CalendarEventResource[] = [];
  let incomplete = false;
  let minSeq: bigint | undefined;

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      const response = await apiClient.GET('/api/v1/calendar/occurrences', {
        signal: options.signal,
        params: {
          query: {
            start: chunk.start,
            end: chunk.end,
            timezone: options.timezone,
            ...(useBatched ? { limit: BATCHED_OCCURRENCE_PAGE_LIMIT } : {}),
            ...(after ? { after } : {}),
          },
        },
      });
      const page = requireData(response);
      minSeq = mergeCalendarLatestSeq(minSeq, extractCalendarLatestSeq(response.response));
      incomplete ||= Boolean(page.incomplete);
      for (const item of page.items ?? []) {
        const key = occurrenceDedupeKey(item);
        if (!seen.has(key)) {
          seen.add(key);
          items.push(item);
        }
      }
      const nextCursor = page.next_cursor?.trim();
      after = nextCursor ? nextCursor : undefined;
    } while (after);
  }

  const shouldSweep = !incomplete && !options.signal?.aborted && options.replaceWindow !== false;
  const sweepBounds = shouldSweep
    ? computeTimezoneSafeSweepBounds(options.start, options.end, options.timezone)
    : null;

  const shouldWrite = items.length > 0 || sweepBounds !== null;

  let persistedStatus: {
    readonly cacheCommitted: boolean;
    readonly cacheWriteOutcome: CalendarStoreFetchResult<CalendarOccurrencesRangeResult>['cacheWriteOutcome'];
  };

  if (!shouldWrite) {
    persistedStatus = { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  } else {
    const persisted = await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
      deps,
      'calendar:occurrences',
      options.backgroundCacheWrite,
      async (scope) => {
        const committedEventIds = new Set<string>();
        const committedCalendarIds = new Set<string>();

        if (items.length > 0) {
          const chunkRes = await scope.runChunked({
            items,
            chunkSize: options.chunkSize,
            useFtsLane: true,
            writeChunk: async (tx, chunk) => {
              const step = await upsertCalendarOccurrencesCombinedTx(tx, chunk, {
                timezone: options.timezone,
                cachedAt: requestStartedAt,
                syncGeneration: keepSyncGeneration,
                fences,
                fenceToken,
                calendarNameById: options.calendarNameById,
                occurrenceSweepWatermarks: deps.occurrenceSweepWatermarks,
                expectedGeneration,
              });
              for (const eventId of step.committedEventIds) {
                committedEventIds.add(eventId);
              }
              for (const calId of step.committedCalendarIds) {
                committedCalendarIds.add(calId);
              }
            },
          });

          if (!chunkRes.ok) {
            // Mid-refresh abort, stale generation, teardown, or disk-full:
            // NEVER run the sweep so prior cached rows remain preserved.
            return { committed: false, skipReason: chunkRes.stoppedReason ?? undefined };
          }
        }

        if (sweepBounds !== null) {
          const sweepOutcome = await scope.runTransaction(
            async (tx) =>
              sweepStaleCalendarWindowTx(tx, {
                rangeStartMs: sweepBounds.startMs,
                rangeEndMs: sweepBounds.endMs,
                timezone: options.timezone,
                keepSyncGeneration,
                runStartedAt: sweepWatermark,
              }),
            { useFtsLane: true },
          );
          if (!sweepOutcome.ok) {
            return { committed: false, skipReason: sweepOutcome.reason };
          }
          deps.occurrenceSweepWatermarks.recordCompletedSweep(
            sweepBounds.startMs,
            sweepBounds.endMs,
            sweepWatermark,
            expectedGeneration,
          );
        }

        for (const eventId of committedEventIds) {
          fences.supersedeId('calendar', eventId, fenceToken);
        }
        for (const calId of committedCalendarIds) {
          fences.supersedeId('calendar', calId, fenceToken);
        }

        return { committed: true };
      },
      {
        expectedGeneration,
        priority: resolveCalendarWritePriority(options, 'background'),
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
      },
    );

    persistedStatus = resolveCalendarPersistedWriteStatus(persisted);
  }

  const visibleItems = items.filter(
    (item) =>
      !isCalendarEntityFencedForToken(
        fences,
        { eventId: item.id, calendarId: item.calendar_id },
        fenceToken,
      ),
  );

  return {
    data: { items: visibleItems, incomplete },
    latestSeq: formatCalendarLatestSeq(minSeq),
    ...persistedStatus,
  };
}

export async function fetchEventDetailInStore(
  deps: CalendarReadFetchDeps,
  eventId: string,
  options?: FetchCalendarEventDetailOptions,
): Promise<CalendarStoreFetchResult<CalendarEventDocument>> {
  const trimmedEventId = eventId.trim();
  const requestedRecurrenceId = (options?.recurrenceId ?? '').trim();
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fenceToken = fences.captureFetchToken();
  const requestStartedAt = deps.watermarkClock.next(options?.now);
  const apiClient = selectCalendarApiClient(deps, options?.client);

  let doc: CalendarEventDocument;
  let latestSeq: string | null = null;

  try {
    const response = await apiClient.GET('/api/v1/calendar/events/{id}', {
      signal: options?.signal,
      params: {
        path: { id: trimmedEventId },
        ...(requestedRecurrenceId ? { query: { recurrence_id: requestedRecurrenceId } } : {}),
      },
    });
    doc = requireData(response);
    latestSeq = formatCalendarLatestSeq(extractCalendarLatestSeq(response.response));
  } catch (err) {
    if (isAPIError(err) && err.status === 404 && trimmedEventId) {
      // Synchronously fence `('calendar', eventId)` BEFORE awaiting eviction so any
      // concurrent in-flight occurrences or detail fetch cannot resurrect it.
      fences.fenceId('calendar', trimmedEventId);
      await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
        deps,
        `calendar:event:${trimmedEventId}`,
        false,
        async (scope) => {
          const outcome = await scope.runTransaction(
            (tx) => evictCalendarEventsTx(tx, [trimmedEventId]),
            { useFtsLane: true },
          );
          return outcome.ok
            ? { committed: true }
            : { committed: false, skipReason: outcome.reason };
        },
        {
          expectedGeneration,
          priority: resolveCalendarWritePriority(options, 'normal'),
          diskFullGuard: options?.diskFullGuard,
        },
      );
    }
    throw err;
  }

  const effectiveEventId = doc.id.trim() || trimmedEventId;
  const persisted = await persistCalendarCacheWriteSafely<CalendarCacheWriteStepStatus>(
    deps,
    `calendar:event:${effectiveEventId}`,
    options?.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction(
        (tx) =>
          upsertCalendarEventDocumentTx(tx, doc, {
            requestedRecurrenceId,
            cachedAt: requestStartedAt,
            fences,
            fenceToken,
            calendarNameById: options?.calendarNameById,
          }),
        { useFtsLane: true },
      );

      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value.committed) {
        return { committed: false };
      }

      fences.supersedeId('calendar', outcome.value.eventId, fenceToken);
      fences.supersedeId('calendar', outcome.value.calendarId, fenceToken);
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveCalendarWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  return {
    data: doc,
    latestSeq,
    ...resolveCalendarPersistedWriteStatus(persisted),
  };
}
