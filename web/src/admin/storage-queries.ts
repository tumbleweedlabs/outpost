import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

const instanceURL = '/api/v1/admin/storage/usage' as const;

export type InstanceStorageUsage = components['schemas']['InstanceStorageUsage'];

export interface AdminInstanceUsagePatch {
  readonly total_bytes: number;
  readonly warning_workspaces: number;
  readonly exceeded_workspaces: number;
}

export const adminInstanceUsageKey = (userID: string) =>
  ['admin', 'storage-usage', 'instance', userID] as const;

export const adminUserUsageKey = (adminID: string, targetUserID: string) =>
  ['admin', 'storage-usage', 'user', adminID, targetUserID] as const;

const liveAdminDetailsSubscribers = new Map<string, number>();

export function hasActiveAdminStorageDetailsView(userID: string): boolean {
  return (liveAdminDetailsSubscribers.get(userID) ?? 0) > 0;
}

export function applyAdminInstanceUsagePatch(
  queryClient: QueryClient,
  adminID: string,
  patch: AdminInstanceUsagePatch,
): boolean {
  const key = adminInstanceUsageKey(adminID);
  const existing = queryClient.getQueryData<InstanceStorageUsage>(key);
  if (!existing) return false;
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<InstanceStorageUsage>(key, {
    ...existing,
    total_bytes: patch.total_bytes,
    warning_workspaces: patch.warning_workspaces,
    exceeded_workspaces: patch.exceeded_workspaces,
  });
  return true;
}

export function useInstanceUsage(
  userID: string,
  enabled = true,
  options?: { liveCategories?: boolean },
) {
  const liveCategories = options?.liveCategories === true;
  useEffect(() => {
    if (!enabled || !liveCategories || !userID) return;
    liveAdminDetailsSubscribers.set(userID, (liveAdminDetailsSubscribers.get(userID) ?? 0) + 1);
    return () => {
      const next = (liveAdminDetailsSubscribers.get(userID) ?? 1) - 1;
      if (next <= 0) liveAdminDetailsSubscribers.delete(userID);
      else liveAdminDetailsSubscribers.set(userID, next);
    };
  }, [enabled, liveCategories, userID]);

  return useQuery({
    queryKey: adminInstanceUsageKey(userID),
    enabled,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(instanceURL, { signal })),
    ...(liveCategories ? { refetchOnMount: 'always' as const } : {}),
  });
}

export function warningCounts(warning: number, exceeded: number) {
  return [warning > 0 && warning + ' approaching', exceeded > 0 && exceeded + ' reached']
    .filter(Boolean)
    .join(' · ');
}
