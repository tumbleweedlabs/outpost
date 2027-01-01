import type { components } from '@outpost/api-client';

/**
 * Framework-free Drive API/domain resource types, request error, and pure
 * sorting/search helpers.
 *
 * Kept free of React, React Native, Expo, TanStack Query, `screens/`, and
 * `sync/` imports so read-through stores, queue/replay helpers, UI screens,
 * and pure-Node tests can share one canonical Drive domain module.
 */

export type DriveItem = components['schemas']['Item'];
export type DriveBreadcrumb = components['schemas']['Breadcrumb'];
export type DriveListing = components['schemas']['Listing'];
export type DriveTrashItem = components['schemas']['TrashItem'];
export type DriveTrashListing = components['schemas']['TrashListing'];
export type DriveTag = components['schemas']['DriveTag'];
export type DriveS3Job = components['schemas']['S3JobActivity'];
export type DriveSearchHit = components['schemas']['SearchHit'];

export type DriveSort = 'name' | 'modified' | 'size' | 'type';
export type DriveOrder = 'asc' | 'desc';
/** A folder's saved layout: `default` follows the synced Drive default. */
export type DriveFolderLayout = 'default' | 'list' | 'grid';
/** `GET /api/v1/drive/search` sort values. */
export type DriveSearchSort = 'name' | 'newest' | 'oldest' | 'size';

/** A failed Drive call, with the server's plain-language `detail` when it sent one. */
export class DriveRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = 'DriveRequestError';
    this.status = status;
    this.code = code;
  }
}

/** File extension (lower case, no dot), `''` for folders and names without one. */
export function driveItemExtension(item: Pick<DriveItem, 'kind' | 'name'>): string {
  if (item.kind === 'folder') {
    return '';
  }
  const dot = item.name.lastIndexOf('.');
  return dot > 0 && dot < item.name.length - 1 ? item.name.slice(dot + 1).toLowerCase() : '';
}

/** Converts a `GET /api/v1/drive/search` hit (tag views) into a browser row. */
export function searchHitToDriveItem(hit: DriveSearchHit): DriveItem {
  return {
    id: hit.id,
    kind: hit.kind,
    name: hit.name,
    path: hit.path,
    hidden: hit.hidden,
    starred: hit.starred,
    size_bytes: hit.size_bytes,
    ...(hit.parent_id ? { parent_id: hit.parent_id } : {}),
    ...(hit.modified_at ? { modified_at: hit.modified_at } : {}),
    tags: hit.tags ?? [],
  };
}

/** The server search order closest to Drive's Sort + direction (Type sorts by name first). */
export function driveSearchSortFor(sort: DriveSort, order: DriveOrder): DriveSearchSort {
  if (sort === 'modified') {
    return order === 'desc' ? 'newest' : 'oldest';
  }
  return sort === 'size' ? 'size' : 'name';
}

/**
 * Sorts rows the way Drive listings do (folders first) for cached/offline reads
 * and views the server cannot sort, such as Offline and Shared.
 */
export function sortDriveItems(
  items: readonly DriveItem[],
  sort: DriveSort,
  order: DriveOrder,
): DriveItem[] {
  const direction = order === 'desc' ? -1 : 1;
  const byName = (a: DriveItem, b: DriveItem) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  return [...items].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'folder' ? -1 : 1;
    }
    let result = 0;
    if (sort === 'modified') {
      result = (Date.parse(a.modified_at ?? '') || 0) - (Date.parse(b.modified_at ?? '') || 0);
    } else if (sort === 'size') {
      result = (a.size_bytes ?? 0) - (b.size_bytes ?? 0);
    } else if (sort === 'type') {
      result = driveItemExtension(a).localeCompare(driveItemExtension(b));
    }
    if (result === 0) {
      result = byName(a, b);
    }
    return result * direction;
  });
}
