import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { ActionError, Field, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import { formatSize } from '../drive/views';
import { UsageCategories, UsageMeter } from '../settings/storage';
import '../settings/settings.css';

const instanceURL = '/api/v1/admin/storage/usage' as const;
const defaultURL = '/api/v1/admin/settings/storage/threshold' as const;
const userURL = '/api/v1/admin/users/{id}/storage/usage' as const;

type UserUsage = components['schemas']['AdminStorageUsage'];

function useInstanceUsage(userID: string) {
  return useQuery({
    queryKey: ['admin', 'storage-usage', 'instance', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET(instanceURL, { signal })),
    refetchInterval: 5_000,
  });
}

function warningCounts(warning: number, exceeded: number) {
  return [warning > 0 && (warning + ' approaching'), exceeded > 0 && (exceeded + ' reached')].filter(Boolean).join(' · ');
}

export function AdminStorageNotice({ userID }: { userID: string }) {
  const { data } = useInstanceUsage(userID);
  const warnings = data && warningCounts(data.warning_workspaces, data.exceeded_workspaces);
  return (
    <div role="status" className={warnings ? 'shell-notice' : 'sr-only'} data-testid="admin-storage-notice">
      {warnings && (
        <>
          <TriangleAlert size={18} aria-hidden="true" />
          <div>
            <p>Workspace storage thresholds · {warnings}</p>
            <Link to="/admin/storage" className="text-button">Review Instance storage</Link>
          </div>
        </>
      )}
    </div>
  );
}

export function AdminStorageUsage({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const instance = useInstanceUsage(userID);
  const key = ['admin', 'storage-threshold', userID];
  const threshold = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(defaultURL, { signal })),
  });

  return (
    <>
      <section className="settings-group" aria-labelledby="default-storage-threshold">
        <h2 id="default-storage-threshold">Default storage threshold</h2>
        <ActionError error={threshold.error} />
        {threshold.data?.locked
          ? <p>{threshold.data.threshold_bytes ? formatSize(threshold.data.threshold_bytes) : 'Unlimited'} · Managed by config</p>
          : threshold.data && (
            <ThresholdForm
              titleID="default-storage-threshold"
              endpoint={defaultURL}
              initialBytes={threshold.data.threshold_bytes}
              save={async (bytes) => {
                const data = requireData(await apiClient.PATCH(defaultURL, { body: { threshold_bytes: bytes } }));
                queryClient.setQueryData(key, data);
                await Promise.all([
                  queryClient.invalidateQueries({ queryKey: ['admin', 'storage-usage'] }),
                  queryClient.invalidateQueries({ queryKey: ['storage-usage'] }),
                ]);
              }}
            />
          )}
      </section>
      <section className="settings-group" aria-labelledby="instance-storage-usage">
        <h2 id="instance-storage-usage">Instance storage usage</h2>
        <ActionError error={instance.error} />
        {instance.data && (
          <>
            <p>{formatSize(instance.data.total_bytes)} used</p>
            <UsageCategories categories={instance.data.categories} />
            <Link to="/admin" className="text-button">Review storage for each User</Link>
          </>
        )}
      </section>
    </>
  );
}

export function UserStorageUsageDialog({ adminID, userID, label, close }: {
  adminID: string; userID: string; label: string; close: () => void;
}) {
  const path = { id: userID };
  const heading = useId();
  const queryClient = useQueryClient();
  const queryKey = ['admin', 'storage-usage', 'user', adminID, userID];
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(userURL, { signal, params: { path } })),
    refetchInterval: 5_000,
  });

  return (
    <Dialog variant="account" title={'Storage usage for ' + label} testID="user-storage-usage-dialog" close={close}>
      <ActionError error={query.error} />
      {query.data && (
        <>
          <UserStorageUsageDetails usage={query.data} />
          <h3 id={heading}>User storage threshold</h3>
          {query.data.override_locked ? <p>Managed by config</p> : <ThresholdForm
            titleID={heading}
            endpoint={userURL.replace('{id}', userID)}
            initialBytes={query.data.override_bytes}
            allowInherit
            save={async (bytes) => {
              const data = requireData(await apiClient.PATCH(userURL, { params: { path }, body: { threshold_bytes: bytes } }));
              await queryClient.cancelQueries({ queryKey });
              queryClient.setQueryData(queryKey, data);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['admin', 'storage-usage', 'instance', adminID] }),
                queryClient.invalidateQueries({ queryKey: ['storage-usage', userID] }),
              ]);
            }}
          />}
        </>
      )}
    </Dialog>
  );
}

function UserStorageUsageDetails({ usage }: { usage: UserUsage }) {
  return (
    <>
      <UsageMeter usage={usage} />
      {usage.status === 'warning' && <p>Approaching the soft threshold.</p>}
      {usage.status === 'exceeded' && <p>Soft threshold reached.</p>}
      <UsageCategories categories={usage.categories} />
    </>
  );
}

function ThresholdForm({ titleID, endpoint, initialBytes, allowInherit = false, save }: {
  titleID: string;
  endpoint: string;
  initialBytes: number | null;
  allowInherit?: boolean;
  save: (bytes: number) => Promise<void>;
}) {
  const action = useAction();
  const stepUp = useStepUp();
  const inheritID = useId();
  const [inherit, setInherit] = useState(initialBytes === null);
  const [saved, setSaved] = useState(false);

  function clearStatus() {
    setSaved(false);
    action.clearError();
  }

  return (
    <form className="account-form" method="post" action={endpoint} aria-labelledby={titleID}
      onSubmit={submit((form) => {
        setSaved(false);
        const bytes = inherit ? -1 : Number(value(form, 'threshold_bytes'));
        void action.run(() => stepUp(async () => {
          await save(bytes);
          setSaved(true);
        }));
      })}>
      {allowInherit && (
        <div className="check-field">
          <input id={inheritID} name="inherit" type="checkbox" checked={inherit} disabled={action.pending}
            onChange={(event) => { setInherit(event.target.checked); clearStatus(); }} />
          <label htmlFor={inheritID}>Use Instance default</label>
        </div>
      )}
      <Field
        label="Soft storage threshold (bytes)"
        name="threshold_bytes"
        type="number"
        min={0}
        max={Number.MAX_SAFE_INTEGER}
        step={1}
        defaultValue={initialBytes ?? 0}
        disabled={inherit || action.pending}
        required={!inherit}
        hint="Use zero for unlimited. Warnings begin at 85% and uploads remain available."
        onChange={clearStatus}
      />
      <SubmitButton pending={action.pending}>Save threshold</SubmitButton>
      <ActionError error={action.error} />
      <p role="status" className={saved ? undefined : 'sr-only'}>{saved ? 'Threshold saved.' : ''}</p>
    </form>
  );
}
