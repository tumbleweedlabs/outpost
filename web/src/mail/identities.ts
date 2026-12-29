import { useQuery } from '@tanstack/react-query';
import type { MailAccount } from './api';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { profileQuery } from '../api/queries';
import { useMailAccounts } from './accounts-query';

// A Sending Identity: one From address a Mail Account sends as, with the
// name, Reply-To and default signatures (for new messages and for replies &
// forwards) that go with it. Every account has a primary identity, its own
// address, which cannot be removed. An empty display name means the User's own.
export type MailIdentity = components['schemas']['MailIdentityResource'];

export const mailIdentitiesKey = (userID: string) => ['mail-identities', userID] as const;

// Every identity of every Mail Account in the Workspace. A new account brings
// its own address with it, so the list reloads when the accounts change.
export function useMailIdentities(userID: string) {
  const accounts = useMailAccounts(userID).data;
  return useQuery({
    queryKey: [...mailIdentitiesKey(userID), accounts?.map((a) => a.id).join(',') ?? ''],
    enabled: accounts !== undefined,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/mail/identities', { signal })).items ?? [],
  });
}

export interface IdentityFields {
  email?: string;
  display_name: string;
  reply_to: string;
  new_signature_id: string;
  reply_signature_id: string;
}

export async function createIdentity(
  accountID: string,
  fields: IdentityFields & { email: string },
): Promise<MailIdentity> {
  return requireData(
    await apiClient.POST('/api/v1/mail/identities', { body: { account_id: accountID, ...fields } }),
  );
}

// updateIdentity carries the version it last saw, so it never overwrites a
// newer save from another window.
export async function updateIdentity(
  identity: MailIdentity,
  fields: IdentityFields,
): Promise<MailIdentity> {
  return requireData(
    await apiClient.PATCH('/api/v1/mail/identities/{id}', {
      params: { path: { id: identity.id }, header: { 'If-Match': identity.etag } },
      body: fields,
    }),
  );
}

export async function deleteIdentity(identity: MailIdentity): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/mail/identities/{id}', {
    params: { path: { id: identity.id }, header: { 'If-Match': identity.etag } },
  });
  if (result.response.status === 404) return;
  checkResponse(result);
}

// What a paused or receive-only account's identities cannot do, or '' when
// the account can send.
export function cannotSendReason(account: MailAccount | undefined): string {
  if (!account) return 'Its account is no longer connected';
  if (!account.has_smtp) return 'Its account only receives mail';
  if (account.state === 'reauthorization_required')
    return 'Its account is paused until you reconnect it';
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
