import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';

/**
 * Default LRU entry caps for session-scoped Mail write-order epoch tracking
 * within one `(Instance, User)` store instance (`ADR-0036`).
 */
export const DEFAULT_MAIL_MESSAGE_WRITE_EPOCH_MAX_ENTRIES = 4_096;
export const DEFAULT_MAIL_SAFE_HTML_WRITE_EPOCH_MAX_ENTRIES = 4_096;
export const DEFAULT_MAIL_THREAD_WRITE_EPOCH_MAX_ENTRIES = 4_096;
export const DEFAULT_MAIL_FOLDER_WRITE_EPOCH_MAX_ENTRIES = 512;
export const DEFAULT_MAIL_ACCOUNT_WRITE_EPOCH_MAX_ENTRIES = 128;
export const DEFAULT_MAIL_METADATA_WRITE_EPOCH_MAX_ENTRIES = 1_024;

/** Shared metadata epoch key for folder-link reconciliation writes (`mail-sqlite` / `mail-fetch`). */
export function mailFolderReconcileEpochKey(folderId: string): string {
  return `mail:reconcile:folder:${folderId}`;
}

/** Shared metadata epoch key for grouped Mail View conversation-link reconciliation writes. */
export function mailConversationViewReconcileEpochKey(viewId: string): string {
  return `mail:reconcile:view:conv:${viewId}`;
}

/** Shared metadata epoch key for flat Mail View message-link reconciliation writes. */
export function mailMessageViewReconcileEpochKey(viewId: string): string {
  return `mail:reconcile:view:msg:${viewId}`;
}

export interface CreateMailWriteEpochTrackerOptions {
  readonly maxMessageEntries?: number;
  readonly maxSafeHtmlEntries?: number;
  readonly maxThreadEntries?: number;
  readonly maxFolderEntries?: number;
  readonly maxAccountEntries?: number;
  readonly maxMetadataEntries?: number;
}

export interface MailWriteEpochSizes {
  readonly messages: number;
  readonly safeHtml: number;
  readonly threads: number;
  readonly folders: number;
  readonly accounts: number;
  readonly metadata: number;
}

/**
 * Session-scoped, bounded write-order epoch tracker isolated per Mail store
 * instance (`ADR-0036`).
 *
 * Covers per-message, per-message safe-HTML, per-thread, per-folder,
 * per-account, and `mail:cached:*` metadata keys so slower older GETs or
 * background prefetches never overwrite newer committed detail fetches,
 * notification-tap writes, safe-HTML clears, or sync deletes.
 *
 * Safe-HTML commits are tracked in a dedicated bounded map so concurrent
 * `fetchMessageDetail` (`safeHtml === undefined`) and `fetchMessageHtml`
 * (`saveSafeHtml`) calls never drop each other regardless of completion order,
 * while explicit `safeHtml` writes/clears and evictions advance the safe-HTML
 * epoch and block stale HTML writes.
 */
export interface MailWriteEpochTracker {
  isMessageStale(messageId: string, writeToken: FenceToken): boolean;
  getMessageCommittedToken(messageId: string): FenceToken | undefined;
  recordMessageCommitted(messageId: string, writeToken: FenceToken): void;
  recordMessagesCommitted(messageIds: readonly string[], writeToken: FenceToken): void;

  isSafeHtmlStale(messageId: string, writeToken: FenceToken): boolean;
  getSafeHtmlCommittedToken(messageId: string): FenceToken | undefined;
  recordSafeHtmlCommitted(messageId: string, writeToken: FenceToken): void;
  recordSafeHtmlsCommitted(messageIds: readonly string[], writeToken: FenceToken): void;

  isThreadStale(threadId: string, writeToken: FenceToken): boolean;
  getThreadCommittedToken(threadId: string): FenceToken | undefined;
  recordThreadCommitted(threadId: string, writeToken: FenceToken): void;
  recordThreadsCommitted(threadIds: readonly string[], writeToken: FenceToken): void;

  isFolderStale(folderId: string, writeToken: FenceToken): boolean;
  getFolderCommittedToken(folderId: string): FenceToken | undefined;
  recordFolderCommitted(folderId: string, writeToken: FenceToken): void;
  recordFoldersCommitted(folderIds: readonly string[], writeToken: FenceToken): void;

  isAccountStale(accountId: string, writeToken: FenceToken): boolean;
  getAccountCommittedToken(accountId: string): FenceToken | undefined;
  recordAccountCommitted(accountId: string, writeToken: FenceToken): void;
  recordAccountsCommitted(accountIds: readonly string[], writeToken: FenceToken): void;

  isMetadataStale(key: string, writeToken: FenceToken): boolean;
  getMetadataCommittedToken(key: string): FenceToken | undefined;
  recordMetadataCommitted(key: string, writeToken: FenceToken): void;

  clear(): void;
  sizes(): MailWriteEpochSizes;
}

export interface MailMessageFenceTarget {
  readonly messageId: string;
  readonly threadId?: string | null;
  readonly folderId?: string | null;
  readonly extraFolderIds?: readonly (string | null | undefined)[];
  readonly accountId?: string | null;
}

export interface ResolveConversationFenceInput {
  readonly threadId: string;
  readonly accountId: string;
  readonly primaryFolderId?: string | null;
  readonly folderIds?: readonly string[];
  readonly mergeFolderIds?: boolean;
  readonly existingPrimaryFolderId?: string | null;
  readonly existingFolderIds?: readonly string[];
}

export type ResolveConversationFenceResult =
  | {
      readonly keep: false;
      readonly reason: 'thread_fenced' | 'account_fenced' | 'all_folders_fenced';
    }
  | {
      readonly keep: true;
      readonly hasFolderUpdate: boolean;
      readonly forcePrimaryFolderUpdate: boolean;
      readonly primaryFolderId: string;
      readonly folderIds: readonly string[];
      readonly strippedFolderIds: readonly string[];
    };

function normalizeCap(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeKey(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function dedupeNormalized(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = normalizeKey(raw);
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

interface BoundedTokenMap {
  isStale(key: string, writeToken: FenceToken): boolean;
  get(key: string): FenceToken | undefined;
  record(key: string, writeToken: FenceToken): void;
  recordMany(keys: readonly string[], writeToken: FenceToken): void;
  clear(): void;
  size(): number;
}

/**
 * Bounded LRU token map with a monotonic evicted-floor watermark so cap
 * overflow still safely rejects strictly older tokens (`< evictedFloorToken`)
 * while same-token chunks (`===`) and newer writes (`>`) pass through.
 */
function createBoundedTokenMap(maxEntries: number): BoundedTokenMap {
  const tokens = new Map<string, FenceToken>();
  let evictedFloorToken = 0;

  function isStale(key: string, writeToken: FenceToken): boolean {
    const cleanKey = normalizeKey(key);
    if (!cleanKey) {
      return false;
    }
    const committed = tokens.get(cleanKey);
    if (committed !== undefined) {
      return writeToken < committed;
    }
    return evictedFloorToken > 0 && writeToken < evictedFloorToken;
  }

  function get(key: string): FenceToken | undefined {
    const cleanKey = normalizeKey(key);
    return cleanKey ? tokens.get(cleanKey) : undefined;
  }

  function record(key: string, writeToken: FenceToken): void {
    const cleanKey = normalizeKey(key);
    if (!cleanKey || !Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    const existing = tokens.get(cleanKey);
    const effectiveToken = existing !== undefined && existing > writeToken ? existing : writeToken;
    tokens.delete(cleanKey);
    tokens.set(cleanKey, effectiveToken);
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

  function recordMany(keys: readonly string[], writeToken: FenceToken): void {
    if (!Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    for (const key of keys) {
      record(key, writeToken);
    }
  }

  function clear(): void {
    tokens.clear();
    evictedFloorToken = 0;
  }

  return {
    isStale,
    get,
    record,
    recordMany,
    clear,
    size: () => tokens.size,
  };
}

/**
 * Instantiates a fresh, per-store-instance bounded `MailWriteEpochTracker`.
 */
export function createMailWriteEpochTracker(
  options?: CreateMailWriteEpochTrackerOptions,
): MailWriteEpochTracker {
  const messageTokens = createBoundedTokenMap(
    normalizeCap(options?.maxMessageEntries, DEFAULT_MAIL_MESSAGE_WRITE_EPOCH_MAX_ENTRIES),
  );
  const safeHtmlTokens = createBoundedTokenMap(
    normalizeCap(options?.maxSafeHtmlEntries, DEFAULT_MAIL_SAFE_HTML_WRITE_EPOCH_MAX_ENTRIES),
  );
  const threadTokens = createBoundedTokenMap(
    normalizeCap(options?.maxThreadEntries, DEFAULT_MAIL_THREAD_WRITE_EPOCH_MAX_ENTRIES),
  );
  const folderTokens = createBoundedTokenMap(
    normalizeCap(options?.maxFolderEntries, DEFAULT_MAIL_FOLDER_WRITE_EPOCH_MAX_ENTRIES),
  );
  const accountTokens = createBoundedTokenMap(
    normalizeCap(options?.maxAccountEntries, DEFAULT_MAIL_ACCOUNT_WRITE_EPOCH_MAX_ENTRIES),
  );
  const metadataTokens = createBoundedTokenMap(
    normalizeCap(options?.maxMetadataEntries, DEFAULT_MAIL_METADATA_WRITE_EPOCH_MAX_ENTRIES),
  );

  function clear(): void {
    messageTokens.clear();
    safeHtmlTokens.clear();
    threadTokens.clear();
    folderTokens.clear();
    accountTokens.clear();
    metadataTokens.clear();
  }

  return {
    isMessageStale: messageTokens.isStale,
    getMessageCommittedToken: messageTokens.get,
    recordMessageCommitted: messageTokens.record,
    recordMessagesCommitted: messageTokens.recordMany,

    isSafeHtmlStale: safeHtmlTokens.isStale,
    getSafeHtmlCommittedToken: safeHtmlTokens.get,
    recordSafeHtmlCommitted: safeHtmlTokens.record,
    recordSafeHtmlsCommitted: safeHtmlTokens.recordMany,

    isThreadStale: threadTokens.isStale,
    getThreadCommittedToken: threadTokens.get,
    recordThreadCommitted: threadTokens.record,
    recordThreadsCommitted: threadTokens.recordMany,

    isFolderStale: folderTokens.isStale,
    getFolderCommittedToken: folderTokens.get,
    recordFolderCommitted: folderTokens.record,
    recordFoldersCommitted: folderTokens.recordMany,

    isAccountStale: accountTokens.isStale,
    getAccountCommittedToken: accountTokens.get,
    recordAccountCommitted: accountTokens.record,
    recordAccountsCommitted: accountTokens.recordMany,

    isMetadataStale: metadataTokens.isStale,
    getMetadataCommittedToken: metadataTokens.get,
    recordMetadataCommitted: metadataTokens.record,

    clear,
    sizes: () => ({
      messages: messageTokens.size(),
      safeHtml: safeHtmlTokens.size(),
      threads: threadTokens.size(),
      folders: folderTokens.size(),
      accounts: accountTokens.size(),
      metadata: metadataTokens.size(),
    }),
  };
}

/**
 * Parent-aware `'mail'` tombstone fence check for a message or safe-HTML write.
 * Returns `true` when the message itself or any known parent (`threadId`,
 * `folderId`, or `accountId`) is fenced at or after `fetchToken`.
 */
export function isMailMessageFenced(
  fences: TombstoneFenceRegistry,
  target: MailMessageFenceTarget,
  fetchToken: FenceToken,
): boolean {
  const messageId = normalizeKey(target.messageId);
  if (messageId && fences.isIdFenced('mail', messageId, fetchToken)) {
    return true;
  }
  const threadId = normalizeKey(target.threadId);
  if (threadId && fences.isIdFenced('mail', threadId, fetchToken)) {
    return true;
  }
  const accountId = normalizeKey(target.accountId);
  if (accountId && fences.isIdFenced('mail', accountId, fetchToken)) {
    return true;
  }
  const folderId = normalizeKey(target.folderId);
  if (folderId && fences.isIdFenced('mail', folderId, fetchToken)) {
    return true;
  }
  if (target.extraFolderIds) {
    for (const extra of target.extraFolderIds) {
      const clean = normalizeKey(extra);
      if (clean && fences.isIdFenced('mail', clean, fetchToken)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluates all three parent-aware multi-folder conversation upsert survival
 * rules against `'mail'` tombstone fences inside a write transaction:
 *
 * 1. Strip any fenced `folder_id` links across incoming links and
 *    `mergeFolderIds`, promoting `primaryFolderId` to the first remaining
 *    unfenced folder.
 * 2. Skip the row only if `thread_id` or `account_id` is fenced, or if it
 *    carried folders and zero unfenced folders remain.
 * 3. Always keep folderless Mail View rows (`primaryFolderId = ''`,
 *    `folderIds = []`) unless `thread_id` or `account_id` is fenced.
 */
export function resolveConversationFoldersWithFence(
  fences: TombstoneFenceRegistry,
  input: ResolveConversationFenceInput,
  fetchToken: FenceToken,
): ResolveConversationFenceResult {
  const threadId = normalizeKey(input.threadId);
  const accountId = normalizeKey(input.accountId);

  if (threadId && fences.isIdFenced('mail', threadId, fetchToken)) {
    return { keep: false, reason: 'thread_fenced' };
  }
  if (accountId && fences.isIdFenced('mail', accountId, fetchToken)) {
    return { keep: false, reason: 'account_fenced' };
  }

  const rawPrimaryFolderId = normalizeKey(input.primaryFolderId);
  const inputFolderIds = dedupeNormalized([
    ...(rawPrimaryFolderId ? [rawPrimaryFolderId] : []),
    ...(input.folderIds ?? []),
  ]);
  const hasFolderUpdate = input.folderIds !== undefined || rawPrimaryFolderId.length > 0;

  if (!hasFolderUpdate) {
    return {
      keep: true,
      hasFolderUpdate: false,
      forcePrimaryFolderUpdate: false,
      primaryFolderId: '',
      folderIds: [],
      strippedFolderIds: [],
    };
  }

  const existingFolderIds = dedupeNormalized(input.existingFolderIds ?? []);
  const existingPrimaryFolderId = normalizeKey(input.existingPrimaryFolderId);
  const candidateFolderIds = input.mergeFolderIds
    ? dedupeNormalized([...existingFolderIds, ...inputFolderIds])
    : inputFolderIds;

  const unfencedFolderIds: string[] = [];
  const strippedFolderIds: string[] = [];
  for (const folderId of candidateFolderIds) {
    if (fences.isIdFenced('mail', folderId, fetchToken)) {
      strippedFolderIds.push(folderId);
    } else {
      unfencedFolderIds.push(folderId);
    }
  }

  // Rule 2: skip only if incoming carried folders and zero unfenced folders remain.
  if (inputFolderIds.length > 0 && unfencedFolderIds.length === 0) {
    return { keep: false, reason: 'all_folders_fenced' };
  }

  // Rule 1 & Rule 3: promote `primaryFolderId` when fenced; preserve folderless rows.
  const rawPrimaryFenced =
    rawPrimaryFolderId.length > 0 && fences.isIdFenced('mail', rawPrimaryFolderId, fetchToken);
  const existingPrimaryFenced =
    existingPrimaryFolderId.length > 0 &&
    fences.isIdFenced('mail', existingPrimaryFolderId, fetchToken);

  let resolvedPrimaryFolderId = '';
  let forcePrimaryFolderUpdate = false;

  if (rawPrimaryFolderId.length > 0 && !rawPrimaryFenced) {
    resolvedPrimaryFolderId = rawPrimaryFolderId;
  } else if (rawPrimaryFenced) {
    resolvedPrimaryFolderId = unfencedFolderIds[0] ?? '';
    forcePrimaryFolderUpdate = true;
  } else if (existingPrimaryFenced) {
    resolvedPrimaryFolderId = unfencedFolderIds[0] ?? '';
    forcePrimaryFolderUpdate = true;
  } else if (existingPrimaryFolderId.length > 0) {
    // Preserve existing unfenced `primary_folder_id` when incoming omitted primaryFolderId.
    resolvedPrimaryFolderId = '';
  } else if (strippedFolderIds.length > 0 && unfencedFolderIds.length > 0) {
    resolvedPrimaryFolderId = unfencedFolderIds[0]!;
  } else {
    resolvedPrimaryFolderId = '';
  }

  return {
    keep: true,
    hasFolderUpdate: true,
    forcePrimaryFolderUpdate,
    primaryFolderId: resolvedPrimaryFolderId,
    folderIds: unfencedFolderIds,
    strippedFolderIds,
  };
}
