import { Link } from '@tanstack/react-router';
import { KeyRound } from 'lucide-react';
import { reconnectHash } from '../settings/mail-reconnect-hash';
import type { MailAccount } from './api';
import './account-reconnect-hint.css';

/**
 * The line under a paused Mail Account in the Mail sidebar. It says sync is
 * paused and links to the account's Reconnect form in Settings → Mail.
 */
export function AccountReconnectHint({ account }: { account: MailAccount }) {
  if (account.state !== 'reauthorization_required') return null;
  return (
    <p
      className="mail-account-reconnect-hint"
      data-testid={`mail-account-reconnect-hint-${account.id}`}
    >
      <KeyRound size={13} aria-hidden="true" />
      <span>Sync paused: sign-in failed.</span>
      <Link
        to="/settings/mail/$accountId"
        params={{ accountId: account.id }}
        hash={reconnectHash(account.id)}
        aria-label={`Reconnect ${account.name}`}
      >
        Reconnect
      </Link>
    </p>
  );
}
