import { FileText, Loader2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { PillarBar } from '../../shell/pillar-frame';
import type { MailAccount } from '../api';
import { formatAddressDisplay, formatShortDate } from '../format';
import { openDraft } from '../compose/store';
import { openRemoteDraft, useDraftsView, type DraftsViewItem } from './drafts';
import './drafts.css';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function DraftRow({ item, account, showAccount, onOpen }: {
  item: DraftsViewItem;
  account?: MailAccount;
  showAccount: boolean;
  onOpen: (item: DraftsViewItem) => Promise<void>;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to = (item.to ?? []).map((a) => formatAddressDisplay(a)).join(', ');
  const open = async () => {
    setOpening(true);
    setError(null);
    try {
      await onOpen(item);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setOpening(false);
    }
  };
  return (
    <li className="drafts-row" data-testid="mail-draft-row" data-kind={item.kind}>
      <button type="button" className="drafts-row-button" disabled={opening} onClick={() => void open()}>
        <span className="drafts-row-top">
          {showAccount && account && (
            <span className="mail-account-dot" style={{ background: account.color }} title={account.name} aria-hidden="true" />
          )}
          <span className="drafts-row-to">{to ? `To ${to}` : 'No recipients'}</span>
          <time className="drafts-row-date" dateTime={item.date}>{formatShortDate(item.date)}</time>
        </span>
        <span className="drafts-row-subject">{item.subject || '(no subject)'}</span>
        {(error || item.snippet) && (
          <span className="drafts-row-snippet" data-error={error ? '' : undefined}>
            {opening ? <Loader2 size={12} className="outbox-spin" aria-hidden="true" /> : null}
            {error ?? item.snippet}
          </span>
        )}
      </button>
    </li>
  );
}

// The Drafts view fills the work surface in place of the list and reader:
// every unsent draft, whether Outpost stored it or another mail app left it
// in the provider's Drafts folder. Opening one continues it in the composer.
export function DraftsView({ userID, accounts, accountID, title, search, mailboxes, lead }: {
  userID: string;
  accounts: MailAccount[];
  accountID?: string;
  title: string;
  /** The Search mail field, at the end of the header. */
  search?: ReactNode;
  /** On a phone, the way back to the mailboxes, at the start of the header. */
  mailboxes?: ReactNode;
  /** Pillar bar lead shown when the sidebar is closed on desktop. */
  lead?: ReactNode;
}) {
  const query = useDraftsView(userID, accountID);
  const pages = query.data?.pages ?? [];
  const items = pages.flatMap((page) => page.items ?? []);
  const total = pages[0]?.total_count;
  const byID = new Map(accounts.map((a) => [a.id, a]));
  const open = async (item: DraftsViewItem) => {
    if (item.kind === 'draft') await openDraft(item.id);
    else await openRemoteDraft(item.id);
  };
  return (
    <section className="mail-list-pane drafts-pane" aria-label={title} data-testid="mail-drafts-view">
      <PillarBar className="mail-list-header">
        {lead}
        {mailboxes}
        <div className="mail-list-title">
          <h2>{title}</h2>
          <span className="mail-list-count" data-testid="mail-drafts-count">{total ?? ''}</span>
        </div>
        {search && <div className="mail-list-search-slot">{search}</div>}
      </PillarBar>
      <div className="drafts-scroll">
        {query.isSuccess && items.length === 0 ? (
          <div className="mail-list-empty">
            <FileText size={20} aria-hidden="true" />
            <p>No drafts.</p>
          </div>
        ) : (
          <ul className="drafts-list">
            {items.map((item) => (
              <DraftRow key={item.id} item={item} account={byID.get(item.account_id)}
                showAccount={!accountID && accounts.length > 1} onOpen={open} />
            ))}
          </ul>
        )}
        {query.hasNextPage && (
          <button type="button" className="secondary-button drafts-more" disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}>
            Show more
          </button>
        )}
      </div>
    </section>
  );
}
