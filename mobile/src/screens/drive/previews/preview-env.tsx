import React, { createContext, useContext, useMemo } from 'react';

import {
  useOptionalActiveWorkspace,
  useOptionalWorkspaceSelector,
  type WorkspaceRuntimeSnapshot,
} from '@/core';
import { createDurableAvailableOfflineStore } from '@/storage';

import { expoPreviewFileOps, type DrivePreviewEnv } from './drive-file-source';

const DrivePreviewEnvContext = createContext<DrivePreviewEnv | null>(null);

/** Overrides the preview environment (tests, Storybook-style harnesses). */
export function DrivePreviewEnvProvider({
  value,
  children,
}: {
  readonly value: DrivePreviewEnv;
  readonly children: React.ReactNode;
}) {
  return (
    <DrivePreviewEnvContext.Provider value={value}>{children}</DrivePreviewEnvContext.Provider>
  );
}

const noToken = async (): Promise<string | null> => null;

const selectAuthState = (snapshot: WorkspaceRuntimeSnapshot) => snapshot.authState;
const selectAuthStore = (snapshot: WorkspaceRuntimeSnapshot) => snapshot.authStore;

/**
 * Everything a preview needs to find bytes: the signed-in instance and token, the `2 GiB`
 * LRU cache and the `Available Offline` inventory in `durable.db`.
 */
export function useDrivePreviewEnv(): DrivePreviewEnv {
  const override = useContext(DrivePreviewEnvContext);
  const authState = useOptionalWorkspaceSelector(selectAuthState);
  const authStore = useOptionalWorkspaceSelector(selectAuthStore);
  const workspace = useOptionalActiveWorkspace();
  const instanceUrl = authState?.status === 'signed_in' ? authState.instanceUrl : null;
  const storage = workspace?.storage ?? null;
  const automaticFileCache = workspace?.automaticFileCache ?? null;

  return useMemo<DrivePreviewEnv>(() => {
    if (override) return override;
    return {
      instanceUrl,
      getAccessToken: authStore ? async () => (await authStore.getAccessToken()) ?? null : noToken,
      automaticFileCache,
      automaticCacheDir: storage?.layout.automaticCacheDir ?? null,
      availableOfflineDir: storage?.layout.availableOfflineDir ?? null,
      offlineFiles: storage
        ? createDurableAvailableOfflineStore({ durableStore: storage.durable })
        : null,
      fetchImpl: (input, init) => globalThis.fetch(input, init),
      fileOps: expoPreviewFileOps,
    };
  }, [authStore, automaticFileCache, instanceUrl, override, storage]);
}
