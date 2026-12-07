import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';

export const storageUsageKey = (userID: string) => ['storage-usage', userID];

export function useStorageUsage(userID: string) {
  return useQuery({
    queryKey: storageUsageKey(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/storage/usage', { signal })),
    // Instance policy updates have no Workspace change cursor.
    refetchInterval: 15_000,
  });
}
