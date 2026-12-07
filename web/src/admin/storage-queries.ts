import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';

const instanceURL = '/api/v1/admin/storage/usage' as const;

export function useInstanceUsage(userID: string, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'storage-usage', 'instance', userID],
    enabled,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(instanceURL, { signal })),
    refetchInterval: 5_000,
  });
}

export function warningCounts(warning: number, exceeded: number) {
  return [warning > 0 && (warning + ' approaching'), exceeded > 0 && (exceeded + ' reached')].filter(Boolean).join(' · ');
}
