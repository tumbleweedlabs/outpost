import type { CalendarEventDocument, CalendarEventResource } from '../../calendar-primitives/types';
import { isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { SqliteTransaction } from '../../storage/types';
import type { StoreCoreBundle } from '../core/index';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteSkipReason } from '../core/types';
import {
  dedupeStrings,
  isCalendarEntityFencedForToken,
  loadCachedCalendarNameMapTx,
  persistCalendarCacheWriteSafely,
  readCachedCalendarsEnvelopeTx,
  SQL_IN_CHUNK_LIMIT,
  writeCachedCalendarsEnvelopeTx,
  type MonotonicWatermarkClock,
  type OccurrenceSweepWatermarkTracker,
} from './calendar-sql-core';
import {
  evictCalendarEventsTx,
  nextCalendarSyncGeneration,
  upsertCalendarEventDocumentTx,
  upsertCalendarOccurrencesCombinedTx,
  type CalendarNameLookup,
} from './calendar-sql-writes';

export interface CalendarProjectionsReconcileDeps {
  readonly core: StoreCoreBundle;
  readonly watermarkClock: MonotonicWatermarkClock;
  readonly occurrenceSweepWatermarks: OccurrenceSweepWatermarkTracker;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface UpsertCachedEventDocumentsOptions {
  /** Optional explicit calendar-name map; omits fall back to cached `calendar:cached:calendars`. */
  readonly calendarNameById?: CalendarNameLookup;
  /** Optional requested `recurrence_id` key override when upserting a single occurrence detail document. */
  readonly requestedRecurrenceId?: string | null;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
  /**
   * Optional pre-captured fence token. When omitted, captures a fresh monotonic
   * token immediately so explicit local projections supersede older fences.
   */
  readonly fetchToken?: FenceToken;
  readonly chunkSize?: number;
}

export interface UpsertCachedEventDocumentsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly writtenCount: number;
}

export interface UpsertCachedOccurrencesOptions {
  /** Viewer IANA timezone used to resolve floating occurrence timestamps (defaults to `'UTC'`). */
  readonly timezone?: string;
  /** Optional explicit calendar-name map; omits fall back to cached `calendar:cached:calendars`. */
  readonly calendarNameById?: CalendarNameLookup;
  /** Optional sync generation marker written onto `calendar_cached_occurrences`. */
  readonly syncGeneration?: string;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
  /**
   * Optional pre-captured fence token. When omitted, captures a fresh monotonic
   * token immediately so explicit local projections supersede older fences.
   */
  readonly fetchToken?: FenceToken;
  readonly chunkSize?: number;
}

export interface UpsertCachedOccurrencesResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly writtenCount: number;
}

export interface EvictCalendarEventsOptions {
  /** When `true` (default), synchronously fences `('calendar', eventId)` before the write. */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface EvictCalendarEventsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly deletedEventIds: readonly string[];
  readonly recentItemsRemoved: number;
  readonly occurrencesDeleted: number;
  readonly eventsDeleted: number;
  readonly searchItemsDeleted: number;
}

export interface EvictCalendarCalendarsOptions {
  /**
   * When `true` (default), synchronously fences ONLY `('calendar', calendarId)`
   * before the write (O(1), never looping over event IDs).
   */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface EvictCalendarCalendarsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly deletedCalendarIds: readonly string[];
  readonly recentItemsRemoved: number;
  readonly occurrencesDeleted: number;
  readonly eventsDeleted: number;
  readonly searchItemsDeleted: number;
  readonly cachedCalendarsPruned: number;
}

export interface EvictCalendarCalendarsTxResult {
  readonly recentItemsRemoved: number;
  readonly occurrencesDeleted: number;
  readonly eventsDeleted: number;
  readonly searchItemsDeleted: number;
  readonly cachedCalendarsPruned: number;
}

/**
 * Structural input shape for online Unified Search Calendar hits (compatible with
 * `UnifiedCalendarResultItem` without importing screen modules into `stores/`).
 */
export interface CalendarOnlineSearchHitInput {
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly calendarId: string;
  readonly calendarName?: string | null;
  readonly summary: string;
  readonly start?: string | null;
  readonly end?: string | null;
  readonly allDay?: boolean;
  readonly location?: string | null;
  readonly description?: string | null;
  readonly recurring?: boolean;
  readonly trashed?: boolean;
}

export interface IngestCalendarSearchHitsOptions {
  /**
   * Required monotonic fence token captured via `stores.calendar.captureFenceToken()`
   * strictly BEFORE starting the online search request so hits deleted or 404-fenced
   * during the request (by `eventId` OR `calendarId`) are dropped rather than
   * resurrected into `calendar_search_items`.
   */
  readonly fenceToken: FenceToken;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
  readonly chunkSize?: number;
}

export interface IngestCalendarSearchHitsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly ingestedCount: number;
  readonly ignoredExistingCount: number;
  readonly droppedFencedCount: number;
  readonly droppedTrashedCount: number;
}

/**
 * Atomically upserts one or more full `CalendarEventDocument` records into both
 * `calendar_cached_events` and `calendar_search_items` inside the store write
 * queue + shared FTS5 lane, honoring rebuild generation, event+calendar fences,
 * monotonic freshness watermarks, automatic `calendar_name` resolution, and
 * optional per-run `DiskFullGuard`.
 */
export async function upsertCachedEventDocumentsInStore(
  deps: CalendarProjectionsReconcileDeps,
  docs: readonly CalendarEventDocument[],
  options?: UpsertCachedEventDocumentsOptions,
): Promise<UpsertCachedEventDocumentsResult> {
  if (docs.length === 0) {
    return { ok: true, skipped: false, stoppedReason: null, writtenCount: 0 };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fetchToken ?? fences.captureFetchToken();
  const cachedAt = deps.watermarkClock.next(options?.now);
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const persisted = await persistCalendarCacheWriteSafely<UpsertCachedEventDocumentsResult>(
    deps,
    'calendar:events',
    options?.backgroundCacheWrite,
    async (scope) => {
      const chunkStats: {
        readonly written: number;
        readonly eventIds: readonly string[];
        readonly calendarIds: readonly string[];
      }[] = [];

      const chunked = await scope.runChunked({
        items: docs,
        chunkSize: options?.chunkSize,
        useFtsLane: true,
        writeChunk: async (tx, chunk) => {
          let written = 0;
          const eventIds: string[] = [];
          const calendarIds: string[] = [];

          for (const doc of chunk) {
            const step = await upsertCalendarEventDocumentTx(tx, doc, {
              requestedRecurrenceId: docs.length === 1 ? options?.requestedRecurrenceId : undefined,
              cachedAt,
              fences,
              fenceToken,
              calendarNameById: options?.calendarNameById,
            });
            if (step.committed) {
              written += 1;
              if (step.eventId) {
                eventIds.push(step.eventId);
              }
              if (step.calendarId) {
                calendarIds.push(step.calendarId);
              }
            }
          }

          chunkStats.push({ written, eventIds, calendarIds });
        },
      });

      let writtenCount = 0;
      const committedEventIds = new Set<string>();
      const committedCalendarIds = new Set<string>();
      for (let i = 0; i < chunked.chunksCommitted && i < chunkStats.length; i += 1) {
        const stat = chunkStats[i]!;
        writtenCount += stat.written;
        for (const id of stat.eventIds) {
          committedEventIds.add(id);
        }
        for (const id of stat.calendarIds) {
          committedCalendarIds.add(id);
        }
      }

      if (chunked.ok) {
        for (const id of committedEventIds) {
          fences.supersedeId('calendar', id, fenceToken);
        }
        for (const id of committedCalendarIds) {
          fences.supersedeId('calendar', id, fenceToken);
        }
      }

      return {
        ok: chunked.ok,
        skipped: !chunked.ok,
        stoppedReason: chunked.stoppedReason,
        ...(chunked.error !== undefined ? { error: chunked.error } : {}),
        writtenCount,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return { ok: true, skipped: false, stoppedReason: null, writtenCount: 0 };
  }
  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      writtenCount: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      writtenCount: 0,
    };
  }
  return persisted.outcome.value;
}

/**
 * Atomically upserts one or more `CalendarEventResource` occurrences into both
 * `calendar_cached_occurrences` and `calendar_search_items` inside the store
 * write queue + shared FTS5 lane, honoring rebuild generation, event+calendar
 * fences, monotonic freshness watermarks, automatic `calendar_name` resolution,
 * and optional per-run `DiskFullGuard`.
 */
export async function upsertCachedOccurrencesInStore(
  deps: CalendarProjectionsReconcileDeps,
  occurrences: readonly CalendarEventResource[],
  options?: UpsertCachedOccurrencesOptions,
): Promise<UpsertCachedOccurrencesResult> {
  if (occurrences.length === 0) {
    return { ok: true, skipped: false, stoppedReason: null, writtenCount: 0 };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fetchToken ?? fences.captureFetchToken();
  const cachedAt = deps.watermarkClock.next(options?.now);
  const syncGeneration = options?.syncGeneration?.trim() || nextCalendarSyncGeneration(cachedAt);
  const timezone = options?.timezone?.trim() || 'UTC';
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const persisted = await persistCalendarCacheWriteSafely<UpsertCachedOccurrencesResult>(
    deps,
    'calendar:occurrences',
    options?.backgroundCacheWrite,
    async (scope) => {
      const chunkStats: {
        readonly written: number;
        readonly eventIds: readonly string[];
        readonly calendarIds: readonly string[];
      }[] = [];

      const chunked = await scope.runChunked({
        items: occurrences,
        chunkSize: options?.chunkSize,
        useFtsLane: true,
        writeChunk: async (tx, chunk) => {
          const step = await upsertCalendarOccurrencesCombinedTx(tx, chunk, {
            timezone,
            cachedAt,
            syncGeneration,
            fences,
            fenceToken,
            calendarNameById: options?.calendarNameById,
            occurrenceSweepWatermarks: deps.occurrenceSweepWatermarks,
            expectedGeneration,
          });
          chunkStats.push({
            written: step.writtenCount,
            eventIds: step.committedEventIds,
            calendarIds: step.committedCalendarIds,
          });
        },
      });

      let writtenCount = 0;
      const committedEventIds = new Set<string>();
      const committedCalendarIds = new Set<string>();
      for (let i = 0; i < chunked.chunksCommitted && i < chunkStats.length; i += 1) {
        const stat = chunkStats[i]!;
        writtenCount += stat.written;
        for (const id of stat.eventIds) {
          committedEventIds.add(id);
        }
        for (const id of stat.calendarIds) {
          committedCalendarIds.add(id);
        }
      }

      if (chunked.ok) {
        for (const id of committedEventIds) {
          fences.supersedeId('calendar', id, fenceToken);
        }
        for (const id of committedCalendarIds) {
          fences.supersedeId('calendar', id, fenceToken);
        }
      }

      return {
        ok: chunked.ok,
        skipped: !chunked.ok,
        stoppedReason: chunked.stoppedReason,
        ...(chunked.error !== undefined ? { error: chunked.error } : {}),
        writtenCount,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return { ok: true, skipped: false, stoppedReason: null, writtenCount: 0 };
  }
  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      writtenCount: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      writtenCount: 0,
    };
  }
  return persisted.outcome.value;
}

interface RawEventIdRow {
  readonly event_id: string;
  readonly [key: string]: unknown;
}

interface RawEventCalendarRow {
  readonly event_id: string;
  readonly calendar_id: string;
  readonly [key: string]: unknown;
}

const LEGACY_CALENDAR_PRUNE_FALLBACK_CACHED_AT = '1970-01-01T00:00:00.000Z';
const THIN_SEARCH_HIT_INDEXED_AT = '1970-01-01T00:00:00.000Z';

/**
 * Atomically evicts one or more Calendars inside an open FTS-lane transaction:
 * 1. Collects all `event_id`s with `calendar_id IN (...)` across ALL THREE
 *    Calendar tables (`calendar_search_items`, `calendar_cached_occurrences`,
 *    `calendar_cached_events`).
 * 2. Deletes their `recent_opened_items` (`pillar = 'calendar'`) **FIRST**.
 * 3. Evicts all rows `WHERE calendar_id IN (...)` across all three Calendar tables.
 * 4. Prunes deleted calendar IDs from `calendar:cached:calendars` in `cache_values`
 *    inside the same transaction (preserving `cachedAt` so pruning never blocks
 *    legitimate concurrent or deterministic-clock `fetchCalendars` writes).
 */
export async function evictCalendarCalendarsTx(
  tx: SqliteTransaction,
  calendarIds: readonly string[],
): Promise<EvictCalendarCalendarsTxResult> {
  const uniqueCalendarIds = dedupeStrings(calendarIds);
  if (uniqueCalendarIds.length === 0) {
    return {
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }

  // 1. Collect all event_ids across ALL THREE Calendar tables BEFORE deleting anything.
  const collectedEventIds = new Set<string>();
  for (let offset = 0; offset < uniqueCalendarIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueCalendarIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await tx.getAll<RawEventIdRow>(
      `SELECT DISTINCT event_id FROM calendar_search_items WHERE calendar_id IN (${placeholders})
       UNION
       SELECT DISTINCT event_id FROM calendar_cached_occurrences WHERE calendar_id IN (${placeholders})
       UNION
       SELECT DISTINCT event_id FROM calendar_cached_events WHERE calendar_id IN (${placeholders})`,
      [...chunk, ...chunk, ...chunk],
    );
    for (const row of rows) {
      if (row.event_id) {
        collectedEventIds.add(row.event_id);
      }
    }
  }

  // 2. Exclude any event_id that still has a row in another non-deleted calendar
  //    across any of the 3 Calendar tables, then delete `recent_opened_items` FIRST
  //    (strictly before deleting bulk & FTS5 tables).
  const deletedSet = new Set(uniqueCalendarIds);
  const survivingEventIds = new Set<string>();
  const candidateEventIds = [...collectedEventIds];
  for (let offset = 0; offset < candidateEventIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = candidateEventIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await tx.getAll<RawEventCalendarRow>(
      `SELECT DISTINCT event_id, calendar_id FROM calendar_search_items WHERE event_id IN (${placeholders})
       UNION
       SELECT DISTINCT event_id, calendar_id FROM calendar_cached_occurrences WHERE event_id IN (${placeholders})
       UNION
       SELECT DISTINCT event_id, calendar_id FROM calendar_cached_events WHERE event_id IN (${placeholders})`,
      [...chunk, ...chunk, ...chunk],
    );
    for (const row of rows) {
      if (row.event_id && !deletedSet.has(row.calendar_id)) {
        survivingEventIds.add(row.event_id);
      }
    }
  }

  let recentItemsRemoved = 0;
  const recentEventIdsToDelete = candidateEventIds.filter((id) => !survivingEventIds.has(id));
  for (let offset = 0; offset < recentEventIdsToDelete.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = recentEventIdsToDelete.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const rRecent = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'calendar' AND item_id IN (${placeholders})`,
      chunk,
    );
    recentItemsRemoved += rRecent.changes;
  }

  // 3. Delete rows across all three Calendar tables.
  let occurrencesDeleted = 0;
  let eventsDeleted = 0;
  let searchItemsDeleted = 0;
  for (let offset = 0; offset < uniqueCalendarIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueCalendarIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');

    const rOcc = await tx.run(
      `DELETE FROM calendar_cached_occurrences WHERE calendar_id IN (${placeholders})`,
      chunk,
    );
    const rEvt = await tx.run(
      `DELETE FROM calendar_cached_events WHERE calendar_id IN (${placeholders})`,
      chunk,
    );
    const rSearch = await tx.run(
      `DELETE FROM calendar_search_items WHERE calendar_id IN (${placeholders})`,
      chunk,
    );

    occurrencesDeleted += rOcc.changes;
    eventsDeleted += rEvt.changes;
    searchItemsDeleted += rSearch.changes;
  }

  // 4. Prune deleted calendars from `calendar:cached:calendars` in the SAME transaction.
  let cachedCalendarsPruned = 0;
  const envelope = await readCachedCalendarsEnvelopeTx(tx);
  if (envelope) {
    const remaining = envelope.value.filter((cal) => !deletedSet.has(cal.id));
    cachedCalendarsPruned = envelope.value.length - remaining.length;
    if (cachedCalendarsPruned > 0) {
      await writeCachedCalendarsEnvelopeTx(
        tx,
        remaining,
        envelope.cachedAt ?? LEGACY_CALENDAR_PRUNE_FALLBACK_CACHED_AT,
      );
    }
  }

  return {
    recentItemsRemoved,
    occurrencesDeleted,
    eventsDeleted,
    searchItemsDeleted,
    cachedCalendarsPruned,
  };
}

/**
 * Atomically evicts one or more Calendar events across `recent_opened_items`
 * (deleted FIRST), `calendar_cached_occurrences`, `calendar_cached_events`, and
 * `calendar_search_items` inside the store write queue + shared FTS5 lane, with
 * optional synchronous `('calendar', eventId)` fencing before the write.
 */
export async function evictCalendarEventsInStore(
  deps: CalendarProjectionsReconcileDeps,
  eventIds: readonly string[],
  options?: EvictCalendarEventsOptions,
): Promise<EvictCalendarEventsResult> {
  const cleanIds = dedupeStrings(eventIds);
  if (cleanIds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }

  const { cache, queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  if (queue.isTearingDown()) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'teardown',
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }
  if (options?.signal?.aborted) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'aborted',
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }
  if (cache.getRebuildGeneration() !== expectedGeneration) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }

  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  if (options?.fence !== false) {
    fences.fenceIds('calendar', cleanIds);
  }

  const persisted = await persistCalendarCacheWriteSafely(
    deps,
    'calendar:evict',
    false,
    (scope) =>
      scope.runTransaction((tx) => evictCalendarEventsTx(tx, cleanIds), { useFtsLane: true }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }
  const txOutcome = persisted.outcome.value;
  if (!txOutcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: txOutcome.reason,
      ...(txOutcome.error !== undefined ? { error: txOutcome.error } : {}),
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    };
  }

  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    deletedEventIds: cleanIds,
    recentItemsRemoved: txOutcome.value.recentItemsRemoved,
    occurrencesDeleted: txOutcome.value.occurrencesDeleted,
    eventsDeleted: txOutcome.value.eventsDeleted,
    searchItemsDeleted: txOutcome.value.searchItemsDeleted,
  };
}

/**
 * Atomically evicts one or more Calendars across `recent_opened_items` (collected
 * from all 3 Calendar tables and deleted FIRST), all 3 Calendar tables, and
 * `calendar:cached:calendars` in `cache_values` inside one FTS-lane transaction,
 * optionally recording ONLY O(1) `('calendar', calendarId)` tombstone fences
 * synchronously before the write (never looping over event IDs).
 */
export async function evictCalendarCalendarsInStore(
  deps: CalendarProjectionsReconcileDeps,
  calendarIds: readonly string[],
  options?: EvictCalendarCalendarsOptions,
): Promise<EvictCalendarCalendarsResult> {
  const cleanIds = dedupeStrings(calendarIds);
  if (cleanIds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }

  const { cache, queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  if (queue.isTearingDown()) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'teardown',
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }
  if (options?.signal?.aborted) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'aborted',
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }
  if (cache.getRebuildGeneration() !== expectedGeneration) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }

  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  if (options?.fence !== false) {
    // O(1) calendar-level fencing: fence ONLY `calendarId`s, NEVER looping over event IDs.
    fences.fenceIds('calendar', cleanIds);
  }

  const persisted = await persistCalendarCacheWriteSafely(
    deps,
    'calendar:evict',
    false,
    (scope) =>
      scope.runTransaction((tx) => evictCalendarCalendarsTx(tx, cleanIds), { useFtsLane: true }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }
  const txOutcome = persisted.outcome.value;
  if (!txOutcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: txOutcome.reason,
      ...(txOutcome.error !== undefined ? { error: txOutcome.error } : {}),
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    };
  }

  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    deletedCalendarIds: cleanIds,
    recentItemsRemoved: txOutcome.value.recentItemsRemoved,
    occurrencesDeleted: txOutcome.value.occurrencesDeleted,
    eventsDeleted: txOutcome.value.eventsDeleted,
    searchItemsDeleted: txOutcome.value.searchItemsDeleted,
    cachedCalendarsPruned: txOutcome.value.cachedCalendarsPruned,
  };
}

interface NormalizedCalendarSearchHit {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly recurring: boolean;
}

/**
 * Ingests thin online Unified Search Calendar hits into `calendar_search_items`
 * inside the rebuild-safe store write queue + shared FTS5 lane using event-level
 * existence checks and `INSERT OR IGNORE`:
 * - Filters out trashed hits (`trashed === true`) and hits with empty `eventId`.
 * - Drops any hit fenced by `('calendar', eventId)` OR `('calendar', calendarId)`
 *   against `options.fenceToken` (checked both before queueing and inside each tx).
 * - Never overwrites richer full-document cached rows or inserts stray thin
 *   occurrence rows alongside an already-cached event.
 * - Resolves missing `calendarName` automatically from cached `calendar:cached:calendars`.
 */
export async function ingestCalendarSearchHitsInStore(
  deps: CalendarProjectionsReconcileDeps,
  hits: readonly CalendarOnlineSearchHitInput[],
  options: IngestCalendarSearchHitsOptions,
): Promise<IngestCalendarSearchHitsResult> {
  let droppedTrashedCount = 0;
  const deduped: NormalizedCalendarSearchHit[] = [];
  const seenKeys = new Set<string>();

  for (const hit of hits) {
    if (!hit) {
      continue;
    }
    if (hit.trashed) {
      droppedTrashedCount += 1;
      continue;
    }
    const eventId = hit.eventId?.trim() ?? '';
    if (!eventId) {
      continue;
    }
    const recurrenceId = (hit.recurrenceId ?? '').trim();
    const dedupeKey = `${eventId}\u0000${recurrenceId}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);
    const start = (hit.start ?? '').trim();
    deduped.push({
      eventId,
      recurrenceId,
      calendarId: (hit.calendarId ?? '').trim(),
      calendarName: (hit.calendarName ?? '').trim(),
      summary: (hit.summary ?? '').trim(),
      location: (hit.location ?? '').trim(),
      description: (hit.description ?? '').trim(),
      start,
      end: (hit.end ?? '').trim(),
      allDay: hit.allDay ?? isValidCivilDate(start),
      recurring: Boolean(hit.recurring),
    });
  }

  if (deduped.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
      droppedTrashedCount,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const { fenceToken } = options;
  const priority: CacheOperationPriority = options.priority ?? 'background';
  // Always stamp thin online search hits with the epoch floor so any real
  // `fetchEventDetail` / `fetchOccurrencesRange` started concurrently before
  // ingest always supersedes the thin row rather than being blocked by freshness checks.
  const indexedAt = THIN_SEARCH_HIT_INDEXED_AT;

  const persisted = await persistCalendarCacheWriteSafely<IngestCalendarSearchHitsResult>(
    deps,
    'calendar:search-hits',
    false,
    async (scope): Promise<IngestCalendarSearchHitsResult> => {
      const preSkip = scope.getSkipReason();
      if (preSkip) {
        return {
          ok: false,
          skipped: true,
          stoppedReason: preSkip,
          ingestedCount: 0,
          ignoredExistingCount: 0,
          droppedFencedCount: 0,
          droppedTrashedCount,
        };
      }

      let preDroppedFenced = 0;
      const candidates: NormalizedCalendarSearchHit[] = [];
      for (const hit of deduped) {
        if (
          isCalendarEntityFencedForToken(
            fences,
            { eventId: hit.eventId, calendarId: hit.calendarId },
            fenceToken,
          )
        ) {
          preDroppedFenced += 1;
          continue;
        }
        candidates.push(hit);
      }

      if (candidates.length === 0) {
        return {
          ok: true,
          skipped: false,
          stoppedReason: null,
          ingestedCount: 0,
          ignoredExistingCount: 0,
          droppedFencedCount: preDroppedFenced,
          droppedTrashedCount,
        };
      }

      const newlyInsertedEventIds = new Set<string>();
      const chunkStats: {
        readonly ingested: number;
        readonly ignoredExisting: number;
        readonly droppedFenced: number;
      }[] = [];

      const chunked = await scope.runChunked({
        items: candidates,
        chunkSize: options.chunkSize,
        useFtsLane: true,
        writeChunk: async (tx, chunk) => {
          let ingested = 0;
          let ignoredExisting = 0;
          let droppedFenced = 0;

          // Re-check fences inside EVERY transaction so synchronous fences arriving
          // while queued or between chunks drop stale search hits safely.
          const unfencedChunk: NormalizedCalendarSearchHit[] = [];
          for (const hit of chunk) {
            if (
              isCalendarEntityFencedForToken(
                fences,
                { eventId: hit.eventId, calendarId: hit.calendarId },
                fenceToken,
              )
            ) {
              droppedFenced += 1;
              continue;
            }
            unfencedChunk.push(hit);
          }

          if (unfencedChunk.length === 0) {
            chunkStats.push({ ingested: 0, ignoredExisting: 0, droppedFenced });
            return;
          }

          // Check which event_ids ALREADY exist in `calendar_search_items` (excluding
          // events freshly inserted by an earlier chunk of this same call) so thin
          // search hits NEVER overwrite richer cached rows or add stray occurrence rows
          // alongside an already-cached recurring master.
          const eventIdsToCheck = dedupeStrings(
            unfencedChunk.map((h) => h.eventId).filter((id) => !newlyInsertedEventIds.has(id)),
          );
          const existingEventIds = new Set<string>();
          for (let offset = 0; offset < eventIdsToCheck.length; offset += SQL_IN_CHUNK_LIMIT) {
            const slice = eventIdsToCheck.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
            const placeholders = slice.map(() => '?').join(', ');
            const rows = await tx.getAll<RawEventIdRow>(
              `SELECT DISTINCT event_id FROM calendar_search_items WHERE event_id IN (${placeholders})`,
              slice,
            );
            for (const row of rows) {
              if (row.event_id) {
                existingEventIds.add(row.event_id);
              }
            }
          }

          let cachedCalendarNames: ReadonlyMap<string, string> | undefined;
          const chunkInsertedIds: string[] = [];

          for (const hit of unfencedChunk) {
            if (existingEventIds.has(hit.eventId)) {
              ignoredExisting += 1;
              continue;
            }

            let resolvedCalendarName = hit.calendarName;
            if (!resolvedCalendarName && hit.calendarId) {
              if (cachedCalendarNames === undefined) {
                cachedCalendarNames = await loadCachedCalendarNameMapTx(tx);
              }
              resolvedCalendarName = cachedCalendarNames.get(hit.calendarId)?.trim() ?? '';
            }

            const res = await tx.run(
              `INSERT OR IGNORE INTO calendar_search_items (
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
              ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '', ?, ?, '', '', '', ?, ?, NULL, '[]', NULL, ?)`,
              [
                hit.eventId,
                hit.recurrenceId,
                hit.calendarId,
                resolvedCalendarName,
                hit.summary,
                hit.location,
                hit.description,
                hit.start,
                hit.end,
                hit.allDay ? 1 : 0,
                hit.recurring ? 1 : 0,
                indexedAt,
              ],
            );
            if (res.changes > 0) {
              ingested += res.changes;
              chunkInsertedIds.push(hit.eventId);
            } else {
              ignoredExisting += 1;
            }
          }

          for (const id of chunkInsertedIds) {
            newlyInsertedEventIds.add(id);
          }
          chunkStats.push({ ingested, ignoredExisting, droppedFenced });
        },
      });

      let ingestedCount = 0;
      let ignoredExistingCount = 0;
      let droppedFencedCount = preDroppedFenced;
      for (let i = 0; i < chunked.chunksCommitted && i < chunkStats.length; i += 1) {
        ingestedCount += chunkStats[i]!.ingested;
        ignoredExistingCount += chunkStats[i]!.ignoredExisting;
        droppedFencedCount += chunkStats[i]!.droppedFenced;
      }

      return {
        ok: chunked.ok,
        skipped: !chunked.ok,
        stoppedReason: chunked.stoppedReason,
        ...(chunked.error !== undefined ? { error: chunked.error } : {}),
        ingestedCount,
        ignoredExistingCount,
        droppedFencedCount,
        droppedTrashedCount,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
      droppedTrashedCount,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
      droppedTrashedCount,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
      droppedTrashedCount,
    };
  }
  return persisted.outcome.value;
}

function isCalendarEventResourceType(resourceType: string): boolean {
  return resourceType === 'event' || resourceType === 'calendar_event';
}

async function pruneMismatchedCalendarEventInTx(
  tx: SqliteTransaction,
  eventId: string,
  parentId: string,
  etag: string,
): Promise<number> {
  if (!parentId && !etag) {
    return 0;
  }

  let evicted = 0;
  const tables = [
    'calendar_cached_occurrences',
    'calendar_cached_events',
    'calendar_search_items',
  ] as const;

  for (const table of tables) {
    if (parentId && etag) {
      const res = await tx.run(
        `DELETE FROM ${table}
         WHERE event_id = ? AND (calendar_id <> ? OR COALESCE(etag, '') <> ?)`,
        [eventId, parentId, etag],
      );
      evicted += res.changes;
    } else if (parentId) {
      const res = await tx.run(
        `DELETE FROM ${table}
         WHERE event_id = ? AND calendar_id <> ?`,
        [eventId, parentId],
      );
      evicted += res.changes;
    } else {
      const res = await tx.run(
        `DELETE FROM ${table}
         WHERE event_id = ? AND COALESCE(etag, '') <> ?`,
        [eventId, etag],
      );
      evicted += res.changes;
    }
  }

  return evicted;
}

/**
 * Calendar delta-sync reconciliation delegate (`SyncReconcileStoreDelegates['calendar']`)
 * executed atomically inside `createSyncReconcileCoordinator`'s bounded SQLite
 * chunk transaction and shared FTS5 write lane.
 *
 * Implements the full Spec `#1708` Calendar sync-reconciliation matrix:
 * - `event` / `calendar_event` `delete`: deletes `recent_opened_items`
 *   (`pillar='calendar' AND item_id=id`) **first**, then evicts
 *   `calendar_cached_occurrences`, `calendar_cached_events`, and
 *   `calendar_search_items`, fencing `('calendar', eventId)` at `context.markEpoch`
 *   (unless `context.hasLaterLiveUpsert('calendar', eventId)` is true).
 * - `calendar` `delete`: collects all `event_id`s belonging to `calendar_id = id`
 *   across all three Calendar tables, deletes their `recent_opened_items` **first**,
 *   evicts all three Calendar tables, prunes `id` from `calendar:cached:calendars`
 *   inside the same transaction, and fences **only** `('calendar', calendarId)`
 *   (O(1), never looping over event IDs).
 * - `calendar` `upsert` (rename/recolor/visibility): explicit no-op on bulk tables,
 *   `calendar_search_items`, `recent_opened_items`, and `calendar:cached:calendars`.
 * - `event` / `calendar_event` `upsert` with `parent_id` and/or `etag`: prunes
 *   rows where `calendar_id <> parent_id` and/or `COALESCE(etag, '') <> etag`
 *   across all three Calendar tables while keeping `recent_opened_items` untouched.
 */
export async function reconcileCalendarSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'calendar') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();
  const { tx } = context;

  if (isCalendarEventResourceType(resourceType)) {
    if (op === 'delete') {
      const evicted = await evictCalendarEventsTx(tx, [resourceId]);
      if (!context.hasLaterLiveUpsert('calendar', resourceId)) {
        context.fences.fenceId('calendar', resourceId, { atEpoch: context.markEpoch });
      }
      return {
        evicted: evicted.occurrencesDeleted + evicted.eventsDeleted + evicted.searchItemsDeleted,
        recentItemsRemoved: evicted.recentItemsRemoved,
      };
    }

    if (op === 'upsert') {
      const parentId = (change.parent_id ?? '').trim();
      const etag = (change.etag ?? '').trim();
      const evicted = await pruneMismatchedCalendarEventInTx(tx, resourceId, parentId, etag);
      return { evicted, recentItemsRemoved: 0 };
    }
    return;
  }

  if (resourceType === 'calendar') {
    if (op === 'delete') {
      const evicted = await evictCalendarCalendarsTx(tx, [resourceId]);
      // O(1) calendar-level fencing: fence ONLY `('calendar', calendarId)`, NEVER event IDs.
      if (!context.hasLaterLiveUpsert('calendar', resourceId)) {
        context.fences.fenceId('calendar', resourceId, { atEpoch: context.markEpoch });
      }
      return {
        evicted: evicted.occurrencesDeleted + evicted.eventsDeleted + evicted.searchItemsDeleted,
        recentItemsRemoved: evicted.recentItemsRemoved,
      };
    }

    if (op === 'upsert') {
      // Explicit no-op on bulk tables, FTS5, and recent_opened_items.
      return { evicted: 0, recentItemsRemoved: 0 };
    }
  }
}

export function createCalendarSyncReconcileDelegate(): StoreSyncReconcileDelegate {
  return reconcileCalendarSyncChangeInTx;
}
