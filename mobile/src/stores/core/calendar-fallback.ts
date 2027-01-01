import type { CacheStore } from '../../storage/cache-db';
import type { SqliteQueryExecutor } from '../../storage/types';

/**
 * Distinct Calendar summary extracted from `calendar_search_items`.
 * Shared between `stores/search` (`listCachedCalendars`) and `stores/calendar`
 * (`readCalendars` search-index fallback) with zero circular imports.
 */
export interface DistinctCachedSearchCalendar {
  readonly id: string;
  /** Resolved trimmed calendar name from the latest non-empty row, or `''` if none was cached. */
  readonly name: string;
}

interface RawDistinctCalendarRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly [key: string]: unknown;
}

/**
 * Case-insensitive display-name comparator (tie-broken by `id`) shared by
 * search-index calendar fallbacks.
 */
export function compareDistinctCachedSearchCalendars(
  a: { readonly id: string; readonly name: string },
  b: { readonly id: string; readonly name: string },
): number {
  const aName = a.name.toLowerCase();
  const bName = b.name.toLowerCase();
  if (aName < bName) {
    return -1;
  }
  if (aName > bName) {
    return 1;
  }
  if (a.id < b.id) {
    return -1;
  }
  if (a.id > b.id) {
    return 1;
  }
  return 0;
}

/**
 * Queries distinct non-empty `calendar_id` entries from `calendar_search_items`
 * inside an open `SqliteQueryExecutor`, preferring the most recently indexed
 * non-empty `calendar_name` for each calendar (never letting a blank name
 * overwrite a real name).
 */
export async function queryDistinctCachedSearchCalendarsTx(
  db: SqliteQueryExecutor,
): Promise<readonly DistinctCachedSearchCalendar[]> {
  const rows = await db.getAll<RawDistinctCalendarRow>(
    `SELECT
      calendar_id,
      TRIM(calendar_name) AS calendar_name,
      MAX(indexed_at) AS latest_indexed_at,
      MAX(fts_rowid) AS latest_rowid
     FROM calendar_search_items
     WHERE calendar_id <> ''
     GROUP BY calendar_id, TRIM(calendar_name)
     ORDER BY
       calendar_id ASC,
       CASE WHEN TRIM(calendar_name) <> '' THEN 0 ELSE 1 END ASC,
       latest_indexed_at DESC,
       latest_rowid DESC`,
  );

  const byId = new Map<string, DistinctCachedSearchCalendar>();
  for (const row of rows) {
    if (byId.has(row.calendar_id)) {
      continue;
    }
    byId.set(row.calendar_id, {
      id: row.calendar_id,
      name: row.calendar_name,
    });
  }

  return Array.from(byId.values());
}

/**
 * Convenience wrapper querying distinct cached calendars from `calendar_search_items`
 * via `cache.withDatabase`.
 */
export async function listDistinctCachedSearchCalendars(
  cache: CacheStore,
): Promise<readonly DistinctCachedSearchCalendar[]> {
  return cache.withDatabase((db) => queryDistinctCachedSearchCalendarsTx(db));
}
