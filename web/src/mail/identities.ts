import { useQuery } from '@tanstack/react-query';
import type { MailAccount } from './api';
import { profileQuery } from '../api/queries';
import { useMailAccounts } from '../settings/mail';

// A Sending Identity: one From address a Mail Account sends as, with the
// name, Reply-To and signature that go with it. Every account has a primary
// identity, its own address, which cannot be removed.
export interface MailIdentity {
  id: string;
  account_id: string;
  email: string;
  // Empty means the User's own display name.
  display_name: string;
  reply_to: string;
  signature_html: string;
  signature_text: string;
  // Adds the signature to replies and forwards too, not only new messages.
  signature_on_replies: boolean;
  is_primary: boolean;
  etag: string;
}

export const mailIdentitiesKey = (userID: string) => ['mail-identities', userID] as const;

// Placeholder identities until the server stores them: each account's own
// address, plus one example alias on the first account.
function placeholderIdentities(accounts: readonly MailAccount[]): MailIdentity[] {
  const list: MailIdentity[] = accounts.map((account) => ({
    id: `placeholder-${account.id}`,
    account_id: account.id,
    email: account.email,
    display_name: '',
    reply_to: '',
    signature_html: '',
    signature_text: '',
    signature_on_replies: true,
    is_primary: true,
    etag: '',
  }));
  const first = accounts[0];
  if (first) {
    const domain = first.email.split('@')[1] ?? 'example.com';
    list.push({
      id: `placeholder-alias-${first.id}`,
      account_id: first.id,
      email: `hello@${domain}`,
      display_name: 'Hello team',
      reply_to: `support@${domain}`,
      signature_html: '<p>Thanks,<br>The team</p>',
      signature_text: 'Thanks,\nThe team',
      signature_on_replies: false,
      is_primary: false,
      etag: '',
    });
  }
  return list;
}

// Every identity of every Mail Account in the Workspace.
export function useMailIdentities(userID: string) {
  const accounts = useMailAccounts(userID).data;
  return useQuery({
    queryKey: [...mailIdentitiesKey(userID), accounts?.map((a) => a.id).join(',') ?? ''],
    enabled: accounts !== undefined,
    queryFn: async () => placeholderIdentities(accounts ?? []),
  });
}

// What a paused or receive-only account's identities cannot do, or '' when
// the account can send.
export function cannotSendReason(account: MailAccount | undefined): string {
  if (!account) return 'Its account is no longer connected';
  if (!account.has_smtp) return 'Its account only receives mail';
  if (account.state === 'reauthorization_required') return 'Its account is paused until you reconnect it';
  return '';
}

// The From line an identity sends with.
export function identityLabel(identity: MailIdentity, fallbackName: string) {
  const name = identity.display_name || fallbackName;
  return name ? `${name} <${identity.email}>` : identity.email;
}

// The name a message goes out with when its identity has none: the User's own.
export function useOwnName() {
  const profile = useQuery(profileQuery).data;
  return profile?.display_name || profile?.username || '';
}
