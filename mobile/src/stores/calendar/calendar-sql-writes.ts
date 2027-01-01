import {
  parseIcalendarRecurrenceData,
  resolveNormalizedRecurrence,
} from '../../calendar-primitives/ical-recurrence';
import { wallClockToInstant } from '../../calendar-primitives/timezone';
import type { CalendarEventDocument, CalendarEventResource } from '../../calendar-primitives/types';
import { isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { SqliteTransaction } from '../../storage/types';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import {
  CALENDAR_DAY_MS,
  dedupeStrings,
  dedupeStringsCaseInsensitive,
  isCalendarEntityFencedForToken,
  isRecurringMasterStartExcluded,
  loadCachedCalendarNameMapTx,
  parseJsonStringArray,
  SQL_IN_CHUNK_LIMIT,
  toPreparedCalendarOccurrenceRow,
  ZONED_TIMESTAMP_SUFFIX_RE,
  type OccurrenceSweepWatermarkTracker,
  type PreparedCalendarOccurrenceRow,
} from './calendar-sql-core';

export type CalendarNameLookup = ReadonlyMap<string, string> | Readonly<Record<string, string>>;

export interface CalendarSweepBounds {
  readonly startMs: number;
  readonly endMs: number;
}

export interface UpsertCalendarOccurrencesCombinedTxOptions {
  readonly timezone: string;
  readonly cachedAt: string;
  readonly syncGeneration: string;
  readonly fences: TombstoneFenceRegistry;
  readonly fenceToken: FenceToken;
  readonly calendarNameById?: CalendarNameLookup;
  /** Optional sweep watermark tracker preventing slow older fetches from resurrecting swept events. */
  readonly occurrenceSweepWatermarks?: OccurrenceSweepWatermarkTracker;
  /** Rebuild generation associated with `occurrenceSweepWatermarks`. */
  readonly expectedGeneration?: number;
}

export interface UpsertCalendarOccurrencesCombinedTxResult {
  readonly writtenCount: number;
  readonly committedEventIds: readonly string[];
  readonly committedCalendarIds: readonly string[];
}

export interface SweepStaleCalendarWindowTxOptions {
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly timezone: string;
  readonly keepSyncGeneration: string;
  readonly runStartedAt: string;
  readonly calendarId?: string;
}

export interface SweepStaleCalendarWindowTxResult {
  readonly deletedOccurrences: number;
  readonly deletedSearchItems: number;
}

export interface UpsertCalendarEventDocumentTxOptions {
  /** Requested `recurrenceId` (keys `calendar_cached_events`); falls back to `doc.recurrence_id ?? ''`. */
  readonly requestedRecurrenceId?: string | null;
  readonly cachedAt: string;
  readonly fences: TombstoneFenceRegistry;
  readonly fenceToken: FenceToken;
  readonly calendarNameById?: CalendarNameLookup;
}

export interface UpsertCalendarEventDocumentTxResult {
  readonly committed: boolean;
  readonly eventId: string;
  readonly calendarId: string;
}

export interface EvictCalendarEventsTxResult {
  readonly recentItemsRemoved: number;
  readonly occurrencesDeleted: number;
  readonly eventsDeleted: number;
  readonly searchItemsDeleted: number;
}

interface NormalizedCalendarSearchRowInput {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees: readonly string[];
  readonly startsAt: string;
  readonly endsAt: string;
  readonly wallStart: string;
  readonly wallEnd: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly recurring: boolean;
  readonly recurrenceJson: string | null;
  readonly excludedDates: readonly string[];
  readonly etag: string | null;
  readonly indexedAt: string;
}

interface RawExistingCalendarSearchRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly recurrence_json: string | null;
  readonly excluded_dates_json: string;
  readonly etag: string | null;
  readonly indexed_at: string;
  readonly [key: string]: unknown;
}

interface RawSweepSearchCandidateRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly excluded_dates_json: string;
  readonly [key: string]: unknown;
}

interface RawSurvivingOccurrenceKeyRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly [key: string]: unknown;
}

let calendarSyncGenerationCounter = 0;

/**
 * Generates a unique, monotonic sync generation marker for chunked occurrence
 * writes and foreground-safe sweeps.
 */
export function nextCalendarSyncGeneration(watermark: string): string {
  calendarSyncGenerationCounter += 1;
  return `${watermark}#${calendarSyncGenerationCounter}`;
}

/**
 * Resolves a Calendar's display name from an explicit lookup map first, then
 * from cached `calendar:cached:calendars`, returning `''` when unknown.
 */
export function lookupCalendarName(
  explicit: CalendarNameLookup | undefined,
  calendarId: string,
  cachedMap?: ReadonlyMap<string, string>,
): string {
  const id = calendarId.trim();
  if (!id) {
    return '';
  }
  if (explicit) {
    const raw =
      explicit instanceof Map
        ? explicit.get(id)
        : (explicit as Readonly<Record<string, string | undefined>>)[id];
    const trimmed = raw?.trim() ?? '';
    if (trimmed) {
      return trimmed;
    }
  }
  return cachedMap?.get(id)?.trim() ?? '';
}

/**
 * Computes the timezone-safe inner intersection
 * `[max(utcStartMs, zonedStartMs), min(utcEndMs, zonedEndMs))`
 * so sweeping `[start, end)` in `timezone` protects both UTC-midnight all-day
 * boundary events and UTC±14 zoned edge events from false eviction.
 */
export function computeTimezoneSafeSweepBounds(
  start: string,
  end: string,
  timezone: string,
): CalendarSweepBounds | null {
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return null;
  }
  const utcStartMs = Date.parse(`${start}T00:00:00.000Z`);
  const utcEndMs = Date.parse(`${end}T00:00:00.000Z`);
  if (!Number.isFinite(utcStartMs) || !Number.isFinite(utcEndMs) || utcEndMs <= utcStartMs) {
    return null;
  }

  let zonedStartMs = utcStartMs;
  let zonedEndMs = utcEndMs;
  try {
    const zs = wallClockToInstant(`${start}T00:00:00`, timezone);
    const ze = wallClockToInstant(`${end}T00:00:00`, timezone);
    if (Number.isFinite(zs)) {
      zonedStartMs = zs;
    }
    if (Number.isFinite(ze)) {
      zonedEndMs = ze;
    }
  } catch {
    // Fall back to UTC bounds when `timezone` is unrecognized.
  }

  const safeStartMs = Math.max(utcStartMs, zonedStartMs);
  const safeEndMs = Math.min(utcEndMs, zonedEndMs);
  if (!Number.isFinite(safeStartMs) || !Number.isFinite(safeEndMs) || safeEndMs <= safeStartMs) {
    return null;
  }
  return {
    startMs: Math.floor(safeStartMs),
    endMs: Math.floor(safeEndMs),
  };
}

export async function upsertCalendarSearchRowTx(
  tx: SqliteTransaction,
  item: NormalizedCalendarSearchRowInput,
): Promise<void> {
  await tx.run(
    `INSERT INTO calendar_search_items (
      event_id,
      recurrence_id,
      calendar_id,
      calendar_name,
      summary,
      location,
      description,
      attendees_json,
      attendees_text,
      starts_at,
      ends_at,
      wall_start,
      wall_end,
      timezone,
      all_day,
      recurring,
      recurrence_json,
      excluded_dates_json,
      etag,
      indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id, recurrence_id) DO UPDATE SET
      calendar_id = excluded.calendar_id,
      calendar_name = excluded.calendar_name,
      summary = excluded.summary,
      location = excluded.location,
      description = excluded.description,
      attendees_json = excluded.attendees_json,
      attendees_text = excluded.attendees_text,
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at,
      wall_start = excluded.wall_start,
      wall_end = excluded.wall_end,
      timezone = excluded.timezone,
      all_day = excluded.all_day,
      recurring = excluded.recurring,
      recurrence_json = excluded.recurrence_json,
      excluded_dates_json = excluded.excluded_dates_json,
      etag = excluded.etag,
      indexed_at = excluded.indexed_at
    WHERE calendar_search_items.indexed_at <= excluded.indexed_at`,
    [
      item.eventId,
      item.recurrenceId,
      item.calendarId,
      item.calendarName,
      item.summary,
      item.location,
      item.description,
      JSON.stringify(item.attendees),
      item.attendees.join('\n'),
      item.startsAt,
      item.endsAt,
      item.wallStart,
      item.wallEnd,
      item.timezone,
      item.allDay ? 1 : 0,
      item.recurring ? 1 : 0,
      item.recurrenceJson,
      JSON.stringify(item.excludedDates),
      item.etag,
      item.indexedAt,
    ],
  );
}

async function hasNewerDifferentVersionInTableTx(
  tx: SqliteTransaction,
  table: 'calendar_cached_occurrences' | 'calendar_cached_events' | 'calendar_search_items',
  timestampColumn: 'cached_at' | 'indexed_at',
  eventId: string,
  calendarId: string,
  etag: string | null,
  watermark: string,
): Promise<boolean> {
  const row = etag
    ? await tx.getFirst<{ readonly found: number }>(
        `SELECT 1 AS found
         FROM ${table}
         WHERE event_id = ?
           AND ${timestampColumn} > ?
           AND (calendar_id <> ? OR COALESCE(etag, '') <> ?)
         LIMIT 1`,
        [eventId, watermark, calendarId, etag],
      )
    : await tx.getFirst<{ readonly found: number }>(
        `SELECT 1 AS found
         FROM ${table}
         WHERE event_id = ?
           AND ${timestampColumn} > ?
           AND calendar_id <> ?
         LIMIT 1`,
        [eventId, watermark, calendarId],
      );
  return row !== null;
}

/**
 * Atomically upserts a bounded chunk of Calendar occurrences into both
 * `calendar_cached_occurrences` and `calendar_search_items` inside an open
 * transaction (caller MUST hold `useFtsLane: true`).
 *
 * Enforces:
 * - Both `('calendar', eventId)` and `('calendar', calendarId)` tombstone fences.
 * - Monotonic freshness (`cached_at` / `indexed_at` strictly newer rows are never
 *   overwritten or pruned by older out-of-order responses).
 * - Automatic `calendar_name` resolution from cached `calendar:cached:calendars`
 *   when `calendarNameById` omits an ID.
 * - Rich-field preservation on matching `(etag, calendar_id)` and freshness-guarded
 *   stale-etag sibling pruning.
 */
export async function upsertCalendarOccurrencesCombinedTx(
  tx: SqliteTransaction,
  items: readonly CalendarEventResource[],
  options: UpsertCalendarOccurrencesCombinedTxOptions,
): Promise<UpsertCalendarOccurrencesCombinedTxResult> {
  if (items.length === 0) {
    return { writtenCount: 0, committedEventIds: [], committedCalendarIds: [] };
  }

  let cachedCalendarNames: ReadonlyMap<string, string> | undefined;
  const resolveCalName = async (calendarId: string): Promise<string> => {
    const fromExplicit = lookupCalendarName(options.calendarNameById, calendarId);
    if (fromExplicit) {
      return fromExplicit;
    }
    if (cachedCalendarNames === undefined) {
      cachedCalendarNames = await loadCachedCalendarNameMapTx(tx);
    }
    return lookupCalendarName(undefined, calendarId, cachedCalendarNames);
  };

  let writtenCount = 0;
  const committedEventIds = new Set<string>();
  const committedCalendarIds = new Set<string>();

  for (const occ of items) {
    const prepared: PreparedCalendarOccurrenceRow | null = toPreparedCalendarOccurrenceRow(
      occ,
      options.timezone,
    );
    if (!prepared) {
      continue;
    }

    if (
      isCalendarEntityFencedForToken(
        options.fences,
        { eventId: prepared.eventId, calendarId: prepared.calendarId },
        options.fenceToken,
      )
    ) {
      continue;
    }

    if (
      options.occurrenceSweepWatermarks &&
      options.expectedGeneration !== undefined &&
      options.occurrenceSweepWatermarks.isIntervalSweptAfter(
        prepared.startMs,
        prepared.endMs,
        options.cachedAt,
        options.expectedGeneration,
      )
    ) {
      // A strictly newer fetch already completed an authoritative sweep covering
      // this occurrence's interval — skip to avoid resurrecting deleted events.
      continue;
    }

    const incomingEtag = prepared.etag?.trim() || null;

    // 1. `calendar_cached_occurrences` (freshness-guarded + stale-etag pruning)
    const newerBulkVersion = await hasNewerDifferentVersionInTableTx(
      tx,
      'calendar_cached_occurrences',
      'cached_at',
      prepared.eventId,
      prepared.calendarId,
      incomingEtag,
      options.cachedAt,
    );
    if (!newerBulkVersion) {
      if (incomingEtag) {
        await tx.run(
          `DELETE FROM calendar_cached_occurrences
           WHERE event_id = ? AND COALESCE(etag, '') <> ? AND cached_at < ?`,
          [prepared.eventId, incomingEtag, options.cachedAt],
        );
      }

      await tx.run(
        `INSERT INTO calendar_cached_occurrences (
          occurrence_key,
          event_id,
          recurrence_id,
          calendar_id,
          start_iso,
          end_iso,
          start_ms,
          end_ms,
          all_day,
          payload_json,
          etag,
          sync_generation,
          cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(occurrence_key) DO UPDATE SET
          end_iso = excluded.end_iso,
          start_ms = excluded.start_ms,
          end_ms = excluded.end_ms,
          all_day = excluded.all_day,
          payload_json = excluded.payload_json,
          etag = excluded.etag,
          sync_generation = excluded.sync_generation,
          cached_at = excluded.cached_at
        WHERE calendar_cached_occurrences.cached_at <= excluded.cached_at`,
        [
          prepared.occurrenceKey,
          prepared.eventId,
          prepared.recurrenceId,
          prepared.calendarId,
          prepared.startIso,
          prepared.endIso,
          prepared.startMs,
          prepared.endMs,
          prepared.allDay ? 1 : 0,
          JSON.stringify(prepared.payload),
          incomingEtag,
          options.syncGeneration,
          options.cachedAt,
        ],
      );
    }

    // 2. `calendar_search_items` (freshness-guarded, rich-field preserving, auto calendar_name)
    const existingSearch = await tx.getFirst<RawExistingCalendarSearchRow>(
      `SELECT
        calendar_id,
        calendar_name,
        location,
        description,
        attendees_json,
        wall_start,
        wall_end,
        timezone,
        recurrence_json,
        excluded_dates_json,
        etag,
        indexed_at
       FROM calendar_search_items
       WHERE event_id = ? AND recurrence_id = ?`,
      [prepared.eventId, prepared.recurrenceId],
    );

    const existingSearchIsNewer =
      existingSearch !== null && existingSearch.indexed_at > options.cachedAt;
    const newerSearchVersion = existingSearchIsNewer
      ? true
      : await hasNewerDifferentVersionInTableTx(
          tx,
          'calendar_search_items',
          'indexed_at',
          prepared.eventId,
          prepared.calendarId,
          incomingEtag,
          options.cachedAt,
        );

    if (!newerSearchVersion) {
      if (incomingEtag) {
        await tx.run(
          `DELETE FROM calendar_search_items
           WHERE event_id = ? AND COALESCE(etag, '') <> ? AND indexed_at < ?`,
          [prepared.eventId, incomingEtag, options.cachedAt],
        );
      }

      const sameVersion =
        existingSearch !== null &&
        existingSearch.calendar_id === prepared.calendarId &&
        incomingEtag !== null &&
        existingSearch.etag !== null &&
        existingSearch.etag === incomingEtag;

      const details = occ.occurrence_details ?? null;
      const incomingAttendees = details
        ? dedupeStringsCaseInsensitive([...(details.attendees ?? []), details.organizer])
        : [];
      const incomingLocation = (details?.location ?? '').trim();
      const incomingDescription = (details?.description ?? '').trim();
      const incomingWallStart = (details?.wall_start ?? '').trim();
      const incomingWallEnd = (details?.wall_end ?? '').trim();
      const incomingTimezone = (occ.start_zone ?? details?.timezone ?? '').trim();
      const resolvedCalendarName =
        (await resolveCalName(prepared.calendarId)) ||
        (sameVersion ? existingSearch.calendar_name : '');

      await upsertCalendarSearchRowTx(tx, {
        eventId: prepared.eventId,
        recurrenceId: prepared.recurrenceId,
        calendarId: prepared.calendarId,
        calendarName: resolvedCalendarName,
        summary: (occ.summary ?? '').trim(),
        location: incomingLocation || (sameVersion ? existingSearch.location : ''),
        description: incomingDescription || (sameVersion ? existingSearch.description : ''),
        attendees:
          incomingAttendees.length > 0
            ? incomingAttendees
            : sameVersion
              ? parseJsonStringArray(existingSearch.attendees_json)
              : [],
        startsAt: prepared.startIso,
        endsAt: (occ.end ?? '').trim(),
        wallStart: incomingWallStart || (sameVersion ? existingSearch.wall_start : ''),
        wallEnd: incomingWallEnd || (sameVersion ? existingSearch.wall_end : ''),
        timezone: incomingTimezone || (sameVersion ? existingSearch.timezone : ''),
        allDay: prepared.allDay,
        recurring: Boolean(occ.recurring),
        recurrenceJson: sameVersion ? existingSearch.recurrence_json : null,
        excludedDates: sameVersion ? parseJsonStringArray(existingSearch.excluded_dates_json) : [],
        etag: incomingEtag,
        indexedAt: options.cachedAt,
      });
    }

    writtenCount += 1;
    committedEventIds.add(prepared.eventId);
    committedCalendarIds.add(prepared.calendarId);
  }

  return {
    writtenCount,
    committedEventIds: [...committedEventIds],
    committedCalendarIds: [...committedCalendarIds],
  };
}

function resolveSearchRowIntervalMs(
  row: Pick<
    RawSweepSearchCandidateRow,
    'starts_at' | 'ends_at' | 'wall_start' | 'wall_end' | 'timezone' | 'all_day'
  >,
  fallbackTimezone: string,
): {
  readonly startMs: number;
  readonly endMs: number;
  readonly resolvedStart: string;
  readonly isAllDay: boolean;
} | null {
  const rawStart = row.starts_at.trim();
  const rawEnd = row.ends_at.trim();
  const rawWallStart = row.wall_start.trim();
  const rawWallEnd = row.wall_end.trim();
  const isAllDay = row.all_day === 1 || isValidCivilDate(rawStart);

  if (isAllDay) {
    const startDate = isValidCivilDate(rawWallStart.slice(0, 10))
      ? rawWallStart.slice(0, 10)
      : rawStart.slice(0, 10);
    if (!isValidCivilDate(startDate)) {
      return null;
    }
    const endDateCandidate = isValidCivilDate(rawWallEnd.slice(0, 10))
      ? rawWallEnd.slice(0, 10)
      : isValidCivilDate(rawEnd.slice(0, 10))
        ? rawEnd.slice(0, 10)
        : '';
    const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
    const rawEndMs = endDateCandidate
      ? Date.parse(`${endDateCandidate}T00:00:00.000Z`)
      : startMs + CALENDAR_DAY_MS;
    if (!Number.isFinite(startMs)) {
      return null;
    }
    const endMs =
      Number.isFinite(rawEndMs) && rawEndMs > startMs ? rawEndMs : startMs + CALENDAR_DAY_MS;
    return {
      startMs: Math.floor(startMs),
      endMs: Math.floor(endMs),
      resolvedStart: startDate,
      isAllDay: true,
    };
  }

  const effectiveStart = rawStart || rawWallStart;
  if (!effectiveStart) {
    return null;
  }
  const effectiveEnd = rawEnd || rawWallEnd;

  let startMs: number;
  let endMs: number;
  if (ZONED_TIMESTAMP_SUFFIX_RE.test(effectiveStart)) {
    startMs = Date.parse(effectiveStart);
    endMs =
      effectiveEnd && ZONED_TIMESTAMP_SUFFIX_RE.test(effectiveEnd)
        ? Date.parse(effectiveEnd)
        : startMs + 1;
  } else {
    const zone = row.timezone.trim() || fallbackTimezone;
    let parsedStart = Number.NaN;
    let parsedEnd = Number.NaN;
    try {
      parsedStart = wallClockToInstant(effectiveStart, zone);
      parsedEnd = effectiveEnd ? wallClockToInstant(effectiveEnd, zone) : Number.NaN;
    } catch {
      parsedStart = Number.NaN;
      parsedEnd = Number.NaN;
    }
    startMs = Number.isFinite(parsedStart) ? parsedStart : Date.parse(`${effectiveStart}Z`);
    endMs = Number.isFinite(parsedEnd)
      ? parsedEnd
      : effectiveEnd
        ? Date.parse(`${effectiveEnd}Z`)
        : startMs + 1;
  }

  if (!Number.isFinite(startMs)) {
    return null;
  }
  const safeStartMs = Math.floor(startMs);
  const safeEndMs =
    Number.isFinite(endMs) && endMs > safeStartMs ? Math.floor(endMs) : safeStartMs + 1;
  return {
    startMs: safeStartMs,
    endMs: safeEndMs,
    resolvedStart: effectiveStart,
    isAllDay: false,
  };
}

/**
 * Foreground-safe inner-intersection sweep over `[rangeStartMs, rangeEndMs)`
 * inside an open FTS-lane transaction:
 *
 * 1. Deletes `calendar_cached_occurrences` rows overlapping `[rangeStartMs, rangeEndMs)`
 *    whose `sync_generation <> keepSyncGeneration AND cached_at < runStartedAt`.
 * 2. Deletes stale `calendar_search_items` rows (`indexed_at < runStartedAt`) in
 *    the swept window whose backing occurrence no longer survives in
 *    `calendar_cached_occurrences`:
 *    - Non-master rows (`TRIM(recurrence_id) <> ''`) overlapping `[rangeStartMs, rangeEndMs)`
 *      whose `(event_id, recurrence_id)` is absent from surviving `calendar_cached_occurrences`.
 *    - Non-recurring master rows (`TRIM(recurrence_id) = '' AND recurring = 0`)
 *      overlapping `[rangeStartMs, rangeEndMs)` with zero surviving occurrences.
 *    - Recurring master rows (`TRIM(recurrence_id) = '' AND recurring = 1`) whose own
 *      `starts_at` falls strictly inside `[rangeStartMs, rangeEndMs)`, whose own start
 *      is NOT excluded by `excluded_dates_json`, and that have zero surviving occurrences.
 */
export async function sweepStaleCalendarWindowTx(
  tx: SqliteTransaction,
  options: SweepStaleCalendarWindowTxOptions,
): Promise<SweepStaleCalendarWindowTxResult> {
  const rangeStart = Math.floor(options.rangeStartMs);
  const rangeEnd = Math.floor(options.rangeEndMs);
  const keepGen = options.keepSyncGeneration.trim();
  const runStartedAt = options.runStartedAt.trim();
  const calendarIdFilter = options.calendarId?.trim() || null;

  if (!keepGen || !runStartedAt || rangeEnd <= rangeStart) {
    return { deletedOccurrences: 0, deletedSearchItems: 0 };
  }

  // 1. Sweep `calendar_cached_occurrences` (strictly freshness-guarded)
  const bulkRes = calendarIdFilter
    ? await tx.run(
        `DELETE FROM calendar_cached_occurrences
         WHERE calendar_id = ?
           AND start_ms < ? AND end_ms > ?
           AND sync_generation <> ?
           AND cached_at < ?`,
        [calendarIdFilter, rangeEnd, rangeStart, keepGen, runStartedAt],
      )
    : await tx.run(
        `DELETE FROM calendar_cached_occurrences
         WHERE start_ms < ? AND end_ms > ?
           AND sync_generation <> ?
           AND cached_at < ?`,
        [rangeEnd, rangeStart, keepGen, runStartedAt],
      );

  // 2. Sweep stale `calendar_search_items` in the same transaction
  const preStartDate = new Date(rangeStart - 2 * CALENDAR_DAY_MS).toISOString().slice(0, 10);
  const preEndDate = new Date(rangeEnd + 2 * CALENDAR_DAY_MS).toISOString().slice(0, 10);

  const searchCandidates = calendarIdFilter
    ? await tx.getAll<RawSweepSearchCandidateRow>(
        `SELECT event_id, recurrence_id, calendar_id, starts_at, ends_at, wall_start, wall_end,
                timezone, all_day, recurring, excluded_dates_json
         FROM calendar_search_items
         WHERE calendar_id = ?
           AND indexed_at < ?
           AND (
             (starts_at <> '' AND substr(starts_at, 1, 10) < ? AND substr(CASE WHEN ends_at <> '' THEN ends_at ELSE starts_at END, 1, 10) >= ?)
             OR (wall_start <> '' AND substr(wall_start, 1, 10) < ? AND substr(CASE WHEN wall_end <> '' THEN wall_end ELSE wall_start END, 1, 10) >= ?)
           )`,
        [calendarIdFilter, runStartedAt, preEndDate, preStartDate, preEndDate, preStartDate],
      )
    : await tx.getAll<RawSweepSearchCandidateRow>(
        `SELECT event_id, recurrence_id, calendar_id, starts_at, ends_at, wall_start, wall_end,
                timezone, all_day, recurring, excluded_dates_json
         FROM calendar_search_items
         WHERE indexed_at < ?
           AND (
             (starts_at <> '' AND substr(starts_at, 1, 10) < ? AND substr(CASE WHEN ends_at <> '' THEN ends_at ELSE starts_at END, 1, 10) >= ?)
             OR (wall_start <> '' AND substr(wall_start, 1, 10) < ? AND substr(CASE WHEN wall_end <> '' THEN wall_end ELSE wall_start END, 1, 10) >= ?)
           )`,
        [runStartedAt, preEndDate, preStartDate, preEndDate, preStartDate],
      );

  const inWindowCandidates: RawSweepSearchCandidateRow[] = [];
  for (const row of searchCandidates) {
    const interval = resolveSearchRowIntervalMs(row, options.timezone);
    if (!interval) {
      continue;
    }
    const recurrenceId = row.recurrence_id.trim();
    if (recurrenceId !== '') {
      // Non-master row overlapping the swept inner window
      if (interval.startMs < rangeEnd && interval.endMs > rangeStart) {
        inWindowCandidates.push(row);
      }
      continue;
    }
    if (row.recurring === 0) {
      // Non-recurring event overlapping the swept inner window
      if (interval.startMs < rangeEnd && interval.endMs > rangeStart) {
        inWindowCandidates.push(row);
      }
      continue;
    }
    // Recurring master row: only candidate if its own starts_at falls strictly inside
    // the swept inner window and is not itself excluded by EXDATE.
    if (
      interval.startMs >= rangeStart &&
      interval.startMs < rangeEnd &&
      !isRecurringMasterStartExcluded(row, interval.resolvedStart, interval.isAllDay)
    ) {
      inWindowCandidates.push(row);
    }
  }

  let deletedSearchItems = 0;
  if (inWindowCandidates.length > 0) {
    const candidateEventIds = dedupeStrings(inWindowCandidates.map((r) => r.event_id));
    const survivingEventIds = new Set<string>();
    const survivingOccurrenceKeys = new Set<string>();

    for (let offset = 0; offset < candidateEventIds.length; offset += SQL_IN_CHUNK_LIMIT) {
      const chunk = candidateEventIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = await tx.getAll<RawSurvivingOccurrenceKeyRow>(
        `SELECT DISTINCT event_id, recurrence_id
         FROM calendar_cached_occurrences
         WHERE event_id IN (${placeholders})`,
        chunk,
      );
      for (const surviving of rows) {
        survivingEventIds.add(surviving.event_id);
        survivingOccurrenceKeys.add(`${surviving.event_id}\u0000${surviving.recurrence_id.trim()}`);
      }
    }

    for (const candidate of inWindowCandidates) {
      const recId = candidate.recurrence_id.trim();
      const shouldDelete =
        recId !== ''
          ? !survivingOccurrenceKeys.has(`${candidate.event_id}\u0000${recId}`)
          : !survivingEventIds.has(candidate.event_id);
      if (!shouldDelete) {
        continue;
      }
      const delRes = await tx.run(
        `DELETE FROM calendar_search_items
         WHERE event_id = ? AND recurrence_id = ? AND indexed_at < ?`,
        [candidate.event_id, candidate.recurrence_id, runStartedAt],
      );
      deletedSearchItems += delRes.changes;
    }
  }

  return {
    deletedOccurrences: bulkRes.changes,
    deletedSearchItems,
  };
}

/**
 * Atomically upserts one full `CalendarEventDocument` into `calendar_cached_events`
 * (keyed by requested `recurrenceId ?? doc.recurrence_id ?? ''`) and
 * `calendar_search_items` (master `''` + parsed non-cancelled `RECURRENCE-ID`
 * overrides from `doc.icalendar`) inside an open FTS-lane transaction.
 */
export async function upsertCalendarEventDocumentTx(
  tx: SqliteTransaction,
  doc: CalendarEventDocument,
  options: UpsertCalendarEventDocumentTxOptions,
): Promise<UpsertCalendarEventDocumentTxResult> {
  const eventId = doc.id.trim();
  const calendarId = doc.calendar_id.trim();
  if (!eventId || !calendarId) {
    return { committed: false, eventId, calendarId };
  }

  if (isCalendarEntityFencedForToken(options.fences, { eventId, calendarId }, options.fenceToken)) {
    return { committed: false, eventId, calendarId };
  }

  const cacheRecurrenceId =
    options.requestedRecurrenceId?.trim() || (doc.recurrence_id ?? '').trim();
  const incomingEtag = doc.etag?.trim() || null;

  // 1. `calendar_cached_events` keyed by requested recurrenceId
  const existingCachedEvent = await tx.getFirst<{ readonly cached_at: string }>(
    `SELECT cached_at
     FROM calendar_cached_events
     WHERE event_id = ? AND recurrence_id = ?`,
    [eventId, cacheRecurrenceId],
  );
  const cachedEventIsNewer =
    existingCachedEvent !== null && existingCachedEvent.cached_at > options.cachedAt;
  const newerCachedEventVersion = cachedEventIsNewer
    ? true
    : await hasNewerDifferentVersionInTableTx(
        tx,
        'calendar_cached_events',
        'cached_at',
        eventId,
        calendarId,
        incomingEtag,
        options.cachedAt,
      );

  let wroteCachedEvent = false;
  if (!newerCachedEventVersion) {
    if (incomingEtag) {
      await tx.run(
        `DELETE FROM calendar_cached_events
         WHERE event_id = ? AND COALESCE(etag, '') <> ? AND cached_at <= ?`,
        [eventId, incomingEtag, options.cachedAt],
      );
    }

    await tx.run(
      `INSERT INTO calendar_cached_events (
        event_id,
        recurrence_id,
        calendar_id,
        payload_json,
        etag,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, recurrence_id) DO UPDATE SET
        calendar_id = excluded.calendar_id,
        payload_json = excluded.payload_json,
        etag = excluded.etag,
        cached_at = excluded.cached_at
      WHERE calendar_cached_events.cached_at <= excluded.cached_at`,
      [eventId, cacheRecurrenceId, calendarId, JSON.stringify(doc), incomingEtag, options.cachedAt],
    );
    wroteCachedEvent = true;
  }

  // 2. `calendar_search_items` as master ('') + parsed non-cancelled RECURRENCE-ID overrides
  const existingMasterSearch = await tx.getFirst<RawExistingCalendarSearchRow>(
    `SELECT
      calendar_id,
      calendar_name,
      location,
      description,
      attendees_json,
      wall_start,
      wall_end,
      timezone,
      recurrence_json,
      excluded_dates_json,
      etag,
      indexed_at
     FROM calendar_search_items
     WHERE event_id = ? AND recurrence_id = ''`,
    [eventId],
  );
  const masterSearchIsNewer =
    existingMasterSearch !== null && existingMasterSearch.indexed_at > options.cachedAt;
  const sameVersionMaster =
    existingMasterSearch !== null &&
    existingMasterSearch.calendar_id === calendarId &&
    incomingEtag !== null &&
    existingMasterSearch.etag !== null &&
    existingMasterSearch.etag === incomingEtag;
  const hasNewerDifferentSearchVersion = await hasNewerDifferentVersionInTableTx(
    tx,
    'calendar_search_items',
    'indexed_at',
    eventId,
    calendarId,
    incomingEtag,
    options.cachedAt,
  );

  // Allow writing when no strictly newer version exists, OR when a newer
  // same-(etag, calendar_id) occurrences fetch wrote a bare row first so this
  // detail fetch can still enrich its richer fields while preserving the newer `indexed_at`.
  const canWriteMasterSearch =
    !hasNewerDifferentSearchVersion && (!masterSearchIsNewer || sameVersionMaster);

  let wroteSearchItems = false;
  if (canWriteMasterSearch) {
    if (incomingEtag) {
      await tx.run(
        `DELETE FROM calendar_search_items
         WHERE event_id = ? AND COALESCE(etag, '') <> ? AND indexed_at <= ?`,
        [eventId, incomingEtag, options.cachedAt],
      );
    }

    let calendarName = lookupCalendarName(options.calendarNameById, calendarId);
    if (!calendarName) {
      const cachedMap = await loadCachedCalendarNameMapTx(tx);
      calendarName = lookupCalendarName(undefined, calendarId, cachedMap);
    }
    if (!calendarName && sameVersionMaster) {
      calendarName = existingMasterSearch.calendar_name;
    }

    const start = (doc.start ?? '').trim();
    const end = (doc.end ?? '').trim();
    const allDay = isValidCivilDate(start);
    const icalData = parseIcalendarRecurrenceData(doc.icalendar);
    const recurrenceRule = resolveNormalizedRecurrence(doc.recurrence, icalData.masterRRule, null);
    const incomingAttendees = dedupeStringsCaseInsensitive([
      ...(doc.attendees ?? []),
      doc.organizer,
    ]);
    const summary = (doc.summary ?? '').trim();
    const incomingLocation = (doc.location ?? '').trim();
    const incomingDescription = (doc.description ?? '').trim();
    const incomingWallStart = (doc.wall_start ?? '').trim();
    const incomingWallEnd = (doc.wall_end ?? '').trim();
    const incomingTimezone = (doc.timezone ?? doc.start_zone ?? '').trim();
    const incomingRecurrenceJson = recurrenceRule ? JSON.stringify(recurrenceRule) : null;

    const enrichNewerSameVersion = masterSearchIsNewer && sameVersionMaster;
    const effectiveMasterIndexedAt = enrichNewerSameVersion
      ? existingMasterSearch.indexed_at
      : options.cachedAt;
    const effectiveLocation =
      incomingLocation || (enrichNewerSameVersion ? existingMasterSearch.location : '');
    const effectiveDescription =
      incomingDescription || (enrichNewerSameVersion ? existingMasterSearch.description : '');
    const effectiveAttendees =
      incomingAttendees.length > 0
        ? incomingAttendees
        : enrichNewerSameVersion
          ? parseJsonStringArray(existingMasterSearch.attendees_json)
          : [];
    const effectiveWallStart =
      incomingWallStart || (enrichNewerSameVersion ? existingMasterSearch.wall_start : '');
    const effectiveWallEnd =
      incomingWallEnd || (enrichNewerSameVersion ? existingMasterSearch.wall_end : '');
    const effectiveTimezone =
      incomingTimezone || (enrichNewerSameVersion ? existingMasterSearch.timezone : '');
    const effectiveRecurrenceJson =
      incomingRecurrenceJson ??
      (enrichNewerSameVersion ? existingMasterSearch.recurrence_json : null);
    const effectiveExcludedDates =
      icalData.excludedDates.length > 0
        ? icalData.excludedDates
        : enrichNewerSameVersion
          ? parseJsonStringArray(existingMasterSearch.excluded_dates_json)
          : [];

    await upsertCalendarSearchRowTx(tx, {
      eventId,
      recurrenceId: '',
      calendarId,
      calendarName,
      summary,
      location: effectiveLocation,
      description: effectiveDescription,
      attendees: effectiveAttendees,
      startsAt: start,
      endsAt: end,
      wallStart: effectiveWallStart,
      wallEnd: effectiveWallEnd,
      timezone: effectiveTimezone,
      allDay,
      recurring: Boolean(doc.recurring || recurrenceRule !== null),
      recurrenceJson: effectiveRecurrenceJson,
      excludedDates: effectiveExcludedDates,
      etag: incomingEtag,
      indexedAt: effectiveMasterIndexedAt,
    });

    // Remove any older search override rows now cancelled/excluded in `icalData`
    const activeOverrideIds = new Set(icalData.overrides.map((override) => override.recurrenceId));
    for (const ex of icalData.excludedDates) {
      if (!activeOverrideIds.has(ex)) {
        await tx.run(
          `DELETE FROM calendar_search_items
           WHERE event_id = ? AND recurrence_id = ? AND indexed_at <= ?`,
          [eventId, ex, options.cachedAt],
        );
      }
    }

    // Index non-cancelled RECURRENCE-ID overrides at their moved/edited dates
    // (overrides using iCalendar DURATION may have `end: ''`, which is handled safely).
    // When the master start is a zoned UTC/offset instant, skip overrides whose
    // `RECURRENCE-ID` could not be resolved to a zoned instant (e.g. Windows/Outlook
    // TZID like "Eastern Standard Time") so we never insert a duplicate local-time row
    // alongside the canonical UTC-keyed occurrence from `/api/v1/calendar/occurrences`.
    const masterHasZonedInstant = !allDay && ZONED_TIMESTAMP_SUFFIX_RE.test(start);
    for (const override of icalData.overrides) {
      if (
        masterHasZonedInstant &&
        !override.allDay &&
        !ZONED_TIMESTAMP_SUFFIX_RE.test(override.recurrenceId)
      ) {
        continue;
      }

      const existingOverride = await tx.getFirst<RawExistingCalendarSearchRow>(
        `SELECT
          calendar_id,
          calendar_name,
          location,
          description,
          attendees_json,
          wall_start,
          wall_end,
          timezone,
          recurrence_json,
          excluded_dates_json,
          etag,
          indexed_at
         FROM calendar_search_items
         WHERE event_id = ? AND recurrence_id = ?`,
        [eventId, override.recurrenceId],
      );
      const overrideIsNewer =
        existingOverride !== null && existingOverride.indexed_at > options.cachedAt;
      const sameVersionOverride =
        existingOverride !== null &&
        existingOverride.calendar_id === calendarId &&
        incomingEtag !== null &&
        existingOverride.etag !== null &&
        existingOverride.etag === incomingEtag;
      if (overrideIsNewer && !sameVersionOverride) {
        continue;
      }

      const enrichOverride = overrideIsNewer && sameVersionOverride;
      const overrideLocation = (override.location ?? effectiveLocation).trim();
      const overrideDescription = (override.description ?? effectiveDescription).trim();
      const overrideAttendees = override.attendees ?? effectiveAttendees;
      const overrideTimezone = (override.timezone || effectiveTimezone).trim();

      await upsertCalendarSearchRowTx(tx, {
        eventId,
        recurrenceId: override.recurrenceId,
        calendarId,
        calendarName: calendarName || (enrichOverride ? existingOverride.calendar_name : ''),
        summary: override.summary ?? summary,
        location: overrideLocation || (enrichOverride ? existingOverride.location : ''),
        description: overrideDescription || (enrichOverride ? existingOverride.description : ''),
        attendees:
          overrideAttendees.length > 0
            ? overrideAttendees
            : enrichOverride
              ? parseJsonStringArray(existingOverride.attendees_json)
              : [],
        startsAt: override.start,
        endsAt: override.end,
        wallStart: override.wallStart || (enrichOverride ? existingOverride.wall_start : ''),
        wallEnd: override.wallEnd || (enrichOverride ? existingOverride.wall_end : ''),
        timezone: overrideTimezone || (enrichOverride ? existingOverride.timezone : ''),
        allDay: override.allDay,
        recurring: true,
        recurrenceJson: null,
        excludedDates: [],
        etag: incomingEtag,
        indexedAt: enrichOverride ? existingOverride.indexed_at : options.cachedAt,
      });
    }

    wroteSearchItems = true;
  }

  return {
    committed: wroteCachedEvent || wroteSearchItems,
    eventId,
    calendarId,
  };
}

/**
 * Atomically evicts one or more Calendar events across `recent_opened_items`
 * (`pillar = 'calendar'`, deleted FIRST), `calendar_cached_occurrences`,
 * `calendar_cached_events`, and `calendar_search_items` inside an open
 * FTS-lane transaction.
 */
export async function evictCalendarEventsTx(
  tx: SqliteTransaction,
  eventIds: readonly string[],
): Promise<EvictCalendarEventsTxResult> {
  const uniqueIds = dedupeStrings(eventIds);
  if (uniqueIds.length === 0) {
    return {
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }

  let recentItemsRemoved = 0;
  let occurrencesDeleted = 0;
  let eventsDeleted = 0;
  let searchItemsDeleted = 0;

  for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');

    // 1. Delete `recent_opened_items` FIRST (before bulk & FTS5 tables)
    const rRecent = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'calendar' AND item_id IN (${placeholders})`,
      chunk,
    );
    const rOcc = await tx.run(
      `DELETE FROM calendar_cached_occurrences WHERE event_id IN (${placeholders})`,
      chunk,
    );
    const rEvt = await tx.run(
      `DELETE FROM calendar_cached_events WHERE event_id IN (${placeholders})`,
      chunk,
    );
    const rSearch = await tx.run(
      `DELETE FROM calendar_search_items WHERE event_id IN (${placeholders})`,
      chunk,
    );

    recentItemsRemoved += rRecent.changes;
    occurrencesDeleted += rOcc.changes;
    eventsDeleted += rEvt.changes;
    searchItemsDeleted += rSearch.changes;
  }

  return {
    recentItemsRemoved,
    occurrencesDeleted,
    eventsDeleted,
    searchItemsDeleted,
  };
}
