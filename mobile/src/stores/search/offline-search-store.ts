import type { CacheStore } from '../../storage/cache-db';
import {
  buildFts5MatchQuery,
  DEFAULT_OFFLINE_SEARCH_LIMIT,
  searchCalendarOffline,
  searchContactsOffline,
  searchDriveOffline,
  searchMailOffline,
  searchNotesOffline,
  searchOfflineUnified,
  searchTasksOffline,
  type CalendarSearchHit,
  type ContactSearchHit,
  type DriveSearchHit,
  type MailSearchHit,
  type NoteHeadingRecord,
  type NoteSearchHit,
  type OfflineSearchScope,
  type OfflineUnifiedSearchOptions,
  type OfflineUnifiedSearchResult,
  type SearchCalendarOptions,
  type SearchContactsOptions,
  type SearchDriveOptions,
  type SearchMailOptions,
  type SearchNotesOptions,
  type SearchTasksOptions,
  type TaskSearchHit,
  type TaskSearchPriority,
} from '../../storage/search-index';

export {
  buildFts5MatchQuery,
  DEFAULT_OFFLINE_SEARCH_LIMIT,
  type CalendarSearchHit,
  type ContactSearchHit,
  type DriveSearchHit,
  type MailSearchHit,
  type NoteHeadingRecord,
  type NoteSearchHit,
  type OfflineSearchScope,
  type OfflineUnifiedSearchOptions,
  type OfflineUnifiedSearchResult,
  type SearchCalendarOptions,
  type SearchContactsOptions,
  type SearchDriveOptions,
  type SearchMailOptions,
  type SearchNotesOptions,
  type SearchTasksOptions,
  type TaskSearchHit,
  type TaskSearchPriority,
};

/**
 * Cached Calendar entry synthesized from `calendar_search_items` so offline
 * Calendar filter pickers work before the Calendar screen loads.
 * Structurally compatible with `@outpost/api-client`'s `CalendarResource`.
 */
export interface CachedSearchCalendar {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly color: string;
  readonly dav_exposed: boolean;
  readonly hidden: boolean;
  readonly order: number;
  readonly read_only: boolean;
  readonly etag: string;
}

export interface OfflineSearchStoreDeps {
  readonly cache: CacheStore;
}

/**
 * Strictly read-only offline Unified Search store (`stores.search`).
 *
 * Queries all six FTS5 tables (`mail_search_fts`, `contacts_search_fts`,
 * `calendar_search_fts`, `tasks_search_fts`, `notes_search_fts`,
 * `drive_search_fts`) and distinct cached Calendars with zero FTS5 write or
 * eviction methods. `recent_searches` and `recent_opened_items` writes live
 * outside `stores.search` in `storage/recent-activity.ts` and
 * `stores.reconcileSyncChanges`.
 */
export interface OfflineSearchStore {
  readonly searchUnified: (
    query: string,
    options?: OfflineUnifiedSearchOptions,
  ) => Promise<OfflineUnifiedSearchResult>;
  readonly searchMail: (query: string, options?: SearchMailOptions) => Promise<MailSearchHit[]>;
  readonly searchContacts: (
    query: string,
    options?: SearchContactsOptions,
  ) => Promise<ContactSearchHit[]>;
  readonly searchCalendar: (
    query: string,
    options?: SearchCalendarOptions,
  ) => Promise<CalendarSearchHit[]>;
  readonly searchTasks: (query: string, options?: SearchTasksOptions) => Promise<TaskSearchHit[]>;
  readonly searchNotes: (query: string, options?: SearchNotesOptions) => Promise<NoteSearchHit[]>;
  readonly searchDrive: (query: string, options?: SearchDriveOptions) => Promise<DriveSearchHit[]>;
  readonly listCachedCalendars: () => Promise<readonly CachedSearchCalendar[]>;
  readonly buildFts5MatchQuery: (rawQuery: string) => string | null;
}

interface RawCachedCalendarRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly [key: string]: unknown;
}

function compareCachedCalendars(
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

async function listCachedCalendarsFromCache(
  cache: CacheStore,
): Promise<readonly CachedSearchCalendar[]> {
  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawCachedCalendarRow>(
      `SELECT
        TRIM(calendar_id) AS calendar_id,
        TRIM(calendar_name) AS calendar_name,
        MAX(indexed_at) AS latest_indexed_at,
        MAX(fts_rowid) AS latest_rowid
       FROM calendar_search_items
       WHERE TRIM(calendar_id) <> ''
       GROUP BY TRIM(calendar_id), TRIM(calendar_name)
       ORDER BY
         TRIM(calendar_id) ASC,
         CASE WHEN TRIM(calendar_name) <> '' THEN 0 ELSE 1 END ASC,
         latest_indexed_at DESC,
         latest_rowid DESC`,
    );

    const byId = new Map<string, { readonly id: string; readonly name: string }>();
    for (const row of rows) {
      if (byId.has(row.calendar_id)) {
        continue;
      }
      byId.set(row.calendar_id, {
        id: row.calendar_id,
        name: row.calendar_name || row.calendar_id,
      });
    }

    const sorted = Array.from(byId.values()).sort(compareCachedCalendars);
    return sorted.map((cal, idx) => ({
      id: cal.id,
      name: cal.name,
      slug: cal.id,
      color: '',
      dav_exposed: false,
      hidden: false,
      order: idx,
      read_only: false,
      etag: '',
    }));
  });
}

/**
 * Creates the frozen, strictly read-only offline Unified Search store backed by
 * the Workspace's scoped `cache.db`.
 */
export function createOfflineSearchStore({ cache }: OfflineSearchStoreDeps): OfflineSearchStore {
  return Object.freeze({
    searchUnified: (query: string, options?: OfflineUnifiedSearchOptions) =>
      searchOfflineUnified(cache, query, options),
    searchMail: (query: string, options?: SearchMailOptions) =>
      searchMailOffline(cache, query, options),
    searchContacts: (query: string, options?: SearchContactsOptions) =>
      searchContactsOffline(cache, query, options),
    searchCalendar: (query: string, options?: SearchCalendarOptions) =>
      searchCalendarOffline(cache, query, options),
    searchTasks: (query: string, options?: SearchTasksOptions) =>
      searchTasksOffline(cache, query, options),
    searchNotes: (query: string, options?: SearchNotesOptions) =>
      searchNotesOffline(cache, query, options),
    searchDrive: (query: string, options?: SearchDriveOptions) =>
      searchDriveOffline(cache, query, options),
    listCachedCalendars: () => listCachedCalendarsFromCache(cache),
    buildFts5MatchQuery,
  });
}
