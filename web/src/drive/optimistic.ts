import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, checkResponse } from '../api/result';
import type { components } from '../api/schema';
import { closeToast, showToast } from '../components/ui/toast';
import { formatBulkTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import {
  claimSharedToastToken,
  driveNotesOptimisticScope,
  isLatestSharedToastToken,
  type OptimisticTransform,
} from '../lib/optimistic';
import type { Breadcrumb, Item } from './listing';
import { runDriveAction } from './organize';
import type { SearchHit, SearchResults } from './search-query';

type Listing = components['schemas']['Listing'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDriveListingQueryKey(queryKey: QueryKey, userID: string): boolean {
  return (
    queryKey[0] === 'drive' &&
    queryKey[1] === userID &&
    (queryKey[2] === null || typeof queryKey[2] === 'string') &&
    typeof queryKey[3] === 'boolean'
  );
}

function isDriveSearchQueryKey(queryKey: QueryKey, userID: string): boolean {
  return (
    queryKey[0] === 'drive' &&
    queryKey[1] === userID &&
    (queryKey[2] === 'search' || queryKey[2] === 'folder-picker-search')
  );
}

function isDriveSingleItemQueryKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'drive' && queryKey[1] === userID && queryKey[2] === 'item';
}

function isDriveTrashQueryKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'drive' && queryKey[1] === userID && queryKey[2] === 'trash';
}

function getListingOptions(
  queryKey: QueryKey,
): { view?: string; show_hidden?: boolean } | undefined {
  const raw = queryKey[4];
  return isRecord(raw) ? (raw as { view?: string; show_hidden?: boolean }) : undefined;
}

function replaceLastPathSegment(path: string, nextName: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? nextName : `${path.slice(0, slash + 1)}${nextName}`;
}

function replacePathPrefix(path: string, oldPrefix: string, newPrefix: string): string {
  if (path === oldPrefix) return newPrefix;
  if (oldPrefix && path.startsWith(`${oldPrefix}/`)) {
    return `${newPrefix}${path.slice(oldPrefix.length)}`;
  }
  return path;
}

function mapInfiniteListingPages(
  data: InfiniteData<Listing>,
  mapPage: (page: Listing, pageIndex: number) => Listing,
): InfiniteData<Listing> {
  let changed = false;
  const pages = data.pages.map((page, index) => {
    const next = mapPage(page, index);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? { ...data, pages } : data;
}

function mapInfiniteSearchPages(
  data: InfiniteData<SearchResults>,
  mapPage: (page: SearchResults, pageIndex: number) => SearchResults,
): InfiniteData<SearchResults> {
  let changed = false;
  const pages = data.pages.map((page, index) => {
    const next = mapPage(page, index);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? { ...data, pages } : data;
}

function adjustTotalCount<T extends { total_count?: number }>(page: T, removed: number): T {
  if (removed <= 0 || typeof page.total_count !== 'number') return page;
  return { ...page, total_count: Math.max(0, page.total_count - removed) };
}

/**
 * Resolves a destination folder's path and display name from already-cached
 * Drive queries so optimistic moves update paths and toasts immediately.
 */
export function resolveCachedDriveFolderInfo(
  queryClient: QueryClient,
  userID: string,
  destinationID: string | undefined,
): { name: string; path: string } {
  if (!destinationID) return { name: 'All files', path: '' };
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: ['drive', userID] })) {
    if (!data || isDriveTrashQueryKey(queryKey, userID)) continue;
    if (isDriveListingQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<Listing>;
      for (const page of inf.pages) {
        const crumb = page.breadcrumbs?.find((c) => c.id === destinationID);
        if (crumb) {
          const idx = page.breadcrumbs!.indexOf(crumb);
          const fullPath = page
            .breadcrumbs!.slice(0, idx + 1)
            .map((c) => c.name)
            .join('/');
          return { name: crumb.name, path: fullPath };
        }
        const hit = page.items?.find((item) => item.id === destinationID);
        if (hit) return { name: hit.name, path: hit.path };
      }
    } else if (isDriveSearchQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchResults>;
      for (const page of inf.pages) {
        const hit = page.items?.find((item) => item.id === destinationID);
        if (hit) return { name: hit.name, path: hit.path };
      }
    }
  }
  return { name: 'the folder', path: '' };
}

export function createDriveStarTransform(
  userID: string,
  items: readonly Item[],
  starred: boolean,
): OptimisticTransform {
  const targetIDs = new Set(items.map((item) => item.id));
  const itemsByID = new Map(items.map((item) => [item.id, item]));

  return (queryKey, data) => {
    if (!data || isDriveTrashQueryKey(queryKey, userID)) return data;

    if (isDriveSingleItemQueryKey(queryKey, userID)) {
      const item = data as Item;
      return targetIDs.has(item.id) && item.starred !== starred ? { ...item, starred } : data;
    }

    if (isDriveListingQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<Listing>;
      const opts = getListingOptions(queryKey);
      const isStarredView = opts?.view === 'starred';
      const foldersOnly = queryKey[3] === true;
      const showHidden = Boolean(opts?.show_hidden);
      const existingIDs =
        isStarredView && starred
          ? new Set(inf.pages.flatMap((p) => (p.items ?? []).map((i) => i.id)))
          : null;

      return mapInfiniteListingPages(inf, (page, pageIndex) => {
        const list = page.items ?? [];
        let pageChanged = false;
        let nextItems: Item[];
        if (isStarredView && !starred) {
          nextItems = list.filter((item) => {
            if (targetIDs.has(item.id)) {
              pageChanged = true;
              return false;
            }
            return true;
          });
        } else {
          nextItems = list.map((item) => {
            if (!targetIDs.has(item.id) || item.starred === starred) return item;
            pageChanged = true;
            return { ...item, starred };
          });
          if (isStarredView && starred && pageIndex === 0 && existingIDs) {
            const toPrepend: Item[] = [];
            for (const item of itemsByID.values()) {
              if (existingIDs.has(item.id)) continue;
              if (foldersOnly && item.kind !== 'folder') continue;
              if (!showHidden && item.hidden) continue;
              toPrepend.push({ ...item, starred: true });
            }
            if (toPrepend.length > 0) {
              nextItems = [...toPrepend, ...nextItems];
              pageChanged = true;
            }
          }
        }
        return pageChanged ? { ...page, items: nextItems } : page;
      });
    }

    if (isDriveSearchQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchResults>;
      return mapInfiniteSearchPages(inf, (page) => {
        const list = page.items ?? [];
        let pageChanged = false;
        const nextItems = list.map((hit) => {
          if (!targetIDs.has(hit.id) || hit.starred === starred) return hit;
          pageChanged = true;
          return { ...hit, starred };
        });
        return pageChanged ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export function createDriveRenameTransform(
  userID: string,
  target: Pick<Item, 'id' | 'kind' | 'name' | 'path'>,
  nextName: string,
): OptimisticTransform {
  const nextPath = replaceLastPathSegment(target.path, nextName);
  const nextHidden = nextName.startsWith('.');
  const isFolder = target.kind === 'folder';

  const patchItem = <T extends Pick<Item, 'id' | 'name' | 'path' | 'hidden'>>(item: T): T => {
    if (item.id === target.id) {
      return { ...item, name: nextName, path: nextPath, hidden: nextHidden };
    }
    if (isFolder && item.path.startsWith(`${target.path}/`)) {
      return { ...item, path: replacePathPrefix(item.path, target.path, nextPath) };
    }
    return item;
  };

  return (queryKey, data) => {
    if (!data || isDriveTrashQueryKey(queryKey, userID)) return data;

    if (isDriveSingleItemQueryKey(queryKey, userID)) {
      const item = data as Item;
      return patchItem(item);
    }

    if (isDriveListingQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<Listing>;
      const opts = getListingOptions(queryKey);
      const showHidden = Boolean(opts?.show_hidden);
      return mapInfiniteListingPages(inf, (page) => {
        let changed = false;
        let nextBreadcrumbs: Breadcrumb[] | null = page.breadcrumbs;
        if (page.breadcrumbs?.some((c) => c.id === target.id)) {
          changed = true;
          nextBreadcrumbs = page.breadcrumbs.map((c) =>
            c.id === target.id ? { ...c, name: nextName, hidden: nextHidden } : c,
          );
        }
        const list = page.items ?? [];
        const nextItems: Item[] = [];
        for (const item of list) {
          const patched = patchItem(item);
          if (patched !== item) changed = true;
          if (patched.id === target.id && nextHidden && !showHidden) {
            changed = true;
            continue;
          }
          nextItems.push(patched);
        }
        return changed ? { ...page, breadcrumbs: nextBreadcrumbs, items: nextItems } : page;
      });
    }

    if (isDriveSearchQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchResults>;
      return mapInfiniteSearchPages(inf, (page) => {
        const list = page.items ?? [];
        let changed = false;
        const nextItems = list.map((hit: SearchHit) => {
          const patched = patchItem(hit);
          if (patched !== hit) {
            changed = true;
            return {
              ...patched,
              name_highlight:
                patched.id === target.id ? { text: nextName, spans: [] } : hit.name_highlight,
              path_highlight: { text: patched.path, spans: [] },
            };
          }
          return hit;
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export function createDriveMoveTransform(
  userID: string,
  items: readonly Item[],
  destinationID: string | undefined,
  destinationPath?: string,
): OptimisticTransform {
  const destKey = destinationID ?? null;
  const targetIDs = new Set(items.map((item) => item.id));
  const itemsByID = new Map(items.map((item) => [item.id, item]));
  const movedFolders = items.filter((item) => item.kind === 'folder');

  const computeMovedPath = (item: Pick<Item, 'name' | 'path'>): string => {
    if (destinationID === undefined) return item.name;
    if (destinationPath) return `${destinationPath}/${item.name}`;
    return item.path;
  };

  const destBreadcrumbs: Breadcrumb[] | null =
    destinationID === undefined
      ? []
      : destinationPath
        ? destinationPath
            .split('/')
            .filter(Boolean)
            .map((name, idx, arr) => ({
              id: idx === arr.length - 1 ? destinationID : '',
              name,
              hidden: name.startsWith('.'),
            }))
        : null;

  const patchBreadcrumbs = (breadcrumbs: Breadcrumb[] | null): Breadcrumb[] | null => {
    if (!breadcrumbs || movedFolders.length === 0 || destBreadcrumbs === null) return breadcrumbs;
    const hitIdx = breadcrumbs.findIndex((crumb) => movedFolders.some((f) => f.id === crumb.id));
    if (hitIdx < 0) return breadcrumbs;
    return [...destBreadcrumbs, ...breadcrumbs.slice(hitIdx)];
  };

  const patchMovedItem = <T extends Pick<Item, 'id' | 'name' | 'path' | 'parent_id'>>(
    item: T,
  ): T => {
    if (targetIDs.has(item.id)) {
      return {
        ...item,
        parent_id: destinationID ?? '',
        path: computeMovedPath(item),
      };
    }
    for (const folder of movedFolders) {
      if (item.path.startsWith(`${folder.path}/`)) {
        const newFolderPath = computeMovedPath(folder);
        return { ...item, path: replacePathPrefix(item.path, folder.path, newFolderPath) };
      }
    }
    return item;
  };

  return (queryKey, data) => {
    if (!data || isDriveTrashQueryKey(queryKey, userID)) return data;

    if (isDriveSingleItemQueryKey(queryKey, userID)) {
      return patchMovedItem(data as Item);
    }

    if (isDriveListingQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<Listing>;
      const folderKey = queryKey[2] as string | null;
      const foldersOnly = queryKey[3] === true;
      const opts = getListingOptions(queryKey);
      const view = opts?.view;
      const showHidden = Boolean(opts?.show_hidden);
      const isFolderListing = !view || view === 'folder';
      const isDestinationListing = isFolderListing && folderKey === destKey;
      const existingIDs = isDestinationListing
        ? new Set(inf.pages.flatMap((p) => (p.items ?? []).map((i) => i.id)))
        : null;

      return mapInfiniteListingPages(inf, (page, pageIndex) => {
        const list = page.items ?? [];
        let changed = false;

        if (isFolderListing && !isDestinationListing) {
          const nextBreadcrumbs = patchBreadcrumbs(page.breadcrumbs);
          if (nextBreadcrumbs !== page.breadcrumbs) changed = true;
          const nextItems: Item[] = [];
          for (const item of list) {
            if (targetIDs.has(item.id)) {
              changed = true;
              continue;
            }
            const patched = patchMovedItem(item);
            if (patched !== item) changed = true;
            nextItems.push(patched);
          }
          return changed ? { ...page, breadcrumbs: nextBreadcrumbs, items: nextItems } : page;
        }

        let nextItems = list.map((item) => {
          const patched = patchMovedItem(item);
          if (patched !== item) changed = true;
          return patched;
        });

        if (isDestinationListing && pageIndex === 0 && existingIDs) {
          const toInsert: Item[] = [];
          for (const item of itemsByID.values()) {
            if (existingIDs.has(item.id)) continue;
            if (foldersOnly && item.kind !== 'folder') continue;
            if (!showHidden && item.hidden) continue;
            toInsert.push(patchMovedItem(item));
          }
          if (toInsert.length > 0) {
            nextItems = [...toInsert, ...nextItems];
            changed = true;
          }
        }
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    if (isDriveSearchQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchResults>;
      return mapInfiniteSearchPages(inf, (page) => {
        const list = page.items ?? [];
        let changed = false;
        const nextItems = list.map((hit: SearchHit) => {
          const patched = patchMovedItem(hit);
          if (patched !== hit) {
            changed = true;
            return {
              ...patched,
              path_highlight: { text: patched.path, spans: [] },
            };
          }
          return hit;
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export function createDriveTrashTransform(
  userID: string,
  items: readonly Pick<Item, 'id' | 'kind' | 'path'>[],
): OptimisticTransform {
  const targetIDs = new Set(items.map((item) => item.id));
  const folderPaths = items
    .filter((item) => item.kind === 'folder' && item.path)
    .map((item) => item.path);

  const isTrashed = (item: Pick<Item, 'id' | 'path'>): boolean =>
    targetIDs.has(item.id) ||
    folderPaths.some((prefix) => item.path === prefix || item.path.startsWith(`${prefix}/`));

  return (queryKey, data) => {
    if (!data || isDriveTrashQueryKey(queryKey, userID)) return data;

    if (isDriveListingQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<Listing>;
      return mapInfiniteListingPages(inf, (page) => {
        const list = page.items ?? [];
        const nextItems = list.filter((item) => !isTrashed(item));
        return nextItems.length !== list.length ? { ...page, items: nextItems } : page;
      });
    }

    if (isDriveSearchQueryKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchResults>;
      return mapInfiniteSearchPages(inf, (page) => {
        const list = page.items ?? [];
        const nextItems = list.filter((hit) => !isTrashed(hit));
        const removed = list.length - nextItems.length;
        return removed > 0 ? adjustTotalCount({ ...page, items: nextItems }, removed) : page;
      });
    }

    return data;
  };
}

export function beginDriveOptimistic(
  queryClient: QueryClient,
  userID: string,
  apply: OptimisticTransform,
) {
  return driveNotesOptimisticScope(queryClient, userID).begin({
    prefixes: [['drive', userID]],
    apply,
  });
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof APIError || error instanceof Error ? error.message : fallback;
}

/**
 * Optimistically stars or unstars one or more Drive items, committing on server
 * confirmation or rolling back with an error toast on rejection.
 */
export async function executeOptimisticDriveStar(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly items: readonly Item[];
    readonly starred: boolean;
    readonly showHidden?: boolean;
  },
): Promise<boolean> {
  const { items, starred, showHidden } = options;
  const scope = driveNotesOptimisticScope(queryClient, userID);
  const tx = beginDriveOptimistic(
    queryClient,
    userID,
    createDriveStarTransform(userID, items, starred),
  );
  const invalidateDrive = () => queryClient.invalidateQueries({ queryKey: ['drive', userID] });
  try {
    await scope.serialize(
      items.map((item) => `drive:star:${item.id}`),
      async () => {
        checkResponse(
          await apiClient.PUT('/api/v1/drive/items/stars', {
            body: { item_ids: items.map((item) => item.id), starred, show_hidden: showHidden },
          }),
        );
      },
    );
    tx.commit({ onIdle: invalidateDrive });
    return true;
  } catch (error) {
    tx.rollback({ onIdle: invalidateDrive });
    const verb = starred ? 'star' : 'unstar';
    const label = items.length === 1 ? `“${items[0]!.name}”` : `${items.length} items`;
    showToast({
      tone: 'error',
      message: `Could not ${verb} ${label}`,
      detail: error instanceof APIError || error instanceof Error ? error.message : undefined,
    });
    return false;
  }
}

/**
 * Optimistically renames a Drive file or folder, committing on server
 * confirmation or rolling back with an error toast on rejection.
 */
export async function executeOptimisticDriveRename(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly item: Item;
    readonly nextName: string;
    readonly onNotice?: (message: string) => void;
    readonly onRollback?: (detail: string) => void;
  },
): Promise<boolean> {
  const { item, nextName, onNotice, onRollback } = options;
  const tx = beginDriveOptimistic(
    queryClient,
    userID,
    createDriveRenameTransform(userID, item, nextName),
  );
  const invalidateDrive = () => queryClient.invalidateQueries({ queryKey: ['drive', userID] });
  try {
    const outcome = await runDriveAction({ kind: 'rename', item }, nextName);
    const queued = !outcome.item;
    tx.commit({
      onIdle: queued ? undefined : invalidateDrive,
    });
    if (outcome.message) onNotice?.(outcome.message);
    return true;
  } catch (error) {
    tx.rollback({ onIdle: invalidateDrive });
    const detail = errorMessage(error, 'Could not save the name. Try again.');
    showToast({
      tone: 'error',
      message: `Could not rename “${item.name}”`,
      detail,
    });
    onRollback?.(detail);
    return false;
  }
}

/**
 * Optimistically moves one or more Drive items to `destination`, updating the
 * undo toast in-place on confirmation or rolling back with an error toast on failure.
 */
export async function executeOptimisticDriveMove(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly items: readonly Item[];
    readonly destination?: string;
    readonly toastID: string;
    readonly runUndo?: (undo: () => Promise<string | void>) => void;
  },
): Promise<boolean> {
  const { items, destination, toastID, runUndo } = options;
  const destInfo = resolveCachedDriveFolderInfo(queryClient, userID, destination);
  const tx = beginDriveOptimistic(
    queryClient,
    userID,
    createDriveMoveTransform(userID, items, destination, destInfo.path),
  );
  const toastToken = claimSharedToastToken(toastID);
  const label = items.length === 1 ? items[0]!.name : `${items.length} items`;
  let undoTriggered = false;
  let resolveDone!: (undo?: () => Promise<string | void>) => void;
  const donePromise = new Promise<(() => Promise<string | void>) | undefined>((resolve) => {
    resolveDone = resolve;
  });
  showToast({
    id: toastID,
    message: `${label} moved to ${destInfo.name}`,
    action: runUndo
      ? {
          label: 'Undo',
          run: () => {
            undoTriggered = true;
            void donePromise.then((undo) => {
              if (undo) runUndo(undo);
            });
          },
        }
      : undefined,
  });

  const invalidateDrive = () => queryClient.invalidateQueries({ queryKey: ['drive', userID] });
  try {
    const outcome = await runDriveAction({ kind: 'move', items: [...items] }, destination);
    const queued = !outcome.undo;
    tx.commit({
      onIdle: queued ? undefined : invalidateDrive,
    });
    resolveDone(outcome.undo);
    if (!undoTriggered && isLatestSharedToastToken(toastID, toastToken)) {
      const undo = outcome.undo;
      showToast({
        id: toastID,
        message: outcome.message,
        titleParts: outcome.titleParts,
        detail: outcome.detail,
        action: undo && runUndo ? { label: 'Undo', run: () => runUndo(undo) } : undefined,
      });
    }
    return true;
  } catch (error) {
    resolveDone(undefined);
    tx.rollback({ onIdle: invalidateDrive });
    if (isLatestSharedToastToken(toastID, toastToken)) {
      closeToast(toastID);
    }
    showToast({
      tone: 'error',
      message: `Could not move ${items.length === 1 ? `“${items[0]!.name}”` : `${items.length} items`}`,
      detail: errorMessage(error, 'The storage operation failed. Try again.'),
    });
    return false;
  }
}

/**
 * Optimistically moves one or more Drive items to Trash, updating the undo
 * toast in-place on confirmation or rolling back with an error toast on failure.
 */
export async function executeOptimisticDriveTrash(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly items: readonly Item[];
    readonly toastID: string;
    readonly runUndo?: (undo: () => Promise<string | void>) => void;
    readonly onConfirmed?: () => void;
  },
): Promise<boolean> {
  const { items, toastID, runUndo, onConfirmed } = options;
  const tx = beginDriveOptimistic(queryClient, userID, createDriveTrashTransform(userID, items));
  const toastToken = claimSharedToastToken(toastID);
  const optimisticCopy =
    items.length === 1
      ? formatSingleTrashToast(items[0]!.name, 'item')
      : formatBulkTrashToast(items.length, 'item');
  let undoTriggered = false;
  let resolveDone!: (undo?: () => Promise<string | void>) => void;
  const donePromise = new Promise<(() => Promise<string | void>) | undefined>((resolve) => {
    resolveDone = resolve;
  });
  showToast({
    id: toastID,
    message: optimisticCopy.message,
    titleParts: optimisticCopy.titleParts,
    action: runUndo
      ? {
          label: 'Undo',
          run: () => {
            undoTriggered = true;
            void donePromise.then((undo) => {
              if (undo) runUndo(undo);
            });
          },
        }
      : undefined,
  });

  const invalidateDriveAndShares = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
      queryClient.invalidateQueries({ queryKey: ['shares', userID] }),
    ]);
  };
  try {
    const outcome = await runDriveAction({ kind: 'trash', items: [...items] });
    const queued = !outcome.undo;
    tx.commit({
      onIdle: queued ? undefined : invalidateDriveAndShares,
    });
    onConfirmed?.();
    resolveDone(outcome.undo);
    if (!undoTriggered && isLatestSharedToastToken(toastID, toastToken)) {
      const undo = outcome.undo;
      showToast({
        id: toastID,
        message: outcome.message,
        titleParts: outcome.titleParts,
        detail: outcome.detail,
        action: undo && runUndo ? { label: 'Undo', run: () => runUndo(undo) } : undefined,
      });
    }
    return true;
  } catch (error) {
    resolveDone(undefined);
    tx.rollback({ onIdle: invalidateDriveAndShares });
    if (isLatestSharedToastToken(toastID, toastToken)) {
      closeToast(toastID);
    }
    showToast({
      tone: 'error',
      message:
        items.length === 1
          ? `Could not move “${items[0]!.name}” to Trash`
          : `Could not move ${items.length} items to Trash`,
      detail: errorMessage(error, 'Could not move the selection to Trash.'),
    });
    return false;
  }
}
