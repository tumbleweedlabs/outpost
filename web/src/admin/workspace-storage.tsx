import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';

const endpoint = '/api/v1/admin/users/{id}/storage' as const;

export function WorkspaceStorageDialog({ userID, label, close }: { userID: string; label: string; close: () => void }) {
  const queryClient = useQueryClient();
  const queryKey = ['admin', 'workspace-storage', userID];
  const path = { id: userID };
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { params: { path }, signal })),
  });
  const action = useAction();
  const stepUp = useStepUp();
  const [saved, setSaved] = useState(false);
  const fieldID = useId();
  const errorID = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const storage = query.data;
  const fieldError = action.error instanceof APIError &&
    (action.error.status === 422 || action.error.code === 'workspace_storage_overlap');

  useEffect(() => {
    const input = formRef.current?.elements.namedItem('local_root');
    if (fieldError && !action.pending && input instanceof HTMLInputElement) input.focus();
  }, [action.pending, fieldError]);

  return (
    <Dialog variant="account" title={'Workspace storage for ' + label} testID="workspace-storage-dialog" close={close}>
      {query.isPending && <p role="status">Loading storage settings…</p>}
      {query.isError && <ActionError error={query.error} />}
      {storage && <>
        <dl className="profile-details">
          <div><dt>Storage slug</dt><dd><code>{storage.storage_slug}</code></dd></div>
          <div><dt>Instance default directory</dt><dd><code className="break-all">{storage.default_path}</code></dd></div>
        </dl>
        {storage.locked && <p className="config-lock">
          Managed by config · {storage.source === 'env' ? 'Environment' : 'outpost.toml'}
        </p>}
        <form ref={formRef} className="account-form" method="post" aria-label="Workspace storage settings"
          onSubmit={submit((form) => {
            if (storage.locked) return;
            setSaved(false);
            void action.run(() => stepUp(async () => {
              const next = requireData(await apiClient.PUT(endpoint, { params: { path }, body: { local_root: value(form, 'local_root') } }));
              queryClient.setQueryData(queryKey, next);
              setSaved(true);
            }));
          })}>
          <Field key={storage.local_root} id={fieldID} label="Local directory override" name="local_root" maxLength={4096}
            defaultValue={storage.local_root} readOnly={storage.locked} disabled={action.pending} autoComplete="off"
            autoCapitalize="none" spellCheck={false} aria-invalid={fieldError}
            aria-describedby={fieldError ? errorID : undefined}
            onChange={() => { action.clearError(); setSaved(false); }}
            hint={storage.locked ? 'Change this setting in the server configuration and restart Outpost.'
              : 'Enter an existing absolute path on the server. Leave it blank to use the Instance default directory.'} />
          {!storage.locked && <>
            <p>Saving switches which directory appears in Drive. Existing files stay where they are.</p>
            <SubmitButton pending={action.pending}>Save Workspace storage</SubmitButton>
          </>}
          {fieldError
            ? <p id={errorID} className="inline-error">{action.error?.message}</p>
            : <ActionError error={action.error} />}
          <p role="status">{saved ? 'Workspace storage saved. Drive will index the selected directory.' : ''}</p>
        </form>
      </>}
    </Dialog>
  );
}
