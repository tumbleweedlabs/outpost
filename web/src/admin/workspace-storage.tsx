import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionError, submit, SubmitButton, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import {
  formatS3Summary,
  StorageOverrideFields,
  useStorageOverride,
} from './storage-override-fields';
import '../settings/settings.css';

const endpoint = '/api/v1/admin/users/{id}/storage' as const;

type WorkspaceStorage = components['schemas']['WorkspaceStorage'];

export function WorkspaceStorageDialog({
  userID,
  label,
  close,
}: {
  userID: string;
  label: string;
  close: () => void;
}) {
  const queryClient = useQueryClient();
  const queryKey = ['admin', 'workspace-storage', userID];
  const path = { id: userID };
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET(endpoint, { params: { path }, signal })),
  });

  return (
    <Dialog
      variant="account"
      title={'Storage location for ' + label}
      testID="workspace-storage-dialog"
      close={close}
    >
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

function WorkspaceStorageForm({
  userID,
  storage,
  saved,
  clearSaved,
  onSaved,
}: {
  userID: string;
  storage: WorkspaceStorage;
  saved: boolean;
  clearSaved: () => void;
  onSaved: (next: WorkspaceStorage) => void;
}) {
  const path = { id: userID };
  const action = useAction();
  const stepUp = useStepUp();
  const storageState = useStorageOverride({
    initialMode: storage.s3 ? 's3' : 'local',
    initialS3: storage.s3,
  });
  const errorID = useId();
  const formRef = useRef<HTMLFormElement>(null);

  const fieldError =
    action.error instanceof APIError &&
    (action.error.status === 422 || action.error.code === 'workspace_storage_overlap');

  useEffect(() => {
    if (!fieldError || action.pending) return;
    const targetName = storageState.mode === 'local' ? 'local_root' : 's3_endpoint';
    const input = formRef.current?.elements.namedItem(targetName);
    if (input instanceof HTMLInputElement) input.focus();
  }, [action.pending, fieldError, storageState.mode]);

  return (
    <>
      <dl className="profile-details">
        <div>
          <dt>Storage slug</dt>
          <dd>
            <code>{storage.storage_slug}</code>
          </dd>
        </div>
        <div>
          <dt>Effective backend</dt>
          <dd>{storage.backend === 's3' ? 'S3-compatible storage' : 'Local directory'}</dd>
        </div>
        {storage.backend === 's3' && (
          <div>
            <dt>Write and Delete verification</dt>
            <dd>
              {storage.verified_write
                ? storage.verified_delete
                  ? 'Write and Delete verified'
                  : 'Write verified'
                : 'Write and Delete unavailable'}
            </dd>
          </div>
        )}
        {storage.s3 && (
          <div>
            <dt>Effective S3 location</dt>
            <dd>
              <code className="break-all">{formatS3Summary(storage.s3)}</code>
            </dd>
          </div>
        )}
        {storage.default_backend === 's3' && storage.default_s3 ? (
          <div>
            <dt>Instance default S3</dt>
            <dd>
              <code className="break-all">{formatS3Summary(storage.default_s3)}</code>
            </dd>
          </div>
        ) : storage.default_path ? (
          <div>
            <dt>Instance default directory</dt>
            <dd>
              <code className="break-all">{storage.default_path}</code>
            </dd>
          </div>
        ) : null}
      </dl>
      {storage.locked && (
        <p className="config-lock">
          Managed by config · {storage.source === 'env' ? 'Environment' : 'outpost.toml'}
        </p>
      )}
      <form
        ref={formRef}
        className="account-form"
        method="post"
        aria-label="Storage location settings"
        onSubmit={submit((form) => {
          if (storage.locked) return;
          clearSaved();
          const body = storageState.toAssignment(form);
          if (!body) return;
          void action.run(() =>
            stepUp(async () => {
              const next = requireData(await apiClient.PUT(endpoint, { params: { path }, body }));
              onSaved(next);
            }),
          );
        })}
      >
        <StorageOverrideFields
          state={storageState}
          initialLocalRoot={storage.local_root}
          initialS3={storage.s3}
          locked={storage.locked}
          pending={action.pending}
          fieldError={fieldError}
          errorID={errorID}
          onChange={() => {
            action.clearError();
            clearSaved();
          }}
        />

        {!storage.locked && (
          <>
            <p>
              Changing the storage location points Drive and Notes at the new location. Existing
              files stay at the old location.
            </p>
            <SubmitButton pending={action.pending}>Save storage location</SubmitButton>
          </>
        )}
        {fieldError ? (
          <p id={errorID} role="alert" className="inline-error">
            {action.error?.message}
          </p>
        ) : (
          <ActionError error={action.error} />
        )}
        <p role="status">
          {saved ? 'Storage location saved. Drive will index the selected storage.' : ''}
        </p>
      </form>
    </>
  );
}
