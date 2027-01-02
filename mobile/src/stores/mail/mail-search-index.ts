import {
  DEFAULT_MAIL_SEARCH_RETENTION_CAP,
  parseMailTimestampMs,
  type MailSearchItemInput,
} from '../../mail/domain';
import { DEFAULT_FTS_WRITE_CHUNK_SIZE } from '../../storage/cache-db';
import type { SqliteTransaction } from '../../storage/types';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type { StoreWriteSkipReason } from '../core/types';
import { MAIL_WRITE_LANE, type MailBatchWriteOptions, type MailSqliteContext } from './mail-sqlite';
import {
  DEFAULT_MAIL_MESSAGE_WRITE_EPOCH_MAX_ENTRIES,
  isMailMessageFenced,
  type MailWriteEpochTracker,
} from './mail-write-epoch';

/**
 * Structural input matching `@outpost/api-client`'s `MailMessageSummary`,
 * `MailMessageDetail`, and `MailConversationMessage`.
 */
export interface MailMessageIndexSource {
  readonly id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly snippet?: string | null;
  readonly received_at?: string | null;
  readonly sent_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

/**
 * Structural input matching `@outpost/api-client`'s `MailConversationSummary`.
 */
export interface MailConversationSummaryIndexSource {
  readonly id: string;
  readonly latest_message_id: string;
  readonly account_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly participants?:
    | readonly { readonly name?: string | null; readonly address?: string | null }[]
    | null;
  readonly snippet?: string | null;
  readonly latest_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

export interface MailSearchUpsertOptions extends MailBatchWriteOptions {
  /** Bounded retention cap for cached Mail search rows (defaults to `5_000`). */
  readonly maxMailItems?: number;
}

export interface MailSearchUpsertConversationsOptions extends MailSearchUpsertOptions {
  /**
   * Folder ID for folder-scoped conversation lists, or `''` / omitted for
   * grouped Unified View and Mail View rows (preserving empty `folder_id`).
   */
  readonly folderId?: string;
}

export interface MailSearchUpsertTxOptions {
  readonly fences: TombstoneFenceRegistry;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writeToken: FenceToken;
  readonly indexedAt: string;
  /** When `true`, enforces the retention cap inside this transaction after upserts. */
  readonly enforceRetentionCap?: boolean;
  /** Bounded retention cap when `enforceRetentionCap` is `true` (defaults to `5_000`). */
  readonly maxMailItems?: number;
}

export interface MailSearchUpsertTxResult {
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly evictedByCapCount: number;
  readonly committedMessageIds: readonly string[];
}

export interface MailSearchUpsertResult {
  readonly ok: boolean;
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly evictedByCapCount: number;
  readonly chunksCommitted: number;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

export interface MailSearchIndexer {
  upsertSearchItems(
    items: readonly MailSearchItemInput[],
    options?: MailSearchUpsertOptions,
  ): Promise<MailSearchUpsertResult>;
  upsertSearchFromConversations(
    conversations: readonly MailConversationSummaryIndexSource[],
    options?: MailSearchUpsertConversationsOptions,
  ): Promise<MailSearchUpsertResult>;
  upsertSearchFromMessages(
    messages: readonly MailMessageIndexSource[],
    options?: MailSearchUpsertOptions,
  ): Promise<MailSearchUpsertResult>;
}

// -----------------------------------------------------------------------------
// Session-isolated bounded search write-order epoch map (keyed by `writeEpoch`)
// -----------------------------------------------------------------------------

interface BoundedSearchEpoch {
  isStale(messageId: string, writeToken: FenceToken): boolean;
  recordMany(messageIds: readonly string[], writeToken: FenceToken): void;
}

function createBoundedSearchEpoch(maxEntries: number): BoundedSearchEpoch {
  const tokens = new Map<string, FenceToken>();
  let evictedFloorToken = 0;

  return {
    isStale(messageId: string, writeToken: FenceToken): boolean {
      const committed = tokens.get(messageId);
      if (committed !== undefined) {
        return writeToken < committed;
      }
      return evictedFloorToken > 0 && writeToken < evictedFloorToken;
    },
    recordMany(messageIds: readonly string[], writeToken: FenceToken): void {
      if (!Number.isFinite(writeToken) || writeToken <= 0) {
        return;
      }
      for (const messageId of messageIds) {
        if (!messageId) {
          continue;
        }
        const existing = tokens.get(messageId);
        const effective = existing !== undefined && existing > writeToken ? existing : writeToken;
        tokens.delete(messageId);
        tokens.set(messageId, effective);
        while (tokens.size > maxEntries) {
          const oldest = tokens.entries().next();
          if (oldest.done) {
            break;
          }
          const [oldestKey, oldestToken] = oldest.value;
          tokens.delete(oldestKey);
          if (oldestToken > evictedFloorToken) {
            evictedFloorToken = oldestToken;
          }
        }
      }
    },
  };
}

/**
 * Isolated per-store-instance FTS5 search write-order epochs keyed by the
 * store's `MailWriteEpochTracker` (`ADR-0036`), keeping FTS5 ordering
 * independent of `mail_cached_messages.detail_json` commits so a conversation
 * list search write never blocks a concurrent `fetchMessageDetail` while still
 * preventing older search writes from overwriting newer search writes.
 */
const searchEpochsByTracker = new WeakMap<MailWriteEpochTracker, BoundedSearchEpoch>();

function getSearchEpoch(writeEpoch: MailWriteEpochTracker): BoundedSearchEpoch {
  let state = searchEpochsByTracker.get(writeEpoch);
  if (!state) {
    state = createBoundedSearchEpoch(DEFAULT_MAIL_MESSAGE_WRITE_EPOCH_MAX_ENTRIES);
    searchEpochsByTracker.set(writeEpoch, state);
  }
  return state;
}

function normalizeRetentionCap(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_MAIL_SEARCH_RETENTION_CAP;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeFtsChunkSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_FTS_WRITE_CHUNK_SIZE;
  }
  return Math.max(1, Math.floor(raw));
}

// -----------------------------------------------------------------------------
// Pure mappers for conversation summaries & message records
// -----------------------------------------------------------------------------

export function mapMailMessagesToSearchItems(
  messages: readonly MailMessageIndexSource[],
): MailSearchItemInput[] {
  return messages.map((msg) => ({
    messageId: msg.id,
    threadId: msg.thread_id,
    accountId: msg.account_id,
    folderId: msg.folder_id,
    subject: msg.subject,
    senderName: msg.from?.name ?? '',
    senderAddress: msg.from?.address ?? '',
    snippet: msg.snippet ?? '',
    date: msg.sort_at || msg.received_at || msg.sent_at || '',
    isRead: msg.is_read,
    isStarred: msg.is_flagged,
    hasAttachments: msg.has_attachments,
  }));
}

export function mapMailConversationsToSearchItems(
  conversations: readonly MailConversationSummaryIndexSource[],
  folderId = '',
): MailSearchItemInput[] {
  const cleanFolderId = folderId.trim();
  return conversations.map((conv) => {
    const primarySender = conv.from ?? conv.participants?.[0] ?? null;
    return {
      messageId: conv.latest_message_id,
      threadId: conv.id,
      accountId: conv.account_id,
      folderId: cleanFolderId,
      subject: conv.subject,
      senderName: primarySender?.name ?? '',
      senderAddress: primarySender?.address ?? '',
      snippet: conv.snippet ?? '',
      date: conv.sort_at || conv.latest_at || '',
      isRead: conv.is_read,
      isStarred: conv.is_flagged,
      hasAttachments: conv.has_attachments,
    };
  });
}

// -----------------------------------------------------------------------------
// Inline-tx FTS5 upsert & retention-cap primitives
// -----------------------------------------------------------------------------

/**
 * Enforces the bounded Mail FTS5 retention cap inside an active SQLite
 * transaction, retaining the newest `maxMailItems` rows ordered by
 * `date_ms DESC, indexed_at DESC, message_id ASC`.
 *
 * Intentionally NEVER fences evicted message IDs so older mail remains
 * indexable/loadable on demand.
 */
export async function enforceMailSearchRetentionCapTx(
  tx: SqliteTransaction,
  maxMailItems: number = DEFAULT_MAIL_SEARCH_RETENTION_CAP,
): Promise<number> {
  const cap = normalizeRetentionCap(maxMailItems);
  const countRow = await tx.getFirst<{ readonly count: number }>(
    'SELECT COUNT(*) AS count FROM mail_search_items',
  );
  const total = Number(countRow?.count ?? 0);
  if (total <= cap) {
    return 0;
  }
  const result = await tx.run(
    `DELETE FROM mail_search_items
     WHERE fts_rowid NOT IN (
       SELECT fts_rowid
       FROM mail_search_items
       ORDER BY date_ms DESC, indexed_at DESC, message_id ASC
       LIMIT ?
     )`,
    [cap],
  );
  return result.changes;
}

/**
 * Upserts Mail search items inside an active SQLite transaction (triggering
 * `mail_search_fts` inserts/updates via schema v6 triggers) with parent-aware
 * `'mail'` tombstone fence checks, write-order epoch checks, snippet indexing
 * and reindex updates, empty-`folder_id` preservation for Unified/Mail View
 * rows (never downgrading a known non-empty `folder_id` to `''`), and optional
 * retention-cap enforcement.
 */
export async function upsertMailSearchItemsTx(
  tx: SqliteTransaction,
  items: readonly MailSearchItemInput[],
  options: MailSearchUpsertTxOptions,
): Promise<MailSearchUpsertTxResult> {
  const { fences, writeEpoch, writeToken, indexedAt } = options;
  const searchEpoch = getSearchEpoch(writeEpoch);

  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  const committedMessageIds: string[] = [];

  for (const item of items) {
    const messageId = item.messageId.trim();
    if (!messageId) {
      continue;
    }
    const threadId = item.threadId.trim();
    const accountId = item.accountId.trim();
    const folderId = (item.folderId ?? '').trim();

    if (
      isMailMessageFenced(
        fences,
        {
          messageId,
          threadId,
          accountId,
          folderId: folderId || undefined,
        },
        writeToken,
      )
    ) {
      skippedFencedCount += 1;
      continue;
    }

    if (
      searchEpoch.isStale(messageId, writeToken) ||
      writeEpoch.isMessageStale(messageId, writeToken) ||
      (threadId.length > 0 && writeEpoch.isThreadStale(threadId, writeToken)) ||
      (folderId.length > 0 && writeEpoch.isFolderStale(folderId, writeToken)) ||
      (accountId.length > 0 && writeEpoch.isAccountStale(accountId, writeToken))
    ) {
      skippedStaleCount += 1;
      continue;
    }

    const dateIso = (item.date ?? '').trim();
    const dateMs = parseMailTimestampMs(dateIso);

    await tx.run(
      `INSERT INTO mail_search_items (
        message_id,
        thread_id,
        account_id,
        folder_id,
        subject,
        sender_name,
        sender_address,
        snippet,
        date_iso,
        date_ms,
        is_read,
        is_starred,
        has_attachments,
        indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        thread_id = CASE
          WHEN excluded.thread_id <> '' THEN excluded.thread_id
          ELSE mail_search_items.thread_id
        END,
        account_id = CASE
          WHEN excluded.account_id <> '' THEN excluded.account_id
          ELSE mail_search_items.account_id
        END,
        folder_id = CASE
          WHEN excluded.folder_id <> '' THEN excluded.folder_id
          ELSE mail_search_items.folder_id
        END,
        subject = excluded.subject,
        sender_name = excluded.sender_name,
        sender_address = excluded.sender_address,
        snippet = excluded.snippet,
        date_iso = excluded.date_iso,
        date_ms = excluded.date_ms,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        has_attachments = excluded.has_attachments,
        indexed_at = excluded.indexed_at`,
      [
        messageId,
        threadId,
        accountId,
        folderId,
        (item.subject ?? '').trim(),
        (item.senderName ?? '').trim(),
        (item.senderAddress ?? '').trim(),
        (item.snippet ?? '').trim(),
        dateIso,
        dateMs,
        item.isRead ? 1 : 0,
        item.isStarred ? 1 : 0,
        item.hasAttachments ? 1 : 0,
        indexedAt,
      ],
    );

    writtenCount += 1;
    committedMessageIds.push(messageId);
  }

  let evictedByCapCount = 0;
  if (options.enforceRetentionCap && writtenCount > 0) {
    evictedByCapCount = await enforceMailSearchRetentionCapTx(tx, options.maxMailItems);
  }

  return {
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
    evictedByCapCount,
    committedMessageIds,
  };
}

/**
 * Records committed Mail FTS5 message IDs in the store's isolated search
 * write-order epoch tracker. Call strictly AFTER the SQLite transaction commits.
 */
export function recordMailSearchItemsCommitted(
  writeEpoch: MailWriteEpochTracker,
  messageIds: readonly string[],
  writeToken: FenceToken,
): void {
  if (messageIds.length === 0) {
    return;
  }
  getSearchEpoch(writeEpoch).recordMany(messageIds, writeToken);
}

// -----------------------------------------------------------------------------
// Queue-backed Mail FTS5 upsert operations (`useFtsLane: true`)
// -----------------------------------------------------------------------------

/**
 * Upserts Mail search metadata into `mail_search_items` / `mail_search_fts` via
 * `StoreWriteQueue.runChunked` with `useFtsLane: true`, enforcing rebuild
 * generation, parent-aware `'mail'` tombstone fences, write-order epochs,
 * disk-full containment, and `DEFAULT_MAIL_SEARCH_RETENTION_CAP` (5,000 rows).
 */
export async function upsertMailSearchItems(
  ctx: MailSqliteContext,
  items: readonly MailSearchItemInput[],
  options?: MailSearchUpsertOptions,
): Promise<MailSearchUpsertResult> {
  if (items.length === 0) {
    return {
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    };
  }

  const writeToken = options?.writeToken ?? ctx.core.fences.captureFetchToken();
  const indexedAt = options?.now ?? new Date().toISOString();
  const maxMailItems = normalizeRetentionCap(options?.maxMailItems);
  const chunkSize = normalizeFtsChunkSize(options?.chunkSize);

  let totalWritten = 0;
  let totalSkippedFenced = 0;
  let totalSkippedStale = 0;
  let totalEvictedByCap = 0;
  let lastChunkResult: MailSearchUpsertTxResult | null = null;

  const outcome = await ctx.core.queue.runChunked({
    laneKey: MAIL_WRITE_LANE,
    useFtsLane: true,
    priority: options?.priority ?? 'background',
    expectedGeneration: options?.expectedGeneration,
    signal: options?.signal,
    diskFullGuard: options?.diskFullGuard,
    chunkSize,
    items,
    writeChunk: async (tx, chunk, meta) => {
      const chunkRes = await upsertMailSearchItemsTx(tx, chunk, {
        fences: ctx.core.fences,
        writeEpoch: ctx.writeEpoch,
        writeToken,
        indexedAt,
        enforceRetentionCap: false,
      });

      let evicted = 0;
      if (meta.isLastChunk && totalWritten + chunkRes.writtenCount > 0) {
        evicted = await enforceMailSearchRetentionCapTx(tx, maxMailItems);
      }

      lastChunkResult = {
        ...chunkRes,
        evictedByCapCount: evicted,
      };
    },
    onChunkCommitted: () => {
      if (!lastChunkResult) {
        return;
      }
      totalWritten += lastChunkResult.writtenCount;
      totalSkippedFenced += lastChunkResult.skippedFencedCount;
      totalSkippedStale += lastChunkResult.skippedStaleCount;
      totalEvictedByCap += lastChunkResult.evictedByCapCount;
      recordMailSearchItemsCommitted(
        ctx.writeEpoch,
        lastChunkResult.committedMessageIds,
        writeToken,
      );
      lastChunkResult = null;
    },
  });

  return {
    ok: outcome.ok,
    writtenCount: totalWritten,
    skippedFencedCount: totalSkippedFenced,
    skippedStaleCount: totalSkippedStale,
    evictedByCapCount: totalEvictedByCap,
    chunksCommitted: outcome.chunksCommitted,
    stoppedReason: outcome.stoppedReason,
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  };
}

/**
 * Indexes Mail conversation summaries into `mail_search_items` / `mail_search_fts`
 * on the FTS5 lane (`folderId` defaults to `''` for Unified / Mail View rows).
 */
export function upsertMailSearchFromConversations(
  ctx: MailSqliteContext,
  conversations: readonly MailConversationSummaryIndexSource[],
  options?: MailSearchUpsertConversationsOptions,
): Promise<MailSearchUpsertResult> {
  if (conversations.length === 0) {
    return Promise.resolve({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    });
  }
  const items = mapMailConversationsToSearchItems(conversations, options?.folderId ?? '');
  return upsertMailSearchItems(ctx, items, options);
}

/**
 * Indexes Mail message summaries/details into `mail_search_items` / `mail_search_fts`
 * on the FTS5 lane.
 */
export function upsertMailSearchFromMessages(
  ctx: MailSqliteContext,
  messages: readonly MailMessageIndexSource[],
  options?: MailSearchUpsertOptions,
): Promise<MailSearchUpsertResult> {
  if (messages.length === 0) {
    return Promise.resolve({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    });
  }
  const items = mapMailMessagesToSearchItems(messages);
  return upsertMailSearchItems(ctx, items, options);
}

/**
 * Creates a bound `MailSearchIndexer` scoped to one `(Instance, User)` Mail
 * store instance (`ADR-0036`).
 */
export function createMailSearchIndexer(ctx: MailSqliteContext): MailSearchIndexer {
  return {
    upsertSearchItems: (items, options) => upsertMailSearchItems(ctx, items, options),
    upsertSearchFromConversations: (conversations, options) =>
      upsertMailSearchFromConversations(ctx, conversations, options),
    upsertSearchFromMessages: (messages, options) =>
      upsertMailSearchFromMessages(ctx, messages, options),
  };
}
