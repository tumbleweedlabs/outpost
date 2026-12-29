import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Field, SecretField } from '../account/controls';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import {
  EditButton,
  EditSettingDialog,
  SettingRow,
  SettingRows,
  secretState,
} from './setting-rows';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import '../settings/settings.css';

type Settings = components['schemas']['StorageSettingsView'];
type Patch = components['schemas']['StorageSettingsPatch'];

const lockText = 'Managed by config';

export function StorageSettings({ userID }: { userID: string }) {
  const endpoint = '/api/v1/admin/settings/storage' as const;
  const queryKey = ['admin', 'storage', userID];
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const [editing, setEditing] = useState(false);
  const { data: settings } = useSuspenseQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });
  const locked = (key: string) => Boolean(settings.managed_fields?.includes(key));
  const allLocked = fields.every(locked);

  return (
    <>
      <SettingRows
        title="Where files are stored"
        testID="admin-storage"
        description="New files in Drive go here."
      >
        <SettingRow
          label="Storage"
          testID="storage-backend-row"
          value={settings.backend === 's3' ? 'S3-compatible storage' : 'Local directory'}
          restart={settings.restart_required}
          managed={allLocked}
          action={<EditButton label="Storage location" onClick={() => setEditing(true)} />}
        />
        {settings.backend === 'local' ? (
          <SettingRow
            label="Directory"
            value={settings.local_root || 'The data directory (default)'}
            managed={locked('local_root')}
          />
        ) : (
          <>
            <SettingRow
              label="Bucket"
              value={settings.bucket + (settings.prefix ? '/' + settings.prefix : '')}
              managed={locked('bucket')}
              hint={settings.endpoint + (settings.region ? ' · ' + settings.region : '')}
            />
            <SettingRow
              label="Access key"
              value={
                secretState(settings.access_key_id_set) +
                ' · Secret key ' +
                secretState(settings.secret_access_key_set).toLowerCase()
              }
            />
          </>
        )}
      </SettingRows>
      {editing && (
        <StorageDialog
          settings={settings}
          locked={locked}
          close={() => setEditing(false)}
          save={(patch) =>
            stepUp(async () => {
              const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
              await queryClient.cancelQueries({ queryKey });
              queryClient.setQueryData(queryKey, updated);
              await queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] });
              await queryClient.invalidateQueries({ queryKey: ['admin', 'workspace-storage'] });
            })
          }
        />
      )}
    </>
  );
}

const fields = [
  'backend',
  'local_root',
  'endpoint',
  'region',
  'bucket',
  'prefix',
  'path_style',
  'access_key_id',
  'secret_access_key',
];
const text = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
} as const;

function StorageDialog({
  settings,
  locked,
  close,
  save,
}: {
  settings: Settings;
  locked: (key: string) => boolean;
  close: () => void;
  save: (patch: Patch) => Promise<void>;
}) {
  const [backend, setBackend] = useState<'local' | 's3'>(settings.backend);
  const [changeAccessKey, setChangeAccessKey] = useState(!settings.access_key_id_set);
  const [changeSecret, setChangeSecret] = useState(!settings.secret_access_key_set);
  const [pending, setPending] = useState<Patch>();
  const switching = backend !== settings.backend;

  function build(form: FormData): Patch {
    const patch: Patch = {};
    const changed = (key: keyof Patch & string, next: string, current: string) => {
      if (!locked(key) && form.has(key) && next !== current)
        (patch as Record<string, unknown>)[key] = next;
    };
    if (!locked('backend') && switching) patch.backend = backend;
    if (backend === 'local')
      changed('local_root', String(form.get('local_root') ?? ''), settings.local_root);
    if (backend === 's3') {
      changed('endpoint', String(form.get('endpoint') ?? '').trim(), settings.endpoint);
      changed('region', String(form.get('region') ?? '').trim(), settings.region);
      changed('bucket', String(form.get('bucket') ?? '').trim(), settings.bucket);
      changed('prefix', String(form.get('prefix') ?? '').trim(), settings.prefix);
      if (!locked('path_style') && form.has('path_style') !== settings.path_style)
        patch.path_style = form.has('path_style');
      const key = String(form.get('access_key_id') ?? '').trim();
      if (!locked('access_key_id') && changeAccessKey && key) patch.access_key_id = key;
      const secret = String(form.get('secret_access_key') ?? '');
      if (!locked('secret_access_key') && changeSecret && secret) patch.secret_access_key = secret;
      // Saved keys never follow the files to a different bucket by themselves.
      const storedKeys = settings.access_key_id_set || settings.secret_access_key_set;
      const moved =
        patch.endpoint !== undefined ||
        patch.bucket !== undefined ||
        patch.path_style !== undefined;
      if (
        storedKeys &&
        moved &&
        (patch.access_key_id === undefined || patch.secret_access_key === undefined)
      ) {
        throw new Error(
          'Enter the access key and secret key again when you change the endpoint, bucket or URL style.',
        );
      }
    }
    return patch;
  }

  return (
    <>
      <EditSettingDialog
        title="Where files are stored"
        testID="storage-settings-dialog"
        close={close}
        save={async (form) => {
          const patch = build(form);
          if (!Object.keys(patch).length) return;
          // Switching where files go asks first; the confirm dialog saves.
          if (patch.backend) {
            setPending(patch);
            return false;
          }
          await save(patch);
        }}
      >
        <fieldset className="storage-fieldset" disabled={locked('backend')}>
          <legend>Store files in</legend>
          {locked('backend') && <small className="config-lock">{lockText}</small>}
          <label className="check-field">
            <input
              type="radio"
              name="backend"
              value="local"
              checked={backend === 'local'}
              onChange={() => setBackend('local')}
            />
            <span>Local directory</span>
          </label>
          <label className="check-field">
            <input
              type="radio"
              name="backend"
              value="s3"
              checked={backend === 's3'}
              onChange={() => setBackend('s3')}
            />
            <span>S3-compatible storage</span>
          </label>
        </fieldset>
        {backend === 'local' && (
          <Field
            label="Local storage directory"
            name="local_root"
            maxLength={4096}
            defaultValue={settings.local_root}
            disabled={locked('local_root')}
            {...text}
            hint={
              locked('local_root')
                ? lockText
                : 'An absolute path. Leave blank to use the data directory.'
            }
          />
        )}
        {backend === 's3' && (
          <>
            <Field
              label="Endpoint URL"
              name="endpoint"
              type="url"
              defaultValue={settings.endpoint}
              disabled={locked('endpoint')}
              required={!locked('endpoint')}
              {...text}
              hint={locked('endpoint') ? lockText : 'Such as https://s3.example.com.'}
            />
            <Field
              label="Bucket"
              name="bucket"
              defaultValue={settings.bucket}
              disabled={locked('bucket')}
              required={!locked('bucket')}
              {...text}
              hint={locked('bucket') ? lockText : undefined}
            />
            <details className="admin-setting-details">
              <summary>Region, prefix and URL style</summary>
              <Field
                label="Region"
                name="region"
                defaultValue={settings.region}
                disabled={locked('region')}
                {...text}
                hint={locked('region') ? lockText : 'us-east-1 when left blank.'}
              />
              <Field
                label="Prefix (optional)"
                name="prefix"
                defaultValue={settings.prefix}
                disabled={locked('prefix')}
                {...text}
                hint={
                  locked('prefix') ? lockText : 'Each user’s files go under <prefix>/users/<name>/.'
                }
              />
              <label className="check-field">
                <input
                  type="checkbox"
                  name="path_style"
                  defaultChecked={settings.path_style}
                  disabled={locked('path_style')}
                />
                <span>Use path-style bucket URLs</span>
              </label>
            </details>
            <SavedKeyField
              label="Access key ID"
              name="access_key_id"
              set={settings.access_key_id_set}
              locked={locked('access_key_id')}
              changing={changeAccessKey}
              change={() => setChangeAccessKey(true)}
            />
            <SavedKeyField
              label="Secret access key"
              name="secret_access_key"
              masked
              set={settings.secret_access_key_set}
              locked={locked('secret_access_key')}
              changing={changeSecret}
              change={() => setChangeSecret(true)}
            />
          </>
        )}
        <p className="muted">Changes apply after Outpost restarts.</p>
      </EditSettingDialog>
      {pending && (
        <ConfirmDialog
          title={
            pending.backend === 's3'
              ? 'Store new files in S3?'
              : 'Store new files in a local directory?'
          }
          confirmLabel="Switch storage"
          message={
            <p>
              After Outpost restarts, new files go to{' '}
              {pending.backend === 's3' ? 'the S3 bucket' : 'the local directory'}. Files already
              stored stay where they are and are not moved, so copy them over yourself if you want
              them in the new place.
            </p>
          }
          onConfirm={async () => {
            await save(pending);
            close();
          }}
          close={() => setPending(undefined)}
        />
      )}
    </>
  );
}

function SavedKeyField({
  label,
  name,
  masked = false,
  set,
  locked,
  changing,
  change,
}: {
  label: string;
  name: string;
  masked?: boolean;
  set: boolean;
  locked: boolean;
  changing: boolean;
  change: () => void;
}) {
  if (locked)
    return (
      <p>
        <strong>{label}</strong> · {lockText}
      </p>
    );
  if (set && !changing) {
    return (
      <div className="admin-secret-row">
        <span>
          <strong>{label}</strong> · Set
        </span>
        <button type="button" className="text-button" onClick={change}>
          Change
        </button>
      </div>
    );
  }
  const field = {
    label: set ? 'New ' + label.toLowerCase() : label,
    name,
    required: !set,
    ...text,
  };
  return masked ? (
    <SecretField {...field} reveal={label.toLowerCase()} />
  ) : (
    <Field {...field} type="text" />
  );
}
