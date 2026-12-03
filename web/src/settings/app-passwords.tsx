import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';

type AppPassword = components['schemas']['AppPasswordRepresentation'];

export function AppPasswords({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = ['settings', 'app-passwords', userID];
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/app-passwords', { signal, params: { query: { cursor } } })));
  const setup = useQuery({
    queryKey: ['settings', 'dav-setup', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/dav', { signal })),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const [secret, setSecret] = useState<string>();
  const action = useAction();
  const stepUp = useStepUp();

  return (
    <section id="app-passwords" className="settings-group" aria-labelledby="app-passwords-title" data-testid="app-password-settings">
      <h2 id="app-passwords-title">App Passwords</h2>
      <p>Use an App Password as the password in your CalDAV or CardDAV client.</p>
      {setup.isPending && <p role="status">Loading DAV setup…</p>}
      {setup.data && <>
        <CopyValue label="DAV server URL" value={setup.data.server_url} />
        <CopyValue label="DAV username" value={setup.data.username} />
      </>}
      <ActionError error={setup.error} />
      <form method="post" action="/api/v1/me/app-passwords" className="account-form" aria-label="Create App Password"
        onSubmit={submit((form, element) => {
          const access = value(form, 'access') === 'read_only' ? 'read_only' : 'read_write';
          void action.run(() => stepUp(async () => {
            const created = requireData(await apiClient.POST('/api/v1/me/app-passwords', {
              body: { label: value(form, 'label').trim(), access },
            }));
            setSecret(created.password);
            element.reset();
            await refresh();
          }));
        })}>
        <Field name="label" label="Label" placeholder="e.g. Calendar on my laptop" maxLength={128} required />
        <SelectField label="Access" name="access">
          <option value="read_write">Read and write</option>
          <option value="read_only">Read only</option>
        </SelectField>
        <SubmitButton pending={action.pending} disabled={Boolean(secret)}>Create App Password</SubmitButton>
      </form>
      {secret && <div className="secret-result" data-testid="app-password-result">
        <p>Copy this password before closing. It is shown only once.</p>
        <CopyValue label="New App Password" value={secret} />
        <button type="button" className="text-button" onClick={() => setSecret(undefined)}>Done</button>
      </div>}
      <ActionError error={action.error} />
      <ul className="account-list">
        {list.items.map((password) => <AppPasswordRow key={password.id} password={password} refresh={refresh} />)}
      </ul>
      <ListStatus list={list} empty="No App Passwords." />
    </section>
  );
}

function AppPasswordRow({ password, refresh }: { password: AppPassword; refresh: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const endpoint = '/api/v1/me/app-passwords/{id}' as const;
  const path = { id: password.id };

  return (
    <li className="account-list-item" data-testid="app-password-row">
      <div className="account-row">
        <div>
          <strong>{password.label}</strong>
          <p className="muted">{password.access === 'read_only' ? 'Read only' : 'Read and write'} · {password.last_used_at
            ? <>Last used <DateTime value={password.last_used_at} /></> : 'Never used'}</p>
        </div>
        <div className="account-actions">
          <button type="button" className="secondary-button" disabled={action.pending}
            onClick={() => { setEditing(!editing); action.clearError(); }}>{editing ? 'Cancel rename' : 'Rename'}</button>
          <ConfirmButton title="Revoke this App Password?" description={password.label + ' will lose access immediately.'}
            disabled={action.pending} confirm={() => void action.run(async () => {
              checkResponse(await apiClient.DELETE(endpoint, { params: { path } }));
              await refresh();
            })}>Revoke</ConfirmButton>
        </div>
      </div>
      {editing && <form method="post" className="account-form" aria-label={'Rename ' + password.label}
        onSubmit={submit((form) => void action.run(async () => {
          checkResponse(await apiClient.PATCH(endpoint, { params: { path }, body: { label: value(form, 'label').trim() } }));
          setEditing(false);
          await refresh();
        }))}>
        <Field label="New label" name="label" defaultValue={password.label} maxLength={128} required />
        <SubmitButton pending={action.pending}>Save label</SubmitButton>
      </form>}
      <ActionError error={action.error} />
    </li>
  );
}
