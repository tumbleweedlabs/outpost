import { useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { KeyRound } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionError, PasswordField, SubmitButton, submit, useAction, value } from '../account/controls';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { MailAccount } from '../mail/api';
import { mailAccountsKey } from './mail';
import { MailOAuthReconnect } from './mail-oauth';
import './mail-reconnect.css';

/** The address fragment that opens one account's Reconnect form from Mail. */
export function reconnectHash(accountID: string) {
  return `reconnect-${accountID}`;
}

/**
 * The reconnect-required warning on a Mail Account in Settings → Mail, with
 * the Reconnect form. The provider refused the saved password, so Outpost
 * paused the account. Saving a new password signs in to the provider first,
 * so a wrong one is never stored, and then sync starts again.
 */
export function MailReconnect({ userID, account }: { userID: string; account: MailAccount }) {
  const hash = useLocation({ select: (location) => location.hash });
  const anchor = reconnectHash(account.id);
  const linked = hash.replace(/^#/, '') === anchor;
  const [open, setOpen] = useState(linked);
  const [separateSMTP, setSeparateSMTP] = useState(false);
  const action = useAction();
  const client = useQueryClient();
  const headingID = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const paused = account.state === 'reauthorization_required';

  useEffect(() => {
    if (linked && paused) {
      setOpen(true);
      sectionRef.current?.scrollIntoView({ block: 'center' });
    }
  }, [linked, paused]);

  if (!paused) return null;
  if (account.auth_kind === 'oauth') return <MailOAuthReconnect account={account} />;

  const imapName = `reconnect-imap-password-${account.id}`;
  const smtpName = `reconnect-smtp-password-${account.id}`;

  return (
    <section
      ref={sectionRef}
      id={anchor}
      className="mail-reconnect"
      aria-labelledby={headingID}
      data-testid={`mail-reconnect-${account.id}`}
    >
      <div className="mail-reconnect-summary">
        <KeyRound size={16} aria-hidden="true" />
        <div>
          <h4 id={headingID}>Reconnect required</h4>
          <p>
            {account.last_error ||
              'The mail server refused the saved password.'}{' '}
            Sync is paused for this account until you sign in again. Mail already in Outpost stays here.
          </p>
        </div>
        {!open && (
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              action.clearError();
              setOpen(true);
            }}
          >
            Reconnect
          </button>
        )}
      </div>

      {open && (
        <form
          className="account-form mail-reconnect-form"
          aria-label={`Reconnect ${account.name}`}
          onSubmit={submit((data, form) => {
            const imapPassword = value(data, imapName);
            const smtpPassword = separateSMTP ? value(data, smtpName) : undefined;
            void action.run(async () => {
              requireData(
                await apiClient.POST('/api/v1/mail/accounts/{id}/reconnect', {
                  params: { path: { id: account.id } },
                  body: { imap_password: imapPassword, smtp_password: smtpPassword },
                }),
              );
              form.reset();
              setOpen(false);
              setSeparateSMTP(false);
              await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
            });
          })}
        >
          {/* Lets a password manager match the saved password to this mailbox. */}
          <input
            type="text"
            className="mail-reconnect-username"
            name={`reconnect-username-${account.id}`}
            autoComplete="username"
            value={account.imap_username}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          <PasswordField
            label={account.has_smtp ? 'Password or app password' : 'IMAP password or app password'}
            name={imapName}
            hint={`Signs in as ${account.imap_username} on ${account.imap_host}.`}
          />
          {account.has_smtp && (
            <label className="check-field">
              <input
                type="checkbox"
                checked={separateSMTP}
                onChange={(event) => setSeparateSMTP(event.currentTarget.checked)}
              />
              <span>Also change the outgoing mail (SMTP) password</span>
            </label>
          )}
          {account.has_smtp && separateSMTP && (
            <PasswordField label="SMTP password or app password" name={smtpName} />
          )}
          <p className="muted mail-reconnect-note">
            Outpost signs in to the server with this password before it saves it.
          </p>
          <ActionError error={action.error} />
          <div className="account-actions">
            <SubmitButton pending={action.pending}>Reconnect</SubmitButton>
            <button
              type="button"
              className="secondary-button"
              disabled={action.pending}
              onClick={() => {
                action.clearError();
                setOpen(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
