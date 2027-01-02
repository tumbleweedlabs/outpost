import {
  isSafeBlockedMailHtmlDocument,
  mailHtmlCacheKey,
  parseMailTimestampMs,
  type CachedSafeMailHtmlDocument,
  type MailCachedConversationInput,
  type MailCachedMessageInput,
} from '../../mail/domain';
import type { SqliteBindValue, SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import type { StoreCoreBundle } from '../core/index';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type { CacheOperationPriority, DiskFullGuard, StoreWriteSkipReason } from '../core/types';
import {
  isMailMessageFenced,
  resolveConversationFoldersWithFence,
  type MailWriteEpochTracker,
} from './mail-write-epoch';

/** Shared FIFO lane key on `StoreWriteQueue` serializing Mail entity and safe-HTML writes. */
export const MAIL_WRITE_LANE = 'mail';

/** Default bounded SQLite chunk size for Mail bulk upserts. */
export const DEFAULT_MAIL_WRITE_CHUNK_SIZE = 50;

/** Safe bind-parameter batch size for SQLite `IN (...)` queries/deletes. */
const SQL_IN_CHUNK_LIMIT = 400;

/** Lexicographic B-tree range bounds for `cache_values.key` starting with `'mail:html:'`. */
const MAIL_HTML_KEY_RANGE_START = 'mail:html:';
const MAIL_HTML_KEY_RANGE_END = 'mail:html;';

export interface MailSqliteContext {
  readonly core: StoreCoreBundle;
  readonly userId: string;
  readonly writeEpoch: MailWriteEpochTracker;
}

export interface MailWriteBaseOptions {
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly writeToken?: FenceToken;
  readonly now?: string;
}

export interface MailBatchWriteOptions extends MailWriteBaseOptions {
  readonly chunkSize?: number;
}

export interface MailUpsertResult {
  readonly ok: boolean;
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly chunksCommitted: number;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface MailUpsertMessagesResult extends MailUpsertResult {
  readonly migratedLegacyHtmlCount: number;
  readonly clearedLegacyHtmlCount: number;
}

export type SaveMailSafeHtmlRejectReason =
  | 'invalid_message_id'
  | 'load_remote_requested'
  | 'invalid_document'
  | 'message_id_mismatch'
  | 'fenced'
  | 'stale_epoch';

export interface SaveMailSafeHtmlOptions extends MailWriteBaseOptions {
  readonly loadRemoteRequested?: boolean;
  readonly threadId?: string | null;
  readonly folderId?: string | null;
  readonly accountId?: string | null;
}

export interface SaveMailSafeHtmlResult {
  readonly ok: boolean;
  readonly saved: boolean;
  readonly location: 'indexed' | 'legacy' | null;
  readonly rejectedReason: SaveMailSafeHtmlRejectReason | null;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface ReconcileMailFolderLinksOptions extends MailWriteBaseOptions {
  readonly minLatestAtMs?: number | null;
  readonly accountId?: string | null;
}

export interface ReconcileMailConversationViewLinksOptions extends MailWriteBaseOptions {
  readonly minLatestAtMs?: number | null;
}

export interface ReconcileMailMessageViewLinksOptions extends MailWriteBaseOptions {
  readonly minDateMs?: number | null;
}

export interface ReconcileMailLinksResult {
  readonly ok: boolean;
  readonly removedLinks: number;
  readonly skippedFenced: boolean;
  readonly skippedStale: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export type PruneMailBeforeOptions = Omit<MailWriteBaseOptions, 'writeToken'> &
  (
    | {
        readonly sweepOrphanLegacyHtml?: false;
        readonly sweepOrphanLegacyHtmlCutoffMs?: undefined;
      }
    | {
        /**
         * When `true` (used during `full` retention pruning), also sweeps orphaned
         * `mail:html:*` entries in `cache_values` whose `updated_at` is strictly
         * older than `sweepOrphanLegacyHtmlCutoffMs` and that have no matching row
         * in `mail_cached_messages`.
         */
        readonly sweepOrphanLegacyHtml: true;
        /**
         * Required explicit cutoff for the cross-account orphan `cache_values` sweep
         * (must be the oldest cutoff across all accounts because legacy `mail:html:*`
         * keys are not account-scoped).
         */
        readonly sweepOrphanLegacyHtmlCutoffMs: number;
      }
  );

export interface PruneMailBeforeTxResult {
  readonly deletedMessages: number;
  readonly deletedConversations: number;
  readonly deletedLegacyHtmlKeys: number;
  readonly sweptOrphanLegacyHtmlKeys: number;
}

export interface PruneMailBeforeResult extends PruneMailBeforeTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface SweepOrphanedLegacyMailHtmlResult {
  readonly ok: boolean;
  readonly sweptKeys: number;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface EvictMailOptions extends MailWriteBaseOptions {
  /**
   * When `true`, synchronously fences the evicted target ID(s) under `'mail'`
   * in `TombstoneFenceRegistry` before enqueuing the SQLite write so racing
   * fetches cannot resurrect the evicted entity.
   */
  readonly fence?: boolean;
  /** Delete matching rows in `mail_search_items` (defaults to `true` where applicable). */
  readonly clearSearch?: boolean;
  /** Delete matching rows in `recent_opened_items` (`pillar = 'mail'`, defaults to `true`). */
  readonly clearRecents?: boolean;
}

export interface EvictMailConversationsTxResult {
  readonly deletedConversations: number;
  readonly recentItemsRemoved: number;
  readonly deletedLegacyHtmlKeys: number;
  readonly affectedMessageIds: readonly string[];
}

export interface EvictMailConversationsResult extends EvictMailConversationsTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface EvictMailMessagesTxResult {
  readonly deletedMessages: number;
  readonly searchDeleted: number;
  readonly recentItemsRemoved: number;
  readonly deletedLegacyHtmlKeys: number;
}

export interface EvictMailMessagesResult extends EvictMailMessagesTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface EvictMailByThreadTxResult {
  readonly deletedConversations: number;
  readonly deletedMessages: number;
  readonly searchDeleted: number;
  readonly recentItemsRemoved: number;
  readonly deletedLegacyHtmlKeys: number;
  readonly affectedMessageIds: readonly string[];
}

export interface EvictMailByThreadResult extends EvictMailByThreadTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface EvictMailByFolderTxResult {
  readonly deletedConversations: number;
  readonly survivingConversations: number;
  readonly deletedMessages: number;
  readonly searchDeleted: number;
  readonly recentItemsRemoved: number;
  readonly deletedLegacyHtmlKeys: number;
  readonly deletedThreadIds: readonly string[];
  readonly survivingThreadIds: readonly string[];
  readonly affectedMessageIds: readonly string[];
}

export interface EvictMailByFolderResult extends EvictMailByFolderTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface EvictMailByAccountTxResult {
  readonly deletedConversations: number;
  readonly deletedMessages: number;
  readonly searchDeleted: number;
  readonly recentItemsRemoved: number;
  readonly deletedLegacyHtmlKeys: number;
  readonly affectedThreadIds: readonly string[];
  readonly affectedMessageIds: readonly string[];
}

export interface EvictMailByAccountResult extends EvictMailByAccountTxResult {
  readonly ok: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface UpsertMailConversationsTxOptions {
  readonly fences: TombstoneFenceRegistry;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writeToken: FenceToken;
  readonly cachedAt: string;
}

export interface UpsertMailConversationsTxResult {
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly committedThreadIds: readonly string[];
}

export interface UpsertMailMessagesTxOptions {
  readonly userId: string;
  readonly fences: TombstoneFenceRegistry;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writeToken: FenceToken;
  readonly cachedAt: string;
}

export interface UpsertMailMessagesTxResult {
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly migratedLegacyHtmlCount: number;
  readonly clearedLegacyHtmlCount: number;
  readonly committedMessageIds: readonly string[];
  readonly committedSafeHtmlIds: readonly string[];
}

export interface SaveMailSafeHtmlTxOptions {
  readonly userId: string;
  readonly fences: TombstoneFenceRegistry;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writeToken: FenceToken;
  readonly cachedAt: string;
  readonly threadId?: string | null;
  readonly folderId?: string | null;
  readonly accountId?: string | null;
}

export interface SaveMailSafeHtmlTxResult {
  readonly saved: boolean;
  readonly location: 'indexed' | 'legacy' | null;
  readonly rejectedReason: SaveMailSafeHtmlRejectReason | null;
}

export interface MailSqliteWriter {
  upsertConversations(
    items: readonly MailCachedConversationInput[],
    options?: MailBatchWriteOptions,
  ): Promise<MailUpsertResult>;
  upsertMessages(
    items: readonly MailCachedMessageInput[],
    options?: MailBatchWriteOptions,
  ): Promise<MailUpsertMessagesResult>;
  saveSafeHtml(
    messageId: string,
    doc: unknown,
    options?: SaveMailSafeHtmlOptions,
  ): Promise<SaveMailSafeHtmlResult>;
  reconcileFolderLinks(
    folderId: string,
    observedThreadIds: readonly string[],
    options?: ReconcileMailFolderLinksOptions,
  ): Promise<ReconcileMailLinksResult>;
  reconcileConversationViewLinks(
    viewId: string,
    observedThreadIds: readonly string[],
    options?: ReconcileMailConversationViewLinksOptions,
  ): Promise<ReconcileMailLinksResult>;
  reconcileMessageViewLinks(
    viewId: string,
    observedMessageIds: readonly string[],
    options?: ReconcileMailMessageViewLinksOptions,
  ): Promise<ReconcileMailLinksResult>;
  pruneBefore(
    accountId: string,
    cutoffMs: number,
    options?: PruneMailBeforeOptions,
  ): Promise<PruneMailBeforeResult>;
  sweepOrphanedLegacyMailHtml(
    cutoffMs: number,
    options?: Omit<MailWriteBaseOptions, 'writeToken'>,
  ): Promise<SweepOrphanedLegacyMailHtmlResult>;
  evictConversations(
    threadIds: readonly string[],
    options?: EvictMailOptions,
  ): Promise<EvictMailConversationsResult>;
  evictMessages(
    messageIds: readonly string[],
    options?: EvictMailOptions,
  ): Promise<EvictMailMessagesResult>;
  evictByThread(threadId: string, options?: EvictMailOptions): Promise<EvictMailByThreadResult>;
  evictByFolder(folderId: string, options?: EvictMailOptions): Promise<EvictMailByFolderResult>;
  evictByAccount(accountId: string, options?: EvictMailOptions): Promise<EvictMailByAccountResult>;
}

// -----------------------------------------------------------------------------
// Pure shared helpers
// -----------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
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

export function dedupeMailIds(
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

export function extractViewsFromPayload(payload: unknown): readonly string[] | undefined {
  if (!isPlainRecord(payload) || !('views' in payload)) {
    return undefined;
  }
  const raw = payload.views;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw.filter((entry): entry is string => typeof entry === 'string');
}

function normalizeChunkSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_MAIL_WRITE_CHUNK_SIZE;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeMailHtmlUserId(userId: string | null | undefined): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  return trimmed || 'default';
}

function mailFolderReconcileKey(folderId: string): string {
  return `mail:reconcile:folder:${folderId}`;
}

function mailConversationViewReconcileKey(viewId: string): string {
  return `mail:reconcile:view:conv:${viewId}`;
}

function mailMessageViewReconcileKey(viewId: string): string {
  return `mail:reconcile:view:msg:${viewId}`;
}

// -----------------------------------------------------------------------------
// Exact-key legacy `mail:html:<userId|default>:<messageId>` lifecycle helpers
// -----------------------------------------------------------------------------

/**
 * Derives the exact `cache_values` legacy safe-HTML keys for one message from
 * `userId` and `'default'`, deduplicated when `userId === 'default'` or empty.
 * User-scoped key is ordered first so reads prefer it over `'default'`.
 */
export function buildLegacyMailHtmlKeys(userId: string, messageId: string): readonly string[] {
  const cleanMessageId = messageId.trim();
  if (!cleanMessageId) {
    return [];
  }
  const cleanUserId = normalizeMailHtmlUserId(userId);
  if (cleanUserId === 'default') {
    return [mailHtmlCacheKey('default', cleanMessageId)];
  }
  return [
    mailHtmlCacheKey(cleanUserId, cleanMessageId),
    mailHtmlCacheKey('default', cleanMessageId),
  ];
}

/**
 * Derives all exact deduplicated legacy `mail:html:<userId|default>:<messageId>`
 * keys for a batch of message IDs (used with `key IN (...)`, zero `LIKE` scans).
 */
export function buildLegacyMailHtmlKeysForMessages(
  userId: string,
  messageIds: readonly string[],
): string[] {
  const cleanIds = dedupeMailIds(messageIds);
  if (cleanIds.length === 0) {
    return [];
  }
  const cleanUserId = normalizeMailHtmlUserId(userId);
  const includeUserScoped = cleanUserId !== 'default';
  const keys: string[] = [];
  for (const id of cleanIds) {
    if (includeUserScoped) {
      keys.push(mailHtmlCacheKey(cleanUserId, id));
    }
    keys.push(mailHtmlCacheKey('default', id));
  }
  return keys;
}

export interface ExtractConversationDetailMessageIdsOptions {
  /** Include only message objects whose `folder_id` equals this folder. */
  readonly onlyFolderId?: string;
  /** Exclude message objects whose non-empty `folder_id` differs from this folder. */
  readonly allowFolderIdOrEmpty?: string;
}

/**
 * Extracts all message IDs referenced inside a serialized
 * `mail_cached_conversations.detail_json` (`detail.messages`). Supports both
 * `{ id: string }` message objects and plain string IDs.
 *
 * Passing a string (or `{ onlyFolderId }`) extracts only message objects whose
 * `folder_id` equals that folder (used for surviving multi-folder threads
 * during `evictByFolder`). Passing `{ allowFolderIdOrEmpty }` keeps string IDs,
 * folderless entries, and entries in that folder while excluding messages
 * explicitly belonging to another folder.
 */
export function extractMessageIdsFromConversationDetailJson(
  detailJson: string | null | undefined,
  folderFilter?: string | ExtractConversationDetailMessageIdsOptions,
): string[] {
  const parsed = safeJsonParse<unknown>(detailJson);
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.messages)) {
    return [];
  }
  const onlyFolder =
    typeof folderFilter === 'string'
      ? folderFilter.trim() || null
      : folderFilter?.onlyFolderId?.trim() || null;
  const allowFolderOrEmpty =
    typeof folderFilter === 'string' ? null : folderFilter?.allowFolderIdOrEmpty?.trim() || null;
  const ids: string[] = [];
  for (const entry of parsed.messages) {
    if (typeof entry === 'string') {
      if (!onlyFolder) {
        const trimmed = entry.trim();
        if (trimmed) {
          ids.push(trimmed);
        }
      }
      continue;
    }
    if (isPlainRecord(entry) && typeof entry.id === 'string') {
      const entryFolder = typeof entry.folder_id === 'string' ? entry.folder_id.trim() : '';
      if (onlyFolder && entryFolder !== onlyFolder) {
        continue;
      }
      if (allowFolderOrEmpty && entryFolder.length > 0 && entryFolder !== allowFolderOrEmpty) {
        continue;
      }
      const trimmed = entry.id.trim();
      if (trimmed) {
        ids.push(trimmed);
      }
    }
  }
  return dedupeMailIds(ids);
}

/**
 * Extracts `summary.latest_message_id` from `mail_cached_conversations.summary_json`
 * when present so legacy safe-HTML cleanup covers summary-only conversations too.
 */
export function extractLatestMessageIdFromSummaryJson(
  summaryJson: string | null | undefined,
): string | null {
  const parsed = safeJsonParse<unknown>(summaryJson);
  if (!isPlainRecord(parsed) || typeof parsed.latest_message_id !== 'string') {
    return null;
  }
  const trimmed = parsed.latest_message_id.trim();
  return trimmed || null;
}

function parseValidatedLegacySafeHtml(
  rawJson: string | null | undefined,
  expectedMessageId: string,
): CachedSafeMailHtmlDocument | null {
  const parsed = safeJsonParse<unknown>(rawJson);
  if (isSafeBlockedMailHtmlDocument(parsed) && parsed.messageId.trim() === expectedMessageId) {
    return parsed;
  }
  if (isPlainRecord(parsed) && 'data' in parsed) {
    const unwrapped = parsed.data;
    if (
      isSafeBlockedMailHtmlDocument(unwrapped) &&
      unwrapped.messageId.trim() === expectedMessageId
    ) {
      return unwrapped;
    }
  }
  return null;
}

/**
 * Reads a validated ADR-0034 blocked safe-HTML document from the exact legacy
 * `cache_values` keys (`mail:html:<userId>:<messageId>`, then
 * `mail:html:default:<messageId>`) using `key IN (...)`.
 */
export async function readLegacyMailSafeHtmlTx(
  db: SqliteQueryExecutor,
  userId: string,
  messageId: string,
): Promise<CachedSafeMailHtmlDocument | null> {
  const cleanMessageId = messageId.trim();
  if (!cleanMessageId) {
    return null;
  }
  const keys = buildLegacyMailHtmlKeys(userId, cleanMessageId);
  if (keys.length === 0) {
    return null;
  }
  const placeholders = keys.map(() => '?').join(', ');
  const rows = await db.getAll<{ readonly key: string; readonly value_json: string }>(
    `SELECT key, value_json FROM cache_values WHERE key IN (${placeholders})`,
    keys as SqliteBindValue[],
  );
  if (rows.length === 0) {
    return null;
  }
  const byKey = new Map<string, string>();
  for (const row of rows) {
    byKey.set(row.key, row.value_json);
  }
  for (const key of keys) {
    const raw = byKey.get(key);
    if (raw === undefined) {
      continue;
    }
    const validated = parseValidatedLegacySafeHtml(raw, cleanMessageId);
    if (validated) {
      return validated;
    }
  }
  return null;
}

/**
 * Deletes exact legacy `mail:html:<userId|default>:<messageId>` rows from
 * `cache_values` via chunked `WHERE key IN (...)` (zero `LIKE` scans).
 */
export async function deleteLegacyMailHtmlKeysTx(
  tx: SqliteTransaction,
  userId: string,
  messageIds: readonly string[],
): Promise<number> {
  const keys = buildLegacyMailHtmlKeysForMessages(userId, messageIds);
  if (keys.length === 0) {
    return 0;
  }
  let deleted = 0;
  for (let offset = 0; offset < keys.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = keys.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await tx.run(
      `DELETE FROM cache_values WHERE key IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    deleted += res.changes;
  }
  return deleted;
}

function extractMessageIdFromLegacyHtmlKey(key: string, userId: string): string {
  const cleanUserId = normalizeMailHtmlUserId(userId);
  const userPrefix = `${MAIL_HTML_KEY_RANGE_START}${cleanUserId}:`;
  if (key.startsWith(userPrefix)) {
    return key.slice(userPrefix.length).trim();
  }
  const defaultPrefix = `${MAIL_HTML_KEY_RANGE_START}default:`;
  if (key.startsWith(defaultPrefix)) {
    return key.slice(defaultPrefix.length).trim();
  }
  if (!key.startsWith(MAIL_HTML_KEY_RANGE_START)) {
    return '';
  }
  const remainder = key.slice(MAIL_HTML_KEY_RANGE_START.length);
  const sep = remainder.indexOf(':');
  if (sep < 0) {
    return '';
  }
  return remainder.slice(sep + 1).trim();
}

/**
 * Sweeps orphaned legacy `mail:html:*` entries in `cache_values` whose
 * `updated_at` timestamp is strictly older than `cutoffMs` (`> 0 && < cutoff`)
 * and that have no matching row in `mail_cached_messages`.
 *
 * Uses a B-tree primary-key range seek (`key >= 'mail:html:' AND key < 'mail:html;'`)
 * with zero `LIKE` table scans.
 */
export async function sweepOrphanedLegacyMailHtmlTx(
  tx: SqliteTransaction,
  userId: string,
  cutoffMs: number,
): Promise<number> {
  if (!Number.isFinite(cutoffMs)) {
    return 0;
  }
  const cutoff = Math.floor(cutoffMs);
  const rows = await tx.getAll<{ readonly key: string; readonly updated_at: string }>(
    `SELECT key, updated_at
     FROM cache_values
     WHERE key >= ? AND key < ?`,
    [MAIL_HTML_KEY_RANGE_START, MAIL_HTML_KEY_RANGE_END],
  );
  if (rows.length === 0) {
    return 0;
  }

  const expiredCandidates: { readonly key: string; readonly messageId: string }[] = [];
  for (const row of rows) {
    const updatedMs = parseMailTimestampMs(row.updated_at);
    if (updatedMs <= 0 || updatedMs >= cutoff) {
      continue;
    }
    const messageId = extractMessageIdFromLegacyHtmlKey(row.key, userId);
    if (!messageId) {
      continue;
    }
    expiredCandidates.push({ key: row.key, messageId });
  }
  if (expiredCandidates.length === 0) {
    return 0;
  }

  const candidateMessageIds = dedupeMailIds(expiredCandidates.map((c) => c.messageId));
  const indexedMessageIds = new Set<string>();
  for (let offset = 0; offset < candidateMessageIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = candidateMessageIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const found = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_cached_messages WHERE message_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of found) {
      indexedMessageIds.add(row.message_id);
    }
  }

  const keysToDelete = expiredCandidates
    .filter((c) => !indexedMessageIds.has(c.messageId))
    .map((c) => c.key);
  if (keysToDelete.length === 0) {
    return 0;
  }

  let deleted = 0;
  for (let offset = 0; offset < keysToDelete.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = keysToDelete.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await tx.run(
      `DELETE FROM cache_values WHERE key IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    deleted += res.changes;
  }
  return deleted;
}

async function deleteRecentMailItemsTx(
  tx: SqliteTransaction,
  itemIds: readonly string[],
): Promise<number> {
  const ids = dedupeMailIds(itemIds);
  if (ids.length === 0) {
    return 0;
  }
  let deleted = 0;
  for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'mail' AND item_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    deleted += res.changes;
  }
  return deleted;
}

// -----------------------------------------------------------------------------
// Inline-`tx` Mail bulk-table write, reconcile, prune & evict primitives
// -----------------------------------------------------------------------------

/**
 * Upserts a batch of Mail conversations inside an active SQLite transaction
 * with parent-aware `'mail'` tombstone fencing (all three multi-folder survival
 * rules), write-order epoch protection, partial-update preservation,
 * `mergeFolderIds`, view link extraction priority (`viewIds` > `detail.views` >
 * `summary.views`), `mergeViewIds` / authoritative clear, and join-table
 * timestamp synchronization.
 */
export async function upsertMailConversationsTx(
  tx: SqliteTransaction,
  items: readonly MailCachedConversationInput[],
  options: UpsertMailConversationsTxOptions,
): Promise<UpsertMailConversationsTxResult> {
  const { fences, writeEpoch, writeToken, cachedAt } = options;
  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  const committedThreadIds: string[] = [];

  for (const item of items) {
    const threadId = item.threadId.trim();
    const accountId = item.accountId.trim();
    if (!threadId || !accountId) {
      continue;
    }

    const rawPrimaryFolderId = (item.primaryFolderId ?? '').trim();
    const needsExistingFolderLookup = item.folderIds !== undefined || rawPrimaryFolderId.length > 0;
    let existingPrimaryFolderId: string | null = null;
    let existingFolderIds: string[] = [];

    if (needsExistingFolderLookup) {
      const existingRow = await tx.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
      }>(
        'SELECT primary_folder_id, folder_ids_json FROM mail_cached_conversations WHERE thread_id = ?',
        [threadId],
      );
      if (existingRow) {
        existingPrimaryFolderId = existingRow.primary_folder_id;
        existingFolderIds = parseJsonStringArray(existingRow.folder_ids_json);
      }
    }

    const fenceDecision = resolveConversationFoldersWithFence(
      fences,
      {
        threadId,
        accountId,
        primaryFolderId: rawPrimaryFolderId,
        folderIds: item.folderIds,
        mergeFolderIds: item.mergeFolderIds,
        existingPrimaryFolderId,
        existingFolderIds,
      },
      writeToken,
    );

    if (!fenceDecision.keep) {
      skippedFencedCount += 1;
      continue;
    }

    if (
      writeEpoch.isThreadStale(threadId, writeToken) ||
      writeEpoch.isAccountStale(accountId, writeToken)
    ) {
      skippedStaleCount += 1;
      continue;
    }

    const { hasFolderUpdate, forcePrimaryFolderUpdate, primaryFolderId, folderIds } = fenceDecision;

    const latestAt = (item.latestAt ?? '').trim();
    const latestAtMs =
      item.latestAtMs !== undefined && Number.isFinite(item.latestAtMs)
        ? Math.floor(item.latestAtMs)
        : parseMailTimestampMs(latestAt);
    const summaryJson = item.summary !== undefined ? JSON.stringify(item.summary) : null;
    const detailJson = item.detail !== undefined ? JSON.stringify(item.detail) : null;

    const hasIsRead = item.isRead !== undefined;
    const hasIsFlagged = item.isFlagged !== undefined;

    await tx.run(
      `INSERT INTO mail_cached_conversations (
        thread_id,
        account_id,
        primary_folder_id,
        folder_ids_json,
        subject,
        latest_at,
        latest_at_ms,
        is_read,
        is_flagged,
        summary_json,
        detail_json,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        account_id = excluded.account_id,
        primary_folder_id = CASE
          WHEN ? = 1 THEN excluded.primary_folder_id
          WHEN excluded.primary_folder_id <> '' THEN excluded.primary_folder_id
          ELSE mail_cached_conversations.primary_folder_id
        END,
        folder_ids_json = CASE
          WHEN ? = 1 THEN excluded.folder_ids_json
          ELSE mail_cached_conversations.folder_ids_json
        END,
        subject = CASE
          WHEN excluded.subject <> '' THEN excluded.subject
          ELSE mail_cached_conversations.subject
        END,
        latest_at = CASE
          WHEN excluded.latest_at <> '' THEN excluded.latest_at
          ELSE mail_cached_conversations.latest_at
        END,
        latest_at_ms = CASE
          WHEN excluded.latest_at_ms > 0 THEN excluded.latest_at_ms
          ELSE mail_cached_conversations.latest_at_ms
        END,
        is_read = CASE
          WHEN ? = 1 THEN excluded.is_read
          ELSE mail_cached_conversations.is_read
        END,
        is_flagged = CASE
          WHEN ? = 1 THEN excluded.is_flagged
          ELSE mail_cached_conversations.is_flagged
        END,
        summary_json = COALESCE(excluded.summary_json, mail_cached_conversations.summary_json),
        detail_json = COALESCE(excluded.detail_json, mail_cached_conversations.detail_json),
        cached_at = excluded.cached_at`,
      [
        threadId,
        accountId,
        primaryFolderId,
        JSON.stringify(folderIds),
        (item.subject ?? '').trim(),
        latestAt,
        latestAtMs,
        item.isRead ? 1 : 0,
        item.isFlagged ? 1 : 0,
        summaryJson,
        detailJson,
        cachedAt,
        forcePrimaryFolderUpdate ? 1 : 0,
        hasFolderUpdate ? 1 : 0,
        hasIsRead ? 1 : 0,
        hasIsFlagged ? 1 : 0,
      ],
    );

    const explicitViewIds = item.viewIds;
    const payloadDetailViews =
      explicitViewIds === undefined ? extractViewsFromPayload(item.detail) : undefined;
    const payloadSummaryViews =
      explicitViewIds === undefined && payloadDetailViews === undefined
        ? extractViewsFromPayload(item.summary)
        : undefined;
    const resolvedViewIds =
      explicitViewIds !== undefined
        ? dedupeMailIds(explicitViewIds)
        : payloadDetailViews !== undefined
          ? dedupeMailIds(payloadDetailViews)
          : payloadSummaryViews !== undefined
            ? dedupeMailIds(payloadSummaryViews)
            : undefined;
    const shouldMergeViews = explicitViewIds !== undefined ? Boolean(item.mergeViewIds) : false;

    let effectiveRow:
      | {
          readonly account_id: string;
          readonly latest_at_ms: number;
        }
      | null
      | undefined;
    if (hasFolderUpdate || resolvedViewIds !== undefined) {
      effectiveRow = await tx.getFirst<{
        readonly account_id: string;
        readonly latest_at_ms: number;
      }>('SELECT account_id, latest_at_ms FROM mail_cached_conversations WHERE thread_id = ?', [
        threadId,
      ]);
    }
    const effectiveAccountId = effectiveRow?.account_id ?? accountId;
    const effectiveLatestMs = Number(effectiveRow?.latest_at_ms ?? latestAtMs);

    if (hasFolderUpdate) {
      await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [threadId]);
      for (const folderId of folderIds) {
        await tx.run(
          `INSERT INTO mail_cached_conversation_folders (
            thread_id,
            folder_id,
            account_id,
            latest_at_ms
          ) VALUES (?, ?, ?, ?)
          ON CONFLICT(thread_id, folder_id) DO UPDATE SET
            account_id = excluded.account_id,
            latest_at_ms = excluded.latest_at_ms`,
          [threadId, folderId, effectiveAccountId, effectiveLatestMs],
        );
      }
    } else if (latestAtMs > 0) {
      await tx.run(
        `UPDATE mail_cached_conversation_folders
         SET account_id = ?, latest_at_ms = ?
         WHERE thread_id = ?`,
        [accountId, latestAtMs, threadId],
      );
    }

    if (resolvedViewIds !== undefined) {
      if (!shouldMergeViews) {
        await tx.run('DELETE FROM mail_cached_conversation_views WHERE thread_id = ?', [threadId]);
      } else {
        await tx.run(
          `UPDATE mail_cached_conversation_views
           SET account_id = ?, latest_at_ms = ?
           WHERE thread_id = ?`,
          [effectiveAccountId, effectiveLatestMs, threadId],
        );
      }
      for (const viewId of resolvedViewIds) {
        await tx.run(
          `INSERT INTO mail_cached_conversation_views (
            view_id,
            thread_id,
            account_id,
            latest_at_ms
          ) VALUES (?, ?, ?, ?)
          ON CONFLICT(view_id, thread_id) DO UPDATE SET
            account_id = excluded.account_id,
            latest_at_ms = excluded.latest_at_ms`,
          [viewId, threadId, effectiveAccountId, effectiveLatestMs],
        );
      }
    } else if (latestAtMs > 0) {
      await tx.run(
        `UPDATE mail_cached_conversation_views
         SET account_id = ?, latest_at_ms = ?
         WHERE thread_id = ?`,
        [accountId, latestAtMs, threadId],
      );
    }

    writtenCount += 1;
    committedThreadIds.push(threadId);
  }

  return {
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
    committedThreadIds,
  };
}

/**
 * Upserts a batch of Mail messages inside an active SQLite transaction with
 * parent-aware `'mail'` tombstone fencing, write-order epoch protection,
 * partial-update preservation, ADR-0034 safe-HTML guard enforcement,
 * auto-migration of exact legacy `mail:html:<userId|default>:<messageId>`
 * copies when `safeHtml === undefined` and `safe_html_json IS NULL`, explicit
 * `safeHtml: null` clearing of both indexed and legacy keys, and view links.
 */
export async function upsertMailMessagesTx(
  tx: SqliteTransaction,
  items: readonly MailCachedMessageInput[],
  options: UpsertMailMessagesTxOptions,
): Promise<UpsertMailMessagesTxResult> {
  const { userId, fences, writeEpoch, writeToken, cachedAt } = options;
  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  let migratedLegacyHtmlCount = 0;
  let clearedLegacyHtmlCount = 0;
  const committedMessageIds: string[] = [];
  const committedSafeHtmlIds: string[] = [];

  for (const item of items) {
    const messageId = item.messageId.trim();
    const threadId = item.threadId.trim();
    const accountId = item.accountId.trim();
    const folderId = item.folderId.trim();
    if (!messageId || !threadId || !accountId || !folderId) {
      continue;
    }

    if (isMailMessageFenced(fences, { messageId, threadId, accountId, folderId }, writeToken)) {
      skippedFencedCount += 1;
      continue;
    }

    if (
      writeEpoch.isMessageStale(messageId, writeToken) ||
      writeEpoch.isFolderStale(folderId, writeToken) ||
      writeEpoch.isAccountStale(accountId, writeToken)
    ) {
      skippedStaleCount += 1;
      continue;
    }

    const dateIso = (item.dateIso ?? '').trim();
    const dateMs =
      item.dateMs !== undefined && Number.isFinite(item.dateMs)
        ? Math.floor(item.dateMs)
        : parseMailTimestampMs(dateIso);
    const summaryJson = item.summary !== undefined ? JSON.stringify(item.summary) : null;
    const detailJson = item.detail !== undefined ? JSON.stringify(item.detail) : null;
    const hasIsRead = item.isRead !== undefined;
    const hasIsFlagged = item.isFlagged !== undefined;

    let clearSafeHtml = false;
    let safeHtmlJson: string | null = null;
    let shouldDeleteLegacyKeys = false;
    let recordSafeHtmlEpoch = false;

    const safeHtmlStale = writeEpoch.isSafeHtmlStale(messageId, writeToken);

    if (item.safeHtml === null) {
      if (!safeHtmlStale) {
        clearSafeHtml = true;
        shouldDeleteLegacyKeys = true;
        recordSafeHtmlEpoch = true;
      }
    } else if (item.safeHtml !== undefined) {
      if (
        !safeHtmlStale &&
        isSafeBlockedMailHtmlDocument(item.safeHtml) &&
        item.safeHtml.messageId.trim() === messageId
      ) {
        safeHtmlJson = JSON.stringify(item.safeHtml);
        shouldDeleteLegacyKeys = true;
        recordSafeHtmlEpoch = true;
      }
    } else {
      // `safeHtml === undefined`: check whether `safe_html_json` is currently NULL
      // (or row does not exist yet) and auto-migrate any valid legacy `mail:html:*` copy.
      const existingHtmlRow = await tx.getFirst<{ readonly safe_html_json: string | null }>(
        'SELECT safe_html_json FROM mail_cached_messages WHERE message_id = ?',
        [messageId],
      );
      if (!existingHtmlRow || existingHtmlRow.safe_html_json === null) {
        const legacyDoc = await readLegacyMailSafeHtmlTx(tx, userId, messageId);
        if (legacyDoc) {
          safeHtmlJson = JSON.stringify(legacyDoc);
          shouldDeleteLegacyKeys = true;
          migratedLegacyHtmlCount += 1;
        }
      }
    }

    await tx.run(
      `INSERT INTO mail_cached_messages (
        message_id,
        thread_id,
        account_id,
        folder_id,
        date_iso,
        date_ms,
        is_read,
        is_flagged,
        summary_json,
        detail_json,
        safe_html_json,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        account_id = excluded.account_id,
        folder_id = excluded.folder_id,
        date_iso = CASE
          WHEN excluded.date_iso <> '' THEN excluded.date_iso
          ELSE mail_cached_messages.date_iso
        END,
        date_ms = CASE
          WHEN excluded.date_ms > 0 THEN excluded.date_ms
          ELSE mail_cached_messages.date_ms
        END,
        is_read = CASE
          WHEN ? = 1 THEN excluded.is_read
          ELSE mail_cached_messages.is_read
        END,
        is_flagged = CASE
          WHEN ? = 1 THEN excluded.is_flagged
          ELSE mail_cached_messages.is_flagged
        END,
        summary_json = COALESCE(excluded.summary_json, mail_cached_messages.summary_json),
        detail_json = COALESCE(excluded.detail_json, mail_cached_messages.detail_json),
        safe_html_json = CASE
          WHEN ? = 1 THEN NULL
          ELSE COALESCE(excluded.safe_html_json, mail_cached_messages.safe_html_json)
        END,
        cached_at = excluded.cached_at`,
      [
        messageId,
        threadId,
        accountId,
        folderId,
        dateIso,
        dateMs,
        item.isRead ? 1 : 0,
        item.isFlagged ? 1 : 0,
        summaryJson,
        detailJson,
        safeHtmlJson,
        cachedAt,
        hasIsRead ? 1 : 0,
        hasIsFlagged ? 1 : 0,
        clearSafeHtml ? 1 : 0,
      ],
    );

    if (shouldDeleteLegacyKeys) {
      const removed = await deleteLegacyMailHtmlKeysTx(tx, userId, [messageId]);
      if (clearSafeHtml) {
        clearedLegacyHtmlCount += removed;
      }
    }

    const explicitViewIds = item.viewIds;
    const payloadDetailViews =
      explicitViewIds === undefined ? extractViewsFromPayload(item.detail) : undefined;
    const payloadSummaryViews =
      explicitViewIds === undefined && payloadDetailViews === undefined
        ? extractViewsFromPayload(item.summary)
        : undefined;
    const resolvedViewIds =
      explicitViewIds !== undefined
        ? dedupeMailIds(explicitViewIds)
        : payloadDetailViews !== undefined
          ? dedupeMailIds(payloadDetailViews)
          : payloadSummaryViews !== undefined
            ? dedupeMailIds(payloadSummaryViews)
            : undefined;
    const shouldMergeViews = explicitViewIds !== undefined ? Boolean(item.mergeViewIds) : false;

    if (resolvedViewIds !== undefined) {
      const effectiveRow = await tx.getFirst<{
        readonly thread_id: string;
        readonly account_id: string;
        readonly date_ms: number;
      }>('SELECT thread_id, account_id, date_ms FROM mail_cached_messages WHERE message_id = ?', [
        messageId,
      ]);
      const effectiveThreadId = effectiveRow?.thread_id ?? threadId;
      const effectiveAccountId = effectiveRow?.account_id ?? accountId;
      const effectiveDateMs = Number(effectiveRow?.date_ms ?? dateMs);
      if (!shouldMergeViews) {
        await tx.run('DELETE FROM mail_cached_message_views WHERE message_id = ?', [messageId]);
      } else {
        await tx.run(
          `UPDATE mail_cached_message_views
           SET thread_id = ?, account_id = ?, date_ms = ?
           WHERE message_id = ?`,
          [effectiveThreadId, effectiveAccountId, effectiveDateMs, messageId],
        );
      }
      for (const viewId of resolvedViewIds) {
        await tx.run(
          `INSERT INTO mail_cached_message_views (
            view_id,
            message_id,
            thread_id,
            account_id,
            date_ms
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(view_id, message_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            account_id = excluded.account_id,
            date_ms = excluded.date_ms`,
          [viewId, messageId, effectiveThreadId, effectiveAccountId, effectiveDateMs],
        );
      }
    } else if (dateMs > 0) {
      await tx.run(
        `UPDATE mail_cached_message_views
         SET thread_id = ?, account_id = ?, date_ms = ?
         WHERE message_id = ?`,
        [threadId, accountId, dateMs, messageId],
      );
    }

    writtenCount += 1;
    committedMessageIds.push(messageId);
    if (recordSafeHtmlEpoch) {
      committedSafeHtmlIds.push(messageId);
    }
  }

  return {
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
    migratedLegacyHtmlCount,
    clearedLegacyHtmlCount,
    committedMessageIds,
    committedSafeHtmlIds,
  };
}

/**
 * Persists a validated ADR-0034 blocked safe-HTML document inside an active
 * SQLite transaction. Updates `mail_cached_messages.safe_html_json` and deletes
 * both legacy keys when an indexed row exists; otherwise writes to exact
 * `mail:html:<userId>:<messageId>` (cleaning any stale `'default'` duplicate).
 */
export async function saveMailSafeHtmlTx(
  tx: SqliteTransaction,
  messageId: string,
  doc: CachedSafeMailHtmlDocument,
  options: SaveMailSafeHtmlTxOptions,
): Promise<SaveMailSafeHtmlTxResult> {
  const { userId, fences, writeEpoch, writeToken, cachedAt } = options;
  const trimmed = messageId.trim();
  if (!trimmed) {
    return { saved: false, location: null, rejectedReason: 'invalid_message_id' };
  }
  if (!isSafeBlockedMailHtmlDocument(doc)) {
    return { saved: false, location: null, rejectedReason: 'invalid_document' };
  }
  if (doc.messageId.trim() !== trimmed) {
    return { saved: false, location: null, rejectedReason: 'message_id_mismatch' };
  }

  const existingMsg = await tx.getFirst<{
    readonly thread_id: string;
    readonly account_id: string;
    readonly folder_id: string;
  }>('SELECT thread_id, account_id, folder_id FROM mail_cached_messages WHERE message_id = ?', [
    trimmed,
  ]);

  let searchRow:
    | {
        readonly thread_id: string;
        readonly account_id: string;
        readonly folder_id: string;
      }
    | null
    | undefined;
  if (!existingMsg && (!options.threadId || !options.accountId || !options.folderId)) {
    searchRow = await tx.getFirst<{
      readonly thread_id: string;
      readonly account_id: string;
      readonly folder_id: string;
    }>('SELECT thread_id, account_id, folder_id FROM mail_search_items WHERE message_id = ?', [
      trimmed,
    ]);
  }

  const resolvedThreadId =
    options.threadId?.trim() || existingMsg?.thread_id || searchRow?.thread_id || null;
  const resolvedAccountId =
    options.accountId?.trim() || existingMsg?.account_id || searchRow?.account_id || null;
  const resolvedFolderId =
    options.folderId?.trim() || existingMsg?.folder_id || searchRow?.folder_id || null;
  const extraFolderIds = [existingMsg?.folder_id, searchRow?.folder_id].filter((f): f is string =>
    Boolean(f && f !== resolvedFolderId),
  );

  if (
    isMailMessageFenced(
      fences,
      {
        messageId: trimmed,
        threadId: resolvedThreadId,
        accountId: resolvedAccountId,
        folderId: resolvedFolderId,
        extraFolderIds,
      },
      writeToken,
    )
  ) {
    return { saved: false, location: null, rejectedReason: 'fenced' };
  }

  const folderStale =
    (resolvedFolderId !== null && writeEpoch.isFolderStale(resolvedFolderId, writeToken)) ||
    extraFolderIds.some((folderId) => writeEpoch.isFolderStale(folderId, writeToken));

  if (
    writeEpoch.isSafeHtmlStale(trimmed, writeToken) ||
    folderStale ||
    (resolvedAccountId && writeEpoch.isAccountStale(resolvedAccountId, writeToken))
  ) {
    return { saved: false, location: null, rejectedReason: 'stale_epoch' };
  }

  const payload = JSON.stringify(doc);

  if (existingMsg) {
    await tx.run(
      `UPDATE mail_cached_messages
       SET safe_html_json = ?, cached_at = ?
       WHERE message_id = ?`,
      [payload, cachedAt, trimmed],
    );
    await deleteLegacyMailHtmlKeysTx(tx, userId, [trimmed]);
    return { saved: true, location: 'indexed', rejectedReason: null };
  }

  const effectiveUserId = normalizeMailHtmlUserId(userId);
  const targetKey = mailHtmlCacheKey(effectiveUserId, trimmed);
  await tx.run(
    `INSERT INTO cache_values (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
    [targetKey, payload, cachedAt],
  );
  if (effectiveUserId !== 'default') {
    await tx.run('DELETE FROM cache_values WHERE key = ?', [mailHtmlCacheKey('default', trimmed)]);
  }
  return { saved: true, location: 'legacy', rejectedReason: null };
}

/**
 * Reconciles `mail_cached_conversation_folders` for `folderId` using the
 * inclusive `>=` boundary (`latest_at_ms >= minLatestAtMs`, or all links when
 * `minLatestAtMs` is null/omitted). Never deletes the `mail_cached_conversations`
 * row itself — clears `primary_folder_id = ''` and `folder_ids_json = '[]'`
 * when zero folders remain.
 */
export async function reconcileMailFolderLinksTx(
  tx: SqliteTransaction,
  folderId: string,
  observedThreadIds: readonly string[],
  options?: {
    readonly minLatestAtMs?: number | null;
    readonly writeEpoch?: MailWriteEpochTracker;
    readonly writeToken?: FenceToken;
  },
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  const keepSet = new Set(dedupeMailIds(observedThreadIds));
  const minMs =
    options?.minLatestAtMs !== undefined &&
    options.minLatestAtMs !== null &&
    Number.isFinite(options.minLatestAtMs)
      ? Math.floor(options.minLatestAtMs)
      : null;

  const existingRows =
    minMs !== null
      ? await tx.getAll<{ readonly thread_id: string }>(
          `SELECT thread_id FROM mail_cached_conversation_folders
           WHERE folder_id = ? AND latest_at_ms >= ?`,
          [trimmed, minMs],
        )
      : await tx.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?',
          [trimmed],
        );

  const staleThreadIds = existingRows
    .map((row) => row.thread_id)
    .filter((id) => {
      if (keepSet.has(id)) {
        return false;
      }
      if (
        options?.writeEpoch &&
        options.writeToken !== undefined &&
        options.writeEpoch.isThreadStale(id, options.writeToken)
      ) {
        return false;
      }
      return true;
    });
  if (staleThreadIds.length === 0) {
    return 0;
  }

  for (const threadId of staleThreadIds) {
    await tx.run(
      'DELETE FROM mail_cached_conversation_folders WHERE thread_id = ? AND folder_id = ?',
      [threadId, trimmed],
    );
    const remaining = await tx.getAll<{ readonly folder_id: string }>(
      'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ? ORDER BY folder_id ASC',
      [threadId],
    );
    if (remaining.length === 0) {
      await tx.run(
        `UPDATE mail_cached_conversations
         SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN '' ELSE primary_folder_id END,
             folder_ids_json = '[]'
         WHERE thread_id = ?`,
        [trimmed, threadId],
      );
    } else {
      const remainingIds = remaining.map((r) => r.folder_id);
      await tx.run(
        `UPDATE mail_cached_conversations
         SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN ? ELSE primary_folder_id END,
             folder_ids_json = ?
         WHERE thread_id = ?`,
        [trimmed, remainingIds[0] ?? '', JSON.stringify(remainingIds), threadId],
      );
    }
  }

  return staleThreadIds.length;
}

/**
 * Reconciles `mail_cached_conversation_views` for `viewId` using the strict `>`
 * boundary (`latest_at_ms > minLatestAtMs`, or all links when `minLatestAtMs`
 * is null/omitted). Never deletes the `mail_cached_conversations` row itself.
 */
export async function reconcileMailConversationViewLinksTx(
  tx: SqliteTransaction,
  viewId: string,
  observedThreadIds: readonly string[],
  options?: {
    readonly minLatestAtMs?: number | null;
    readonly writeEpoch?: MailWriteEpochTracker;
    readonly writeToken?: FenceToken;
  },
): Promise<number> {
  const trimmed = viewId.trim();
  if (!trimmed) {
    return 0;
  }
  const keepSet = new Set(dedupeMailIds(observedThreadIds));
  const minMs =
    options?.minLatestAtMs !== undefined &&
    options.minLatestAtMs !== null &&
    Number.isFinite(options.minLatestAtMs)
      ? Math.floor(options.minLatestAtMs)
      : null;

  const existingRows =
    minMs !== null
      ? await tx.getAll<{ readonly thread_id: string }>(
          `SELECT thread_id FROM mail_cached_conversation_views
           WHERE view_id = ? AND latest_at_ms > ?`,
          [trimmed, minMs],
        )
      : await tx.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversation_views WHERE view_id = ?',
          [trimmed],
        );

  const staleThreadIds = existingRows
    .map((row) => row.thread_id)
    .filter((id) => {
      if (keepSet.has(id)) {
        return false;
      }
      if (
        options?.writeEpoch &&
        options.writeToken !== undefined &&
        options.writeEpoch.isThreadStale(id, options.writeToken)
      ) {
        return false;
      }
      return true;
    });
  if (staleThreadIds.length === 0) {
    return 0;
  }

  for (const threadId of staleThreadIds) {
    await tx.run('DELETE FROM mail_cached_conversation_views WHERE view_id = ? AND thread_id = ?', [
      trimmed,
      threadId,
    ]);
  }
  return staleThreadIds.length;
}

/**
 * Reconciles `mail_cached_message_views` for `viewId` using the strict `>`
 * boundary (`date_ms > minDateMs`, or all links when `minDateMs` is null/omitted).
 * Never deletes the `mail_cached_messages` row itself.
 */
export async function reconcileMailMessageViewLinksTx(
  tx: SqliteTransaction,
  viewId: string,
  observedMessageIds: readonly string[],
  options?: {
    readonly minDateMs?: number | null;
    readonly writeEpoch?: MailWriteEpochTracker;
    readonly writeToken?: FenceToken;
  },
): Promise<number> {
  const trimmed = viewId.trim();
  if (!trimmed) {
    return 0;
  }
  const keepSet = new Set(dedupeMailIds(observedMessageIds));
  const minMs =
    options?.minDateMs !== undefined &&
    options.minDateMs !== null &&
    Number.isFinite(options.minDateMs)
      ? Math.floor(options.minDateMs)
      : null;

  const existingRows =
    minMs !== null
      ? await tx.getAll<{ readonly message_id: string }>(
          `SELECT message_id FROM mail_cached_message_views
           WHERE view_id = ? AND date_ms > ?`,
          [trimmed, minMs],
        )
      : await tx.getAll<{ readonly message_id: string }>(
          'SELECT message_id FROM mail_cached_message_views WHERE view_id = ?',
          [trimmed],
        );

  const staleMessageIds = existingRows
    .map((row) => row.message_id)
    .filter((id) => {
      if (keepSet.has(id)) {
        return false;
      }
      if (
        options?.writeEpoch &&
        options.writeToken !== undefined &&
        options.writeEpoch.isMessageStale(id, options.writeToken)
      ) {
        return false;
      }
      return true;
    });
  if (staleMessageIds.length === 0) {
    return 0;
  }

  for (const messageId of staleMessageIds) {
    await tx.run('DELETE FROM mail_cached_message_views WHERE view_id = ? AND message_id = ?', [
      trimmed,
      messageId,
    ]);
  }
  return staleMessageIds.length;
}

/**
 * Prunes cached Mail messages & conversations for `accountId` strictly matching
 * `date_ms > 0 AND date_ms < cutoff` / `latest_at_ms > 0 AND latest_at_ms < cutoff`
 * (preserving `0`-timestamp rows) across all five Mail bulk/view/folder tables
 * plus exact legacy `mail:html:*` keys, and optionally sweeps orphaned legacy
 * `mail:html:*` rows via `cache_values.updated_at`. Never fences pruned IDs.
 */
export async function pruneMailBeforeTx(
  tx: SqliteTransaction,
  userId: string,
  accountId: string,
  cutoffMs: number,
  options?: {
    readonly sweepOrphanLegacyHtml?: boolean;
    readonly sweepOrphanLegacyHtmlCutoffMs?: number;
  },
): Promise<PruneMailBeforeTxResult> {
  const trimmed = accountId.trim();
  if (!trimmed || !Number.isFinite(cutoffMs)) {
    return {
      deletedMessages: 0,
      deletedConversations: 0,
      deletedLegacyHtmlKeys: 0,
      sweptOrphanLegacyHtmlKeys: 0,
    };
  }
  const cutoff = Math.floor(cutoffMs);

  // Collect affected message IDs across mail_cached_messages, mail_cached_conversations
  // (`detail.messages` & `summary.latest_message_id`), and mail_search_items for pruned threads.
  const prunedMessageRows = await tx.getAll<{ readonly message_id: string }>(
    `SELECT message_id FROM mail_cached_messages
     WHERE account_id = ? AND date_ms > 0 AND date_ms < ?`,
    [trimmed, cutoff],
  );
  const prunedConvRows = await tx.getAll<{
    readonly thread_id: string;
    readonly detail_json: string | null;
    readonly summary_json: string | null;
  }>(
    `SELECT thread_id, detail_json, summary_json FROM mail_cached_conversations
     WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?`,
    [trimmed, cutoff],
  );

  const affectedMessageIds: string[] = prunedMessageRows.map((r) => r.message_id);
  const prunedThreadIds: string[] = [];
  for (const row of prunedConvRows) {
    prunedThreadIds.push(row.thread_id);
    affectedMessageIds.push(...extractMessageIdsFromConversationDetailJson(row.detail_json));
    const latestId = extractLatestMessageIdFromSummaryJson(row.summary_json);
    if (latestId) {
      affectedMessageIds.push(latestId);
    }
  }

  for (let offset = 0; offset < prunedThreadIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = prunedThreadIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const searchRows = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_search_items WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of searchRows) {
      affectedMessageIds.push(row.message_id);
    }
  }

  await tx.run(
    `DELETE FROM mail_cached_message_views
     WHERE message_id IN (
       SELECT message_id FROM mail_cached_messages
       WHERE account_id = ? AND date_ms > 0 AND date_ms < ?
     )`,
    [trimmed, cutoff],
  );
  const msgRes = await tx.run(
    'DELETE FROM mail_cached_messages WHERE account_id = ? AND date_ms > 0 AND date_ms < ?',
    [trimmed, cutoff],
  );
  await tx.run(
    `DELETE FROM mail_cached_conversation_folders
     WHERE thread_id IN (
       SELECT thread_id FROM mail_cached_conversations
       WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?
     )`,
    [trimmed, cutoff],
  );
  await tx.run(
    `DELETE FROM mail_cached_conversation_views
     WHERE thread_id IN (
       SELECT thread_id FROM mail_cached_conversations
       WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?
     )`,
    [trimmed, cutoff],
  );
  const convRes = await tx.run(
    'DELETE FROM mail_cached_conversations WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?',
    [trimmed, cutoff],
  );

  // Exclude any message ID that still has a live row in `mail_cached_messages`.
  const uniqueMessageIds = dedupeMailIds(affectedMessageIds);
  const survivingMessageIds = new Set<string>();
  for (let offset = 0; offset < uniqueMessageIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueMessageIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const found = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_cached_messages WHERE message_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of found) {
      survivingMessageIds.add(row.message_id);
    }
  }
  const messageIdsForLegacyCleanup = uniqueMessageIds.filter((id) => !survivingMessageIds.has(id));
  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(
    tx,
    userId,
    messageIdsForLegacyCleanup,
  );

  let sweptOrphanLegacyHtmlKeys = 0;
  if (
    options?.sweepOrphanLegacyHtml &&
    options.sweepOrphanLegacyHtmlCutoffMs !== undefined &&
    Number.isFinite(options.sweepOrphanLegacyHtmlCutoffMs)
  ) {
    sweptOrphanLegacyHtmlKeys = await sweepOrphanedLegacyMailHtmlTx(
      tx,
      userId,
      options.sweepOrphanLegacyHtmlCutoffMs,
    );
  }

  return {
    deletedMessages: msgRes.changes,
    deletedConversations: convRes.changes,
    deletedLegacyHtmlKeys,
    sweptOrphanLegacyHtmlKeys,
  };
}

/**
 * Evicts conversation rows (plus folder/view join rows, optional recent items,
 * and exact legacy `mail:html:*` keys collected from `mail_cached_messages`,
 * `mail_search_items`, and `mail_cached_conversations.detail_json`).
 */
export async function evictMailConversationsTx(
  tx: SqliteTransaction,
  userId: string,
  threadIds: readonly string[],
  options?: { readonly clearRecents?: boolean },
): Promise<EvictMailConversationsTxResult> {
  const ids = dedupeMailIds(threadIds);
  if (ids.length === 0) {
    return {
      deletedConversations: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
    };
  }

  const collectedMessageIds: string[] = [];
  for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const msgRows = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_cached_messages WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of msgRows) {
      collectedMessageIds.push(row.message_id);
    }
    const searchRows = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_search_items WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of searchRows) {
      collectedMessageIds.push(row.message_id);
    }
    const convRows = await tx.getAll<{
      readonly detail_json: string | null;
      readonly summary_json: string | null;
    }>(
      `SELECT detail_json, summary_json FROM mail_cached_conversations WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    for (const row of convRows) {
      collectedMessageIds.push(...extractMessageIdsFromConversationDetailJson(row.detail_json));
      const latestId = extractLatestMessageIdFromSummaryJson(row.summary_json);
      if (latestId) {
        collectedMessageIds.push(latestId);
      }
    }
  }
  const affectedMessageIds = dedupeMailIds(collectedMessageIds);

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    recentItemsRemoved = await deleteRecentMailItemsTx(tx, ids);
  }

  let deletedConversations = 0;
  for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    await tx.run(
      `DELETE FROM mail_cached_conversation_folders WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    await tx.run(
      `DELETE FROM mail_cached_conversation_views WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    const res = await tx.run(
      `DELETE FROM mail_cached_conversations WHERE thread_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    deletedConversations += res.changes;
  }

  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(tx, userId, affectedMessageIds);

  return {
    deletedConversations,
    recentItemsRemoved,
    deletedLegacyHtmlKeys,
    affectedMessageIds,
  };
}

/**
 * Evicts message rows (plus view join rows, optional `recent_opened_items` and
 * `mail_search_items`, and exact legacy `mail:html:*` keys even when no
 * `mail_cached_messages` row exists).
 */
export async function evictMailMessagesTx(
  tx: SqliteTransaction,
  userId: string,
  messageIds: readonly string[],
  options?: { readonly clearSearch?: boolean; readonly clearRecents?: boolean },
): Promise<EvictMailMessagesTxResult> {
  const ids = dedupeMailIds(messageIds);
  if (ids.length === 0) {
    return {
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
    };
  }

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    recentItemsRemoved = await deleteRecentMailItemsTx(tx, ids);
  }

  let searchDeleted = 0;
  if (options?.clearSearch !== false) {
    for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_LIMIT) {
      const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
      const placeholders = chunk.map(() => '?').join(', ');
      const res = await tx.run(
        `DELETE FROM mail_search_items WHERE message_id IN (${placeholders})`,
        chunk as SqliteBindValue[],
      );
      searchDeleted += res.changes;
    }
  }

  let deletedMessages = 0;
  for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    await tx.run(
      `DELETE FROM mail_cached_message_views WHERE message_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    const res = await tx.run(
      `DELETE FROM mail_cached_messages WHERE message_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    deletedMessages += res.changes;
  }

  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(tx, userId, ids);

  return {
    deletedMessages,
    searchDeleted,
    recentItemsRemoved,
    deletedLegacyHtmlKeys,
  };
}

/**
 * Atomically evicts a thread across `recent_opened_items`, `mail_search_items`,
 * all five Mail bulk/view/folder tables, and exact legacy `mail:html:*` keys
 * collected from `mail_cached_messages`, `mail_search_items`, and
 * `mail_cached_conversations.detail_json` (`detail.messages`).
 */
export async function evictMailByThreadTx(
  tx: SqliteTransaction,
  userId: string,
  threadId: string,
  options?: { readonly clearSearch?: boolean; readonly clearRecents?: boolean },
): Promise<EvictMailByThreadTxResult> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return {
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
    };
  }

  const msgRows = await tx.getAll<{ readonly message_id: string }>(
    'SELECT message_id FROM mail_cached_messages WHERE thread_id = ?',
    [trimmed],
  );
  const searchRows = await tx.getAll<{ readonly message_id: string }>(
    'SELECT message_id FROM mail_search_items WHERE thread_id = ?',
    [trimmed],
  );
  const convRow = await tx.getFirst<{
    readonly detail_json: string | null;
    readonly summary_json: string | null;
  }>('SELECT detail_json, summary_json FROM mail_cached_conversations WHERE thread_id = ?', [
    trimmed,
  ]);

  const collected: string[] = [
    ...msgRows.map((r) => r.message_id),
    ...searchRows.map((r) => r.message_id),
    ...extractMessageIdsFromConversationDetailJson(convRow?.detail_json),
  ];
  const latestId = extractLatestMessageIdFromSummaryJson(convRow?.summary_json);
  if (latestId) {
    collected.push(latestId);
  }
  const affectedMessageIds = dedupeMailIds(collected);

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    recentItemsRemoved = await deleteRecentMailItemsTx(tx, [trimmed, ...affectedMessageIds]);
  }

  let searchDeleted = 0;
  if (options?.clearSearch !== false) {
    const searchRes = await tx.run('DELETE FROM mail_search_items WHERE thread_id = ?', [trimmed]);
    searchDeleted = searchRes.changes;
  }

  await tx.run('DELETE FROM mail_cached_message_views WHERE thread_id = ?', [trimmed]);
  const msgRes = await tx.run('DELETE FROM mail_cached_messages WHERE thread_id = ?', [trimmed]);
  await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [trimmed]);
  await tx.run('DELETE FROM mail_cached_conversation_views WHERE thread_id = ?', [trimmed]);
  const convRes = await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [
    trimmed,
  ]);

  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(tx, userId, affectedMessageIds);

  return {
    deletedConversations: convRes.changes,
    deletedMessages: msgRes.changes,
    searchDeleted,
    recentItemsRemoved,
    deletedLegacyHtmlKeys,
    affectedMessageIds,
  };
}

/**
 * Multi-folder-safe folder eviction: deletes single-folder conversations,
 * preserves multi-folder conversations while promoting `primary_folder_id` to
 * `remainingIds[0]` and updating `folder_ids_json`, removes folder messages and
 * search rows, and cleans exact legacy `mail:html:*` keys collected across
 * `mail_cached_messages`, `mail_search_items`, and `detail.messages`.
 */
export async function evictMailByFolderTx(
  tx: SqliteTransaction,
  userId: string,
  folderId: string,
  options?: { readonly clearSearch?: boolean; readonly clearRecents?: boolean },
): Promise<EvictMailByFolderTxResult> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return {
      deletedConversations: 0,
      survivingConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      deletedThreadIds: [],
      survivingThreadIds: [],
      affectedMessageIds: [],
    };
  }

  const affectedConversations = await tx.getAll<{ readonly thread_id: string }>(
    `SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?
     UNION
     SELECT thread_id FROM mail_cached_conversations WHERE primary_folder_id = ?`,
    [trimmed, trimmed],
  );
  const directMsgRows = await tx.getAll<{ readonly message_id: string }>(
    'SELECT message_id FROM mail_cached_messages WHERE folder_id = ?',
    [trimmed],
  );
  const directSearchRows = await tx.getAll<{ readonly message_id: string }>(
    'SELECT message_id FROM mail_search_items WHERE folder_id = ?',
    [trimmed],
  );

  const collectedMessageIds: string[] = [
    ...directMsgRows.map((r) => r.message_id),
    ...directSearchRows.map((r) => r.message_id),
  ];

  await tx.run('DELETE FROM mail_cached_conversation_folders WHERE folder_id = ?', [trimmed]);

  let deletedConversations = 0;
  let survivingConversations = 0;
  const deletedThreadIds: string[] = [];
  const survivingThreadIds: string[] = [];

  for (const row of affectedConversations) {
    const remaining = await tx.getAll<{ readonly folder_id: string }>(
      'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ? ORDER BY folder_id ASC',
      [row.thread_id],
    );
    const convDetails = await tx.getFirst<{
      readonly detail_json: string | null;
      readonly summary_json: string | null;
    }>('SELECT detail_json, summary_json FROM mail_cached_conversations WHERE thread_id = ?', [
      row.thread_id,
    ]);

    if (remaining.length === 0) {
      collectedMessageIds.push(
        ...extractMessageIdsFromConversationDetailJson(convDetails?.detail_json, {
          allowFolderIdOrEmpty: trimmed,
        }),
      );
      const latestId = extractLatestMessageIdFromSummaryJson(convDetails?.summary_json);
      if (latestId) {
        collectedMessageIds.push(latestId);
      }
      const threadMsgRows = await tx.getAll<{ readonly message_id: string }>(
        `SELECT message_id FROM mail_cached_messages
         WHERE thread_id = ? AND (folder_id = ? OR folder_id = '')`,
        [row.thread_id, trimmed],
      );
      for (const m of threadMsgRows) {
        collectedMessageIds.push(m.message_id);
      }
      const threadSearchRows = await tx.getAll<{ readonly message_id: string }>(
        `SELECT message_id FROM mail_search_items
         WHERE thread_id = ? AND (folder_id = ? OR folder_id = '')`,
        [row.thread_id, trimmed],
      );
      for (const s of threadSearchRows) {
        collectedMessageIds.push(s.message_id);
      }

      await tx.run('DELETE FROM mail_cached_conversation_views WHERE thread_id = ?', [
        row.thread_id,
      ]);
      const convRes = await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [
        row.thread_id,
      ]);
      deletedConversations += convRes.changes;
      deletedThreadIds.push(row.thread_id);
    } else {
      // Multi-folder conversation survives: only collect detail messages belonging to the deleted folder.
      collectedMessageIds.push(
        ...extractMessageIdsFromConversationDetailJson(convDetails?.detail_json, trimmed),
      );
      const remainingIds = remaining.map((r) => r.folder_id);
      await tx.run(
        `UPDATE mail_cached_conversations
         SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN ? ELSE primary_folder_id END,
             folder_ids_json = ?
         WHERE thread_id = ?`,
        [trimmed, remainingIds[0] ?? '', JSON.stringify(remainingIds), row.thread_id],
      );
      survivingConversations += 1;
      survivingThreadIds.push(row.thread_id);
    }
  }

  // Exclude any message ID whose cached message or search row belongs to another folder.
  const candidateMessageIds = dedupeMailIds(collectedMessageIds);
  const otherFolderMessageIds = new Set<string>();
  for (let offset = 0; offset < candidateMessageIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = candidateMessageIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const otherMsgs = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_cached_messages
       WHERE message_id IN (${placeholders}) AND folder_id <> '' AND folder_id <> ?`,
      [...chunk, trimmed] as SqliteBindValue[],
    );
    for (const row of otherMsgs) {
      otherFolderMessageIds.add(row.message_id);
    }
    const otherSearch = await tx.getAll<{ readonly message_id: string }>(
      `SELECT message_id FROM mail_search_items
       WHERE message_id IN (${placeholders}) AND folder_id <> '' AND folder_id <> ?`,
      [...chunk, trimmed] as SqliteBindValue[],
    );
    for (const row of otherSearch) {
      otherFolderMessageIds.add(row.message_id);
    }
  }
  const affectedMessageIds = candidateMessageIds.filter((id) => !otherFolderMessageIds.has(id));

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    recentItemsRemoved = await deleteRecentMailItemsTx(tx, [
      ...deletedThreadIds,
      ...affectedMessageIds,
    ]);
  }

  let searchDeleted = 0;
  if (options?.clearSearch !== false) {
    const folderSearchRes = await tx.run('DELETE FROM mail_search_items WHERE folder_id = ?', [
      trimmed,
    ]);
    searchDeleted += folderSearchRes.changes;
    for (let offset = 0; offset < deletedThreadIds.length; offset += SQL_IN_CHUNK_LIMIT) {
      const chunk = deletedThreadIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
      const placeholders = chunk.map(() => '?').join(', ');
      const threadSearchRes = await tx.run(
        `DELETE FROM mail_search_items
         WHERE thread_id IN (${placeholders}) AND (folder_id = ? OR folder_id = '')`,
        [...chunk, trimmed] as SqliteBindValue[],
      );
      searchDeleted += threadSearchRes.changes;
    }
  }

  await tx.run(
    `DELETE FROM mail_cached_message_views
     WHERE message_id IN (SELECT message_id FROM mail_cached_messages WHERE folder_id = ?)`,
    [trimmed],
  );
  const msgRes = await tx.run('DELETE FROM mail_cached_messages WHERE folder_id = ?', [trimmed]);

  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(tx, userId, affectedMessageIds);

  return {
    deletedConversations,
    survivingConversations,
    deletedMessages: msgRes.changes,
    searchDeleted,
    recentItemsRemoved,
    deletedLegacyHtmlKeys,
    deletedThreadIds,
    survivingThreadIds,
    affectedMessageIds,
  };
}

/**
 * Atomically evicts an entire Mail Account across `recent_opened_items`,
 * `mail_search_items`, all five Mail bulk/view/folder tables, and exact legacy
 * `mail:html:*` keys collected from `mail_cached_messages`, `mail_search_items`,
 * and `mail_cached_conversations.detail_json` (`detail.messages`).
 */
export async function evictMailByAccountTx(
  tx: SqliteTransaction,
  userId: string,
  accountId: string,
  options?: { readonly clearSearch?: boolean; readonly clearRecents?: boolean },
): Promise<EvictMailByAccountTxResult> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return {
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedThreadIds: [],
      affectedMessageIds: [],
    };
  }

  const msgRows = await tx.getAll<{ readonly message_id: string; readonly thread_id: string }>(
    'SELECT message_id, thread_id FROM mail_cached_messages WHERE account_id = ?',
    [trimmed],
  );
  const searchRows = await tx.getAll<{
    readonly message_id: string;
    readonly thread_id: string;
  }>('SELECT message_id, thread_id FROM mail_search_items WHERE account_id = ?', [trimmed]);
  const convRows = await tx.getAll<{
    readonly thread_id: string;
    readonly detail_json: string | null;
    readonly summary_json: string | null;
  }>(
    'SELECT thread_id, detail_json, summary_json FROM mail_cached_conversations WHERE account_id = ?',
    [trimmed],
  );

  const collectedThreads: string[] = [
    ...convRows.map((r) => r.thread_id),
    ...msgRows.map((r) => r.thread_id),
    ...searchRows.map((r) => r.thread_id),
  ];
  const collectedMessages: string[] = [
    ...msgRows.map((r) => r.message_id),
    ...searchRows.map((r) => r.message_id),
  ];
  for (const row of convRows) {
    collectedMessages.push(...extractMessageIdsFromConversationDetailJson(row.detail_json));
    const latestId = extractLatestMessageIdFromSummaryJson(row.summary_json);
    if (latestId) {
      collectedMessages.push(latestId);
    }
  }

  const affectedThreadIds = dedupeMailIds(collectedThreads);
  const affectedMessageIds = dedupeMailIds(collectedMessages);

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    recentItemsRemoved = await deleteRecentMailItemsTx(tx, [
      ...affectedThreadIds,
      ...affectedMessageIds,
    ]);
  }

  let searchDeleted = 0;
  if (options?.clearSearch !== false) {
    const searchRes = await tx.run('DELETE FROM mail_search_items WHERE account_id = ?', [trimmed]);
    searchDeleted = searchRes.changes;
  }

  await tx.run('DELETE FROM mail_cached_message_views WHERE account_id = ?', [trimmed]);
  const msgRes = await tx.run('DELETE FROM mail_cached_messages WHERE account_id = ?', [trimmed]);
  await tx.run('DELETE FROM mail_cached_conversation_folders WHERE account_id = ?', [trimmed]);
  await tx.run('DELETE FROM mail_cached_conversation_views WHERE account_id = ?', [trimmed]);
  const convRes = await tx.run('DELETE FROM mail_cached_conversations WHERE account_id = ?', [
    trimmed,
  ]);

  const deletedLegacyHtmlKeys = await deleteLegacyMailHtmlKeysTx(tx, userId, affectedMessageIds);

  return {
    deletedConversations: convRes.changes,
    deletedMessages: msgRes.changes,
    searchDeleted,
    recentItemsRemoved,
    deletedLegacyHtmlKeys,
    affectedThreadIds,
    affectedMessageIds,
  };
}

// -----------------------------------------------------------------------------
// Queued `StoreWriteQueue`-backed Mail SQLite writer primitives
// -----------------------------------------------------------------------------

export async function upsertMailConversations(
  ctx: MailSqliteContext,
  items: readonly MailCachedConversationInput[],
  options?: MailBatchWriteOptions,
): Promise<MailUpsertResult> {
  if (items.length === 0) {
    if (options?.diskFullGuard?.isDiskFull()) {
      return {
        ok: false,
        writtenCount: 0,
        skippedFencedCount: 0,
        skippedStaleCount: 0,
        chunksCommitted: 0,
        stoppedReason: 'disk_full',
        error: options.diskFullGuard.error(),
      };
    }
    return {
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const cachedAt = options?.now ?? new Date().toISOString();
  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  let pendingChunkResult: UpsertMailConversationsTxResult | null = null;

  const chunked = await ctx.core.queue.runChunked({
    laneKey: MAIL_WRITE_LANE,
    priority: options?.priority ?? 'background',
    expectedGeneration: options?.expectedGeneration,
    signal: options?.signal,
    diskFullGuard: options?.diskFullGuard,
    chunkSize: normalizeChunkSize(options?.chunkSize),
    items,
    writeChunk: async (tx, chunk) => {
      pendingChunkResult = null;
      pendingChunkResult = await upsertMailConversationsTx(tx, chunk, {
        fences: ctx.core.fences,
        writeEpoch: ctx.writeEpoch,
        writeToken,
        cachedAt,
      });
    },
    onChunkCommitted: () => {
      const committed = pendingChunkResult;
      pendingChunkResult = null;
      if (!committed) {
        return;
      }
      writtenCount += committed.writtenCount;
      skippedFencedCount += committed.skippedFencedCount;
      skippedStaleCount += committed.skippedStaleCount;
      if (committed.committedThreadIds.length > 0) {
        ctx.writeEpoch.recordThreadsCommitted(committed.committedThreadIds, writeToken);
        ctx.core.fences.supersedeEntities(
          'mail',
          committed.committedThreadIds.map((id) => ({ id })),
          writeToken,
        );
      }
    },
  });

  return {
    ok: chunked.ok,
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
    chunksCommitted: chunked.chunksCommitted,
    stoppedReason: chunked.stoppedReason,
    ...(chunked.error !== undefined ? { error: chunked.error } : {}),
  };
}

export async function upsertMailMessages(
  ctx: MailSqliteContext,
  items: readonly MailCachedMessageInput[],
  options?: MailBatchWriteOptions,
): Promise<MailUpsertMessagesResult> {
  if (items.length === 0) {
    if (options?.diskFullGuard?.isDiskFull()) {
      return {
        ok: false,
        writtenCount: 0,
        skippedFencedCount: 0,
        skippedStaleCount: 0,
        migratedLegacyHtmlCount: 0,
        clearedLegacyHtmlCount: 0,
        chunksCommitted: 0,
        stoppedReason: 'disk_full',
        error: options.diskFullGuard.error(),
      };
    }
    return {
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      migratedLegacyHtmlCount: 0,
      clearedLegacyHtmlCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const cachedAt = options?.now ?? new Date().toISOString();
  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  let migratedLegacyHtmlCount = 0;
  let clearedLegacyHtmlCount = 0;
  let pendingChunkResult: UpsertMailMessagesTxResult | null = null;

  const chunked = await ctx.core.queue.runChunked({
    laneKey: MAIL_WRITE_LANE,
    priority: options?.priority ?? 'background',
    expectedGeneration: options?.expectedGeneration,
    signal: options?.signal,
    diskFullGuard: options?.diskFullGuard,
    chunkSize: normalizeChunkSize(options?.chunkSize),
    items,
    writeChunk: async (tx, chunk) => {
      pendingChunkResult = null;
      pendingChunkResult = await upsertMailMessagesTx(tx, chunk, {
        userId: ctx.userId,
        fences: ctx.core.fences,
        writeEpoch: ctx.writeEpoch,
        writeToken,
        cachedAt,
      });
    },
    onChunkCommitted: () => {
      const committed = pendingChunkResult;
      pendingChunkResult = null;
      if (!committed) {
        return;
      }
      writtenCount += committed.writtenCount;
      skippedFencedCount += committed.skippedFencedCount;
      skippedStaleCount += committed.skippedStaleCount;
      migratedLegacyHtmlCount += committed.migratedLegacyHtmlCount;
      clearedLegacyHtmlCount += committed.clearedLegacyHtmlCount;
      if (committed.committedMessageIds.length > 0) {
        ctx.writeEpoch.recordMessagesCommitted(committed.committedMessageIds, writeToken);
        ctx.core.fences.supersedeEntities(
          'mail',
          committed.committedMessageIds.map((id) => ({ id })),
          writeToken,
        );
      }
      if (committed.committedSafeHtmlIds.length > 0) {
        ctx.writeEpoch.recordSafeHtmlsCommitted(committed.committedSafeHtmlIds, writeToken);
      }
    },
  });

  return {
    ok: chunked.ok,
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
    migratedLegacyHtmlCount,
    clearedLegacyHtmlCount,
    chunksCommitted: chunked.chunksCommitted,
    stoppedReason: chunked.stoppedReason,
    ...(chunked.error !== undefined ? { error: chunked.error } : {}),
  };
}

export async function saveMailSafeHtml(
  ctx: MailSqliteContext,
  messageId: string,
  doc: unknown,
  options?: SaveMailSafeHtmlOptions,
): Promise<SaveMailSafeHtmlResult> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return {
      ok: true,
      saved: false,
      location: null,
      rejectedReason: 'invalid_message_id',
      stoppedReason: null,
    };
  }
  if (options?.loadRemoteRequested === true) {
    return {
      ok: true,
      saved: false,
      location: null,
      rejectedReason: 'load_remote_requested',
      stoppedReason: null,
    };
  }
  if (!isSafeBlockedMailHtmlDocument(doc)) {
    return {
      ok: true,
      saved: false,
      location: null,
      rejectedReason: 'invalid_document',
      stoppedReason: null,
    };
  }
  if (doc.messageId.trim() !== trimmed) {
    return {
      ok: true,
      saved: false,
      location: null,
      rejectedReason: 'message_id_mismatch',
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const cachedAt = options?.now ?? new Date().toISOString();

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      saveMailSafeHtmlTx(tx, trimmed, doc, {
        userId: ctx.userId,
        fences: ctx.core.fences,
        writeEpoch: ctx.writeEpoch,
        writeToken,
        cachedAt,
        threadId: options?.threadId,
        folderId: options?.folderId,
        accountId: options?.accountId,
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
      saved: false,
      location: null,
      rejectedReason: null,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  if (outcome.value.saved) {
    ctx.writeEpoch.recordSafeHtmlCommitted(trimmed, writeToken);
  }

  return {
    ok: true,
    saved: outcome.value.saved,
    location: outcome.value.location,
    rejectedReason: outcome.value.rejectedReason,
    stoppedReason: null,
  };
}

export async function reconcileMailFolderLinks(
  ctx: MailSqliteContext,
  folderId: string,
  observedThreadIds: readonly string[],
  options?: ReconcileMailFolderLinksOptions,
): Promise<ReconcileMailLinksResult> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return {
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const accountId = options?.accountId?.trim() || null;
  const reconcileEpochKey = mailFolderReconcileKey(trimmed);

  const outcome = await ctx.core.queue.runTransaction(
    async (tx) => {
      if (
        ctx.core.fences.isIdFenced('mail', trimmed, writeToken) ||
        (accountId && ctx.core.fences.isIdFenced('mail', accountId, writeToken))
      ) {
        return { removedLinks: 0, skippedFenced: true, skippedStale: false };
      }
      if (
        ctx.writeEpoch.isFolderStale(trimmed, writeToken) ||
        ctx.writeEpoch.isMetadataStale(reconcileEpochKey, writeToken) ||
        (accountId && ctx.writeEpoch.isAccountStale(accountId, writeToken))
      ) {
        return { removedLinks: 0, skippedFenced: false, skippedStale: true };
      }
      const removedLinks = await reconcileMailFolderLinksTx(tx, trimmed, observedThreadIds, {
        minLatestAtMs: options?.minLatestAtMs,
        writeEpoch: ctx.writeEpoch,
        writeToken,
      });
      return { removedLinks, skippedFenced: false, skippedStale: false };
    },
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
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  if (!outcome.value.skippedFenced && !outcome.value.skippedStale) {
    ctx.writeEpoch.recordMetadataCommitted(reconcileEpochKey, writeToken);
  }

  return {
    ok: true,
    removedLinks: outcome.value.removedLinks,
    skippedFenced: outcome.value.skippedFenced,
    skippedStale: outcome.value.skippedStale,
    stoppedReason: null,
  };
}

export async function reconcileMailConversationViewLinks(
  ctx: MailSqliteContext,
  viewId: string,
  observedThreadIds: readonly string[],
  options?: ReconcileMailConversationViewLinksOptions,
): Promise<ReconcileMailLinksResult> {
  const trimmed = viewId.trim();
  if (!trimmed) {
    return {
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const epochKey = mailConversationViewReconcileKey(trimmed);

  const outcome = await ctx.core.queue.runTransaction(
    async (tx) => {
      if (ctx.writeEpoch.isMetadataStale(epochKey, writeToken)) {
        return { removedLinks: 0, skippedFenced: false, skippedStale: true };
      }
      const removedLinks = await reconcileMailConversationViewLinksTx(
        tx,
        trimmed,
        observedThreadIds,
        {
          minLatestAtMs: options?.minLatestAtMs,
          writeEpoch: ctx.writeEpoch,
          writeToken,
        },
      );
      return { removedLinks, skippedFenced: false, skippedStale: false };
    },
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
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  if (!outcome.value.skippedStale) {
    ctx.writeEpoch.recordMetadataCommitted(epochKey, writeToken);
  }

  return {
    ok: true,
    removedLinks: outcome.value.removedLinks,
    skippedFenced: outcome.value.skippedFenced,
    skippedStale: outcome.value.skippedStale,
    stoppedReason: null,
  };
}

export async function reconcileMailMessageViewLinks(
  ctx: MailSqliteContext,
  viewId: string,
  observedMessageIds: readonly string[],
  options?: ReconcileMailMessageViewLinksOptions,
): Promise<ReconcileMailLinksResult> {
  const trimmed = viewId.trim();
  if (!trimmed) {
    return {
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const epochKey = mailMessageViewReconcileKey(trimmed);

  const outcome = await ctx.core.queue.runTransaction(
    async (tx) => {
      if (ctx.writeEpoch.isMetadataStale(epochKey, writeToken)) {
        return { removedLinks: 0, skippedFenced: false, skippedStale: true };
      }
      const removedLinks = await reconcileMailMessageViewLinksTx(tx, trimmed, observedMessageIds, {
        minDateMs: options?.minDateMs,
        writeEpoch: ctx.writeEpoch,
        writeToken,
      });
      return { removedLinks, skippedFenced: false, skippedStale: false };
    },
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
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  if (!outcome.value.skippedStale) {
    ctx.writeEpoch.recordMetadataCommitted(epochKey, writeToken);
  }

  return {
    ok: true,
    removedLinks: outcome.value.removedLinks,
    skippedFenced: outcome.value.skippedFenced,
    skippedStale: outcome.value.skippedStale,
    stoppedReason: null,
  };
}

export async function pruneMailBefore(
  ctx: MailSqliteContext,
  accountId: string,
  cutoffMs: number,
  options?: PruneMailBeforeOptions,
): Promise<PruneMailBeforeResult> {
  const trimmed = accountId.trim();
  if (!trimmed || !Number.isFinite(cutoffMs)) {
    return {
      ok: true,
      deletedMessages: 0,
      deletedConversations: 0,
      deletedLegacyHtmlKeys: 0,
      sweptOrphanLegacyHtmlKeys: 0,
      stoppedReason: null,
    };
  }

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      pruneMailBeforeTx(tx, ctx.userId, trimmed, cutoffMs, {
        sweepOrphanLegacyHtml: options?.sweepOrphanLegacyHtml,
        sweepOrphanLegacyHtmlCutoffMs: options?.sweepOrphanLegacyHtmlCutoffMs,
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
      deletedMessages: 0,
      deletedConversations: 0,
      deletedLegacyHtmlKeys: 0,
      sweptOrphanLegacyHtmlKeys: 0,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  // Retention pruning intentionally NEVER fences pruned IDs or advances
  // write-order epochs so older mail remains loadable on demand.
  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

export async function sweepOrphanedLegacyMailHtml(
  ctx: MailSqliteContext,
  cutoffMs: number,
  options?: Omit<MailWriteBaseOptions, 'writeToken'>,
): Promise<SweepOrphanedLegacyMailHtmlResult> {
  if (!Number.isFinite(cutoffMs)) {
    return { ok: true, sweptKeys: 0, stoppedReason: null };
  }

  const outcome = await ctx.core.queue.runTransaction(
    (tx) => sweepOrphanedLegacyMailHtmlTx(tx, ctx.userId, cutoffMs),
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
      sweptKeys: 0,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  return {
    ok: true,
    sweptKeys: outcome.value,
    stoppedReason: null,
  };
}

export async function evictMailConversations(
  ctx: MailSqliteContext,
  threadIds: readonly string[],
  options?: EvictMailOptions,
): Promise<EvictMailConversationsResult> {
  const ids = dedupeMailIds(threadIds);
  if (ids.length === 0) {
    return {
      ok: true,
      deletedConversations: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: null,
    };
  }

  const fencedEpoch = options?.fence ? ctx.core.fences.fenceIds('mail', ids) : 0;
  const writeToken = options?.writeToken ?? (fencedEpoch || ctx.core.fences.captureFetchToken());

  const outcome = await ctx.core.queue.runTransaction(
    (tx) => evictMailConversationsTx(tx, ctx.userId, ids, { clearRecents: options?.clearRecents }),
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
      deletedConversations: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  ctx.writeEpoch.recordThreadsCommitted(ids, writeToken);
  if (outcome.value.affectedMessageIds.length > 0) {
    ctx.writeEpoch.recordSafeHtmlsCommitted(outcome.value.affectedMessageIds, writeToken);
  }

  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

export async function evictMailMessages(
  ctx: MailSqliteContext,
  messageIds: readonly string[],
  options?: EvictMailOptions,
): Promise<EvictMailMessagesResult> {
  const ids = dedupeMailIds(messageIds);
  if (ids.length === 0) {
    return {
      ok: true,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      stoppedReason: null,
    };
  }

  const fencedEpoch = options?.fence ? ctx.core.fences.fenceIds('mail', ids) : 0;
  const writeToken = options?.writeToken ?? (fencedEpoch || ctx.core.fences.captureFetchToken());
  const clearSearch = options?.clearSearch !== false;

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      evictMailMessagesTx(tx, ctx.userId, ids, {
        clearSearch,
        clearRecents: options?.clearRecents,
      }),
    {
      laneKey: MAIL_WRITE_LANE,
      priority: options?.priority ?? 'background',
      expectedGeneration: options?.expectedGeneration,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: clearSearch,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  ctx.writeEpoch.recordMessagesCommitted(ids, writeToken);
  ctx.writeEpoch.recordSafeHtmlsCommitted(ids, writeToken);

  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

export async function evictMailByThread(
  ctx: MailSqliteContext,
  threadId: string,
  options?: EvictMailOptions,
): Promise<EvictMailByThreadResult> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return {
      ok: true,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: null,
    };
  }

  const fencedEpoch = options?.fence ? ctx.core.fences.fenceId('mail', trimmed) : 0;
  const writeToken = options?.writeToken ?? (fencedEpoch || ctx.core.fences.captureFetchToken());
  const clearSearch = options?.clearSearch !== false;

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      evictMailByThreadTx(tx, ctx.userId, trimmed, {
        clearSearch,
        clearRecents: options?.clearRecents,
      }),
    {
      laneKey: MAIL_WRITE_LANE,
      priority: options?.priority ?? 'background',
      expectedGeneration: options?.expectedGeneration,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: clearSearch,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  ctx.writeEpoch.recordThreadCommitted(trimmed, writeToken);
  if (outcome.value.affectedMessageIds.length > 0) {
    ctx.writeEpoch.recordMessagesCommitted(outcome.value.affectedMessageIds, writeToken);
    ctx.writeEpoch.recordSafeHtmlsCommitted(outcome.value.affectedMessageIds, writeToken);
  }

  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

export async function evictMailByFolder(
  ctx: MailSqliteContext,
  folderId: string,
  options?: EvictMailOptions,
): Promise<EvictMailByFolderResult> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return {
      ok: true,
      deletedConversations: 0,
      survivingConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      deletedThreadIds: [],
      survivingThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: null,
    };
  }

  // Fence ONLY the folder ID (never expanding into per-message fences).
  const fencedEpoch = options?.fence ? ctx.core.fences.fenceId('mail', trimmed) : 0;
  const writeToken = options?.writeToken ?? (fencedEpoch || ctx.core.fences.captureFetchToken());
  const clearSearch = options?.clearSearch !== false;

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      evictMailByFolderTx(tx, ctx.userId, trimmed, {
        clearSearch,
        clearRecents: options?.clearRecents,
      }),
    {
      laneKey: MAIL_WRITE_LANE,
      priority: options?.priority ?? 'background',
      expectedGeneration: options?.expectedGeneration,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: clearSearch,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      deletedConversations: 0,
      survivingConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      deletedThreadIds: [],
      survivingThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  // Record ONLY the folder epoch so evicting a very large folder never overflows
  // per-message/per-thread LRU caps and never falsely stalls unrelated folders.
  ctx.writeEpoch.recordFolderCommitted(trimmed, writeToken);

  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

export async function evictMailByAccount(
  ctx: MailSqliteContext,
  accountId: string,
  options?: EvictMailOptions,
): Promise<EvictMailByAccountResult> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return {
      ok: true,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: null,
    };
  }

  // Fence ONLY the account ID (never expanding into per-message fences).
  const fencedEpoch = options?.fence ? ctx.core.fences.fenceId('mail', trimmed) : 0;
  const writeToken = options?.writeToken ?? (fencedEpoch || ctx.core.fences.captureFetchToken());
  const clearSearch = options?.clearSearch !== false;

  const outcome = await ctx.core.queue.runTransaction(
    (tx) =>
      evictMailByAccountTx(tx, ctx.userId, trimmed, {
        clearSearch,
        clearRecents: options?.clearRecents,
      }),
    {
      laneKey: MAIL_WRITE_LANE,
      priority: options?.priority ?? 'background',
      expectedGeneration: options?.expectedGeneration,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: clearSearch,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  // Record ONLY the account epoch so evicting a very large account never overflows
  // per-message/per-thread LRU caps and never falsely stalls other accounts.
  ctx.writeEpoch.recordAccountCommitted(trimmed, writeToken);

  return {
    ok: true,
    ...outcome.value,
    stoppedReason: null,
  };
}

/**
 * Creates a bound `MailSqliteWriter` scoped to one `(Instance, User)` Mail store
 * instance (`ADR-0036`).
 */
export function createMailSqliteWriter(ctx: MailSqliteContext): MailSqliteWriter {
  return {
    upsertConversations: (items, options) => upsertMailConversations(ctx, items, options),
    upsertMessages: (items, options) => upsertMailMessages(ctx, items, options),
    saveSafeHtml: (messageId, doc, options) => saveMailSafeHtml(ctx, messageId, doc, options),
    reconcileFolderLinks: (folderId, observedThreadIds, options) =>
      reconcileMailFolderLinks(ctx, folderId, observedThreadIds, options),
    reconcileConversationViewLinks: (viewId, observedThreadIds, options) =>
      reconcileMailConversationViewLinks(ctx, viewId, observedThreadIds, options),
    reconcileMessageViewLinks: (viewId, observedMessageIds, options) =>
      reconcileMailMessageViewLinks(ctx, viewId, observedMessageIds, options),
    pruneBefore: (accountId, cutoffMs, options) =>
      pruneMailBefore(ctx, accountId, cutoffMs, options),
    sweepOrphanedLegacyMailHtml: (cutoffMs, options) =>
      sweepOrphanedLegacyMailHtml(ctx, cutoffMs, options),
    evictConversations: (threadIds, options) => evictMailConversations(ctx, threadIds, options),
    evictMessages: (messageIds, options) => evictMailMessages(ctx, messageIds, options),
    evictByThread: (threadId, options) => evictMailByThread(ctx, threadId, options),
    evictByFolder: (folderId, options) => evictMailByFolder(ctx, folderId, options),
    evictByAccount: (accountId, options) => evictMailByAccount(ctx, accountId, options),
  };
}
