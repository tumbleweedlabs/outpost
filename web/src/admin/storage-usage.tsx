import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { ActionError, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import { formatSize } from '../drive/views';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import { UsageCategories, UsageMeter } from '../settings/storage';
import '../settings/settings.css';
import { subscribeAdminOperationalEvents } from './events';
import { EditButton, EditSettingDialog, SettingRow, SettingRows } from './setting-rows';
import { SizeField, thresholdText } from './size-field';
import { adminUserUsageKey, useInstanceUsage, warningCounts } from './storage-queries';

const noopSubscribe = () => () => {};
const defaultLeader = () => true;

function useIsAdminStreamLeader(): boolean {
  const dispatcher = useWorkspaceEventDispatcher();
  return useSyncExternalStore(
    dispatcher ? dispatcher.subscribeRole : noopSubscribe,
    dispatcher ? dispatcher.isLeader : defaultLeader,
    dispatcher ? dispatcher.isLeader : defaultLeader,
  );
}

const defaultURL = '/api/v1/admin/settings/storage/threshold' as const;
const userURL = '/api/v1/admin/users/{id}/storage/usage' as const;

type UserUsage = components['schemas']['AdminStorageUsage'];

export function AdminStorageUsage({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const instance = useInstanceUsage(userID, true, { liveCategories: true });
  const stepUp = useStepUp();
  const [editing, setEditing] = useState(false);
  const key = ['admin', 'storage-threshold', userID];
  const threshold = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(defaultURL, { signal })),
  });

  const isLeader = useIsAdminStreamLeader();
  useEffect(
    () => subscribeAdminOperationalEvents(queryClient, userID, { isLeader }),
    [isLeader, queryClient, userID],
  );

  return (
    <SettingRows title="Usage" testID="admin-storage-usage">
      <SettingRow
        label="Used on this server"
        testID="instance-storage-usage"
        value={
          instance.data
            ? formatSize(instance.data.total_bytes)
            : instance.isPending
              ? 'Counting…'
              : '—'
        }
        hint={
          instance.data &&
          warningCounts(instance.data.warning_workspaces, instance.data.exceeded_workspaces)
        }
        action={
          <Link to="/admin/users" className="secondary-button">
            By user
          </Link>
        }
      />
      {instance.data && (instance.data.categories?.length ?? 0) > 0 && (
        <details className="admin-setting-details">
          <summary>Usage by category</summary>
          <UsageCategories categories={instance.data.categories} />
        </details>
      )}
      <SettingRow
        label="Warn each user at"
        testID="default-storage-threshold"
        value={threshold.data ? thresholdText(threshold.data.threshold_bytes) : '—'}
        hint="The default for everyone. A user’s own limit is set from their details."
        managed={threshold.data?.locked}
        action={<EditButton label="Default storage warning" onClick={() => setEditing(true)} />}
      />
      <ActionError error={instance.error ?? threshold.error} />
      {editing && threshold.data && (
        <EditSettingDialog
          title="Warn each user at"
          testID="default-threshold-dialog"
          close={() => setEditing(false)}
          save={(form) =>
            stepUp(async () => {
              const bytes = Number(form.get('threshold_bytes'));
              const data = requireData(
                await apiClient.PATCH(defaultURL, { body: { threshold_bytes: bytes } }),
              );
              queryClient.setQueryData(key, data);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['admin', 'storage-usage'] }),
                queryClient.invalidateQueries({ queryKey: ['storage-usage'] }),
              ]);
            })
          }
        >
          <SizeField
            label="Storage warning"
            name="threshold_bytes"
            initialBytes={threshold.data.threshold_bytes}
          />
        </EditSettingDialog>
      )}
    </SettingRows>
  );
}

export function UserStorageUsageDialog({
  adminID,
  userID,
  label,
  close,
}: {
  adminID: string;
  userID: string;
  label: string;
  close: () => void;
}) {
  const path = { id: userID };
  const heading = useId();
  const queryClient = useQueryClient();
  const queryKey = adminUserUsageKey(adminID, userID);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET(userURL, { signal, params: { path } })),
    refetchOnMount: 'always',
  });

  const isLeader = useIsAdminStreamLeader();
  useEffect(
    () => subscribeAdminOperationalEvents(queryClient, adminID, { isLeader }),
    [adminID, isLeader, queryClient],
  );

  return (
    <Dialog
      variant="account"
      title={'Space used by ' + label}
      testID="user-storage-usage-dialog"
      close={close}
    >
      <ActionError error={query.error} />
      {query.data && (
        <>
          <UserStorageUsageDetails usage={query.data} />
          <h3 id={heading}>Storage warning</h3>
          {query.data.override_locked ? (
            <p>Managed by config</p>
          ) : (
            <ThresholdForm
              titleID={heading}
              endpoint={userURL.replace('{id}', userID)}
              initialBytes={query.data.override_bytes}
              fallbackBytes={query.data.threshold_bytes}
              allowInherit
              save={async (bytes) => {
                const data = requireData(
                  await apiClient.PATCH(userURL, {
                    params: { path },
                    body: { threshold_bytes: bytes },
                  }),
                );
                await queryClient.cancelQueries({ queryKey });
                queryClient.setQueryData(queryKey, data);
                await Promise.all([
                  queryClient.invalidateQueries({
                    queryKey: ['admin', 'storage-usage', 'instance', adminID],
                  }),
                  queryClient.invalidateQueries({ queryKey: ['storage-usage', userID] }),
                ]);
              }}
            />
          )}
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

function ThresholdForm({
  titleID,
  endpoint,
  initialBytes,
  fallbackBytes = 0,
  allowInherit = false,
  save,
}: {
  titleID: string;
  endpoint: string;
  initialBytes: number | null;
  /** Where the size starts when the user stops inheriting: the threshold in effect now. */
  fallbackBytes?: number;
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
    <form
      className="account-form"
      method="post"
      action={endpoint}
      aria-labelledby={titleID}
      onSubmit={submit((form) => {
        setSaved(false);
        const bytes = inherit ? -1 : Number(value(form, 'threshold_bytes'));
        clearStatus();
        void action.run(() =>
          stepUp(async () => {
            await save(bytes);
            setSaved(true);
          }),
        );
      })}
    >
      {allowInherit && (
        <div className="check-field">
          <input
            id={inheritID}
            name="inherit"
            type="checkbox"
            checked={inherit}
            disabled={action.pending}
            onChange={(event) => {
              setInherit(event.target.checked);
              clearStatus();
            }}
          />
          <label htmlFor={inheritID}>Use the server default</label>
        </div>
      )}
      {!inherit && (
        <SizeField
          label="Warn them at"
          name="threshold_bytes"
          initialBytes={initialBytes ?? fallbackBytes}
          disabled={action.pending}
        />
      )}
      <SubmitButton pending={action.pending}>Save threshold</SubmitButton>
      <ActionError error={action.error} />
      <p role="status" className={saved ? undefined : 'sr-only'}>
        {saved ? 'Threshold saved.' : ''}
      </p>
    </form>
  );
}
