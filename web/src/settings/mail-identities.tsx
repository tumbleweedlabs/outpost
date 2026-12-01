import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import type { MailAccount } from '../mail/api';
import { SignatureEditor } from '../mail/compose/signature-editor';
import {
  cannotSendReason, createIdentity, deleteIdentity, mailIdentitiesKey, updateIdentity, useMailIdentities, useOwnName,
  type IdentityFields, type MailIdentity,
} from '../mail/identities';
import '../mail/compose/compose.css';
import './mail-identities.css';

// The addresses one Mail Account sends as (its Sending Identities), each
// with its own name, Reply-To and signature. The account's own address is
// always there and cannot be removed.
export function MailIdentities({ userID, account }: { userID: string; account: MailAccount }) {
  const headingID = useId();
  const identities = (useMailIdentities(userID).data ?? []).filter(({ account_id }) => account_id === account.id);
  const ownName = useOwnName();
  // The identity being edited, 'new' while adding one, or null.
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const reason = cannotSendReason(account);

  return (
    <details className="mail-advanced-disclosure mail-identities" data-testid="mail-identities">
      <summary id={headingID}>Addresses and signatures</summary>
      <div className="mail-identities-body">
        <p className="muted">
          Send from other addresses this account&apos;s mail server lets you use, each with its own name, Reply-To and
          signature. You pick one in From when you write a message.
        </p>
        {reason && <p className="mail-identities-note">{reason}, so these addresses can&apos;t send yet.</p>}
        <ul className="mail-identities-list" aria-labelledby={headingID}>
          {identities.map((identity) => (
            <li key={identity.id} className="mail-identity" data-testid="mail-identity">
              {editing === identity.id ? (
                <IdentityForm userID={userID} account={account} identity={identity} ownName={ownName}
                  onDone={() => setEditing(null)} />
              ) : (
                <IdentityRow identity={identity} ownName={ownName} disabled={editing !== null}
                  onEdit={() => setEditing(identity.id)} />
              )}
            </li>
          ))}
        </ul>
        {editing === 'new' ? (
          <IdentityForm userID={userID} account={account} ownName={ownName} onDone={() => setEditing(null)} />
        ) : (
          <button type="button" className="secondary-button mail-identities-add" disabled={editing !== null}
            onClick={() => setEditing('new')}>
            <Plus size={14} aria-hidden="true" /> Add an address
          </button>
        )}
      </div>
    </details>
  );
}

function IdentityRow({ identity, ownName, disabled, onEdit }: {
  identity: MailIdentity;
  ownName: string;
  disabled: boolean;
  onEdit: () => void;
}) {
  const details = [
    identity.is_primary ? 'Account address' : '',
    identity.reply_to ? `Replies go to ${identity.reply_to}` : '',
    identity.signature_text
      ? identity.signature_on_replies ? 'Signature on all messages' : 'Signature on new messages'
      : 'No signature',
  ].filter(Boolean);
  return (
    <div className="mail-identity-row">
      <div className="mail-identity-summary">
        <strong>{identity.display_name || ownName || identity.email}</strong>
        <span className="mail-identity-email">{identity.email}</span>
        <span className="muted mail-identity-details">{details.join(' · ')}</span>
      </div>
      <button type="button" className="secondary-button" disabled={disabled} onClick={onEdit}
        aria-label={`Edit ${identity.email}`}>
        Edit
      </button>
    </div>
  );
}

function IdentityForm({ userID, account, identity, ownName, onDone }: {
  userID: string;
  account: MailAccount;
  identity?: MailIdentity;
  ownName: string;
  onDone: () => void;
}) {
  const formID = useId();
  const client = useQueryClient();
  const action = useAction();
  const removing = useAction();
  const [signature, setSignature] = useState(identity?.signature_html ?? '');
  const primary = identity?.is_primary ?? false;

  return (
    <form className="mail-identity-form" aria-labelledby={`${formID}-title`}
      onSubmit={submit((data) => {
        void action.run(async () => {
          const fields: IdentityFields = {
            display_name: value(data, 'display_name').trim(),
            reply_to: value(data, 'reply_to').trim(),
            signature_html: signature,
            signature_on_replies: data.get('signature_on_replies') === 'on',
          };
          // The account's own address can't change here.
          if (identity) {
            await updateIdentity(identity, primary ? fields : { ...fields, email: value(data, 'email').trim() });
          } else {
            await createIdentity(account.id, { ...fields, email: value(data, 'email').trim() });
          }
          await client.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
          onDone();
        });
      })}>
      <h4 id={`${formID}-title`} className="mail-identity-form-title">
        {identity ? `Edit ${identity.email}` : 'Add an address'}
      </h4>
      <Field label="Email address" name="email" type="email" autoComplete="off" autoCapitalize="none"
        spellCheck={false} maxLength={254} required={!primary} disabled={primary}
        defaultValue={identity?.email ?? ''}
        hint={primary
          ? 'The account’s own address. It changes only if you connect the account again.'
          : 'Your mail server must let this account send as this address.'} />
      <Field label="Name (optional)" name="display_name" autoComplete="off" maxLength={128}
        defaultValue={identity?.display_name ?? ''} placeholder={ownName}
        hint={ownName ? `Leave it empty to send as ${ownName}.` : undefined} />
      <Field label="Reply-To (optional)" name="reply_to" type="email" autoComplete="off" autoCapitalize="none"
        spellCheck={false} maxLength={254} defaultValue={identity?.reply_to ?? ''}
        hint="Replies to your messages go to this address instead." />
      <div className="account-field">
        <span id={`${formID}-signature`} className="mail-identity-label">Signature</span>
        <SignatureEditor initialHTML={signature} onChange={setSignature} labelledBy={`${formID}-signature`} />
      </div>
      <label className="check-field">
        <input type="checkbox" name="signature_on_replies" defaultChecked={identity?.signature_on_replies ?? true} />
        <span>Add the signature to replies and forwards</span>
      </label>
      <div className="mail-identity-actions">
        <SubmitButton pending={action.pending}>{identity ? 'Save changes' : 'Add address'}</SubmitButton>
        <button type="button" className="secondary-button" onClick={onDone}>Cancel</button>
        {identity && !primary && (
          <button type="button" className="secondary-button mail-identity-remove"
            disabled={removing.pending}
            onClick={() => void removing.run(async () => {
              await deleteIdentity(identity);
              await client.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
              onDone();
            })}>
            Remove address
          </button>
        )}
      </div>
      <ActionError error={action.error ?? removing.error} />
    </form>
  );
}
