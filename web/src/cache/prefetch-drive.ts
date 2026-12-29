import type { InfiniteData } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { parseLatestSeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CacheRecordInput } from './types';
import {
  hasFreshCachedQuery,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type DriveItem = components['schemas']['Item'];
type DriveListing = components['schemas']['Listing'];
type DriveTagList = components['schemas']['DriveTagList'];

export const DRIVE_PREWARM_THUMBNAIL_LIMIT = 100;
export const DRIVE_RECURSIVE_CAPABILITY = 'drive_recursive_list';
const DRIVE_RECURSIVE_PAGE_LIMIT = 500;
const DRIVE_RECURSIVE_MAX_PAGES = 100;

export const driveRootListingQueryKey = (userID: string, showHidden: boolean) =>
  ['drive', userID, null, false, { sort: 'name', order: 'asc', show_hidden: showHidden }] as const;
export const driveFolderTreeBranchQueryKey = (
  userID: string,
  folderID: string,
  showHidden: boolean,
) =>
  [
    'drive',
    userID,
    folderID,
    true,
    { sort: 'name', order: 'asc', show_hidden: showHidden },
  ] as const;
export const driveRecursiveMarkerQueryKey = (userID: string, showHidden: boolean) =>
  ['drive', userID, 'list', 'recursive-tree', showHidden] as const;
export const driveRecentListingQueryKey = (userID: string, showHidden: boolean) =>
  [
    'drive',
    userID,
    null,
    false,
    { view: 'recent', sort: 'modified', order: 'desc', show_hidden: showHidden },
  ] as const;
export const driveStarredListingQueryKey = (userID: string, showHidden: boolean) =>
  [
    'drive',
    userID,
    null,
    false,
    { view: 'starred', sort: 'name', order: 'asc', show_hidden: showHidden },
  ] as const;
export const driveTagsCountQueryKey = (userID: string) =>
  ['drive', userID, 'tags', 'count', null] as const;
export const driveThumbnailQueryKey = (
  userID: string,
  item: Pick<DriveItem, 'id' | 'hidden' | 'modified_at' | 'size_bytes'>,
) =>
  ['drive', 'thumbnail', userID, item.id, item.hidden, item.modified_at, item.size_bytes] as const;

function driveItemSearchText(item: DriveItem): string {
  return [item.name, item.path, ...(item.tags ?? [])].filter(Boolean).join(' ').trim();
}

const THUMBNAIL_EXT_RE =
  /\.(?:jpe?g|png|gif|webp|avif|bmp|heic|heif|tiff?|pdf|mp4|m4v|mov|webm|mkv)$/i;

/**
 * Returns true for file items likely to have a lightweight generated thumbnail
 * (raster images, video posters, PDF covers), skipping plain text/Markdown/code
 * and never requesting full file bytes.
 */
export function isThumbnailEligibleDriveItem(
  item: Pick<DriveItem, 'kind' | 'mime_type' | 'name'>,
): boolean {
  if (item.kind !== 'file') return false;
  const mime = item.mime_type?.toLowerCase() ?? '';
  if (mime) {
    if (mime === 'image/svg+xml') return false;
    if (mime.startsWith('image/') || mime.startsWith('video/') || mime === 'application/pdf') {
      return true;
    }
    return false;
  }
  return THUMBNAIL_EXT_RE.test(item.name);
}

function buildThumbnailURL(item: Pick<DriveItem, 'id' | 'hidden'>): string {
  const path = `/api/v1/drive/items/${encodeURIComponent(item.id)}/thumbnail`;
  return item.hidden ? `${path}?show_hidden=true` : path;
}

export function createDriveWarmupTasks(): WarmupTask[] {
  // Preserve recursive pagination across navigation aborts so large trees
  // resume from the last completed cursor instead of restarting at page 1.
  const recursiveProgress: {
    showHidden?: boolean;
    allItems: DriveItem[];
    cursor: string | undefined;
    pageCount: number;
    started: boolean;
    maxSeq: bigint | undefined;
  } = { allItems: [], cursor: undefined, pageCount: 0, started: false, maxSeq: undefined };

  return [
    {
      id: 'drive:root',
      app: 'drive',
      kind: 'metadata',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const showHidden = Boolean(ctx.getPreferences()?.show_hidden_files);
        const key = driveRootListingQueryKey(ctx.userID, showHidden);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/drive/items', {
            signal: reqSignal,
            params: {
              query: {
                folders_only: false,
                sort: 'name',
                order: 'asc',
                show_hidden: showHidden,
              },
            },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        const infinite: InfiniteData<DriveListing, string | undefined> = {
          pages: [fetched.page],
          pageParams: [undefined],
        };
        ctx.commitQueryData('drive', key, infinite, { response: fetched.response });
      },
    },
    {
      id: 'drive:recursive-tree',
      app: 'drive',
      kind: 'metadata',
      order: 1,
      async run(ctx: WarmupTaskContext) {
        const caps = ctx.getCapabilities();
        if (caps && !ctx.hasCapability(DRIVE_RECURSIVE_CAPABILITY)) return;

        const showHidden = Boolean(ctx.getPreferences()?.show_hidden_files);
        const markerKey = driveRecursiveMarkerQueryKey(ctx.userID, showHidden);
        if (hasFreshCachedQuery(ctx.queryClient, markerKey)) return;

        if (recursiveProgress.showHidden !== showHidden) {
          recursiveProgress.showHidden = showHidden;
          recursiveProgress.allItems = [];
          recursiveProgress.cursor = undefined;
          recursiveProgress.pageCount = 0;
          recursiveProgress.started = false;
          recursiveProgress.maxSeq = undefined;
        }

        while (
          (!recursiveProgress.started || recursiveProgress.cursor) &&
          recursiveProgress.pageCount < DRIVE_RECURSIVE_MAX_PAGES
        ) {
          throwIfAborted(ctx.signal);
          const pageCursor = recursiveProgress.cursor;
          const page = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/drive/items', {
              signal: reqSignal,
              params: {
                query: {
                  recursive: true,
                  limit: DRIVE_RECURSIVE_PAGE_LIMIT,
                  ...(showHidden ? { show_hidden: true } : {}),
                  ...(pageCursor ? { cursor: pageCursor } : {}),
                },
              },
            });
            const data = requireData(res);
            const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
            if (
              seq !== undefined &&
              (recursiveProgress.maxSeq === undefined || seq > recursiveProgress.maxSeq)
            ) {
              recursiveProgress.maxSeq = seq;
            }
            return data;
          });
          recursiveProgress.started = true;
          recursiveProgress.allItems.push(...(page.items ?? []));
          recursiveProgress.cursor = page.next_cursor ?? undefined;
          recursiveProgress.pageCount += 1;
        }

        throwIfAborted(ctx.signal);

        const completeTree = !recursiveProgress.cursor;
        const allItems = recursiveProgress.allItems;

        // Commit freshness marker first (guards against stale mid-fetch invalidations).
        const committed = ctx.commitQueryData(
          'drive',
          markerKey,
          { complete: completeTree, count: allItems.length },
          { responseSeq: recursiveProgress.maxSeq, skipBroadcast: true },
        );
        if (!committed) return;

        // Only seed DriveFolderTree branch queries (with `has_more: false`) when
        // the recursive cursor was genuinely exhausted, including empty branches
        // for leaf folders so expanding any folder needs 0 extra requests.
        if (completeTree) {
          const allFolderIDs = new Set<string>();
          const subfoldersByParent = new Map<string, DriveItem[]>();
          for (const item of allItems) {
            if (item.kind !== 'folder') continue;
            allFolderIDs.add(item.id);
            if (!item.parent_id) continue;
            const list = subfoldersByParent.get(item.parent_id) ?? [];
            list.push(item);
            subfoldersByParent.set(item.parent_id, list);
          }
          for (const folderID of allFolderIDs) {
            const branchKey = driveFolderTreeBranchQueryKey(ctx.userID, folderID, showHidden);
            if (hasFreshCachedQuery(ctx.queryClient, branchKey)) continue;
            const folders = (subfoldersByParent.get(folderID) ?? [])
              .map((folder) => ({
                ...folder,
                has_subfolders: (subfoldersByParent.get(folder.id)?.length ?? 0) > 0,
              }))
              .sort((a, b) => a.name.localeCompare(b.name));
            const listing: DriveListing = {
              items: folders,
              breadcrumbs: [],
              has_more: false,
              next_cursor: null,
            };
            ctx.commitQueryData<InfiniteData<DriveListing, string | undefined>>(
              'drive',
              branchKey,
              { pages: [listing], pageParams: [undefined] },
              { responseSeq: recursiveProgress.maxSeq },
            );
          }
        }

        // Persist structured Drive item records into IndexedDB for local Unified Search.
        const store = ctx.getStore();
        if (store && !store.isDisabled() && allItems.length > 0) {
          const records: CacheRecordInput[] = allItems.map((item) => ({
            app: 'drive',
            entityType: 'item',
            id: item.id,
            tier: 'core_metadata',
            data: item,
            searchText: driveItemSearchText(item),
          }));
          await store.putRecords(records, store.getGeneration()).catch(() => undefined);
        }
      },
    },
    {
      id: 'drive:recent',
      app: 'drive',
      kind: 'metadata',
      order: 2,
      async run(ctx: WarmupTaskContext) {
        const showHidden = Boolean(ctx.getPreferences()?.show_hidden_files);
        const key = driveRecentListingQueryKey(ctx.userID, showHidden);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/drive/items', {
            signal: reqSignal,
            params: {
              query: {
                folders_only: false,
                view: 'recent',
                sort: 'modified',
                order: 'desc',
                show_hidden: showHidden,
              },
            },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData<InfiniteData<DriveListing, string | undefined>>(
          'drive',
          key,
          { pages: [fetched.page], pageParams: [undefined] },
          { response: fetched.response },
        );
      },
    },
    {
      id: 'drive:starred',
      app: 'drive',
      kind: 'metadata',
      order: 3,
      async run(ctx: WarmupTaskContext) {
        const showHidden = Boolean(ctx.getPreferences()?.show_hidden_files);
        const key = driveStarredListingQueryKey(ctx.userID, showHidden);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/drive/items', {
            signal: reqSignal,
            params: {
              query: {
                folders_only: false,
                view: 'starred',
                sort: 'name',
                order: 'asc',
                show_hidden: showHidden,
              },
            },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData<InfiniteData<DriveListing, string | undefined>>(
          'drive',
          key,
          { pages: [fetched.page], pageParams: [undefined] },
          { response: fetched.response },
        );
      },
    },
    {
      id: 'drive:tags',
      app: 'drive',
      kind: 'metadata',
      order: 4,
      async run(ctx: WarmupTaskContext) {
        const key = driveTagsCountQueryKey(ctx.userID);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/drive/tags', {
            signal: reqSignal,
            params: { query: { sort: 'count' } },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData<InfiniteData<DriveTagList, string | undefined>>(
          'drive',
          key,
          { pages: [fetched.page], pageParams: [undefined] },
          { response: fetched.response },
        );
      },
    },
    {
      id: 'drive:thumbnails-plan',
      app: 'drive',
      kind: 'body',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const showHidden = Boolean(ctx.getPreferences()?.show_hidden_files);
        const sourceKeys = [
          driveRootListingQueryKey(ctx.userID, showHidden),
          driveRecentListingQueryKey(ctx.userID, showHidden),
          driveStarredListingQueryKey(ctx.userID, showHidden),
        ];

        const targets: DriveItem[] = [];
        const seen = new Set<string>();
        for (const key of sourceKeys) {
          const data = ctx.queryClient.getQueryData<InfiniteData<DriveListing>>(key);
          for (const page of data?.pages ?? []) {
            for (const item of page.items ?? []) {
              if (targets.length >= DRIVE_PREWARM_THUMBNAIL_LIMIT) break;
              if (!isThumbnailEligibleDriveItem(item)) continue;
              if (seen.has(item.id)) continue;
              seen.add(item.id);
              targets.push(item);
            }
            if (targets.length >= DRIVE_PREWARM_THUMBNAIL_LIMIT) break;
          }
          if (targets.length >= DRIVE_PREWARM_THUMBNAIL_LIMIT) break;
        }

        targets.forEach((item, idx) => {
          ctx.enqueue({
            id: `drive:thumb:${item.id}`,
            app: 'drive',
            kind: 'body',
            order: idx + 1,
            async run(thumbCtx) {
              const thumbKey = driveThumbnailQueryKey(thumbCtx.userID, item);
              if (hasFreshCachedQuery(thumbCtx.queryClient, thumbKey)) return;

              const blob = await thumbCtx.runRequest(async (reqSignal) => {
                const response = await fetch(buildThumbnailURL(item), {
                  credentials: 'same-origin',
                  signal: reqSignal,
                });
                if (response.status === 200) return await response.blob();
                await response.body?.cancel();
                return null;
              });
              throwIfAborted(thumbCtx.signal);
              if (blob) {
                thumbCtx.commitQueryData('drive', thumbKey, blob);
              }
            },
          });
        });
      },
    },
  ];
}
