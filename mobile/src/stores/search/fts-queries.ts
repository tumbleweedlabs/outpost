import {
  instantToWallClock,
  isValidTimeZone,
  normalizeTimeZone,
} from '../../calendar-primitives/timezone';
import { isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { NoteHeadingRecord } from '../../notes';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteBindValue } from '../../storage/types';
import {
  buildCalendarDateWindow,
  rowMatchesCalendarWindow,
  type RawCalendarSearchRow,
} from './calendar-recurrence-window';
import type {
  CalendarSearchHit,
  ContactSearchHit,
  DriveSearchHit,
  MailSearchHit,
  NoteSearchHit,
  OfflineSearchScope,
  OfflineUnifiedSearchOptions,
  OfflineUnifiedSearchResult,
  SearchCalendarOptions,
  SearchContactsOptions,
  SearchDriveOptions,
  SearchMailOptions,
  SearchNotesOptions,
  SearchTasksOptions,
  TaskSearchHit,
  TaskSearchPriority,
} from './types';

export const DEFAULT_OFFLINE_SEARCH_LIMIT = 25;
const MAX_OFFLINE_SEARCH_LIMIT = 200;
const MAX_FTS5_QUERY_TOKENS = 16;
const EXPLICIT_TASK_REF_RE = /^t-(\d+)$/i;

interface RawMailSearchRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly sender_name: string;
  readonly sender_address: string;
  readonly snippet: string;
  readonly date_iso: string;
  readonly is_read: number;
  readonly is_starred: number;
  readonly has_attachments: number;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawContactSearchRow {
  readonly contact_id: string;
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly organization: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawTaskSearchRow {
  readonly task_id: string;
  readonly task_number: number;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly parent_title: string;
  readonly column_id: string;
  readonly column_name: string;
  readonly column_role: string;
  readonly title: string;
  readonly description: string;
  readonly priority: string;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly start_date: string | null;
  readonly return_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly has_recurrence: number;
  readonly is_blocked: number;
  readonly tags_json: string;
  readonly waiting_on_json: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawNoteSearchRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly in_note_folder: number;
  readonly pinned: number;
  readonly tags_json: string;
  readonly headings_json: string;
  readonly snippet: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawDriveSearchRow {
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly media_type: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly tags_json: string;
  readonly modified_at: string;
  readonly etag: string | null;
  readonly rank: number;
  readonly [key: string]: unknown;
}

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_OFFLINE_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_OFFLINE_SEARCH_LIMIT, Math.floor(limit)));
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function normalizeTaskTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^#+/, '').trim().toLowerCase();
}

function normalizeTaskPriority(raw: string | null | undefined): TaskSearchPriority {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'low' || lower === 'medium' || lower === 'high') {
    return lower;
  }
  return 'none';
}

function resolveTaskToday(options?: SearchTasksOptions): string {
  const explicit = options?.today?.trim() ?? '';
  if (explicit && isValidCivilDate(explicit)) {
    return explicit;
  }
  const timezone =
    options?.timezone && isValidTimeZone(options.timezone)
      ? normalizeTimeZone(options.timezone)
      : 'UTC';
  return instantToWallClock(new Date(), timezone).slice(0, 10);
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseNoteHeadingsJson(raw: string): NoteHeadingRecord[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: NoteHeadingRecord[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { level?: unknown }).level === 'number' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        out.push({
          level: (item as { level: number }).level,
          text: (item as { text: string }).text,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function buildLeadingNoteSnippet(content: string, maxChars = 160): string {
  const collapsed = content.replace(/\s+/gu, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeDriveExtensionFilter(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  return raw.trim().replace(/^\.+/u, '').toLowerCase();
}

/**
 * Converts free-form user input into a safe SQLite FTS5 `MATCH` expression with
 * prefix matching on every alphanumeric Unicode token.
 *
 * Double-quoting every token neutralizes all FTS5 operators (`OR`, `NOT`, `NEAR`,
 * `*`, `:`, `"`, `^`, parentheses) so user queries never trigger FTS5 syntax errors.
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const matches = rawQuery.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    tokens.push(`"${token}"*`);
    if (tokens.length >= MAX_FTS5_QUERY_TOKENS) {
      break;
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : null;
}

/**
 * Builds an FTS5 `MATCH` expression for `tasks_search_fts` matching server
 * column-scoping semantics (`internal/tasks/search_query.go`):
 * - Ordinary tokens only query `{title tags description waiting_on}` so bare
 *   numbers (`"7"`) or `"t"` never accidentally match `task_ref`.
 * - Explicit `T-<digits>` tokens query `task_ref` as well as text columns.
 */
export function buildTaskFts5MatchQuery(rawQuery: string): string | null {
  const words = rawQuery.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu);
  if (!words || words.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const clauses: string[] = [];

  for (const word of words) {
    const refMatch = EXPLICIT_TASK_REF_RE.exec(word);
    if (refMatch) {
      const digits = refMatch[1]!;
      const key = `ref:${digits}`;
      if (!seen.has(key)) {
        seen.add(key);
        clauses.push(
          `({task_ref} : ("t" "${digits}"*) OR {title tags description waiting_on} : ("t"* "${digits}"*))`,
        );
      }
      if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
        break;
      }
      continue;
    }

    for (const part of word.split('-')) {
      if (!part) {
        continue;
      }
      const key = `txt:${part.toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      clauses.push(`{title tags description waiting_on} : "${part}"*`);
      if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
        break;
      }
    }
    if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
      break;
    }
  }

  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

/**
 * Searches cached Email metadata offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchMailOffline(
  cache: CacheStore,
  query: string,
  options?: SearchMailOptions,
): Promise<MailSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const hasExplicitFilter = Boolean(
    options?.accountId ||
    options?.folderId ||
    options?.unreadOnly ||
    options?.starredOnly ||
    options?.hasAttachmentsOnly,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (ftsQuery) {
    whereClauses.push('mail_search_fts MATCH ?');
    params.push(ftsQuery);
  }

  if (options?.accountId) {
    whereClauses.push('m.account_id = ?');
    params.push(options.accountId);
  }
  if (options?.folderId) {
    whereClauses.push('m.folder_id = ?');
    params.push(options.folderId);
  }
  if (options?.unreadOnly) {
    whereClauses.push('m.is_read = 0');
  }
  if (options?.starredOnly) {
    whereClauses.push('m.is_starred = 1');
  }
  if (options?.hasAttachmentsOnly) {
    whereClauses.push('m.has_attachments = 1');
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          bm25(mail_search_fts, 4.0, 2.0, 2.0, 1.5) AS rank
         FROM mail_search_fts
         JOIN mail_search_items m ON m.fts_rowid = mail_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, m.date_ms DESC, m.message_id ASC
         LIMIT ?`
      : `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          0 AS rank
         FROM mail_search_items m
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY m.date_ms DESC, m.message_id ASC
         LIMIT ?`;
    const rows = await db.getAll<RawMailSearchRow>(sql, params);

    return rows.map((row) => ({
      messageId: row.message_id,
      threadId: row.thread_id,
      accountId: row.account_id,
      folderId: row.folder_id,
      subject: row.subject,
      senderName: row.sender_name,
      senderAddress: row.sender_address,
      snippet: row.snippet,
      date: row.date_iso,
      isRead: row.is_read === 1,
      isStarred: row.is_starred === 1,
      hasAttachments: row.has_attachments === 1,
      rank: Number(row.rank),
    }));
  });
}

/**
 * Searches cached Contacts offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchContactsOffline(
  cache: CacheStore,
  query: string,
  options?: SearchContactsOptions,
): Promise<ContactSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  if (!ftsQuery) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = ['contacts_search_fts MATCH ?'];
  const params: SqliteBindValue[] = [ftsQuery];

  if (options?.addressBookId) {
    whereClauses.push('c.address_book_id = ?');
    params.push(options.addressBookId);
  }
  if (options?.groupId) {
    whereClauses.push(
      'EXISTS (SELECT 1 FROM json_each(c.group_ids_json) WHERE json_each.value = ?)',
    );
    params.push(options.groupId);
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawContactSearchRow>(
      `SELECT
        c.contact_id,
        c.address_book_id,
        c.group_ids_json,
        c.display_name,
        c.first_name,
        c.last_name,
        c.organization,
        c.emails_json,
        c.phones_json,
        bm25(contacts_search_fts, 4.0, 3.0, 3.0, 2.0, 2.0, 1.5) AS rank
       FROM contacts_search_fts
       JOIN contacts_search_items c ON c.fts_rowid = contacts_search_fts.rowid
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY rank ASC, c.display_name COLLATE NOCASE ASC, c.contact_id ASC
       LIMIT ?`,
      params,
    );

    return rows.map((row) => ({
      contactId: row.contact_id,
      addressBookId: row.address_book_id,
      groupIds: parseJsonStringArray(row.group_ids_json),
      displayName: row.display_name,
      firstName: row.first_name,
      lastName: row.last_name,
      organization: row.organization,
      emails: parseJsonStringArray(row.emails_json),
      phones: parseJsonStringArray(row.phones_json),
      rank: Number(row.rank),
    }));
  });
}

/**
 * Searches cached Calendar events offline using SQLite FTS5 (`unicode61 remove_diacritics 2`),
 * supporting Calendar and Date-range filters with offline recurrence expansion via
 * `calendar-primitives/recurrence.ts`.
 */
export async function searchCalendarOffline(
  cache: CacheStore,
  query: string,
  options?: SearchCalendarOptions,
): Promise<CalendarSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const dateWindow = buildCalendarDateWindow(options);
  const hasExplicitFilter = Boolean(options?.calendarId?.trim() || dateWindow !== null);
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }
  if (dateWindow?.empty) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('calendar_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (options?.calendarId?.trim()) {
    whereClauses.push('e.calendar_id = ?');
    params.push(options.calendarId.trim());
  }

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          e.event_id,
          e.recurrence_id,
          e.calendar_id,
          e.calendar_name,
          e.summary,
          e.location,
          e.description,
          e.attendees_json,
          e.starts_at,
          e.ends_at,
          e.wall_start,
          e.wall_end,
          e.timezone,
          e.all_day,
          e.recurring,
          e.recurrence_json,
          e.excluded_dates_json,
          e.etag,
          bm25(calendar_search_fts, 12.0, 5.0, 4.0, 1.0) AS rank
         FROM calendar_search_fts
         JOIN calendar_search_items e ON e.fts_rowid = calendar_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, e.starts_at ASC, e.event_id ASC, e.recurrence_id ASC`
      : `SELECT
          e.event_id,
          e.recurrence_id,
          e.calendar_id,
          e.calendar_name,
          e.summary,
          e.location,
          e.description,
          e.attendees_json,
          e.starts_at,
          e.ends_at,
          e.wall_start,
          e.wall_end,
          e.timezone,
          e.all_day,
          e.recurring,
          e.recurrence_json,
          e.excluded_dates_json,
          e.etag,
          0 AS rank
         FROM calendar_search_items e
         ${whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''}
         ORDER BY e.starts_at ASC, e.event_id ASC, e.recurrence_id ASC`;

    const rows = await db.getAll<RawCalendarSearchRow>(sql, params);
    const seenSeriesText = new Set<string>();
    const hits: CalendarSearchHit[] = [];

    for (const row of rows) {
      let start = row.starts_at;
      let end = row.ends_at;
      let recurrenceId = row.recurrence_id;

      if (dateWindow) {
        const matched = rowMatchesCalendarWindow(row, dateWindow);
        if (!matched) {
          continue;
        }
        start = matched.start;
        end = matched.end;
        recurrenceId = matched.recurrenceId;
      }

      // Deduplicate identical-text occurrence rows of the same series while preserving
      // distinct exception text (matching server `internal/calendar/search_store.go`).
      const dedupeKey = `${row.event_id}\u0000${row.summary}\u0000${row.location}\u0000${row.description}`;
      if (seenSeriesText.has(dedupeKey)) {
        continue;
      }
      seenSeriesText.add(dedupeKey);

      hits.push({
        eventId: row.event_id,
        recurrenceId,
        calendarId: row.calendar_id,
        calendarName: row.calendar_name,
        summary: row.summary,
        location: row.location,
        description: row.description,
        attendees: parseJsonStringArray(row.attendees_json),
        start,
        end,
        timezone: row.timezone,
        allDay: row.all_day === 1,
        recurring: row.recurring === 1,
        rank: Number(row.rank),
      });

      if (hits.length >= limit) {
        break;
      }
    }

    return hits;
  });
}

/**
 * Searches cached Tasks offline using SQLite FTS5 (`unicode61 remove_diacritics 2`),
 * supporting Due today, Overdue, High priority, Open, Done, Blocked, Recurring,
 * `Archive`, Trash, Stage (`columnId`), and nested `#tag` filter predicates.
 */
export async function searchTasksOffline(
  cache: CacheStore,
  query: string,
  options?: SearchTasksOptions,
): Promise<TaskSearchHit[]> {
  const ftsQuery = buildTaskFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const hasExplicitFilter = Boolean(
    options?.dueToday ||
    options?.overdue ||
    options?.highPriority ||
    options?.priority ||
    options?.openOnly ||
    options?.doneOnly ||
    options?.blockedOnly ||
    options?.recurringOnly ||
    options?.inArchive ||
    options?.inTrash ||
    options?.columnId?.trim() ||
    normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const today = resolveTaskToday(options);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('tasks_search_fts MATCH ?');
    params.push(ftsQuery);
  }

  // Archive / Trash lifecycle scope (default: active tasks only; Archive + Trash OR'd, matching server).
  const inArchive = Boolean(options?.inArchive);
  const inTrash = Boolean(options?.inTrash);
  if (inArchive && inTrash) {
    whereClauses.push(
      '((t.archived_at IS NOT NULL AND t.deleted_at IS NULL) OR t.deleted_at IS NOT NULL)',
    );
  } else if (inArchive) {
    whereClauses.push('(t.archived_at IS NOT NULL AND t.deleted_at IS NULL)');
  } else if (inTrash) {
    whereClauses.push('(t.deleted_at IS NOT NULL)');
  } else {
    whereClauses.push('(t.archived_at IS NULL AND t.deleted_at IS NULL)');
  }

  if (options?.dueToday) {
    whereClauses.push('(t.due_date = ?)');
    params.push(today);
  }
  if (options?.overdue) {
    whereClauses.push(
      '(t.due_date IS NOT NULL AND t.due_date < ? AND (t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?)))',
    );
    params.push(today, today);
  }
  if (options?.highPriority) {
    whereClauses.push("(t.priority = 'high')");
  }
  if (options?.priority) {
    whereClauses.push('(t.priority = ?)');
    params.push(normalizeTaskPriority(options.priority));
  }
  if (options?.openOnly) {
    whereClauses.push(
      '(t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?))',
    );
    params.push(today);
  }
  if (options?.doneOnly) {
    whereClauses.push(
      '(t.completed_at IS NOT NULL AND (t.return_date IS NULL OR t.return_date > ?))',
    );
    params.push(today);
  }
  if (options?.blockedOnly) {
    whereClauses.push('(t.is_blocked = 1)');
  }
  if (options?.recurringOnly) {
    whereClauses.push('(t.has_recurrence = 1)');
  }
  if (options?.columnId?.trim()) {
    whereClauses.push('(t.column_id = ?)');
    params.push(options.columnId.trim());
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(t.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          t.task_id,
          t.task_number,
          t.task_ref,
          t.parent_id,
          t.parent_title,
          t.column_id,
          t.column_name,
          t.column_role,
          t.title,
          t.description,
          t.priority,
          t.due_date,
          t.due_time,
          t.start_date,
          t.return_date,
          t.completed_at,
          t.archived_at,
          t.deleted_at,
          t.has_recurrence,
          t.is_blocked,
          t.tags_json,
          t.waiting_on_json,
          bm25(tasks_search_fts, 8.0, 10.0, 6.0, 2.0, 3.0) AS rank
         FROM tasks_search_fts
         JOIN tasks_search_items t ON t.fts_rowid = tasks_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, t.updated_at DESC, t.task_id ASC
         LIMIT ?`
      : `SELECT
          t.task_id,
          t.task_number,
          t.task_ref,
          t.parent_id,
          t.parent_title,
          t.column_id,
          t.column_name,
          t.column_role,
          t.title,
          t.description,
          t.priority,
          t.due_date,
          t.due_time,
          t.start_date,
          t.return_date,
          t.completed_at,
          t.archived_at,
          t.deleted_at,
          t.has_recurrence,
          t.is_blocked,
          t.tags_json,
          t.waiting_on_json,
          0 AS rank
         FROM tasks_search_items t
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY
           CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END ASC,
           t.due_date ASC,
           t.updated_at DESC,
           t.task_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawTaskSearchRow>(sql, params);
    return rows.map((row) => ({
      taskId: row.task_id,
      taskNumber: Number(row.task_number),
      ref: row.task_ref,
      parentId: row.parent_id ?? null,
      parentTitle: row.parent_title,
      columnId: row.column_id,
      columnName: row.column_name,
      columnRole: row.column_role,
      title: row.title,
      description: row.description,
      priority: normalizeTaskPriority(row.priority),
      dueDate: row.due_date ?? null,
      dueTime: row.due_time ?? null,
      startDate: row.start_date ?? null,
      returnDate: row.return_date ?? null,
      completedAt: row.completed_at ?? null,
      archivedAt: row.archived_at ?? null,
      deletedAt: row.deleted_at ?? null,
      hasRecurrence: row.has_recurrence === 1,
      isBlocked: row.is_blocked === 1,
      isDone:
        row.completed_at !== null &&
        row.completed_at !== '' &&
        (row.return_date === null || row.return_date === '' || row.return_date > today),
      tags: parseJsonStringArray(row.tags_json),
      waitingOn: parseJsonStringArray(row.waiting_on_json),
      rank: Number(row.rank),
    }));
  });
}

/**
 * Searches hydrated offline Notes (titles, tags, paths, and full Markdown text)
 * using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchNotesOffline(
  cache: CacheStore,
  query: string,
  options?: SearchNotesOptions,
): Promise<NoteSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const hasExplicitFilter = Boolean(
    options?.noteFolderId?.trim() ||
    options?.parentId?.trim() ||
    options?.pinnedOnly ||
    normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('notes_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (options?.noteFolderId?.trim()) {
    whereClauses.push('n.note_folder_id = ?');
    params.push(options.noteFolderId.trim());
  }
  if (options?.parentId?.trim()) {
    whereClauses.push('n.parent_id = ?');
    params.push(options.parentId.trim());
  }
  if (options?.pinnedOnly) {
    whereClauses.push('n.pinned = 1');
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(n.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          n.note_id,
          n.title,
          n.name,
          n.path,
          n.rel_path,
          n.parent_id,
          n.note_folder_id,
          n.in_note_folder,
          n.pinned,
          n.tags_json,
          n.headings_json,
          snippet(notes_search_fts, 3, '', '', '…', 24) AS snippet,
          n.content_bytes,
          n.etag,
          n.modified_at,
          bm25(notes_search_fts, 10.0, 6.0, 3.0, 1.0) AS rank
         FROM notes_search_fts
         JOIN notes_offline_text n ON n.fts_rowid = notes_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, n.pinned DESC, n.modified_ms DESC, n.note_id ASC
         LIMIT ?`
      : `SELECT
          n.note_id,
          n.title,
          n.name,
          n.path,
          n.rel_path,
          n.parent_id,
          n.note_folder_id,
          n.in_note_folder,
          n.pinned,
          n.tags_json,
          n.headings_json,
          n.content AS snippet,
          n.content_bytes,
          n.etag,
          n.modified_at,
          0 AS rank
         FROM notes_offline_text n
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY n.pinned DESC, n.modified_ms DESC, n.note_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawNoteSearchRow>(sql, params);
    return rows.map((row) => ({
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      inNoteFolder: row.in_note_folder === 1,
      pinned: row.pinned === 1,
      tags: parseJsonStringArray(row.tags_json),
      headings: parseNoteHeadingsJson(row.headings_json),
      snippet: buildLeadingNoteSnippet(row.snippet ?? ''),
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      rank: Number(row.rank),
    }));
  });
}

/**
 * Searches cached Drive items offline by name, path, tags, and extension using
 * SQLite FTS5 (`unicode61 remove_diacritics 2`). Excludes hidden dotfiles unless
 * `options.includeHidden` is true.
 */
export async function searchDriveOffline(
  cache: CacheStore,
  query: string,
  options?: SearchDriveOptions,
): Promise<DriveSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const normalizedExt = normalizeDriveExtensionFilter(options?.extension);
  const hasExplicitFilter = Boolean(
    options?.kind ||
    options?.parentId?.trim() ||
    options?.starredOnly ||
    normalizedExt ||
    normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('drive_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (!options?.includeHidden) {
    whereClauses.push('d.hidden = 0');
  }
  if (options?.kind) {
    whereClauses.push('d.kind = ?');
    params.push(options.kind);
  }
  if (options?.parentId?.trim()) {
    whereClauses.push('d.parent_id = ?');
    params.push(options.parentId.trim());
  }
  if (options?.starredOnly) {
    whereClauses.push('d.starred = 1');
  }
  if (normalizedExt) {
    whereClauses.push('d.extension = ?');
    params.push(normalizedExt);
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          d.item_id,
          d.parent_id,
          d.kind,
          d.name,
          d.path,
          d.extension,
          d.media_type,
          d.size_bytes,
          d.starred,
          d.hidden,
          d.tags_json,
          d.modified_at,
          d.etag,
          bm25(drive_search_fts, 10.0, 4.0, 6.0, 3.0) AS rank
         FROM drive_search_fts
         JOIN drive_search_items d ON d.fts_rowid = drive_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, d.modified_ms DESC, d.item_id ASC
         LIMIT ?`
      : `SELECT
          d.item_id,
          d.parent_id,
          d.kind,
          d.name,
          d.path,
          d.extension,
          d.media_type,
          d.size_bytes,
          d.starred,
          d.hidden,
          d.tags_json,
          d.modified_at,
          d.etag,
          0 AS rank
         FROM drive_search_items d
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY CASE WHEN d.kind = 'folder' THEN 0 ELSE 1 END ASC, d.modified_ms DESC, d.item_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawDriveSearchRow>(sql, params);
    return rows.map((row) => ({
      itemId: row.item_id,
      parentId: row.parent_id ?? null,
      kind: row.kind === 'folder' ? 'folder' : 'file',
      name: row.name,
      path: row.path,
      extension: row.extension,
      mediaType: row.media_type,
      sizeBytes: Number(row.size_bytes),
      starred: row.starred === 1,
      hidden: row.hidden === 1,
      tags: parseJsonStringArray(row.tags_json),
      modifiedAt: row.modified_at,
      etag: row.etag ?? null,
      rank: Number(row.rank),
    }));
  });
}

/**
 * Executes a scoped offline `Unified Search` across cached Email, Contacts,
 * Calendar, Tasks, Notes, and Drive.
 */
export async function searchOfflineUnified(
  cache: CacheStore,
  query: string,
  options?: OfflineUnifiedSearchOptions,
): Promise<OfflineUnifiedSearchResult> {
  const trimmed = query.trim();
  const scope: OfflineSearchScope = options?.scope ?? 'all';

  const mailPromise =
    scope === 'all' || scope === 'mail'
      ? searchMailOffline(cache, trimmed, {
          ...options?.mail,
          ...(options?.mailLimit !== undefined ? { limit: options.mailLimit } : {}),
        })
      : Promise.resolve([] as MailSearchHit[]);

  const contactsPromise =
    scope === 'all' || scope === 'contacts'
      ? searchContactsOffline(cache, trimmed, {
          ...options?.contacts,
          ...(options?.contactsLimit !== undefined ? { limit: options.contactsLimit } : {}),
        })
      : Promise.resolve([] as ContactSearchHit[]);

  const calendarPromise =
    scope === 'all' || scope === 'calendar'
      ? searchCalendarOffline(cache, trimmed, {
          ...options?.calendar,
          ...(options?.calendarLimit !== undefined ? { limit: options.calendarLimit } : {}),
        })
      : Promise.resolve([] as CalendarSearchHit[]);

  const tasksPromise =
    scope === 'all' || scope === 'tasks'
      ? searchTasksOffline(cache, trimmed, {
          ...options?.tasks,
          ...(options?.tasksLimit !== undefined ? { limit: options.tasksLimit } : {}),
        })
      : Promise.resolve([] as TaskSearchHit[]);

  const notesPromise =
    scope === 'all' || scope === 'notes'
      ? searchNotesOffline(cache, trimmed, {
          ...options?.notes,
          ...(options?.notesLimit !== undefined ? { limit: options.notesLimit } : {}),
        })
      : Promise.resolve([] as NoteSearchHit[]);

  const drivePromise =
    scope === 'all' || scope === 'drive'
      ? searchDriveOffline(cache, trimmed, {
          ...options?.drive,
          ...(options?.driveLimit !== undefined ? { limit: options.driveLimit } : {}),
        })
      : Promise.resolve([] as DriveSearchHit[]);

  const [mail, contacts, calendar, tasks, notes, drive] = await Promise.all([
    mailPromise,
    contactsPromise,
    calendarPromise,
    tasksPromise,
    notesPromise,
    drivePromise,
  ]);
  return { query: trimmed, mail, contacts, calendar, tasks, notes, drive };
}
