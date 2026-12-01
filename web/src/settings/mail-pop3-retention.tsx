import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ActionError, SubmitButton, submit, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { MailAccount } from '../mail/api';
import { mailAccountsKey } from './mail';
import './mail-pop3-retention.css';

type Retention = NonNullable<MailAccount['pop3']>['retention'];

/**
 * Lets the User choose when Outpost deletes a POP3 account's mail from the
 * mail server once it has a copy. Outpost keeps its own copy either way.
 */
export function MailPOP3Retention({ userID, account }: { userID: string; account: MailAccount }) {
  const headingID = useId();
  const daysID = useId();
  const client = useQueryClient();
  const action = useAction();
  const savedRetention: Retention = account.pop3?.retention ?? 'keep';
  const savedDays = account.pop3?.retention_days ?? 30;
  const savedDeleteOnEmptyTrash = account.pop3?.delete_on_empty_trash ?? false;
  // null follows the saved value, so a change from another device shows.
  const [pickedRetention, setRetention] = useState<Retention | null>(null);
  const [pickedDays, setDays] = useState<string | null>(null);
  const [pickedTrash, setDeleteOnEmptyTrash] = useState<boolean | null>(null);
  const [saved, setSaved] = useState(false);
  const retention = pickedRetention ?? savedRetention;
  const days = pickedDays ?? String(savedDays);
  const deleteOnEmptyTrash = pickedTrash ?? savedDeleteOnEmptyTrash;
  const unchanged =
    retention === savedRetention && Number(days) === savedDays && deleteOnEmptyTrash === savedDeleteOnEmptyTrash;

  const save = () => {
    const parsedDays = Number(days);
    setSaved(false);
    void action.run(async () => {
      if (retention === 'days' && !(Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 3650)) {
        throw new Error('Enter a number of days from 1 to 3650.');
      }
      try {
        requireData(
          await apiClient.PATCH('/api/v1/mail/accounts/{id}/pop3', {
            params: { path: { id: account.id }, header: { 'If-Match': account.etag } },
            body: {
              retention,
              retention_days: retention === 'days' ? parsedDays : savedDays,
              delete_on_empty_trash: deleteOnEmptyTrash,
            },
          }),
        );
      } catch (error) {
        if (error instanceof APIError && error.status === 412) {
          await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
        }
        throw error;
      }
      await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
      setRetention(null);
      setDays(null);
      setDeleteOnEmptyTrash(null);
      setSaved(true);
    });
  };

  return (
    <details className="mail-advanced-disclosure mail-pop3-retention" data-account={account.id}>
      <summary id={headingID}>Mail left on the server</summary>
      <form className="mail-pop3-retention-body" aria-labelledby={headingID} onSubmit={submit(save)}>
        <fieldset className="mail-pop3-retention-choices" disabled={action.pending} aria-describedby={`${headingID}-help`}>
          <legend className="sr-only">After Outpost downloads a message</legend>
          <label className="mail-pop3-retention-choice">
            <input
              type="radio"
              name="pop3_retention"
              value="keep"
              checked={retention === 'keep'}
              onChange={() => setRetention('keep')}
            />
            <span>Leave it on the server</span>
          </label>
          <div className="mail-pop3-retention-choice">
            <input
              type="radio"
              id={`${daysID}-radio`}
              name="pop3_retention"
              value="days"
              checked={retention === 'days'}
              onChange={() => setRetention('days')}
            />
            <label htmlFor={`${daysID}-radio`}>Delete it from the server after</label>
            <input
              id={daysID}
              className="mail-pop3-retention-days"
              name="pop3_retention_days"
              type="text"
              inputMode="numeric"
              pattern="[0-9]{1,4}"
              required={retention === 'days'}
              aria-label="Days to keep mail on the server"
              value={days}
              onChange={(e) => setDays(e.currentTarget.value)}
              onFocus={() => setRetention('days')}
            />
            <span>days</span>
          </div>
          <label className="mail-pop3-retention-choice">
            <input
              type="radio"
              name="pop3_retention"
              value="immediate"
              checked={retention === 'immediate'}
              onChange={() => setRetention('immediate')}
            />
            <span>Delete it from the server once downloaded</span>
          </label>
        </fieldset>
        <label className="mail-pop3-retention-trash">
          <input
            type="checkbox"
            name="pop3_delete_on_empty_trash"
            checked={deleteOnEmptyTrash}
            disabled={action.pending}
            onChange={(e) => setDeleteOnEmptyTrash(e.currentTarget.checked)}
          />
          <span>Also delete it from the server when I empty Trash</span>
        </label>
        <p id={`${headingID}-help`} className="muted">
          Outpost keeps its own copy of every message either way. Leaving mail on the server lets another mail app
          download it too.
        </p>
        <div className="mail-pop3-retention-actions">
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
