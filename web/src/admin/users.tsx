import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { AccountFields, ActionError, Field, newAccount, submit, SubmitButton, useAction, value } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { Dialog } from '../components/ui/dialog';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { UserStorageUsageDialog } from './storage-usage';
import { WorkspaceStorageDialog } from './workspace-storage';

type User = components['schemas']['AdminUserRepresentation'];
type UserPatch = components['schemas']['AdminUserPatch'];
type ResetLink = components['schemas']['ResetLink'];

export function Users({ userID }: { userID: string }) {
  const [search, setSearch] = useState('');
  const queryClient = useQueryClient();
  const usersKey = ['admin', 'users', userID];
  const list = useCursorList([...usersKey, search], async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/admin/users', { signal, params: { query: { cursor, search: search || undefined } } })));
  const refresh = () => queryClient.invalidateQueries({ queryKey: usersKey });
  const [created, setCreated] = useState<string>();
  const create = useAction();
  const stepUp = useStepUp();

  return (
    <>
      <section className="settings-group" aria-labelledby="users-title" data-testid="admin-users">
        <h2 id="users-title">Users</h2>
        <search aria-label="Find Users">
          <form className="account-actions" method="get"
            onSubmit={submit((form) => setSearch(value(form, 'search').trim()))}>
            <Field label="Find by name or email" name="search" type="search" />
            <SubmitButton pending={false}>Search</SubmitButton>
          </form>
        </search>
        <ul className="account-list">
          {list.items.map((user) => <UserRow key={user.id} user={user} currentUserID={userID} refresh={refresh} />)}
        </ul>
        <ListStatus list={list} empty="No matching Users." />
      </section>
      <section className="settings-group" aria-labelledby="create-user-title">
        <h2 id="create-user-title">Create a User</h2>
        <form className="account-form" method="post" action="/api/v1/admin/users" aria-labelledby="create-user-title"
          data-testid="create-user-form" onSubmit={submit((form, element) => {
            setCreated(undefined);
            void create.run(() => stepUp(async () => {
              const account = newAccount(form, 'admin_');
              const user = requireData(await apiClient.POST('/api/v1/admin/users', {
                body: { ...account, email: account.email ?? '' },
              }));
              element.reset();
              setCreated(user.email + ' was created.');
              await refresh();
            }));
          })}>
          <AccountFields prefix="admin_" />
          <SubmitButton pending={create.pending}>Create User</SubmitButton>
          <ActionError error={create.error} />
          {created && <p role="status">{created}</p>}
        </form>
      </section>
    </>
  );
}

function UserRow({ user, currentUserID, refresh }: { user: User; currentUserID: string; refresh: () => Promise<void> }) {
  const action = useAction();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [reset, setReset] = useState<ResetLink>();
  const [storageOpen, setStorageOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const path = { id: user.id };
  const endpoint = '/api/v1/admin/users/{id}' as const;
  const active = user.status === 'active';
  const isSelf = currentUserID === user.id;
  const label = user.display_name || user.username;

  function update(body: UserPatch) {
    void action.run(() => stepUp(async () => {
      checkResponse(await apiClient.PATCH(endpoint, { params: { path }, body }));
      if (isSelf) await queryClient.invalidateQueries({ queryKey: profileQuery.queryKey });
      await refresh();
    }));
  }

  return (
    <li className="account-list-item user-row" data-testid="admin-user-row">
      <div className="account-row">
        <div>
          <strong>{label}</strong>{isSelf && <span className="muted"> (you)</span>}
          <p className="muted">{user.email} · {user.is_admin ? 'Admin' : 'User'} · {active ? 'Active' : 'Suspended'}</p>
        </div>
      </div>
      <div className="account-actions">
        <button type="button" className="secondary-button" onClick={() => setStorageOpen(true)}>Workspace storage</button>
        <button type="button" className="secondary-button" onClick={() => setUsageOpen(true)}>Storage usage</button>
        <ConfirmButton title="Revoke all Share Links?"
          description={`All current Share Links owned by ${label} will stop working permanently.`}
          disabled={action.pending} confirm={() => {
            setNotice('');
            void action.run(() => stepUp(async () => {
              checkResponse(await apiClient.POST('/api/v1/admin/users/{id}/share-links/revoke', { params: { path } }));
              if (isSelf) await queryClient.invalidateQueries({ queryKey: ['shares', currentUserID] });
              setNotice('Share Links revoked.');
            }));
          }}>Revoke all Share Links</ConfirmButton>
        <ConfirmButton title={user.is_admin ? 'Revoke Admin access?' : 'Grant Admin access?'}
          description={user.is_admin ? label + ' will lose access to Instance administration.' : label + ' will gain access to Instance administration.'}
          disabled={action.pending} confirm={() => update({ is_admin: !user.is_admin })}>
          {user.is_admin ? 'Revoke Admin' : 'Grant Admin'}
        </ConfirmButton>
        <ConfirmButton title={active ? 'Suspend this User?' : 'Unsuspend this User?'}
          description={active ? label + ' will be signed out and their credentials will be revoked.' : label + ' will be able to sign in again.'}
          disabled={action.pending} confirm={() => update({ status: active ? 'suspended' : 'active' })}>
          {active ? 'Suspend' : 'Unsuspend'}
        </ConfirmButton>
        <ConfirmButton title="Delete this User?" description={label + ' and their workspace data will be permanently deleted.'}
          disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
            checkResponse(await apiClient.DELETE(endpoint, { params: { path } }));
            if (isSelf) await queryClient.invalidateQueries({ queryKey: profileQuery.queryKey });
            await refresh();
          }))}>Delete</ConfirmButton>
        {active && (['password', 'totp'] as const).map((kind) => (
          <button key={kind} type="button" className="secondary-button" disabled={action.pending}
            onClick={() => void action.run(() => stepUp(async () => {
              setReset(requireData(await apiClient.POST('/api/v1/admin/users/{id}/reset-links', {
                params: { path }, body: { kind },
              })));
            }))}>{kind === 'password' ? 'Password reset link' : 'TOTP reset link'}</button>
        ))}
      </div>
      {usageOpen && <UserStorageUsageDialog adminID={currentUserID} userID={user.id} label={label} close={() => setUsageOpen(false)} />}
      {storageOpen && <WorkspaceStorageDialog userID={user.id} label={label} close={() => setStorageOpen(false)} />}
      {reset && <Dialog variant="account" title={reset.kind === 'password' ? 'Password reset link' : 'TOTP reset link'}
        testID="reset-link-result" close={() => setReset(undefined)}>
        <p>Share with {label}. This link works once and expires <DateTime value={reset.expires_at} />.</p>
        <CopyValue label="Reset link" value={reset.url} />
        <button type="button" className="secondary-button" onClick={() => setReset(undefined)}>Done</button>
      </Dialog>}
      <ActionError error={action.error} />
      <p role="status" className={notice ? undefined : 'sr-only'}>{notice}</p>
    </li>
  );
}
