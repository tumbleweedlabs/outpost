import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  Mail,
  MailCheck,
  MailOpen,
  Paperclip,
  RefreshCw,
  Settings,
  Star,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { useMailAccounts } from '../settings/mail';
import { ComposeButton } from './compose/compose-button';
import { openDraft } from './compose/store';
import { PillarLayout } from '../shell/pillar-frame';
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
import { formatAddressDisplay, formatFullDate, formatShortDate, senderInitial } from './format';
import { useMailShellSlots } from './shell-slots';
import { MailFolderTree, folderLabel } from './folder-tree';
import { MailAttachments } from './attachments';
import { MailHTMLBody } from './html-body';
import { MailPeople, MailPerson } from './people/mail-person';
import { MailSourceDialog } from './source-dialog';
import { MailSearchBox, MailSearchResults, useMailSearch, type MailSearchLink } from './search';
import { MailLayoutPicker, useMailLayout } from './reading-layout';
import { OutboxNavItem } from './outbox/outbox-nav';
import { OutboxView } from './outbox/outbox-view';
import { DraftsView } from './drafts/drafts-view';
import { useDraftsView } from './drafts/drafts';
import { isStackedViewport, MailReadingSplit } from './reading-split';
import { InlineReply, ReplyActions } from './compose/reply';
import {
  allInboxesUnread as countAllInboxesUnread,
  defaultMailSelection,
  MailUnifiedNav,
  unifiedViewLabel,
  type MailSelection,
} from './unified-nav';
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
  senders: string;
  senderAddresses: string;
  subject: string;
  snippet: string;
  receivedAt: string;
  isRead: boolean;
  isFlagged: boolean;
  hasAttachments: boolean;
  count: number;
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
  };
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
  };
}

export function MailPage({ userID, query: filter, onQueryChange: setFilter, openMessageID, onMessageOpened }: { userID: string } & MailSearchLink) {
  // null until the User picks a view, so Mail opens on the default one.
  const [pickedSelection, setSelection] = useState<MailSelection | null>(null);
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(null);
  // A message opened from search or a link stays open when it leaves the
  // results, as when reading it takes it out of is:unread.
  const [pinnedMessageID, setPinnedMessageID] = useState<string | null>(null);
  const [selectionSeq, setSelectionSeq] = useState(0);
  const [collapsedAccounts, setCollapsedAccounts] = useState<Record<string, boolean>>({});
  const [sourceOpen, setSourceOpen] = useState(false);
  const [outboxOpen, setOutboxOpen] = useState(false);

  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const prefsQuery = useQuery(preferencesQuery(userID));
  const syncAccount = useSyncMailAccount(userID);
  const updateRead = useUpdateMailMessageRead(userID);
  const readingLayout = useMailLayout(userID);

  const accounts = accountsQuery.data ?? [];
  const folders = foldersQuery.data ?? [];
  const markReadDelay = prefsQuery.data?.mail_mark_read_delay ?? 'short_pause';
  const badgeMode = prefsQuery.data?.mail_badge_mode ?? 'count';
  // Conversations are on unless the User turned grouping off. Wait for the
  // preference so the list doesn't load twice.
  const prefsSettled = prefsQuery.isSuccess || prefsQuery.isError;
  const foldersSettled = foldersQuery.isSuccess || foldersQuery.isError;
  const selection = pickedSelection ?? defaultMailSelection(accounts, folders);
  // The default view can change by itself, as when a single account's Inbox
  // appears after its first sync. Keep what the User is reading open across
  // that switch, so the reader and a reply being written there stay put.
  const defaultViewKey = pickedSelection ? null : `${selection.kind}:${selection.id}`;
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

  const hasAuthWarning = useMemo(
    () => accounts.some((a) => a.state === 'reauthorization_required'),
    [accounts],
  );

  useEffect(() => {
    useMailShellSlots.getState().setRailBadge({
      unreadCount: allInboxesUnread,
      badgeMode,
      hasAuthWarning,
    });
  }, [allInboxesUnread, badgeMode, hasAuthWarning]);

  const messageFilter = useMemo(
    () => (selection.kind === 'folder' ? { folderID: selection.id } : { view: selection.id }),
    [selection.kind, selection.id],
  );

  // Wait for the folders too, so a single account opens on its Inbox without first loading All Inboxes.
  const listEnabled = accounts.length > 0 && prefsSettled && foldersSettled;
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
  const search = useMailSearch(userID, filter);
  const searchRows = useMemo(() => search.hits.map(messageRow), [search.hits]);
  const visibleRows = search.active ? searchRows : allRows;

  // A Command Palette result opens its message through ?message=.
  useEffect(() => {
    if (!openMessageID) return;
    setSelectedMessageID(openMessageID);
    setPinnedMessageID(openMessageID);
    setSelectionSeq((n) => n + 1);
    setSourceOpen(false);
    onMessageOpened();
  }, [openMessageID, onMessageOpened]);

  // In the split layouts on desktop, select the first message once messages load if nothing is selected.
  // Full-width List and narrow screens open on the list instead.
  const splitShowsReader = readingLayout.ready && readingLayout.layout !== 'list';
  useEffect(() => {
    if (selectedMessageID !== null) return;
    if (!splitShowsReader || isStackedViewport()) return;
    const first = visibleRows[0];
    if (first) {
      setSelectedMessageID(first.id);
      setSelectionSeq((n) => n + 1);
    }
  }, [selectedMessageID, splitShowsReader, visibleRows]);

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

  useEffect(() => {
    if (!activeMessageID || activeMessageIsRead) return;
    if (markReadDelay === 'manual') return;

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
  }, [activeMessageID, activeMessageIsRead, markReadDelay, selectionSeq, updateReadMutate]);

  const headingLabel = useMemo(() => {
    if (selection.kind === 'unified') return unifiedViewLabel(selection.id);
    const folder = folders.find((f) => f.id === selection.id);
    return folder ? folderLabel(folder) : 'Folder';
  }, [selection, folders]);

  // Trash and Spam show the messages there; other places leave them out of conversations.
  const selectedFolderRole =
    selection.kind === 'folder' ? folders.find((f) => f.id === selection.id)?.role : undefined;
  const includeTrash = selectedFolderRole === 'trash' || selectedFolderRole === 'spam';
  // Drafts, unified or one account's, list Outpost's drafts beside the
  // provider's and open in the composer.
  const draftsOpen = !search.active && (selectedFolderRole === 'drafts' || (selection.kind === 'unified' && selection.id === 'drafts'));
  const draftsCount = useDraftsView(userID).data?.pages[0]?.total_count ?? 0;

  function selectView(next: MailSelection) {
    setOutboxOpen(false);
    setSelection(next);
    setSelectedMessageID(null);
    setSelectionSeq((n) => n + 1);
    setSourceOpen(false);
  }

  function handleSelectMessage(id: string) {
    setSelectedMessageID(id);
    setSelectionSeq((n) => n + 1);
    setSourceOpen(false);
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
  const activeAccount = activeMessage ? accountsByID.get(activeMessage.account_id) : undefined;
  const isReading = selectedSummary !== null;

  return (
    <PillarLayout
      pillar={mailPillar}
      sidebar={
        <div className="mail-sidebar" data-testid="mail-sidebar">
          <ComposeButton />
          <MailSearchBox value={filter} onChange={setFilter} />

          <MailUnifiedNav
            selected={selection.kind === 'unified' ? selection.id : null}
            unreadCount={allInboxesUnread}
            draftsCount={draftsCount}
            onSelect={(id) => selectView({ kind: 'unified', id })}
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
                        <ChevronDown size={14} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={14} aria-hidden="true" />
                      )}
                      <span className="mail-account-dot" style={{ background: account.color }} aria-hidden="true" />
                      <span className="mail-account-label">
                        <span>{account.name}</span>
                        <small>{account.email}</small>
                      </span>
                      {(account.state === 'error' || account.state === 'reauthorization_required') && (
                        <AlertTriangle
                          size={14}
                          className="mail-account-warn-icon"
                          aria-label={account.last_error || 'Sync error'}
                        />
                      )}
                    </button>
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
                          />
                        )}
                      </ul>
                    )}
                  </div>
                );
              })}
            </nav>
          )}

          <OutboxNavItem userID={userID} active={outboxOpen} onSelect={() => setOutboxOpen(true)} />

          <div className="mail-sidebar-footer">
            <Link to="/settings/mail" className="mail-settings-link" data-testid="mail-settings-link">
              <Settings size={15} aria-hidden="true" />
              <span>Mail settings</span>
            </Link>
          </div>
        </div>
      }
    >
      <div className="work-surface mail-surface" data-testid="mail-surface">
        {accountsQuery.isSuccess && accounts.length === 0 ? (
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
        ) : outboxOpen ? (
          <OutboxView userID={userID} />
        ) : draftsOpen ? (
          <DraftsView userID={userID} accounts={accounts} title={headingLabel}
            accountID={selection.kind === 'folder' ? folders.find((f) => f.id === selection.id)?.account_id : undefined} />
        ) : (
          <MailReadingSplit
            layout={readingLayout.layout}
            reading={isReading}
            list={
              <section className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
                <header className="mail-list-header">
                  <div className="mail-list-title">
                    <h2>{search.active ? 'Search results' : headingLabel}</h2>
                    <span className="mail-list-count">{search.active ? search.total ?? '' : visibleRows.length}</span>
                  </div>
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
                  <button
                    type="button"
                    className="icon-button"
                    title="Sync now"
                    aria-label="Sync now"
                    disabled={syncAccount.isPending || accounts.length === 0}
                    onClick={handleSyncAll}
                  >
                    <RefreshCw size={15} className={syncAccount.isPending ? 'mail-spin' : undefined} aria-hidden="true" />
                  </button>
                </header>

                {accounts.some((a) => a.state === 'reauthorization_required' || a.state === 'error') && (
                  <div className="mail-sync-banner" role="alert">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>
                      {accounts.find((a) => a.last_error)?.last_error ?? 'A Mail Account could not sync.'}{' '}
                      <Link to="/settings/mail">Mail settings</Link>
                    </span>
                  </div>
                )}

                {search.active ? (
                  <MailSearchResults
                    search={search}
                    selectedID={selectedSummary?.id ?? null}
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
                ) : listQuery.isError ? (
                  <div className="mail-list-empty" role="alert">
                    <p>Could not load messages.</p>
                  </div>
                ) : visibleRows.length === 0 ? (
                  <div className="mail-list-empty" role="status">
                    <p>No messages in this folder yet.</p>
                  </div>
                ) : (
                  <div className="mail-message-list-scroll">
                    <ul className="mail-message-list" role="list">
                      {visibleRows.map((row) => {
                        const isSelected = selectedSummary?.id === row.id;
                        const msgAccount = accountsByID.get(row.accountID);
                        return (
                          <li key={row.id}>
                            <button
                              type="button"
                              className="mail-message-row"
                              data-message-id={row.messageID}
                              data-conversation-id={grouping ? row.id : undefined}
                              data-unread={row.isRead ? 'false' : 'true'}
                              aria-current={isSelected ? 'true' : undefined}
                              onClick={() => handleSelectMessage(row.id)}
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
                                  {row.isFlagged && <Star size={13} className="mail-flag-icon" aria-label="Flagged" />}
                                  {row.hasAttachments && <Paperclip size={13} aria-label="Has attachment" />}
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
                    {listQuery.hasNextPage && (
                      <div className="mail-load-more">
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={listQuery.isFetchingNextPage}
                          onClick={() => void listQuery.fetchNextPage()}
                        >
                          {listQuery.isFetchingNextPage ? 'Loading more…' : 'Load more messages'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            }
            reader={
              <section className="mail-reading-pane" aria-label="Reading pane" data-testid="mail-reading-pane">
                {selectedSummary && readingConversation ? (
                  <ConversationReader
                    key={selectedSummary.id}
                    userID={userID}
                    threadID={selectedSummary.id}
                    includeTrash={includeTrash}
                    selectionSeq={selectionSeq}
                    markReadDelay={markReadDelay}
                    accountsByID={accountsByID}
                    showAccount={showMultipleAccounts}
                    onBack={() => {
                      setSelectedMessageID(null);
                      setSourceOpen(false);
                    }}
                  />
                ) : selectedSummary ? (
                  <article className="mail-reader">
                    <header className="mail-reader-toolbar">
                      <button
                        type="button"
                        className="secondary-button mail-back-button"
                        onClick={() => {
                          setSelectedMessageID(null);
                          setSourceOpen(false);
                        }}
                      >
                        <ArrowLeft size={15} aria-hidden="true" />
                        <span>Back to list</span>
                      </button>
                      <div className="mail-reader-actions" aria-label="Message actions">
                        <ReplyActions
                          userID={userID}
                          threadID={selectedSummary.id}
                          messages={activeMessage ? [activeMessage] : []}
                        />
                        <button
                          type="button"
                          className="secondary-button mail-toolbar-btn"
                          disabled={!activeMessage || updateRead.isPending}
                          onClick={handleToggleRead}
                        >
                          {activeMessage?.is_read ? (
                            <>
                              <MailOpen size={15} aria-hidden="true" />
                              <span>Mark unread</span>
                            </>
                          ) : (
                            <>
                              <MailCheck size={15} aria-hidden="true" />
                              <span>Mark read</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          className="secondary-button mail-toolbar-btn"
                          disabled={!activeMessage}
                          onClick={() => setSourceOpen(true)}
                        >
                          <Code2 size={15} aria-hidden="true" />
                          <span>View source</span>
                        </button>
                      </div>
                    </header>

                    <InlineReply userID={userID} threadID={selectedSummary.id} />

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
                          <div className="mail-subject-row">
                            <h2 className="mail-message-subject">{activeMessage.subject || '(No subject)'}</h2>
                            {showMultipleAccounts && activeAccount && (
                              <span className="mail-account-pill">
                                <span
                                  className="mail-account-dot"
                                  style={{ background: activeAccount.color }}
                                  aria-hidden="true"
                                />
                                <span>{activeAccount.name}</span>
                              </span>
                            )}
                          </div>
                          <div className="mail-sender-bar">
                            <span className="mail-sender-avatar" aria-hidden="true">
                              {senderInitial(activeMessage.from)}
                            </span>
                            <div className="mail-sender-details">
                              <div className="mail-sender-line">
                                {(activeMessage.from_list?.length ?? 0) > 1 ? (
                                  <MailPeople userID={userID} label="From" people={activeMessage.from_list} />
                                ) : (
                                  <>
                                    <strong>
                                      <MailPerson userID={userID} person={activeMessage.from ?? {}}>
                                        {formatAddressDisplay(activeMessage.from)}
                                      </MailPerson>
                                    </strong>
                                    {activeMessage.from?.address && (
                                      <span className="mail-sender-address">&lt;{activeMessage.from.address}&gt;</span>
                                    )}
                                  </>
                                )}
                              </div>
                              <div className="mail-recipient-line">
                                <MailPeople userID={userID} label="To" people={activeMessage.to} />
                                {(activeMessage.cc?.length ?? 0) > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <MailPeople userID={userID} label="Cc" people={activeMessage.cc} />
                                  </>
                                )}
                                {(activeMessage.bcc?.length ?? 0) > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <MailPeople userID={userID} label="Bcc" people={activeMessage.bcc} />
                                  </>
                                )}
                                <span aria-hidden="true">·</span>
                                <time dateTime={activeMessage.sent_at || activeMessage.received_at}>
                                  {formatFullDate(activeMessage.sent_at || activeMessage.received_at)}
                                </time>
                              </div>
                            </div>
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
                      </div>
                    )}
                  </article>
                ) : (
                  <div className="mail-reader-empty">
                    <div className="empty-state">
                      <span className="empty-icon">
                        <Mail size={24} strokeWidth={1.5} aria-hidden="true" />
                      </span>
                      <h2>Select a message</h2>
                      <p>Choose a message from the list to read it here.</p>
                    </div>
                  </div>
                )}
              </section>
            }
          />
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
    </PillarLayout>
  );
}
