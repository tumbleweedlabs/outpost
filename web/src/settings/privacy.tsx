import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { showToast } from '../components/ui/toast';
import { workspaceSessionHost } from '../session/host';
import type { WorkspaceSession } from '../session/ports';
import { useWorkspaceSession } from '../session/react';
import { savePreferences } from './save-preferences';
import './settings.css';

/**
 * Synced privacy preference controlling optional external lookups and handoffs
 * (such as opening Calendar event locations in Maps). When the Instance Admin
 * disables `external_lookups.enabled`, the control clearly reflects the
 * Instance-wide ceiling and stays read-only.
 */
export function PrivacySettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const { data: capabilities } = useCapabilities(userID);
  const marks = useSavedMarks();
  const [draft, setDraft] = useState<boolean | undefined>(undefined);
  const mutationKey = ['settings', 'privacy', userID];

  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (enabled: boolean) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body: { external_lookups_enabled: enabled },
          params: { header: { 'If-Match': current.etag } },
        }),
        'Privacy preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => {
      marks.saved('external_lookups_enabled');
    },
    onError: () => {
      setDraft(undefined);
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) setDraft(undefined);
    },
  });

  const adminDisabled = capabilities?.features.external_lookups === false;
  const userEnabled = draft ?? prefs?.external_lookups_enabled ?? true;
  const checked = adminDisabled ? false : userEnabled;

  return (
    <section
      id="external-lookups"
      className="settings-group"
      aria-labelledby="privacy-title"
      data-testid="privacy-settings"
      data-admin-disabled={adminDisabled ? 'true' : undefined}
      data-settings-loading={!prefs ? 'true' : undefined}
    >
      <h2 id="privacy-title">Privacy</h2>
      {isError && <p role="alert">Could not load privacy preferences.</p>}
      <SwitchRow
        label="Allow optional external lookups"
        description="Allow optional external lookups and handoffs across your devices, such as opening Calendar event locations in Maps."
        note={adminDisabled ? 'Disabled by your Admin for this Instance.' : undefined}
        checked={checked}
        disabled={!prefs || adminDisabled}
        busy={change.isPending}
        saved={marks.count('external_lookups_enabled')}
        onChange={(next) => {
          setDraft(next);
          change.mutate(next);
        }}
      />
      {change.error && (
        <p role="alert" className="inline-error">
          {change.error.message}
        </p>
      )}
    </section>
  );
}

export async function runClearBrowserCacheOnDevice(
  session: Pick<WorkspaceSession, 'clearDeviceCache'> | null | undefined,
  notifyCleared: (message: string) => void = (message) => showToast({ message }),
): Promise<void> {
  if (!session) {
    throw new Error('No active session is available to clear this browser cache.');
  }
  const result = await session.clearDeviceCache({ disableCache: false });
  if (result.timedOut) {
    throw new Error(
      'Clearing the browser cache timed out before storage finished wiping. Try again.',
    );
  }
  notifyCleared('Browser cache cleared on this device');
}

/**
 * Synced User-level browser cache preference (subordinate to Instance Admin
 * policy and always off on Shared Device Sessions) paired with a manual
 * "Clear browser cache on this device" action.
 */
export function BrowserCacheSettings({
  userID,
  isSharedDevice = false,
}: {
  userID: string;
  isSharedDevice?: boolean;
}) {
  const queryClient = useQueryClient();
  const contextSession = useWorkspaceSession();
  const resolveSession = () =>
    contextSession?.userID === userID ? contextSession : workspaceSessionHost.getSession(userID);
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const { data: capabilities } = useCapabilities(userID);
  const marks = useSavedMarks();
  const [draft, setDraft] = useState<boolean | undefined>(undefined);
  const clearAction = useAction();
  const mutationKey = ['settings', 'browser-cache', userID];

  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (enabled: boolean) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body: { browser_cache_enabled: enabled },
          params: { header: { 'If-Match': current.etag } },
        }),
        'Browser cache preferences changed in another session. Try again.',
      );
      const session = resolveSession();
      if (!session) {
        if (!enabled) {
          throw new Error(
            'Preference saved, but no active session is available to clear this browser cache. Reload to finish clearing local data.',
          );
        }
        return;
      }
      await session.setUserCachePreference(enabled);
    },
    onSuccess: () => {
      marks.saved('browser_cache_enabled');
    },
    onError: () => {
      setDraft(undefined);
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) setDraft(undefined);
    },
  });

  const adminDisabled = capabilities?.features.browser_cache === false;
  const userEnabled = draft ?? prefs?.browser_cache_enabled ?? true;
  const checked = adminDisabled ? false : userEnabled;
  const note = adminDisabled
    ? 'Disabled by your Admin for this Instance.'
    : isSharedDevice
      ? 'Off on this shared device session. This setting applies to your personal browsers.'
      : undefined;

  return (
    <section
      className="settings-group"
      aria-labelledby="browser-cache-title"
      data-testid="browser-cache-settings"
      data-admin-disabled={adminDisabled ? 'true' : undefined}
      data-shared-device={isSharedDevice ? 'true' : undefined}
      data-settings-loading={!prefs ? 'true' : undefined}
    >
      <h2 id="browser-cache-title">Browser cache</h2>
      {isError && <p role="alert">Could not load browser cache preferences.</p>}
      <div id="browser-cache" data-settings-loading={!prefs ? 'true' : undefined}>
        <SwitchRow
          label="Keep a local cache in this browser"
          description="Stores cached mail, notes, calendar, contacts, tasks, drive metadata, and local note recovery drafts in this browser for instant switching. Syncs across your personal browsers."
          note={note}
          checked={checked}
          disabled={!prefs || adminDisabled}
          busy={change.isPending}
          saved={marks.count('browser_cache_enabled')}
          onChange={(next) => {
            setDraft(next);
            change.mutate(next);
          }}
        />
      </div>
      {change.error && (
        <p role="alert" className="inline-error">
          {change.error.message}
        </p>
      )}
      <div className="account-row security-cache-clear-row" data-testid="clear-browser-cache-row">
        <div>
          <strong>Clear browser cache on this device</strong>
          <p className="muted">
            Removes cached Workspace data, local recovery drafts, and recent-item hints stored in
            this browser without signing you out.
          </p>
        </div>
        <button
          id="clear-browser-cache"
          type="button"
          className="secondary-button"
          data-testid="clear-browser-cache-button"
          disabled={clearAction.pending}
          onClick={() => {
            void clearAction.run(() => runClearBrowserCacheOnDevice(resolveSession()));
          }}
        >
          {clearAction.pending ? 'Clearing…' : 'Clear browser cache on this device'}
        </button>
      </div>
      <ActionError error={clearAction.error} />
    </section>
  );
}
