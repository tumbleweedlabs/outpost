import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import {
  ActionError,
  Field,
  SelectField,
  submit,
  SubmitButton,
  useAction,
  value,
} from '../account/controls';
import { useMailSignatures, type MailAccount, type MailSignature } from '../mail/api';
import {
  cannotSendReason,
  createIdentity,
  deleteIdentity,
  mailIdentitiesKey,
  updateIdentity,
  useMailIdentities,
  useOwnName,
  type IdentityFields,
  type MailIdentity,
} from '../mail/identities';
import './mail-identities.css';

// The addresses one Mail Account sends as (its Sending Identities), each
// with its own name, Reply-To and default signatures. The account's own
// address is always there and cannot be removed.
export function MailIdentities({ userID, account }: { userID: string; account: MailAccount }) {
  const headingID = useId();
  const identities = (useMailIdentities(userID).data ?? []).filter(
    ({ account_id }) => account_id === account.id,
  );
  const signaturesData = useMailSignatures(userID).data;
  const signatures = useMemo(() => signaturesData ?? [], [signaturesData]);
  const signatureNames = useMemo(
    () => new Map(signatures.map((sig) => [sig.id, sig.name])),
    [signatures],
  );
  const ownName = useOwnName();
  // The identity being edited, 'new' while adding one, or null.
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const reason = cannotSendReason(account);

  return (
    <details className="mail-advanced-disclosure mail-identities" data-testid="mail-identities">
      <summary id={headingID}>Addresses and signatures</summary>
      <div className="mail-identities-body">
        <p className="muted">
          Send from other addresses this account&apos;s mail server lets you use, each with its own
          name, Reply-To and default signatures. You pick one in From when you write a message.
        </p>
        {reason && (
          <p className="mail-identities-note">{reason}, so these addresses can&apos;t send yet.</p>
        )}
        <ul className="mail-identities-list" aria-labelledby={headingID}>
          {identities.map((identity) => (
            <li key={identity.id} className="mail-identity" data-testid="mail-identity">
              {editing === identity.id ? (
                <IdentityForm
                  userID={userID}
                  account={account}
                  identity={identity}
                  ownName={ownName}
                  signatures={signatures}
                  onDone={() => setEditing(null)}
                />
              ) : (
                <IdentityRow
                  identity={identity}
                  ownName={ownName}
                  signatureNames={signatureNames}
                  disabled={editing !== null}
                  onEdit={() => setEditing(identity.id)}
                />
              )}
            </li>
          ))}
        </ul>
        {editing === 'new' ? (
          <IdentityForm
            userID={userID}
            account={account}
            ownName={ownName}
            signatures={signatures}
            onDone={() => setEditing(null)}
          />
        ) : (
          <button
            type="button"
            className="secondary-button mail-identities-add"
            disabled={editing !== null}
            onClick={() => setEditing('new')}
          >
            <Plus size={14} aria-hidden="true" /> Add an address
          </button>
        )}
      </div>
    </details>
  );
}

function signatureSummary(
  identity: MailIdentity,
  signatureNames: ReadonlyMap<string, string>,
): string {
  const newName = identity.new_signature_id
    ? (signatureNames.get(identity.new_signature_id) ?? 'Signature')
    : '';
  const replyName = identity.reply_signature_id
    ? (signatureNames.get(identity.reply_signature_id) ?? 'Signature')
    : '';
  if (newName && replyName) {
    return identity.new_signature_id === identity.reply_signature_id
      ? `Signature: ${newName}`
      : `New: ${newName} · Replies: ${replyName}`;
  }
  if (newName) return `New messages: ${newName}`;
  if (replyName) return `Replies: ${replyName}`;
  return 'No default signature';
}

function IdentityRow({
  identity,
  ownName,
  signatureNames,
  disabled,
  onEdit,
}: {
  identity: MailIdentity;
  ownName: string;
  signatureNames: ReadonlyMap<string, string>;
  disabled: boolean;
  onEdit: () => void;
}) {
  const details = [
    identity.is_primary ? 'Account address' : '',
    identity.reply_to ? `Replies go to ${identity.reply_to}` : '',
    signatureSummary(identity, signatureNames),
  ].filter(Boolean);
  return (
    <div className="mail-identity-row">
      <div className="mail-identity-summary">
        <strong>{identity.display_name || ownName || identity.email}</strong>
        <span className="mail-identity-email">{identity.email}</span>
        <span className="muted mail-identity-details">{details.join(' · ')}</span>
      </div>
      <button
        type="button"
        className="secondary-button"
        disabled={disabled}
        onClick={onEdit}
        aria-label={`Edit ${identity.email}`}
      >
        Edit
      </button>
    </div>
  );
}

function IdentityForm({
  userID,
  account,
  identity,
  ownName,
  signatures,
  onDone,
}: {
  userID: string;
  account: MailAccount;
  identity?: MailIdentity;
  ownName: string;
  signatures: readonly MailSignature[];
  onDone: () => void;
}) {
  const formID = useId();
  const client = useQueryClient();
  const action = useAction();
  const removing = useAction();
  const [newSignatureID, setNewSignatureID] = useState(identity?.new_signature_id ?? '');
  const [replySignatureID, setReplySignatureID] = useState(identity?.reply_signature_id ?? '');
  const primary = identity?.is_primary ?? false;

  const saveIdentity = submit((data) => {
    void action.run(async () => {
      const fields: IdentityFields = {
        display_name: value(data, 'display_name').trim(),
        reply_to: value(data, 'reply_to').trim(),
        new_signature_id: newSignatureID,
        reply_signature_id: replySignatureID,
      };
      // The account's own address can't change here.
      if (identity) {
        await updateIdentity(
          identity,
          primary ? fields : { ...fields, email: value(data, 'email').trim() },
        );
      } else {
        await createIdentity(account.id, { ...fields, email: value(data, 'email').trim() });
      }
      await client.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
      onDone();
    });
  });

  const emptyHint =
    signatures.length === 0
      ? 'Create signatures in Settings → Mail → Signatures to choose a default here.'
      : undefined;

  return (
    <form
      className="mail-identity-form"
      aria-labelledby={`${formID}-title`}
      onSubmit={saveIdentity}
    >
      <h4 id={`${formID}-title`} className="mail-identity-form-title">
        {identity ? `Edit ${identity.email}` : 'Add an address'}
      </h4>
      <Field
        label="Email address"
        name="email"
        type="email"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={254}
        required={!primary}
        disabled={primary}
        defaultValue={identity?.email ?? ''}
        hint={
          primary
            ? 'The account’s own address. It changes only if you connect the account again.'
            : 'Your mail server must let this account send as this address.'
        }
      />
      <Field
        label="Name (optional)"
        name="display_name"
        autoComplete="off"
        maxLength={128}
        defaultValue={identity?.display_name ?? ''}
        placeholder={ownName}
        hint={ownName ? `Leave it empty to send as ${ownName}.` : undefined}
      />
      <Field
        label="Reply-To (optional)"
        name="reply_to"
        type="email"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={254}
        defaultValue={identity?.reply_to ?? ''}
        hint="Replies to your messages go to this address instead."
      />
      <SelectField
        label="Default for new messages"
        name="new_signature_id"
        value={newSignatureID}
        onChange={(event) => setNewSignatureID(event.target.value)}
        hint={emptyHint}
      >
        <option value="">None</option>
        {signatures.map((sig) => (
          <option key={sig.id} value={sig.id}>
            {sig.name}
          </option>
        ))}
      </SelectField>
      <SelectField
        label="Default for replies & forwards"
        name="reply_signature_id"
        value={replySignatureID}
        onChange={(event) => setReplySignatureID(event.target.value)}
      >
        <option value="">None</option>
        {signatures.map((sig) => (
          <option key={sig.id} value={sig.id}>
            {sig.name}
          </option>
        ))}
      </SelectField>
      <div className="mail-identity-actions">
        <SubmitButton pending={action.pending}>
          {identity ? 'Save changes' : 'Add address'}
        </SubmitButton>
        <button type="button" className="secondary-button" onClick={onDone}>
          Cancel
        </button>
        {identity && !primary && (
          <button
            type="button"
            className="secondary-button mail-identity-remove"
            disabled={removing.pending}
            onClick={() =>
              void removing.run(async () => {
                await deleteIdentity(identity);
                await client.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
                onDone();
              })
            }
          >
            Remove address
          </button>
        )}
      </div>
      <ActionError error={action.error ?? removing.error} />
    </form>
  );
}
