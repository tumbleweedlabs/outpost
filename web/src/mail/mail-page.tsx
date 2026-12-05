import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Mail,
  Paperclip,
  RefreshCw,
  Search,
  SquarePen,
  Star,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { useMailAccounts } from '../settings/mail';
import { AccountReconnectHint } from './account-reconnect-hint';
import { ComposeButton } from './compose/compose-button';
import { openCompose, openDraft, setComposeAccount, useCompose } from './compose/store';
import { cannotSendReason } from './identities';
import { PillarBar, PillarBarLead, PillarLayout } from '../shell/pillar-frame';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { pillars } from '../shell/pillars';
import {
  useMailConversations,
  useMailFolders,
  useMailMessage,
  useMailMessages,
  useSyncMailAccount,
  useUpdateMailMessageRead,
  type MailAccount,
  type MailConversationSummary,
  type MailFolder,
  type MailMessageSummary,
} from './api';
import { ConversationReader } from './conversation-reader';
import { formatAddressDisplay, formatShortDate, senderInitial } from './format';
import { MailFolderTree, folderLabel } from './folder-tree';
import { FolderDialog, MAIL_ROWS_DRAG_TYPE, MoveFolderPicker, type FolderDialogState } from './folder-manage';
import { MailAttachments } from './attachments';
import { MailListEnd } from './list-end';
import { MailHTMLBody } from './html-body';
import { MailSourceDialog } from './source-dialog';
import { IconButton } from '../components/ui/icon-button';
import {
  MailActiveFilters,
  MailFilterButton,
  MailSearchBox,
  MailSearchResults,
  isFilterOnlyQuery,
  mailListScope,
  splitMailQuery,
  useMailSearch,
  type MailPhoneScreen,
  type MailSearchLink,
} from './search';
import { MailLayoutPicker, useMailLayout } from './reading-layout';
import { configuredShortcuts, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { useShellState } from '../shell/state';
import { availableActions, checkOnClick, keepTextOnShift, MailBulkBar, RowCheckbox, SelectAllCheckbox, useRowSelection } from './triage';
import { MailBackButton } from './back-button';
import { MessageRecipients, MessageSender } from './message-header';
import { MailThreadBar, printReader, type ShortcutBindings } from './thread-bar';
import { movingActions, useMailAction, type MailMessageAction } from './triage-api';
import { claimMoves, movedNotice, stillUndoable, undoMoves, type MovedMessage } from './undo';
import { closeToast, showToast } from '../components/ui/toast';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { formatWakeAt } from './snooze/snooze-times';
import { OutboxNavItem } from './outbox/outbox-nav';
import { OutboxView } from './outbox/outbox-view';
import { DraftsView } from './drafts/drafts-view';
import { useDraftsView } from './drafts/drafts';
import { isStackedViewport, MailReadingSplit, useStackedViewport } from './reading-split';
import { useRowGestures } from './row-gestures';
import { InlineReply, MessageReplyButtons, ReplyShortcuts, type ReplySource } from './compose/reply';
import {
  allInboxesUnread as countAllInboxesUnread,
  defaultMailSelection,
  MailUnifiedNav,
  unifiedViewLabel,
  type MailSelection,
} from './unified-nav';
import { SnoozeMenu, type SnoozeMenuHandle } from './snooze/snooze-menu';
import { snoozeAllowed, useMailSnooze, useMailUnsnooze, useSnoozedCount } from './snooze/snooze-api';
import { SnoozedUntil } from './snooze/snoozed-until';
import { ScheduledView } from './scheduled/scheduled-view';
import { useScheduledMessages } from './scheduled/scheduled';
import { userTimeZone } from './time-presets';
import './mail.css';

const mailPillar = pillars.find(({ path }) => path === '/mail')!;

const SHORT_PAUSE_READ_DELAY_MS = 1500;

/** One row of the message list: a conversation, or a single message when grouping is off. */
interface ListRow {
  /** thr_ for a conversation, msg_ for a message. */
  id: string;
  /** The newest message the row shows. */
  messageID: string;
  accountID: string;
  folderRole?: string;
  senders: string;
  senderAddresses: string;
  subject: string;
  snippet: string;
  receivedAt: string;
  isRead: boolean;
  isFlagged: boolean;
  hasAttachments: boolean;
  count: number;
  /** When a snoozed row comes back. */
  snoozedUntil?: string;
}

/** The role of the folder every row is in, when they share one. */
function sharedFolderRole(rows: ListRow[]): string | undefined {
  const role = rows[0]?.folderRole;
  return role && rows.every((row) => row.folderRole === role) ? role : undefined;
}

function conversationRow(c: MailConversationSummary): ListRow {
  const people = c.participants?.length ? c.participants : c.from ? [c.from] : [];
  return {
    id: c.id,
    messageID: c.latest_message_id,
    accountID: c.account_id,
    senders: people.length ? people.map((p) => formatAddressDisplay(p)).join(', ') : formatAddressDisplay(null),
    senderAddresses: people.map((p) => p.address ?? '').join(' '),
    subject: c.subject,
    snippet: c.snippet,
    receivedAt: c.latest_at,
    isRead: c.is_read,
    isFlagged: c.is_flagged,
    hasAttachments: c.has_attachments,
    count: c.message_count,
    snoozedUntil: c.snoozed_until || undefined,
  };
}

/** What Undo puts back besides the mail: the open message and the checked rows. */
interface UndoPoint {
  scopeKey: string;
  /** The open message, when the action took it away. */
  open: string | null;
  checked: string[];
}

/** What the rows are called in a notice. */
function rowNoun(rows: ListRow[]): string {
  const conversations = rows.filter((row) => row.id.startsWith('thr_')).length;
  if (conversations === rows.length) return 'conversation';
  return conversations === 0 ? 'message' : 'item';
}

function messageRow(m: MailMessageSummary): ListRow {
  return {
    id: m.id,
    messageID: m.id,
    accountID: m.account_id,
    senders: formatAddressDisplay(m.from),
    senderAddresses: m.from?.address ?? '',
    subject: m.subject,
    snippet: m.snippet,
    receivedAt: m.received_at,
    isRead: m.is_read,
    isFlagged: m.is_flagged,
    hasAttachments: m.has_attachments,
    count: 1,
    snoozedUntil: m.snoozed_until || undefined,
  };
}

interface SavedMailView {
  selection: MailSelection | null;
  selectedMessageID: string | null;
  outboxOpen: boolean;
}

// Preserves the active folder/view and open message per browser history entry so
// navigating to Mail settings and hitting Back returns to the exact same view.
const savedMailViews = new Map<string, SavedMailView>();

function rememberMailView(key: string, view: SavedMailView) {
  savedMailViews.delete(key);
  savedMailViews.set(key, view);
  if (savedMailViews.size > 20) {
    const oldest = savedMailViews.keys().next().value;
    if (oldest !== undefined) savedMailViews.delete(oldest);
  }
}

export function MailPage({
  userID,
  query: filter,
  onQueryChange: setFilter,
  openMessageID,
  onMessageOpened,
  phoneScreen,
  onPhoneScreen,
}: {
  userID: string;
  /** The screen a phone shows over the list, from the address. */
  phoneScreen?: MailPhoneScreen;
  /** Shows a phone screen as a new history entry, or leaves one. */
  onPhoneScreen: (screen: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => void;
} & MailSearchLink) {
  const location = useLocation();
  const historyKey = location.state.__TSR_key ?? location.state.key ?? 'default';
  const viewCacheKey = `${userID}:${historyKey}`;
  const restored = savedMailViews.get(viewCacheKey);

  // Below 768px Mail shows one screen at a time: mailboxes, list, message.
  const phone = useStackedViewport();
  // The search opens over the list header: on a phone from its button, on a
  // wider screen when the field takes focus. It stays open while it holds a query.
  const [searchOpen, setSearchOpen] = useState(() => filter.trim() !== '');
  // null until the User picks a view, so Mail opens on the default one.
  const [pickedSelection, setSelection] = useState<MailSelection | null>(() => restored?.selection ?? null);
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(() => restored?.selectedMessageID ?? null);
  // A message opened from search or a link stays open when it leaves the
  // results, as when reading it takes it out of is:unread.
  const [pinnedMessageID, setPinnedMessageID] = useState<string | null>(null);
  const [selectionSeq, setSelectionSeq] = useState(0);
  // A message the User did not pick (the next one after Archive, or one
  // reached with j/k) stays unread until they act on it in the reader.
  const [openedPassively, setOpenedPassively] = useState(false);
  const [collapsedAccounts, setCollapsedAccounts] = useState<Record<string, boolean>>({});
  const [sourceOpen, setSourceOpen] = useState(false);
  const [outboxOpen, setOutboxOpen] = useState(() => restored?.outboxOpen ?? false);

  useEffect(() => {
    rememberMailView(viewCacheKey, { selection: pickedSelection, selectedMessageID, outboxOpen });
  }, [viewCacheKey, pickedSelection, selectedMessageID, outboxOpen]);

  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const prefsQuery = useQuery(preferencesQuery(userID));
  const syncAccount = useSyncMailAccount(userID);
  const updateRead = useUpdateMailMessageRead(userID);
  const readingLayout = useMailLayout(userID);

  const accounts = accountsQuery.data ?? [];
  const folders = foldersQuery.data ?? [];
  const markReadDelay = prefsQuery.data?.mail_mark_read_delay ?? 'short_pause';
  // Conversations are on unless the User turned grouping off. Wait for the
  // preference so the list doesn't load twice.
  const prefsSettled = prefsQuery.isSuccess || prefsQuery.isError;
  const foldersSettled = foldersQuery.isSuccess || foldersQuery.isError;
  const selection = pickedSelection ?? defaultMailSelection(accounts, folders);
  // The default view can change by itself, as when a single account's Inbox
  // appears after its first sync. Keep what the User is reading open across
  // that switch, so the reader and a reply being written there stay put.
  const defaultViewKey = pickedSelection ? null : selection.kind === 'scheduled' ? 'scheduled' : `${selection.kind}:${selection.id}`;
  const [shownDefaultView, setShownDefaultView] = useState(defaultViewKey);
  if (defaultViewKey !== shownDefaultView) {
    setShownDefaultView(defaultViewKey);
    if (shownDefaultView !== null && defaultViewKey !== null && selectedMessageID !== null) {
      setPinnedMessageID(selectedMessageID);
    }
  }
  const grouping = prefsQuery.data?.mail_conversation_grouping ?? true;

  // Auto-trigger initial sync once for newly connected pending accounts when opening Mail.
  const autoSyncedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const account of accounts) {
      if (account.state === 'pending' && !account.last_synced_at && !autoSyncedRef.current.has(account.id)) {
        autoSyncedRef.current.add(account.id);
        syncAccount.mutate(account.id);
      }
    }
  }, [accounts, syncAccount]);

  const accountsByID = useMemo(() => {
    const map = new Map<string, MailAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const foldersByAccount = useMemo(() => {
    const map = new Map<string, MailFolder[]>();
    for (const f of folders) {
      const list = map.get(f.account_id) ?? [];
      list.push(f);
      map.set(f.account_id, list);
    }
    return map;
  }, [folders]);

  const allInboxesUnread = useMemo(() => countAllInboxesUnread(accounts, folders), [accounts, folders]);

  const messageFilter = useMemo(
    () =>
      selection.kind === 'folder'
        ? { folderID: selection.id }
        : selection.kind === 'unified'
          ? { view: selection.id }
          : {},
    [selection],
  );

  // Wait for the folders too, so a single account opens on its Inbox without first loading All Inboxes.
  const listEnabled = accounts.length > 0 && prefsSettled && foldersSettled && selection.kind !== 'scheduled';
  const messagesQuery = useMailMessages(userID, messageFilter, listEnabled && !grouping);
  const conversationsQuery = useMailConversations(userID, messageFilter, listEnabled && grouping);
  const listQuery = grouping ? conversationsQuery : messagesQuery;
  const allRows = useMemo<ListRow[]>(() => {
    if (!grouping) {
      return messagesQuery.data?.pages.flatMap((page) => (page.items ?? []).map(messageRow)) ?? [];
    }
    // A conversation whose newest message moved can come back on a later page; show it once.
    const seen = new Set<string>();
    const rows: ListRow[] = [];
    for (const page of conversationsQuery.data?.pages ?? []) {
      for (const c of page.items ?? []) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        rows.push(conversationRow(c));
      }
    }
    return rows;
  }, [grouping, messagesQuery.data, conversationsQuery.data]);

  // Search results are single messages, whether or not grouping is on.
  // Filters alone narrow the list on screen; typing searches all mail.
  const filterOnly = isFilterOnlyQuery(filter);
  const listScope = filterOnly ? mailListScope(selection, accounts) : null;
  const filtersOnList = listScope !== null;
  const searchText = splitMailQuery(filter).text.trim();
  const search = useMailSearch(userID, listScope ? `${filter} ${listScope}` : filter);
  const searchRows = useMemo(
    () => search.hits.map((hit) => ({ ...messageRow(hit), folderRole: hit.folder_role || undefined })),
    [search.hits],
  );
  const visibleRows = search.active ? searchRows : allRows;

  // A Command Palette result opens its message through ?message=.
  useEffect(() => {
    if (!openMessageID) return;
    setSelectedMessageID(openMessageID);
    setPinnedMessageID(openMessageID);
    setSelectionSeq((n) => n + 1);
    setOpenedPassively(false);
    setSourceOpen(false);
    onMessageOpened();
  }, [openMessageID, onMessageOpened]);

  // Nothing opens on arrival: the reader says "Select a message" until the
  // User picks one, so landing in Mail never marks anything read.

  // If the selected message disappears from the current view (e.g., switched folders), clear or reselect.
  const selectedSummary: Pick<ListRow, 'id'> | null = useMemo(
    () => visibleRows.find((row) => row.id === selectedMessageID)
      ?? (selectedMessageID !== null && selectedMessageID === pinnedMessageID ? { id: selectedMessageID } : null),
    [visibleRows, selectedMessageID, pinnedMessageID],
  );
  // A conversation row opens the conversation reader, which loads its own
  // messages; a message row or search result opens the message reader.
  const readingConversation = selectedSummary?.id.startsWith('thr_') ?? false;

  const activeMessageQuery = useMailMessage(userID, readingConversation ? null : (selectedSummary?.id ?? null));
  const activeMessage = activeMessageQuery.data ?? null;

  // Track whether the user manually marked the current selection unread so auto-read doesn't override it.
  const manualUnreadKeyRef = useRef<string | null>(null);
  const autoMarkedKeyRef = useRef<string | null>(null);
  const activeMessageID = activeMessage?.id ?? null;
  const activeMessageIsRead = activeMessage?.is_read ?? true;
  const updateReadMutate = updateRead.mutate;

  // Replying to or forwarding the open message counts as acting on it.
  const replyThreadID = useCompose((s) => s.session?.seed.reply?.threadID ?? null);
  const readArmed = !openedPassively || (selectedSummary !== null && replyThreadID === selectedSummary.id);

  useEffect(() => {
    if (!activeMessageID || activeMessageIsRead) return;
    if (markReadDelay === 'manual' || !readArmed) return;

    const key = `${activeMessageID}:${selectionSeq}`;
    if (manualUnreadKeyRef.current === key || autoMarkedKeyRef.current === key) return;

    if (markReadDelay === 'immediate') {
      autoMarkedKeyRef.current = key;
      updateReadMutate({ id: activeMessageID, isRead: true });
      return;
    }

    const timer = window.setTimeout(() => {
      if (manualUnreadKeyRef.current === key) return;
      autoMarkedKeyRef.current = key;
      updateReadMutate({ id: activeMessageID, isRead: true });
    }, SHORT_PAUSE_READ_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [activeMessageID, activeMessageIsRead, markReadDelay, readArmed, selectionSeq, updateReadMutate]);

  const headingLabel = useMemo(() => {
    if (selection.kind === 'scheduled') return 'Scheduled';
    if (selection.kind === 'unified') return unifiedViewLabel(selection.id);
    const folder = folders.find((f) => f.id === selection.id);
    return folder ? folderLabel(folder) : 'Folder';
  }, [selection, folders]);
  // Where Back from a message goes, by name.
  const listTitle = search.active && !filtersOnList ? 'Search results' : headingLabel;
  const backTo = listTitle;
  // The unread count beside the list's name, as the sidebar shows it.
  const headingUnread = selection.kind === 'folder'
    ? folders.find((f) => f.id === selection.id)?.unread_count ?? 0
    : selection.kind === 'unified' && selection.id === 'all_inboxes' ? allInboxesUnread : 0;

  // Trash and Spam show the messages there; other places leave them out of conversations.
  const selectedFolderRole =
    selection.kind === 'folder' ? folders.find((f) => f.id === selection.id)?.role : undefined;
  const includeTrash = selectedFolderRole === 'trash' || selectedFolderRole === 'spam';
  // Drafts, unified or one account's, list Outpost's drafts beside the
  // provider's and open in the composer.
  const draftsOpen = !search.active && (selectedFolderRole === 'drafts' || (selection.kind === 'unified' && selection.id === 'drafts'));
  const scheduledOpen = !search.active && selection.kind === 'scheduled';
  const draftsCount = useDraftsView(userID).data?.pages[0]?.total_count ?? 0;
  const snoozedCount = useSnoozedCount(userID, folders, grouping);
  const scheduledCount = useScheduledMessages(userID).data?.pages[0]?.total_count ?? 0;

  // Triage: checked rows, the actions this folder or view offers, and the action runner.
  const actionScopeRole = search.active || selection.kind === 'scheduled'
    ? undefined
    : selection.kind === 'folder'
      ? selectedFolderRole
      : selection.id === 'all_inboxes'
        ? 'inbox'
        : selection.id === 'drafts' || selection.id === 'sent' || selection.id === 'snoozed'
          ? selection.id
          : undefined;
  const actions = useMemo(() => availableActions(actionScopeRole), [actionScopeRole]);
  const rowIDs = useMemo(() => visibleRows.map((row) => row.id), [visibleRows]);
  const checked = useRowSelection(
    rowIDs,
    search.active
      ? `search:${filter.trim()}`
      : selection.kind === 'scheduled'
        ? 'scheduled'
        : `${selection.kind}:${selection.id}:${grouping}`,
  );
  const mailAction = useMailAction(userID);
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState<{ rows: ListRow[]; allowed: ReadonlySet<MailMessageAction> } | null>(null);
  // The list on screen now, so an Undo that comes later restores the checks
  // and the open message only to the list they were in.
  const scopeKeyRef = useRef(checked.scopeKey);
  scopeKeyRef.current = checked.scopeKey;
  const [folderDialog, setFolderDialog] = useState<FolderDialogState | null>(null);
  const [moveRows, setMoveRows] = useState<ListRow[] | null>(null);
  const [dragRows, setDragRows] = useState<ListRow[] | null>(null);
  const dragAccountIDs = useMemo(() => [...new Set((dragRows ?? []).map((row) => row.accountID))], [dragRows]);
  const conversationToggleReadRef = useRef<(() => void) | null>(null);

  const selectedRow = useMemo(
    () => visibleRows.find((row) => row.id === selectedMessageID) ?? null,
    [visibleRows, selectedMessageID],
  );
  const activeMessageFolderRole = activeMessage
    ? folders.find((f) => f.id === activeMessage.folder_id)?.role
    : undefined;
  const readerActions = useMemo(() => {
    if (readingConversation) {
      // The conversation reader has its own read toggle, which also keeps the
      // conversation from being marked read again after the delay.
      const withoutRead = new Set(actions);
      withoutRead.delete('mark_read');
      withoutRead.delete('mark_unread');
      return withoutRead;
    }
    const role = activeMessageFolderRole ?? selectedRow?.folderRole ?? actionScopeRole;
    return availableActions(role);
  }, [readingConversation, actions, activeMessageFolderRole, selectedRow?.folderRole, actionScopeRole]);
  const bulkActions = useMemo(() => {
    if (!search.active) return actions;
    const checkedRows = visibleRows.filter((row) => checked.has(row.id));
    if (checkedRows.length === 0) return actions;
    const roles = new Set(checkedRows.map((row) => row.folderRole ?? ''));
    if (roles.size === 1) {
      const [onlyRole] = roles;
      if (onlyRole === 'trash' || onlyRole === 'spam' || onlyRole === 'archive' || onlyRole === 'sent' || onlyRole === 'drafts') {
        return availableActions(onlyRole);
      }
    }
    if (checkedRows.every((row) => row.folderRole === 'trash' || row.folderRole === 'spam')) {
      return new Set<MailMessageAction>(['mark_read', 'mark_unread', 'flag', 'unflag', 'trash', 'delete']);
    }
    return actions;
  }, [search.active, actions, visibleRows, checked]);

  // The checked rows, which a folder's menu can move into it when they share
  // one account.
  const checkedRows = useMemo(() => visibleRows.filter((row) => checked.has(row.id)), [visibleRows, checked]);
  const checkedAccountIDs = useMemo(() => [...new Set(checkedRows.map((row) => row.accountID))], [checkedRows]);

  /** The checked rows, or the open row when nothing is checked. */
  function actionTargets(): ListRow[] {
    if (checked.ids.size > 0) return visibleRows.filter((row) => checked.has(row.id));
    if (selectedRow) return [selectedRow];
    if (selectedSummary && activeMessage && activeMessage.id === selectedSummary.id) {
      return [messageRow(activeMessage)];
    }
    return [];
  }

  function runAction(
    action: MailMessageAction,
    rows: ListRow[] = actionTargets(),
    allowed: ReadonlySet<MailMessageAction> = checked.ids.size > 0 ? bulkActions : readerActions,
    destinationFolderID?: string,
    confirmed = false,
  ) {
    // A move to a folder the User chose goes through the same action and job.
    if (rows.length === 0 || (action === 'move' ? !destinationFolderID : !allowed.has(action))) return;
    // Deleting for good can't be undone, so it asks first.
    if (action === 'delete' && !confirmed) {
      setConfirmDelete({ rows, allowed });
      return;
    }
    const ids = rows.map((row) => row.id);
    const before = undoPoint(ids);
    if (movingActions.has(action)) leaveRows(ids);
    mailAction.mutateAsync({
      action,
      rowIDs: ids,
      folderID: !search.active && selection.kind === 'folder' ? selection.id : undefined,
      view: !search.active && selection.kind === 'unified' ? selection.id : undefined,
      destinationFolderID,
    }).then((result) => {
      if (action === 'delete' || !movingActions.has(action)) return;
      const destination = action === 'move' ? folders.find((f) => f.id === destinationFolderID) : undefined;
      offerUndo(rows, result.moved, before, (count, noun) =>
        movedNotice(action, count, noun, destination ? folderLabel(destination) : undefined));
    }, () => {});
  }

  function undoPoint(ids: string[]): UndoPoint {
    return {
      scopeKey: checked.scopeKey,
      open: selectedMessageID && ids.includes(selectedMessageID) ? selectedMessageID : null,
      checked: [...checked.ids],
    };
  }

  /**
   * "Archived 1 conversation · Undo". Undo also works with Z and Ctrl+Z.
   * Conversations are counted as the User picked them; single messages as
   * the ones that moved, since a search can pick mail already there.
   */
  function offerUndo(
    rows: ListRow[],
    moved: MovedMessage[],
    before: UndoPoint,
    notice: (count: number, noun: string) => string,
    options: { snoozed?: boolean; undoable?: boolean } = {},
  ) {
    if (moved.length === 0) return;
    const noun = rowNoun(rows);
    const message = notice(noun === 'conversation' ? rows.length : moved.length, noun === 'conversation' ? noun : 'message');
    const token = claimMoves(moved);
    // Mail that left Snoozed can't be put back there by a move: its wake
    // time is gone.
    const fromSnoozed = moved.some((m) => folders.find((f) => f.id === m.from_folder_id)?.role === 'snoozed');
    if (fromSnoozed || options.undoable === false) {
      showToast({ message });
      return;
    }
    showToast({ message, action: { label: 'Undo', run: () => void runUndo(token, moved, before, options.snoozed ?? false) } });
  }

  async function runUndo(token: number, all: MovedMessage[], before: UndoPoint, snoozed: boolean) {
    const moved = stillUndoable(token, all);
    if (moved.length === 0) {
      showToast({ message: 'That mail has moved again since, so there’s nothing to undo' });
      return;
    }
    // The undo may wait for the move to reach the mail server first.
    const pending = showToast({ message: 'Undoing…', duration: 0 });
    try {
      await undoMoves(queryClient, userID, moved, snoozed);
    } catch (error) {
      showToast({ id: pending, message: 'Couldn’t undo that', detail: error instanceof Error ? error.message : undefined, tone: 'error' });
      return;
    }
    closeToast(pending);
    if (before.scopeKey !== scopeKeyRef.current) return;
    checked.restore(before.scopeKey, before.checked);
    // The message comes back open, but unread until the User reads it.
    if (before.open && !isStackedViewport()) {
      setSelectedMessageID(before.open);
      setSelectionSeq((n) => n + 1);
      setOpenedPassively(true);
      setSourceOpen(false);
    }
  }

  /**
   * Archive, trash, snooze and the other moves open the next message in the
   * list, unread until the User acts on it. On a phone they go back to the
   * list instead: nothing opens there by itself.
   */
  function leaveRows(ids: string[]) {
    if (selectedMessageID && ids.includes(selectedMessageID)) {
      const gone = new Set(ids);
      const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
      const next = isStackedViewport()
        ? undefined
        : visibleRows.slice(index + 1).find((row) => !gone.has(row.id)) ??
          visibleRows.slice(0, Math.max(index, 0)).reverse().find((row) => !gone.has(row.id));
      setSelectedMessageID(next?.id ?? null);
      if (pinnedMessageID && gone.has(pinnedMessageID)) setPinnedMessageID(null);
      setSelectionSeq((n) => n + 1);
      setOpenedPassively(true);
      setSourceOpen(false);
    }
  }

  // Snooze: the rows leave the list now and come back to the Inbox at the chosen time.
  const zone = userTimeZone(prefsQuery.data?.calendar_timezone);
  const mailSnooze = useMailSnooze(userID);
  const mailUnsnooze = useMailUnsnooze(userID);
  const bulkSnoozeRef = useRef<SnoozeMenuHandle>(null);
  const readerSnoozeRef = useRef<SnoozeMenuHandle>(null);
  const inSnoozed = actionScopeRole === 'snoozed';
  function canSnooze(rows: ListRow[]) {
    return rows.length > 0 && rows.every((row) => snoozeAllowed(row.folderRole ?? actionScopeRole));
  }
  function runSnooze(rows: ListRow[], wakeAt: Date) {
    if (!canSnooze(rows)) return;
    const ids = rows.map((row) => row.id);
    // Mail already snoozed only gets a new time, so it stays in the list.
    const before = undoPoint(ids);
    if (!rows.every((row) => (row.folderRole ?? actionScopeRole) === 'snoozed')) leaveRows(ids);
    mailSnooze.mutateAsync({
      rowIDs: ids,
      wakeAt,
      folderID: !search.active && selection.kind === 'folder' ? selection.id : undefined,
      view: !search.active && selection.kind === 'unified' ? selection.id : undefined,
    }).then((result) => {
      // Waking a conversation wakes all of it, so Undo is offered only when
      // none of it was snoozed already.
      const moved = new Set(result.moved.map((m) => m.message_id));
      const undoable = result.snoozed.every((id) => moved.has(id));
      offerUndo(rows, result.moved, before, (count, noun) => movedNotice('snooze', count, noun, formatWakeAt(wakeAt, zone)), {
        snoozed: true,
        undoable,
      });
    }, () => {});
  }
  function runUnsnooze(rows: ListRow[]) {
    const ids = rows.map((row) => row.id);
    leaveRows(ids);
    mailUnsnooze.mutate(ids);
  }
  function snoozeMenu(variant: 'icon' | 'toolbar', rows: ListRow[]) {
    if (!canSnooze(rows)) return null;
    return (
      <SnoozeMenu
        ref={variant === 'icon' ? bulkSnoozeRef : readerSnoozeRef}
        variant={variant}
        shortcut={shortcutBindings['mail.snooze']}
        zone={zone}
        snoozedUntil={rows.length === 1 ? rows[0]?.snoozedUntil : undefined}
        canUnsnooze={inSnoozed}
        pending={mailSnooze.isPending || mailUnsnooze.isPending}
        onSnooze={(wakeAt) => runSnooze(rows, wakeAt)}
        onUnsnooze={() => runUnsnooze(rows)}
      />
    );
  }

  function openMovePicker() {
    const rows = actionTargets();
    if (rows.length > 0) setMoveRows(rows);
  }

  function moveOpenRow(step: 1 | -1) {
    if (visibleRows.length === 0) return;
    const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
    const target = index < 0 ? visibleRows[0] : visibleRows[index + step];
    if (!target) return;
    handleSelectMessage(target.id, true);
    requestAnimationFrame(() =>
      document.querySelector(`[data-row-id="${CSS.escape(target.id)}"]`)?.scrollIntoView({ block: 'nearest' }),
    );
  }

  const overlay = useShellState((state) => state.overlay);
  const triageShortcutIDs = useMemo(
    () => new Set<ShortcutActionId>(['mail.next', 'mail.previous', 'mail.archive', 'mail.trash', 'mail.flag', 'mail.toggleRead', 'mail.select', 'mail.move', 'mail.snooze']),
    [],
  );
  const shortcutBindings = useMemo<ShortcutBindings>(
    () => Object.fromEntries(configuredShortcuts(prefsQuery.data?.shortcuts).map(({ id, binding }) => [id, binding])),
    [prefsQuery.data?.shortcuts],
  );
  const emailShortcuts = useMemo(
    () => configuredShortcuts(prefsQuery.data?.shortcuts).filter(({ id }) => triageShortcutIDs.has(id)),
    [prefsQuery.data?.shortcuts, triageShortcutIDs],
  );
  useShortcuts((action: ShortcutActionId) => {
    const rows = actionTargets();
    switch (action) {
      case 'mail.next': moveOpenRow(1); break;
      case 'mail.previous': moveOpenRow(-1); break;
      case 'mail.archive': runAction('archive', rows); break;
      case 'mail.trash': runAction('trash', rows); break;
      case 'mail.flag': runAction(rows.every((row) => row.isFlagged) ? 'unflag' : 'flag', rows); break;
      case 'mail.toggleRead':
        if (checked.ids.size === 0 && readingConversation && conversationToggleReadRef.current) conversationToggleReadRef.current();
        else if ((!grouping || search.active) && checked.ids.size === 0 && activeMessage) handleToggleRead();
        else runAction(rows.some((row) => !row.isRead) ? 'mark_read' : 'mark_unread', rows);
        break;
      case 'mail.select': if (selectedRow) checked.toggle(selectedRow.id, false); break;
      case 'mail.move': openMovePicker(); break;
      case 'mail.snooze': (checked.ids.size > 0 ? bulkSnoozeRef : readerSnoozeRef).current?.open(); break;
    }
  }, overlay !== null || outboxOpen || scheduledOpen || folderDialog !== null || moveRows !== null, emailShortcuts);

  function selectView(next: MailSelection) {
    leavePhoneScreen('mailboxes');
    setOutboxOpen(false);
    setSelection(next);
    setSelectedMessageID(null);
    setSelectionSeq((n) => n + 1);
    setSourceOpen(false);
  }

  /** Opens a message. A passive open (j/k) leaves it unread until the User acts on it. */
  function handleSelectMessage(id: string, passive = false) {
    setSelectedMessageID(id);
    setSelectionSeq((n) => n + 1);
    setOpenedPassively(passive);
    setSourceOpen(false);
  }

  /** A click, tap or scroll inside the reader means the User is reading. */
  function armRead() {
    if (openedPassively) setOpenedPassively(false);
  }

  function handleToggleRead() {
    if (!activeMessage) return;
    const nextRead = !activeMessage.is_read;
    const key = `${activeMessage.id}:${selectionSeq}`;
    if (!nextRead) {
      manualUnreadKeyRef.current = key;
    } else {
      manualUnreadKeyRef.current = null;
      autoMarkedKeyRef.current = key;
    }
    updateRead.mutate({ id: activeMessage.id, isRead: nextRead });
  }

  function handleSyncAll() {
    if (selection.kind === 'folder') {
      const folder = folders.find((f) => f.id === selection.id);
      if (folder) {
        syncAccount.mutate(folder.account_id);
        return;
      }
    }
    for (const account of accounts) {
      if (account.state !== 'reauthorization_required') {
        syncAccount.mutate(account.id);
      }
    }
  }

  // A new message starts from the account whose folder is open. A view across
  // accounts (All Inboxes) starts from the primary account (ADR-0015).
  const viewedAccount = accountsByID.get(
    (selection.kind === 'folder' ? folders.find(({ id }) => id === selection.id)?.account_id : undefined) ?? '');
  const composeAccountID = viewedAccount && cannotSendReason(viewedAccount) === '' ? viewedAccount.id : '';
  useEffect(() => {
    setComposeAccount(composeAccountID);
    return () => setComposeAccount('');
  }, [composeAccountID]);

  const showMultipleAccounts = accounts.length > 1;
  const activeAccount = activeMessage ? accountsByID.get(activeMessage.account_id) : undefined;
  const isReading = selectedSummary !== null;
  const searchBox = <MailSearchBox value={filter} onChange={setFilter} />;

  // Each phone screen over the list is a history entry, so the header arrow,
  // the browser's Back and the back gesture all return to the list as it was.
  const pushedScreen = useRef<MailPhoneScreen | null>(null);
  const lastPhoneScreen = useRef(phoneScreen);
  function showPhoneScreen(screen: MailPhoneScreen) {
    pushedScreen.current = screen;
    onPhoneScreen(screen, phoneScreen ? 'replace' : 'push');
  }
  /** Leaves `screen` when it is showing: back, when Mail added it to history. */
  function leavePhoneScreen(screen: MailPhoneScreen) {
    if (phoneScreen !== screen) return;
    if (pushedScreen.current === screen) onPhoneScreen(undefined, 'back');
    else onPhoneScreen(undefined, 'replace');
    pushedScreen.current = null;
  }
  useEffect(() => {
    const last = lastPhoneScreen.current;
    lastPhoneScreen.current = phoneScreen;
    if (!phone) {
      if (phoneScreen) onPhoneScreen(undefined, 'replace');
      pushedScreen.current = null;
      return;
    }
    if (last === 'message' && phoneScreen !== 'message' && isReading) {
      // Back from the message.
      setSelectedMessageID(null);
      setSourceOpen(false);
    } else if (phoneScreen === 'message' && !isReading) {
      // The message closed in Mail: Back to list, Archive, Trash.
      leavePhoneScreen('message');
    } else if (isReading && phoneScreen !== 'message' && last !== 'message') {
      showPhoneScreen('message');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, phoneScreen, isReading]);
  const screen = !phone ? undefined : phoneScreen === 'mailboxes' ? 'mailboxes' : isReading ? 'message' : 'list';
  // On a phone the page itself scrolls. The list keeps its place while a
  // message or the mailboxes are on screen, and those open at the top.
  const listScrollY = useRef(0);
  const shownScreen = useRef(screen);
  useEffect(() => {
    if (screen !== 'list') return;
    // Hiding the list scrolls the page to the top; that is not the list's place.
    const remember = () => {
      if (shownScreen.current === 'list') listScrollY.current = window.scrollY;
    };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [screen]);
  const shownStep = useRef(phoneScreen);
  useLayoutEffect(() => {
    const was = shownScreen.current;
    const step = shownStep.current;
    shownScreen.current = screen;
    shownStep.current = phoneScreen;
    // The screen changed, or the history step that goes with it landed.
    if (!was || (was === screen && step === phoneScreen)) return;
    const top = screen === 'list' ? listScrollY.current : 0;
    window.scrollTo(0, top);
    // The router puts the page at the top after each history step; put it
    // back once that is done.
    const frame = requestAnimationFrame(() => window.scrollTo(0, top));
    return () => cancelAnimationFrame(frame);
  }, [screen, phoneScreen]);

  // The mailboxes screen is the sidebar, so it shows even when the sidebar
  // was hidden on a wider screen.
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  useEffect(() => {
    if (screen === 'mailboxes' && !sidebarOpen) setSidebarOpen(true);
  }, [screen, sidebarOpen, setSidebarOpen]);
  const mailboxesButton = (
    <button type="button" className="mail-mailboxes-button" onClick={() => showPhoneScreen('mailboxes')}>
      <ChevronLeft size={20} aria-hidden="true" />
      <span>Mailboxes</span>
    </button>
  );

  // On a phone, a swipe archives a row and a long press starts selecting.
  const rowGestures = useRowGestures({
    enabled: phone,
    onSwipe: (id) => {
      const row = visibleRows.find((r) => r.id === id);
      if (row) runAction('archive', [row], availableActions(row.folderRole ?? actionScopeRole));
    },
    onLongPress: (id) => checked.toggle(id, false),
  });
  const selecting = checked.ids.size > 0;
  const readerSolePane = readingLayout.layout === 'list' && isReading;
  const readerBarReplaced = selecting && readingLayout.layout === 'right_split' && !phone;
  const phoneBar = (messages: readonly ReplySource[]) =>
    phone && selectedSummary ? { userID, threadID: selectedSummary.id, messages } : undefined;

  return (
    <PillarLayout
      pillar={mailPillar}
      barLayout="panes"
      sidebarFooter={<SidebarSettingsLink to="/settings/mail" label="Mail settings" testID="mail-settings-link" />}
      sidebar={
        <div className="mail-sidebar" data-testid="mail-sidebar">
          <ComposeButton />

          <MailUnifiedNav
            selected={
              outboxOpen
                ? null
                : selection.kind === 'scheduled'
                  ? 'scheduled'
                  : selection.kind === 'unified'
                    ? selection.id
                    : null
            }
            unreadCount={allInboxesUnread}
            draftsCount={draftsCount}
            snoozedCount={snoozedCount}
            scheduledCount={scheduledCount}
            onSelect={(id) =>
              selectView(id === 'scheduled' ? { kind: 'scheduled' } : { kind: 'unified', id })
            }
          />

          {accounts.length > 0 && (
            <nav className="mail-nav-section" aria-label="Mail Accounts">
              <h2 className="mail-nav-heading">Accounts</h2>
              {accounts.map((account) => {
                const expanded = !collapsedAccounts[account.id];
                const acctFolders = foldersByAccount.get(account.id) ?? [];
                return (
                  <div key={account.id} className="mail-account-group">
                    <button
                      type="button"
                      className="mail-account-toggle"
                      aria-expanded={expanded}
                      onClick={() =>
                        setCollapsedAccounts((prev) => ({
                          ...prev,
                          [account.id]: !prev[account.id],
                        }))
                      }
                    >
                      {expanded ? (
                        <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                      )}
                      <span className="mail-account-dot" style={{ background: account.color }} aria-hidden="true" />
                      <span className="mail-account-label">
                        <span>{account.name}</span>
                        <small>{account.email}</small>
                      </span>
                      {(account.state === 'error' || account.state === 'reauthorization_required') && (
                        <AlertTriangle
                          size={14}
                          strokeWidth={1.75}
                          className="mail-account-warn-icon"
                          aria-label={account.last_error || 'Sync error'}
                        />
                      )}
                    </button>
                    <AccountReconnectHint account={account} />
                    {expanded && (
                      <ul className="mail-nav-list">
                        {acctFolders.length === 0 ? (
                          <li className="mail-folder-syncing">
                            {account.state === 'reauthorization_required' ? 'Reconnect required' : 'Syncing Inbox…'}
                          </li>
                        ) : (
                          <MailFolderTree
                            folders={acctFolders}
                            selectedID={selection.kind === 'folder' ? selection.id : undefined}
                            onSelect={(id) => selectView({ kind: 'folder', id })}
                            manage={{
                              onNewFolder: (parent) => setFolderDialog({ kind: 'create', accountID: account.id, parent }),
                              onRename: (folder) => setFolderDialog({ kind: 'rename', folder }),
                              onDelete: (folder) => setFolderDialog({ kind: 'delete', folder }),
                              dragAccountID: dragAccountIDs.length === 1 ? dragAccountIDs[0]! : null,
                              dragFromFolderID: !search.active && selection.kind === 'folder' ? selection.id : undefined,
                              onDropRows: (folder) => {
                                if (dragRows) runAction('move', dragRows, undefined, folder.id);
                                setDragRows(null);
                              },
                              checkedCount: checkedAccountIDs.length === 1 ? checkedRows.length : 0,
                              checkedAccountID: checkedAccountIDs.length === 1 ? checkedAccountIDs[0]! : null,
                              onMoveChecked: (folder) => runAction('move', checkedRows, undefined, folder.id),
                            }}
                          />
                        )}
                      </ul>
                    )}
                  </div>
                );
              })}
            </nav>
          )}

          <OutboxNavItem userID={userID} active={outboxOpen} onSelect={() => {
            leavePhoneScreen('mailboxes');
            setOutboxOpen(true);
          }} />
        </div>
      }
    >
      <div
        className="work-surface mail-surface"
        data-testid="mail-surface"
        data-mail-screen={screen}
        data-selecting={selecting ? '' : undefined}
      >
        {accountsQuery.isSuccess && accounts.length === 0 ? (
          <>
            <PillarBar className="mail-empty-bar">
              <PillarBarLead hideOnPhone divider={false} />
            </PillarBar>
            <div className="mail-empty-onboarding" data-testid="mail-no-accounts">
              <div className="empty-state">
                <span className="empty-icon">
                  <Mail size={24} strokeWidth={1.5} aria-hidden="true" />
                </span>
                <h2>Connect a Mail Account</h2>
                <p>Connect an IMAP Mail Account in Settings to read your Inbox here.</p>
                <Link to="/settings/mail" className="primary-button">
                  Open Mail settings
                </Link>
              </div>
            </div>
          </>
        ) : outboxOpen && !search.active ? (
          <OutboxView userID={userID} search={searchBox} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
        ) : scheduledOpen ? (
          <ScheduledView userID={userID} accounts={accounts} zone={zone} search={searchBox} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
        ) : draftsOpen ? (
          <DraftsView userID={userID} accounts={accounts} title={headingLabel} search={searchBox} mailboxes={mailboxesButton}
            lead={<PillarBarLead hideOnPhone />}
            accountID={selection.kind === 'folder' ? folders.find((f) => f.id === selection.id)?.account_id : undefined} />
        ) : (
          <>
            {selecting && (!phone || screen === 'list') && (
              <MailBulkBar
                count={checked.ids.size}
                leading={
                  <>
                    <PillarBarLead hideOnPhone />
                    <SelectAllCheckbox
                      selected={checked.ids.size}
                      total={visibleRows.length}
                      onSelectAll={checked.selectAll}
                      onClear={checked.clear}
                    />
                  </>
                }
                available={bulkActions}
                flagged={checkedRows.every((row) => row.isFlagged)}
                unread={checkedRows.some((row) => !row.isRead)}
                pending={mailAction.isPending}
                shortcuts={shortcutBindings}
                onAction={(action) => runAction(action, actionTargets(), bulkActions)}
                onClear={checked.clear}
                onMove={openMovePicker}
                snooze={snoozeMenu('icon', actionTargets())}
              />
            )}
            <MailReadingSplit
              layout={readingLayout.layout}
              reading={isReading}
              list={
                <section className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
                  <PillarBar
                    className="mail-list-header"
                    replaced={selecting}
                    data-searching={searchOpen || searchText !== '' ? '' : undefined}
                    onFocus={(event) => {
                      if (event.target.id === 'pillar-filter') setSearchOpen(true);
                    }}
                    onBlur={(event) => {
                      // On a wider screen an empty search folds away once focus
                      // leaves the header and its Filter menu.
                      const next = event.relatedTarget;
                      if (phone || searchText !== '') return;
                      if (next instanceof Node && (event.currentTarget.contains(next) || (next instanceof Element && next.closest('.mail-filter-popover')))) return;
                      setSearchOpen(false);
                    }}
                  >
                    {!readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
                    {mailboxesButton}
                    <SelectAllCheckbox
                      selected={checked.ids.size}
                      total={visibleRows.length}
                      onSelectAll={checked.selectAll}
                      onClear={checked.clear}
                    />
                    <div className="mail-list-title">
                      <h2 className="mail-list-heading">{listTitle}</h2>
                      {(!search.active || filtersOnList) && headingUnread > 0 && (
                        <span className="mail-list-count">{headingUnread}<span className="sr-only"> unread</span></span>
                      )}
                    </div>
                    {searchBox}
                    <button
                      type="button"
                      className="mail-search-cancel"
                      onClick={() => {
                        setFilter('');
                        setSearchOpen(false);
                      }}
                    >
                      Cancel
                    </button>
                    <IconButton
                      icon={Search}
                      label="Search mail"
                      className="mail-search-open"
                      onClick={() => {
                        setSearchOpen(true);
                        requestAnimationFrame(() => document.getElementById('pillar-filter')?.focus());
                      }}
                    />
                    <MailFilterButton value={filter} onChange={setFilter} />
                    <MailLayoutPicker
                      prefs={readingLayout}
                      onChange={(next) => {
                        // Switching to Full-width List shows the list, not the open message.
                        if (next === 'list') {
                          setSelectedMessageID(null);
                          setSourceOpen(false);
                        }
                      }}
                    />
                    <IconButton
                      icon={RefreshCw}
                      label="Sync now"
                      className={syncAccount.isPending ? 'mail-sync-button mail-spinning' : 'mail-sync-button'}
                      disabled={syncAccount.isPending || accounts.length === 0}
                      onClick={handleSyncAll}
                    />
                    <IconButton
                      icon={SquarePen}
                      label="Compose"
                      shortcut={shortcutBindings['email.compose']}
                      className="mail-compose-icon"
                      onClick={() => void openCompose()}
                    />
                  </PillarBar>
                  <MailActiveFilters value={filter} onChange={setFilter} />

                  {(mailAction.error ?? mailSnooze.error ?? mailUnsnooze.error) && (
                    <div className="mail-sync-banner" role="alert" data-testid="mail-action-error">
                      <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span>{(mailAction.error ?? mailSnooze.error ?? mailUnsnooze.error)?.message}</span>
                    </div>
                  )}

                  {accounts.some((a) => a.state === 'reauthorization_required' || a.state === 'error') && (
                    <div className="mail-sync-banner" role="alert">
                      <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span>
                        {accounts.find((a) => a.last_error)?.last_error ?? 'A Mail Account could not sync.'}{' '}
                        <Link to="/settings/mail">Mail settings</Link>
                      </span>
                    </div>
                  )}

                  {search.active ? (
                    <MailSearchResults
                      search={search}
                      scope={filtersOnList ? 'list' : filterOnly ? 'all mail' : 'all'}
                      selectedID={selectedSummary?.id ?? null}
                      checked={checked}
                      onSelect={(id) => {
                        // A hit on an Outpost draft opens it in the composer:
                        // the reader only shows synced messages.
                        if (id.startsWith('drf_')) {
                          void openDraft(id).catch(() => undefined);
                          return;
                        }
                        handleSelectMessage(id);
                        setPinnedMessageID(id);
                      }}
                    />
                  ) : listQuery.isPending ? (
                    <div className="mail-list-empty" role="status">
                      <p>Loading messages…</p>
                    </div>
                  ) : listQuery.isError && !listQuery.data ? (
                    // Only with nothing loaded: when a later page fails, the
                    // rows stay and the end of the list offers Try again.
                    <div className="mail-list-empty" role="alert">
                      <p>Could not load messages.</p>
                    </div>
                  ) : visibleRows.length === 0 ? (
                    <div className="mail-list-empty" role="status">
                      <p>No messages in this folder yet.</p>
                    </div>
                  ) : (
                    <div className="mail-message-list-scroll">
                      <ul className="mail-message-list" role="list" data-selecting={selecting ? '' : undefined}>
                        {visibleRows.map((row) => {
                          const isSelected = selectedSummary?.id === row.id;
                          const msgAccount = accountsByID.get(row.accountID);
                          return (
                            <li
                              key={row.id}
                              className="mail-row-item"
                              data-row-id={row.id}
                              data-selected={checked.has(row.id) ? 'true' : undefined}
                              {...rowGestures(row.id, availableActions(row.folderRole ?? actionScopeRole).has('archive'))}
                              draggable={!phone}
                              onDragStart={(e) => {
                                // The row item is what drags: Chromium starts no drag from a
                                // button. Dragging a checked row moves every checked row.
                                const rows = checked.has(row.id) ? visibleRows.filter((r) => checked.has(r.id)) : [row];
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData(MAIL_ROWS_DRAG_TYPE, rows.map((r) => r.id).join(','));
                                e.dataTransfer.setData('text/plain', rows.length === 1 ? row.subject || '(No subject)' : `${rows.length} messages`);
                                setDragRows(rows);
                              }}
                              onDragEnd={() => setDragRows(null)}
                            >
                              <RowCheckbox
                                checked={checked.has(row.id)}
                                label={`Select ${row.subject || '(No subject)'}`}
                                unread={!row.isRead}
                                onToggle={(range) => checked.toggle(row.id, range)}
                              />
                              <button
                                type="button"
                                className="mail-message-row"
                                data-message-id={row.messageID}
                                data-conversation-id={grouping ? row.id : undefined}
                                data-unread={row.isRead ? 'false' : 'true'}
                                aria-current={isSelected ? 'true' : undefined}
                                onMouseDown={keepTextOnShift}
                                onClick={(event) => {
                                  if (checkOnClick(event, row.id, checked, selectedSummary?.id ?? null)) return;
                                  // While selecting on a phone, a tap checks the row.
                                  if (phone && selecting) checked.toggle(row.id, false);
                                  else handleSelectMessage(row.id);
                                }}
                              >
                                <span className="mail-row-top">
                                  <span className="mail-row-sender">
                                    <span className="mail-unread-dot" aria-hidden="true" />
                                    {showMultipleAccounts && msgAccount && (
                                      <span
                                        className="mail-account-dot"
                                        style={{ background: msgAccount.color }}
                                        title={msgAccount.name}
                                        aria-hidden="true"
                                      />
                                    )}
                                    <span className="mail-row-senders">{row.senders}</span>
                                    {row.count > 1 && (
                                      <span className="mail-row-count" title={`${row.count} messages`}>
                                        {row.count}
                                      </span>
                                    )}
                                  </span>
                                  <span className="mail-row-meta">
                                    {row.isFlagged && <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Flagged" />}
                                    {row.hasAttachments && <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />}
                                    {row.snoozedUntil && <SnoozedUntil at={row.snoozedUntil} zone={zone} />}
                                    <time dateTime={row.receivedAt}>{formatShortDate(row.receivedAt)}</time>
                                  </span>
                                </span>
                                <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                                {row.snippet && <span className="mail-row-snippet">{row.snippet}</span>}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                      <MailListEnd
                        list={listQuery}
                        loading="Loading older mail…"
                        end={(listQuery.data?.pages.length ?? 0) > 1 ? 'No more mail' : undefined}
                      />
                    </div>
                  )}
                </section>
              }
              reader={
                <section
                  className="mail-reading-pane"
                  aria-label="Reading pane"
                  data-testid="mail-reading-pane"
                  onPointerDown={armRead}
                  onWheel={armRead}
                  onScrollCapture={armRead}
                >
                  {selectedSummary && readingConversation ? (
                    <ConversationReader
                      key={selectedSummary.id}
                      userID={userID}
                      threadID={selectedSummary.id}
                      includeTrash={includeTrash}
                      selectionSeq={selectionSeq}
                      markReadDelay={markReadDelay}
                      readArmed={readArmed}
                      accountsByID={accountsByID}
                      showAccount={showMultipleAccounts}
                      backTo={backTo}
                      lead={readerSolePane && !selecting ? <PillarBarLead hideOnPhone /> : undefined}
                      barReplaced={readerBarReplaced}
                      bar={(reader) => (
                        <MailThreadBar
                          phone={phoneBar(reader.messages)}
                          label="Conversation actions"
                          available={selectedRow ? readerActions : new Set()}
                          flagged={selectedRow?.isFlagged ?? false}
                          unread={reader.unread}
                          pending={mailAction.isPending}
                          shortcuts={shortcutBindings}
                          onAction={(action) => selectedRow && runAction(action, [selectedRow], readerActions)}
                          onToggleRead={reader.onToggleRead}
                          onMove={selectedRow ? () => setMoveRows([selectedRow]) : undefined}
                          snooze={selectedRow ? snoozeMenu('toolbar', [selectedRow]) : undefined}
                          onViewSource={reader.onViewSource}
                          onPrint={reader.onPrint}
                        />
                      )}
                      toggleReadRef={conversationToggleReadRef}
                      onBack={() => {
                        setSelectedMessageID(null);
                        setSourceOpen(false);
                      }}
                    />
                  ) : selectedSummary ? (
                    <article className="mail-reader">
                      <PillarBar className="mail-reader-toolbar" replaced={readerBarReplaced}>
                        {readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
                        <MailBackButton
                          to={backTo}
                          onClick={() => {
                            setSelectedMessageID(null);
                            setSourceOpen(false);
                          }}
                        />
                        <MailThreadBar
                          phone={phoneBar(activeMessage ? [activeMessage] : [])}
                          label="Message actions"
                          available={selectedRow || activeMessage ? readerActions : new Set()}
                          flagged={activeMessage?.is_flagged ?? selectedRow?.isFlagged ?? false}
                          unread={activeMessage ? !activeMessage.is_read : false}
                          pending={mailAction.isPending || updateRead.isPending}
                          shortcuts={shortcutBindings}
                          onAction={(action) => {
                            const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                            if (target) runAction(action, [target], readerActions);
                          }}
                          onToggleRead={handleToggleRead}
                          onMove={() => {
                            const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                            if (target) setMoveRows([target]);
                          }}
                          snooze={snoozeMenu('toolbar', selectedRow ? [selectedRow] : activeMessage ? [messageRow(activeMessage)] : [])}
                          onViewSource={activeMessage ? () => setSourceOpen(true) : undefined}
                          onPrint={activeMessage ? printReader : undefined}
                        />
                        <ReplyShortcuts
                          userID={userID}
                          threadID={selectedSummary.id}
                          messages={activeMessage ? [activeMessage] : []}
                        />
                      </PillarBar>

                      {activeMessageQuery.isPending ? (
                        <div className="mail-reader-empty" role="status">
                          <p className="muted">Loading message…</p>
                        </div>
                      ) : activeMessageQuery.isError || !activeMessage ? (
                        <div className="mail-reader-empty" role="alert">
                          <p className="inline-error">Could not load this message.</p>
                        </div>
                      ) : (
                        <div className="mail-reader-body">
                          <header className="mail-message-header">
                            <h2 className="mail-message-subject">{activeMessage.subject || '(No subject)'}</h2>
                            <div className="mail-sender-bar">
                              <span className="mail-sender-avatar" aria-hidden="true">
                                {senderInitial(activeMessage.from)}
                              </span>
                              <div className="mail-sender-details">
                                <MessageSender userID={userID} message={activeMessage} />
                                <MessageRecipients
                                  userID={userID}
                                  message={activeMessage}
                                  account={showMultipleAccounts ? activeAccount : null}
                                />
                              </div>
                              <MessageReplyButtons userID={userID} threadID={selectedSummary.id} message={activeMessage} />
                            </div>
                          </header>

                          {activeMessage.has_html ? (
                            <MailHTMLBody
                              userID={userID}
                              messageID={activeMessage.id}
                              subject={activeMessage.subject}
                              textBody={activeMessage.text_body}
                            />
                          ) : activeMessage.text_body ? (
                            <div className="mail-message-prose" data-testid="mail-message-body">
                              {activeMessage.text_body}
                            </div>
                          ) : (
                            <div className="mail-message-prose muted" data-testid="mail-message-body">
                              (Empty message body)
                            </div>
                          )}
                          <MailAttachments userID={userID} messageID={activeMessage.id} attachments={activeMessage.attachments} />
                          <InlineReply userID={userID} threadID={selectedSummary.id} />
                        </div>
                      )}
                    </article>
                  ) : (
                    <>
                      <PillarBar
                        className="mail-reader-toolbar mail-reader-toolbar-empty"
                        aria-hidden="true"
                        replaced={readerBarReplaced}
                      />
                      <div className="mail-reader-empty">
                        <div className="empty-state">
                          <span className="empty-icon">
                            <Mail size={24} strokeWidth={1.5} aria-hidden="true" />
                          </span>
                          <h2>Select a message</h2>
                          <p>Choose a message from the list to read it here.</p>
                        </div>
                      </div>
                    </>
                  )}
                </section>
              }
            />
          </>
        )}
      </div>

      {!grouping && (
        <MailSourceDialog
          userID={userID}
          messageID={activeMessage?.id ?? null}
          subject={activeMessage?.subject ?? ''}
          open={sourceOpen}
          onClose={() => setSourceOpen(false)}
        />
      )}
      {folderDialog && <FolderDialog userID={userID} state={folderDialog} onClose={() => setFolderDialog(null)} />}
      {moveRows && (
        <MoveFolderPicker
          userID={userID}
          folders={folders}
          accountIDs={[...new Set(moveRows.map((row) => row.accountID))]}
          count={moveRows.length}
          excludeFolderID={!search.active && selection.kind === 'folder' ? selection.id : undefined}
          excludeRole={sharedFolderRole(moveRows)}
          onMove={(folder) => runAction('move', moveRows, undefined, folder.id)}
          onClose={() => setMoveRows(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="Delete forever?"
          message={`${confirmDelete.rows.length === 1 ? `This ${rowNoun(confirmDelete.rows)} is` : `These ${confirmDelete.rows.length} ${rowNoun(confirmDelete.rows)}s are`} deleted for good. You can’t undo this.`}
          confirmLabel="Delete forever"
          destructive
          testID="mail-delete-confirm"
          onConfirm={() => {
            runAction('delete', confirmDelete.rows, confirmDelete.allowed, undefined, true);
            setConfirmDelete(null);
          }}
          close={() => setConfirmDelete(null)}
        />
      )}
    </PillarLayout>
  );
}
