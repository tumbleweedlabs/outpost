import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';

type Settings = components['schemas']['OIDCSettingsView'];
type Patch = components['schemas']['OIDCSettingsPatch'];

const textFields = [
  ['display_name', 'Provider display name'],
  ['issuer', 'Issuer URL'],
  ['client_id', 'Client ID'],
] as const;

const groupFields = [
  ['allowed_groups', 'Allowed groups'],
  ['admin_groups', 'Admin groups'],
] as const;

const toggles = [
  ['auto_link_email', 'Auto-link accounts by verified email'],
  ['jit_provisioning', 'Create Users on first provider sign-in'],
  ['sync_admin_groups', 'Sync Admin role from provider groups'],
  ['rp_initiated_logout', 'Sign out from the provider when signing out of Outpost'],
] as const;

const lockText = 'Managed by config';

export function OIDC({ userID }: { userID: string }) {
  const endpoint = '/api/v1/admin/settings/oidc' as const;
  const queryKey = ['admin', 'oidc', userID];
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(false);
  const { data } = useSuspenseQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });

  return (
    <OIDCForm key={JSON.stringify(data)} settings={data} saved={saved} clearSaved={() => setSaved(false)} save={async (patch) => {
      const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, updated);
      await queryClient.invalidateQueries({ queryKey: instanceQuery.queryKey });
      setSaved(true);
    }} />
  );
}

function OIDCForm({ settings, saved, clearSaved, save }: {
  settings: Settings; saved: boolean; clearSaved: () => void; save: (patch: Patch) => Promise<void>;
}) {
  const action = useAction();
  const stepUp = useStepUp();
  const [secretMode, setSecretMode] = useState('keep');
  const locked = (key: string) => settings.managed_fields?.includes(key);
  const fields = [...textFields, ...groupFields, ...toggles].map(([key]) => key);
  const editable = [...fields, 'login_mode', 'client_secret'].some((key) => !locked(key));

  return (
    <section className="settings-group" aria-labelledby="oidc-title" data-testid="admin-oidc">
      <h2 id="oidc-title">OpenID Connect</h2>
      <p>Use an external identity provider for Outpost sign-in.</p>
      <CopyValue label="Callback URL" value={settings.redirect_uri} />
      <form className="account-form" method="post" aria-labelledby="oidc-title" onSubmit={submit((form) => {
        clearSaved();
        const patch: Patch = {};
        const mode = value(form, 'login_mode');
        if ((mode === 'built_in' || mode === 'hybrid' || mode === 'oidc_only') && mode !== settings.login_mode) patch.login_mode = mode;
        for (const [key] of textFields) {
          const nextValue = value(form, key).trim();
          if (form.has(key) && nextValue !== settings[key]) patch[key] = nextValue;
        }
        for (const [key] of groupFields) {
          const groups = value(form, key).split('\n').map((group) => group.trim()).filter(Boolean);
          if (form.has(key) && JSON.stringify(groups) !== JSON.stringify(settings[key] ?? [])) patch[key] = groups;
        }
        for (const [key] of toggles) {
          if (!locked(key) && form.has(key) !== settings[key]) patch[key] = form.has(key);
        }
        if (!locked('client_secret')) {
          if (secretMode === 'replace') patch.client_secret = value(form, 'client_secret');
          if (secretMode === 'clear') patch.client_secret = '';
        }
        if (!Object.keys(patch).length) return;
        void action.run(() => stepUp(async () => {
          await save(patch);
          setSecretMode('keep');
        }));
      })}>
        <SelectField label="Login mode" name="login_mode" defaultValue={settings.login_mode}
          disabled={locked('login_mode')} hint={locked('login_mode') ? lockText : undefined}>
          <option value="built_in">Password only</option>
          <option value="hybrid">Password and identity provider</option>
          <option value="oidc_only">Identity provider only</option>
        </SelectField>
        {textFields.map(([key, label]) => <Field key={key} label={label} name={key}
          type={key === 'issuer' ? 'url' : 'text'} defaultValue={settings[key]}
          disabled={locked(key)} hint={locked(key) ? lockText : undefined} />)}
        <SelectField label="Client secret" name="secret_mode" value={secretMode} disabled={locked('client_secret') || action.pending}
          hint={locked('client_secret') ? lockText : (settings.client_secret_set ? 'A client secret is configured.' : 'No client secret is configured.')}
          onChange={(event) => setSecretMode(event.currentTarget.value)}>
          <option value="keep">Keep current value</option>
          <option value="replace">Set a new secret</option>
          <option value="clear">Clear secret</option>
        </SelectField>
        {secretMode === 'replace' && <Field label="New client secret" name="client_secret" type="password" required autoComplete="off" />}
        {groupFields.map(([key, label]) => <label key={key} className="account-field">{label}
          <small>{locked(key) ? lockText : 'One group per line.'}</small>
          <textarea name={key} rows={3} defaultValue={settings[key]?.join('\n')} disabled={locked(key)} spellCheck={false} />
        </label>)}
        {toggles.map(([key, label]) => <label key={key} className="check-field">
          <input type="checkbox" name={key} defaultChecked={settings[key]} disabled={locked(key)} />
          <span>{label}{locked(key) && <small className="config-lock">{lockText}</small>}</span>
        </label>)}
        {editable && <SubmitButton pending={action.pending}>Save OIDC settings</SubmitButton>}
        <ActionError error={action.error} />
        {saved && <p role="status">OIDC settings saved.</p>}
      </form>
    </section>
  );
}
