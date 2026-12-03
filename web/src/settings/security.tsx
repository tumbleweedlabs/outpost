import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { endSession, instanceQuery, profileQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, PasswordField, submit, SubmitButton, useAction, value, VerificationField } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';
import { followProvider, useStepUp } from '../account/step-up';
import { AppPasswords } from './app-passwords';

type Profile = components['schemas']['UserProfileResponse'];

export function Security({ user }: { user: Profile }) {
  return <>
    <PasswordSettings userID={user.id} />
    <TOTPSettings enabled={user.totp_enabled} />
    <OIDCSettings userID={user.id} />
    <Sessions userID={user.id} />
    <AppPasswords userID={user.id} />
  </>;
}

function PasswordSettings({ userID }: { userID: string }) {
  const action = useAction();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(false);

  return (
    <section id="change-password" className="settings-group" aria-labelledby="password-title">
      <h2 id="password-title">Password</h2>
      <form method="post" action="/api/v1/me/security/password" className="account-form" aria-labelledby="password-title"
        data-testid="change-password-form" onSubmit={submit((form, element) => {
          setSaved(false);
          void action.run(() => stepUp(async () => {
            checkResponse(await apiClient.POST('/api/v1/me/security/password', {
              body: {
                current_password: value(form, 'current_password'),
                new_password: value(form, 'new_password'),
                revoke_other_sessions: form.has('revoke_other_sessions'),
              },
            }));
            element.reset();
            setSaved(true);
            await queryClient.invalidateQueries({ queryKey: ['settings', 'sessions', userID] });
          }));
        })}>
        <PasswordField label="Current password" name="current_password" required={false}
          hint="Enter your current Outpost password if you have one." />
        <PasswordField label="New password" name="new_password" fresh />
        <label className="check-field"><input type="checkbox" name="revoke_other_sessions" defaultChecked /> Sign out other sessions</label>
        <SubmitButton pending={action.pending}>Change password</SubmitButton>
        <ActionError error={action.error} />
        {saved && <p role="status">Password changed.</p>}
      </form>
    </section>
  );
}

function TOTPSettings({ enabled }: { enabled: boolean }) {
  const [enrollment, setEnrollment] = useState<components['schemas']['TotpEnrollResponseBody']>();
  const [codes, setCodes] = useState<string[]>();
  const queryClient = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const refreshProfile = () => queryClient.invalidateQueries({ queryKey: profileQuery.queryKey });

  return (
    <section id="two-factor" className="settings-group" aria-labelledby="totp-title" data-testid="totp-settings">
      <h2 id="totp-title">Two-factor authentication</h2>
      <p>{enabled ? 'Your authenticator is enabled.' : 'Add an authenticator app to protect password sign-in.'}</p>
      {enabled ? <div className="account-actions">
        <ConfirmButton title="Regenerate recovery codes?" description="Your previous recovery codes will stop working."
          disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
            const result = requireData(await apiClient.POST('/api/v1/me/security/totp/recovery-codes/regenerate'));
            setCodes(result.recovery_codes ?? []);
          }))}>Regenerate recovery codes</ConfirmButton>
        <ConfirmButton title="Disable two-factor authentication?" description="Your authenticator and recovery codes will stop working."
          disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
            checkResponse(await apiClient.DELETE('/api/v1/me/security/totp'));
            setCodes(undefined);
            await refreshProfile();
          }))}>Disable authenticator</ConfirmButton>
      </div> : enrollment ? <>
        <p>Add this setup key to your authenticator as a time-based account, then enter its current code.</p>
        <CopyValue label="Authenticator setup key" value={enrollment.secret} />
        <form method="post" action="/api/v1/me/security/totp/confirm" className="account-form" aria-label="Confirm authenticator"
          data-testid="totp-confirm-form" onSubmit={submit((form) => void action.run(() => stepUp(async () => {
            const result = requireData(await apiClient.POST('/api/v1/me/security/totp/confirm', {
              body: { code: value(form, 'totp_code') },
            }));
            setEnrollment(undefined);
            setCodes(result.recovery_codes ?? []);
            await refreshProfile();
          })))}>
          <VerificationField />
          <SubmitButton pending={action.pending}>Enable authenticator</SubmitButton>
          <button type="button" className="text-button" disabled={action.pending}
            onClick={() => { setEnrollment(undefined); action.clearError(); }}>Cancel setup</button>
        </form>
      </> : <button type="button" className="secondary-button" disabled={action.pending}
        onClick={() => void action.run(() => stepUp(async () => {
          setEnrollment(requireData(await apiClient.POST('/api/v1/me/security/totp/enroll')));
        }))}>Set up authenticator</button>}
      {codes?.length ? <div className="secret-result" data-testid="recovery-codes">
        <p>Save these codes somewhere private. Each works once and is shown here only now.</p>
        <CopyValue label="Recovery codes" value={codes.join('\n')} multiline />
        <button type="button" className="text-button" onClick={() => setCodes(undefined)}>Done</button>
      </div> : null}
      <ActionError error={action.error} />
    </section>
  );
}

function OIDCSettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = ['settings', 'oidc-identities', userID];
  const { data: instance } = useQuery(instanceQuery);
  const identities = useQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/oidc', { signal })),
  });
  const action = useAction();
  const stepUp = useStepUp();
  const providerName = instance?.oidc.display_name || 'identity provider';

  return (
    <section className="settings-group" aria-labelledby="identity-title" data-testid="identity-settings">
      <h2 id="identity-title">Linked identities</h2>
      {identities.isPending && <p role="status">Loading identities…</p>}
      <ActionError error={identities.error} />
      {identities.data && !identities.data.items?.length && <p className="muted">No identity is linked.</p>}
      {identities.data?.items?.length ? <ul className="account-list">
        {identities.data.items.map((identity) => (
          <li key={identity.issuer + '/' + identity.subject} className="account-row">
            <div><strong>{identity.issuer}</strong><p className="muted">{identity.subject}</p></div>
            <ConfirmButton title="Unlink this identity?" description="This identity will lose access to your Outpost account."
              disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
                checkResponse(await apiClient.DELETE('/api/v1/me/oidc', { params: { query: { issuer: identity.issuer } } }));
                await queryClient.invalidateQueries({ queryKey });
              }))}>Unlink</ConfirmButton>
          </li>
        ))}
      </ul> : null}
      {instance?.oidc.available && <button type="button" className="secondary-button" disabled={action.pending}
        onClick={() => void action.run(() => stepUp(async () => {
          const result = requireData(await apiClient.POST('/api/v1/me/oidc/link', {
            params: { query: { next: '/settings/security' } },
          }));
          followProvider(result.authorization_url);
        }))}>Link {providerName}</button>}
      <ActionError error={action.error} />
    </section>
  );
}

function Sessions({ userID }: { userID: string }) {
  const queryKey = ['settings', 'sessions', userID];
  const queryClient = useQueryClient();
  const action = useAction();
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/sessions', { signal, params: { query: { cursor } } })));

  return (
    <section id="sessions" className="settings-group" aria-labelledby="sessions-title" data-testid="session-settings">
      <h2 id="sessions-title">Active sessions</h2>
      <ul className="account-list">
        {list.items.map((session) => (
          <li className="account-row" key={session.id}>
            <div>
              <strong>{session.current ? 'This session' : session.user_agent || 'Other session'}</strong>
              {session.current && session.user_agent && <p className="muted">{session.user_agent}</p>}
              <p className="muted">Last active <DateTime value={session.last_seen_at} />{session.client_ip && ' · ' + session.client_ip}</p>
            </div>
            <ConfirmButton title={session.current ? 'Sign out this session?' : 'Revoke this session?'}
              description="This session will need to sign in again." disabled={action.pending}
              confirm={() => void action.run(async () => {
                checkResponse(await apiClient.DELETE('/api/v1/me/sessions/{id}', { params: { path: { id: session.id } } }));
                if (session.current) await endSession(queryClient, userID);
                else await queryClient.invalidateQueries({ queryKey });
              })}>{session.current ? 'Sign out' : 'Revoke'}</ConfirmButton>
          </li>
        ))}
      </ul>
      <ListStatus list={list} empty="No active sessions." />
      <ActionError error={action.error} />
    </section>
  );
}
