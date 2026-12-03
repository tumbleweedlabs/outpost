import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';

export function Invites({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const instance = useQuery(instanceQuery);
  const canInvite = instance.data?.login_modes?.includes('built_in');
  const queryKey = ['admin', 'invites', userID];
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/admin/invites', { signal, params: { query: { cursor } } })));
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const [invite, setInvite] = useState<components['schemas']['InviteCreatedOutputBody']>();
  const create = useAction();

  return (
    <section className="settings-group" aria-labelledby="invites-title" data-testid="admin-invites">
      <h2 id="invites-title">Invites</h2>
      {instance.isPending && <p role="status">Checking registration policy…</p>}
      <ActionError error={instance.error} />
      {instance.data && !canInvite && <p>Turn on password sign-in under Sign-in &amp; security to create invite links.</p>}
      {canInvite && <form className="account-form" method="post" action="/api/v1/admin/invites" aria-label="Create invitation"
        onSubmit={submit((form, element) => void create.run(async () => {
          setInvite(requireData(await apiClient.POST('/api/v1/admin/invites', {
            body: { email: value(form, 'email').trim() },
          })));
          element.reset();
          await refresh();
        }))}>
        <Field name="email" label="Invitee email" type="email" maxLength={254} required />
        <SubmitButton pending={create.pending} disabled={Boolean(invite)}>Create invite link</SubmitButton>
      </form>}
      {invite && <div className="secret-result" data-testid="invite-link-result">
        <p>Share with {invite.email}. This link works once and expires <DateTime value={invite.expires_at} />.</p>
        <CopyValue label="Invite link" value={invite.url} />
        <button type="button" className="text-button" onClick={() => setInvite(undefined)}>Done</button>
      </div>}
      <ActionError error={create.error} />
      <ul className="account-list">
        {list.items.map((item) => (
          <li key={item.id} className="account-row">
            <div>
              <strong>{item.email}</strong>
              <p className="muted">{item.status} · Expires <DateTime value={item.expires_at} /></p>
            </div>
          </li>
        ))}
      </ul>
      <ListStatus list={list} empty="No invites yet." />
    </section>
  );
}
