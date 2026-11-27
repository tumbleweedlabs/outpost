import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';

const endpoint = '/api/v1/admin/users/{id}/storage' as const;

type WorkspaceStorage = components['schemas']['WorkspaceStorage'];
type WorkspaceS3View = components['schemas']['WorkspaceS3View'];

function formatS3Summary(s3: WorkspaceS3View) {
  const path = s3.prefix ? `${s3.bucket}/${s3.prefix}` : s3.bucket;
  return `${s3.endpoint} · ${path}`;
}

export function WorkspaceStorageDialog({ userID, label, close }: { userID: string; label: string; close: () => void }) {
  const queryClient = useQueryClient();
  const queryKey = ['admin', 'workspace-storage', userID];
  const path = { id: userID };
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { params: { path }, signal })),
  });

  return (
    <Dialog variant="account" title={'Workspace storage for ' + label} testID="workspace-storage-dialog" close={close}>
      {query.isPending && <p role="status">Loading storage settings…</p>}
      {query.isError && <ActionError error={query.error} />}
      {query.data && (
        <WorkspaceStorageForm
          key={`${query.data.source}:${query.data.backend}:${query.data.local_root}:${query.data.s3?.endpoint ?? ''}:${query.data.s3?.bucket ?? ''}:${query.data.s3?.prefix ?? ''}`}
          userID={userID}
          storage={query.data}
          saved={saved}
          clearSaved={() => setSaved(false)}
          onSaved={(next) => {
            queryClient.setQueryData(queryKey, next);
            void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
            setSaved(true);
          }}
        />
      )}
    </Dialog>
  );
}

function WorkspaceStorageForm({ userID, storage, saved, clearSaved, onSaved }: {
  userID: string;
  storage: WorkspaceStorage;
  saved: boolean;
  clearSaved: () => void;
  onSaved: (next: WorkspaceStorage) => void;
}) {
  const path = { id: userID };
  const action = useAction();
  const stepUp = useStepUp();
  const [mode, setMode] = useState<'local' | 's3'>(storage.s3 ? 's3' : 'local');
  const localFieldID = useId();
  const s3EndpointID = useId();
  const errorID = useId();
  const formRef = useRef<HTMLFormElement>(null);

  const fieldError = action.error instanceof APIError &&
    (action.error.status === 422 || action.error.code === 'workspace_storage_overlap');
  const localFieldError = mode === 'local' && fieldError;
  const s3FieldError = mode === 's3' && fieldError;

  useEffect(() => {
    if (!fieldError || action.pending) return;
    const targetName = mode === 'local' ? 'local_root' : 's3_endpoint';
    const input = formRef.current?.elements.namedItem(targetName);
    if (input instanceof HTMLInputElement) input.focus();
  }, [action.pending, fieldError, mode]);

  return (
    <>
      <dl className="profile-details">
        <div><dt>Storage slug</dt><dd><code>{storage.storage_slug}</code></dd></div>
        <div>
          <dt>Effective backend</dt>
          <dd>{storage.backend === 's3' ? 'S3-compatible storage (read-only)' : 'Local directory'}</dd>
        </div>
        {storage.default_backend === 's3' && storage.default_s3 ? (
          <div><dt>Instance default S3</dt><dd><code className="break-all">{formatS3Summary(storage.default_s3)}</code></dd></div>
        ) : storage.default_path ? (
          <div><dt>Instance default directory</dt><dd><code className="break-all">{storage.default_path}</code></dd></div>
        ) : null}
      </dl>
      {storage.locked && <p className="config-lock">
        Managed by config · {storage.source === 'env' ? 'Environment' : 'outpost.toml'}
      </p>}
      <form
        ref={formRef}
        className="account-form"
        method="post"
        aria-label="Workspace storage settings"
        onSubmit={submit((form) => {
          if (storage.locked) return;
          clearSaved();
          void action.run(() => stepUp(async () => {
            if (mode === 'local') {
              const localRoot = value(form, 'local_root');
              const body = localRoot === ''
                ? { backend: 'default' as const, local_root: '' }
                : { backend: 'local' as const, local_root: localRoot };
              const next = requireData(await apiClient.PUT(endpoint, { params: { path }, body }));
              onSaved(next);
              return;
            }
            const accessKeyID = value(form, 's3_access_key_id').trim();
            const secretAccessKey = value(form, 's3_secret_access_key');
            const next = requireData(await apiClient.PUT(endpoint, {
              params: { path },
              body: {
                backend: 's3',
                s3: {
                  endpoint: value(form, 's3_endpoint').trim(),
                  region: value(form, 's3_region').trim(),
                  bucket: value(form, 's3_bucket').trim(),
                  prefix: value(form, 's3_prefix').trim(),
                  path_style: form.has('s3_path_style'),
                  ...(accessKeyID ? { access_key_id: accessKeyID } : {}),
                  ...(secretAccessKey ? { secret_access_key: secretAccessKey } : {}),
                },
              },
            }));
            onSaved(next);
          }));
        })}
      >
        <fieldset className="storage-fieldset" disabled={storage.locked || action.pending}>
          <legend>Storage override</legend>
          <label className="check-field">
            <input
              type="radio"
              name="override_mode"
              value="local"
              checked={mode === 'local'}
              onChange={() => { setMode('local'); action.clearError(); clearSaved(); }}
            />
            <span>Instance default or local directory</span>
          </label>
          <label className="check-field">
            <input
              type="radio"
              name="override_mode"
              value="s3"
              checked={mode === 's3'}
              onChange={() => { setMode('s3'); action.clearError(); clearSaved(); }}
            />
            <span>S3-compatible storage (read-only)</span>
          </label>
        </fieldset>

        {mode === 'local' ? (
          <Field
            id={localFieldID}
            label="Local directory override"
            name="local_root"
            maxLength={4096}
            defaultValue={storage.local_root}
            readOnly={storage.locked}
            disabled={action.pending}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={localFieldError}
            aria-describedby={localFieldError ? errorID : undefined}
            onChange={() => { action.clearError(); clearSaved(); }}
            hint={storage.locked
              ? 'Change this setting in the server configuration and restart Outpost.'
              : 'Enter an existing absolute path on the server. Leave it blank to use the Instance default.'}
          />
        ) : (
          <fieldset className="storage-fieldset">
            <legend>S3-compatible override</legend>
            <Field
              id={s3EndpointID}
              label="Endpoint URL"
              name="s3_endpoint"
              type="url"
              defaultValue={storage.s3?.endpoint ?? ''}
              readOnly={storage.locked}
              disabled={action.pending}
              required={!storage.locked}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={s3FieldError}
              aria-describedby={s3FieldError ? errorID : undefined}
              onChange={() => { action.clearError(); clearSaved(); }}
            />
            <Field
              label="Region"
              name="s3_region"
              defaultValue={storage.s3?.region ?? ''}
              readOnly={storage.locked}
              disabled={action.pending}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
              hint="Defaults to us-east-1 if left blank."
            />
            <Field
              label="Bucket"
              name="s3_bucket"
              defaultValue={storage.s3?.bucket ?? ''}
              readOnly={storage.locked}
              disabled={action.pending}
              required={!storage.locked}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
            />
            <Field
              label="Prefix (optional)"
              name="s3_prefix"
              defaultValue={storage.s3?.prefix ?? ''}
              readOnly={storage.locked}
              disabled={action.pending}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => { action.clearError(); clearSaved(); }}
            />
            <label className="check-field">
              <input
                type="checkbox"
                name="s3_path_style"
                defaultChecked={storage.s3?.path_style ?? false}
                disabled={storage.locked || action.pending}
                onChange={() => { action.clearError(); clearSaved(); }}
              />
              <span>Use path-style bucket URLs</span>
            </label>
            {!storage.locked && <>
              <Field
                label="Access key ID"
                name="s3_access_key_id"
                required={!storage.s3?.access_key_id_set}
                disabled={action.pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={() => { action.clearError(); clearSaved(); }}
                hint={storage.s3?.access_key_id_set
                  ? 'Leave blank to keep the saved access key ID when endpoint and bucket are unchanged.'
                  : 'Required for authenticating to S3.'}
              />
              <Field
                label="Secret access key"
                name="s3_secret_access_key"
                type="password"
                required={!storage.s3?.secret_access_key_set}
                disabled={action.pending}
                autoComplete="off"
                onChange={() => { action.clearError(); clearSaved(); }}
                hint={storage.s3?.secret_access_key_set
                  ? 'Leave blank to keep the saved secret access key when endpoint and bucket are unchanged.'
                  : 'Required for authenticating to S3.'}
              />
            </>}
          </fieldset>
        )}

        {!storage.locked && <>
          <p>
            {mode === 's3'
              ? 'Saving binds Drive to this S3 bucket in read-only mode. Existing files stay where they are.'
              : 'Saving switches which storage appears in Drive. Existing files stay where they are.'}
          </p>
          <SubmitButton pending={action.pending}>Save Workspace storage</SubmitButton>
        </>}
        {fieldError
          ? <p id={errorID} className="inline-error">{action.error?.message}</p>
          : <ActionError error={action.error} />}
        <p role="status">{saved ? 'Workspace storage saved. Drive will index the selected storage.' : ''}</p>
      </form>
    </>
  );
}
