import { CalendarClock, FileEdit, Send } from 'lucide-react';
import { useState } from 'react';
import type { MailAccount } from '../api';
import { openCompose } from '../compose/store';
import { formatScheduledTime } from '../time-presets';
import { ScheduleMenu } from './schedule-menu';
import { usePlaceholderScheduled, type ScheduledItem } from './scheduled';
import './scheduled.css';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function ScheduledRow({
  item,
  account,
  showAccount,
  zone,
  onReschedule,
  onSendNow,
  onBackToDraft,
}: {
  item: ScheduledItem;
  account?: MailAccount;
  showAccount: boolean;
  zone: string;
  onReschedule: (id: string, deliverAt: Date) => Promise<void>;
  onSendNow: (id: string) => Promise<void>;
  onBackToDraft: (item: ScheduledItem) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const recipients = (item.recipients ?? []).join(', ');
  return (
    <li className="scheduled-row" data-testid="mail-scheduled-row">
      <div className="scheduled-row-main">
        <div className="scheduled-row-top">
          {showAccount && account && (
            <span className="mail-account-dot" style={{ background: account.color }} title={account.name} aria-hidden="true" />
          )}
          <span className="scheduled-row-to">{recipients ? `To ${recipients}` : 'No recipients'}</span>
          <span className="scheduled-row-when">
            <CalendarClock size={12} aria-hidden="true" />
            <time dateTime={item.deliver_at}>Scheduled for {formatScheduledTime(new Date(item.deliver_at), zone)}</time>
          </span>
        </div>
        <span className="scheduled-row-subject">{item.subject || '(no subject)'}</span>
        {item.snippet && <span className="scheduled-row-snippet">{item.snippet}</span>}
        {error && (
          <span className="scheduled-row-error" role="alert">
            {error}
          </span>
        )}
      </div>
      <div className="scheduled-row-actions">
        <ScheduleMenu
          variant="reschedule"
          zone={zone}
          currentDeliverAt={item.deliver_at}
          disabled={busy}
          onSchedule={(deliverAt) => void run(() => onReschedule(item.id, deliverAt))}
        />
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={() => void run(() => onSendNow(item.id))}
        >
          <Send size={14} aria-hidden="true" />
          <span>Send now</span>
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={() => void run(() => onBackToDraft(item))}
        >
          <FileEdit size={14} aria-hidden="true" />
          <span>Back to draft</span>
        </button>
      </div>
    </li>
  );
}

// The Scheduled view fills the work surface with messages queued to send later,
// soonest first. From here the User can reschedule, send now or turn one back
// into a draft.
export function ScheduledView({
  accounts,
  zone,
}: {
  userID: string;
  accounts: MailAccount[];
  zone: string;
}) {
  const items = usePlaceholderScheduled((s) => s.items);
  const reschedule = usePlaceholderScheduled((s) => s.reschedule);
  const remove = usePlaceholderScheduled((s) => s.remove);
  const byID = new Map(accounts.map((a) => [a.id, a]));

  return (
    <section className="mail-list-pane scheduled-pane" aria-label="Scheduled" data-testid="mail-scheduled-view">
      <header className="mail-list-header">
        <div className="mail-list-title">
          <h2>Scheduled</h2>
          <span className="mail-list-count" data-testid="mail-scheduled-count">
            {items.length}
          </span>
        </div>
      </header>
      <div className="scheduled-scroll">
        {items.length === 0 ? (
          <div className="mail-list-empty">
            <CalendarClock size={20} aria-hidden="true" />
            <p>No scheduled messages.</p>
          </div>
        ) : (
          <ul className="scheduled-list">
            {items.map((item) => (
              <ScheduledRow
                key={item.id}
                item={item}
                account={byID.get(item.account_id)}
                showAccount={accounts.length > 1}
                zone={zone}
                onReschedule={async (id, deliverAt) => {
                  reschedule(id, deliverAt);
                }}
                onSendNow={async (id) => {
                  remove(id);
                }}
                onBackToDraft={async (entry) => {
                  remove(entry.id);
                  await openCompose({
                    accountID: entry.account_id || undefined,
                    to: entry.recipients,
                    subject: entry.subject,
                  });
                }}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
