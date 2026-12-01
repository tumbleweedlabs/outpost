import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ActionError, SubmitButton, submit, useAction, value } from '../account/controls';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { MailAccount } from '../mail/api';
import { mailAccountsKey } from './mail';
import './mail-local-copy.css';

type LocalCopyWindow = MailAccount['local_copy_window'];

const WINDOWS: { value: LocalCopyWindow; label: string }[] = [
  { value: '30d', label: 'Last 30 days' },
  { value: '90d', label: 'Last 90 days' },
  { value: '1y', label: 'Last year' },
  { value: 'all', label: 'All mail' },
];

/**
 * Lets the User choose how much of one Mail Account's mail Outpost keeps a
 * full copy of. Older messages keep their sender and subject and download
 * the rest when opened.
 */
export function MailLocalCopy({ userID, account }: { userID: string; account: MailAccount }) {
  const headingID = useId();
  const client = useQueryClient();
  const action = useAction();
  // null follows the saved value, so a change from another device shows.
  const [picked, setChoice] = useState<LocalCopyWindow | null>(null);
  const choice = picked ?? account.local_copy_window;
  const [saved, setSaved] = useState(false);
  const unchanged = choice === account.local_copy_window;

  return (
    <details className="mail-advanced-disclosure mail-local-copy">
      <summary id={headingID}>Mail kept on Outpost</summary>
      <form
        className="mail-local-copy-body"
        onSubmit={submit((data) => {
          const next = value(data, 'local_copy_window') as LocalCopyWindow;
          setSaved(false);
          void action.run(async () => {
            try {
              requireData(
                await apiClient.PATCH('/api/v1/mail/accounts/{id}', {
                  params: { path: { id: account.id }, header: { 'If-Match': account.etag } },
                  body: { local_copy_window: next },
                }),
              );
            } catch (error) {
              if (error instanceof APIError && error.status === 412) {
                await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
              }
              throw error;
            }
            await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
            setChoice(null);
            setSaved(true);
          });
        })}
      >
        <fieldset className="mail-local-copy-choices" disabled={action.pending} aria-describedby={`${headingID}-help`}>
          <legend className="sr-only">Keep a full copy of</legend>
          {WINDOWS.map((w) => (
            <label key={w.value} className="mail-local-copy-choice">
              <input
                type="radio"
                name="local_copy_window"
                value={w.value}
                checked={choice === w.value}
                onChange={() => {
                  setChoice(w.value);
                  setSaved(false);
                }}
              />
              <span>{w.label}</span>
            </label>
          ))}
        </fieldset>
        <p id={`${headingID}-help`} className="muted">
          Outpost keeps a full copy of messages from this period, so they open at once. Older messages show their
          sender and subject, and download the rest from your mail server when you open them.
        </p>
        <div className="mail-local-copy-actions">
          <SubmitButton pending={action.pending} disabled={unchanged}>
            Save
          </SubmitButton>
          {saved && unchanged && (
            <span className="muted" role="status">
              Saved
            </span>
          )}
        </div>
        <ActionError error={action.error} />
      </form>
    </details>
  );
}
