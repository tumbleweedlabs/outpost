import { useId, useState } from 'react';
import { Field, SecretField, value } from '../account/controls';
import type { components } from '../api/schema';
import '../settings/settings.css';

export type StorageAssignment = components['schemas']['StorageAssignment'];
export type StorageOverrideMode = 'default' | 'local' | 's3';
export type WorkspaceS3View = components['schemas']['WorkspaceS3View'];
export type InviteStorageView = components['schemas']['InviteStorageView'];

export function formatS3Summary(s3: WorkspaceS3View) {
  const path = s3.prefix ? `${s3.bucket}/${s3.prefix}` : `${s3.bucket}/ (bucket root)`;
  return `${s3.endpoint} · ${path}`;
}

export function formatEffectiveS3Location(bucket: string, prefix: string) {
  const cleanedPrefix = prefix.trim().replace(/^\/+|\/+$/g, '');
  return `${bucket.trim()}/${cleanedPrefix || ' (bucket root)'}`;
}

export function formatInviteStorage(storage?: InviteStorageView) {
  if (!storage || storage.backend === 'default') return 'Instance default';
  if (storage.backend === 'local') {
    return storage.local_root ? `Local: ${storage.local_root}` : 'Local';
  }
  if (storage.s3?.bucket) {
    const cleanedPrefix = storage.s3.prefix?.trim().replace(/^\/+|\/+$/g, '');
    return cleanedPrefix ? `S3: ${storage.s3.bucket}/${cleanedPrefix}` : `S3: ${storage.s3.bucket}`;
  }
  return 'S3';
}

export function storageModeLabel(mode: StorageOverrideMode) {
  if (mode === 'local') return 'Local directory';
  if (mode === 's3') return 'S3-compatible';
  return 'Instance default';
}

export interface StorageOverrideState {
  mode: StorageOverrideMode;
  setMode: (mode: StorageOverrideMode) => void;
  bucket: string;
  setBucket: (value: string) => void;
  prefix: string;
  setPrefix: (value: string) => void;
  write: boolean;
  setWrite: (checked: boolean) => void;
  remove: boolean;
  setRemove: (checked: boolean) => void;
  isCustom: boolean;
  toAssignment: (form: FormData) => StorageAssignment | undefined;
}

export function useStorageOverride({
  initialMode,
  initialS3,
  separateDefault = false,
}: {
  initialMode: StorageOverrideMode;
  initialS3?: WorkspaceS3View;
  /** True when "Instance default" is its own radio option (pre-creation); false when blank local_root means default (WorkspaceStorageDialog). */
  separateDefault?: boolean;
}): StorageOverrideState {
  const [mode, setModeState] = useState<StorageOverrideMode>(initialMode);
  const [bucket, setBucket] = useState(initialS3?.bucket ?? '');
  const [prefix, setPrefix] = useState(initialS3?.prefix ?? '');
  const [write, setWrite] = useState(initialS3?.write ?? false);
  const [remove, setRemove] = useState(initialS3?.delete ?? false);

  const setMode = (next: StorageOverrideMode) => {
    setModeState(next);
    if (separateDefault && next !== 's3') {
      setBucket(initialS3?.bucket ?? '');
      setPrefix(initialS3?.prefix ?? '');
      setWrite(initialS3?.write ?? false);
      setRemove(initialS3?.delete ?? false);
    }
  };

  const toAssignment = (form: FormData): StorageAssignment | undefined => {
    if (mode === 'default') return undefined;
    if (mode === 'local') {
      const localRoot = value(form, 'local_root');
      if (!separateDefault && localRoot === '') {
        return { backend: 'default', local_root: '' };
      }
      return { backend: 'local', local_root: localRoot };
    }
    const accessKeyID = value(form, 's3_access_key_id').trim();
    const secretAccessKey = value(form, 's3_secret_access_key');
    return {
      backend: 's3',
      s3: {
        endpoint: value(form, 's3_endpoint').trim(),
        region: value(form, 's3_region').trim(),
        bucket: value(form, 's3_bucket').trim(),
        prefix: value(form, 's3_prefix').trim(),
        write,
        delete: remove,
        path_style: form.has('s3_path_style'),
        ...(accessKeyID ? { access_key_id: accessKeyID } : {}),
        ...(secretAccessKey ? { secret_access_key: secretAccessKey } : {}),
      },
    };
  };

  return {
    mode,
    setMode,
    bucket,
    setBucket,
    prefix,
    setPrefix,
    write,
    setWrite,
    remove,
    setRemove,
    isCustom: mode !== 'default',
    toAssignment,
  };
}

export function StorageOverrideFields({
  state,
  separateDefault = false,
  initialLocalRoot = '',
  initialS3,
  locked = false,
  pending = false,
  fieldError = false,
  errorID,
  onChange,
}: {
  state: StorageOverrideState;
  separateDefault?: boolean;
  initialLocalRoot?: string;
  initialS3?: WorkspaceS3View;
  locked?: boolean;
  pending?: boolean;
  fieldError?: boolean;
  errorID?: string;
  onChange?: () => void;
}) {
  const modeName = useId();
  const localFieldID = useId();
  const s3EndpointID = useId();

  const localFieldError = state.mode === 'local' && fieldError;
  const s3FieldError = state.mode === 's3' && fieldError;
  const notify = () => {
    onChange?.();
  };

  return (
    <>
      <fieldset className="storage-fieldset" disabled={locked || pending}>
        <legend>Storage override</legend>
        {separateDefault && (
          <label className="check-field">
            <input
              type="radio"
              name={modeName}
              value="default"
              checked={state.mode === 'default'}
              onChange={() => {
                state.setMode('default');
                notify();
              }}
            />
            <span>Instance default</span>
          </label>
        )}
        <label className="check-field">
          <input
            type="radio"
            name={modeName}
            value="local"
            checked={state.mode === 'local'}
            onChange={() => {
              state.setMode('local');
              notify();
            }}
          />
          <span>{separateDefault ? 'Local directory' : 'Instance default or local directory'}</span>
        </label>
        <label className="check-field">
          <input
            type="radio"
            name={modeName}
            value="s3"
            checked={state.mode === 's3'}
            onChange={() => {
              state.setMode('s3');
              notify();
            }}
          />
          <span>S3-compatible storage</span>
        </label>
      </fieldset>

      {state.mode === 'local' && (
        <Field
          id={localFieldID}
          label="Local directory override"
          name="local_root"
          maxLength={4096}
          defaultValue={initialLocalRoot}
          readOnly={locked}
          disabled={pending}
          required={separateDefault && !locked}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={localFieldError || undefined}
          aria-describedby={localFieldError && errorID ? errorID : undefined}
          onChange={notify}
          hint={
            locked
              ? 'Change this setting in the server configuration and restart Outpost.'
              : separateDefault
                ? 'Enter an existing absolute path on the server.'
                : 'Enter an existing absolute path on the server. Leave it blank to use the Instance default.'
          }
        />
      )}

      {state.mode === 's3' && (
        <fieldset className="storage-fieldset">
          <legend>S3-compatible override</legend>
          <Field
            id={s3EndpointID}
            label="Endpoint URL"
            name="s3_endpoint"
            type="url"
            defaultValue={initialS3?.endpoint ?? ''}
            readOnly={locked}
            disabled={pending}
            required={!locked}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={s3FieldError || undefined}
            aria-describedby={s3FieldError && errorID ? errorID : undefined}
            onChange={notify}
          />
          <Field
            label="Region"
            name="s3_region"
            defaultValue={initialS3?.region ?? ''}
            readOnly={locked}
            disabled={pending}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={notify}
            hint="Defaults to us-east-1 if left blank."
          />
          <Field
            label="Bucket"
            name="s3_bucket"
            value={state.bucket}
            readOnly={locked}
            disabled={pending}
            required={!locked}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => {
              state.setBucket(event.target.value);
              notify();
            }}
          />
          <Field
            label="Prefix (optional)"
            name="s3_prefix"
            value={state.prefix}
            readOnly={locked}
            disabled={pending}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => {
              state.setPrefix(event.target.value);
              notify();
            }}
            hint="Leave blank to use the bucket root."
          />
          {state.bucket.trim() && (
            <p>
              Effective S3 location{' '}
              <code className="break-all">
                {formatEffectiveS3Location(state.bucket, state.prefix)}
              </code>
            </p>
          )}
          <label className="check-field">
            <input type="checkbox" checked disabled />
            <span>Read (required)</span>
          </label>
          <label className="check-field">
            <input
              type="checkbox"
              checked={state.write}
              disabled={locked || pending}
              onChange={(event) => {
                state.setWrite(event.target.checked);
                if (!event.target.checked) state.setRemove(false);
                notify();
              }}
            />
            <span>Write</span>
          </label>
          <label className="check-field">
            <input
              type="checkbox"
              checked={state.remove}
              disabled={!state.write || locked || pending}
              onChange={(event) => {
                state.setRemove(event.target.checked);
                notify();
              }}
            />
            <span>Delete</span>
          </label>
          <label className="check-field">
            <input
              type="checkbox"
              name="s3_path_style"
              defaultChecked={initialS3?.path_style ?? false}
              disabled={locked || pending}
              onChange={notify}
            />
            <span>Use path-style bucket URLs</span>
          </label>
          {!locked && (
            <>
              <Field
                label="Access key ID (keyID)"
                name="s3_access_key_id"
                required={!initialS3?.access_key_id_set}
                disabled={pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={notify}
                hint={
                  initialS3?.access_key_id_set
                    ? 'Leave blank to keep the saved access key ID when endpoint and bucket are unchanged.'
                    : 'Required for authenticating to S3.'
                }
              />
              <SecretField
                label="Secret access key (applicationKey)"
                name="s3_secret_access_key"
                reveal="secret access key"
                required={!initialS3?.secret_access_key_set}
                disabled={pending}
                autoComplete="off"
                onChange={notify}
                hint={
                  initialS3?.secret_access_key_set
                    ? 'Leave blank to keep the saved secret access key when endpoint and bucket are unchanged.'
                    : 'Required for authenticating to S3.'
                }
              />
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
