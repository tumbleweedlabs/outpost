import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  FileText,
  Folder,
  Inbox,
  Mail,
  MailCheck,
  MailOpen,
  Paperclip,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { useMailAccounts } from '../settings/mail';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import {
  useMailFolders,
  useMailMessage,
  useMailMessages,
  useSyncMailAccount,
  useUpdateMailMessageRead,
  type MailAccount,
  type MailAddress,
  type MailFolder,
  type MailMessageSummary,
  type MailView,
} from './api';
import { useMailShellSlots } from './shell-slots';
import { MailHTMLBody } from './html-body';
import { MailSourceDialog } from './source-dialog';
import { MailLayoutPicker, useMailLayout } from './reading-layout';
import { isStackedViewport, MailReadingSplit } from './reading-split';
import './mail.css';

const mailPillar = pillars.find(({ path }) => path === '/mail')!;

const SHORT_PAUSE_READ_DELAY_MS = 1500;

type Selection =
  | { kind: 'unified'; id: MailView }
  | { kind: 'folder'; id: string };

const unifiedViews: readonly {
  id: MailView;
  label: string;
  icon: typeof Inbox;
}[] = [
  { id: 'all_inboxes', label: 'All Inboxes', icon: Inbox },
  { id: 'flagged', label: 'Flagged', icon: Star },
  { id: 'all_mail', label: 'All Mail', icon: Mail },
];

function folderIcon(role?: string) {
  switch (role) {
    case 'inbox': return Inbox;
    case 'drafts': return FileText;
    case 'sent': return Send;
    case 'archive': return Archive;
    case 'trash': return Trash2;
    case 'spam': return ShieldAlert;
    default: return Folder;
  }
}

function formatAddressDisplay(addr?: MailAddress | null): string {
  if (!addr) return 'Unknown sender';
  return addr.name?.trim() || addr.address?.trim() || 'Unknown sender';
}

function formatAddressList(addrs?: MailAddress[] | null): string {
  if (!addrs || addrs.length === 0) return '';
  return addrs
    .map((a) => (a.name?.trim() ? `${a.name.trim()} <${a.address}>` : a.address))
    .join(', ');
}

function senderInitial(addr?: MailAddress | null): string {
  const label = formatAddressDisplay(addr);
  return Array.from(label)[0]?.toUpperCase() ?? 'M';
}

function formatShortDate(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear) {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

function formatFullDate(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MailPage({ userID }: { userID: string }) {
  const [filter, setFilter] = useState('');
  const [selection, setSelection] = useState<Selection>({ kind: 'unified', id: 'all_inboxes' });
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(null);
  const [selectionSeq, setSelectionSeq] = useState(0);
  const [collapsedAccounts, setCollapsedAccounts] = useState<Record<string, boolean>>({});
  const [sourceOpen, setSourceOpen] = useState(false);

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

  const allInboxesUnread = useMemo(
    () => folders.filter((f) => f.role === 'inbox').reduce((sum, f) => sum + f.unread_count, 0),
    [folders],
  );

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

  const messageFilter = useMemo(() => {
    if (selection.kind === 'folder') {
      return { folderID: selection.id };
    }
    return { view: selection.id };
  }, [selection]);

  const messagesQuery = useMailMessages(userID, messageFilter, accounts.length > 0);
  const allMessages = useMemo(
    () => messagesQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [messagesQuery.data],
  );

  const query = filter.trim().toLowerCase();
  const visibleMessages = useMemo(() => {
    if (!query) return allMessages;
    return allMessages.filter((msg) => {
      const sender = formatAddressDisplay(msg.from).toLowerCase();
      const addr = msg.from?.address?.toLowerCase() ?? '';
      return (
        msg.subject.toLowerCase().includes(query) ||
        sender.includes(query) ||
        addr.includes(query) ||
        msg.snippet.toLowerCase().includes(query)
      );
    });
  }, [allMessages, query]);

  // In the split layouts on desktop, select the first message once messages load if nothing is selected.
  // Full-width List and narrow screens open on the list instead.
  const splitShowsReader = readingLayout.ready && readingLayout.layout !== 'list';
  useEffect(() => {
    if (selectedMessageID !== null) return;
    if (!splitShowsReader || isStackedViewport()) return;
    const first = visibleMessages[0];
    if (first) {
      setSelectedMessageID(first.id);
      setSelectionSeq((n) => n + 1);
    }
  }, [selectedMessageID, splitShowsReader, visibleMessages]);

  // If the selected message disappears from the current view (e.g., switched folders), clear or reselect.
  const selectedSummary: MailMessageSummary | null = useMemo(
    () => visibleMessages.find((m) => m.id === selectedMessageID) ?? null,
    [visibleMessages, selectedMessageID],
  );

  const activeMessageQuery = useMailMessage(userID, selectedSummary?.id ?? null);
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
    if (selection.kind === 'unified') {
      return unifiedViews.find((v) => v.id === selection.id)?.label ?? 'Mail';
    }
    const folder = folders.find((f) => f.id === selection.id);
    return folder?.display_name ?? 'Folder';
  }, [selection, folders]);

  function selectView(next: Selection) {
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
          <label className="filter-field">
            <Search aria-hidden="true" size={16} />
            <input
              id="pillar-filter"
              data-testid="pillar-filter"
              type="search"
              placeholder="Filter messages"
              aria-label="Filter Mail messages"
              value={filter}
              onChange={(event) => setFilter(event.currentTarget.value)}
            />
          </label>

          <nav className="mail-nav-section" aria-label="Unified views">
            <h2 className="mail-nav-heading">Unified</h2>
            <ul className="mail-nav-list">
              {unifiedViews.map(({ id, label, icon: Icon }) => {
                const active = selection.kind === 'unified' && selection.id === id;
                const count = id === 'all_inboxes' ? allInboxesUnread : 0;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className="mail-nav-item"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => selectView({ kind: 'unified', id })}
                    >
                      <Icon size={16} aria-hidden="true" />
                      <span className="mail-nav-label">{label}</span>
                      {count > 0 ? <span className="mail-nav-count">{count}</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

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
                          acctFolders.map((folder) => {
                            const Icon = folderIcon(folder.role);
                            const active = selection.kind === 'folder' && selection.id === folder.id;
                            return (
                              <li key={folder.id}>
                                <button
                                  type="button"
                                  className="mail-nav-item"
                                  aria-current={active ? 'page' : undefined}
                                  onClick={() => selectView({ kind: 'folder', id: folder.id })}
                                >
                                  <Icon size={16} aria-hidden="true" />
                                  <span className="mail-nav-label">{folder.display_name}</span>
                                  {folder.unread_count > 0 ? (
                                    <span className="mail-nav-count">{folder.unread_count}</span>
                                  ) : null}
                                </button>
                              </li>
                            );
                          })
                        )}
                      </ul>
                    )}
                  </div>
                );
              })}
            </nav>
          )}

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
        ) : (
          <MailReadingSplit
            layout={readingLayout.layout}
            reading={isReading}
            list={
              <section className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
                <header className="mail-list-header">
                  <div className="mail-list-title">
                    <h2>{headingLabel}</h2>
                    <span className="mail-list-count">{visibleMessages.length}</span>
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

                {messagesQuery.isPending ? (
                  <div className="mail-list-empty" role="status">
                    <p>Loading messages…</p>
                  </div>
                ) : messagesQuery.isError ? (
                  <div className="mail-list-empty" role="alert">
                    <p>Could not load messages.</p>
                  </div>
                ) : visibleMessages.length === 0 ? (
                  <div className="mail-list-empty" role="status">
                    <p>{query ? 'No messages match this filter.' : 'No messages in this folder yet.'}</p>
                  </div>
                ) : (
                  <div className="mail-message-list-scroll">
                    <ul className="mail-message-list" role="list">
                      {visibleMessages.map((msg) => {
                        const isSelected = selectedSummary?.id === msg.id;
                        const senderLabel = formatAddressDisplay(msg.from);
                        const msgAccount = accountsByID.get(msg.account_id);
                        return (
                          <li key={msg.id}>
                            <button
                              type="button"
                              className="mail-message-row"
                              data-message-id={msg.id}
                              data-unread={msg.is_read ? 'false' : 'true'}
                              aria-current={isSelected ? 'true' : undefined}
                              onClick={() => handleSelectMessage(msg.id)}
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
                                  <span>{senderLabel}</span>
                                </span>
                                <span className="mail-row-meta">
                                  {msg.is_flagged && <Star size={13} className="mail-flag-icon" aria-label="Flagged" />}
                                  {msg.has_attachments && <Paperclip size={13} aria-label="Has attachment" />}
                                  <time dateTime={msg.received_at}>{formatShortDate(msg.received_at)}</time>
                                </span>
                              </span>
                              <span className="mail-row-subject">{msg.subject || '(No subject)'}</span>
                              {msg.snippet && <span className="mail-row-snippet">{msg.snippet}</span>}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {messagesQuery.hasNextPage && (
                      <div className="mail-load-more">
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={messagesQuery.isFetchingNextPage}
                          onClick={() => void messagesQuery.fetchNextPage()}
                        >
                          {messagesQuery.isFetchingNextPage ? 'Loading more…' : 'Load more messages'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            }
            reader={
              <section className="mail-reading-pane" aria-label="Reading pane" data-testid="mail-reading-pane">
                {selectedSummary ? (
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
                                <strong>{formatAddressDisplay(activeMessage.from)}</strong>
                                {activeMessage.from?.address && (
                                  <span className="mail-sender-address">&lt;{activeMessage.from.address}&gt;</span>
                                )}
                              </div>
                              <div className="mail-recipient-line">
                                {(activeMessage.to?.length ?? 0) > 0 && (
                                  <span>To {formatAddressList(activeMessage.to)}</span>
                                )}
                                {(activeMessage.cc?.length ?? 0) > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>Cc {formatAddressList(activeMessage.cc)}</span>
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

                        {(activeMessage.attachments?.length ?? 0) > 0 && (
                          <ul className="mail-attachment-strip" aria-label="Attachments">
                            {(activeMessage.attachments ?? []).map((att) => (
                              <li key={att.id} className="mail-attachment-chip">
                                <Paperclip size={14} aria-hidden="true" />
                                <span>{att.filename || att.content_type}</span>
                                <small>{formatBytes(att.size_bytes)}</small>
                              </li>
                            ))}
                          </ul>
                        )}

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

      <MailSourceDialog
        userID={userID}
        messageID={activeMessage?.id ?? null}
        subject={activeMessage?.subject ?? ''}
        open={sourceOpen}
        onClose={() => setSourceOpen(false)}
      />
    </PillarLayout>
  );
}
