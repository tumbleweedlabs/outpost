import { Link } from '@tanstack/react-router';
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Forward,
  Inbox,
  Mail,
  Paperclip,
  Reply,
  ReplyAll,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import {
  placeholderAccount,
  placeholderFolders,
  placeholderMessages,
  type PlaceholderFolder,
  type PlaceholderMessage,
  type UnifiedViewID,
} from './placeholder-data';
import './mail.css';

const mailPillar = pillars.find(({ path }) => path === '/mail')!;

type Selection =
  | { kind: 'unified'; id: UnifiedViewID }
  | { kind: 'folder'; id: string };

const unifiedViews: readonly {
  id: UnifiedViewID;
  label: string;
  icon: typeof Inbox;
}[] = [
  { id: 'all-inboxes', label: 'All Inboxes', icon: Inbox },
  { id: 'flagged', label: 'Flagged', icon: Star },
  { id: 'drafts', label: 'Drafts', icon: FileText },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'all-mail', label: 'All Mail', icon: Mail },
];

function folderIcon(role?: PlaceholderFolder['role']) {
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

function findFolder(folders: PlaceholderFolder[], id: string): PlaceholderFolder | undefined {
  for (const folder of folders) {
    if (folder.id === id) return folder;
    if (folder.children) {
      const nested = findFolder(folder.children, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

function messagesForSelection(selection: Selection): PlaceholderMessage[] {
  if (selection.kind === 'folder') {
    return placeholderMessages.filter((msg) => msg.folderID === selection.id);
  }
  switch (selection.id) {
    case 'all-inboxes':
      return placeholderMessages.filter((msg) => msg.folderID === 'folder-inbox');
    case 'flagged':
      return placeholderMessages.filter((msg) => msg.flagged);
    case 'drafts':
      return placeholderMessages.filter((msg) => msg.folderID === 'folder-drafts');
    case 'sent':
      return placeholderMessages.filter((msg) => msg.folderID === 'folder-sent');
    case 'all-mail':
      return placeholderMessages.filter((msg) => msg.folderID !== 'folder-trash' && msg.folderID !== 'folder-spam');
  }
}

function initialMessageID(): string | null {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(width < 768px)').matches) {
    return null;
  }
  return placeholderMessages[0]?.id ?? null;
}

function senderInitial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? 'M';
}

export function MailPage() {
  const [filter, setFilter] = useState('');
  const [selection, setSelection] = useState<Selection>({ kind: 'unified', id: 'all-inboxes' });
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(initialMessageID);
  const [accountExpanded, setAccountExpanded] = useState(true);

  const query = filter.trim().toLowerCase();

  const visibleMessages = useMemo(() => {
    const base = messagesForSelection(selection);
    if (!query) return base;
    return base.filter((msg) =>
      msg.subject.toLowerCase().includes(query) ||
      msg.fromName.toLowerCase().includes(query) ||
      msg.fromAddress.toLowerCase().includes(query) ||
      msg.snippet.toLowerCase().includes(query));
  }, [selection, query]);

  const activeMessage = useMemo(
    () => visibleMessages.find((msg) => msg.id === selectedMessageID) ?? null,
    [visibleMessages, selectedMessageID],
  );

  const headingLabel = useMemo(() => {
    if (selection.kind === 'unified') {
      return unifiedViews.find((v) => v.id === selection.id)?.label ?? 'Mail';
    }
    return findFolder(placeholderFolders, selection.id)?.name ?? 'Folder';
  }, [selection]);

  const unifiedCounts: Partial<Record<UnifiedViewID, number>> = useMemo(() => ({
    'all-inboxes': placeholderMessages.filter((m) => m.folderID === 'folder-inbox' && m.unread).length,
    drafts: placeholderMessages.filter((m) => m.folderID === 'folder-drafts').length,
  }), []);

  function selectView(next: Selection) {
    setSelection(next);
    const nextMessages = messagesForSelection(next);
    const isNarrow = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(width < 768px)').matches;
    setSelectedMessageID(isNarrow ? null : (nextMessages[0]?.id ?? null));
  }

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
                const count = unifiedCounts[id];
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
                      {count ? <span className="mail-nav-count">{count}</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <nav className="mail-nav-section" aria-label="Mail Accounts">
            <button
              type="button"
              className="mail-account-toggle"
              aria-expanded={accountExpanded}
              onClick={() => setAccountExpanded((open) => !open)}
            >
              {accountExpanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              <span className="mail-account-dot" style={{ background: placeholderAccount.color }} aria-hidden="true" />
              <span className="mail-account-label">
                <span>{placeholderAccount.name}</span>
                <small>{placeholderAccount.address}</small>
              </span>
            </button>
            {accountExpanded && (
              <FolderTree
                folders={placeholderFolders}
                selection={selection}
                onSelect={(folderID) => selectView({ kind: 'folder', id: folderID })}
              />
            )}
          </nav>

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
        <div className="mail-panes" data-layout="right-split" data-reading={activeMessage ? 'true' : 'false'}>
          <section className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
            <header className="mail-list-header">
              <div className="mail-list-title">
                <h2>{headingLabel}</h2>
                <span className="mail-list-count">{visibleMessages.length}</span>
              </div>
              <span className="mail-preview-badge">Sample data</span>
            </header>

            {visibleMessages.length === 0 ? (
              <div className="mail-list-empty" role="status">
                <p>{query ? 'No messages match this filter.' : 'No messages in this folder.'}</p>
              </div>
            ) : (
              <ul className="mail-message-list" role="list">
                {visibleMessages.map((msg) => {
                  const isSelected = activeMessage?.id === msg.id;
                  return (
                    <li key={msg.id}>
                      <button
                        type="button"
                        className="mail-message-row"
                        data-unread={msg.unread ? 'true' : 'false'}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => setSelectedMessageID(msg.id)}
                      >
                        <span className="mail-row-top">
                          <span className="mail-row-sender">
                            <span className="mail-unread-dot" aria-hidden="true" />
                            <span>{msg.fromName}</span>
                          </span>
                          <span className="mail-row-meta">
                            {msg.flagged && <Star size={13} className="mail-flag-icon" aria-label="Flagged" />}
                            {msg.attachments?.length ? <Paperclip size={13} aria-label="Has attachment" /> : null}
                            <time>{msg.dateLabel}</time>
                          </span>
                        </span>
                        <span className="mail-row-subject">{msg.subject}</span>
                        <span className="mail-row-snippet">{msg.snippet}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="mail-reading-pane" aria-label="Reading pane" data-testid="mail-reading-pane">
            {activeMessage ? (
              <article className="mail-reader">
                <header className="mail-reader-toolbar">
                  <button
                    type="button"
                    className="secondary-button mail-back-button"
                    onClick={() => setSelectedMessageID(null)}
                  >
                    <ArrowLeft size={15} aria-hidden="true" />
                    <span>Back to list</span>
                  </button>
                  <div className="mail-reader-actions" aria-label="Message actions">
                    <button type="button" className="icon-button" title="Reply" aria-label="Reply" disabled>
                      <Reply size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" title="Reply all" aria-label="Reply all" disabled>
                      <ReplyAll size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" title="Forward" aria-label="Forward" disabled>
                      <Forward size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" title="Archive" aria-label="Archive" disabled>
                      <Archive size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" title="Move to Trash" aria-label="Move to Trash" disabled>
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </header>

                <div className="mail-reader-body">
                  <header className="mail-message-header">
                    <h2 className="mail-message-subject">{activeMessage.subject}</h2>
                    <div className="mail-sender-bar">
                      <span className="mail-sender-avatar" aria-hidden="true">{senderInitial(activeMessage.fromName)}</span>
                      <div className="mail-sender-details">
                        <div className="mail-sender-line">
                          <strong>{activeMessage.fromName}</strong>
                          <span className="mail-sender-address">&lt;{activeMessage.fromAddress}&gt;</span>
                        </div>
                        <div className="mail-recipient-line">
                          <span>To {activeMessage.to.join(', ')}</span>
                          <span aria-hidden="true">·</span>
                          <time>{activeMessage.fullDate}</time>
                        </div>
                      </div>
                    </div>
                  </header>

                  {activeMessage.attachments && activeMessage.attachments.length > 0 && (
                    <ul className="mail-attachment-strip" aria-label="Attachments">
                      {activeMessage.attachments.map((att) => (
                        <li key={att.name} className="mail-attachment-chip">
                          <Paperclip size={14} aria-hidden="true" />
                          <span>{att.name}</span>
                          <small>{att.size}</small>
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="mail-message-prose">
                    {activeMessage.body.map((paragraph, index) => (
                      <p key={index}>{paragraph}</p>
                    ))}
                  </div>

                  <aside className="mail-placeholder-note" aria-label="Preview notice">
                    <p>
                      Showing placeholder messages while Mail is being built.{' '}
                      <Link to="/settings/mail">Open Mail settings</Link> to manage Mail Accounts once account setup is available.
                    </p>
                  </aside>
                </div>
              </article>
            ) : (
              <div className="mail-reader-empty">
                <div className="empty-state">
                  <span className="empty-icon"><Mail size={24} strokeWidth={1.5} aria-hidden="true" /></span>
                  <h2>Select a message</h2>
                  <p>Choose a message from the list to read it here.</p>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </PillarLayout>
  );
}

function FolderTree({ folders, selection, onSelect, depth = 0 }: {
  folders: PlaceholderFolder[];
  selection: Selection;
  onSelect: (folderID: string) => void;
  depth?: number;
}) {
  return (
    <ul className={depth > 0 ? 'mail-folder-branch' : 'mail-nav-list'}>
      {folders.map((folder) => {
        const Icon = folderIcon(folder.role);
        const active = selection.kind === 'folder' && selection.id === folder.id;
        const count = folder.unread ?? folder.total;
        return (
          <li key={folder.id}>
            <button
              type="button"
              className="mail-nav-item"
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelect(folder.id)}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="mail-nav-label">{folder.name}</span>
              {count ? <span className="mail-nav-count">{count}</span> : null}
            </button>
            {folder.children && folder.children.length > 0 && (
              <FolderTree
                folders={folder.children}
                selection={selection}
                onSelect={onSelect}
                depth={depth + 1}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
