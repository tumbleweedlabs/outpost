import {
  InfiniteQueryObserver,
  QueryClient,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { extractRootTreeFolders } from './folder-tree';
import { driveListingQueryOptions, type Item } from './listing';

type Listing = components['schemas']['Listing'];

function makeItem(id: string, name: string, kind: 'folder' | 'file'): Item {
  return {
    id,
    name,
    kind,
    path: name,
    size_bytes: kind === 'folder' ? 0 : 42,
    modified_at: '2027-03-10T10:00:00Z',
    starred: false,
    hidden: false,
    ...(kind === 'folder' ? { item_count: 0, has_subfolders: false } : {}),
  } as Item;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

describe('Drive root listing deduplication', () => {
  it('issues a single root GET /api/v1/drive/items (folders_only=false) when DriveBrowser and DriveFolderTree subscribe simultaneously', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(() => queryClient.clear());

    const rootItems: Item[] = [
      makeItem('fld_files', 'Files', 'folder'),
      makeItem('fld_photos', 'Photos', 'folder'),
      makeItem('itm_readme', 'Readme.txt', 'file'),
    ];

    const calls: Array<{ path: string; init: unknown }> = [];
    const getSpy = vi.spyOn(apiClient, 'GET').mockImplementation((async (
      path: string,
      init: unknown,
    ) => {
      calls.push({ path, init });
      return {
        data: {
          items: rootItems,
          breadcrumbs: [],
          has_more: true,
          next_cursor: 'cursor-page-2',
        } as Listing,
        error: undefined,
        response: new Response(null, { status: 200 }),
      } as never;
    }) as typeof apiClient.GET);

    const userID = 'usr-1';
    // DriveBrowser subscribes with view: undefined, sort: 'name', order: 'asc', show_hidden: false
    const browserOpts = driveListingQueryOptions(userID, undefined, false, {
      view: undefined,
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    });
    // DriveFolderTree subscribes with sort: 'name', order: 'asc', show_hidden: false
    const treeOpts = driveListingQueryOptions(userID, undefined, false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    });

    expect(browserOpts.queryKey).toEqual(treeOpts.queryKey);

    const browserObserver = new InfiniteQueryObserver<
      Listing,
      Error,
      InfiniteData<Listing>,
      QueryKey,
      string | undefined
    >(queryClient, browserOpts);
    const treeObserver = new InfiniteQueryObserver<
      Listing,
      Error,
      InfiniteData<Listing>,
      QueryKey,
      string | undefined
    >(queryClient, treeOpts);

    cleanups.push(browserObserver.subscribe(() => {}));
    cleanups.push(treeObserver.subscribe(() => {}));

    await vi.waitFor(() => {
      expect(browserObserver.getCurrentResult().isSuccess).toBe(true);
      expect(treeObserver.getCurrentResult().isSuccess).toBe(true);
    });

    // Exactly ONE network request with folders_only=false (zero folders_only=true root requests).
    expect(getSpy).toHaveBeenCalledTimes(1);
    const firstCall = calls[0]!;
    expect(firstCall.path).toBe('/api/v1/drive/items');
    expect(
      (firstCall.init as { params?: { query?: Record<string, unknown> } })?.params?.query,
    ).toMatchObject({
      parent_id: undefined,
      folders_only: false,
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    });

    // DriveFolderTree extracts only folders and stops root folder pagination once a file appears.
    const treeData = treeObserver.getCurrentResult().data;
    const { folders, hasMoreRootFolders } = extractRootTreeFolders(
      treeData?.pages,
      Boolean(treeObserver.getCurrentResult().hasNextPage),
    );
    expect(folders.map((f) => f.name)).toEqual(['Files', 'Photos']);
    expect(hasMoreRootFolders).toBe(false);
  });

  it('keeps hasMoreRootFolders true when page 1 is all folders and next_cursor exists', () => {
    const pages = [
      {
        items: [makeItem('fld_1', 'Alpha', 'folder'), makeItem('fld_2', 'Beta', 'folder')],
      },
    ];
    const { folders, hasMoreRootFolders } = extractRootTreeFolders(pages, true);
    expect(folders.map((f) => f.name)).toEqual(['Alpha', 'Beta']);
    expect(hasMoreRootFolders).toBe(true);
  });
});
