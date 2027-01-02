import {
  newIdempotencyKey,
  recordQuerySeq,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import {
  BUILT_IN_MAIL_VIEWS,
  BUILT_IN_MAIL_VIEW_ORDER,
  CACHE_MAIL_CURSOR_PREFIX,
  EMPTY_SENDER_PHOTOS,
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
  MAIL_QUERY_KEYS,
  UNIFIED_VIEW_ITEMS,
  allInboxesUnreadCount,
  buildMailFolderTree,
  canOverrideMailView,
  computeMinNonPinnedTimestampMs,
  defaultMailSelection,
  folderDisplayLabel,
  followUpDrawerBadge,
  formatEmailTimestamp as formatEmailTimestampPure,
  groupEmailListItems,
  isCacheMailCursor,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  isProtectedFolder,
  mailViewDrawerBadge,
  normalizeCachedConversationRecord,
  normalizeCachedMessageRecord,
  normalizeConversationSummary,
  normalizeMessageSummary,
  orderMailViews,
  parseCacheMailOffsetCursor,
  parseMailTimestampMs,
  resolveCachedMailFolderFilters,
  resolveEffectiveMailLatestAt,
  resolveFolderRole,
  selectionTitle,
  serializeMailSelection,
  shouldGroupByDate,
  sortOfflineEmailItems,
  type BuiltInMailViewOption,
  type BuiltInMailViewSlug,
  type DrawerBadge,
  type EmailListItem,
  type EmailListSection,
  type GroupEmailListOptions,
  type MailAccountResource,
  type MailActiveFollowUp,
  type MailAddress,
  type MailAttachmentMeta,
  type MailBadgeMode,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewItem,
  type MailDraftsViewPage,
  type MailFolderNode,
  type MailFolderResource,
  type MailFolderSuggestionsResponse,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailFollowUpResource,
  type MailInvitation,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailMessageUnsubscribe,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSelection,
  type MailSnoozeCounts,
  type MailUnifiedViewId,
  type MailUnsubscribeResource,
  type MailVIPListResponse,
  type MailVIPResource,
  type MailViewResource,
  type MailWeekStart,
  type ReadCachedMailListPageOptions,
  type SenderPhoto,
  type SenderPhotoRecord,
} from '../../mail/domain';
import { personAvatarHue, personAvatarSwatch } from '../../surfaces/person-avatar-color';
import { APP_DRAWER_EDGE_SWIPE_WIDTH } from '../../navigation/drawer-motion-math';
import {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  enqueueMailSnooze,
  enqueueMailTriageAction,
  type MailDraftCreatePayload,
  type MailDraftSendPayload,
  type PendingChangesEngine,
} from '../../queue';
import {
  deleteCachedMailConversations,
  deleteCachedMailMessages,
  deleteCachedMailMessagesByThread,
  getCachedMailConversation,
  getCachedMailMessage,
  listCachedMailConversations,
  listCachedMailMessages,
  reconcileCachedMailConversationViewLinks,
  reconcileCachedMailMessageViewLinks,
  runWithDiskFullGuard,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
  upsertMailConversationsFromSummaries,
  upsertMailMessagesFromSummaries,
  type CacheStore,
  type DiskFullGuard,
  type PendingChangeRecord,
} from '../../storage';
import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '../../auth/capabilities';
import {
  runUpstreamSyncAndWaitForJobs,
  type MobileSyncEngine,
  type UpstreamSyncJobsResult,
} from '../../sync';
import type { MailSwipeAction } from '../settings/mail-settings-service';

export {
  BUILT_IN_MAIL_VIEWS,
  BUILT_IN_MAIL_VIEW_ORDER,
  CACHE_MAIL_CURSOR_PREFIX,
  EMPTY_SENDER_PHOTOS,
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
  MAIL_QUERY_KEYS,
  UNIFIED_VIEW_ITEMS,
  allInboxesUnreadCount,
  buildMailFolderTree,
  canOverrideMailView,
  computeMinNonPinnedTimestampMs,
  defaultMailSelection,
  folderDisplayLabel,
  followUpDrawerBadge,
  groupEmailListItems,
  isCacheMailCursor,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  isProtectedFolder,
  mailViewDrawerBadge,
  normalizeConversationSummary,
  normalizeMessageSummary,
  orderMailViews,
  parseMailTimestampMs,
  resolveEffectiveMailLatestAt,
  resolveFolderRole,
  selectionTitle,
  serializeMailSelection,
  shouldGroupByDate,
  type BuiltInMailViewOption,
  type BuiltInMailViewSlug,
  type DrawerBadge,
  type EmailListItem,
  type EmailListSection,
  type GroupEmailListOptions,
  type MailAccountResource,
  type MailActiveFollowUp,
  type MailAddress,
  type MailAttachmentMeta,
  type MailBadgeMode,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewItem,
  type MailDraftsViewPage,
  type MailFolderNode,
  type MailFolderResource,
  type MailFolderSuggestionsResponse,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailFollowUpResource,
  type MailInvitation,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailMessageUnsubscribe,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSelection,
  type MailSnoozeCounts,
  type MailUnifiedViewId,
  type MailUnsubscribeResource,
  type MailVIPListResponse,
  type MailVIPResource,
  type MailViewResource,
  type MailWeekStart,
  type ReadCachedMailListPageOptions,
  type SenderPhoto,
  type SenderPhotoRecord,
};

// Re-export via value binding so `jest.spyOn(mailQueries, 'formatEmailTimestamp')`
// remains configurable under Babel CJS transforms while preserving `===` identity.
export const formatEmailTimestamp = formatEmailTimestampPure;

export type MailTriageActionKind =
  | 'archive'
  | 'move_to_inbox'
  | 'trash'
  | 'delete'
  | 'spam'
  | 'not_spam'
  | 'mark_read'
  | 'mark_unread'
  | 'pin'
  | 'unpin'
  | 'star'
  | 'unstar'
  | 'snooze'
  | 'move';

export interface ResolvedSwipeAction {
  readonly actionKind: MailTriageActionKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: 'accent' | 'neutral' | 'warn' | 'danger';
  readonly onlineOnly: boolean;
  readonly requiresPicker?: 'snooze' | 'move';
}

export type ResolvedRowAvatar =
  | { readonly kind: 'contact'; readonly url: string; readonly contactId?: string }
  | { readonly kind: 'bimi'; readonly url: string }
  | {
      readonly kind: 'initials';
      readonly initials: string;
      readonly backgroundColor: string;
      readonly textColor: string;
    };

export interface WaitingToSendItemSummary {
  readonly recordId: string;
  readonly itemKey: string;
  readonly action: string;
  readonly localDraftId: string | null;
  readonly serverDraftId: string | null;
  readonly subject: string;
  readonly recipientsLabel: string;
  readonly status: PendingChangeRecord['status'];
  readonly createdAt: string;
  readonly lastError: string | null;
  readonly lastErrorCode: string | null;
  readonly isExpired24h: boolean;
  readonly requiresForegroundCalendarConfirm: boolean;
  readonly deliverAt: string | null;
}

export function availableActionsForRole(
  folderRole: string | undefined,
): ReadonlySet<MailTriageActionKind> {
  const marks: MailTriageActionKind[] = [
    'mark_read',
    'mark_unread',
    'star',
    'unstar',
    'pin',
    'unpin',
    'move',
  ];
  switch (folderRole) {
    case 'inbox':
    case 'snoozed':
      return new Set<MailTriageActionKind>([...marks, 'archive', 'trash', 'spam', 'snooze']);
    case 'trash':
      return new Set<MailTriageActionKind>([
        ...marks,
        'archive',
        'move_to_inbox',
        'spam',
        'delete',
      ]);
    case 'spam':
      return new Set<MailTriageActionKind>([...marks, 'not_spam', 'trash', 'delete']);
    case 'archive':
      return new Set<MailTriageActionKind>([...marks, 'move_to_inbox', 'trash', 'spam']);
    case 'sent':
    case 'drafts':
      return new Set<MailTriageActionKind>([...marks, 'trash']);
    default:
      return new Set<MailTriageActionKind>([
        ...marks,
        'archive',
        'move_to_inbox',
        'trash',
        'spam',
        'snooze',
      ]);
  }
}

function makeResolvedAction(actionKind: MailTriageActionKind): ResolvedSwipeAction {
  switch (actionKind) {
    case 'archive':
      return {
        actionKind,
        label: 'Archive',
        shortLabel: 'Archive',
        tone: 'warn',
        onlineOnly: false,
      };
    case 'move_to_inbox':
      return {
        actionKind,
        label: 'Move to Inbox',
        shortLabel: 'Inbox',
        tone: 'accent',
        onlineOnly: false,
      };
    case 'not_spam':
      return {
        actionKind,
        label: 'Not spam',
        shortLabel: 'Not spam',
        tone: 'accent',
        onlineOnly: false,
      };
    case 'delete':
      return {
        actionKind,
        label: 'Delete permanently',
        shortLabel: 'Delete permanently',
        tone: 'danger',
        onlineOnly: true,
      };
    case 'trash':
      return {
        actionKind,
        label: 'Move to Trash',
        shortLabel: 'Trash',
        tone: 'danger',
        onlineOnly: false,
      };
    case 'spam':
      return {
        actionKind,
        label: 'Report spam',
        shortLabel: 'Spam',
        tone: 'danger',
        onlineOnly: false,
      };
    case 'mark_read':
      return {
        actionKind,
        label: 'Mark read',
        shortLabel: 'Read',
        tone: 'accent',
        onlineOnly: false,
      };
    case 'mark_unread':
      return {
        actionKind,
        label: 'Mark unread',
        shortLabel: 'Unread',
        tone: 'accent',
        onlineOnly: false,
      };
    case 'pin':
      return {
        actionKind,
        label: 'Pin',
        shortLabel: 'Pin',
        tone: 'accent',
        onlineOnly: false,
      };
    case 'unpin':
      return {
        actionKind,
        label: 'Unpin',
        shortLabel: 'Unpin',
        tone: 'neutral',
        onlineOnly: false,
      };
    case 'star':
      return {
        actionKind,
        label: 'Star',
        shortLabel: 'Star',
        tone: 'warn',
        onlineOnly: false,
      };
    case 'unstar':
      return {
        actionKind,
        label: 'Unstar',
        shortLabel: 'Unstar',
        tone: 'neutral',
        onlineOnly: false,
      };
    case 'snooze':
      return {
        actionKind,
        label: 'Snooze',
        shortLabel: 'Snooze',
        tone: 'accent',
        onlineOnly: false,
        requiresPicker: 'snooze',
      };
    case 'move':
      return {
        actionKind,
        label: 'Move to folder',
        shortLabel: 'Move',
        tone: 'neutral',
        onlineOnly: false,
        requiresPicker: 'move',
      };
  }
}

/**
 * Resolves a synced `MailSwipeAction` into a concrete contextual triage action:
 * - `archive` adapts contextually to `move_to_inbox` in Archive, `not_spam` in Spam,
 *   and online-only `delete` (Delete forever) in Trash.
 * - `toggle_read`, `pin`, and `star` always resolve to explicit absolute states
 *   (`mark_read`/`mark_unread`, `pin`/`unpin`, `star`/`unstar`).
 */
export function resolveConfiguredSwipeAction(
  configured: MailSwipeAction,
  item: Pick<EmailListItem, 'isRead' | 'isPinned' | 'isFlagged'>,
  folderRole: string | undefined,
): ResolvedSwipeAction | null {
  switch (configured) {
    case 'none':
      return null;
    case 'archive':
      if (folderRole === 'archive') {
        return makeResolvedAction('move_to_inbox');
      }
      if (folderRole === 'spam') {
        return makeResolvedAction('not_spam');
      }
      if (folderRole === 'trash') {
        return makeResolvedAction('delete');
      }
      if (folderRole === 'sent' || folderRole === 'drafts') {
        return makeResolvedAction('trash');
      }
      return makeResolvedAction('archive');
    case 'trash':
      if (folderRole === 'trash') {
        return makeResolvedAction('delete');
      }
      return makeResolvedAction('trash');
    case 'toggle_read':
      return makeResolvedAction(item.isRead ? 'mark_unread' : 'mark_read');
    case 'snooze':
      if (!availableActionsForRole(folderRole).has('snooze')) {
        return makeResolvedAction(item.isRead ? 'mark_unread' : 'mark_read');
      }
      return makeResolvedAction('snooze');
    case 'pin':
      return makeResolvedAction(item.isPinned ? 'unpin' : 'pin');
    case 'star':
      return makeResolvedAction(item.isFlagged ? 'unstar' : 'star');
    case 'move':
      return makeResolvedAction('move');
  }
}

/**
 * Builds contextual secondary swipe reveal buttons shown alongside the primary
 * swipe action on a short swipe. Strictly deduplicates against both `primary`
 * and `oppositePrimary` and filters to actions valid for `folderRole`.
 */
export function resolveSecondarySwipeActions(
  side: 'left' | 'right',
  primary: ResolvedSwipeAction | null,
  oppositePrimary: ResolvedSwipeAction | null,
  item: Pick<EmailListItem, 'isRead' | 'isPinned' | 'isFlagged'>,
  folderRole: string | undefined,
  maxSecondary = 2,
): readonly ResolvedSwipeAction[] {
  if (!primary) {
    return [];
  }
  const allowed = availableActionsForRole(folderRole);
  const used = new Set<MailTriageActionKind>([primary.actionKind]);
  if (oppositePrimary) {
    used.add(oppositePrimary.actionKind);
  }

  const candidateOrder: MailTriageActionKind[] =
    side === 'left'
      ? [
          folderRole === 'trash' ? 'move_to_inbox' : 'trash',
          'snooze',
          'move',
          folderRole === 'spam' ? 'delete' : 'archive',
          item.isFlagged ? 'unstar' : 'star',
        ]
      : [
          item.isPinned ? 'unpin' : 'pin',
          item.isFlagged ? 'unstar' : 'star',
          item.isRead ? 'mark_unread' : 'mark_read',
          'snooze',
          'move',
        ];

  const out: ResolvedSwipeAction[] = [];
  for (const candidate of candidateOrder) {
    if (out.length >= maxSecondary) {
      break;
    }
    if (used.has(candidate) || !allowed.has(candidate)) {
      continue;
    }
    used.add(candidate);
    out.push(makeResolvedAction(candidate));
  }
  return out;
}

export interface ShouldStartRowSwipeInput {
  readonly startX: number;
  readonly dx: number;
  readonly dy: number;
  readonly hasLeftAction: boolean;
  readonly hasRightAction: boolean;
  readonly edgeBezelWidth?: number;
}

/**
 * Horizontal gesture gate for Email rows:
 * - Reserves the outer ~20pt left bezel (`APP_DRAWER_EDGE_SWIPE_WIDTH`) for `AppDrawer`.
 * - Requires clear horizontal dominance over vertical scroll.
 */
export function shouldStartRowSwipe({
  startX,
  dx,
  dy,
  hasLeftAction,
  hasRightAction,
  edgeBezelWidth = APP_DRAWER_EDGE_SWIPE_WIDTH,
}: ShouldStartRowSwipeInput): boolean {
  if (Math.abs(dx) < 10) {
    return false;
  }
  if (Math.abs(dx) <= Math.abs(dy) * 1.4) {
    return false;
  }
  if (dx > 0) {
    // Swiping right: reserve outer left bezel for AppDrawer.
    if (startX <= edgeBezelWidth) {
      return false;
    }
    return hasRightAction;
  }
  return hasLeftAction;
}

export function normalizeSenderEmail(raw?: string | null): string {
  return (raw ?? '').trim().toLowerCase();
}

/**
 * Builds the normalized set of the User's own email addresses (connected Mail
 * Accounts plus optional User profile / Sending Identity emails) for resolving
 * the external correspondent in grouped conversation rows.
 */
export function buildOwnMailAddressSet(
  accounts: readonly Pick<MailAccountResource, 'email'>[],
  extraOwnAddresses?: readonly (string | null | undefined)[],
): ReadonlySet<string> {
  const own = new Set<string>();
  for (const account of accounts) {
    const normalized = normalizeSenderEmail(account.email);
    if (normalized) {
      own.add(normalized);
    }
  }
  if (extraOwnAddresses) {
    for (const raw of extraOwnAddresses) {
      const normalized = normalizeSenderEmail(raw);
      if (normalized) {
        own.add(normalized);
      }
    }
  }
  return own;
}

/**
 * Resolves the primary avatar person for an Email list row.
 *
 * In grouped conversation rows where the User sent the latest message (`item.from`
 * matches `ownAddresses`), selects the most recent external correspondent from
 * `item.participants` (server-ordered oldest-first) so the row displays the
 * correspondent's Contact photo / initials rather than the User's own address.
 * Note: server conversation summaries expose up to 4 distinct senders in
 * `participants`, so threads with >4 senders or user-initiated threads with no
 * replies yet fall back cleanly to what `participants` provides.
 * For flat rows, single-sender rows, or self-only threads, returns `item.from`
 * (or the first participant when `item.from` is absent).
 */
export function resolveEmailRowCorrespondent(
  item: Pick<EmailListItem, 'from'> & Partial<Pick<EmailListItem, 'mode' | 'participants'>>,
  ownAddresses?: ReadonlySet<string> | null,
): MailAddress | null {
  const participants = item.participants ?? [];
  const latest = item.from ?? participants[0] ?? null;
  if (item.mode !== 'grouped' || !ownAddresses || ownAddresses.size === 0) {
    return latest;
  }
  const latestEmail = normalizeSenderEmail(latest?.address);
  if (latestEmail && !ownAddresses.has(latestEmail)) {
    return latest;
  }
  for (let i = participants.length - 1; i >= 0; i -= 1) {
    const candidate = participants[i];
    const addr = normalizeSenderEmail(candidate?.address);
    if (addr && !ownAddresses.has(addr)) {
      return candidate!;
    }
  }
  return latest;
}

export function buildSenderPhotoTargetsForMailItems(
  items: readonly (Pick<EmailListItem, 'from' | 'latestMessageId'> &
    Partial<Pick<EmailListItem, 'mode' | 'participants'>>)[],
  ownAddresses?: ReadonlySet<string> | null,
): SenderPhotoTarget[] {
  return items.map((item) => {
    const correspondent = resolveEmailRowCorrespondent(item, ownAddresses);
    const correspondentEmail = normalizeSenderEmail(correspondent?.address);
    const latestFromEmail = normalizeSenderEmail(item.from?.address);
    const isLatestFromCorrespondent =
      !correspondentEmail || !latestFromEmail || correspondentEmail === latestFromEmail;
    return {
      email: correspondent?.address,
      messageId: isLatestFromCorrespondent ? item.latestMessageId : undefined,
    };
  });
}

export function senderInitials(addr?: MailAddress | null): string {
  const name = addr?.name?.trim();
  if (name) {
    const cleaned = name.replace(/^[\s"'([{<]+|[\s"')\]}>]+$/g, '');
    const words = cleaned
      .split(/\s+/)
      .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
      .filter((w) => w.length > 0);
    if (words.length >= 2) {
      return `${words[0]![0] ?? ''}${words[words.length - 1]![0] ?? ''}`.toUpperCase();
    }
    if (words.length === 1) {
      return (words[0]![0] ?? '?').toUpperCase();
    }
  }
  const email = addr?.address?.trim();
  if (email) {
    const local = email.split('@')[0] ?? email;
    const parts = local.split(/[._+-]+/).filter((w) => w.length > 0);
    if (parts.length >= 2) {
      return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
    }
    const first = local.replace(/[^A-Za-z0-9]/g, '')[0];
    if (first) {
      return first.toUpperCase();
    }
  }
  return '?';
}

export function senderAvatarHue(seed: string): number {
  return personAvatarHue(seed);
}

export function senderPhotoEmailKey(email: string): string {
  return `email:${normalizeSenderEmail(email)}`;
}

export function senderPhotoMessageKey(messageId: string): string {
  return `msg:${messageId.trim()}`;
}

export function getSenderPhotoEntry(
  photos: SenderPhotoRecord | null | undefined,
  key: string,
): SenderPhoto | undefined {
  if (!photos || !Object.prototype.hasOwnProperty.call(photos, key)) {
    return undefined;
  }
  return photos[key];
}

/**
 * Coerces a cached sender-photo lookup into a `SenderPhotoRecord`. A snapshot persisted
 * by an older build as a `Map` (revived as a `Map`, or as a plain `{}`) still reads safely
 * instead of crashing the thread view; anything else becomes an empty record.
 */
export function normalizeSenderPhotoRecord(photos: unknown): SenderPhotoRecord {
  if (photos instanceof Map) {
    const record: Record<string, SenderPhoto> = {};
    for (const [key, value] of photos as Map<unknown, unknown>) {
      if (typeof key === 'string' && value && typeof value === 'object') {
        record[key] = value as SenderPhoto;
      }
    }
    return record;
  }
  if (photos && typeof photos === 'object' && !Array.isArray(photos)) {
    return photos as SenderPhotoRecord;
  }
  return EMPTY_SENDER_PHOTOS;
}

export function indexSenderPhotos(items: readonly SenderPhoto[]): SenderPhotoRecord {
  const record: Record<string, SenderPhoto> = {};
  for (const item of items) {
    if (item.source === 'contact' && item.email) {
      record[senderPhotoEmailKey(item.email)] = item;
    } else if (item.message_id) {
      record[senderPhotoMessageKey(item.message_id)] = item;
    } else if (item.email) {
      record[senderPhotoEmailKey(item.email)] = item;
    }
  }
  return record;
}

export const MAX_SENDER_PHOTO_BATCH = 100;

export interface SenderPhotoTarget {
  readonly email?: string | null;
  readonly messageId?: string | null;
}

export interface SenderPhotoBatch {
  readonly addresses: readonly string[];
  readonly messageIds: readonly string[];
}

/**
 * Deduplicates, normalizes, sorts, and chunks sender addresses and `msg_`-prefixed
 * message IDs into server-sized batches (`<= 100` each) so lists with more than
 * 100 visible rows still load every Contact photo and BIMI logo.
 */
export function chunkSenderPhotoRequests(
  targets: readonly SenderPhotoTarget[],
): SenderPhotoBatch[] {
  const uniqueEmails = new Set<string>();
  const uniqueMessages = new Set<string>();
  for (const target of targets) {
    const email = normalizeSenderEmail(target.email);
    if (email) {
      uniqueEmails.add(email);
    }
    const mid = (target.messageId ?? '').trim();
    if (mid.startsWith('msg_')) {
      uniqueMessages.add(mid);
    }
  }
  const emails = [...uniqueEmails].sort();
  const messageIds = [...uniqueMessages].sort();
  const batchCount = Math.max(
    Math.ceil(emails.length / MAX_SENDER_PHOTO_BATCH),
    Math.ceil(messageIds.length / MAX_SENDER_PHOTO_BATCH),
  );
  const batches: SenderPhotoBatch[] = [];
  for (let i = 0; i < batchCount; i += 1) {
    batches.push({
      addresses: emails.slice(i * MAX_SENDER_PHOTO_BATCH, (i + 1) * MAX_SENDER_PHOTO_BATCH),
      messageIds: messageIds.slice(i * MAX_SENDER_PHOTO_BATCH, (i + 1) * MAX_SENDER_PHOTO_BATCH),
    });
  }
  return batches;
}

/**
 * Builds a deterministic TanStack Query key across ALL visible sender-photo targets
 * (never truncated at 100 items).
 */
export function buildSenderPhotoBatchKey(targets: readonly SenderPhotoTarget[]): string {
  const batches = chunkSenderPhotoRequests(targets);
  if (batches.length === 0) {
    return '';
  }
  const allEmails = batches.flatMap((b) => b.addresses);
  const allMessageIds = batches.flatMap((b) => b.messageIds);
  return `${allEmails.join(',')}|${allMessageIds.join(',')}`;
}

/**
 * Invalidates every cached `['mail', 'sender-photos', ...]` query (called when
 * the remote-image sender allowlist or a Contact photo changes).
 */
export async function invalidateMailSenderPhotos(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.senderPhotosPrefix });
}

export interface ResolveRowAvatarInput {
  readonly sender?: MailAddress | null;
  readonly messageId?: string | null;
  readonly photos?: SenderPhotoRecord | null;
  /**
   * Deprecated client-side allowlist parameter retained for call-site compatibility.
   * Server `/api/v1/mail/sender-photos` enforces BIMI verification and remote-image
   * policy authoritatively, so client-side allowlist filtering is intentionally not
   * applied here (preventing empty-allowlist loading races from dropping BIMI logos).
   */
  readonly remoteImageAllowlist?: ReadonlySet<string>;
  /** Optional DMARC verification state; BIMI requires DMARC pass. */
  readonly dmarcPassed?: boolean;
  readonly instanceUrl?: string | null;
  readonly isDark: boolean;
}

function resolvePhotoUrl(rawUrl: string, instanceUrl?: string | null): string {
  if (/^https?:\/\//i.test(rawUrl) || /^data:/i.test(rawUrl)) {
    return rawUrl;
  }
  const base = instanceUrl?.trim().replace(/\/+$/, '');
  if (base) {
    return `${base}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
  }
  return rawUrl;
}

/**
 * Resolves sender avatar strictly in priority order:
 * 1. Outpost Contact photo (`source === 'contact'`)
 * 2. Server-verified BIMI brand logo (`source === 'bimi'`) when DMARC did not fail
 *    (trusted directly from `/api/v1/mail/sender-photos` without client allowlist race drops)
 * 3. Deterministic colored initials
 */
export function resolveRowAvatar({
  sender,
  messageId,
  photos,
  dmarcPassed = true,
  instanceUrl,
  isDark,
}: ResolveRowAvatarInput): ResolvedRowAvatar {
  const normEmail = normalizeSenderEmail(sender?.address);

  if (photos) {
    if (normEmail) {
      const contactMatch = getSenderPhotoEntry(photos, senderPhotoEmailKey(normEmail));
      if (contactMatch?.source === 'contact' && contactMatch.photo_url) {
        return {
          kind: 'contact',
          url: resolvePhotoUrl(contactMatch.photo_url, instanceUrl),
          contactId: contactMatch.contact_id,
        };
      }
    }

    const msgMatch = messageId
      ? getSenderPhotoEntry(photos, senderPhotoMessageKey(messageId))
      : undefined;
    const bimiCandidate =
      msgMatch?.source === 'bimi'
        ? msgMatch
        : normEmail
          ? getSenderPhotoEntry(photos, senderPhotoEmailKey(normEmail))
          : undefined;

    if (bimiCandidate?.source === 'bimi' && bimiCandidate.photo_url && dmarcPassed) {
      return {
        kind: 'bimi',
        url: resolvePhotoUrl(bimiCandidate.photo_url, instanceUrl),
      };
    }
  }

  const seed = sender?.address?.trim() || sender?.name?.trim() || 'mail';
  const swatch = personAvatarSwatch(seed, isDark);

  return {
    kind: 'initials',
    initials: senderInitials(sender),
    backgroundColor: swatch.bg,
    textColor: swatch.fg,
  };
}

export function isWaitingToSendExpired24h(
  record: Pick<PendingChangeRecord, 'createdAt' | 'lastErrorCode'>,
  nowMs: number = Date.now(),
): boolean {
  if (record.lastErrorCode === MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H) {
    return true;
  }
  const createdMs = Date.parse(record.createdAt);
  if (!Number.isFinite(createdMs)) {
    return false;
  }
  return nowMs - createdMs >= MAIL_SEND_AUTO_REPLAY_WINDOW_MS;
}

export function extractWaitingToSendItems(
  items: readonly PendingChangeRecord[],
  nowMs: number = Date.now(),
): WaitingToSendItemSummary[] {
  const draftCreateByLocalId = new Map<string, MailDraftCreatePayload>();
  for (const item of items) {
    if (item.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE) {
      const payload = item.payload as MailDraftCreatePayload | undefined;
      if (payload?.localDraftId) {
        draftCreateByLocalId.set(payload.localDraftId, payload);
      }
    }
  }

  const result: WaitingToSendItemSummary[] = [];
  for (const item of items) {
    if (item.action !== MAIL_PENDING_ACTIONS.DRAFT_SEND) {
      continue;
    }
    const payload = (item.payload ?? {}) as MailDraftSendPayload;
    const createPayload = payload.localDraftId
      ? draftCreateByLocalId.get(payload.localDraftId)
      : undefined;
    const draft = payload.draftForStagedFlush ?? createPayload?.draft;
    const subject = draft?.subject?.trim() || item.displayLabel?.trim() || '(No subject)';
    const toList = draft?.to ?? [];
    const recipientsLabel =
      toList.length > 0 ? toList.map((r) => r.name || r.address).join(', ') : 'Draft recipients';
    const expired = !payload.manualReconfirmedAt && isWaitingToSendExpired24h(item, nowMs);
    const requiresForegroundCalendarConfirm =
      Boolean(payload.hasCalendarInvite) &&
      !payload.foregroundSendConfirmed &&
      (item.lastErrorCode ===
        MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION ||
        item.status === 'waiting_user');

    result.push({
      recordId: item.id,
      itemKey: item.itemKey,
      action: item.action,
      localDraftId: payload.localDraftId ?? null,
      serverDraftId: payload.serverDraftId ?? null,
      subject,
      recipientsLabel,
      status: item.status,
      createdAt: item.createdAt,
      lastError: item.lastError,
      lastErrorCode: item.lastErrorCode,
      isExpired24h: expired,
      requiresForegroundCalendarConfirm,
      deliverAt: payload.deliverAt ?? null,
    });
  }
  return result;
}

export type HydrateMailSearchInput =
  | {
      readonly mode: 'grouped';
      readonly folderId: string;
      readonly conversations: readonly MailConversationSummary[];
    }
  | {
      readonly mode: 'flat';
      readonly folderId: string;
      readonly messages: readonly MailMessageSummary[];
    };

/**
 * Hydrates fetched Mail list pages into `cache.db`'s on-device FTS5 search index (#1087).
 */
export async function hydrateMailListIntoSearchIndex(
  cache: CacheStore | null | undefined,
  input: HydrateMailSearchInput,
): Promise<void> {
  if (!cache) {
    return;
  }
  if (input.mode === 'grouped') {
    if (input.conversations.length === 0) {
      return;
    }
    await upsertMailConversationsFromSummaries(cache, input.conversations, {
      folderId: input.folderId,
    });
    return;
  }
  if (input.messages.length === 0) {
    return;
  }
  await upsertMailMessagesFromSummaries(cache, input.messages);
}

function isCacheValueStore(cache: CacheStore | null | undefined): cache is CacheStore {
  return Boolean(
    cache && typeof cache.getValue === 'function' && typeof cache.setValue === 'function',
  );
}

async function writeCachedMailValue(
  cacheStore: CacheStore | null | undefined,
  key: string,
  value: unknown,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (!isCacheValueStore(cacheStore)) {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const write = () => cacheStore.setValue(key, value, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

async function readCachedMailValue<T>(
  cacheStore: CacheStore | null | undefined,
  key: string,
): Promise<T | null> {
  if (!isCacheValueStore(cacheStore)) {
    return null;
  }
  const stored = await cacheStore.getValue<T>(key).catch(() => null);
  return stored ?? null;
}

export function writeCachedMailAccounts(
  cacheStore: CacheStore | null | undefined,
  items: readonly MailAccountResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_ACCOUNTS_KEY, items, options);
}

export async function readCachedMailAccounts(
  cacheStore: CacheStore | null | undefined,
): Promise<readonly MailAccountResource[] | null> {
  const stored = await readCachedMailValue<readonly MailAccountResource[]>(
    cacheStore,
    MAIL_CACHED_ACCOUNTS_KEY,
  );
  return Array.isArray(stored) ? stored : null;
}

export function writeCachedMailFolders(
  cacheStore: CacheStore | null | undefined,
  items: readonly MailFolderResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_FOLDERS_KEY, items, options);
}

export async function readCachedMailFolders(
  cacheStore: CacheStore | null | undefined,
): Promise<readonly MailFolderResource[] | null> {
  const stored = await readCachedMailValue<readonly MailFolderResource[]>(
    cacheStore,
    MAIL_CACHED_FOLDERS_KEY,
  );
  return Array.isArray(stored) ? stored : null;
}

export function writeCachedMailViews(
  cacheStore: CacheStore | null | undefined,
  items: readonly MailViewResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_VIEWS_KEY, items, options);
}

export async function readCachedMailViews(
  cacheStore: CacheStore | null | undefined,
): Promise<readonly MailViewResource[] | null> {
  const stored = await readCachedMailValue<readonly MailViewResource[]>(
    cacheStore,
    MAIL_CACHED_VIEWS_KEY,
  );
  return Array.isArray(stored) ? stored : null;
}

export function writeCachedMailFollowUpCounts(
  cacheStore: CacheStore | null | undefined,
  counts: MailFollowUpCounts,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_FOLLOW_UP_COUNTS_KEY, counts, options);
}

export function readCachedMailFollowUpCounts(
  cacheStore: CacheStore | null | undefined,
): Promise<MailFollowUpCounts | null> {
  return readCachedMailValue<MailFollowUpCounts>(cacheStore, MAIL_CACHED_FOLLOW_UP_COUNTS_KEY);
}

export function writeCachedMailSnoozeCounts(
  cacheStore: CacheStore | null | undefined,
  counts: MailSnoozeCounts,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_SNOOZE_COUNTS_KEY, counts, options);
}

export function readCachedMailSnoozeCounts(
  cacheStore: CacheStore | null | undefined,
): Promise<MailSnoozeCounts | null> {
  return readCachedMailValue<MailSnoozeCounts>(cacheStore, MAIL_CACHED_SNOOZE_COUNTS_KEY);
}

export function writeCachedMailVips(
  cacheStore: CacheStore | null | undefined,
  vips: MailVIPListResponse,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_VIPS_KEY, vips, options);
}

export function readCachedMailVips(
  cacheStore: CacheStore | null | undefined,
): Promise<MailVIPListResponse | null> {
  return readCachedMailValue<MailVIPListResponse>(cacheStore, MAIL_CACHED_VIPS_KEY);
}

export function writeCachedMailFollowUps(
  cacheStore: CacheStore | null | undefined,
  followUps: MailFollowUpListResponse,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_FOLLOW_UPS_KEY, followUps, options);
}

export function readCachedMailFollowUps(
  cacheStore: CacheStore | null | undefined,
): Promise<MailFollowUpListResponse | null> {
  return readCachedMailValue<MailFollowUpListResponse>(cacheStore, MAIL_CACHED_FOLLOW_UPS_KEY);
}

export function writeCachedMailDraftsView(
  cacheStore: CacheStore | null | undefined,
  page: MailDraftsViewPage,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_DRAFTS_VIEW_KEY, page, options);
}

export function readCachedMailDraftsView(
  cacheStore: CacheStore | null | undefined,
): Promise<MailDraftsViewPage | null> {
  return readCachedMailValue<MailDraftsViewPage>(cacheStore, MAIL_CACHED_DRAFTS_VIEW_KEY);
}

export function writeCachedMailScheduled(
  cacheStore: CacheStore | null | undefined,
  page: MailScheduledPage,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_SCHEDULED_KEY, page, options);
}

export function readCachedMailScheduled(
  cacheStore: CacheStore | null | undefined,
): Promise<MailScheduledPage | null> {
  return readCachedMailValue<MailScheduledPage>(cacheStore, MAIL_CACHED_SCHEDULED_KEY);
}

export function writeCachedMailOutbox(
  cacheStore: CacheStore | null | undefined,
  items: readonly MailOutboxResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeCachedMailValue(cacheStore, MAIL_CACHED_OUTBOX_KEY, items, options);
}

export async function readCachedMailOutbox(
  cacheStore: CacheStore | null | undefined,
): Promise<readonly MailOutboxResource[] | null> {
  const stored = await readCachedMailValue<readonly MailOutboxResource[]>(
    cacheStore,
    MAIL_CACHED_OUTBOX_KEY,
  );
  return Array.isArray(stored) ? stored : null;
}

function isBulkCacheStore(cache: CacheStore | null | undefined): cache is CacheStore {
  return Boolean(
    cache &&
    typeof cache.withDatabase === 'function' &&
    typeof cache.withTransaction === 'function',
  );
}

/**
 * Reads a page of Mail conversations or messages directly from `cache.db`'s
 * indexed bulk tables (`mail_cached_conversations` / `mail_cached_messages`) so
 * unvisited folders and unified views open instantaneously while offline (#1322).
 */
export async function readCachedMailListPage(
  cacheStore: CacheStore | null | undefined,
  options: ReadCachedMailListPageOptions,
): Promise<MailListPageResult> {
  if (!isBulkCacheStore(cacheStore)) {
    return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
  }

  const {
    selection,
    grouping,
    sort = 'default',
    cursor,
    loadedItemCount,
    limit = 50,
    accounts,
    folders,
  } = options;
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
        cacheStore,
        {
          viewId: selection.id,
          excludeFolderIds: filters.excludeFolderIds,
          limit: limit + 1,
          offset,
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
    >(cacheStore, {
      viewId: selection.id,
      excludeFolderIds: filters.excludeFolderIds,
      order: 'desc',
      limit: limit + 1,
      offset,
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
      cacheStore,
      {
        folderId: filters.folderId,
        folderIds: filters.folderIds,
        excludeFolderIds: filters.excludeFolderIds,
        isFlagged: filters.isFlagged,
        limit: limit + 1,
        offset,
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
  >(cacheStore, {
    folderId: filters.folderId,
    folderIds: filters.folderIds,
    excludeFolderIds: filters.excludeFolderIds,
    isFlagged: filters.isFlagged,
    order: 'desc',
    limit: limit + 1,
    offset,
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
 * Reads a cached Mail conversation from `mail_cached_conversations` (or synthesizes
 * one from `mail_cached_messages` for that thread if present) for instant offline open.
 */
export async function readCachedMailConversation(
  cacheStore: CacheStore | null | undefined,
  threadId: string,
): Promise<MailConversation | null> {
  if (!isBulkCacheStore(cacheStore) || !threadId.trim()) {
    return null;
  }
  const convRecord = await getCachedMailConversation<MailConversationSummary, MailConversation>(
    cacheStore,
    threadId,
  );
  if (convRecord?.detail) {
    return convRecord.detail;
  }
  const msgRecords = await listCachedMailMessages<
    MailConversationMessage | MailMessageSummary,
    MailMessageDetail
  >(cacheStore, { threadId, order: 'desc', limit: 200 });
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
        base && 'copy_ids' in base && Array.isArray(base.copy_ids) ? base.copy_ids : [m.messageId],
    };
  });
  return {
    id: threadId,
    account_id: convRecord?.accountId ?? msgRecords[0]!.accountId,
    subject: convRecord?.subject || messages[0]?.subject || '',
    drafts: [],
    messages,
  };
}

/**
 * Reads a cached Mail message detail from `mail_cached_messages` for instant offline open.
 */
export async function readCachedMailMessageDetail(
  cacheStore: CacheStore | null | undefined,
  messageId: string,
): Promise<MailMessageDetail | null> {
  if (!isBulkCacheStore(cacheStore) || !messageId.trim()) {
    return null;
  }
  const record = await getCachedMailMessage<unknown, MailMessageDetail>(cacheStore, messageId);
  return record?.detail ?? null;
}

export interface FetchMailConversationOptions {
  readonly threadId: string;
  readonly signal?: AbortSignal;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  /** Optional server capabilities (used to detect `mail_view_summaries`). */
  readonly capabilities?: CapabilitySource;
  /** Also return messages whose only copies are in Trash or Spam. */
  readonly includeTrash?: boolean;
  readonly onNotFound?: () => void;
}

/**
 * Fetches a Mail conversation online and writes it back to `mail_cached_conversations`
 * / `mail_cached_messages` (disk-full guarded), or reads directly from `cache.db`
 * when offline so prefetched threads open instantaneously without network access.
 */
export async function fetchMailConversation(
  apiClient: OutpostApiClient | null | undefined,
  options: FetchMailConversationOptions,
): Promise<MailConversation | null> {
  const { threadId, signal, cacheStore, isOffline, capabilities, includeTrash, onNotFound } =
    options;
  if (!threadId.trim()) {
    return null;
  }
  if (isOffline || !apiClient) {
    return readCachedMailConversation(cacheStore, threadId);
  }
  const hasMailViewSummaries = hasCapability(capabilities, MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES);
  try {
    const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
      signal,
      params: {
        path: { id: threadId },
        ...(includeTrash ? { query: { include_trash: true } } : {}),
      },
    });
    if (!res.response.ok) {
      if (res.response.status === 404) {
        onNotFound?.();
        if (isBulkCacheStore(cacheStore)) {
          await runWithDiskFullGuard(() =>
            deleteCachedMailConversations(cacheStore, [threadId]),
          ).catch(() => undefined);
          await runWithDiskFullGuard(() =>
            deleteCachedMailMessagesByThread(cacheStore, threadId),
          ).catch(() => undefined);
        }
        return null;
      }
      if (res.response.status >= 500) {
        return readCachedMailConversation(cacheStore, threadId).catch(() => null);
      }
      return null;
    }
    const conv = res.data ?? null;
    if (conv && isBulkCacheStore(cacheStore)) {
      const convMsgs = conv.messages ?? [];
      const folderIds = Array.from(
        new Set(
          convMsgs
            .map((m) => m.folder_id)
            .filter((fid): fid is string => Boolean(fid && fid.trim())),
        ),
      );
      const newestMsg = convMsgs[0];
      const convViewIds = Array.isArray(conv.views)
        ? conv.views
        : hasMailViewSummaries
          ? []
          : undefined;
      await runWithDiskFullGuard(() =>
        upsertCachedMailConversations(cacheStore, [
          {
            threadId: conv.id,
            accountId: conv.account_id,
            primaryFolderId: folderIds[0] ?? '',
            folderIds,
            mergeFolderIds: false,
            ...(convViewIds !== undefined ? { viewIds: convViewIds, mergeViewIds: false } : {}),
            subject: conv.subject,
            latestAt: newestMsg?.received_at,
            isRead: convMsgs.length > 0 ? convMsgs.every((m) => m.is_read) : undefined,
            isFlagged: convMsgs.length > 0 ? convMsgs.some((m) => m.is_flagged) : undefined,
            detail: conv,
          },
        ]),
      ).catch(() => undefined);
      if (convMsgs.length > 0) {
        await runWithDiskFullGuard(() =>
          upsertCachedMailMessages(
            cacheStore,
            convMsgs.map((msg) => {
              const msgViewIds = Array.isArray(msg.views)
                ? msg.views
                : hasMailViewSummaries
                  ? []
                  : undefined;
              return {
                messageId: msg.id,
                threadId: msg.thread_id || conv.id,
                accountId: msg.account_id || conv.account_id,
                folderId: msg.folder_id,
                dateIso: msg.received_at,
                isRead: msg.is_read,
                isFlagged: msg.is_flagged,
                ...(msgViewIds !== undefined ? { viewIds: msgViewIds, mergeViewIds: false } : {}),
                summary: msg,
              };
            }),
          ),
        ).catch(() => undefined);
      }
    }
    return conv;
  } catch (error) {
    const cached = await readCachedMailConversation(cacheStore, threadId).catch(() => null);
    if (cached) {
      return cached;
    }
    throw error;
  }
}

export interface FetchMailMessageDetailOptions {
  readonly messageId: string;
  readonly signal?: AbortSignal;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  /** Optional server capabilities (used to detect `mail_view_summaries`). */
  readonly capabilities?: CapabilitySource;
  readonly onNotFound?: () => void;
}

/**
 * Fetches a Mail message detail online and writes it back to `mail_cached_messages`
 * (disk-full guarded), or reads directly from `cache.db` when offline.
 */
export async function fetchMailMessageDetail(
  apiClient: OutpostApiClient | null | undefined,
  options: FetchMailMessageDetailOptions,
): Promise<MailMessageDetail | null> {
  const { messageId, signal, cacheStore, isOffline, capabilities, onNotFound } = options;
  if (!messageId.trim()) {
    return null;
  }
  if (isOffline || !apiClient) {
    return readCachedMailMessageDetail(cacheStore, messageId);
  }
  const hasMailViewSummaries = hasCapability(capabilities, MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES);
  try {
    const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
      signal,
      params: { path: { id: messageId } },
    });
    if (!res.response.ok) {
      if (res.response.status === 404) {
        onNotFound?.();
        if (isBulkCacheStore(cacheStore)) {
          await runWithDiskFullGuard(() => deleteCachedMailMessages(cacheStore, [messageId])).catch(
            () => undefined,
          );
        }
        return null;
      }
      if (res.response.status >= 500) {
        return readCachedMailMessageDetail(cacheStore, messageId).catch(() => null);
      }
      return null;
    }
    const detail = res.data ?? null;
    if (detail && isBulkCacheStore(cacheStore)) {
      const detailViewIds = Array.isArray(detail.views)
        ? detail.views
        : hasMailViewSummaries
          ? []
          : undefined;
      await runWithDiskFullGuard(() =>
        upsertCachedMailMessages(cacheStore, [
          {
            messageId: detail.id,
            threadId: detail.thread_id,
            accountId: detail.account_id,
            folderId: detail.folder_id,
            dateIso: detail.received_at,
            isRead: detail.is_read,
            isFlagged: detail.is_flagged,
            ...(detailViewIds !== undefined ? { viewIds: detailViewIds, mergeViewIds: false } : {}),
            detail,
          },
        ]),
      ).catch(() => undefined);
    }
    return detail;
  } catch (error) {
    const cached = await readCachedMailMessageDetail(cacheStore, messageId).catch(() => null);
    if (cached) {
      return cached;
    }
    throw error;
  }
}

export interface FetchMailListPageOptions {
  readonly selection: MailSelection;
  readonly grouping: boolean;
  readonly sort?: MailListSort;
  readonly cursor?: string;
  readonly loadedItemCount?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly cacheStore?: CacheStore | null;
  readonly queryClient?: QueryClient;
  readonly isOffline?: boolean;
  readonly accounts?: readonly MailAccountResource[];
  readonly folders?: readonly MailFolderResource[];
  readonly capabilities?: CapabilitySource;
}

async function persistMailListSummariesToBulkCache(
  cacheStore: CacheStore | null | undefined,
  input: HydrateMailSearchInput & {
    readonly viewId?: string;
    readonly hasMailViewSummaries?: boolean;
    readonly skipAuthoritativeEmptyViews?: boolean;
  },
): Promise<void> {
  if (!isBulkCacheStore(cacheStore)) {
    return;
  }
  const activeViewId = input.viewId?.trim() || '';
  if (input.mode === 'grouped') {
    if (input.conversations.length === 0) {
      return;
    }
    await runWithDiskFullGuard(() =>
      upsertCachedMailConversations(
        cacheStore,
        input.conversations.map((conv) => {
          const effective = resolveEffectiveMailLatestAt(conv.latest_at, conv.sort_at);
          const hasSummaryViews = Array.isArray(conv.views);
          let viewIds: readonly string[] | undefined;
          let mergeViewIds: boolean | undefined;
          if (activeViewId) {
            if (hasSummaryViews) {
              viewIds = Array.from(new Set([activeViewId, ...(conv.views ?? [])]));
              mergeViewIds = false;
            } else {
              viewIds = [activeViewId];
              mergeViewIds = true;
            }
          } else if (hasSummaryViews) {
            viewIds = conv.views ?? [];
            mergeViewIds = false;
          } else if (input.hasMailViewSummaries && !input.skipAuthoritativeEmptyViews) {
            viewIds = [];
            mergeViewIds = false;
          }
          return {
            threadId: conv.id,
            accountId: conv.account_id,
            primaryFolderId: input.folderId || undefined,
            folderIds: input.folderId ? [input.folderId] : undefined,
            mergeFolderIds: true,
            ...(viewIds !== undefined ? { viewIds, mergeViewIds } : {}),
            subject: conv.subject || '',
            latestAt: effective.iso,
            latestAtMs: effective.ms,
            isRead: conv.is_read,
            isFlagged: conv.is_flagged,
            summary: conv,
          };
        }),
      ),
    ).catch(() => undefined);
    return;
  }
  if (input.messages.length === 0) {
    return;
  }
  await runWithDiskFullGuard(() =>
    upsertCachedMailMessages(
      cacheStore,
      input.messages.map((msg) => {
        const effective = resolveEffectiveMailLatestAt(msg.received_at, msg.sort_at);
        const hasSummaryViews = Array.isArray(msg.views);
        let viewIds: readonly string[] | undefined;
        let mergeViewIds: boolean | undefined;
        if (activeViewId) {
          if (hasSummaryViews) {
            viewIds = Array.from(new Set([activeViewId, ...(msg.views ?? [])]));
            mergeViewIds = false;
          } else {
            viewIds = [activeViewId];
            mergeViewIds = true;
          }
        } else if (hasSummaryViews) {
          viewIds = msg.views ?? [];
          mergeViewIds = false;
        } else if (input.hasMailViewSummaries && !input.skipAuthoritativeEmptyViews) {
          viewIds = [];
          mergeViewIds = false;
        }
        return {
          messageId: msg.id,
          threadId: msg.thread_id,
          accountId: msg.account_id,
          folderId: msg.folder_id || input.folderId,
          dateIso: effective.iso,
          dateMs: effective.ms,
          isRead: msg.is_read,
          isFlagged: msg.is_flagged,
          ...(viewIds !== undefined ? { viewIds, mergeViewIds } : {}),
          summary: msg,
        };
      }),
    ),
  ).catch(() => undefined);
}

export async function fetchMailListPage(
  apiClient: OutpostApiClient,
  options: FetchMailListPageOptions,
): Promise<MailListPageResult> {
  const {
    selection,
    grouping,
    sort = 'default',
    cursor,
    loadedItemCount,
    limit = 50,
    signal,
    cacheStore,
    isOffline,
    accounts,
    folders,
    capabilities,
  } = options;
  const folderId = selection.kind === 'folder' ? selection.id : '';
  const hasMailViewSummaries = hasCapability(capabilities, MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES);
  const folderRole = resolveFolderRole(selection, folders ?? []);
  const skipAuthoritativeEmptyViews =
    (selection.kind === 'unified' && selection.id === 'drafts') ||
    (selection.kind === 'folder' && !folderRole) ||
    folderRole === 'drafts' ||
    folderRole === 'trash' ||
    folderRole === 'spam';

  if (isOffline) {
    return readCachedMailListPage(cacheStore, {
      selection,
      grouping,
      sort,
      cursor,
      loadedItemCount,
      limit,
      accounts,
      folders,
    });
  }

  // Never send a device-local `cache:` offset marker to the live server.
  const serverCursor = cursor && !isCacheMailCursor(cursor) ? cursor : undefined;

  if (selection.kind === 'mail_view') {
    if (grouping) {
      const res = await apiClient.GET('/api/v1/mail/views/{id}/conversations', {
        params: {
          path: { id: selection.id },
          query: {
            ...(serverCursor ? { cursor: serverCursor } : {}),
            limit,
          },
        },
        signal,
      });
      if (!res.response.ok || !res.data) {
        if (res.response.status === 404 && isBulkCacheStore(cacheStore)) {
          await runWithDiskFullGuard(() =>
            reconcileCachedMailConversationViewLinks(cacheStore, selection.id, [], {
              minLatestAtMs: null,
            }),
          ).catch(() => undefined);
        }
        throw new Error(`Could not load Mail View (${res.response.status}).`);
      }
      if (options.queryClient && typeof res.response?.headers?.get === 'function') {
        recordQuerySeq(res.response, {
          client: options.queryClient,
          queryKey: MAIL_QUERY_KEYS.list(serializeMailSelection(selection), true, sort),
        });
      }
      const raw = res.data.items ?? [];
      await hydrateMailListIntoSearchIndex(cacheStore, {
        mode: 'grouped',
        folderId: '',
        conversations: raw,
      });
      await persistMailListSummariesToBulkCache(cacheStore, {
        mode: 'grouped',
        folderId: '',
        viewId: selection.id,
        hasMailViewSummaries,
        conversations: raw,
      });
      if (!serverCursor && isBulkCacheStore(cacheStore)) {
        const minLatestAtMs = res.data.has_more ? computeMinNonPinnedTimestampMs(raw) : null;
        if (!res.data.has_more || minLatestAtMs !== null) {
          await runWithDiskFullGuard(() =>
            reconcileCachedMailConversationViewLinks(
              cacheStore,
              selection.id,
              raw.map((c) => c.id),
              { minLatestAtMs },
            ),
          ).catch(() => undefined);
        }
      }
      return {
        items: raw.map((c) => normalizeConversationSummary(c)),
        nextCursor: res.data.next_cursor ?? null,
        hasMore: Boolean(res.data.has_more),
        totalCount: raw.length,
      };
    }

    const res = await apiClient.GET('/api/v1/mail/views/{id}/messages', {
      params: {
        path: { id: selection.id },
        query: {
          ...(serverCursor ? { cursor: serverCursor } : {}),
          limit,
        },
      },
      signal,
    });
    if (!res.response.ok || !res.data) {
      if (res.response.status === 404 && isBulkCacheStore(cacheStore)) {
        await runWithDiskFullGuard(() =>
          reconcileCachedMailMessageViewLinks(cacheStore, selection.id, [], {
            minDateMs: null,
          }),
        ).catch(() => undefined);
      }
      throw new Error(`Could not load Mail View (${res.response.status}).`);
    }
    if (options.queryClient && typeof res.response?.headers?.get === 'function') {
      recordQuerySeq(res.response, {
        client: options.queryClient,
        queryKey: MAIL_QUERY_KEYS.list(serializeMailSelection(selection), false, sort),
      });
    }
    const raw = res.data.items ?? [];
    await hydrateMailListIntoSearchIndex(cacheStore, {
      mode: 'flat',
      folderId: '',
      messages: raw,
    });
    await persistMailListSummariesToBulkCache(cacheStore, {
      mode: 'flat',
      folderId: '',
      viewId: selection.id,
      hasMailViewSummaries,
      messages: raw,
    });
    if (!serverCursor && isBulkCacheStore(cacheStore)) {
      const minDateMs = res.data.has_more ? computeMinNonPinnedTimestampMs(raw) : null;
      if (!res.data.has_more || minDateMs !== null) {
        await runWithDiskFullGuard(() =>
          reconcileCachedMailMessageViewLinks(
            cacheStore,
            selection.id,
            raw.map((m) => m.id),
            { minDateMs },
          ),
        ).catch(() => undefined);
      }
    }
    return {
      items: raw.map((m) => normalizeMessageSummary(m)),
      nextCursor: res.data.next_cursor ?? null,
      hasMore: Boolean(res.data.has_more),
      totalCount: raw.length,
    };
  }

  const unifiedView = selection.kind === 'unified' ? selection.id : undefined;

  if (grouping) {
    const res = await apiClient.GET('/api/v1/mail/conversations', {
      params: {
        query: {
          ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
          ...(serverCursor ? { cursor: serverCursor } : {}),
          limit,
        },
      },
      signal,
    });
    if (!res.response.ok || !res.data) {
      throw new Error(`Could not load conversations (${res.response.status}).`);
    }
    if (options.queryClient) {
      recordQuerySeq(res.response, {
        client: options.queryClient,
        queryKey: MAIL_QUERY_KEYS.list(serializeMailSelection(selection), true, sort),
      });
    }
    const raw = res.data.items ?? [];
    await hydrateMailListIntoSearchIndex(cacheStore, {
      mode: 'grouped',
      folderId,
      conversations: raw,
    });
    await persistMailListSummariesToBulkCache(cacheStore, {
      mode: 'grouped',
      folderId,
      hasMailViewSummaries,
      skipAuthoritativeEmptyViews,
      conversations: raw,
    });
    return {
      items: raw.map((c) => normalizeConversationSummary(c, folderId)),
      nextCursor: res.data.next_cursor ?? null,
      hasMore: Boolean(res.data.has_more),
      totalCount: raw.length,
    };
  }

  const res = await apiClient.GET('/api/v1/mail/messages', {
    params: {
      query: {
        ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
        sort,
        ...(serverCursor ? { cursor: serverCursor } : {}),
        limit,
      },
    },
    signal,
  });
  if (!res.response.ok || !res.data) {
    throw new Error(`Could not load messages (${res.response.status}).`);
  }
  if (options.queryClient) {
    recordQuerySeq(res.response, {
      client: options.queryClient,
      queryKey: MAIL_QUERY_KEYS.list(serializeMailSelection(selection), false, sort),
    });
  }
  const raw = res.data.items ?? [];
  await hydrateMailListIntoSearchIndex(cacheStore, {
    mode: 'flat',
    folderId,
    messages: raw,
  });
  await persistMailListSummariesToBulkCache(cacheStore, {
    mode: 'flat',
    folderId,
    hasMailViewSummaries,
    skipAuthoritativeEmptyViews,
    messages: raw,
  });
  return {
    items: raw.map((m) => normalizeMessageSummary(m)),
    nextCursor: res.data.next_cursor ?? null,
    hasMore: Boolean(res.data.has_more),
    totalCount: raw.length,
  };
}

export interface ExecuteMailTriageInput {
  readonly actionKind: MailTriageActionKind;
  /** Explicit snapshotted `msg_...` IDs (used for offline-safe actions and flat-mode deletes). */
  readonly messageIds: readonly string[];
  /** Optional `thr_...` conversation IDs scoped by `folderId` for online-only `delete`. */
  readonly conversationIds?: readonly string[];
  /** Optional folder ID (`mfl_...`) scoping `conversationIds` for online-only `delete`. */
  readonly folderId?: string;
  readonly destinationFolderId?: string;
  readonly wakeAt?: string;
  readonly displayLabel?: string;
  readonly isOffline?: boolean;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly apiClient?: OutpostApiClient | null;
}

export type ExecuteMailTriageResult =
  | { readonly status: 'queued'; readonly record: PendingChangeRecord }
  | { readonly status: 'sent' }
  | { readonly status: 'offline_blocked'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

/**
 * Executes a Mail triage action using explicit snapshotted `message_ids` and
 * absolute read/pin/star states.
 * - Offline-safe actions enqueue into `#1088`'s `PendingChangesEngine` when
 *   available (triggering an immediate flush when online).
 * - `delete` (Delete forever) is strictly online-only and refuses offline; in
 *   grouped Trash/Spam views it sends `conversation_ids` + `folder_id` so the
 *   server permanently deletes every copy in that folder without failing on
 *   copies in other folders.
 */
export async function executeMailTriageAction(
  input: ExecuteMailTriageInput,
): Promise<ExecuteMailTriageResult> {
  const uniqueIds = Array.from(
    new Set(input.messageIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  const uniqueConversationIds = Array.from(
    new Set((input.conversationIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  const scopedFolderId = input.folderId?.trim() || undefined;

  if (input.actionKind === 'delete') {
    if (uniqueIds.length === 0 && uniqueConversationIds.length === 0) {
      return { status: 'error', message: 'No messages selected.' };
    }
    if (input.isOffline) {
      return {
        status: 'offline_blocked',
        message: 'Delete permanently is only available when online.',
      };
    }
    if (!input.apiClient) {
      return { status: 'error', message: 'Not connected to Instance.' };
    }
    try {
      const res = await input.apiClient.POST('/api/v1/mail/messages/actions', {
        body: {
          action: 'delete',
          ...(uniqueIds.length > 0 ? { message_ids: uniqueIds } : {}),
          ...(uniqueConversationIds.length > 0 ? { conversation_ids: uniqueConversationIds } : {}),
          ...(scopedFolderId ? { folder_id: scopedFolderId } : {}),
        },
      });
      if (!res.response.ok) {
        return {
          status: 'error',
          message: `Could not delete permanently (${res.response.status}).`,
        };
      }
      return { status: 'sent' };
    } catch (err) {
      return {
        status: 'error',
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not delete permanently.',
      };
    }
  }

  if (uniqueIds.length === 0) {
    return { status: 'error', message: 'No messages selected.' };
  }

  if (input.actionKind === 'move_to_inbox' || input.actionKind === 'not_spam') {
    if (input.isOffline) {
      return {
        status: 'offline_blocked',
        message:
          input.actionKind === 'not_spam'
            ? 'Not spam requires a connection.'
            : 'Move to Inbox requires a connection.',
      };
    }
    if (!input.apiClient) {
      return { status: 'error', message: 'Not connected to Instance.' };
    }
    const res = await input.apiClient.POST('/api/v1/mail/messages/actions', {
      body: {
        action: input.actionKind,
        message_ids: uniqueIds,
      },
    });
    if (!res.response.ok) {
      return {
        status: 'error',
        message: `Could not update messages (${res.response.status}).`,
      };
    }
    return { status: 'sent' };
  }

  if (input.queueEngine) {
    if (input.actionKind === 'snooze') {
      const wakeAt = input.wakeAt?.trim();
      if (!wakeAt) {
        return { status: 'error', message: 'Choose a time to snooze until.' };
      }
      const record = await enqueueMailSnooze(input.queueEngine, {
        messageIds: uniqueIds,
        wakeAt,
        displayLabel: input.displayLabel ?? 'Snooze mail',
      });
      if (!input.isOffline) {
        void input.queueEngine.flush({ ignoreBackoff: true }).catch(() => undefined);
      }
      return { status: 'queued', record };
    }

    const pendingActionMap: Record<
      Exclude<MailTriageActionKind, 'delete' | 'move_to_inbox' | 'not_spam' | 'snooze'>,
      | typeof MAIL_PENDING_ACTIONS.MARK_READ
      | typeof MAIL_PENDING_ACTIONS.MARK_UNREAD
      | typeof MAIL_PENDING_ACTIONS.PIN
      | typeof MAIL_PENDING_ACTIONS.UNPIN
      | typeof MAIL_PENDING_ACTIONS.STAR
      | typeof MAIL_PENDING_ACTIONS.UNSTAR
      | typeof MAIL_PENDING_ACTIONS.ARCHIVE
      | typeof MAIL_PENDING_ACTIONS.MOVE
      | typeof MAIL_PENDING_ACTIONS.TRASH
      | typeof MAIL_PENDING_ACTIONS.MARK_SPAM
    > = {
      mark_read: MAIL_PENDING_ACTIONS.MARK_READ,
      mark_unread: MAIL_PENDING_ACTIONS.MARK_UNREAD,
      pin: MAIL_PENDING_ACTIONS.PIN,
      unpin: MAIL_PENDING_ACTIONS.UNPIN,
      star: MAIL_PENDING_ACTIONS.STAR,
      unstar: MAIL_PENDING_ACTIONS.UNSTAR,
      archive: MAIL_PENDING_ACTIONS.ARCHIVE,
      move: MAIL_PENDING_ACTIONS.MOVE,
      trash: MAIL_PENDING_ACTIONS.TRASH,
      spam: MAIL_PENDING_ACTIONS.MARK_SPAM,
    };

    const record = await enqueueMailTriageAction(input.queueEngine, {
      action: pendingActionMap[input.actionKind],
      messageIds: uniqueIds,
      destinationFolderId: input.destinationFolderId,
      displayLabel: input.displayLabel ?? null,
    });
    if (!input.isOffline) {
      void input.queueEngine.flush({ ignoreBackoff: true }).catch(() => undefined);
    }
    return { status: 'queued', record };
  }

  // Fallback direct API execution when no PendingChangesEngine is mounted.
  if (input.isOffline) {
    return { status: 'offline_blocked', message: 'Not connected to Instance.' };
  }
  if (!input.apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }
  if (input.actionKind === 'snooze') {
    const wakeAt = input.wakeAt?.trim();
    if (!wakeAt) {
      return { status: 'error', message: 'Choose a time to snooze until.' };
    }
    const res = await input.apiClient.POST('/api/v1/mail/snoozes', {
      body: {
        message_ids: uniqueIds,
        wake_at: wakeAt,
      },
    });
    if (!res.response.ok) {
      return { status: 'error', message: `Could not snooze mail (${res.response.status}).` };
    }
    return { status: 'sent' };
  }

  const serverActionMap: Record<
    Exclude<MailTriageActionKind, 'delete' | 'move_to_inbox' | 'not_spam' | 'snooze'>,
    components['schemas']['MailMessageActionRequest']['action']
  > = {
    mark_read: 'mark_read',
    mark_unread: 'mark_unread',
    pin: 'pin',
    unpin: 'unpin',
    star: 'flag',
    unstar: 'unflag',
    archive: 'archive',
    move: 'move',
    trash: 'trash',
    spam: 'spam',
  };

  const res = await input.apiClient.POST('/api/v1/mail/messages/actions', {
    body: {
      action: serverActionMap[input.actionKind],
      message_ids: uniqueIds,
      ...(input.actionKind === 'move' && input.destinationFolderId
        ? { destination_folder_id: input.destinationFolderId }
        : {}),
    },
  });
  if (!res.response.ok) {
    return { status: 'error', message: `Could not update messages (${res.response.status}).` };
  }
  return { status: 'sent' };
}

export async function createCustomMailFolder(
  apiClient: OutpostApiClient,
  input: {
    readonly accountId: string;
    readonly name: string;
    readonly parentFolderId?: string;
  },
): Promise<MailFolderResource> {
  const res = await apiClient.POST('/api/v1/mail/folders', {
    params: {
      header: { 'Idempotency-Key': newIdempotencyKey() },
    },
    body: {
      account_id: input.accountId,
      name: input.name.trim(),
      ...(input.parentFolderId ? { parent_folder_id: input.parentFolderId } : {}),
    },
  });
  if (!res.response.ok || !res.data) {
    throw new Error(`Could not create folder (${res.response.status}).`);
  }
  return res.data;
}

export async function renameCustomMailFolder(
  apiClient: OutpostApiClient,
  folderId: string,
  name: string,
): Promise<MailFolderResource> {
  const res = await apiClient.PATCH('/api/v1/mail/folders/{id}', {
    params: { path: { id: folderId } },
    body: { name: name.trim() },
  });
  if (!res.response.ok || !res.data) {
    throw new Error(`Could not rename folder (${res.response.status}).`);
  }
  return res.data;
}

export async function deleteCustomMailFolder(
  apiClient: OutpostApiClient,
  folderId: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/mail/folders/{id}', {
    params: { path: { id: folderId } },
  });
  if (!res.response.ok) {
    throw new Error(`Could not delete folder (${res.response.status}).`);
  }
}

export async function emptyTrashOrSpamFolder(
  apiClient: OutpostApiClient,
  folderId: string,
  isOffline: boolean,
): Promise<void> {
  if (isOffline) {
    throw new Error('Emptying Trash or Spam is only available when online.');
  }
  const res = await apiClient.POST('/api/v1/mail/folders/{id}/empty', {
    params: { path: { id: folderId } },
  });
  if (!res.response.ok) {
    throw new Error(`Could not empty folder (${res.response.status}).`);
  }
}

export async function applyMailViewManualOverride(
  apiClient: OutpostApiClient,
  input: {
    readonly viewId: string;
    readonly action: 'manual_add' | 'manual_remove' | 'clear';
    readonly messageIds: readonly string[];
  },
): Promise<void> {
  if (input.viewId.trim().toLowerCase() === 'vip') {
    throw new Error('VIP membership is controlled per sender, not per message.');
  }
  const res = await apiClient.POST('/api/v1/mail/views/{id}/overrides', {
    params: { path: { id: input.viewId } },
    body: {
      action: input.action,
      message_ids: [...input.messageIds],
    },
  });
  if (!res.response.ok) {
    throw new Error(`Could not update Mail View (${res.response.status}).`);
  }
}

function shouldRetrySenderPhotosAddressesOnly(status: number, batch: SenderPhotoBatch): boolean {
  if (batch.addresses.length === 0 || batch.messageIds.length === 0) {
    return false;
  }
  // Retry addresses-only for client/missing-message errors (e.g. a deleted
  // message_id caused 404/400) so Contact photos survive, but never retry
  // transient auth/rate-limit/timeout/server failures.
  return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

export async function lookupSenderPhotosForTargets(
  apiClient: OutpostApiClient,
  targets: readonly SenderPhotoTarget[],
  signal?: AbortSignal,
): Promise<SenderPhotoRecord> {
  const batches = chunkSenderPhotoRequests(targets);
  if (batches.length === 0) {
    return EMPTY_SENDER_PHOTOS;
  }
  const settled = await Promise.allSettled(
    batches.map(async (batch) => {
      const res = await apiClient.POST('/api/v1/mail/sender-photos', {
        body: {
          ...(batch.addresses.length > 0 ? { addresses: [...batch.addresses] } : {}),
          ...(batch.messageIds.length > 0 ? { message_ids: [...batch.messageIds] } : {}),
        },
        signal,
      });
      if (res.response.ok && res.data?.items) {
        return res.data.items;
      }
      if (shouldRetrySenderPhotosAddressesOnly(res.response.status, batch)) {
        const fallbackRes = await apiClient.POST('/api/v1/mail/sender-photos', {
          body: { addresses: [...batch.addresses] },
          signal,
        });
        if (fallbackRes.response.ok && fallbackRes.data?.items) {
          return fallbackRes.data.items;
        }
        throw new Error(`Sender photo lookup failed (${fallbackRes.response.status})`);
      }
      throw new Error(`Sender photo lookup failed (${res.response.status})`);
    }),
  );
  const merged: SenderPhoto[] = [];
  let firstError: unknown;
  let hasFailure = false;
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      merged.push(...outcome.value);
    } else if (!hasFailure) {
      hasFailure = true;
      firstError = outcome.reason;
    }
  }
  // Never resolve a partial or empty map when ANY chunk failed transiently or
  // offline, so TanStack Query does not cache/persist an incomplete result and
  // leave senders in the failed chunk stuck as initials.
  if (hasFailure) {
    throw firstError instanceof Error
      ? firstError
      : new Error(String(firstError ?? 'Sender photo lookup failed'));
  }
  return indexSenderPhotos(merged);
}

export async function lookupMailSenderPhotosBatch(
  apiClient: OutpostApiClient,
  items: readonly (Pick<EmailListItem, 'from' | 'latestMessageId'> &
    Partial<Pick<EmailListItem, 'mode' | 'participants'>>)[],
  signal?: AbortSignal,
  ownAddresses?: ReadonlySet<string> | null,
): Promise<SenderPhotoRecord> {
  return lookupSenderPhotosForTargets(
    apiClient,
    buildSenderPhotoTargetsForMailItems(items, ownAddresses),
    signal,
  );
}

export interface SnoozePreset {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly wakeAt: string;
}

export function buildSnoozePresets(now: Date = new Date()): readonly SnoozePreset[] {
  const laterToday = new Date(now.getTime() + 3 * 60 * 60 * 1_000);
  laterToday.setMinutes(0, 0, 0);

  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(8, 0, 0, 0);

  const nextWeek = new Date(now);
  const daysUntilMon = (8 - nextWeek.getDay()) % 7 || 7;
  nextWeek.setDate(nextWeek.getDate() + daysUntilMon);
  nextWeek.setHours(8, 0, 0, 0);

  return [
    {
      id: 'later_today',
      label: 'Later today',
      subtitle: formatEmailTimestamp(laterToday.toISOString(), now),
      wakeAt: laterToday.toISOString(),
    },
    {
      id: 'tomorrow',
      label: 'Tomorrow morning',
      subtitle: '8:00 AM',
      wakeAt: tomorrow.toISOString(),
    },
    {
      id: 'next_week',
      label: 'Next week',
      subtitle: 'Mon 8:00 AM',
      wakeAt: nextWeek.toISOString(),
    },
  ];
}

export function accountHasArchiveFolder(
  folders: readonly MailFolderResource[],
  accountId: string,
): boolean {
  const accountFolders = folders.filter((f) => f.account_id === accountId);
  if (accountFolders.length === 0) {
    return true;
  }
  return accountFolders.some((f) => f.role === 'archive' && f.selectable);
}

/**
 * Creates a top-level "Archive" folder (or reuses an existing selectable
 * top-level "Archive" folder) on `accountId` and assigns it the `archive`
 * folder role via `PUT /api/v1/mail/accounts/{id}/folder-roles`, preserving
 * all other user role overrides.
 */
export async function ensureArchiveFolderForAccount(
  apiClient: OutpostApiClient,
  accountId: string,
  existingFolders: readonly MailFolderResource[],
): Promise<MailFolderResource> {
  let targetFolder = existingFolders.find(
    (f) =>
      f.account_id === accountId &&
      !f.parent_id &&
      f.selectable &&
      f.display_name.trim().toLowerCase() === 'archive',
  );

  if (!targetFolder) {
    const created = await apiClient.POST('/api/v1/mail/folders', {
      body: { account_id: accountId, name: 'Archive' },
    });
    if (!created.response.ok || !created.data) {
      const detail = (created.error as { detail?: string } | undefined)?.detail;
      throw new Error(detail || `Could not create Archive folder (${created.response.status}).`);
    }
    targetFolder = created.data;
  }

  const rolesRes = await apiClient.GET('/api/v1/mail/accounts/{id}/folder-roles', {
    params: { path: { id: accountId } },
  });
  const existingOverrides = (rolesRes.data?.items ?? [])
    .filter((item) => item.overridden && item.role !== 'archive')
    .map((item) => ({
      role: item.role,
      folder_id: item.folder_id ?? '',
    }));

  const putRes = await apiClient.PUT('/api/v1/mail/accounts/{id}/folder-roles', {
    params: { path: { id: accountId } },
    body: {
      overrides: [...existingOverrides, { role: 'archive' as const, folder_id: targetFolder.id }],
    },
  });
  if (!putRes.response.ok) {
    const detail = (putRes.error as { detail?: string } | undefined)?.detail;
    throw new Error(detail || `Could not assign Archive role (${putRes.response.status}).`);
  }

  return { ...targetFolder, role: 'archive' };
}

export function formatMailActionToastLabel(
  actionKind: MailTriageActionKind,
  count: number,
): string {
  const plural = count === 1 ? '' : ` (${count})`;
  switch (actionKind) {
    case 'archive':
      return `Archived${plural}`;
    case 'trash':
      return `Moved to Trash${plural}`;
    case 'delete':
      return `Deleted permanently${plural}`;
    case 'spam':
      return `Marked as spam${plural}`;
    case 'not_spam':
      return `Moved to Inbox${plural}`;
    case 'move_to_inbox':
      return `Moved to Inbox${plural}`;
    case 'move':
      return `Moved${plural}`;
    case 'snooze':
      return `Snoozed${plural}`;
    case 'mark_read':
      return `Marked read${plural}`;
    case 'mark_unread':
      return `Marked unread${plural}`;
    case 'star':
      return `Starred${plural}`;
    case 'unstar':
      return `Removed star${plural}`;
    case 'pin':
      return `Pinned${plural}`;
    case 'unpin':
      return `Unpinned${plural}`;
  }
}

export function undoKindForMailAction(
  actionKind: MailTriageActionKind,
): MailTriageActionKind | null {
  switch (actionKind) {
    case 'archive':
    case 'trash':
      return 'move_to_inbox';
    case 'spam':
      return 'not_spam';
    case 'mark_read':
      return 'mark_unread';
    case 'mark_unread':
      return 'mark_read';
    case 'star':
      return 'unstar';
    case 'unstar':
      return 'star';
    case 'pin':
      return 'unpin';
    case 'unpin':
      return 'pin';
    default:
      return null;
  }
}

/**
 * Returns true strictly when executing `actionKind` removes the item from the
 * currently displayed `selection` / `folderRole` (so `SwipeableRow` only uses
 * `kind: 'removing'` and `EmailScreen` only hides rows that actually leave the view).
 *
 * For example:
 * - Archiving in Inbox / All Inboxes removes the row.
 * - Archiving or Move-to-Inbox in All Mail, Starred (`flagged`), or Mail Views keeps
 *   the row in place (`false`).
 */
export function doesTriageActionRemoveFromSelection(
  actionKind: MailTriageActionKind,
  selection?: MailSelection | null,
  folderRole?: string,
): boolean {
  if (actionKind === 'trash' || actionKind === 'delete' || actionKind === 'spam') {
    return true;
  }

  if (selection) {
    switch (selection.kind) {
      case 'unified':
        switch (selection.id) {
          case 'all_inboxes':
            return actionKind === 'archive' || actionKind === 'snooze' || actionKind === 'move';
          case 'all_mail':
            return false;
          case 'flagged':
            return actionKind === 'unstar';
          case 'snoozed':
            return (
              actionKind === 'archive' || actionKind === 'move_to_inbox' || actionKind === 'move'
            );
          case 'sent':
            return actionKind === 'move';
          case 'drafts':
            return false;
        }
        break;
      case 'mail_view':
        return actionKind === 'snooze';
      case 'folder':
        if (folderRole === 'trash') {
          return actionKind === 'move_to_inbox' || actionKind === 'move';
        }
        if (folderRole === 'spam') {
          return (
            actionKind === 'not_spam' || actionKind === 'move_to_inbox' || actionKind === 'move'
          );
        }
        if (folderRole === 'archive') {
          return actionKind === 'move_to_inbox' || actionKind === 'move';
        }
        if (folderRole === 'sent') {
          return actionKind === 'move';
        }
        if (folderRole === 'snoozed') {
          return (
            actionKind === 'archive' || actionKind === 'move_to_inbox' || actionKind === 'move'
          );
        }
        // Inbox and custom folders
        return actionKind === 'archive' || actionKind === 'move' || actionKind === 'snooze';
      default:
        return false;
    }
  }

  // Fallback when standalone EmailRow is rendered with only `folderRole`.
  if (folderRole === 'trash') {
    return actionKind === 'move_to_inbox' || actionKind === 'move';
  }
  if (folderRole === 'spam') {
    return actionKind === 'not_spam' || actionKind === 'move_to_inbox' || actionKind === 'move';
  }
  if (folderRole === 'archive') {
    return actionKind === 'move_to_inbox' || actionKind === 'move';
  }
  if (folderRole === 'sent') {
    return actionKind === 'move';
  }
  if (folderRole === 'snoozed') {
    return actionKind === 'archive' || actionKind === 'move_to_inbox' || actionKind === 'move';
  }
  return actionKind === 'archive' || actionKind === 'move' || actionKind === 'snooze';
}

/**
 * Selects which Mail Account IDs pull-to-refresh should trigger upstream IMAP
 * sync for (`POST /api/v1/mail/accounts/{id}/sync`):
 * - Single-account folder view: only that folder's account (retrying `error`,
 *   skipping `reauthorization_required`).
 * - Unified views and Mail Views: every account whose state is not
 *   `reauthorization_required` (retrying `error`, matching Web `handleSyncAll`).
 */
export function resolveMailPullToRefreshAccountIds(
  selection: MailSelection,
  accounts: readonly MailAccountResource[],
  folders: readonly MailFolderResource[],
): readonly string[] {
  if (selection.kind === 'folder') {
    const folder = folders.find((f) => f.id === selection.id);
    if (folder) {
      const account = accounts.find((a) => a.id === folder.account_id);
      if (account && account.state === 'reauthorization_required') {
        return [];
      }
      return [folder.account_id];
    }
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const account of accounts) {
    if (account.state === 'reauthorization_required') {
      continue;
    }
    if (!seen.has(account.id)) {
      seen.add(account.id);
      ids.push(account.id);
    }
  }
  return ids;
}

export interface TriggerMailUpstreamSyncOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly selection: MailSelection;
  readonly accounts: readonly MailAccountResource[];
  readonly folders: readonly MailFolderResource[];
  readonly syncEngine: Pick<
    MobileSyncEngine,
    'getSnapshot' | 'subscribe' | 'subscribeEvents'
  > | null;
  readonly maxWaitMs: number;
  readonly signal?: AbortSignal;
}

/**
 * Triggers upstream Mail Account sync (`POST /api/v1/mail/accounts/{id}/sync`,
 * `202 Accepted` `{ job_id }`), subscribing to SSE `job.updated` strictly before
 * issuing any POST and waiting up to `maxWaitMs` for enqueued jobs to settle.
 * Degrades non-fatally on offline mode and per-account errors.
 */
export async function triggerMailUpstreamSync(
  options: TriggerMailUpstreamSyncOptions,
): Promise<UpstreamSyncJobsResult> {
  const { apiClient, isOffline, selection, accounts, folders, syncEngine, maxWaitMs, signal } =
    options;
  if (isOffline || !apiClient || signal?.aborted) {
    return { enqueuedJobIds: [], completedJobIds: [], timedOut: false };
  }

  const accountIds = resolveMailPullToRefreshAccountIds(selection, accounts, folders);
  if (accountIds.length === 0) {
    return { enqueuedJobIds: [], completedJobIds: [], timedOut: false };
  }

  return runUpstreamSyncAndWaitForJobs({
    syncEngine,
    maxWaitMs,
    signal,
    enqueue: async (enqueueSignal) => {
      const settled = await Promise.allSettled(
        accountIds.map(async (accountId) => {
          const res = await apiClient.POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
            signal: enqueueSignal,
          });
          if (res.response.ok && typeof res.data?.job_id === 'string' && res.data.job_id.trim()) {
            return res.data.job_id.trim();
          }
          return null;
        }),
      );
      const jobIds: string[] = [];
      for (const entry of settled) {
        if (entry.status === 'fulfilled' && entry.value) {
          jobIds.push(entry.value);
        }
      }
      return jobIds;
    },
  });
}
