import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { requireDriveData } from '../realtime/drive-seq';

export type Item = components['schemas']['Item'];
type Listing = components['schemas']['Listing'];
type ListQuery = NonNullable<
  import('../api/schema').operations['listDriveItems']['parameters']['query']
>;
export type DriveView = Exclude<NonNullable<ListQuery['view']>, 'folder'>;
export type DriveSort = NonNullable<ListQuery['sort']>;
export type DriveOrder = NonNullable<ListQuery['order']>;
type ViewOptions = Pick<ListQuery, 'view' | 'sort' | 'order' | 'show_hidden'>;
export type Breadcrumb = components['schemas']['Breadcrumb'];

export function isIndexing(error: unknown) {
  return error instanceof APIError && error.code === 'drive_indexing';
}

function normalizeListingOptions(options?: ViewOptions): ViewOptions | undefined {
  if (!options) return undefined;
  const normalized: ViewOptions = {};
  if (options.view !== undefined) normalized.view = options.view;
  if (options.sort !== undefined) normalized.sort = options.sort;
  if (options.order !== undefined) normalized.order = options.order;
  if (options.show_hidden !== undefined) normalized.show_hidden = options.show_hidden;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function driveListingQueryOptions(
  userID: string,
  folder: string | undefined,
  foldersOnly: boolean,
  options?: ViewOptions,
) {
  const normalizedOptions = normalizeListingOptions(options);
  return {
    queryKey: ['drive', userID, folder ?? null, foldersOnly, normalizedOptions] as QueryKey,
    initialPageParam: undefined as string | undefined,
    retry: (failureCount: number, error: Error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query: { state: { error: Error | null } }) =>
      (isIndexing(query.state.error) ? 1000 : false) as number | false,
    getNextPageParam: (page: Listing) => page.next_cursor ?? undefined,
    queryFn: async ({
      client,
      queryKey,
      signal,
      pageParam,
    }: {
      client: import('@tanstack/react-query').QueryClient;
      queryKey: QueryKey;
      signal: AbortSignal;
      pageParam: string | undefined;
    }): Promise<Listing> =>
      requireDriveData(
        await apiClient.GET('/api/v1/drive/items', {
          signal,
          params: {
            query: {
              parent_id: folder,
              folders_only: foldersOnly,
              cursor: pageParam,
              ...normalizedOptions,
            },
          },
        }),
        { client, queryKey, isNextPage: pageParam !== undefined, signal },
      ),
  };
}

export function useListing(
  userID: string,
  folder: string | undefined,
  foldersOnly: boolean,
  options?: ViewOptions,
  enabled = true,
) {
  return useInfiniteQuery<Listing, Error, InfiniteData<Listing>, QueryKey, string | undefined>({
    ...driveListingQueryOptions(userID, folder, foldersOnly, options),
    enabled,
  });
}
