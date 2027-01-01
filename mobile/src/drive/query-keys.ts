import type { DriveOrder, DriveSearchSort, DriveSort } from './types';

/**
 * TanStack Query keys rooted under `['drive']` so `mobile/src/sync/invalidation.ts`
 * (`case 'drive': return [['drive'], ['notes'], ['tags'], ['storage-usage']]`)
 * refreshes automatically via delta sync (`/api/v1/sync/changes`) and foreground
 * SSE (`item.changed`).
 *
 * Kept free of React, React Native, Expo, TanStack Query, `screens/`, and
 * `sync/` imports so read-through stores, prefetch adapters, and Node tests
 * share one canonical key factory.
 */
export const driveQueryKeys = {
  all: ['drive'] as const,
  listing: (
    view: 'folder' | 'recent' | 'starred',
    folderId: string | null,
    sort: DriveSort,
    order: DriveOrder,
    showHidden: boolean,
  ) => ['drive', 'listing', view, folderId ?? 'root', sort, order, showHidden] as const,
  folders: (parentId: string | null, showHidden: boolean) =>
    ['drive', 'folders', parentId ?? 'root', showHidden] as const,
  tagged: (tag: string, showHidden: boolean, sort: DriveSearchSort) =>
    ['drive', 'tagged', tag, showHidden, sort] as const,
  tags: ['drive', 'tags'] as const,
  trash: ['drive', 'trash'] as const,
  item: (id: string) => ['drive', 'item', id] as const,
  jobs: ['drive', 'jobs'] as const,
} as const;

/** Shared with Settings, Calendar and the shell badges. */
export const DRIVE_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;
