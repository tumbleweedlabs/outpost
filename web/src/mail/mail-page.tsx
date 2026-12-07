import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  ListPlus,
  Mail,
  Paperclip,
  Pin,
  Plus,
  RefreshCw,
  Star,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import { preferencesQuery } from '../api/queries';
import { useSelectionController } from '../components/selection';
import { ContextMenu, ContextMenuActionList } from '../components/ui/context-menu';
import { MenuItem } from '../components/ui/menu';
import { useMailAccounts } from './accounts-query';
import { AddToTasksMenu, useAddToTasksController, type AddToTasksTarget } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { AccountReconnectHint } from './account-reconnect-hint';
import { openDraft, useCompose, type ReplyKind } from './compose/store';
import { PillarBar, PillarBarLead, PillarLayout } from '../shell/pillar-frame';
import { recordRecentItem } from '../shell/recent-items';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { pillars } from '../shell/pillars';
import {
  useMailConversations,
  useMailFolders,
  useMailMessage,
  useMailMessages,
  useReorderMailAccounts,
  useSyncMailAccount,
  useUpdateMailMessageRead,
  type MailAccount,
  type MailAddress,
  type MailConversationSummary,
  type MailFolder,
  type MailMessageSummary,
} from './api';
import {
  MAIL_ACCOUNT_DRAG_TYPE,
  computeAccountReorder,
  isMailAccountDrag,
  moveAccountByStep,
  type AccountDropPlacement,
} from './account-order';
import { ConversationReader } from './conversation-reader';
import { formatAddressDisplay, formatShortDate, senderInitial } from './format';
import { MailFolderTree, folderLabel } from './folder-tree';
import { FolderDialog, MAIL_ROWS_DRAG_TYPE, MoveFolderPicker, type FolderDialogState } from './folder-manage';
import {
  evaluateFolderDrop,
  evaluateUnifiedDrop,
  resolveDraggedMailRows,
  type MailDragContext,
  type MailDropVerdict,
} from './mail-drag';
import { MailAttachments } from './attachments';
import { MailListEnd } from './list-end';
import { MailHTMLBody } from './html-body';
import { MailSourceDialog } from './source-dialog';
import { IconButton } from '../components/ui/icon-button';
import {
  MailActiveFilters,
  MailFilterButton,
  MailSearchResults,
  isFilterOnlyQuery,
  mailListScope,
  useMailSearch,
  type MailPhoneScreen,
  type MailSearchLink,
} from './search';
import { MailDensityMenu, MailLayoutPicker, useMailDensity, useMailLayout } from './reading-layout';
import { MailSenderAvatar, resolveSenderPhoto, useMailSenderPhotos } from './sender-avatar';
import { useFixedKeys, type FixedKeyResult } from '../shortcuts/fixed-keys';
import { configuredShortcuts, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { useShellState } from '../shell/state';
import { availableActions, MailBulkBar, mailMessageContextActions, type MailContextMenuActions } from './triage';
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
import { InlineReply, MessageReplyButtons, openReply, ReplyShortcuts, type ReplySource } from './compose/reply';
import {
  allInboxesUnread as countAllInboxesUnread,
  defaultMailSelection,
  getSavedMailView,
  getSessionMailSelection,
  MailUnifiedNav,
  rememberMailView,
  setSessionMailSelection,
  unifiedViewLabel,
  type MailSelection,
} from './unified-nav';
import { SnoozeMenu, SnoozePickerDialog, type SnoozeMenuHandle } from './snooze/snooze-menu';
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
  primarySender: MailAddress | null;
  subject: string;
  snippet: string;
  receivedAt: string;
  isRead: boolean;
  isFlagged: boolean;
  isPinned: boolean;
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
    primarySender: c.from ?? people[0] ?? null,
    subject: c.subject,
    snippet: c.snippet,
    receivedAt: c.latest_at,
    isRead: c.is_read,
    isFlagged: c.is_flagged,
    isPinned: c.is_pinned,
    hasAttachments: c.has_attachments,
    count: c.message_count,
    snoozedUntil: c.snoozed_until || undefined,
  };
}

/** What Undo puts back besides the mail: the open message and the selected rows. */
interface UndoPoint {
  scopeKey: string;
  /** The open message, when the action took it away. */
  open: string | null;
  selected: string[];
  touchMode: boolean;
}

const MAIL_KEY_BLOCK_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="dialog"]',
  'dialog[open]',
  '[popover]:popover-open',
  '.compose-sheet',
  '.mail-composer-mount',
  '.mail-reading-pane',
].join(', ');

function isMailListKeyContext(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return true;
  return !target.closest(MAIL_KEY_BLOCK_SELECTOR);
}

function hasOpenOverlay(): boolean {
  if (document.querySelector('[popover]:popover-open, dialog[open]')) return true;
  for (const el of document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]')) {
    if (el.checkVisibility()) return true;
  }
  return false;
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
    primarySender: m.from ?? null,
    subject: m.subject,
    snippet: m.snippet,
    receivedAt: m.received_at,
    isRead: m.is_read,
    isFlagged: m.is_flagged,
    isPinned: m.is_pinned,
    hasAttachments: m.has_attachments,
    count: 1,
    snoozedUntil: m.snoozed_until || undefined,
  };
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
  const restored = getSavedMailView(viewCacheKey);

  // Below 768px Mail shows one screen at a time: mailboxes, list, message.
  const phone = useStackedViewport();
  // null until the User picks a view in this session, so fresh arrivals open
  // on the configured startup inbox while returning within the session keeps
  // what the User picked.
  const [pickedSelection, setSelection] = useState<MailSelection | null>(
    () => (restored !== undefined ? restored.selection : getSessionMailSelection(userID)),
  );
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(() => restored?.selectedMessageID ?? null);
  // A message opened from search or a link stays open when it leaves the
  // results, as when reading it takes it out of is:unread.
  const [pinnedMessageID, setPinnedMessageID] = useState<string | null>(null);
  const [focusedMessage, setFocusedMessage] = useState<{
    messageID: string;
    threadID: string | null;
    inTrash: boolean;
  } | null>(null);
  const mailTasks = useAddToTasksController(userID, null);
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
  const reorderAccounts = useReorderMailAccounts(userID);
  const updateRead = useUpdateMailMessageRead(userID);
  const readingLayout = useMailLayout(userID);
  const rowDensity = useMailDensity(userID);
  const density = rowDensity.density;

  const accounts = accountsQuery.data ?? [];
  const folders = foldersQuery.data ?? [];
  const markReadDelay = prefsQuery.data?.mail_mark_read_delay ?? 'short_pause';
  // Conversations are on unless the User turned grouping off. Wait for the
  // preference so the list doesn't load twice.
  const prefsSettled = prefsQuery.isSuccess || prefsQuery.isError;
  const foldersSettled = foldersQuery.isSuccess || foldersQuery.isError;
  const startupAccountID = prefsQuery.data?.mail_startup_account_id ?? '';
  const validPickedSelection =
    pickedSelection &&
    pickedSelection.kind === 'folder' &&
    foldersSettled &&
    !folders.some((f) => f.id === pickedSelection.id)
      ? null
      : pickedSelection;
  const selection = validPickedSelection ?? defaultMailSelection(accounts, folders, startupAccountID);
  // The default view can change by itself, as when a single account's Inbox
  // appears after its first sync. Keep what the User is reading open across
  // that switch, so the reader and a reply being written there stay put.
  const defaultViewKey = validPickedSelection ? null : selection.kind === 'scheduled' ? 'scheduled' : `${selection.kind}:${selection.id}`;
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
  const search = useMailSearch(userID, listScope ? `${filter} ${listScope}` : filter);
  const searchRows = useMemo(
    () => search.hits.map((hit) => ({ ...messageRow(hit), folderRole: hit.folder_role || undefined })),
    [search.hits],
  );
  const visibleRows = search.active ? searchRows : allRows;

  // A Command Palette result or Task email link opens its message through ?message=.
  useEffect(() => {
    if (!openMessageID) return;
    setSelectedMessageID(openMessageID);
    setPinnedMessageID(openMessageID);
    setFocusedMessage(
      openMessageID.startsWith('msg_')
        ? { messageID: openMessageID, threadID: null, inTrash: false }
        : null,
    );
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

  // When conversation grouping is enabled and a ?message=msg_... link arrives
  // (e.g. from a Task's email link), open its full conversation scrolled to
  // that specific message (Story 65, ADR-0030).
  useEffect(() => {
    if (!grouping || !focusedMessage || focusedMessage.threadID) return;
    if (!activeMessage || activeMessage.id !== focusedMessage.messageID) return;
    if (!activeMessage.thread_id || !activeMessage.thread_id.startsWith('thr_')) return;
    const msgFolderRole = folders.find((f) => f.id === activeMessage.folder_id)?.role;
    const inTrash = msgFolderRole === 'trash' || msgFolderRole === 'spam';
    setFocusedMessage({
      messageID: activeMessage.id,
      threadID: activeMessage.thread_id,
      inTrash,
    });
    setSelectedMessageID(activeMessage.thread_id);
    setPinnedMessageID(activeMessage.thread_id);
  }, [activeMessage, focusedMessage, folders, grouping]);

  // Clear focused link state as soon as the User moves to any other conversation or closes the reader.
  useEffect(() => {
    if (!focusedMessage) return;
    if (
      selectedMessageID !== focusedMessage.messageID &&
      selectedMessageID !== focusedMessage.threadID
    ) {
      setFocusedMessage(null);
    }
  }, [focusedMessage, selectedMessageID]);

  const activeFocusMessageID =
    focusedMessage &&
    (selectedSummary?.id === focusedMessage.threadID || selectedSummary?.id === focusedMessage.messageID)
      ? focusedMessage.messageID
      : null;
  const focusMessageInTrash = Boolean(activeFocusMessageID && focusedMessage?.inTrash);

  useEffect(() => {
    if (!activeMessage) return;
    recordRecentItem(userID, {
      kind: 'email',
      id: activeMessage.id,
      title: activeMessage.subject || '(No subject)',
      subtitle: activeMessage.from?.name || activeMessage.from?.address || undefined,
    });
  }, [activeMessage?.from?.address, activeMessage?.from?.name, activeMessage?.id, activeMessage?.subject, userID]);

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
  const selectedFolder =
    selection.kind === 'folder' ? folders.find((f) => f.id === selection.id) : undefined;
  const selectedFolderRole = selectedFolder?.role;
  const includeTrash = selectedFolderRole === 'trash' || selectedFolderRole === 'spam';
  const canEmptySelectedFolder =
    !search.active &&
    !!selectedFolder &&
    selectedFolder.selectable &&
    (selectedFolder.role === 'trash' || selectedFolder.role === 'spam') &&
    selectedFolder.total_count > 0;
  // Drafts, unified or one account's, list Outpost's drafts beside the
  // provider's and open in the composer.
  const draftsOpen = !search.active && (selectedFolderRole === 'drafts' || (selection.kind === 'unified' && selection.id === 'drafts'));
  const scheduledOpen = !search.active && selection.kind === 'scheduled';
  const senderPhotoTargets = useMemo(
    () => visibleRows.map((row) => ({ email: row.primarySender?.address, messageID: row.messageID })),
    [visibleRows],
  );
  const senderPhotos = useMailSenderPhotos(
    userID,
    senderPhotoTargets,
    density === 'comfortable' && !outboxOpen && !scheduledOpen && !draftsOpen,
  );
  const draftsCount = useDraftsView(userID).data?.pages[0]?.total_count ?? 0;
  const snoozedCount = useSnoozedCount(userID, folders, grouping);
  const scheduledCount = useScheduledMessages(userID).data?.pages[0]?.total_count ?? 0;

  // Triage: shared selection controller, the actions this folder or view offers, and the action runner.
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
  const selectionViewKey = validPickedSelection === null
    ? 'default'
    : validPickedSelection.kind === 'scheduled'
      ? 'scheduled'
      : `${validPickedSelection.kind}:${validPickedSelection.id}`;
  const selectionScopeKey = search.active
    ? `search:${filtersOnList ? `${selectionViewKey}:` : ''}${filter.trim()}`
    : selection.kind === 'scheduled'
      ? 'scheduled'
      : `${selectionViewKey}:${grouping}`;
  const selectableRows = useMemo(
    () => visibleRows.filter((row) => !row.id.startsWith('drf_')),
    [visibleRows],
  );
  const selectableRowsByID = useMemo(
    () => new Map(selectableRows.map((row) => [row.id, row])),
    [selectableRows],
  );
  const listPaneRef = useRef<HTMLElement>(null);
  const selectedMessageIDRef = useRef(selectedMessageID);
  selectedMessageIDRef.current = selectedMessageID;

  function openRowFromList(row: ListRow) {
    if (row.id.startsWith('drf_')) {
      void openDraft(row.id).catch(() => undefined);
      return;
    }
    handleSelectMessage(row.id);
    if (search.active) setPinnedMessageID(row.id);
  }

  const rowSelection = useSelectionController<ListRow>({
    items: selectableRows,
    getKey: (row) => row.id,
    resetKey: selectionScopeKey,
    enabled: !outboxOpen && !scheduledOpen && !draftsOpen,
    onPlainSelect: openRowFromList,
    onOpen: openRowFromList,
    focusSelector: '.mail-message-row',
    // Touch long-press is coordinated by useRowGestures so swipes and scroll-cancel share one gesture tracker.
    longPress: false,
  });

  // Sync restored or ?message=-opened single item into the shared selection highlight.
  const syncedInitialRef = useRef(false);
  useEffect(() => {
    if (syncedInitialRef.current) return;
    syncedInitialRef.current = true;
    if (restored?.selectedMessageID) rowSelection.setSingle(restored.selectedMessageID);
  }, [restored?.selectedMessageID, rowSelection]);
  useEffect(() => {
    if (openMessageID) rowSelection.setSingle(openMessageID);
  }, [openMessageID, rowSelection]);

  const mailAction = useMailAction(userID);
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState<{ rows: ListRow[]; allowed: ReadonlySet<MailMessageAction> } | null>(null);
  // The list on screen now, so an Undo that comes later restores the selection
  // and the open message only to the list they were in.
  const scopeKeyRef = useRef(selectionScopeKey);
  scopeKeyRef.current = selectionScopeKey;
  const [folderDialog, setFolderDialog] = useState<FolderDialogState | null>(null);
  const [moveRows, setMoveRows] = useState<ListRow[] | null>(null);
  const [snoozeRows, setSnoozeRows] = useState<ListRow[] | null>(null);
  const [dragRows, setDragRows] = useState<ListRow[] | null>(null);
  const dragRowsRef = useRef<ListRow[] | null>(null);
  const dragRowIDs = useMemo(() => new Set((dragRows ?? []).map((row) => row.id)), [dragRows]);
  const [dragAccountID, setDragAccountID] = useState<string | null>(null);
  const dragAccountIDRef = useRef<string | null>(null);
  const [accountDropTarget, setAccountDropTarget] = useState<{ accountID: string; placement: AccountDropPlacement } | null>(null);
  const accountDropTargetRef = useRef<{ accountID: string; placement: AccountDropPlacement } | null>(null);
  const accountDropDepthRef = useRef({ accountID: '', depth: 0 });
  const [accountOrderAnnouncement, setAccountOrderAnnouncement] = useState('');
  const accountIDs = useMemo(() => accounts.map((account) => account.id), [accounts]);
  const canReorderAccounts = !phone && accounts.length > 1;
  const conversationToggleReadRef = useRef<(() => void) | null>(null);
  const skipContextFinalFocusRef = useRef(false);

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

  const selectedRows = rowSelection.selectedItems;
  const selectedAccountIDs = useMemo(() => [...new Set(selectedRows.map((row) => row.accountID))], [selectedRows]);
  const selecting = rowSelection.bulkActive;

  function allowedActionsForRows(rows: ListRow[]): ReadonlySet<MailMessageAction> {
    if (!search.active || rows.length === 0) return actions;
    const roles = new Set(rows.map((row) => row.folderRole ?? ''));
    if (roles.size === 1) {
      const [onlyRole] = roles;
      if (onlyRole === 'trash' || onlyRole === 'spam' || onlyRole === 'archive' || onlyRole === 'sent' || onlyRole === 'drafts') {
        return availableActions(onlyRole);
      }
    }
    if (rows.every((row) => row.folderRole === 'trash' || row.folderRole === 'spam')) {
      return new Set<MailMessageAction>(['mark_read', 'mark_unread', 'flag', 'unflag', 'pin', 'unpin', 'trash', 'delete']);
    }
    return actions;
  }

  const bulkActions = useMemo(
    () => allowedActionsForRows(selectedRows),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [search.active, actions, selectedRows],
  );

  /** The selected rows, or the open row when nothing is selected. */
  function actionTargets(): ListRow[] {
    if (selectedRows.length > 0) return selectedRows;
    if (selectedRow) return [selectedRow];
    if (selectedSummary && activeMessage && activeMessage.id === selectedSummary.id) {
      return [messageRow(activeMessage)];
    }
    return [];
  }

  function runAction(
    action: MailMessageAction,
    rows: ListRow[] = actionTargets(),
    allowed: ReadonlySet<MailMessageAction> = rows.length === 1 && rows[0]?.id === selectedSummary?.id && !selecting
      ? readerActions
      : allowedActionsForRows(rows),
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
      scopeKey: selectionScopeKey,
      open: selectedMessageID && ids.includes(selectedMessageID) ? selectedMessageID : null,
      selected: selectedRows.map((row) => row.id),
      touchMode: rowSelection.touchMode,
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
    if (before.selected.length >= 2 || (before.touchMode && before.selected.length > 0)) {
      rowSelection.clear();
      if (before.touchMode) {
        for (const id of before.selected) rowSelection.enterTouchMode(id);
      } else {
        for (const id of before.selected) rowSelection.select(id, 'toggle');
      }
    } else if (before.open && !isStackedViewport()) {
      rowSelection.setSingle(before.open);
    }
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
    const gone = new Set(ids);
    let nextID: string | null = null;
    if (selectedMessageID && gone.has(selectedMessageID)) {
      const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
      const next = isStackedViewport()
        ? undefined
        : visibleRows.slice(index + 1).find((row) => !gone.has(row.id)) ??
          visibleRows.slice(0, Math.max(index, 0)).reverse().find((row) => !gone.has(row.id));
      nextID = next?.id ?? null;
      setSelectedMessageID(nextID);
      if (pinnedMessageID && gone.has(pinnedMessageID)) setPinnedMessageID(null);
      setSelectionSeq((n) => n + 1);
      setOpenedPassively(true);
      setSourceOpen(false);
    }
    const remainingSelected = selectedRows.filter((row) => !gone.has(row.id));
    if (remainingSelected.length === 0) {
      if (nextID) rowSelection.setSingle(nextID);
      else rowSelection.clear();
    } else {
      for (const id of ids) rowSelection.deselect(id);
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

  function startMailDrag(e: DragEvent, row: ListRow) {
    const rows = resolveDraggedMailRows(row, rowSelection.isSelected(row.id), selectedRows);
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData(MAIL_ROWS_DRAG_TYPE, rows.map((r) => r.id).join(','));
    e.dataTransfer.setData('text/plain', rows.length === 1 ? row.subject || '(No subject)' : `${rows.length} messages`);
    dragRowsRef.current = rows;
    setDragRows(rows);
  }

  function clearMailDrag() {
    dragRowsRef.current = null;
    setDragRows(null);
  }

  function updateAccountDropTarget(next: { accountID: string; placement: AccountDropPlacement } | null) {
    accountDropTargetRef.current = next;
    setAccountDropTarget((cur) => {
      if (cur === null && next === null) return cur;
      if (cur && next && cur.accountID === next.accountID && cur.placement === next.placement) return cur;
      return next;
    });
  }

  function startAccountDrag(e: DragEvent, account: MailAccount) {
    if (!canReorderAccounts) return;
    e.stopPropagation();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(MAIL_ACCOUNT_DRAG_TYPE, account.id);
    e.dataTransfer.setData('text/plain', account.name);
    dragAccountIDRef.current = account.id;
    setDragAccountID(account.id);
  }

  function clearAccountDrag() {
    dragAccountIDRef.current = null;
    accountDropDepthRef.current = { accountID: '', depth: 0 };
    setDragAccountID(null);
    updateAccountDropTarget(null);
  }

  function commitAccountOrder(nextOrder: string[], movedAccountID: string) {
    const movedAccount = accountsByID.get(movedAccountID);
    if (movedAccount) {
      const position = nextOrder.indexOf(movedAccountID) + 1;
      setAccountOrderAnnouncement(`Moved ${movedAccount.name} to position ${position} of ${nextOrder.length}`);
    }
    reorderAccounts.mutate(nextOrder);
  }

  function allowedActionsForDrag(rows: ListRow[]): ReadonlySet<MailMessageAction> {
    if (rows.length === 1 && rows[0]?.id === selectedSummary?.id && !selecting && !readingConversation) {
      return readerActions;
    }
    return allowedActionsForRows(rows);
  }

  function currentDragContext(): MailDragContext {
    const rows = dragRowsRef.current ?? dragRows ?? [];
    return {
      rows,
      fromFolderID: !search.active && selection.kind === 'folder' ? selection.id : undefined,
      fromUnifiedView: !search.active
        ? selection.kind === 'scheduled'
          ? 'scheduled'
          : selection.kind === 'unified'
            ? selection.id
            : undefined
        : undefined,
      fromSearch: search.active,
      allowedActions: allowedActionsForDrag(rows),
    };
  }

  function applyDropVerdict(verdict: MailDropVerdict) {
    const rows = dragRowsRef.current ?? dragRows;
    clearMailDrag();
    if (!rows || rows.length === 0 || verdict.status === 'noop') return;
    if (verdict.status === 'invalid') {
      showToast({ tone: 'error', message: verdict.message, detail: verdict.detail });
      return;
    }
    if (verdict.action === 'move') {
      runAction('move', rows, undefined, verdict.folder.id);
    } else {
      runAction(verdict.action, rows, allowedActionsForDrag(rows));
    }
  }

  function focusListRow(id: string) {
    const rowEl = listPaneRef.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
    if (!rowEl) return;
    rowEl.querySelector<HTMLElement>('.mail-message-row')?.focus({ preventScroll: true });
    rowEl.scrollIntoView({ block: 'nearest' });
  }

  function moveOpenRow(step: 1 | -1) {
    if (visibleRows.length === 0) return;
    const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
    const target = index < 0 ? visibleRows[0] : visibleRows[index + step];
    if (!target) return;
    handleSelectMessage(target.id, true);
    if (!selecting && !target.id.startsWith('drf_')) rowSelection.setSingle(target.id);
    requestAnimationFrame(() => focusListRow(target.id));
  }

  const listKeyActive =
    accounts.length > 0 &&
    !outboxOpen &&
    !scheduledOpen &&
    !draftsOpen &&
    folderDialog === null &&
    moveRows === null &&
    snoozeRows === null &&
    confirmDelete === null &&
    !sourceOpen;

  function handleMailListKey(
    event: KeyboardEvent,
    targetEl: HTMLElement | null,
    fromShortcutCard = false,
  ): FixedKeyResult {
    if (!listKeyActive || visibleRows.length === 0) return false;
    if (!isMailListKeyContext(targetEl)) return false;

    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
      const currentID = focusedID ?? selectedMessageID ?? rowSelection.anchor;
      const currentIndex = currentID ? visibleRows.findIndex((row) => row.id === currentID) : -1;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex =
        currentIndex < 0 ? 0 : Math.max(0, Math.min(visibleRows.length - 1, currentIndex + step));
      const targetRow = visibleRows[nextIndex];
      if (!targetRow) return 'keep-focus';

      if (event.shiftKey) {
        if (!targetRow.id.startsWith('drf_')) rowSelection.select(targetRow.id, 'range');
      } else if (targetRow.id.startsWith('drf_')) {
        openRowFromList(targetRow);
      } else if (
        targetRow.id !== selectedMessageID ||
        !rowSelection.isSelected(targetRow.id) ||
        rowSelection.count !== 1
      ) {
        rowSelection.select(targetRow.id, 'replace');
      }
      focusListRow(targetRow.id);
      return 'keep-focus';
    }

    if (
      event.key.toLowerCase() === 'a' &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (selectableRows.length === 0) return false;
      event.preventDefault();
      rowSelection.selectAll(true);
      return 'restore-focus';
    }

    if (
      fromShortcutCard &&
      event.key === 'Enter' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
      const targetRow =
        (focusedID ? visibleRows.find((row) => row.id === focusedID) : undefined) ??
        selectedRows[0] ??
        selectedRow ??
        visibleRows[0];
      if (!targetRow) return false;
      event.preventDefault();
      if (targetRow.id.startsWith('drf_')) openRowFromList(targetRow);
      else rowSelection.select(targetRow.id, 'replace');
      focusListRow(targetRow.id);
      return 'keep-focus';
    }

    return false;
  }

  useFixedKeys('Email', (event, { opener }) => handleMailListKey(event, opener, true), listKeyActive);

  const listKeyHandlerRef = useRef({
    handleMailListKey,
    clearSelection: rowSelection.clear,
    canClearOnEscape: rowSelection.bulkActive || rowSelection.touchMode,
  });
  listKeyHandlerRef.current = {
    handleMailListKey,
    clearSelection: rowSelection.clear,
    canClearOnEscape: rowSelection.bulkActive || rowSelection.touchMode,
  };

  useEffect(() => {
    if (!listKeyActive) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        listKeyHandlerRef.current.canClearOnEscape &&
        isMailListKeyContext(targetEl) &&
        !hasOpenOverlay()
      ) {
        event.preventDefault();
        listKeyHandlerRef.current.clearSelection();
        return;
      }
      listKeyHandlerRef.current.handleMailListKey(event, targetEl, false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listKeyActive]);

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
      case 'mail.toggleRead': {
        const isOpenSingle =
          !selecting &&
          (selectedRows.length === 0 || (selectedRows.length === 1 && selectedRows[0]?.id === selectedSummary?.id));
        if (isOpenSingle && readingConversation && conversationToggleReadRef.current) conversationToggleReadRef.current();
        else if (isOpenSingle && (!grouping || search.active) && activeMessage) handleToggleRead();
        else runAction(rows.some((row) => !row.isRead) ? 'mark_read' : 'mark_unread', rows);
        break;
      }
      case 'mail.select': {
        const focusedID = document.activeElement instanceof Element
          ? document.activeElement.closest<HTMLElement>('[data-row-id]')?.dataset.rowId
          : undefined;
        const targetID = focusedID ?? selectedRow?.id ?? rowSelection.anchor;
        if (targetID && selectableRowsByID.has(targetID)) rowSelection.select(targetID, 'toggle');
        break;
      }
      case 'mail.move': openMovePicker(); break;
      case 'mail.snooze':
        if (selecting) bulkSnoozeRef.current?.open();
        else if (readerSnoozeRef.current && (selectedRows.length === 0 || selectedRows[0]?.id === selectedSummary?.id)) {
          readerSnoozeRef.current.open();
        } else if (canSnooze(rows)) {
          setSnoozeRows(rows);
        }
        break;
    }
  }, outboxOpen || scheduledOpen || draftsOpen || folderDialog !== null || moveRows !== null || snoozeRows !== null, emailShortcuts);

  function selectView(next: MailSelection) {
    leavePhoneScreen('mailboxes');
    setOutboxOpen(false);
    setSessionMailSelection(userID, next);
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

  const showMultipleAccounts = accounts.length > 1;
  const allInboxesAccountCount = useMemo(
    () => accounts.filter((account) => account.include_in_all_inboxes).length,
    [accounts],
  );
  const showAccountTag =
    selection.kind === 'unified' &&
    ((selection.id === 'all_inboxes' && allInboxesAccountCount > 1) ||
      ((selection.id === 'flagged' || selection.id === 'all_mail') && showMultipleAccounts));
  const activeAccount = activeMessage ? accountsByID.get(activeMessage.account_id) : undefined;
  const isReading = selectedSummary !== null;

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

  // Touch gestures on message rows: swipe left to archive on phones, long-press to enter touch multi-select mode.
  const rowGestures = useRowGestures({
    enabled: !outboxOpen && !scheduledOpen && !draftsOpen,
    onSwipe: (id) => {
      const row = visibleRows.find((r) => r.id === id);
      if (row) runAction('archive', [row], availableActions(row.folderRole ?? actionScopeRole));
    },
    onLongPress: (id) => rowSelection.enterTouchMode(id),
  });
  const canSend = accounts.some((account) => account.has_smtp);
  function startContextReply(row: ListRow, kind: ReplyKind) {
    skipContextFinalFocusRef.current = true;
    void openReply({ id: row.messageID }, kind, row.id, () => selectedMessageIDRef.current === row.id)
      .catch(() => showToast({ message: 'Could not start the reply. Try again.', tone: 'error' }));
  }
  function buildContextMenuTarget(row: ListRow, count: number): MailContextMenuActions {
    const rows = count > 1 && selectedRows.length > 0 ? selectedRows : [row];
    const allowed = allowedActionsForRows(rows);
    const role = row.folderRole ?? actionScopeRole;
    const isOpenSingle = rows.length === 1 && rows[0]?.id === selectedSummary?.id;
    return {
      canSend,
      canReply: rows.length === 1 && !row.id.startsWith('drf_') && role !== 'drafts',
      allPinned: rows.every((entry) => entry.isPinned),
      allFlagged: rows.every((entry) => entry.isFlagged),
      anyUnread: rows.some((entry) => !entry.isRead),
      allowed,
      canSnooze: canSnooze(rows),
      pending: mailAction.isPending || mailSnooze.isPending || mailUnsnooze.isPending,
      onReply: () => startContextReply(row, 'reply'),
      onReplyAll: () => startContextReply(row, 'reply_all'),
      onForward: () => startContextReply(row, 'forward'),
      onPin: () => runAction(rows.every((entry) => entry.isPinned) ? 'unpin' : 'pin', rows, allowed),
      onFlag: () => runAction(rows.every((entry) => entry.isFlagged) ? 'unflag' : 'flag', rows, allowed),
      onToggleRead: () => {
        if (isOpenSingle && readingConversation && conversationToggleReadRef.current) {
          conversationToggleReadRef.current();
        } else if (isOpenSingle && (!grouping || search.active) && activeMessage) {
          handleToggleRead();
        } else {
          runAction(rows.some((entry) => !entry.isRead) ? 'mark_read' : 'mark_unread', rows, allowed);
        }
      },
      onSnooze: () => {
        skipContextFinalFocusRef.current = true;
        setSnoozeRows(rows);
      },
      onMove: () => {
        skipContextFinalFocusRef.current = true;
        setMoveRows(rows);
      },
      onSpam: () => runAction(allowed.has('not_spam') ? 'not_spam' : 'spam', rows, allowed),
      onTrash: () => runAction('trash', rows, allowed),
      onDelete: () => {
        skipContextFinalFocusRef.current = true;
        runAction('delete', rows, allowed);
      },
    };
  }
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
            drop={{
              dragging: dragRows !== null,
              evaluate: (view) => evaluateUnifiedDrop(currentDragContext(), view),
              onDrop: (view) => applyDropVerdict(evaluateUnifiedDrop(currentDragContext(), view)),
            }}
          />

          {accounts.length > 0 && (
            <nav className="mail-nav-section" aria-label="Mail Accounts">
              <h2 className="mail-nav-heading">Accounts</h2>
              <span className="sr-only" role="status" aria-live="polite">
                {accountOrderAnnouncement}
              </span>
              {accounts.map((account) => {
                const expanded = !collapsedAccounts[account.id];
                const acctFolders = foldersByAccount.get(account.id) ?? [];
                const isAccountDragging = dragAccountID === account.id;
                const dropPlacement = accountDropTarget?.accountID === account.id ? accountDropTarget.placement : undefined;
                return (
                  <div
                    key={account.id}
                    className="mail-account-group"
                    data-account-id={account.id}
                    data-account-dragging={isAccountDragging ? 'true' : undefined}
                    data-account-drop={dropPlacement}
                    onDragEnter={(e) => {
                      if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                      const d = accountDropDepthRef.current;
                      accountDropDepthRef.current = {
                        accountID: account.id,
                        depth: d.accountID === account.id ? d.depth + 1 : 1,
                      };
                    }}
                    onDragOver={(e) => {
                      if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                      const sourceID = dragAccountIDRef.current ?? dragAccountID ?? e.dataTransfer.getData(MAIL_ACCOUNT_DRAG_TYPE);
                      if (!sourceID) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      const placement: AccountDropPlacement = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                      const next = computeAccountReorder(accountIDs, sourceID, account.id, placement);
                      if (!next) {
                        if (accountDropTargetRef.current?.accountID === account.id) updateAccountDropTarget(null);
                        return;
                      }
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      updateAccountDropTarget({ accountID: account.id, placement });
                    }}
                    onDragLeave={(e) => {
                      if (!isMailAccountDrag(e)) return;
                      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                      const d = accountDropDepthRef.current;
                      if (d.accountID === account.id && d.depth > 1) {
                        d.depth -= 1;
                        return;
                      }
                      if (d.accountID === account.id) accountDropDepthRef.current = { accountID: '', depth: 0 };
                      if (accountDropTargetRef.current?.accountID === account.id) updateAccountDropTarget(null);
                    }}
                    onDrop={(e) => {
                      if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                      const sourceID = dragAccountIDRef.current ?? dragAccountID ?? e.dataTransfer.getData(MAIL_ACCOUNT_DRAG_TYPE);
                      const remembered = accountDropTargetRef.current?.accountID === account.id ? accountDropTargetRef.current.placement : undefined;
                      clearAccountDrag();
                      if (!sourceID) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      const placement: AccountDropPlacement =
                        e.clientY === 0 && remembered
                          ? remembered
                          : e.clientY < rect.top + rect.height / 2
                            ? 'before'
                            : 'after';
                      const next = computeAccountReorder(accountIDs, sourceID, account.id, placement);
                      if (!next) return;
                      e.preventDefault();
                      commitAccountOrder(next, sourceID);
                    }}
                  >
                    <button
                      type="button"
                      className="mail-account-toggle"
                      aria-expanded={expanded}
                      draggable={canReorderAccounts}
                      data-reorderable={canReorderAccounts ? 'true' : undefined}
                      onDragStart={(e) => startAccountDrag(e, account)}
                      onDragEnd={clearAccountDrag}
                      onKeyDown={(e) => {
                        if (accounts.length < 2 || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                        const next = moveAccountByStep(accountIDs, account.id, e.key === 'ArrowUp' ? -1 : 1);
                        if (!next) return;
                        e.preventDefault();
                        commitAccountOrder(next, account.id);
                        requestAnimationFrame(() => {
                          const toggle = document.querySelector<HTMLElement>(
                            `.mail-account-group[data-account-id="${CSS.escape(account.id)}"] > .mail-account-toggle`,
                          );
                          toggle?.closest('.mail-account-group')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                          toggle?.focus({ preventScroll: true });
                        });
                      }}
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
                      {canReorderAccounts && (
                        <GripVertical size={13} strokeWidth={1.75} className="mail-account-grip" aria-hidden="true" />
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
                              onEmpty: (folder) => setFolderDialog({ kind: 'empty', folder }),
                              dragging: dragRows !== null,
                              dragFromFolderID: !search.active && selection.kind === 'folder' ? selection.id : undefined,
                              evaluateDrop: (folder) => evaluateFolderDrop(currentDragContext(), folder, folders, accountsByID),
                              onDropRows: (folder) => applyDropVerdict(evaluateFolderDrop(currentDragContext(), folder, folders, accountsByID)),
                              checkedCount: selectedAccountIDs.length === 1 ? selectedRows.length : 0,
                              checkedAccountID: selectedAccountIDs.length === 1 ? selectedAccountIDs[0]! : null,
                              onMoveChecked: (folder) => {
                                const allowed = allowedActionsForRows(selectedRows);
                                if ((folder.role === 'spam' || folder.role === 'trash') && allowed.has(folder.role)) {
                                  runAction(folder.role, selectedRows, allowed);
                                } else {
                                  runAction('move', selectedRows, undefined, folder.id);
                                }
                              },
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
          <OutboxView userID={userID} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
        ) : scheduledOpen ? (
          <ScheduledView userID={userID} accounts={accounts} zone={zone} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
        ) : draftsOpen ? (
          <DraftsView userID={userID} accounts={accounts} title={headingLabel} mailboxes={mailboxesButton}
            lead={<PillarBarLead hideOnPhone />}
            accountID={selection.kind === 'folder' ? folders.find((f) => f.id === selection.id)?.account_id : undefined} />
        ) : (
          <>
            {selecting && (!phone || screen === 'list') && (
              <MailBulkBar
                count={selectedRows.length}
                touchMode={rowSelection.touchMode}
                leading={<PillarBarLead hideOnPhone />}
                available={bulkActions}
                pinned={selectedRows.every((row) => row.isPinned)}
                flagged={selectedRows.every((row) => row.isFlagged)}
                unread={selectedRows.some((row) => !row.isRead)}
                pending={mailAction.isPending}
                shortcuts={shortcutBindings}
                onAction={(action) => runAction(action, selectedRows, bulkActions)}
                onClear={rowSelection.clear}
                onMove={openMovePicker}
                snooze={snoozeMenu('icon', selectedRows)}
              />
            )}
            <MailReadingSplit
              layout={readingLayout.layout}
              reading={isReading}
              list={
                <section ref={listPaneRef} tabIndex={-1} className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
                  <PillarBar
                    className="mail-list-header"
                    replaced={selecting}
                  >
                    {!readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
                    {mailboxesButton}
                    <div className="mail-list-title">
                      <h2 className="mail-list-heading">{listTitle}</h2>
                      {(!search.active || filtersOnList) && headingUnread > 0 && (
                        <span className="mail-list-count">{headingUnread}<span className="sr-only"> unread</span></span>
                      )}
                    </div>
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
                    <MailDensityMenu prefs={rowDensity} />
                    <IconButton
                      icon={RefreshCw}
                      label="Sync now"
                      className={syncAccount.isPending ? 'mail-sync-button mail-spinning' : 'mail-sync-button'}
                      disabled={syncAccount.isPending || accounts.length === 0}
                      onClick={handleSyncAll}
                    />
                  </PillarBar>
                  <MailActiveFilters value={filter} onChange={setFilter} />

                  {canEmptySelectedFolder && selectedFolder && (
                    <div className="mail-empty-folder-bar" data-testid="mail-empty-folder-bar">
                      <span className="mail-empty-folder-summary">
                        {selectedFolder.total_count === 1
                          ? `1 message in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`
                          : `${selectedFolder.total_count} messages in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`}
                      </span>
                      <button
                        type="button"
                        className="secondary-button mail-empty-folder-button"
                        onClick={() => setFolderDialog({ kind: 'empty', folder: selectedFolder })}
                      >
                        {selectedFolder.role === 'spam' ? 'Empty Spam' : 'Empty Trash'}
                      </button>
                    </div>
                  )}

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

                  <ContextMenu<ListRow>
                    selection={{ selectedIds: rowSelection.selectedIds, setSingle: rowSelection.setSingle }}
                    triggerClassName="mail-list-context"
                    popupClassName="mail-context-menu"
                    markTarget
                    suppressTouch={phone}
                    label={(state) => {
                      if (!state) return 'Message actions';
                      return state.count > 1
                        ? `Actions for ${state.count} selected messages`
                        : `Actions for ${state.target.subject || '(No subject)'}`;
                    }}
                    resolveTarget={(event) => {
                      const target = event.target;
                      const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
                      const rowEl = el?.closest<HTMLElement>('li.mail-row-item[data-row-id]') ?? null;
                      const id = rowEl?.dataset.rowId;
                      if (!rowEl || !id || id.startsWith('drf_')) return null;
                      const row = selectableRowsByID.get(id);
                      return row ? { id, element: rowEl, target: row } : null;
                    }}
                    finalFocus={(state) => {
                      if (skipContextFinalFocusRef.current) {
                        skipContextFinalFocusRef.current = false;
                        return false;
                      }
                      const button = state?.element.querySelector<HTMLElement>('.mail-message-row');
                      return button?.isConnected ? button : true;
                    }}
                    renderMenu={(state) => (
                      <ContextMenuActionList
                        entries={mailMessageContextActions}
                        context={{ target: buildContextMenuTarget(state.target, state.count), count: state.count }}
                      />
                    )}
                  >
                    {search.active ? (
                      <MailSearchResults
                        search={search}
                        scope={filtersOnList ? 'list' : filterOnly ? 'all mail' : 'all'}
                        selectedID={selectedSummary?.id ?? null}
                        selecting={selecting}
                        density={density}
                        showAccountTag={filtersOnList && showAccountTag}
                        accountsByID={accountsByID}
                        senderPhotos={senderPhotos}
                        getRowProps={(hit) => {
                          const row = selectableRowsByID.get(hit.id);
                          if (!row) return {};
                          const canSwipe =
                            phone &&
                            !rowSelection.touchMode &&
                            availableActions(row.folderRole ?? actionScopeRole).has('archive');
                          return {
                            ...rowSelection.getItemProps(row),
                            ...rowGestures(row.id, canSwipe),
                            'data-dragging': dragRowIDs.has(row.id) ? 'true' : undefined,
                            draggable: !phone,
                            onDragStart: (e) => startMailDrag(e, row),
                            onDragEnd: clearMailDrag,
                          };
                        }}
                        onSelect={(id) => {
                          // Keyboard Enter/Space (detail === 0) or Outpost drafts (drf_).
                          if (id.startsWith('drf_')) {
                            void openDraft(id).catch(() => undefined);
                            return;
                          }
                          if (rowSelection.touchMode) rowSelection.select(id, 'toggle');
                          else rowSelection.select(id, 'replace');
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
                        <ul
                          className="mail-message-list"
                          role="list"
                          data-density={density}
                          data-selecting={selecting ? '' : undefined}
                        >
                          {visibleRows.map((row) => {
                            const isCurrent = selectedSummary?.id === row.id;
                            const msgAccount = accountsByID.get(row.accountID);
                            const senderPhoto =
                              density === 'comfortable'
                                ? resolveSenderPhoto(senderPhotos, row.primarySender?.address, row.messageID)
                                : undefined;
                            const canSwipe =
                              phone &&
                              !rowSelection.touchMode &&
                              availableActions(row.folderRole ?? actionScopeRole).has('archive');
                            const rowMeta = (
                              <span className="mail-row-meta">
                                {row.isPinned && <Pin size={13} strokeWidth={1.75} className="mail-pin-icon" aria-label="Pinned" />}
                                {row.isFlagged && <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Flagged" />}
                                {row.hasAttachments && <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />}
                                {row.snoozedUntil && <SnoozedUntil at={row.snoozedUntil} zone={zone} />}
                                <time dateTime={row.receivedAt}>{formatShortDate(row.receivedAt)}</time>
                              </span>
                            );
                            const rowCount = row.count > 1 && (
                              <span className="mail-row-count" title={`${row.count} messages`}>
                                {row.count}
                              </span>
                            );
                            return (
                              <li
                                key={row.id}
                                className="mail-row-item"
                                data-row-id={row.id}
                                data-dragging={dragRowIDs.has(row.id) ? 'true' : undefined}
                                {...rowSelection.getItemProps(row)}
                                {...rowGestures(row.id, canSwipe)}
                                draggable={!phone}
                                onDragStart={(e) => {
                                  // The row item is what drags: Chromium starts no drag from a
                                  // button. Dragging a selected row moves every selected row.
                                  startMailDrag(e, row);
                                }}
                                onDragEnd={clearMailDrag}
                              >
                                <button
                                  type="button"
                                  className="mail-message-row"
                                  data-selection-row=""
                                  data-message-id={row.messageID}
                                  data-conversation-id={grouping ? row.id : undefined}
                                  data-unread={row.isRead ? 'false' : 'true'}
                                  data-pinned={row.isPinned ? 'true' : undefined}
                                  aria-current={isCurrent ? 'true' : undefined}
                                  onClick={() => {
                                    // Mouse and touch clicks are handled in capture by rowSelection.getItemProps;
                                    // keyboard Enter/Space arrives here with detail === 0.
                                    if (rowSelection.touchMode) rowSelection.select(row.id, 'toggle');
                                    else rowSelection.select(row.id, 'replace');
                                  }}
                                >
                                  {showAccountTag && msgAccount && (
                                    <>
                                      <span
                                        className="mail-account-tag"
                                        style={{ '--mail-account-color': msgAccount.color } as CSSProperties}
                                        title={msgAccount.name}
                                        aria-hidden="true"
                                      />
                                      <span className="sr-only">{msgAccount.name}, </span>
                                    </>
                                  )}
                                  {density === 'comfortable' ? (
                                    <>
                                      <span className="mail-row-lead">
                                        <span className="mail-unread-dot" aria-hidden="true" />
                                        <MailSenderAvatar sender={row.primarySender} photo={senderPhoto} />
                                      </span>
                                      <span className="mail-row-body">
                                        <span className="mail-row-top">
                                          <span className="mail-row-sender">
                                            <span className="mail-row-senders">{row.senders}</span>
                                            {rowCount}
                                          </span>
                                          {rowMeta}
                                        </span>
                                        <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                                        {row.snippet && <span className="mail-row-snippet">{row.snippet}</span>}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="mail-row-top">
                                        <span className="mail-row-sender">
                                          <span className="mail-unread-dot" aria-hidden="true" />
                                          <span className="mail-row-senders">{row.senders}</span>
                                          {rowCount}
                                        </span>
                                        {rowMeta}
                                      </span>
                                      <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                                      {row.snippet && <span className="mail-row-snippet">{row.snippet}</span>}
                                    </>
                                  )}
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
                  </ContextMenu>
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
                      focusMessageID={activeFocusMessageID}
                      includeTrash={includeTrash || focusMessageInTrash}
                      selectionSeq={selectionSeq}
                      markReadDelay={markReadDelay}
                      readArmed={readArmed}
                      accountsByID={accountsByID}
                      showAccount={showMultipleAccounts}
                      backTo={backTo}
                      lead={readerSolePane && !selecting ? <PillarBarLead hideOnPhone /> : undefined}
                      barReplaced={readerBarReplaced}
                      bar={(reader) => {
                        const taskTarget: AddToTasksTarget | null = reader.targetMessage
                          ? {
                              kind: 'email',
                              id: reader.targetMessage.id,
                              title: reader.targetMessage.subject || '(No subject)',
                            }
                          : null;
                        return (
                          <MailThreadBar
                            phone={phoneBar(reader.messages)}
                            label="Conversation actions"
                            available={selectedRow ? readerActions : new Set()}
                            pinned={reader.pinned ?? selectedRow?.isPinned ?? false}
                            flagged={selectedRow?.isFlagged ?? false}
                            unread={reader.unread}
                            pending={mailAction.isPending}
                            shortcuts={shortcutBindings}
                            onAction={(action) => selectedRow && runAction(action, [selectedRow], readerActions)}
                            onToggleRead={reader.onToggleRead}
                            onMove={selectedRow ? () => setMoveRows([selectedRow]) : undefined}
                            snooze={selectedRow ? snoozeMenu('toolbar', [selectedRow]) : undefined}
                            addToTasks={
                              taskTarget ? (
                                <AddToTasksMenu
                                  userID={userID}
                                  target={taskTarget}
                                  variant="icon"
                                  testID="mail-add-to-tasks"
                                />
                              ) : undefined
                            }
                            addToTasksPhoneItems={
                              taskTarget ? (
                                <>
                                  <MenuItem
                                    className="menu-item"
                                    onClick={() => mailTasks.startNewTask(taskTarget)}
                                  >
                                    <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
                                    Add to Tasks: New task
                                  </MenuItem>
                                  <MenuItem
                                    className="menu-item"
                                    onClick={() => mailTasks.openExistingPicker(taskTarget)}
                                  >
                                    <ListPlus size={16} strokeWidth={1.5} aria-hidden="true" />
                                    Add to a task…
                                  </MenuItem>
                                </>
                              ) : undefined
                            }
                            onViewSource={reader.onViewSource}
                            onPrint={reader.onPrint}
                          />
                        );
                      }}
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
                          pinned={activeMessage?.is_pinned ?? selectedRow?.isPinned ?? false}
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
                          addToTasks={
                            activeMessage && !activeMessage.is_draft ? (
                              <AddToTasksMenu
                                userID={userID}
                                target={{
                                  kind: 'email',
                                  id: activeMessage.id,
                                  title: activeMessage.subject || '(No subject)',
                                }}
                                variant="icon"
                                testID="mail-add-to-tasks"
                              />
                            ) : undefined
                          }
                          addToTasksPhoneItems={
                            activeMessage && !activeMessage.is_draft ? (
                              <>
                                <MenuItem
                                  className="menu-item"
                                  onClick={() =>
                                    mailTasks.startNewTask({
                                      kind: 'email',
                                      id: activeMessage.id,
                                      title: activeMessage.subject || '(No subject)',
                                    })
                                  }
                                >
                                  <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
                                  Add to Tasks: New task
                                </MenuItem>
                                <MenuItem
                                  className="menu-item"
                                  onClick={() =>
                                    mailTasks.openExistingPicker({
                                      kind: 'email',
                                      id: activeMessage.id,
                                      title: activeMessage.subject || '(No subject)',
                                    })
                                  }
                                >
                                  <ListPlus size={16} strokeWidth={1.5} aria-hidden="true" />
                                  Add to a task…
                                </MenuItem>
                              </>
                            ) : undefined
                          }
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
                            {!activeMessage.is_draft && (
                              <LinkedTasksList
                                userID={userID}
                                kind="email"
                                targetID={activeMessage.id}
                                compact
                                testID="mail-linked-tasks"
                              />
                            )}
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
      {mailTasks.pickerDialog}
      {folderDialog && (
        <FolderDialog
          userID={userID}
          state={folderDialog}
          folders={folders}
          onEmptied={(emptied) => {
            if (selection.kind === 'folder' && selection.id === emptied.id) {
              rowSelection.clear();
              setSelectedMessageID(null);
              setSourceOpen(false);
              // When the in-view Empty button unmounts, return focus to the
              // active folder item (or the list pane on compact screens) so
              // focus does not drop to <body>.
              requestAnimationFrame(() => {
                const active = document.activeElement;
                if (!active || active === document.body) {
                  const folderBtn = document.querySelector<HTMLElement>(
                    `.mail-folder-row[data-folder-id="${CSS.escape(emptied.id)}"] button.mail-nav-item`,
                  );
                  if (folderBtn && folderBtn.offsetParent !== null) {
                    folderBtn.focus();
                  } else {
                    listPaneRef.current?.focus();
                  }
                }
              });
            }
          }}
          onClose={() => setFolderDialog(null)}
        />
      )}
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
      {snoozeRows && (
        <SnoozePickerDialog
          zone={zone}
          snoozedUntil={snoozeRows.length === 1 ? snoozeRows[0]?.snoozedUntil : undefined}
          canUnsnooze={inSnoozed}
          onSnooze={(wakeAt) => {
            runSnooze(snoozeRows, wakeAt);
            setSnoozeRows(null);
          }}
          onUnsnooze={() => {
            runUnsnooze(snoozeRows);
            setSnoozeRows(null);
          }}
          onClose={() => setSnoozeRows(null)}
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
