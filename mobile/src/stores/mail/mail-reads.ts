import {
  CACHE_MAIL_CURSOR_PREFIX,
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY,
  isPinnedFirstSelection,
  isSafeBlockedMailHtmlDocument,
  normalizeCachedConversationRecord,
  normalizeCachedMessageRecord,
  parseCacheMailOffsetCursor,
  resolveCachedMailFolderFilters,
  resolveFolderRole,
  sortOfflineEmailItems,
  type CachedSafeMailHtmlDocument,
  type ListCachedMailConversationsOptions,
  type ListCachedMailMessagesOptions,
  type MailAccountResource,
  type MailCachedConversationRecord,
  type MailCachedMessageRecord,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
  type ReadCachedMailListPageOptions,
} from '../../mail/domain';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteBindValue, SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import {
  readCacheValue,
  readCacheValueEnvelopeTx,
  writeCacheValueEnvelopeTx,
  type ReadCacheValueEnvelopeOptions,
} from '../core/cache-values';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreWriteSkipReason } from '../core/types';
import {
  MAIL_WRITE_LANE,
  dedupeMailIds,
  parseJsonStringArray,
  readLegacyMailSafeHtmlTx,
  safeJsonParse,
  type MailSqliteContext,
  type MailWriteBaseOptions,
} from './mail-sqlite';
import type { MailWriteEpochTracker } from './mail-write-epoch';

/** Default page size for offline Mail list reads. */
export const DEFAULT_MAIL_READ_LIST_LIMIT = 50;

/** Default maximum number of messages returned for a thread query. */
export const DEFAULT_MAIL_THREAD_MESSAGES_LIMIT = 200;

export interface MailReadDeps {
  readonly cache: CacheStore;
  readonly userId: string;
}

export type MailMetadataWriteOptions = MailWriteBaseOptions;

export interface MailMetadataWriteResult {
  readonly ok: boolean;
  readonly written: boolean;
  readonly skippedStale: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface WriteMailMetadataTxOptions {
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writeToken: FenceToken;
  readonly now?: string;
}

export interface WriteMailMetadataTxResult {
  readonly written: boolean;
  readonly skippedStale: boolean;
}

export interface ReadMailMessagesByThreadOptions {
  readonly order?: 'asc' | 'desc';
  readonly limit?: number;
  readonly offset?: number;
}

export interface MailSqliteQueryPlan {
  readonly sql: string;
  readonly params: readonly SqliteBindValue[];
}

export interface MailReader {
  // 10 `mail:cached:*` metadata readers & disk-full-guarded writers
  readAccounts(): Promise<readonly MailAccountResource[] | null>;
  writeAccounts(
    items: readonly MailAccountResource[],
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readFolders(): Promise<readonly MailFolderResource[] | null>;
  writeFolders(
    items: readonly MailFolderResource[],
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readViews(): Promise<readonly MailViewResource[] | null>;
  writeViews(
    items: readonly MailViewResource[],
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readFollowUpCounts(): Promise<MailFollowUpCounts | null>;
  writeFollowUpCounts(
    counts: MailFollowUpCounts,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readSnoozeCounts(): Promise<MailSnoozeCounts | null>;
  writeSnoozeCounts(
    counts: MailSnoozeCounts,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readVips(): Promise<MailVIPListResponse | null>;
  writeVips(
    vips: MailVIPListResponse,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readFollowUps(): Promise<MailFollowUpListResponse | null>;
  writeFollowUps(
    followUps: MailFollowUpListResponse,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readDraftsView(): Promise<MailDraftsViewPage | null>;
  writeDraftsView(
    page: MailDraftsViewPage,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readScheduled(): Promise<MailScheduledPage | null>;
  writeScheduled(
    page: MailScheduledPage,
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  readOutbox(): Promise<readonly MailOutboxResource[] | null>;
  writeOutbox(
    items: readonly MailOutboxResource[],
    options?: MailMetadataWriteOptions,
  ): Promise<MailMetadataWriteResult>;

  // Instant frame-1 local SQLite readers
  readListPage(options: ReadCachedMailListPageOptions): Promise<MailListPageResult>;
  listCachedConversations<TSummary = MailConversationSummary, TDetail = MailConversation>(
    options?: ListCachedMailConversationsOptions,
  ): Promise<MailCachedConversationRecord<TSummary, TDetail>[]>;
  listCachedMessages<
    TSummary = MailMessageSummary | MailConversationMessage,
    TDetail = MailMessageDetail,
  >(
    options?: ListCachedMailMessagesOptions,
  ): Promise<MailCachedMessageRecord<TSummary, TDetail>[]>;
  readCachedConversation<TSummary = MailConversationSummary, TDetail = MailConversation>(
    threadId: string,
  ): Promise<MailCachedConversationRecord<TSummary, TDetail> | null>;
  readCachedMessage<
    TSummary = MailMessageSummary | MailConversationMessage,
    TDetail = MailMessageDetail,
  >(
    messageId: string,
  ): Promise<MailCachedMessageRecord<TSummary, TDetail> | null>;
  readConversation(threadId: string): Promise<MailConversation | null>;
  readMessageDetail(messageId: string): Promise<MailMessageDetail | null>;
  readMessagesByThread<
    TSummary = MailMessageSummary | MailConversationMessage,
    TDetail = MailMessageDetail,
  >(
    threadId: string,
    options?: ReadMailMessagesByThreadOptions,
  ): Promise<MailCachedMessageRecord<TSummary, TDetail>[]>;
  readSafeHtml(messageId: string): Promise<CachedSafeMailHtmlDocument | null>;
}

// -----------------------------------------------------------------------------
// Raw SQLite row types & pure helpers
// -----------------------------------------------------------------------------

interface RawMailCachedConversationRow {
  readonly thread_id: string;
  readonly account_id: string;
  readonly primary_folder_id: string;
  readonly folder_ids_json: string;
  readonly subject: string;
  readonly latest_at: string;
  readonly latest_at_ms: number;
  readonly is_read: number;
  readonly is_flagged: number;
  readonly summary_json: string | null;
  readonly detail_json: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

interface RawMailCachedMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly date_iso: string;
  readonly date_ms: number;
  readonly is_read: number;
  readonly is_flagged: number;
  readonly summary_json: string | null;
  readonly detail_json: string | null;
  readonly safe_html_json: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArrayValue<T>(value: unknown): value is readonly T[] {
  return Array.isArray(value);
}

function isObjectValue<T>(value: unknown): value is T {
  return isPlainRecord(value);
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeOffset(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.floor(raw));
}

function mapMailConversationRow<TSummary, TDetail>(
  row: RawMailCachedConversationRow,
): MailCachedConversationRecord<TSummary, TDetail> {
  return {
    threadId: row.thread_id,
    accountId: row.account_id,
    primaryFolderId: row.primary_folder_id,
    folderIds: parseJsonStringArray(row.folder_ids_json),
    subject: row.subject,
    latestAt: row.latest_at,
    latestAtMs: Number(row.latest_at_ms),
    isRead: Number(row.is_read) === 1,
    isFlagged: Number(row.is_flagged) === 1,
    summary: safeJsonParse<TSummary>(row.summary_json),
    detail: safeJsonParse<TDetail>(row.detail_json),
    cachedAt: row.cached_at,
  };
}

function mapMailMessageRow<TSummary, TDetail>(
  row: RawMailCachedMessageRow,
): MailCachedMessageRecord<TSummary, TDetail> {
  const parsedHtml = safeJsonParse<unknown>(row.safe_html_json);
  const safeHtml =
    isSafeBlockedMailHtmlDocument(parsedHtml) && parsedHtml.messageId.trim() === row.message_id
      ? parsedHtml
      : null;

  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    accountId: row.account_id,
    folderId: row.folder_id,
    dateIso: row.date_iso,
    dateMs: Number(row.date_ms),
    isRead: Number(row.is_read) === 1,
    isFlagged: Number(row.is_flagged) === 1,
    summary: safeJsonParse<TSummary>(row.summary_json),
    detail: safeJsonParse<TDetail>(row.detail_json),
    safeHtml,
    cachedAt: row.cached_at,
  };
}

// -----------------------------------------------------------------------------
// Generic Mail `cache_values` metadata read/write primitives
// -----------------------------------------------------------------------------

/**
 * Reads a Mail `cache_values` key inside an open query executor, supporting
 * both `{ data, cachedAt }` envelopes and legacy unboxed JSON.
 */
export async function readMailMetadataValueTx<T>(
  db: SqliteQueryExecutor,
  key: string,
  options?: ReadCacheValueEnvelopeOptions<T>,
): Promise<T | null> {
  const envelope = await readCacheValueEnvelopeTx<T>(db, key, options);
  return envelope ? envelope.value : null;
}

/**
 * Reads a Mail `cache_values` key from `CacheStore`, supporting both
 * `{ data, cachedAt }` envelopes and legacy unboxed JSON.
 */
export function readMailMetadataValue<T>(
  cache: CacheStore,
  key: string,
  options?: ReadCacheValueEnvelopeOptions<T>,
): Promise<T | null> {
  return readCacheValue<T>(cache, key, options);
}

/**
 * Writes a Mail `cache_values` envelope inside an active transaction while
 * respecting `MailWriteEpochTracker` metadata write ordering.
 *
 * Callers MUST record `writeEpoch.recordMetadataCommitted(key, writeToken)`
 * only AFTER the transaction commits.
 */
export async function writeMailMetadataValueTx<T>(
  tx: SqliteTransaction,
  key: string,
  value: T,
  options: WriteMailMetadataTxOptions,
): Promise<WriteMailMetadataTxResult> {
  if (options.writeEpoch.isMetadataStale(key, options.writeToken)) {
    return { written: false, skippedStale: true };
  }
  await writeCacheValueEnvelopeTx(tx, key, value, { now: options.now });
  return { written: true, skippedStale: false };
}

/**
 * Writes a Mail `cache_values` JSON envelope through `StoreWriteQueue` on the
 * `'mail'` lane with inside-transaction rebuild-generation validation,
 * write-order epoch protection, and stateless or per-run disk-full guarding.
 */
export async function writeMailMetadataValue<T>(
  ctx: MailSqliteContext,
  key: string,
  value: T,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  if (ctx.writeEpoch.isMetadataStale(key, writeToken)) {
    return { ok: true, written: false, skippedStale: true, stoppedReason: null };
  }

  const now = options?.now ?? new Date().toISOString();
  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      writeMailMetadataValueTx(tx, key, value, {
        writeEpoch: ctx.writeEpoch,
        writeToken,
        now,
      }),
    {
      laneKey: MAIL_WRITE_LANE,
      priority: options?.priority ?? 'background',
      expectedGeneration: options?.expectedGeneration,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      written: false,
      skippedStale: false,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  if (outcome.value.written) {
    ctx.writeEpoch.recordMetadataCommitted(key, writeToken);
  }

  return {
    ok: true,
    written: outcome.value.written,
    skippedStale: outcome.value.skippedStale,
    stoppedReason: null,
  };
}

// -----------------------------------------------------------------------------
// All 10 `mail:cached:*` metadata readers & writers
// -----------------------------------------------------------------------------

export function readCachedMailAccounts(
  cache: CacheStore,
): Promise<readonly MailAccountResource[] | null> {
  return readMailMetadataValue<readonly MailAccountResource[]>(cache, MAIL_CACHED_ACCOUNTS_KEY, {
    validate: isArrayValue<MailAccountResource>,
  });
}

export function writeCachedMailAccounts(
  ctx: MailSqliteContext,
  items: readonly MailAccountResource[],
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_ACCOUNTS_KEY, items, options);
}

export function readCachedMailFolders(
  cache: CacheStore,
): Promise<readonly MailFolderResource[] | null> {
  return readMailMetadataValue<readonly MailFolderResource[]>(cache, MAIL_CACHED_FOLDERS_KEY, {
    validate: isArrayValue<MailFolderResource>,
  });
}

export function writeCachedMailFolders(
  ctx: MailSqliteContext,
  items: readonly MailFolderResource[],
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_FOLDERS_KEY, items, options);
}

export function readCachedMailViews(
  cache: CacheStore,
): Promise<readonly MailViewResource[] | null> {
  return readMailMetadataValue<readonly MailViewResource[]>(cache, MAIL_CACHED_VIEWS_KEY, {
    validate: isArrayValue<MailViewResource>,
  });
}

export function writeCachedMailViews(
  ctx: MailSqliteContext,
  items: readonly MailViewResource[],
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_VIEWS_KEY, items, options);
}

export function readCachedMailFollowUpCounts(
  cache: CacheStore,
): Promise<MailFollowUpCounts | null> {
  return readMailMetadataValue<MailFollowUpCounts>(cache, MAIL_CACHED_FOLLOW_UP_COUNTS_KEY, {
    validate: isObjectValue<MailFollowUpCounts>,
  });
}

export function writeCachedMailFollowUpCounts(
  ctx: MailSqliteContext,
  counts: MailFollowUpCounts,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_FOLLOW_UP_COUNTS_KEY, counts, options);
}

export function readCachedMailSnoozeCounts(cache: CacheStore): Promise<MailSnoozeCounts | null> {
  return readMailMetadataValue<MailSnoozeCounts>(cache, MAIL_CACHED_SNOOZE_COUNTS_KEY, {
    validate: isObjectValue<MailSnoozeCounts>,
  });
}

export function writeCachedMailSnoozeCounts(
  ctx: MailSqliteContext,
  counts: MailSnoozeCounts,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_SNOOZE_COUNTS_KEY, counts, options);
}

export function readCachedMailVips(cache: CacheStore): Promise<MailVIPListResponse | null> {
  return readMailMetadataValue<MailVIPListResponse>(cache, MAIL_CACHED_VIPS_KEY, {
    validate: isObjectValue<MailVIPListResponse>,
  });
}

export function writeCachedMailVips(
  ctx: MailSqliteContext,
  vips: MailVIPListResponse,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_VIPS_KEY, vips, options);
}

export function readCachedMailFollowUps(
  cache: CacheStore,
): Promise<MailFollowUpListResponse | null> {
  return readMailMetadataValue<MailFollowUpListResponse>(cache, MAIL_CACHED_FOLLOW_UPS_KEY, {
    validate: isObjectValue<MailFollowUpListResponse>,
  });
}

export function writeCachedMailFollowUps(
  ctx: MailSqliteContext,
  followUps: MailFollowUpListResponse,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_FOLLOW_UPS_KEY, followUps, options);
}

export function readCachedMailDraftsView(cache: CacheStore): Promise<MailDraftsViewPage | null> {
  return readMailMetadataValue<MailDraftsViewPage>(cache, MAIL_CACHED_DRAFTS_VIEW_KEY, {
    validate: isObjectValue<MailDraftsViewPage>,
  });
}

export function writeCachedMailDraftsView(
  ctx: MailSqliteContext,
  page: MailDraftsViewPage,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_DRAFTS_VIEW_KEY, page, options);
}

export function readCachedMailScheduled(cache: CacheStore): Promise<MailScheduledPage | null> {
  return readMailMetadataValue<MailScheduledPage>(cache, MAIL_CACHED_SCHEDULED_KEY, {
    validate: isObjectValue<MailScheduledPage>,
  });
}

export function writeCachedMailScheduled(
  ctx: MailSqliteContext,
  page: MailScheduledPage,
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_SCHEDULED_KEY, page, options);
}

export function readCachedMailOutbox(
  cache: CacheStore,
): Promise<readonly MailOutboxResource[] | null> {
  return readMailMetadataValue<readonly MailOutboxResource[]>(cache, MAIL_CACHED_OUTBOX_KEY, {
    validate: isArrayValue<MailOutboxResource>,
  });
}

export function writeCachedMailOutbox(
  ctx: MailSqliteContext,
  items: readonly MailOutboxResource[],
  options?: MailMetadataWriteOptions,
): Promise<MailMetadataWriteResult> {
  return writeMailMetadataValue(ctx, MAIL_CACHED_OUTBOX_KEY, items, options);
}

// -----------------------------------------------------------------------------
// SQLite query builders (shared by production readers & EXPLAIN QUERY PLAN tests)
// -----------------------------------------------------------------------------

export interface BuildListCachedMailConversationsQueryOptions
  extends ListCachedMailConversationsOptions {
  /**
   * When `true` (used by frame-1 `readMailListPage`), only loads `detail_json`
   * when `summary_json IS NULL` so large thread details are not fetched/parsed
   * for list rows that already have summaries.
   */
  readonly listProjectionOnly?: boolean;
}

export interface BuildListCachedMailMessagesQueryOptions extends ListCachedMailMessagesOptions {
  /**
   * When `true` (used by frame-1 `readMailListPage`), only loads `detail_json`
   * when `summary_json IS NULL` and skips `safe_html_json` completely.
   */
  readonly listProjectionOnly?: boolean;
}

/**
 * Builds the parameterized SQL query for `listCachedMailConversations`:
 * - Mail View queries use `mail_cached_conversation_views` backed by
 *   `idx_mail_cached_conv_views_lookup` (or `idx_mail_cached_conv_views_account`),
 *   preserving folderless rows (`primary_folder_id = ''` with no folder links)
 *   under `excludeFolderIds` while excluding threads whose links are all excluded.
 * - Single-folder queries use `mail_cached_conversation_folders` backed by
 *   `idx_mail_cached_conv_folders_lookup`.
 * - Multi-folder OR queries (`folderIds.length > 1`) use an `EXISTS` lookup
 *   against `mail_cached_conversation_folders` (avoiding `SELECT DISTINCT` over
 *   large JSON columns).
 * - Standard/unified queries scan `mail_cached_conversations` with link-aware
 *   `excludeFolderIds` filtering.
 */
export function buildListCachedMailConversationsQuery(
  options?: BuildListCachedMailConversationsQueryOptions,
): MailSqliteQueryPlan {
  const includeFolderIds = dedupeMailIds([
    ...(options?.folderId ? [options.folderId] : []),
    ...(options?.folderIds ?? []),
  ]);
  const excludeFolderIds = dedupeMailIds(options?.excludeFolderIds);
  const viewIdFilter = options?.viewId?.trim() || null;
  const accountIdFilter = options?.accountId?.trim() || null;
  const isFlaggedFilter = options?.isFlagged;
  const beforeMsFilter =
    options?.beforeMs !== undefined && Number.isFinite(options.beforeMs)
      ? Math.floor(options.beforeMs)
      : null;
  const limit = normalizeLimit(options?.limit, 100);
  const offset = normalizeOffset(options?.offset);
  const detailColumnSql = options?.listProjectionOnly
    ? 'CASE WHEN c.summary_json IS NULL THEN c.detail_json ELSE NULL END AS detail_json'
    : 'c.detail_json';

  const appendConversationExcludeFoldersClause = (
    whereClauses: string[],
    params: SqliteBindValue[],
  ): void => {
    if (excludeFolderIds.length === 0) {
      return;
    }
    const placeholders = excludeFolderIds.map(() => '?').join(', ');
    whereClauses.push(
      `(EXISTS (SELECT 1 FROM mail_cached_conversation_folders ok WHERE ok.thread_id = c.thread_id AND ok.folder_id NOT IN (${placeholders})) OR (NOT EXISTS (SELECT 1 FROM mail_cached_conversation_folders anyf WHERE anyf.thread_id = c.thread_id) AND c.primary_folder_id NOT IN (${placeholders})))`,
    );
    params.push(...excludeFolderIds, ...excludeFolderIds);
  };

  if (viewIdFilter) {
    const whereClauses: string[] = ['cv.view_id = ?'];
    const params: SqliteBindValue[] = [viewIdFilter];
    if (accountIdFilter) {
      whereClauses.push('cv.account_id = ?');
      params.push(accountIdFilter);
    }
    if (includeFolderIds.length > 0) {
      const placeholders = includeFolderIds.map(() => '?').join(', ');
      whereClauses.push(
        `EXISTS (SELECT 1 FROM mail_cached_conversation_folders inc WHERE inc.thread_id = c.thread_id AND inc.folder_id IN (${placeholders}))`,
      );
      params.push(...includeFolderIds);
    }
    if (isFlaggedFilter !== undefined) {
      whereClauses.push('c.is_flagged = ?');
      params.push(isFlaggedFilter ? 1 : 0);
    }
    appendConversationExcludeFoldersClause(whereClauses, params);
    if (beforeMsFilter !== null) {
      whereClauses.push('cv.latest_at_ms < ?');
      params.push(beforeMsFilter);
    }
    params.push(limit, offset);
    return {
      sql: `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                   c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                   c.summary_json, ${detailColumnSql}, c.cached_at
            FROM mail_cached_conversation_views cv
            JOIN mail_cached_conversations c ON c.thread_id = cv.thread_id
            WHERE ${whereClauses.join(' AND ')}
            ORDER BY cv.latest_at_ms DESC, cv.thread_id ASC
            LIMIT ? OFFSET ?`,
      params,
    };
  }

  if (includeFolderIds.length === 1) {
    const whereClauses: string[] = ['cf.folder_id = ?'];
    const params: SqliteBindValue[] = [includeFolderIds[0]!];
    if (accountIdFilter) {
      whereClauses.push('cf.account_id = ?');
      params.push(accountIdFilter);
    }
    if (excludeFolderIds.length > 0) {
      const placeholders = excludeFolderIds.map(() => '?').join(', ');
      whereClauses.push(`cf.folder_id NOT IN (${placeholders})`);
      params.push(...excludeFolderIds);
    }
    if (isFlaggedFilter !== undefined) {
      whereClauses.push('c.is_flagged = ?');
      params.push(isFlaggedFilter ? 1 : 0);
    }
    if (beforeMsFilter !== null) {
      whereClauses.push('cf.latest_at_ms < ?');
      params.push(beforeMsFilter);
    }
    params.push(limit, offset);
    return {
      sql: `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                   c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                   c.summary_json, ${detailColumnSql}, c.cached_at
            FROM mail_cached_conversation_folders cf
            JOIN mail_cached_conversations c ON c.thread_id = cf.thread_id
            WHERE ${whereClauses.join(' AND ')}
            ORDER BY cf.latest_at_ms DESC, cf.thread_id ASC
            LIMIT ? OFFSET ?`,
      params,
    };
  }

  if (includeFolderIds.length > 1) {
    const placeholders = includeFolderIds.map(() => '?').join(', ');
    const existsClauses: string[] = [
      'cf.thread_id = c.thread_id',
      `cf.folder_id IN (${placeholders})`,
    ];
    const params: SqliteBindValue[] = [...includeFolderIds];
    if (accountIdFilter) {
      existsClauses.push('cf.account_id = ?');
      params.push(accountIdFilter);
    }
    if (excludeFolderIds.length > 0) {
      const excludePlaceholders = excludeFolderIds.map(() => '?').join(', ');
      existsClauses.push(`cf.folder_id NOT IN (${excludePlaceholders})`);
      params.push(...excludeFolderIds);
    }

    const whereClauses: string[] = [
      `EXISTS (SELECT 1 FROM mail_cached_conversation_folders cf WHERE ${existsClauses.join(' AND ')})`,
    ];
    if (accountIdFilter) {
      whereClauses.push('c.account_id = ?');
      params.push(accountIdFilter);
    }
    if (isFlaggedFilter !== undefined) {
      whereClauses.push('c.is_flagged = ?');
      params.push(isFlaggedFilter ? 1 : 0);
    }
    if (beforeMsFilter !== null) {
      whereClauses.push('c.latest_at_ms < ?');
      params.push(beforeMsFilter);
    }
    params.push(limit, offset);
    return {
      sql: `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                   c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                   c.summary_json, ${detailColumnSql}, c.cached_at
            FROM mail_cached_conversations c
            WHERE ${whereClauses.join(' AND ')}
            ORDER BY c.latest_at_ms DESC, c.thread_id ASC
            LIMIT ? OFFSET ?`,
      params,
    };
  }

  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (accountIdFilter) {
    whereClauses.push('c.account_id = ?');
    params.push(accountIdFilter);
  }
  if (isFlaggedFilter !== undefined) {
    whereClauses.push('c.is_flagged = ?');
    params.push(isFlaggedFilter ? 1 : 0);
  }
  appendConversationExcludeFoldersClause(whereClauses, params);
  if (beforeMsFilter !== null) {
    whereClauses.push('c.latest_at_ms < ?');
    params.push(beforeMsFilter);
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  params.push(limit, offset);

  return {
    sql: `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                 c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                 c.summary_json, ${detailColumnSql}, c.cached_at
          FROM mail_cached_conversations c
          ${whereSql}
          ORDER BY c.latest_at_ms DESC, c.thread_id ASC
          LIMIT ? OFFSET ?`,
    params,
  };
}

/**
 * Builds the parameterized SQL query for `listCachedMailMessages`:
 * - Mail View queries use `mail_cached_message_views` backed by
 *   `idx_mail_cached_msg_views_lookup` (or `idx_mail_cached_msg_views_account`),
 *   preserving folderless rows (`folder_id = ''`) under `excludeFolderIds`.
 * - Standard queries scan `mail_cached_messages` with folder/thread/flag filters.
 */
export function buildListCachedMailMessagesQuery(
  options?: BuildListCachedMailMessagesQueryOptions,
): MailSqliteQueryPlan {
  const viewIdFilter = options?.viewId?.trim() || null;
  const includeFolderIds = dedupeMailIds([
    ...(options?.folderId ? [options.folderId] : []),
    ...(options?.folderIds ?? []),
  ]);
  const excludeFolderIds = dedupeMailIds(options?.excludeFolderIds);
  const direction = options?.order === 'asc' ? 'ASC' : 'DESC';
  const limit = normalizeLimit(options?.limit, 100);
  const offset = normalizeOffset(options?.offset);
  const viewDetailCol = options?.listProjectionOnly
    ? 'CASE WHEN m.summary_json IS NULL THEN m.detail_json ELSE NULL END AS detail_json'
    : 'm.detail_json';
  const viewHtmlCol = options?.listProjectionOnly
    ? 'NULL AS safe_html_json'
    : 'm.safe_html_json';
  const stdDetailCol = options?.listProjectionOnly
    ? 'CASE WHEN summary_json IS NULL THEN detail_json ELSE NULL END AS detail_json'
    : 'detail_json';
  const stdHtmlCol = options?.listProjectionOnly ? 'NULL AS safe_html_json' : 'safe_html_json';

  if (viewIdFilter) {
    const whereClauses: string[] = ['mv.view_id = ?'];
    const params: SqliteBindValue[] = [viewIdFilter];
    if (options?.accountId?.trim()) {
      whereClauses.push('mv.account_id = ?');
      params.push(options.accountId.trim());
    }
    if (includeFolderIds.length === 1) {
      whereClauses.push('m.folder_id = ?');
      params.push(includeFolderIds[0]!);
    } else if (includeFolderIds.length > 1) {
      whereClauses.push(`m.folder_id IN (${includeFolderIds.map(() => '?').join(', ')})`);
      params.push(...includeFolderIds);
    }
    if (excludeFolderIds.length > 0) {
      whereClauses.push(`m.folder_id NOT IN (${excludeFolderIds.map(() => '?').join(', ')})`);
      params.push(...excludeFolderIds);
    }
    if (options?.threadId?.trim()) {
      whereClauses.push('mv.thread_id = ?');
      params.push(options.threadId.trim());
    }
    if (options?.isFlagged !== undefined) {
      whereClauses.push('m.is_flagged = ?');
      params.push(options.isFlagged ? 1 : 0);
    }
    if (options?.beforeMs !== undefined && Number.isFinite(options.beforeMs)) {
      whereClauses.push('mv.date_ms < ?');
      params.push(Math.floor(options.beforeMs));
    }
    params.push(limit, offset);

    return {
      sql: `SELECT m.message_id, m.thread_id, m.account_id, m.folder_id, m.date_iso, m.date_ms,
                   m.is_read, m.is_flagged, m.summary_json, ${viewDetailCol}, ${viewHtmlCol}, m.cached_at
            FROM mail_cached_message_views mv
            JOIN mail_cached_messages m ON m.message_id = mv.message_id
            WHERE ${whereClauses.join(' AND ')}
            ORDER BY mv.date_ms ${direction}, mv.message_id ASC
            LIMIT ? OFFSET ?`,
      params,
    };
  }

  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (options?.accountId?.trim()) {
    whereClauses.push('account_id = ?');
    params.push(options.accountId.trim());
  }
  if (includeFolderIds.length === 1) {
    whereClauses.push('folder_id = ?');
    params.push(includeFolderIds[0]!);
  } else if (includeFolderIds.length > 1) {
    whereClauses.push(`folder_id IN (${includeFolderIds.map(() => '?').join(', ')})`);
    params.push(...includeFolderIds);
  }
  if (excludeFolderIds.length > 0) {
    whereClauses.push(`folder_id NOT IN (${excludeFolderIds.map(() => '?').join(', ')})`);
    params.push(...excludeFolderIds);
  }
  if (options?.threadId?.trim()) {
    whereClauses.push('thread_id = ?');
    params.push(options.threadId.trim());
  }
  if (options?.isFlagged !== undefined) {
    whereClauses.push('is_flagged = ?');
    params.push(options.isFlagged ? 1 : 0);
  }
  if (options?.beforeMs !== undefined && Number.isFinite(options.beforeMs)) {
    whereClauses.push('date_ms < ?');
    params.push(Math.floor(options.beforeMs));
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  params.push(limit, offset);

  return {
    sql: `SELECT message_id, thread_id, account_id, folder_id, date_iso, date_ms,
                 is_read, is_flagged, summary_json, ${stdDetailCol}, ${stdHtmlCol}, cached_at
          FROM mail_cached_messages
          ${whereSql}
          ORDER BY date_ms ${direction}, message_id ASC
          LIMIT ? OFFSET ?`,
    params,
  };
}

// -----------------------------------------------------------------------------
// Inline-tx & standalone frame-1 SQLite readers
// -----------------------------------------------------------------------------

export async function readCachedMailConversationTx<
  TSummary = MailConversationSummary,
  TDetail = MailConversation,
>(
  db: SqliteQueryExecutor,
  threadId: string,
): Promise<MailCachedConversationRecord<TSummary, TDetail> | null> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return null;
  }
  const row = await db.getFirst<RawMailCachedConversationRow>(
    `SELECT thread_id, account_id, primary_folder_id, folder_ids_json, subject,
            latest_at, latest_at_ms, is_read, is_flagged, summary_json, detail_json, cached_at
     FROM mail_cached_conversations
     WHERE thread_id = ?`,
    [trimmed],
  );
  return row ? mapMailConversationRow<TSummary, TDetail>(row) : null;
}

export function readCachedMailConversation<
  TSummary = MailConversationSummary,
  TDetail = MailConversation,
>(
  cache: CacheStore,
  threadId: string,
): Promise<MailCachedConversationRecord<TSummary, TDetail> | null> {
  if (!threadId.trim()) {
    return Promise.resolve(null);
  }
  return cache.withDatabase((db) => readCachedMailConversationTx<TSummary, TDetail>(db, threadId));
}

export async function readCachedMailMessageTx<
  TSummary = MailMessageSummary | MailConversationMessage,
  TDetail = MailMessageDetail,
>(
  db: SqliteQueryExecutor,
  messageId: string,
): Promise<MailCachedMessageRecord<TSummary, TDetail> | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return null;
  }
  const row = await db.getFirst<RawMailCachedMessageRow>(
    `SELECT message_id, thread_id, account_id, folder_id, date_iso, date_ms,
            is_read, is_flagged, summary_json, detail_json, safe_html_json, cached_at
     FROM mail_cached_messages
     WHERE message_id = ?`,
    [trimmed],
  );
  return row ? mapMailMessageRow<TSummary, TDetail>(row) : null;
}

export function readCachedMailMessage<
  TSummary = MailMessageSummary | MailConversationMessage,
  TDetail = MailMessageDetail,
>(
  cache: CacheStore,
  messageId: string,
): Promise<MailCachedMessageRecord<TSummary, TDetail> | null> {
  if (!messageId.trim()) {
    return Promise.resolve(null);
  }
  return cache.withDatabase((db) => readCachedMailMessageTx<TSummary, TDetail>(db, messageId));
}

export async function listCachedMailConversationsTx<
  TSummary = MailConversationSummary,
  TDetail = MailConversation,
>(
  db: SqliteQueryExecutor,
  options?: BuildListCachedMailConversationsQueryOptions,
): Promise<MailCachedConversationRecord<TSummary, TDetail>[]> {
  const query = buildListCachedMailConversationsQuery(options);
  const rows = await db.getAll<RawMailCachedConversationRow>(
    query.sql,
    query.params as SqliteBindValue[],
  );
  return rows.map((row) => mapMailConversationRow<TSummary, TDetail>(row));
}

export function listCachedMailConversations<
  TSummary = MailConversationSummary,
  TDetail = MailConversation,
>(
  cache: CacheStore,
  options?: BuildListCachedMailConversationsQueryOptions,
): Promise<MailCachedConversationRecord<TSummary, TDetail>[]> {
  return cache.withDatabase((db) => listCachedMailConversationsTx<TSummary, TDetail>(db, options));
}

export async function listCachedMailMessagesTx<
  TSummary = MailMessageSummary | MailConversationMessage,
  TDetail = MailMessageDetail,
>(
  db: SqliteQueryExecutor,
  options?: BuildListCachedMailMessagesQueryOptions,
): Promise<MailCachedMessageRecord<TSummary, TDetail>[]> {
  const query = buildListCachedMailMessagesQuery(options);
  const rows = await db.getAll<RawMailCachedMessageRow>(
    query.sql,
    query.params as SqliteBindValue[],
  );
  return rows.map((row) => mapMailMessageRow<TSummary, TDetail>(row));
}

export function listCachedMailMessages<
  TSummary = MailMessageSummary | MailConversationMessage,
  TDetail = MailMessageDetail,
>(
  cache: CacheStore,
  options?: BuildListCachedMailMessagesQueryOptions,
): Promise<MailCachedMessageRecord<TSummary, TDetail>[]> {
  return cache.withDatabase((db) => listCachedMailMessagesTx<TSummary, TDetail>(db, options));
}

/**
 * Reads a page of Mail conversations or messages directly from `cache.db`'s
 * indexed bulk tables across all 4 grouped/flat standard and Mail View query
 * plans, supporting `cache:<offset>` cursors, `pinnedFirst` offline sorting,
 * multi-folder OR, `excludeFolderIds`, `isFlagged`, and folderless Mail View rows.
 */
export async function readMailListPage(
  cache: CacheStore,
  options: ReadCachedMailListPageOptions,
): Promise<MailListPageResult> {
  const {
    selection,
    grouping,
    sort = 'default',
    cursor,
    loadedItemCount,
    accounts,
    folders,
  } = options;
  const limit = normalizeLimit(options.limit, DEFAULT_MAIL_READ_LIST_LIMIT);
  const offset = parseCacheMailOffsetCursor(cursor, loadedItemCount);
  const filters = resolveCachedMailFolderFilters(selection, accounts, folders);
  if (filters.emptyResult) {
    return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
  }

  const folderId = selection.kind === 'folder' ? selection.id : '';
  const folderRole = resolveFolderRole(selection, folders ?? []);
  const pinnedFirst = isPinnedFirstSelection(selection, folderRole, sort);

  if (selection.kind === 'mail_view') {
    if (grouping) {
      const rows = await listCachedMailConversations<MailConversationSummary, MailConversation>(
        cache,
        {
          viewId: selection.id,
          excludeFolderIds: filters.excludeFolderIds,
          limit: limit + 1,
          offset,
          listProjectionOnly: true,
        },
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = sortOfflineEmailItems(
        pageRows.map((row) => normalizeCachedConversationRecord(row, '')),
        pinnedFirst,
      );
      return {
        items,
        nextCursor: hasMore ? `${CACHE_MAIL_CURSOR_PREFIX}${offset + limit}` : null,
        hasMore,
        totalCount: items.length,
      };
    }

    const rows = await listCachedMailMessages<
      MailMessageSummary | MailConversationMessage,
      MailMessageDetail
    >(cache, {
      viewId: selection.id,
      excludeFolderIds: filters.excludeFolderIds,
      order: 'desc',
      limit: limit + 1,
      offset,
      listProjectionOnly: true,
    });
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = sortOfflineEmailItems(
      pageRows.map((row) => normalizeCachedMessageRecord(row)),
      pinnedFirst,
    );
    return {
      items,
      nextCursor: hasMore ? `${CACHE_MAIL_CURSOR_PREFIX}${offset + limit}` : null,
      hasMore,
      totalCount: items.length,
    };
  }

  if (grouping) {
    const rows = await listCachedMailConversations<MailConversationSummary, MailConversation>(
      cache,
      {
        folderId: filters.folderId,
        folderIds: filters.folderIds,
        excludeFolderIds: filters.excludeFolderIds,
        isFlagged: filters.isFlagged,
        limit: limit + 1,
        offset,
        listProjectionOnly: true,
      },
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = sortOfflineEmailItems(
      pageRows.map((row) => normalizeCachedConversationRecord(row, folderId)),
      pinnedFirst,
    );
    return {
      items,
      nextCursor: hasMore ? `${CACHE_MAIL_CURSOR_PREFIX}${offset + limit}` : null,
      hasMore,
      totalCount: items.length,
    };
  }

  const rows = await listCachedMailMessages<
    MailMessageSummary | MailConversationMessage,
    MailMessageDetail
  >(cache, {
    folderId: filters.folderId,
    folderIds: filters.folderIds,
    excludeFolderIds: filters.excludeFolderIds,
    isFlagged: filters.isFlagged,
    order: 'desc',
    limit: limit + 1,
    offset,
    listProjectionOnly: true,
  });
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = sortOfflineEmailItems(
    pageRows.map((row) => normalizeCachedMessageRecord(row)),
    pinnedFirst,
  );
  return {
    items,
    nextCursor: hasMore ? `${CACHE_MAIL_CURSOR_PREFIX}${offset + limit}` : null,
    hasMore,
    totalCount: items.length,
  };
}

/**
 * Reads a cached Mail conversation from `mail_cached_conversations`, falling
 * back to synthesizing one from `mail_cached_messages` for `threadId` when
 * `detail_json` is absent.
 */
export async function readMailConversation(
  cache: CacheStore,
  threadId: string,
): Promise<MailConversation | null> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return null;
  }

  return cache.withDatabase(async (db) => {
    const convRecord = await readCachedMailConversationTx<
      MailConversationSummary,
      MailConversation
    >(db, trimmed);
    if (convRecord?.detail) {
      return convRecord.detail;
    }

    const msgRecords = await listCachedMailMessagesTx<
      MailConversationMessage | MailMessageSummary,
      MailMessageDetail
    >(db, {
      threadId: trimmed,
      order: 'desc',
      limit: DEFAULT_MAIL_THREAD_MESSAGES_LIMIT,
    });
    if (msgRecords.length === 0) {
      return null;
    }

    const messages: MailConversationMessage[] = msgRecords.map((m) => {
      const base = m.summary ?? m.detail;
      return {
        id: m.messageId,
        thread_id: m.threadId,
        account_id: m.accountId,
        folder_id: m.folderId,
        etag: base?.etag ?? '',
        uid: base && 'uid' in base ? base.uid : 0,
        subject: base?.subject ?? convRecord?.subject ?? '',
        snippet: base?.snippet ?? '',
        from: base?.from,
        to: base && 'to' in base ? (base.to ?? null) : null,
        received_at: base?.received_at ?? m.dateIso,
        sort_at: base && 'sort_at' in base && base.sort_at ? base.sort_at : m.dateIso,
        size_bytes: base && 'size_bytes' in base ? base.size_bytes : 0,
        is_read: base?.is_read ?? m.isRead,
        is_flagged: base?.is_flagged ?? m.isFlagged,
        is_pinned: Boolean(base?.is_pinned),
        is_answered: Boolean(base && 'is_answered' in base ? base.is_answered : false),
        is_draft: Boolean(base?.is_draft),
        is_sent: Boolean(base && 'is_sent' in base ? base.is_sent : false),
        has_attachments: Boolean(base?.has_attachments),
        has_html: Boolean(base?.has_html ?? Boolean(m.safeHtml)),
        copy_ids:
          base && 'copy_ids' in base && Array.isArray(base.copy_ids)
            ? base.copy_ids
            : [m.messageId],
      };
    });

    return {
      id: trimmed,
      account_id: convRecord?.accountId ?? msgRecords[0]!.accountId,
      subject: convRecord?.subject || messages[0]?.subject || '',
      drafts: [],
      messages,
    };
  });
}

/**
 * Reads a cached Mail message detail from `mail_cached_messages`.
 */
export async function readMailMessageDetail(
  cache: CacheStore,
  messageId: string,
): Promise<MailMessageDetail | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return null;
  }
  const record = await readCachedMailMessage<unknown, MailMessageDetail>(cache, trimmed);
  return record?.detail ?? null;
}

/**
 * Reads cached `mail_cached_messages` rows for one thread (`idx_mail_cached_messages_thread`).
 */
export function readMailMessagesByThread<
  TSummary = MailMessageSummary | MailConversationMessage,
  TDetail = MailMessageDetail,
>(
  cache: CacheStore,
  threadId: string,
  options?: ReadMailMessagesByThreadOptions,
): Promise<MailCachedMessageRecord<TSummary, TDetail>[]> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return Promise.resolve([]);
  }
  return listCachedMailMessages<TSummary, TDetail>(cache, {
    threadId: trimmed,
    order: options?.order ?? 'asc',
    limit: options?.limit ?? DEFAULT_MAIL_THREAD_MESSAGES_LIMIT,
    offset: options?.offset,
  });
}

/**
 * Reads a validated ADR-0034 blocked safe-HTML document inside an open query
 * executor: checks `mail_cached_messages.safe_html_json` first (validating
 * `isSafeBlockedMailHtmlDocument` + matching `messageId`), then falls back to
 * exact legacy `mail:html:<userId|default>:<messageId>` `cache_values` keys
 * (re-validating `isSafeBlockedMailHtmlDocument` + matching `messageId`).
 */
export async function readMailSafeHtmlTx(
  db: SqliteQueryExecutor,
  userId: string,
  messageId: string,
): Promise<CachedSafeMailHtmlDocument | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return null;
  }

  const row = await db.getFirst<{ readonly safe_html_json: string | null }>(
    'SELECT safe_html_json FROM mail_cached_messages WHERE message_id = ?',
    [trimmed],
  );
  if (row?.safe_html_json) {
    const parsed = safeJsonParse<unknown>(row.safe_html_json);
    if (isSafeBlockedMailHtmlDocument(parsed) && parsed.messageId.trim() === trimmed) {
      return parsed;
    }
  }

  return readLegacyMailSafeHtmlTx(db, userId, trimmed);
}

/**
 * Reads a validated ADR-0034 blocked safe-HTML document from SQLite (indexed
 * `mail_cached_messages.safe_html_json` primary + exact-key legacy
 * `mail:html:<userId|default>:<messageId>` fallback).
 */
export function readMailSafeHtml(
  deps: MailReadDeps,
  messageId: string,
): Promise<CachedSafeMailHtmlDocument | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return Promise.resolve(null);
  }
  return deps.cache.withDatabase((db) => readMailSafeHtmlTx(db, deps.userId, trimmed));
}

/**
 * Creates a bound `MailReader` scoped to one `(Instance, User)` Mail store
 * instance (`ADR-0036`).
 */
export function createMailReader(ctx: MailSqliteContext): MailReader {
  const readDeps: MailReadDeps = {
    cache: ctx.core.cache,
    userId: ctx.userId,
  };

  return {
    readAccounts: () => readCachedMailAccounts(ctx.core.cache),
    writeAccounts: (items, options) => writeCachedMailAccounts(ctx, items, options),

    readFolders: () => readCachedMailFolders(ctx.core.cache),
    writeFolders: (items, options) => writeCachedMailFolders(ctx, items, options),

    readViews: () => readCachedMailViews(ctx.core.cache),
    writeViews: (items, options) => writeCachedMailViews(ctx, items, options),

    readFollowUpCounts: () => readCachedMailFollowUpCounts(ctx.core.cache),
    writeFollowUpCounts: (counts, options) => writeCachedMailFollowUpCounts(ctx, counts, options),

    readSnoozeCounts: () => readCachedMailSnoozeCounts(ctx.core.cache),
    writeSnoozeCounts: (counts, options) => writeCachedMailSnoozeCounts(ctx, counts, options),

    readVips: () => readCachedMailVips(ctx.core.cache),
    writeVips: (vips, options) => writeCachedMailVips(ctx, vips, options),

    readFollowUps: () => readCachedMailFollowUps(ctx.core.cache),
    writeFollowUps: (followUps, options) => writeCachedMailFollowUps(ctx, followUps, options),

    readDraftsView: () => readCachedMailDraftsView(ctx.core.cache),
    writeDraftsView: (page, options) => writeCachedMailDraftsView(ctx, page, options),

    readScheduled: () => readCachedMailScheduled(ctx.core.cache),
    writeScheduled: (page, options) => writeCachedMailScheduled(ctx, page, options),

    readOutbox: () => readCachedMailOutbox(ctx.core.cache),
    writeOutbox: (items, options) => writeCachedMailOutbox(ctx, items, options),

    readListPage: (options) => readMailListPage(ctx.core.cache, options),
    listCachedConversations: (options) => listCachedMailConversations(ctx.core.cache, options),
    listCachedMessages: (options) => listCachedMailMessages(ctx.core.cache, options),
    readCachedConversation: (threadId) => readCachedMailConversation(ctx.core.cache, threadId),
    readCachedMessage: (messageId) => readCachedMailMessage(ctx.core.cache, messageId),
    readConversation: (threadId) => readMailConversation(ctx.core.cache, threadId),
    readMessageDetail: (messageId) => readMailMessageDetail(ctx.core.cache, messageId),
    readMessagesByThread: (threadId, options) =>
      readMailMessagesByThread(ctx.core.cache, threadId, options),
    readSafeHtml: (messageId) => readMailSafeHtml(readDeps, messageId),
  };
}
