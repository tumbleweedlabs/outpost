import type { MailListSort } from './types';

/**
 * TanStack Query keys rooted under `['mail']` so `mobile/src/sync/invalidation.ts`
 * refreshes automatically via delta sync (`/api/v1/sync/changes`) and foreground
 * SSE (`item.changed`).
 *
 * Kept free of React, React Native, Expo, TanStack Query, `screens/`,
 * `components/`, `sync/`, `storage/`, `stores/`, and `queue/` imports so
 * `stores.mail`, prefetch bridges, notification routing, Email screens, and
 * Node tests share one canonical key & constant module.
 */
export const MAIL_QUERY_KEYS = {
  root: ['mail'] as const,
  accounts: ['mail', 'accounts'] as const,
  folders: ['mail', 'folders'] as const,
  views: ['mail', 'views'] as const,
  followUps: ['mail', 'follow-ups'] as const,
  followUpCounts: ['mail', 'follow-ups', 'counts'] as const,
  snoozeCounts: ['mail', 'snoozes', 'counts'] as const,
  draftsView: ['mail', 'drafts', 'view'] as const,
  scheduled: ['mail', 'scheduled'] as const,
  outbox: ['mail', 'outbox'] as const,
  remoteImageSenders: ['mail', 'remote-image-senders'] as const,
  vips: ['mail', 'vips'] as const,
  senderPhotosPrefix: ['mail', 'sender-photos'] as const,
  senderPhotos: (key: string) => ['mail', 'sender-photos', key] as const,
  conversation: (threadId: string) => ['mail', 'conversation', threadId] as const,
  message: (messageId: string) => ['mail', 'message', messageId] as const,
  messageHtml: (messageId: string, loadRemote: boolean) =>
    ['mail', 'message-html', messageId, loadRemote ? 'remote' : 'blocked'] as const,
  invitation: (messageId: string) => ['mail', 'invitation', messageId] as const,
  folderSuggestions: (key: string) => ['mail', 'folder-suggestions', key] as const,
  list: (selectionKey: string, grouping: boolean, sort: MailListSort) =>
    ['mail', 'list', selectionKey, grouping ? 'grouped' : 'flat', sort] as const,
};

export const CACHE_MAIL_CURSOR_PREFIX = 'cache:';

/** Returns `true` when `cursor` is a device-local cache offset marker that must never be sent to the server. */
export function isCacheMailCursor(cursor?: string | null): boolean {
  return typeof cursor === 'string' && cursor.startsWith(CACHE_MAIL_CURSOR_PREFIX);
}

/**
 * Resolves the integer pagination offset for an offline Mail list read.
 * Handles both `cache:<offset>` markers and live server cursors encountered
 * after transitioning offline (falling back to `loadedItemCount`).
 */
export function parseCacheMailOffsetCursor(cursor?: string, loadedItemCount?: number): number {
  if (!cursor) {
    return 0;
  }
  if (isCacheMailCursor(cursor)) {
    const parsed = Number.parseInt(cursor.slice(CACHE_MAIL_CURSOR_PREFIX.length), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (loadedItemCount !== undefined && Number.isFinite(loadedItemCount) && loadedItemCount > 0) {
    return Math.floor(loadedItemCount);
  }
  return 0;
}

// -----------------------------------------------------------------------------
// Canonical `cache_values` keys for Mail metadata & safe-HTML fallback
// -----------------------------------------------------------------------------

export const MAIL_CACHED_ACCOUNTS_KEY = 'mail:cached:accounts';
export const MAIL_CACHED_FOLDERS_KEY = 'mail:cached:folders';
export const MAIL_CACHED_VIEWS_KEY = 'mail:cached:views';
export const MAIL_CACHED_FOLLOW_UP_COUNTS_KEY = 'mail:cached:follow-ups:counts';
export const MAIL_CACHED_SNOOZE_COUNTS_KEY = 'mail:cached:snoozes:counts';
export const MAIL_CACHED_VIPS_KEY = 'mail:cached:vips';
export const MAIL_CACHED_FOLLOW_UPS_KEY = 'mail:cached:follow-ups';
export const MAIL_CACHED_DRAFTS_VIEW_KEY = 'mail:cached:drafts:view';
export const MAIL_CACHED_SCHEDULED_KEY = 'mail:cached:scheduled';
export const MAIL_CACHED_OUTBOX_KEY = 'mail:cached:outbox';

export function mailHtmlCacheKey(workspaceId: string, messageId: string): string {
  return `mail:html:${workspaceId}:${messageId}`;
}

export function mailFolderBackfillStateKey(folderId: string): string {
  return `mail:prefetch:folder:${folderId.trim()}`;
}

// -----------------------------------------------------------------------------
// Mail prefetch & search retention constants
// -----------------------------------------------------------------------------

/** Bounded retention cap for cached Mail FTS5 search metadata rows. */
export const DEFAULT_MAIL_SEARCH_RETENTION_CAP = 5_000;
/** Default server Local-Copy Window when an account omits `local_copy_window` (`90d`). */
export const DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS = 90;
/** Hard 1-year mobile prefetch ceiling even when an account's server window is `"all"`. */
export const MOBILE_MAIL_PREFETCH_MAX_DAYS = 365;
/** Page size for folder backfill pagination (no artificial total count or byte cap). */
export const MAIL_PREFETCH_PAGE_SIZE = 50;
/**
 * Daytime `BGAppRefreshTask` (~30s) pacing limits for hydrating newest thread/message
 * details & safe HTML. Not an account cap: `BGProcessingTask` / `PeriodicWorkRequest`
 * (`budget: 'full'`) backfills the entire Local-Copy Window (up to 1 year) over time.
 */
export const SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT = 15;
export const SHORT_BUDGET_NEWEST_MESSAGE_LIMIT = 25;
