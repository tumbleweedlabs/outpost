import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
} from './query-keys';
import type {
  EmailListItem,
  EmailListSection,
  MailAccountResource,
  MailCachedConversationRecord,
  MailCachedFolderFilters,
  MailCachedMessageRecord,
  MailConversation,
  MailConversationMessage,
  MailConversationSummary,
  MailFolderNode,
  MailFolderResource,
  MailListSort,
  MailMessageDetail,
  MailMessageSummary,
  MailSelection,
  MailViewResource,
  MailWeekStart,
} from './types';
import { UNIFIED_VIEW_ITEMS } from './views';

const FOLDER_ROLE_ORDER = [
  'inbox',
  'snoozed',
  'drafts',
  'sent',
  'archive',
  'spam',
  'trash',
] as const;

const FOLDER_ROLE_LABELS: Readonly<Record<string, string>> = {
  inbox: 'Inbox',
  snoozed: 'Snoozed',
  drafts: 'Drafts',
  sent: 'Sent',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

const DAY_MS = 86_400_000;
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

// -----------------------------------------------------------------------------
// Selection & folder helpers
// -----------------------------------------------------------------------------

export function serializeMailSelection(selection: MailSelection): string {
  switch (selection.kind) {
    case 'unified':
      return `unified:${selection.id}`;
    case 'mail_view':
      return `mail_view:${selection.id}`;
    case 'folder':
      return `folder:${selection.id}`;
    case 'follow_ups':
    case 'scheduled':
    case 'outbox':
    case 'waiting_to_send':
      return selection.kind;
  }
}

export function folderDisplayLabel(
  folder: Pick<MailFolderResource, 'role' | 'display_name'>,
): string {
  return (folder.role && FOLDER_ROLE_LABELS[folder.role]) || folder.display_name;
}

export function isProtectedFolder(
  folder: Pick<MailFolderResource, 'role'> &
    Partial<Pick<MailFolderResource, 'detected_role' | 'imap_name' | 'delimiter' | 'account_id'>>,
  allFolders?: readonly MailFolderResource[],
): boolean {
  if (
    folder.role ||
    folder.detected_role ||
    (folder.imap_name && folder.imap_name.toUpperCase() === 'INBOX')
  ) {
    return true;
  }
  if (!allFolders || !folder.delimiter || !folder.imap_name) {
    return false;
  }
  const prefix = folder.imap_name + folder.delimiter;
  return allFolders.some(
    (other) =>
      other.account_id === folder.account_id &&
      other.imap_name.startsWith(prefix) &&
      Boolean(other.role || other.detected_role),
  );
}

export function isGmailMailAccount(
  account?: Pick<MailAccountResource, 'provider' | 'imap_host'> | null,
): boolean {
  if (!account) {
    return false;
  }
  if (account.provider?.trim().toLowerCase() === 'gmail') {
    return true;
  }
  const host = account.imap_host?.trim().toLowerCase().replace(/\.+$/, '');
  return host === 'imap.gmail.com' || host === 'imap.googlemail.com';
}

function isGmailSystemPath(imapName: string, delimiter?: string): boolean {
  const upper = imapName.toUpperCase();
  if (upper === '[GMAIL]' || upper === '[GOOGLE MAIL]') {
    return true;
  }
  const delim = delimiter || '/';
  const idx = imapName.indexOf(delim);
  if (idx <= 0) {
    return false;
  }
  const root = imapName.slice(0, idx).toUpperCase();
  return root === '[GMAIL]' || root === '[GOOGLE MAIL]';
}

/**
 * True for legacy Gmail labels created directly beneath `INBOX/` (such as
 * `INBOX/TW Labs`) so moving them onto `Inbox (top level)` remains offered to
 * clean up the legacy `INBOX/` prefix (`RENAME "INBOX/TW Labs" "TW Labs"`).
 */
export function isLegacyGmailInboxFolder(
  folder: MailFolderResource,
  account?: Pick<MailAccountResource, 'provider' | 'imap_host'> | null,
): boolean {
  if (!isGmailMailAccount(account) || !folder.delimiter) {
    return false;
  }
  const prefix = `INBOX${folder.delimiter}`;
  if (folder.imap_name.length <= prefix.length) {
    return false;
  }
  if (folder.imap_name.slice(0, prefix.length).toUpperCase() !== prefix.toUpperCase()) {
    return false;
  }
  return !folder.imap_name.slice(prefix.length).includes(folder.delimiter);
}

export function isFolderDescendant(
  ancestor: MailFolderResource,
  candidate: MailFolderResource,
  allFolders: readonly MailFolderResource[],
): boolean {
  if (candidate.account_id !== ancestor.account_id || candidate.id === ancestor.id) {
    return false;
  }
  if (
    ancestor.delimiter &&
    candidate.imap_name.startsWith(ancestor.imap_name + ancestor.delimiter)
  ) {
    return true;
  }
  const byId = new Map(allFolders.map((f) => [f.id, f]));
  const seen = new Set<string>([candidate.id]);
  let cur = candidate.parent_id ? byId.get(candidate.parent_id) : undefined;
  while (cur && !seen.has(cur.id)) {
    if (cur.id === ancestor.id) {
      return true;
    }
    seen.add(cur.id);
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return false;
}

export interface FolderReparentDestination {
  readonly key: string;
  /** `null` moves the folder to top-level under Inbox (personal NAMESPACE prefix). */
  readonly parentFolderId: string | null;
  readonly label: string;
  readonly isInbox: boolean;
  readonly folder?: MailFolderResource;
}

/**
 * Builds the valid destinations for moving a custom Mail Folder: `Inbox (top level)`
 * (when nested or cleaning up a legacy Gmail `INBOX/...` label) followed by all
 * valid same-account custom folders sorted A–Z, excluding self, descendants, and
 * the folder's current parent.
 */
export function buildFolderReparentDestinations(
  source: MailFolderResource,
  allFolders: readonly MailFolderResource[],
  account?: Pick<MailAccountResource, 'provider' | 'imap_host'> | null,
): FolderReparentDestination[] {
  const acctFolders = allFolders.filter((f) => f.account_id === source.account_id);
  const byId = new Map(acctFolders.map((f) => [f.id, f]));
  const inbox = acctFolders.find(
    (f) => f.role === 'inbox' || f.imap_name.toUpperCase() === 'INBOX',
  );

  const out: FolderReparentDestination[] = [];
  const legacyCleanup = isLegacyGmailInboxFolder(source, account);
  const isNestedBelowCustomParent = Boolean(source.parent_id && source.parent_id !== inbox?.id);
  if (isNestedBelowCustomParent || legacyCleanup) {
    out.push({
      key: 'inbox-top-level',
      parentFolderId: null,
      label: 'Inbox (top level)',
      isInbox: true,
      folder: inbox,
    });
  }

  const gmail = isGmailMailAccount(account);
  const custom = acctFolders
    .filter(
      (f) =>
        f.selectable &&
        !f.role &&
        !f.detected_role &&
        f.imap_name.toUpperCase() !== 'INBOX' &&
        !(gmail && isGmailSystemPath(f.imap_name, f.delimiter)) &&
        f.id !== source.id &&
        f.id !== source.parent_id &&
        !isFolderDescendant(source, f, acctFolders),
    )
    .map((f) => ({
      key: f.id,
      parentFolderId: f.id,
      label: mailFolderPickerPath(f, byId),
      isInbox: false,
      folder: f,
    }))
    .sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base', numeric: true }),
    );

  out.push(...custom);
  return out;
}

export function selectionTitle(
  selection: MailSelection,
  folders: readonly MailFolderResource[],
  views: readonly MailViewResource[],
): string {
  switch (selection.kind) {
    case 'unified':
      return UNIFIED_VIEW_ITEMS.find((v) => v.id === selection.id)?.label ?? 'Mail';
    case 'follow_ups':
      return 'Follow-ups';
    case 'scheduled':
      return 'Scheduled';
    case 'outbox':
      return 'Outbox';
    case 'waiting_to_send':
      return 'Waiting to send';
    case 'mail_view':
      return views.find((v) => v.id === selection.id)?.name ?? 'View';
    case 'folder': {
      const folder = folders.find((f) => f.id === selection.id);
      return folder ? folderDisplayLabel(folder) : 'Folder';
    }
  }
}

export function isMultiAccountSelection(selection: MailSelection): boolean {
  return selection.kind !== 'folder';
}

export function resolveFolderRole(
  selection: MailSelection,
  folders: readonly MailFolderResource[],
): string | undefined {
  if (selection.kind === 'folder') {
    return folders.find((f) => f.id === selection.id)?.role || undefined;
  }
  if (selection.kind === 'unified') {
    switch (selection.id) {
      case 'all_inboxes':
        return 'inbox';
      case 'snoozed':
        return 'snoozed';
      case 'sent':
        return 'sent';
      case 'drafts':
        return 'drafts';
      default:
        return undefined;
    }
  }
  return undefined;
}

export function defaultMailSelection(
  accounts: readonly MailAccountResource[],
  folders: readonly MailFolderResource[],
  startupAccountId = '',
): MailSelection {
  const target = startupAccountId
    ? accounts.find((a) => a.id === startupAccountId)
    : accounts.length === 1
      ? accounts[0]
      : undefined;
  if (target) {
    const inbox = folders.find((f) => f.account_id === target.id && f.role === 'inbox');
    if (inbox) {
      return { kind: 'folder', id: inbox.id };
    }
  }
  return { kind: 'unified', id: 'all_inboxes' };
}

export function allInboxesUnreadCount(
  accounts: readonly MailAccountResource[],
  folders: readonly MailFolderResource[],
): number {
  const included = new Set(accounts.filter((a) => a.include_in_all_inboxes).map((a) => a.id));
  return folders
    .filter((f) => f.role === 'inbox' && included.has(f.account_id))
    .reduce((sum, f) => sum + f.unread_count, 0);
}

export function isPinnedFirstSelection(
  selection: MailSelection,
  selectedFolderRole: string | undefined,
  sort: MailListSort = 'default',
): boolean {
  if (sort === 'newest') {
    return false;
  }
  if (selection.kind === 'folder') {
    return selectedFolderRole === 'inbox';
  }
  if (selection.kind === 'unified') {
    return selection.id === 'all_inboxes';
  }
  return false;
}

export function shouldGroupByDate(
  selection: MailSelection,
  selectedFolderRole: string | undefined,
): boolean {
  if (
    selection.kind === 'scheduled' ||
    selection.kind === 'follow_ups' ||
    selection.kind === 'outbox' ||
    selection.kind === 'waiting_to_send'
  ) {
    return false;
  }
  if (selection.kind === 'unified' && selection.id === 'drafts') {
    return false;
  }
  if (selection.kind === 'folder' && selectedFolderRole === 'drafts') {
    return false;
  }
  return true;
}

function folderRoleRank(role?: string): number {
  const idx = FOLDER_ROLE_ORDER.indexOf((role ?? '') as (typeof FOLDER_ROLE_ORDER)[number]);
  return idx < 0 ? FOLDER_ROLE_ORDER.length : idx;
}

export function buildMailFolderTree(folders: readonly MailFolderResource[]): MailFolderNode[] {
  const mutableNodes = new Map<
    string,
    { folder: MailFolderResource; children: MailFolderNode[] }
  >();
  const inboxByAccount = new Map<
    string,
    { folder: MailFolderResource; children: MailFolderNode[] }
  >();
  for (const folder of folders) {
    const node = { folder, children: [] as MailFolderNode[] };
    mutableNodes.set(folder.id, node);
    if (folder.role === 'inbox' && !inboxByAccount.has(folder.account_id)) {
      inboxByAccount.set(folder.account_id, node);
    }
  }
  const roots: { folder: MailFolderResource; children: MailFolderNode[] }[] = [];
  for (const node of mutableNodes.values()) {
    const parent = node.folder.parent_id ? mutableNodes.get(node.folder.parent_id) : undefined;
    if (node.folder.role) {
      roots.push(node);
    } else if (parent) {
      parent.children.push(node);
    } else {
      const inbox = inboxByAccount.get(node.folder.account_id);
      if (inbox) {
        inbox.children.push(node);
      } else {
        roots.push(node);
      }
    }
  }

  const byName = (a: MailFolderNode, b: MailFolderNode) =>
    a.folder.display_name.localeCompare(b.folder.display_name, undefined, {
      sensitivity: 'base',
      numeric: true,
    });

  const prune = (list: readonly MailFolderNode[]): MailFolderNode[] =>
    list
      .map((n) => ({ folder: n.folder, children: prune(n.children).sort(byName) }))
      .filter((n) => n.folder.selectable || n.children.length > 0);

  return prune(roots).sort(
    (a, b) => folderRoleRank(a.folder.role) - folderRoleRank(b.folder.role) || byName(a, b),
  );
}

/**
 * Returns the ancestor folder IDs that must be expanded in the rendered folder
 * tree to reveal `folderId`. Stops whenever a folder has a built-in role so
 * lifted role folders (and custom folders nested beneath them) never expand
 * `Inbox`, while top-level custom folders visually attached under `Inbox`
 * include the account's `Inbox` ID.
 */
export function mailFolderAncestorIds(
  folders: readonly MailFolderResource[],
  folderId: string | undefined,
): Set<string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out = new Set<string>();
  let cur = folderId ? byId.get(folderId) : undefined;
  while (cur && !cur.role) {
    const parent = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    if (!parent) {
      const inbox = folders.find((f) => f.role === 'inbox' && f.account_id === cur!.account_id);
      if (inbox && inbox.id !== cur.id) {
        out.add(inbox.id);
      }
      break;
    }
    if (out.has(parent.id)) {
      break;
    }
    out.add(parent.id);
    cur = parent;
  }
  return out;
}

/**
 * Formats a folder's Move picker path as `"Parent / Child"`, stopping before
 * any built-in role folder so nested custom folders are never prefixed with
 * `"Inbox /"`.
 */
export function mailFolderPickerPath(
  folder: MailFolderResource,
  byId: ReadonlyMap<string, MailFolderResource>,
): string {
  const parts = [folderDisplayLabel(folder)];
  let cur = folder.parent_id ? byId.get(folder.parent_id) : undefined;
  const seen = new Set<string>([folder.id]);
  while (cur && !seen.has(cur.id) && !cur.role) {
    seen.add(cur.id);
    parts.unshift(folderDisplayLabel(cur));
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return parts.join(' / ');
}

/**
 * Resolves SQLite folder/view filter criteria for offline `readListPage` queries.
 * Mail Views query `mail_cached_*_views` directly (rendering before folders load),
 * while Unified views require loaded folders to resolve Inbox/Sent/Snoozed and
 * exclude Trash/Spam reliably.
 */
export function resolveCachedMailFolderFilters(
  selection: MailSelection,
  accounts?: readonly MailAccountResource[],
  folders?: readonly MailFolderResource[],
): MailCachedFolderFilters {
  if (selection.kind === 'folder') {
    return { folderId: selection.id };
  }

  const trashAndSpamIds = (folders ?? [])
    .filter((f) => f.role === 'trash' || f.role === 'spam')
    .map((f) => f.id);

  if (selection.kind === 'mail_view') {
    return { excludeFolderIds: trashAndSpamIds };
  }

  if (!folders || folders.length === 0) {
    return { emptyResult: true };
  }

  if (selection.kind === 'unified') {
    switch (selection.id) {
      case 'all_inboxes': {
        const includedAccountIds =
          accounts && accounts.length > 0
            ? new Set(accounts.filter((a) => a.include_in_all_inboxes).map((a) => a.id))
            : null;
        const inboxFolderIds = folders
          .filter(
            (f) =>
              f.role === 'inbox' && (!includedAccountIds || includedAccountIds.has(f.account_id)),
          )
          .map((f) => f.id);
        return inboxFolderIds.length > 0 ? { folderIds: inboxFolderIds } : { emptyResult: true };
      }
      case 'sent': {
        const sentIds = folders.filter((f) => f.role === 'sent').map((f) => f.id);
        return sentIds.length > 0 ? { folderIds: sentIds } : { emptyResult: true };
      }
      case 'snoozed': {
        const snoozedIds = folders.filter((f) => f.role === 'snoozed').map((f) => f.id);
        return snoozedIds.length > 0 ? { folderIds: snoozedIds } : { emptyResult: true };
      }
      case 'flagged':
        return { isFlagged: true, excludeFolderIds: trashAndSpamIds };
      case 'all_mail':
        return { excludeFolderIds: trashAndSpamIds };
      default:
        return { emptyResult: true };
    }
  }

  return { emptyResult: true };
}

// -----------------------------------------------------------------------------
// Normalization & offline list sorting helpers
// -----------------------------------------------------------------------------

export function normalizeConversationSummary(
  conv: MailConversationSummary,
  folderId = '',
): EmailListItem {
  const primarySender = conv.from ?? conv.participants?.[0] ?? null;
  const sortAt = conv.sort_at || conv.draft_updated_at || conv.latest_at;
  return {
    id: conv.id,
    mode: 'grouped',
    latestMessageId: conv.latest_message_id,
    messageIds: conv.latest_message_id ? [conv.latest_message_id] : [],
    threadId: conv.id,
    accountId: conv.account_id,
    folderId,
    from: primarySender,
    participants: conv.participants ?? (primarySender ? [primarySender] : []),
    subject: conv.subject || '(No subject)',
    snippet: conv.snippet ?? '',
    sortAt,
    receivedAt: conv.latest_at,
    isRead: conv.is_read,
    isFlagged: conv.is_flagged,
    isPinned: conv.is_pinned,
    hasAttachments: conv.has_attachments,
    messageCount: conv.message_count,
    unreadCount: conv.unread_count,
    hasDraft: Boolean(conv.has_draft),
    draftId: conv.draft_id ?? null,
    draftSnippet: conv.draft_snippet ?? null,
    draftUpdatedAt: conv.draft_updated_at ?? null,
    draftCount: conv.draft_count ?? (conv.has_draft ? 1 : 0),
    snoozedUntil: conv.snoozed_until ?? null,
    canMoveToInbox: Boolean(conv.can_move_to_inbox),
  };
}

export function normalizeMessageSummary(msg: MailMessageSummary): EmailListItem {
  const sortAt = msg.sort_at || msg.draft_updated_at || msg.received_at;
  return {
    id: msg.id,
    mode: 'flat',
    latestMessageId: msg.id,
    messageIds: [msg.id],
    threadId: msg.thread_id,
    accountId: msg.account_id,
    folderId: msg.folder_id,
    from: msg.from ?? null,
    participants: msg.from ? [msg.from] : [],
    subject: msg.subject || '(No subject)',
    snippet: msg.snippet ?? '',
    sortAt,
    receivedAt: msg.received_at,
    isRead: msg.is_read,
    isFlagged: msg.is_flagged,
    isPinned: msg.is_pinned,
    hasAttachments: msg.has_attachments,
    messageCount: 1,
    unreadCount: msg.is_read ? 0 : 1,
    hasDraft: Boolean(msg.has_draft || msg.is_draft),
    draftId: msg.draft_id ?? null,
    draftSnippet: msg.draft_snippet ?? null,
    draftUpdatedAt: msg.draft_updated_at ?? null,
    draftCount: msg.has_draft ? 1 : 0,
    snoozedUntil: msg.snoozed_until ?? null,
    canMoveToInbox: false,
  };
}

export function normalizeCachedConversationRecord(
  record: MailCachedConversationRecord<MailConversationSummary, MailConversation>,
  fallbackFolderId: string,
): EmailListItem {
  if (record.summary) {
    return normalizeConversationSummary(record.summary, fallbackFolderId || record.primaryFolderId);
  }
  const detailMsgs = record.detail?.messages ?? [];
  const latestMsg = detailMsgs[0];
  return {
    id: record.threadId,
    mode: 'grouped',
    latestMessageId: latestMsg?.id ?? '',
    messageIds: latestMsg?.id ? [latestMsg.id] : [],
    threadId: record.threadId,
    accountId: record.accountId,
    folderId: fallbackFolderId || record.primaryFolderId,
    from: latestMsg?.from ?? null,
    participants: latestMsg?.from ? [latestMsg.from] : [],
    subject: record.subject || record.detail?.subject || '(No subject)',
    snippet: latestMsg?.snippet ?? '',
    sortAt: latestMsg?.sort_at || record.latestAt,
    receivedAt: record.latestAt,
    isRead: record.isRead,
    isFlagged: record.isFlagged,
    isPinned: Boolean(latestMsg?.is_pinned),
    hasAttachments: detailMsgs.some((m) => m.has_attachments),
    messageCount: Math.max(1, detailMsgs.length),
    unreadCount: record.isRead ? 0 : Math.max(1, detailMsgs.filter((m) => !m.is_read).length),
    hasDraft: Boolean(record.detail?.drafts && record.detail.drafts.length > 0),
    draftId: record.detail?.drafts?.[0]?.id ?? null,
    draftSnippet: record.detail?.drafts?.[0]?.snippet ?? null,
    draftUpdatedAt: record.detail?.drafts?.[0]?.updated_at ?? null,
    draftCount: record.detail?.drafts?.length ?? 0,
    snoozedUntil: latestMsg?.snoozed_until ?? null,
    canMoveToInbox: false,
  };
}

export function normalizeCachedMessageRecord(
  record: MailCachedMessageRecord<MailMessageSummary | MailConversationMessage, MailMessageDetail>,
): EmailListItem {
  const source = record.summary ?? record.detail;
  if (source) {
    const sortAt =
      ('sort_at' in source && source.sort_at) ||
      source.draft_updated_at ||
      source.received_at ||
      record.dateIso;
    return {
      id: source.id || record.messageId,
      mode: 'flat',
      latestMessageId: source.id || record.messageId,
      messageIds: [source.id || record.messageId],
      threadId: source.thread_id || record.threadId,
      accountId: source.account_id || record.accountId,
      folderId: source.folder_id || record.folderId,
      from: source.from ?? null,
      participants: source.from ? [source.from] : [],
      subject: source.subject || '(No subject)',
      snippet: source.snippet ?? '',
      sortAt,
      receivedAt: source.received_at || record.dateIso,
      isRead: source.is_read ?? record.isRead,
      isFlagged: source.is_flagged ?? record.isFlagged,
      isPinned: Boolean(source.is_pinned),
      hasAttachments: Boolean(source.has_attachments),
      messageCount: 1,
      unreadCount: (source.is_read ?? record.isRead) ? 0 : 1,
      hasDraft: Boolean(source.has_draft || source.is_draft),
      draftId: source.draft_id ?? null,
      draftSnippet: source.draft_snippet ?? null,
      draftUpdatedAt: source.draft_updated_at ?? null,
      draftCount: source.has_draft ? 1 : 0,
      snoozedUntil: source.snoozed_until ?? null,
      canMoveToInbox: false,
    };
  }
  return {
    id: record.messageId,
    mode: 'flat',
    latestMessageId: record.messageId,
    messageIds: [record.messageId],
    threadId: record.threadId,
    accountId: record.accountId,
    folderId: record.folderId,
    from: null,
    participants: [],
    subject: '(No subject)',
    snippet: '',
    sortAt: record.dateIso,
    receivedAt: record.dateIso,
    isRead: record.isRead,
    isFlagged: record.isFlagged,
    isPinned: false,
    hasAttachments: false,
    messageCount: 1,
    unreadCount: record.isRead ? 0 : 1,
    hasDraft: false,
    draftId: null,
    draftSnippet: null,
    draftUpdatedAt: null,
    draftCount: 0,
    snoozedUntil: null,
    canMoveToInbox: false,
  };
}

export function sortOfflineEmailItems(
  items: readonly EmailListItem[],
  pinnedFirst: boolean,
): EmailListItem[] {
  return items.slice().sort((a, b) => {
    if (pinnedFirst && a.isPinned !== b.isPinned) {
      return a.isPinned ? -1 : 1;
    }
    const aMs = Date.parse(a.sortAt || a.receivedAt) || 0;
    const bMs = Date.parse(b.sortAt || b.receivedAt) || 0;
    if (aMs !== bMs) {
      return bMs - aMs;
    }
    return a.id.localeCompare(b.id);
  });
}

// -----------------------------------------------------------------------------
// Date grouping, timestamp, and Local-Copy Window helpers
// -----------------------------------------------------------------------------

interface CalendarDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly dayNum: number;
}

function calendarDayInTimeZone(date: Date, timeZone?: string): CalendarDay | null {
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return null;
    }
    const utc = new Date(Date.UTC(year, month - 1, day));
    return {
      year,
      month,
      day,
      weekday: utc.getUTCDay(),
      dayNum: Math.floor(utc.getTime() / DAY_MS),
    };
  } catch {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const utc = new Date(Date.UTC(year, month - 1, day));
    return {
      year,
      month,
      day,
      weekday: utc.getUTCDay(),
      dayNum: Math.floor(utc.getTime() / DAY_MS),
    };
  }
}

function weekStartOffset(weekday: number, weekStart: MailWeekStart): number {
  return weekStart === 'monday' ? (weekday + 6) % 7 : weekday;
}

export interface GroupEmailListOptions {
  readonly pinnedFirst: boolean;
  readonly now?: Date;
  readonly timeZone?: string;
  readonly weekStart?: MailWeekStart;
  readonly collapsedKeys?: ReadonlySet<string>;
}

/**
 * Groups email rows into an optional top Pinned section followed by collapsible
 * chronological date buckets (`Today`, `Yesterday`, `This week`, `Last week`,
 * `Earlier this month`, `Last month`, `<Month Year>`).
 */
export function groupEmailListItems(
  items: readonly EmailListItem[],
  options: GroupEmailListOptions,
): EmailListSection[] {
  if (items.length === 0) {
    return [];
  }
  const now = options.now ?? new Date();
  const weekStart: MailWeekStart = options.weekStart ?? 'sunday';
  const today =
    calendarDayInTimeZone(now, options.timeZone) ?? calendarDayInTimeZone(new Date(), 'UTC')!;
  const thisWeekStart = today.dayNum - weekStartOffset(today.weekday, weekStart);
  const lastWeekStart = thisWeekStart - 7;
  const lastMonthYear = today.month === 1 ? today.year - 1 : today.year;
  const lastMonth = today.month === 1 ? 12 : today.month - 1;

  const pinnedRows: EmailListItem[] = [];
  const buckets = new Map<string, { label: string; rows: EmailListItem[] }>();

  for (const item of items) {
    if (options.pinnedFirst && item.isPinned) {
      pinnedRows.push(item);
      continue;
    }
    const ts = item.sortAt || item.receivedAt;
    const rowDay = calendarDayInTimeZone(new Date(ts), options.timeZone);
    let key: string;
    let label: string;
    if (!rowDay) {
      key = 'older';
      label = 'Older';
    } else if (rowDay.dayNum >= today.dayNum) {
      key = 'today';
      label = 'Today';
    } else if (rowDay.dayNum === today.dayNum - 1) {
      key = 'yesterday';
      label = 'Yesterday';
    } else if (rowDay.dayNum >= thisWeekStart) {
      key = 'this_week';
      label = 'This week';
    } else if (rowDay.dayNum >= lastWeekStart) {
      key = 'last_week';
      label = 'Last week';
    } else if (rowDay.year === today.year && rowDay.month === today.month) {
      key = 'earlier_this_month';
      label = 'Earlier this month';
    } else if (rowDay.year === lastMonthYear && rowDay.month === lastMonth) {
      key = 'last_month';
      label = 'Last month';
    } else {
      const monthPadded = String(rowDay.month).padStart(2, '0');
      key = `month:${rowDay.year}-${monthPadded}`;
      const monthName = MONTH_NAMES[rowDay.month - 1] ?? monthPadded;
      label = `${monthName} ${rowDay.year}`;
    }

    const existing = buckets.get(key);
    if (existing) {
      existing.rows.push(item);
    } else {
      buckets.set(key, { label, rows: [item] });
    }
  }

  const collapsed = options.collapsedKeys;
  const sections: EmailListSection[] = [];
  if (pinnedRows.length > 0) {
    const isPinnedCollapsed = Boolean(collapsed?.has('pinned'));
    sections.push({
      key: 'pinned',
      label: 'Pinned',
      kind: 'pinned',
      data: isPinnedCollapsed ? [] : pinnedRows,
      totalCount: pinnedRows.length,
      isCollapsed: isPinnedCollapsed,
    });
  }
  for (const [key, entry] of buckets.entries()) {
    const isBucketCollapsed = Boolean(collapsed?.has(key));
    sections.push({
      key,
      label: entry.label,
      kind: 'date',
      data: isBucketCollapsed ? [] : entry.rows,
      totalCount: entry.rows.length,
      isCollapsed: isBucketCollapsed,
    });
  }
  return sections;
}

export function formatEmailTimestamp(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  if (sameDay) {
    try {
      return parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    } catch {
      return `${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`;
    }
  }
  const sameYear = parsed.getFullYear() === now.getFullYear();
  try {
    return parsed.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
  } catch {
    return iso.slice(0, 10);
  }
}

export function parseMailTimestampMs(raw?: string | null): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resolveEffectiveMailLatestAt(
  primary?: string | null,
  sortAt?: string | null,
): { readonly iso: string; readonly ms: number } {
  const primaryMs = parseMailTimestampMs(primary);
  const sortMs = parseMailTimestampMs(sortAt);
  if (sortMs > primaryMs && sortAt) {
    return { iso: sortAt, ms: sortMs };
  }
  return { iso: primary || sortAt || '', ms: Math.max(primaryMs, sortMs) };
}

export function computeMinNonPinnedTimestampMs(
  items: readonly {
    readonly is_pinned?: boolean;
    readonly latest_at?: string;
    readonly received_at?: string;
    readonly sort_at?: string;
  }[],
): number | null {
  let minMs: number | null = null;
  for (const item of items) {
    if (item.is_pinned) {
      continue;
    }
    const { ms } = resolveEffectiveMailLatestAt(item.latest_at ?? item.received_at, item.sort_at);
    if (ms > 0) {
      minMs = minMs === null ? ms : Math.min(minMs, ms);
    }
  }
  return minMs;
}

/**
 * Resolves the mobile Mail prefetch window (in days) for an account's server
 * `local_copy_window` (`30d`, `90d`, `1y`, `all`), defaulting to `90d` and
 * strictly capping `"all"` accounts at 1 year (`365` days) on the phone.
 */
export function resolveMobileMailPrefetchWindowDays(localCopyWindow?: string | null): number {
  const normalized = (localCopyWindow ?? '').trim().toLowerCase();
  switch (normalized) {
    case '30d':
      return 30;
    case '90d':
      return 90;
    case '1y':
    case 'all':
      return MOBILE_MAIL_PREFETCH_MAX_DAYS;
    default:
      return DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS;
  }
}

/**
 * Returns the inclusive oldest epoch-ms timestamp that mobile Mail prefetch
 * caches for an account at `nowMs`. Older mail loads on demand when scrolled or opened.
 */
export function resolveMobileMailPrefetchCutoffMs(
  localCopyWindow: string | null | undefined,
  nowMs: number,
): number {
  const days = resolveMobileMailPrefetchWindowDays(localCopyWindow);
  return Math.max(0, Math.floor(nowMs) - days * DAY_MS);
}
