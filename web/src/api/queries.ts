import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { clearActiveUserCacheStore, observeServerDateHeader } from '../cache/active-store';
import { recordQuerySeq } from './query-seq';
import { apiClient } from './client';
import { requireData } from './result';

export const profileQuery = queryOptions({
  queryKey: ['session', 'profile'],
  staleTime: 30_000,
  queryFn: async ({ signal }) => {
    const { data, response } = await apiClient.GET('/api/v1/me', { signal });
    observeServerDateHeader(response.headers.get('Date'));
    if (response.status === 401 || response.status === 403) {
      if (response.status === 401) {
        void import('../cache/runtime')
          .then((rt) =>
            rt.wipeAllCachedUsersOnColdUnauthorized({
              wipePersistentStore: (uid) => rt.wipeUserCacheStore(uid, { terminal: true }),
            }),
          )
          .catch(() => {});
      }
      return null;
    }
    if (!data) throw new Error('Could not load your Outpost session.');
    return data;
  },
});

export const instanceQuery = queryOptions({
  queryKey: ['instance', 'meta'],
  staleTime: 60_000,
  queryFn: async ({ signal }) => {
    const { data } = await apiClient.GET('/api/v1/meta', { signal });
    if (!data) throw new Error('Could not connect to this Outpost Instance.');
    return data;
  },
});

export const preferencesQuery = (userID: string) =>
  queryOptions({
    queryKey: ['settings', 'preferences', userID],
    queryFn: async ({ client, queryKey, signal }) => {
      const { data, response } = await apiClient.GET('/api/v1/me/preferences', { signal });
      if (!data) throw new Error('Could not load appearance preferences.');
      recordQuerySeq(response, { client, queryKey, signal });
      return data;
    },
  });

export const capabilitiesQuery = (userID: string) =>
  queryOptions({
    queryKey: ['capabilities', userID],
    staleTime: 60_000,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/me/capabilities', { signal })),
  });

export function useCapabilities(userID: string) {
  return useQuery(capabilitiesQuery(userID));
}

export function useExternalLookupsAllowed(userID: string): boolean {
  const { data: capabilities } = useCapabilities(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return (
    capabilities?.features.external_lookups !== false && prefs?.external_lookups_enabled !== false
  );
}

export async function endSession(queryClient: QueryClient, signedOutUserID: string) {
  const authQuery = { queryKey: profileQuery.queryKey };
  await queryClient.cancelQueries(authQuery);
  const user = queryClient.getQueryData(profileQuery.queryKey);
  if (user && user.id !== signedOutUserID) return;
  clearActiveUserCacheStore(signedOutUserID);
  queryClient.removeQueries({
    predicate: ({ queryKey }) => queryKey[0] !== 'instance' && queryKey[0] !== 'session',
  });
  queryClient.setQueryData(profileQuery.queryKey, null);
}
