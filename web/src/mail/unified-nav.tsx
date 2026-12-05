import { CalendarClock, Clock, FileText, Inbox, Mail, Send, Star } from 'lucide-react';
import type { MailAccount, MailFolder, MailView } from './api';

export type UnifiedNavID = MailView | 'scheduled';

/** The views that list mail from every Mail Account, in sidebar order. */
export const unifiedViews: readonly { id: UnifiedNavID; label: string; icon: typeof Inbox }[] = [
  { id: 'all_inboxes', label: 'All Inboxes', icon: Inbox },
  { id: 'flagged', label: 'Flagged', icon: Star },
  { id: 'snoozed', label: 'Snoozed', icon: Clock },
  { id: 'scheduled', label: 'Scheduled', icon: CalendarClock },
  { id: 'drafts', label: 'Drafts', icon: FileText },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'all_mail', label: 'All Mail', icon: Mail },
];

export function unifiedViewLabel(view: UnifiedNavID): string {
  return unifiedViews.find((v) => v.id === view)?.label ?? 'Mail';
}

/** Unread mail in the Inbox of every account that is part of All Inboxes. */
export function allInboxesUnread(accounts: MailAccount[], folders: MailFolder[]): number {
  const included = new Set(accounts.filter((a) => a.include_in_all_inboxes).map((a) => a.id));
  return folders
    .filter((f) => f.role === 'inbox' && included.has(f.account_id))
    .reduce((sum, f) => sum + f.unread_count, 0);
}

/** What the mail list shows: a unified view, Scheduled, or one account's folder. */
export type MailSelection =
  | { kind: 'unified'; id: MailView }
  | { kind: 'scheduled' }
  | { kind: 'folder'; id: string };

/**
 * Where Mail opens before the User picks anything: All Inboxes when two or
 * more accounts are connected, otherwise the one account's Inbox (All Inboxes
 * until its folders have synced).
 */
export function defaultMailSelection(accounts: MailAccount[], folders: MailFolder[]): MailSelection {
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only) {
    const inbox = folders.find((f) => f.account_id === only.id && f.role === 'inbox');
    if (inbox) return { kind: 'folder', id: inbox.id };
  }
  return { kind: 'unified', id: 'all_inboxes' };
}

/** The sidebar section that lists the unified views. */
export function MailUnifiedNav({
  selected,
  unreadCount,
  draftsCount = 0,
  snoozedCount = 0,
  scheduledCount = 0,
  onSelect,
}: {
  selected: UnifiedNavID | null;
  unreadCount: number;
  // Every unsent draft, Outpost's and the providers'.
  draftsCount?: number;
  // Every snoozed conversation, in every account's Snoozed folder.
  snoozedCount?: number;
  // Every message scheduled to send later.
  scheduledCount?: number;
  onSelect: (view: UnifiedNavID) => void;
}) {
  return (
    <nav className="mail-nav-section" aria-label="Unified views">
      <h2 className="mail-nav-heading">Unified</h2>
      <ul className="mail-nav-list">
        {unifiedViews.map(({ id, label, icon: Icon }) => {
          const count =
            id === 'all_inboxes'
              ? unreadCount
              : id === 'drafts'
                ? draftsCount
                : id === 'snoozed'
                  ? snoozedCount
                  : id === 'scheduled'
                    ? scheduledCount
                    : 0;
          return (
            <li key={id}>
              <button
                type="button"
                className="mail-nav-item"
                aria-current={selected === id ? 'page' : undefined}
                onClick={() => onSelect(id)}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
                {count > 0 ? <span className="mail-nav-count">{count}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
