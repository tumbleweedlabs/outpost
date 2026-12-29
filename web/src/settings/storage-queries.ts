import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type WorkspaceStorageUsage = components['schemas']['StorageUsage'];

export interface WorkspaceStorageUsagePatch {
  readonly total_bytes: number;
  readonly threshold_bytes: number;
  readonly status: WorkspaceStorageUsage['status'];
}

export const storageUsageKey = (userID: string) => ['storage-usage', userID];

const liveDetailsSubscribers = new Map<string, number>();

export function hasActiveStorageDetailsView(userID: string): boolean {
  return (liveDetailsSubscribers.get(userID) ?? 0) > 0;
}

export function applyWorkspaceStorageUsagePatch(
  queryClient: QueryClient,
  userID: string,
  patch: WorkspaceStorageUsagePatch,
): boolean {
  const key = storageUsageKey(userID);
  const existing = queryClient.getQueryData<WorkspaceStorageUsage>(key);
  if (!existing) return false;
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<WorkspaceStorageUsage>(key, {
    ...existing,
    total_bytes: patch.total_bytes,
    threshold_bytes: patch.threshold_bytes,
    status: patch.status,
  });
  return true;
}

export function useStorageUsage(userID: string, options?: { liveCategories?: boolean }) {
  const liveCategories = options?.liveCategories === true;
  useEffect(() => {
    if (!liveCategories || !userID) return;
    liveDetailsSubscribers.set(userID, (liveDetailsSubscribers.get(userID) ?? 0) + 1);
    return () => {
      const next = (liveDetailsSubscribers.get(userID) ?? 1) - 1;
      if (next <= 0) liveDetailsSubscribers.delete(userID);
      else liveDetailsSubscribers.set(userID, next);
    };
  }, [liveCategories, userID]);

  return useQuery({
    queryKey: storageUsageKey(userID),
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/me/storage/usage', { signal })),
    ...(liveCategories ? { refetchOnMount: 'always' as const } : {}),
  });
}
