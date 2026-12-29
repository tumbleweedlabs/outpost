import { useQueryClient } from '@tanstack/react-query';
import { CalendarClock, FileEdit, Send } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { ListEnd } from '../../components/ui/list-end';
import { PillarBar } from '../../shell/pillar-frame';
import { useDateTimePreferences } from '../../lib/date-time';
import type { MailAccount } from '../api';
import { outboxKey, sendNow, undoAndReopen } from '../outbox/outbox';
import { useCompose } from '../compose/store';
import { formatScheduledTime } from '../time-presets';
import { ScheduleMenu } from './schedule-menu';
import {
  rescheduleScheduled,
  scheduledKey,
  useScheduledMessages,
  type ScheduledEntry,
} from './scheduled';
import './scheduled.css';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function ScheduledRow({
  userID,
  item,
  account,
  showAccount,
  zone,
}: {
  userID: string;
  item: ScheduledEntry;
  account?: MailAccount;
  showAccount: boolean;
  zone: string;
}) {
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: scheduledKey(userID) }),
        queryClient.invalidateQueries({ queryKey: outboxKey(userID) }),
        queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] }),
      ]);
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
            <span
              className="mail-account-dot"
              style={{ background: account.color }}
              title={account.name}
              aria-hidden="true"
            />
          )}
          <span className="scheduled-row-to">
            {recipients ? `To ${recipients}` : 'No recipients'}
          </span>
          <span className="scheduled-row-when">
            <CalendarClock size={12} aria-hidden="true" />
            <time dateTime={item.deliver_at}>
              Scheduled for {formatScheduledTime(new Date(item.deliver_at), zone, dateTimePrefs)}
            </time>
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
          onSchedule={(deliverAt) =>
            void run(() => rescheduleScheduled(item.id, deliverAt, item.etag))
          }
        />
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await sendNow(item.id);
              if (item.calendar_event_state === 'pending') {
                useCompose.getState().setSending({ kind: 'outbox', outboxID: item.id });
              }
            })
          }
        >
          <Send size={14} aria-hidden="true" />
          <span>Send now</span>
        </button>
        {!item.calendar && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => void run(() => undoAndReopen(item.id))}
          >
            <FileEdit size={14} aria-hidden="true" />
            <span>Back to draft</span>
          </button>
        )}
      </div>
    </li>
  );
}

// The Scheduled view fills the work surface with messages queued to send later,
// soonest first. From here the User can reschedule, send now or turn one back
// into a draft.
export function ScheduledView({
  userID,
  accounts,
  zone,
  mailboxes,
  lead,
}: {
  userID: string;
  accounts: MailAccount[];
  zone: string;
  /** On a phone, the way back to the mailboxes, at the start of the header. */
  mailboxes?: ReactNode;
  /** Pillar bar lead shown when the sidebar is closed on desktop. */
  lead?: ReactNode;
}) {
  const query = useScheduledMessages(userID);
  const pages = query.data?.pages ?? [];
  const items = pages.flatMap((page) => page.items ?? []);
  const total = pages[0]?.total_count;
  const byID = new Map(accounts.map((a) => [a.id, a]));

  return (
    <section
      className="mail-list-pane scheduled-pane"
      aria-label="Scheduled"
      data-testid="mail-scheduled-view"
    >
      <PillarBar className="mail-list-header">
        {lead}
        {mailboxes}
        <div className="mail-list-title">
          <h2>Scheduled</h2>
          <span className="mail-list-count" data-testid="mail-scheduled-count">
            {total ?? ''}
          </span>
        </div>
      </PillarBar>
      <div className="scheduled-scroll">
        {query.isPending ? (
          <div className="mail-list-empty" role="status">
            <p>Loading scheduled messages…</p>
          </div>
        ) : query.isError && !query.data ? (
          <div className="mail-list-empty" role="alert">
            <p>Could not load scheduled messages.</p>
          </div>
        ) : items.length === 0 && !query.hasNextPage ? (
          <div className="mail-list-empty">
            <CalendarClock size={20} aria-hidden="true" />
            <p>No scheduled messages.</p>
          </div>
        ) : (
          <>
            <ul className="scheduled-list">
              {items.map((item) => (
                <ScheduledRow
                  key={item.id}
                  userID={userID}
                  item={item}
                  account={byID.get(item.account_id)}
                  showAccount={accounts.length > 1}
                  zone={zone}
                />
              ))}
            </ul>
            <ListEnd
              list={query}
              loading="Loading more scheduled messages…"
              error="More scheduled messages could not be loaded."
              end={pages.length > 1 ? 'No more scheduled messages' : undefined}
              testID="mail-scheduled-list-end"
            />
          </>
        )}
      </div>
    </section>
  );
}
