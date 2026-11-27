import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

type Settings = components['schemas']['StorageSettingsView'];
type Patch = components['schemas']['StorageSettingsPatch'];

const lockText = 'Managed by config';

export function StorageSettings({ userID }: { userID: string }) {
  const endpoint = '/api/v1/admin/settings/storage' as const;
  const queryKey = ['admin', 'storage', userID];
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(false);
  const { data } = useSuspenseQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });

  return (
    <StorageForm
      key={JSON.stringify(data)}
      settings={data}
      saved={saved}
      clearSaved={() => setSaved(false)}
      save={async (patch) => {
        const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, updated);
        await queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] });
        await queryClient.invalidateQueries({ queryKey: ['admin', 'workspace-storage'] });
        setSaved(true);
      }}
    />
  );
}

function StorageForm({ settings, saved, clearSaved, save }: {
  settings: Settings;
  saved: boolean;
  clearSaved: () => void;
  save: (patch: Patch) => Promise<void>;
}) {
  const action = useAction();
  const stepUp = useStepUp();
  const [backend, setBackend] = useState<'local' | 's3'>(settings.backend);
  const [accessKeyMode, setAccessKeyMode] = useState<'keep' | 'replace' | 'clear'>(
    settings.access_key_id_set ? 'keep' : 'replace',
  );
  const [secretKeyMode, setSecretKeyMode] = useState<'keep' | 'replace' | 'clear'>(
    settings.secret_access_key_set ? 'keep' : 'replace',
  );
  const locked = (key: string) => Boolean(settings.managed_fields?.includes(key));
  const editable = [
    'backend', 'local_root', 'endpoint', 'region', 'bucket', 'prefix',
    'path_style', 'access_key_id', 'secret_access_key',
  ].some((key) => !locked(key));

  return (
    <section className="settings-group" aria-labelledby="storage-title" data-testid="admin-storage">
      <h2 id="storage-title">Storage</h2>
      <p>Configure the Instance default Storage Backend for Drive. S3-compatible storage is read-only.</p>
      <form
        className="account-form"
        method="post"
        action="/api/v1/admin/settings/storage"
        aria-labelledby="storage-title"
        onSubmit={submit((form) => {
          clearSaved();
          const patch: Patch = {};
          if (!locked('backend') && backend !== settings.backend) {
            patch.backend = backend;
          }
          const localRoot = value(form, 'local_root');
          if (!locked('local_root') && form.has('local_root') && localRoot !== settings.local_root) {
            patch.local_root = localRoot;
          }
          if (backend === 's3') {
            const nextEndpoint = value(form, 'endpoint').trim();
            if (!locked('endpoint') && form.has('endpoint') && nextEndpoint !== settings.endpoint) {
              patch.endpoint = nextEndpoint;
            }
            const nextRegion = value(form, 'region').trim();
            if (!locked('region') && form.has('region') && nextRegion !== settings.region) {
              patch.region = nextRegion;
            }
            const nextBucket = value(form, 'bucket').trim();
            if (!locked('bucket') && form.has('bucket') && nextBucket !== settings.bucket) {
              patch.bucket = nextBucket;
            }
            const nextPrefix = value(form, 'prefix').trim();
            if (!locked('prefix') && form.has('prefix') && nextPrefix !== settings.prefix) {
              patch.prefix = nextPrefix;
            }
            if (!locked('path_style') && form.has('path_style') !== settings.path_style) {
              patch.path_style = form.has('path_style');
            }
            if (!locked('access_key_id')) {
              if (accessKeyMode === 'replace') {
                const nextKey = value(form, 'access_key_id').trim();
                if (nextKey) patch.access_key_id = nextKey;
              } else if (accessKeyMode === 'clear') {
                patch.access_key_id = '';
              }
            }
            if (!locked('secret_access_key')) {
              if (secretKeyMode === 'replace') {
                const nextSecret = value(form, 'secret_access_key');
                if (nextSecret) patch.secret_access_key = nextSecret;
              } else if (secretKeyMode === 'clear') {
                patch.secret_access_key = '';
              }
            }
          }
          if (!Object.keys(patch).length) return;
          void action.run(() => stepUp(async () => {
            await save(patch);
          }));
        })}
      >
        <fieldset className="storage-fieldset" disabled={locked('backend') || action.pending}>
          <legend>Instance default backend</legend>
          {locked('backend') && <small className="config-lock">{lockText}</small>}
          <label className="check-field">
            <input
              type="radio"
              name="backend"
              value="local"
              checked={backend === 'local'}
              onChange={() => { setBackend('local'); action.clearError(); clearSaved(); }}
            />
            <span>Local directory</span>
          </label>
          <label className="check-field">
            <input
              type="radio"
              name="backend"
              value="s3"
              checked={backend === 's3'}
              onChange={() => { setBackend('s3'); action.clearError(); clearSaved(); }}
            />
            <span>S3-compatible storage (read-only)</span>
          </label>
        </fieldset>

        {backend === 'local' && (
          <Field
            label="Local storage directory"
            name="local_root"
            maxLength={4096}
            defaultValue={settings.local_root}
            disabled={locked('local_root') || action.pending}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={() => { action.clearError(); clearSaved(); }}
            hint={locked('local_root') ? lockText : 'An absolute path. Leave blank to use the Instance data directory.'}
          />
        )}

        {backend === 's3' && (
          <fieldset className="storage-fieldset">
            <legend>S3-compatible bucket</legend>
            <Field
              label="Endpoint URL"
              name="endpoint"
              type="url"
              defaultValue={settings.endpoint}
              disabled={locked('endpoint') || action.pending}
              required={!locked('endpoint')}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
              hint={locked('endpoint') ? lockText : 'HTTP or HTTPS endpoint, such as https://s3.example.com.'}
            />
            <Field
              label="Region"
              name="region"
              defaultValue={settings.region}
              disabled={locked('region') || action.pending}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
              hint={locked('region') ? lockText : 'Defaults to us-east-1 if left blank.'}
            />
            <Field
              label="Bucket"
              name="bucket"
              defaultValue={settings.bucket}
              disabled={locked('bucket') || action.pending}
              required={!locked('bucket')}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
              hint={locked('bucket') ? lockText : undefined}
            />
            <Field
              label="Prefix (optional)"
              name="prefix"
              defaultValue={settings.prefix}
              disabled={locked('prefix') || action.pending}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
              hint={locked('prefix') ? lockText : 'Users are mapped beneath <prefix>/users/<storage-slug>/.'}
            />
            <label className="check-field">
              <input
                type="checkbox"
                name="path_style"
                defaultChecked={settings.path_style}
                disabled={locked('path_style') || action.pending}
                onChange={() => { action.clearError(); clearSaved(); }}
              />
              <span>
                Use path-style bucket URLs
                {locked('path_style') && <small className="config-lock">{lockText}</small>}
              </span>
            </label>

            <SelectField
              label="Access key ID"
              name="access_key_id_mode"
              value={accessKeyMode}
              disabled={locked('access_key_id') || action.pending}
              hint={locked('access_key_id')
                ? lockText
                : (settings.access_key_id_set ? 'An access key ID is configured.' : 'No access key ID is configured.')}
              onChange={(event) => {
                setAccessKeyMode(event.currentTarget.value as 'keep' | 'replace' | 'clear');
                action.clearError();
                clearSaved();
              }}
            >
              {settings.access_key_id_set && <option value="keep">Keep current value</option>}
              <option value="replace">Set a new access key ID</option>
              {settings.access_key_id_set && <option value="clear">Clear access key ID</option>}
            </SelectField>
            {!locked('access_key_id') && accessKeyMode === 'replace' && (
              <Field
                label="New access key ID"
                name="access_key_id"
                required={!settings.access_key_id_set}
                disabled={action.pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={() => { action.clearError(); clearSaved(); }}
              />
            )}

            <SelectField
              label="Secret access key"
              name="secret_access_key_mode"
              value={secretKeyMode}
              disabled={locked('secret_access_key') || action.pending}
              hint={locked('secret_access_key')
                ? lockText
                : (settings.secret_access_key_set ? 'A secret access key is configured.' : 'No secret access key is configured.')}
              onChange={(event) => {
                setSecretKeyMode(event.currentTarget.value as 'keep' | 'replace' | 'clear');
                action.clearError();
                clearSaved();
              }}
            >
              {settings.secret_access_key_set && <option value="keep">Keep current value</option>}
              <option value="replace">Set a new secret access key</option>
              {settings.secret_access_key_set && <option value="clear">Clear secret access key</option>}
            </SelectField>
            {!locked('secret_access_key') && secretKeyMode === 'replace' && (
              <Field
                label="New secret access key"
                name="secret_access_key"
                type="password"
                required={!settings.secret_access_key_set}
                disabled={action.pending}
                autoComplete="off"
                onChange={() => { action.clearError(); clearSaved(); }}
              />
            )}
          </fieldset>
        )}

        <p className="muted">Changes to Instance default storage apply after restarting Outpost.</p>
        {editable && <SubmitButton pending={action.pending}>Save storage settings</SubmitButton>}
        <ActionError error={action.error} />
        {saved && <p role="status">Storage settings saved. Restart Outpost to apply changes.</p>}
      </form>
    </section>
  );
}
