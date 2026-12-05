import { CircleAlert, Clock, Loader2, Send } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { PillarBar } from '../../shell/pillar-frame';
import {
  discardOutboxEntry, outboxKey, retrySend, sendNow, undoAndReopen, useOutbox, type OutboxEntry,
} from './outbox';
import './outbox.css';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

// A failed entry's error says when the server may have taken it anyway
// ("check Sent"), so the line never claims the message did not go out.
function stateLine(entry: OutboxEntry): { icon: ReactNode; text: string } {
  if (entry.status === 'failed' && entry.smtp_accepted_at) {
    // The mail server took it, so it went out. The text is fixed here, so
    // entries that failed before this wording existed read the same.
    return {
      icon: <CircleAlert size={14} aria-hidden="true" />,
      text: 'Sent, but not saved to Sent. Use Retry to finish saving it, or Discard to remove this entry.',
    };
  }
  if (entry.status === 'failed') {
    return { icon: <CircleAlert size={14} aria-hidden="true" />, text: `Couldn't send. ${entry.last_error ?? ''}`.trim() };
  }
  if (entry.status === 'sending') {
    return { icon: <Loader2 size={14} className="outbox-spin" aria-hidden="true" />, text: 'Sending…' };
  }
  if (entry.last_error) {
    return {
      icon: <Clock size={14} aria-hidden="true" />,
      text: `Trying again soon. ${entry.last_error}`,
    };
  }
  return { icon: <Clock size={14} aria-hidden="true" />, text: 'Waiting to send.' };
}

function OutboxRow({ userID, entry }: { userID: string; entry: OutboxEntry }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { icon, text } = stateLine(entry);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: outboxKey(userID) });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const editAsDraft = () => run(() => undoAndReopen(entry.id));

  const canChange = entry.status === 'queued' || entry.status === 'failed';
  const recipients = (entry.recipients ?? []).join(', ');
  return (
    <li className="outbox-row" data-status={entry.status} data-testid="mail-outbox-row">
      <div className="outbox-row-main">
        <span className="outbox-row-subject">{entry.subject || '(no subject)'}</span>
        <span className="outbox-row-to">To {recipients}</span>
        <span className="outbox-row-state" data-testid="mail-outbox-state">
          {icon}
          <span>{error ?? text}</span>
        </span>
      </div>
      {canChange && (
        <div className="outbox-row-actions">
          {entry.status === 'failed' ? (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => run(() => retrySend(entry.id))}>
              Retry
            </button>
          ) : (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => run(() => sendNow(entry.id))}>
              Send now
            </button>
          )}
          {/* Not for an email the mail server already took: it was sent. */}
          {!entry.calendar && !entry.smtp_accepted_at && (
            <button type="button" className="secondary-button" disabled={busy} onClick={editAsDraft}>
              Edit as draft
            </button>
          )}
          <button type="button" className="secondary-button" disabled={busy} onClick={() => run(() => discardOutboxEntry(entry.id))}>
            Discard
          </button>
        </div>
      )}
    </li>
  );
}

// The Outbox fills the work surface with the messages still waiting to
// leave. A failed one stays here until the User retries, edits or discards it.
export function OutboxView({ userID, search, mailboxes, lead }: { userID: string; search?: ReactNode; mailboxes?: ReactNode; lead?: ReactNode }) {
  const entries = useOutbox(userID).data ?? [];
  return (
    <section className="mail-list-pane outbox-pane" aria-label="Outbox" data-testid="mail-outbox">
      <PillarBar className="mail-list-header">
        {lead}
        {mailboxes}
        <div className="mail-list-title">
          <h2>Outbox</h2>
          <span className="mail-list-count">{entries.length}</span>
        </div>
        {search && <div className="mail-list-search-slot">{search}</div>}
      </PillarBar>
      <div className="outbox-scroll">
        {entries.length === 0 ? (
          <div className="mail-list-empty">
            <Send size={20} aria-hidden="true" />
            <p>Nothing is waiting to send.</p>
          </div>
        ) : (
          <ul className="outbox-list">
            {entries.map((entry) => <OutboxRow key={entry.id} userID={userID} entry={entry} />)}
          </ul>
        )}
      </div>
    </section>
  );
}
