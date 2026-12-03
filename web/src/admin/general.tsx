import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';

type Patch = components['schemas']['GeneralSettingsPatch'];
type Setting = components['schemas']['GeneralSetting'];

const lifetimes = [
  ['session_idle_days', 'Session idle lifetime (days)'],
  ['session_max_days', 'Session maximum lifetime (days)'],
  ['refresh_idle_days', 'Refresh token idle lifetime (days)'],
  ['refresh_max_days', 'Refresh token maximum lifetime (days)'],
] as const;

const readOnlyLabels: Record<string, string> = {
  'server.public_url': 'Public URL',
  'api.docs_enabled': 'API documentation',
  'auth.login_mode': 'Login mode',
};

function lockHint(setting?: Setting) {
  if (setting?.managed_by_config) return 'Managed by config';
  if (setting?.locked) return 'Read only';
  return undefined;
}

export function General({ userID }: { userID: string }) {
  const endpoint = '/api/v1/admin/settings' as const;
  const queryKey = ['admin', 'general', userID];
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });
  const settings = new Map(data.settings?.map((setting) => [setting.key, setting]));
  const name = settings.get('instance.name');
  const sharesEnabled = settings.get('shares.enabled');
  const shareLifetime = settings.get('shares.max_lifetime_hours');
  const imageProxy = settings.get('mail.remote_image_proxy');
  const registration = settings.get('auth.registration_mode');
  const storage = settings.get('storage.local_root');
  const action = useAction();
  const stepUp = useStepUp();
  const [saved, setSaved] = useState(false);
  const editable = [name, sharesEnabled, shareLifetime, imageProxy, registration, storage, ...lifetimes.map(([key]) => settings.get('auth.' + key))]
    .some((setting) => setting && !setting.locked && !setting.managed_by_config);

  return (
    <section className="settings-group" aria-labelledby="general-title" data-testid="admin-general">
      <h2 id="general-title">General settings</h2>
      <form key={data.etag} className="account-form" method="post" aria-labelledby="general-title" onSubmit={submit((form) => {
        setSaved(false);
        const patch: Patch = {};
        const instanceName = value(form, 'instance_name').trim();
        const mode = value(form, 'registration_mode');
        const storageRoot = value(form, 'storage_local_root');
        const sharesChoice = value(form, 'shares_enabled');
        if (form.has('storage_local_root') && storageRoot !== storage?.value) patch.storage_local_root = storageRoot;
        if (form.has('instance_name') && instanceName !== name?.value) patch.instance_name = instanceName;
        if ((sharesChoice === 'enabled' || sharesChoice === 'paused') && (sharesChoice === 'enabled') !== Boolean(sharesEnabled?.value)) {
          patch.shares_enabled = sharesChoice === 'enabled';
        }
        const maxShareHours = Number(value(form, 'shares_max_lifetime_hours'));
        if (form.has('shares_max_lifetime_hours') && maxShareHours !== shareLifetime?.value) {
          patch.shares_max_lifetime_hours = maxShareHours;
        }
        const proxyChoice = value(form, 'mail_remote_image_proxy');
        if ((proxyChoice === 'proxy' || proxyChoice === 'direct') && (proxyChoice === 'proxy') !== Boolean(imageProxy?.value)) {
          patch.mail_remote_image_proxy = proxyChoice === 'proxy';
        }
        if ((mode === 'open' || mode === 'invite_only') && mode !== registration?.value) patch.registration_mode = mode;
        for (const [key] of lifetimes) {
          const days = Number(value(form, key));
          if (form.has(key) && days !== settings.get('auth.' + key)?.value) patch[key] = days;
        }
        if (!Object.keys(patch).length) return;
        void action.run(() => stepUp(async () => {
          const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
          await queryClient.cancelQueries({ queryKey });
          queryClient.setQueryData(queryKey, updated);
          await queryClient.invalidateQueries({ queryKey: instanceQuery.queryKey });
          await queryClient.invalidateQueries({ queryKey: ['capabilities'] });
          await queryClient.invalidateQueries({ queryKey: ['shares'] });
          if (patch.mail_remote_image_proxy !== undefined) {
            // Messages built under the old image setting are fetched again.
            await queryClient.invalidateQueries({ predicate: ({ queryKey: key }) => key[0] === 'mail' && key[2] === 'message-html' });
          }
          setSaved(true);
        }));
      })}>
        {name && <Field label="Instance name" name="instance_name" defaultValue={String(name.value)}
          disabled={Boolean(lockHint(name))} hint={lockHint(name)} maxLength={128} required />}
        {sharesEnabled && <SelectField label="Share Links" name="shares_enabled"
          defaultValue={sharesEnabled.value ? 'enabled' : 'paused'}
          disabled={Boolean(lockHint(sharesEnabled))}
          hint={lockHint(sharesEnabled) ?? 'Pausing blocks new Share Links and makes existing links unavailable until resumed.'}>
          <option value="enabled">Enabled</option>
          <option value="paused">Paused (Instance-wide)</option>
        </SelectField>}
        {shareLifetime && <Field label="Maximum Share Link lifetime (hours)" name="shares_max_lifetime_hours"
          type="number" min={0} step={1} required defaultValue={String(shareLifetime.value)}
          disabled={Boolean(lockHint(shareLifetime))}
          hint={lockHint(shareLifetime) ?? 'Use 0 for no limit. The maximum applies from the time a link is created or edited.'} />}
        {imageProxy && <SelectField label="Remote images in mail" name="mail_remote_image_proxy"
          defaultValue={imageProxy.value ? 'proxy' : 'direct'}
          disabled={Boolean(lockHint(imageProxy))}
          hint={lockHint(imageProxy) ?? 'When someone loads the images in a message, the proxy fetches them for them, so senders never see their IP address or browser. Without it, images come straight from the sender’s servers, with no referrer.'}>
          <option value="proxy">Load through the image proxy</option>
          <option value="direct">Load straight from the sender</option>
        </SelectField>}
        {registration && <SelectField label="Registration" name="registration_mode" defaultValue={String(registration.value)}
          disabled={Boolean(lockHint(registration))} hint={lockHint(registration)}>
          <option value="invite_only">Invite only</option>
          <option value="open">Open registration</option>
        </SelectField>}
        {lifetimes.map(([key, label]) => {
          const setting = settings.get('auth.' + key);
          return setting && <Field key={key} label={label} name={key} type="number" min={1} required
            defaultValue={String(setting.value)} disabled={Boolean(lockHint(setting))} hint={lockHint(setting)} />;
        })}
        {storage && <Field label="Local storage directory" name="storage_local_root" maxLength={4096} defaultValue={String(storage.value)}
          disabled={Boolean(lockHint(storage))}
          hint={lockHint(storage) ?? 'An absolute path. Leave blank to use the Instance data directory. Changes apply after restart.'} />}
        {editable && <SubmitButton pending={action.pending}>Save general settings</SubmitButton>}
        <ActionError error={action.error} />
        {saved && <p role="status">General settings saved.</p>}
      </form>
      <dl className="profile-details">
        {Object.entries(readOnlyLabels).map(([key, label]) => {
          const setting = settings.get(key);
          return setting && <div key={key}>
            <dt>{label}</dt>
            <dd>{typeof setting.value === 'boolean' ? (setting.value ? 'Enabled' : 'Disabled') : String(setting.value)}
              {setting.managed_by_config && <small className="config-lock">Managed by config</small>}
              {key === 'auth.login_mode' && !setting.managed_by_config && <small className="config-lock">Edit under Sign-in &amp; security</small>}
            </dd>
          </div>;
        })}
      </dl>
    </section>
  );
}
