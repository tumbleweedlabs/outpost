import { newIdempotencyKey, type OutpostApiClient, type components } from '@outpost/api-client';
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
  buildFolderReparentDestinations,
  buildMailFolderTree,
  canOverrideMailView,
  computeMinNonPinnedTimestampMs,
  defaultMailSelection,
  folderDisplayLabel,
  followUpDrawerBadge,
  formatEmailTimestamp as formatEmailTimestampPure,
  groupEmailListItems,
  isCacheMailCursor,
  isFolderDescendant,
  isGmailMailAccount,
  isLegacyGmailInboxFolder,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  isProtectedFolder,
  mailFolderAncestorIds,
  mailFolderPickerPath,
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
  type FolderReparentDestination,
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
import type { PendingChangeRecord } from '../../storage';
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
  buildFolderReparentDestinations,
  buildMailFolderTree,
  canOverrideMailView,
  computeMinNonPinnedTimestampMs,
  defaultMailSelection,
  folderDisplayLabel,
  followUpDrawerBadge,
  groupEmailListItems,
  isCacheMailCursor,
  isFolderDescendant,
  isGmailMailAccount,
  isLegacyGmailInboxFolder,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  isProtectedFolder,
  mailFolderAncestorIds,
  mailFolderPickerPath,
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
  type FolderReparentDestination,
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
    const detail = (res.error as { detail?: string } | undefined)?.detail;
    throw new Error(detail || `Could not rename folder (${res.response.status}).`);
  }
  return res.data;
}

export async function moveCustomMailFolder(
  apiClient: OutpostApiClient,
  folderId: string,
  parentFolderId: string | null,
): Promise<MailFolderResource> {
  const res = await apiClient.PATCH('/api/v1/mail/folders/{id}', {
    params: { path: { id: folderId } },
    body: { parent_folder_id: parentFolderId },
  });
  if (!res.response.ok || !res.data) {
    const detail = (res.error as { detail?: string } | undefined)?.detail;
    throw new Error(detail || `Could not move folder (${res.response.status}).`);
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
