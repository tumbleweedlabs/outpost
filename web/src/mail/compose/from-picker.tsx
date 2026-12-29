import type { MailAccount } from '../api';
import { cannotSendReason, identityLabel, type MailIdentity } from '../identities';

// The address a message is sent as: an identity, and the account it belongs to.
export interface FromChoice {
  accountID: string;
  identityID: string;
}

const accountOnly = 'account:';

// The identity a message sends as: the one it names, or its account's
// primary identity when it names none. One it names that was removed is
// undefined: the server refuses to send from it, never sends as another.
export function chosenIdentity(
  identities: readonly MailIdentity[] | undefined,
  choice: FromChoice,
) {
  const list = identities ?? [];
  if (choice.identityID)
    return list.find(
      ({ id, account_id }) => id === choice.identityID && account_id === choice.accountID,
    );
  return (
    list.find(({ account_id, is_primary }) => account_id === choice.accountID && is_primary) ??
    list.find(({ account_id }) => account_id === choice.accountID)
  );
}

/**
 * Picks the default sending account ID for a new message:
 * 1. The configured startup account, when it exists and can send.
 * 2. Otherwise, the first account in the user's chosen order that can send.
 * 3. Otherwise, the first account with SMTP (e.g. if every SMTP account is
 *    paused), or '' if no account can send.
 */
export function defaultFromAccountID(
  accounts: readonly MailAccount[] | undefined,
  startupAccountID: string | undefined,
  identities?: readonly MailIdentity[],
): string {
  const list = accounts ?? [];
  const canSend = (account: MailAccount) => {
    if (cannotSendReason(account) !== '') return false;
    if (
      identities &&
      identities.length > 0 &&
      !identities.some((id) => id.account_id === account.id)
    ) {
      return false;
    }
    return true;
  };
  if (startupAccountID) {
    const startup = list.find((account) => account.id === startupAccountID);
    if (startup && canSend(startup)) return startup.id;
  }
  const firstSendable = list.find(canSend);
  if (firstSendable) return firstSendable.id;
  return list.find((account) => account.has_smtp)?.id ?? '';
}

const removedValue = 'removed:';

// The From picker: every identity of every account that sends mail, grouped
// by account. A paused account's identities are listed but cannot be picked,
// and say why. Changing From never touches the rest of the message.
export function FromPicker({
  id,
  accounts,
  identities,
  ownName,
  choice,
  cannotSend,
  missingAccount,
  describedBy,
  onChange,
}: {
  id: string;
  accounts: readonly MailAccount[];
  identities: readonly MailIdentity[] | undefined;
  ownName: string;
  choice: FromChoice;
  // The account the message started from, when it can no longer send.
  cannotSend?: MailAccount;
  missingAccount: boolean;
  describedBy?: string;
  onChange: (next: FromChoice) => void;
}) {
  const senders = accounts.filter((account) => account.has_smtp && account !== cannotSend);
  const groups = senders.map((account) => {
    const own = (identities ?? []).filter(({ account_id }) => account_id === account.id);
    return { account, paused: cannotSendReason(account) !== '', own };
  });
  const usable = groups
    .filter(({ paused }) => !paused)
    .reduce((sum, { own }) => sum + Math.max(own.length, 1), 0);
  const current = chosenIdentity(identities, choice);
  const removed = identities !== undefined && choice.identityID !== '' && current === undefined;
  const value = removed ? removedValue : (current?.id ?? `${accountOnly}${choice.accountID}`);

  if (
    usable <= 1 &&
    !cannotSend &&
    !missingAccount &&
    !removed &&
    groups.every(({ paused }) => !paused)
  ) {
    const account = senders[0];
    return (
      <output id={id} className="compose-from" data-testid="compose-from">
        {current
          ? identityLabel(current, ownName)
          : account
            ? `${account.name} <${account.email}>`
            : 'No account can send mail yet'}
      </output>
    );
  }

  return (
    <select
      id={id}
      className="compose-from"
      data-testid="compose-from"
      value={value}
      aria-describedby={describedBy}
      onChange={(event) => {
        const next = event.target.value;
        if (next.startsWith(accountOnly)) {
          onChange({ accountID: next.slice(accountOnly.length), identityID: '' });
          return;
        }
        const identity = identities?.find((item) => item.id === next);
        if (identity) onChange({ accountID: identity.account_id, identityID: identity.id });
      }}
    >
      {cannotSend && (
        <option
          value={
            current?.account_id === cannotSend.id ? current.id : `${accountOnly}${cannotSend.id}`
          }
          disabled
        >
          {cannotSend.name} &lt;{cannotSend.email}&gt; (cannot send)
        </option>
      )}
      {missingAccount && (
        <option value={value} disabled>
          Original account (unavailable)
        </option>
      )}
      {removed && !missingAccount && (
        <option value={removedValue} disabled>
          Removed address: choose another
        </option>
      )}
      {groups.map(({ account, paused, own }) => (
        <optgroup
          key={account.id}
          label={
            paused ? `${account.name} (paused: reconnect it in Settings → Mail)` : account.name
          }
        >
          {own.length === 0 ? (
            <option value={`${accountOnly}${account.id}`} disabled={paused}>
              {account.name} &lt;{account.email}&gt;
            </option>
          ) : (
            own.map((identity) => (
              <option key={identity.id} value={identity.id} disabled={paused}>
                {identityLabel(identity, ownName)}
              </option>
            ))
          )}
        </optgroup>
      ))}
    </select>
  );
}
