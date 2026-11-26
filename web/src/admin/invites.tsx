import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';

export function Invites({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = ['admin', 'invites', userID];
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/admin/invites', { signal, params: { query: { cursor } } })));
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const [invite, setInvite] = useState<components['schemas']['InviteCreatedOutputBody']>();
  const create = useAction();
  const revoke = useAction();

  return (
    <section className="settings-group" aria-labelledby="invites-title" data-testid="admin-invites">
      <h2 id="invites-title">Invites</h2>
      <form className="account-form" method="post" action="/api/v1/admin/invites" aria-label="Create invitation"
        onSubmit={submit((form, element) => void create.run(async () => {
          setInvite(requireData(await apiClient.POST('/api/v1/admin/invites', {
            body: { email: value(form, 'email').trim() },
          })));
          element.reset();
          await refresh();
        }))}>
        <Field name="email" label="Invitee email" type="email" maxLength={254} required />
        <SubmitButton pending={create.pending} disabled={Boolean(invite)}>Create invite link</SubmitButton>
      </form>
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
            {item.status === 'pending' &&
              <ConfirmButton title="Revoke this invite?" description={'The link for ' + item.email + ' will stop working.'}
                disabled={revoke.pending} confirm={() => void revoke.run(async () => {
                  checkResponse(await apiClient.DELETE('/api/v1/admin/invites/{id}', { params: { path: { id: item.id } } }));
                  if (invite?.id === item.id) setInvite(undefined);
                  await refresh();
                })}>Revoke invite</ConfirmButton>}
          </li>
        ))}
      </ul>
      <ListStatus list={list} empty="No invites yet." />
      <ActionError error={revoke.error} />
    </section>
  );
}
