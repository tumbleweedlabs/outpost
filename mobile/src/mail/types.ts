import type { components } from '@outpost/api-client';

import type { CachedSafeMailHtmlDocument } from './safe-html-guard';

export type { CachedSafeMailHtmlDocument };

// -----------------------------------------------------------------------------
// OpenAPI Mail schema aliases (26 canonical aliases)
// -----------------------------------------------------------------------------

export type MailAccountResource = components['schemas']['MailAccountResource'];
export type MailActiveFollowUp = components['schemas']['MailActiveFollowUp'];
export type MailAddress = components['schemas']['MailAddress'];
export type MailAttachmentMeta = components['schemas']['MailAttachmentMeta'];
export type MailConversation = components['schemas']['MailConversation'];
export type MailConversationMessage = components['schemas']['MailConversationMessage'];
export type MailConversationSummary = components['schemas']['MailConversationSummary'];
export type MailDraftsViewItem = components['schemas']['MailDraftsViewItem'];
export type MailDraftsViewPage = components['schemas']['MailDraftsViewPage'];
export type MailFolderResource = components['schemas']['MailFolderResource'];
export type MailFolderSuggestionsResponse = components['schemas']['MailFolderSuggestionsResponse'];
export type MailFollowUpCounts = components['schemas']['MailFollowUpCounts'];
export type MailFollowUpListResponse = components['schemas']['MailFollowUpListResponse'];
export type MailFollowUpResource = components['schemas']['MailFollowUpResource'];
export type MailInvitation = components['schemas']['MailInvitation'];
export type MailMessageDetail = components['schemas']['MailMessageDetail'];
export type MailMessageSummary = components['schemas']['MailMessageSummary'];
export type MailMessageUnsubscribe = components['schemas']['MailMessageUnsubscribe'];
export type MailOutboxResource = components['schemas']['MailOutboxResource'];
export type MailScheduledPage = components['schemas']['MailScheduledPage'];
export type MailSnoozeCounts = components['schemas']['MailSnoozeCounts'];
export type MailUnsubscribeResource = components['schemas']['MailUnsubscribeResource'];
export type MailVIPListResponse = components['schemas']['MailVIPListResponse'];
export type MailVIPResource = components['schemas']['MailVIPResource'];
export type MailViewResource = components['schemas']['MailViewResource'];
export type SenderPhoto = components['schemas']['SenderPhoto'];

export type SenderPhotoRecord = Readonly<Record<string, SenderPhoto>>;

export const EMPTY_SENDER_PHOTOS: SenderPhotoRecord = Object.freeze({});

// -----------------------------------------------------------------------------
// Pure Mail view, selection, list, and badge value types
// -----------------------------------------------------------------------------

export type BuiltInMailViewSlug = 'vip' | 'invites' | 'notifications' | 'newsletters' | 'purchases';

export interface BuiltInMailViewOption {
  readonly id: BuiltInMailViewSlug;
  readonly name: string;
  readonly description: string;
}

export type MailUnifiedViewId =
  | 'all_inboxes'
  | 'flagged'
  | 'snoozed'
  | 'drafts'
  | 'sent'
  | 'all_mail';

export type MailBadgeMode = 'count' | 'dot' | 'off';
export type MailListSort = 'default' | 'newest';
export type MailWeekStart = 'sunday' | 'monday';
export type MailPrefetchBudget = 'short' | 'full';

export type MailSelection =
  | { readonly kind: 'unified'; readonly id: MailUnifiedViewId }
  | { readonly kind: 'follow_ups' }
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'outbox' }
  | { readonly kind: 'waiting_to_send' }
  | { readonly kind: 'mail_view'; readonly id: string }
  | { readonly kind: 'folder'; readonly id: string };

export interface EmailListItem {
  readonly id: string;
  readonly mode: 'grouped' | 'flat';
  readonly latestMessageId: string;
  /** Explicit snapshotted `msg_...` IDs for offline-safe triage (never `conversation_ids`). */
  readonly messageIds: readonly string[];
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly from: MailAddress | null;
  readonly participants: readonly MailAddress[];
  readonly subject: string;
  readonly snippet: string;
  readonly sortAt: string;
  readonly receivedAt: string;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly isPinned: boolean;
  readonly hasAttachments: boolean;
  readonly messageCount: number;
  readonly unreadCount: number;
  readonly hasDraft: boolean;
  readonly draftId: string | null;
  readonly draftSnippet: string | null;
  readonly draftUpdatedAt: string | null;
  readonly draftCount: number;
  readonly snoozedUntil: string | null;
  readonly canMoveToInbox: boolean;
  /** Optional DMARC verification flag when known on the row. Defaults to true when server evaluated. */
  readonly dmarcPassed?: boolean;
}

export interface EmailListSection {
  readonly key: string;
  readonly label: string;
  readonly kind: 'pinned' | 'date';
  readonly data: readonly EmailListItem[];
  readonly totalCount: number;
  readonly isCollapsed?: boolean;
}

export interface MailFolderNode {
  readonly folder: MailFolderResource;
  readonly children: readonly MailFolderNode[];
}

export type DrawerBadge =
  | { readonly kind: 'none' }
  | { readonly kind: 'dot'; readonly ariaLabel: string }
  | { readonly kind: 'count'; readonly text: string; readonly ariaLabel: string };

export interface MailListPageResult {
  readonly items: readonly EmailListItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
}

export interface ReadCachedMailListPageOptions {
  readonly selection: MailSelection;
  readonly grouping: boolean;
  readonly sort?: MailListSort;
  readonly cursor?: string;
  /** Number of items already loaded across prior pages (used when transitioning offline from a server cursor). */
  readonly loadedItemCount?: number;
  readonly limit?: number;
  readonly accounts?: readonly MailAccountResource[];
  readonly folders?: readonly MailFolderResource[];
}

export interface MailCachedFolderFilters {
  readonly folderId?: string;
  readonly folderIds?: readonly string[];
  readonly excludeFolderIds?: readonly string[];
  readonly isFlagged?: boolean;
  readonly emptyResult?: boolean;
}

// -----------------------------------------------------------------------------
// Pure Mail cache & offline search record types
// -----------------------------------------------------------------------------

export interface MailCachedConversationInput {
  readonly threadId: string;
  readonly accountId: string;
  readonly primaryFolderId?: string | null;
  readonly folderIds?: readonly string[];
  /**
   * When `true`, merges `folderIds` / `primaryFolderId` with any folders already
   * recorded for this thread instead of replacing them (used during multi-folder
   * background backfill so threads present in multiple folders retain every link).
   */
  readonly mergeFolderIds?: boolean;
  /**
   * Mail View IDs this conversation belongs to (`mail_cached_conversation_views`).
   * When omitted, automatically extracted from `detail.views` or `summary.views`
   * if present as an array (e.g. `mail_view_summaries`). Pass `[]` with
   * `mergeViewIds: false` (default) to clear all view links authoritatively.
   */
  readonly viewIds?: readonly string[];
  /**
   * When `true`, merges `viewIds` into existing `mail_cached_conversation_views`
   * links for this thread instead of replacing them (used on Mail View fetches
   * against older servers that omit `summary.views`).
   */
  readonly mergeViewIds?: boolean;
  readonly subject?: string | null;
  readonly latestAt?: string | null;
  readonly latestAtMs?: number;
  readonly isRead?: boolean;
  readonly isFlagged?: boolean;
  readonly summary?: unknown;
  readonly detail?: unknown;
}

export interface MailCachedConversationRecord<TSummary = unknown, TDetail = unknown> {
  readonly threadId: string;
  readonly accountId: string;
  readonly primaryFolderId: string;
  readonly folderIds: readonly string[];
  readonly subject: string;
  readonly latestAt: string;
  readonly latestAtMs: number;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly summary: TSummary | null;
  readonly detail: TDetail | null;
  readonly cachedAt: string;
}

export interface ListCachedMailConversationsOptions {
  readonly accountId?: string;
  readonly folderId?: string;
  readonly folderIds?: readonly string[];
  readonly excludeFolderIds?: readonly string[];
  readonly viewId?: string;
  readonly isFlagged?: boolean;
  readonly beforeMs?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MailCachedMessageInput {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly dateIso?: string | null;
  readonly dateMs?: number;
  readonly isRead?: boolean;
  readonly isFlagged?: boolean;
  /**
   * Mail View IDs this message belongs to (`mail_cached_message_views`).
   * When omitted, automatically extracted from `detail.views` or `summary.views`
   * if present as an array. Pass `[]` with `mergeViewIds: false` (default) to
   * clear all view links authoritatively.
   */
  readonly viewIds?: readonly string[];
  /**
   * When `true`, merges `viewIds` into existing `mail_cached_message_views`
   * links for this message instead of replacing them.
   */
  readonly mergeViewIds?: boolean;
  readonly summary?: unknown;
  readonly detail?: unknown;
  /** Strictly `load_remote=false` (`securityPolicy.mode === 'blocked'`) HTML document. */
  readonly safeHtml?: CachedSafeMailHtmlDocument | null;
}

export interface MailCachedMessageRecord<TSummary = unknown, TDetail = unknown> {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly dateIso: string;
  readonly dateMs: number;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly summary: TSummary | null;
  readonly detail: TDetail | null;
  readonly safeHtml: CachedSafeMailHtmlDocument | null;
  readonly cachedAt: string;
}

export interface ListCachedMailMessagesOptions {
  readonly accountId?: string;
  readonly folderId?: string;
  readonly folderIds?: readonly string[];
  readonly excludeFolderIds?: readonly string[];
  readonly viewId?: string;
  readonly threadId?: string;
  readonly isFlagged?: boolean;
  readonly beforeMs?: number;
  readonly order?: 'asc' | 'desc';
  readonly limit?: number;
  readonly offset?: number;
}

export interface MailSearchItemInput {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName?: string | null;
  readonly senderAddress?: string | null;
  readonly snippet?: string | null;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
}
