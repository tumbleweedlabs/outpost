import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { requireDriveData } from '../realtime/drive-seq';

export type Item = components['schemas']['Item'];
type Listing = components['schemas']['Listing'];
type ListQuery = NonNullable<import('../api/schema').operations['listDriveItems']['parameters']['query']>;
export type DriveView = Exclude<NonNullable<ListQuery['view']>, 'folder'>;
export type DriveSort = NonNullable<ListQuery['sort']>;
export type DriveOrder = NonNullable<ListQuery['order']>;
type ViewOptions = Pick<ListQuery, 'view' | 'sort' | 'order' | 'show_hidden'>;
export type Breadcrumb = components['schemas']['Breadcrumb'];

export function isIndexing(error: unknown) {
  return error instanceof APIError && error.code === 'drive_indexing';
}

export function useListing(userID: string, folder: string | undefined, foldersOnly: boolean, options?: ViewOptions, enabled = true) {
  return useInfiniteQuery<Listing, Error, InfiniteData<Listing>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, folder ?? null, foldersOnly, options],
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ client, queryKey, signal, pageParam }): Promise<Listing> => requireDriveData(
      await apiClient.GET('/api/v1/drive/items', {
        signal,
        params: { query: { parent_id: folder, folders_only: foldersOnly, cursor: pageParam, ...options } },
      }),
      { client, queryKey, isNextPage: pageParam !== undefined, signal },
    ),
  });
}
