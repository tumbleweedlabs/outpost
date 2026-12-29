import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { closeToast, showToast } from '../components/ui/toast';
import { formatBulkTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import {
  claimSharedToastToken,
  driveNotesOptimisticScope,
  isLatestSharedToastToken,
  type OptimisticTransform,
} from '../lib/optimistic';
import {
  createDriveMoveTransform,
  createDriveRenameTransform,
  createDriveTrashTransform,
} from '../drive/optimistic';
import {
  isPinnedNotesListQueryKey,
  type ListedNote,
  type NoteDocument,
  type NoteFolder,
  type NoteList,
  type NotesListQueryParams,
} from './api';
import type { NoteSearchResults } from './search-query';

type NoteFolderList = components['schemas']['NoteFolderList'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNotesListKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'notes' && queryKey[1] === userID && queryKey[2] === 'list';
}

function isNotesFoldersKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'notes' && queryKey[1] === userID && queryKey[2] === 'folders';
}

function isNotesSearchKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'notes' && queryKey[1] === userID && queryKey[2] === 'search';
}

function isNoteDocKey(queryKey: QueryKey, userID: string, itemID?: string): boolean {
  return (
    queryKey[0] === 'notes' &&
    queryKey[1] === userID &&
    queryKey[2] === 'note' &&
    (itemID === undefined || queryKey[3] === itemID)
  );
}

function isNotesDeletedKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'notes' && queryKey[1] === userID && queryKey[2] === 'deleted';
}

function replaceLastSegment(path: string, nextName: string): string {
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

function stripMarkdownExt(name: string): string {
  return name.replace(/\.md$/i, '');
}

function mapInfiniteNotePages(
  data: InfiniteData<NoteList>,
  mapPage: (page: NoteList, pageIndex: number) => NoteList,
): InfiniteData<NoteList> {
  let changed = false;
  const pages = data.pages.map((page, index) => {
    const next = mapPage(page, index);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? { ...data, pages } : data;
}

function mapInfiniteNoteSearchPages(
  data: InfiniteData<NoteSearchResults>,
  mapPage: (page: NoteSearchResults, pageIndex: number) => NoteSearchResults,
): InfiniteData<NoteSearchResults> {
  let changed = false;
  const pages = data.pages.map((page, index) => {
    const next = mapPage(page, index);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? { ...data, pages } : data;
}

function adjustNoteFolderCounts(
  foldersData: NoteFolderList,
  deltas: ReadonlyMap<string, number>,
  pinnedDelta = 0,
): NoteFolderList {
  let changed = false;
  let nextCounts = foldersData.note_counts;
  if (deltas.size > 0 && foldersData.note_counts) {
    const existing = new Map(foldersData.note_counts.map((c) => [c.folder_id, c.count]));
    const updated: Array<{ folder_id: string; count: number }> = [];
    for (const [folderID, count] of existing) {
      const delta = deltas.get(folderID) ?? 0;
      const next = Math.max(0, count + delta);
      if (next !== count) changed = true;
      updated.push({ folder_id: folderID, count: next });
    }
    for (const [folderID, delta] of deltas) {
      if (!existing.has(folderID) && delta > 0) {
        changed = true;
        updated.push({ folder_id: folderID, count: delta });
      }
    }
    if (changed) nextCounts = updated;
  }
  let nextPinned = foldersData.pinned_count;
  if (pinnedDelta !== 0 && typeof foldersData.pinned_count === 'number') {
    const computed = Math.max(0, foldersData.pinned_count + pinnedDelta);
    if (computed !== foldersData.pinned_count) {
      nextPinned = computed;
      changed = true;
    }
  }
  return changed
    ? { ...foldersData, note_counts: nextCounts, pinned_count: nextPinned }
    : foldersData;
}

export function resolveCachedNoteFolderInfo(
  queryClient: QueryClient,
  userID: string,
  destinationID: string | undefined,
  fallbackName?: string,
): { name: string; path: string; inNotes: boolean } {
  if (!destinationID) return { name: fallbackName || 'Drive', path: '', inNotes: false };
  const folderStatus = queryClient.getQueryData<NoteFolderList>(['notes', userID, 'folders']);
  const roots = folderStatus?.items ?? [];
  const rootMatch = roots.find((f) => f.id === destinationID);
  if (rootMatch) return { name: rootMatch.name, path: rootMatch.path, inNotes: true };

  // Search cached Drive folder listings for subfolders under Notes roots.
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: ['drive', userID] })) {
    if (!data || queryKey[2] === 'trash') continue;
    const inf = data as InfiniteData<{
      items?: Array<{ id: string; name: string; path: string }> | null;
      breadcrumbs?: Array<{ id: string; name: string }>;
    }>;
    if (!Array.isArray(inf?.pages)) continue;
    for (const page of inf.pages) {
      const hit = page.items?.find((item) => item.id === destinationID);
      if (hit) {
        const inNotes = roots.some((r) => hit.path === r.path || hit.path.startsWith(`${r.path}/`));
        return { name: hit.name, path: hit.path, inNotes };
      }
      const crumbIdx = page.breadcrumbs?.findIndex((c) => c.id === destinationID) ?? -1;
      if (crumbIdx >= 0 && page.breadcrumbs) {
        const path = page.breadcrumbs
          .slice(0, crumbIdx + 1)
          .map((c) => c.name)
          .join('/');
        const inNotes = roots.some((r) => path === r.path || path.startsWith(`${r.path}/`));
        return { name: page.breadcrumbs[crumbIdx]!.name, path, inNotes };
      }
    }
  }
  return { name: fallbackName || 'the folder', path: '', inNotes: Boolean(fallbackName) };
}

export function createNotesPinTransform(
  userID: string,
  targetNotes: readonly Pick<ListedNote, 'id' | 'pinned'>[],
  nextPinned: boolean,
  fullNotes?: readonly ListedNote[],
): OptimisticTransform {
  const targetIDs = new Set(targetNotes.map((n) => n.id));
  const changedCount = targetNotes.filter((n) => n.pinned !== nextPinned).length;
  const pinnedDelta = nextPinned ? changedCount : -changedCount;
  const fullByID = new Map((fullNotes ?? []).map((n) => [n.id, n]));

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (isNotesFoldersKey(queryKey, userID)) {
      return adjustNoteFolderCounts(data as NoteFolderList, new Map(), pinnedDelta);
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      const isPinnedList = isPinnedNotesListQueryKey(queryKey);
      const existingIDs =
        isPinnedList && nextPinned
          ? new Set(inf.pages.flatMap((p) => (p.items ?? []).map((i) => i.id)))
          : null;

      return mapInfiniteNotePages(inf, (page, pageIndex) => {
        const list = page.items;
        if (!list) return page;
        let changed = false;
        let nextItems: ListedNote[];
        if (isPinnedList && !nextPinned) {
          nextItems = list.filter((item) => {
            if (targetIDs.has(item.id)) {
              changed = true;
              return false;
            }
            return true;
          });
        } else {
          nextItems = list.map((item) => {
            if (!targetIDs.has(item.id) || item.pinned === nextPinned) return item;
            changed = true;
            return { ...item, pinned: nextPinned };
          });
          if (isPinnedList && nextPinned && pageIndex === 0 && existingIDs) {
            const toPrepend: ListedNote[] = [];
            for (const id of targetIDs) {
              if (existingIDs.has(id)) continue;
              const full = fullByID.get(id);
              if (full) toPrepend.push({ ...full, pinned: true });
            }
            if (toPrepend.length > 0) {
              nextItems = [...toPrepend, ...nextItems];
              changed = true;
            }
          }
        }
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export function createNoteRenameTransform(
  userID: string,
  note: Pick<NoteDocument, 'id' | 'name' | 'path'>,
  nextFileName: string,
): OptimisticTransform {
  const nextTitle = stripMarkdownExt(nextFileName);
  const nextPath = replaceLastSegment(note.path, nextFileName);
  const driveRename = createDriveRenameTransform(
    userID,
    { id: note.id, kind: 'file', name: note.name, path: note.path },
    nextFileName,
  );

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveRename(queryKey, data);
    }

    if (isNoteDocKey(queryKey, userID, note.id)) {
      const doc = data as NoteDocument;
      return { ...doc, name: nextFileName, title: nextTitle, path: nextPath };
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      return mapInfiniteNotePages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = page.items.map((item) => {
          if (item.id !== note.id) return item;
          changed = true;
          return { ...item, name: nextFileName, title: nextTitle, path: nextPath };
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = page.items.map((hit) => {
          if (hit.id !== note.id) return hit;
          changed = true;
          return {
            ...hit,
            name: nextFileName,
            title: nextTitle,
            path: nextPath,
            title_highlight: { text: nextTitle, spans: [] },
          };
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export function createNoteFolderRenameTransform(
  userID: string,
  folder: Pick<NoteFolder, 'id' | 'name' | 'path'>,
  nextName: string,
): OptimisticTransform {
  const nextPath = replaceLastSegment(folder.path, nextName);
  const driveRename = createDriveRenameTransform(
    userID,
    { id: folder.id, kind: 'folder', name: folder.name, path: folder.path },
    nextName,
  );

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveRename(queryKey, data);
    }

    if (isNotesFoldersKey(queryKey, userID)) {
      const status = data as NoteFolderList;
      let changed = false;
      const items = (status.items ?? []).map((item) => {
        if (item.id === folder.id) {
          changed = true;
          return { ...item, name: nextName, path: nextPath };
        }
        if (item.path.startsWith(`${folder.path}/`)) {
          changed = true;
          return { ...item, path: replacePathPrefix(item.path, folder.path, nextPath) };
        }
        return item;
      });
      return changed ? { ...status, items } : status;
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      return mapInfiniteNotePages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = page.items.map((item) => {
          if (!item.path.startsWith(`${folder.path}/`)) return item;
          changed = true;
          return { ...item, path: replacePathPrefix(item.path, folder.path, nextPath) };
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    if (isNoteDocKey(queryKey, userID)) {
      const doc = data as NoteDocument;
      if (doc.path.startsWith(`${folder.path}/`)) {
        return { ...doc, path: replacePathPrefix(doc.path, folder.path, nextPath) };
      }
      return data;
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = page.items.map((hit) => {
          if (!hit.path.startsWith(`${folder.path}/`)) return hit;
          changed = true;
          const patchedPath = replacePathPrefix(hit.path, folder.path, nextPath);
          return { ...hit, path: patchedPath, path_highlight: { text: patchedPath, spans: [] } };
        });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    return data;
  };
}

export interface OptimisticMovableNote {
  readonly id: string;
  readonly title: string;
  readonly name?: string;
  readonly path: string;
  readonly parent_id?: string;
  readonly pinned?: boolean;
  readonly modified_at?: string;
  readonly preview_markdown?: string;
  readonly size_bytes?: number;
}

export function createNotesMoveTransform(
  userID: string,
  notes: readonly OptimisticMovableNote[],
  destinationID: string | undefined,
  destinationPath: string,
  destinationInNotes: boolean,
): OptimisticTransform {
  const targetIDs = new Set(notes.map((n) => n.id));
  const notesByID = new Map(notes.map((n) => [n.id, n]));

  const computePath = (note: Pick<OptimisticMovableNote, 'name' | 'title' | 'path'>): string => {
    const fileName =
      note.name || note.path.slice(note.path.lastIndexOf('/') + 1) || `${note.title}.md`;
    if (!destinationID) return fileName;
    if (destinationPath) return `${destinationPath}/${fileName}`;
    return note.path;
  };

  const countDeltas = new Map<string, number>();
  let removedPinned = 0;
  for (const note of notes) {
    if (note.parent_id && note.parent_id !== destinationID) {
      countDeltas.set(note.parent_id, (countDeltas.get(note.parent_id) ?? 0) - 1);
    }
    if (destinationInNotes && destinationID && note.parent_id !== destinationID) {
      countDeltas.set(destinationID, (countDeltas.get(destinationID) ?? 0) + 1);
    }
    if (!destinationInNotes && note.pinned) {
      removedPinned += 1;
    }
  }

  const driveItems = notes.map((n) => ({
    id: n.id,
    kind: 'file' as const,
    name: n.name || n.path.slice(n.path.lastIndexOf('/') + 1) || `${n.title}.md`,
    path: n.path,
    parent_id: n.parent_id ?? '',
    size_bytes: n.size_bytes ?? 0,
    modified_at: n.modified_at ?? '',
    hidden: false,
    starred: false,
  }));
  const driveMove = createDriveMoveTransform(userID, driveItems, destinationID, destinationPath);

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveMove(queryKey, data);
    }

    if (isNotesFoldersKey(queryKey, userID)) {
      return adjustNoteFolderCounts(data as NoteFolderList, countDeltas, -removedPinned);
    }

    if (isNoteDocKey(queryKey, userID)) {
      const doc = data as NoteDocument;
      const target = notesByID.get(doc.id);
      if (!target) return data;
      return {
        ...doc,
        parent_id: destinationID ?? '',
        path: computePath(doc),
        in_note_folder: destinationInNotes,
      };
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      const params = isRecord(queryKey[3])
        ? (queryKey[3] as Partial<NotesListQueryParams>)
        : undefined;
      const listParentID = params?.parentID ?? null;
      const isDirectFolder = Boolean(params?.direct && listParentID);
      const isDestFolder = isDirectFolder && listParentID === (destinationID ?? null);
      const existingIDs = isDestFolder
        ? new Set(inf.pages.flatMap((p) => (p.items ?? []).map((i) => i.id)))
        : null;

      return mapInfiniteNotePages(inf, (page, pageIndex) => {
        if (!page.items) return page;
        let changed = false;

        if (!destinationInNotes || (isDirectFolder && !isDestFolder)) {
          const nextItems = page.items.filter((item) => {
            if (targetIDs.has(item.id)) {
              changed = true;
              return false;
            }
            return true;
          });
          return changed ? { ...page, items: nextItems } : page;
        }

        let nextItems = page.items.map((item) => {
          if (!targetIDs.has(item.id)) return item;
          changed = true;
          return {
            ...item,
            parent_id: destinationID ?? '',
            path: computePath(item),
          };
        });

        if (isDestFolder && pageIndex === 0 && existingIDs) {
          const toPrepend: ListedNote[] = [];
          for (const note of notes) {
            if (existingIDs.has(note.id)) continue;
            const fileName =
              note.name || note.path.slice(note.path.lastIndexOf('/') + 1) || `${note.title}.md`;
            toPrepend.push({
              id: note.id,
              name: fileName,
              title: note.title,
              path: computePath(note),
              parent_id: destinationID ?? '',
              pinned: Boolean(note.pinned),
              modified_at: note.modified_at ?? new Date().toISOString(),
              preview_markdown: note.preview_markdown,
              size_bytes: note.size_bytes ?? 0,
            });
          }
          if (toPrepend.length > 0) {
            nextItems = [...toPrepend, ...nextItems];
            changed = true;
          }
        }
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = !destinationInNotes
          ? page.items.filter((hit) => {
              if (targetIDs.has(hit.id)) {
                changed = true;
                return false;
              }
              return true;
            })
          : page.items.map((hit) => {
              if (!targetIDs.has(hit.id)) return hit;
              changed = true;
              return { ...hit, parent_id: destinationID ?? '', path: computePath(hit) };
            });
        if (!changed) return page;
        const removed = page.items.length - nextItems.length;
        return {
          ...page,
          items: nextItems,
          total_count:
            removed > 0 && typeof page.total_count === 'number'
              ? Math.max(0, page.total_count - removed)
              : page.total_count,
        };
      });
    }

    return data;
  };
}

export function createNoteFolderMoveTransform(
  userID: string,
  folder: Pick<NoteFolder, 'id' | 'name' | 'path'> & { parent_id?: string },
  destinationID: string | undefined,
  destinationPath: string,
  destinationInNotes: boolean,
): OptimisticTransform {
  const newFolderPath = !destinationID
    ? folder.name
    : destinationPath
      ? `${destinationPath}/${folder.name}`
      : folder.path;

  const driveMove = createDriveMoveTransform(
    userID,
    [
      {
        id: folder.id,
        kind: 'folder',
        name: folder.name,
        path: folder.path,
        parent_id: folder.parent_id ?? '',
        size_bytes: 0,
        modified_at: '',
        hidden: false,
        starred: false,
      },
    ],
    destinationID,
    destinationPath,
  );

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveMove(queryKey, data);
    }

    if (isNotesFoldersKey(queryKey, userID)) {
      const status = data as NoteFolderList;
      let changed = false;
      const items = (status.items ?? []).flatMap((item) => {
        if (item.id === folder.id || item.path.startsWith(`${folder.path}/`)) {
          changed = true;
          if (!destinationInNotes) return [];
          return [{ ...item, path: replacePathPrefix(item.path, folder.path, newFolderPath) }];
        }
        return [item];
      });
      return changed ? { ...status, items } : status;
    }

    if (isNoteDocKey(queryKey, userID)) {
      const doc = data as NoteDocument;
      if (doc.path.startsWith(`${folder.path}/`)) {
        return {
          ...doc,
          path: replacePathPrefix(doc.path, folder.path, newFolderPath),
          in_note_folder: destinationInNotes,
        };
      }
      return data;
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      return mapInfiniteNotePages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = !destinationInNotes
          ? page.items.filter((item) => {
              if (item.path.startsWith(`${folder.path}/`)) {
                changed = true;
                return false;
              }
              return true;
            })
          : page.items.map((item) => {
              if (!item.path.startsWith(`${folder.path}/`)) return item;
              changed = true;
              return { ...item, path: replacePathPrefix(item.path, folder.path, newFolderPath) };
            });
        return changed ? { ...page, items: nextItems } : page;
      });
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        let changed = false;
        const nextItems = !destinationInNotes
          ? page.items.filter((hit) => {
              if (hit.path.startsWith(`${folder.path}/`)) {
                changed = true;
                return false;
              }
              return true;
            })
          : page.items.map((hit) => {
              if (!hit.path.startsWith(`${folder.path}/`)) return hit;
              changed = true;
              const patchedPath = replacePathPrefix(hit.path, folder.path, newFolderPath);
              return {
                ...hit,
                path: patchedPath,
                path_highlight: { text: patchedPath, spans: [] },
              };
            });
        if (!changed) return page;
        const removed = page.items.length - nextItems.length;
        return {
          ...page,
          items: nextItems,
          total_count:
            removed > 0 && typeof page.total_count === 'number'
              ? Math.max(0, page.total_count - removed)
              : page.total_count,
        };
      });
    }

    return data;
  };
}

export function createNotesTrashTransform(
  userID: string,
  targetNotes: readonly { id: string; parent_id?: string; pinned?: boolean; path?: string }[],
): OptimisticTransform {
  const targetIDs = new Set(targetNotes.map((n) => n.id));
  const countDeltas = new Map<string, number>();
  let pinnedDelta = 0;
  for (const note of targetNotes) {
    if (note.parent_id) {
      countDeltas.set(note.parent_id, (countDeltas.get(note.parent_id) ?? 0) - 1);
    }
    if (note.pinned) pinnedDelta -= 1;
  }

  const driveTrash = createDriveTrashTransform(
    userID,
    targetNotes.map((n) => ({ id: n.id, kind: 'file' as const, path: n.path ?? '' })),
  );

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveTrash(queryKey, data);
    }

    if (isNotesFoldersKey(queryKey, userID)) {
      return adjustNoteFolderCounts(data as NoteFolderList, countDeltas, pinnedDelta);
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      return mapInfiniteNotePages(inf, (page) => {
        if (!page.items) return page;
        const nextItems = page.items.filter((item) => !targetIDs.has(item.id));
        return nextItems.length !== page.items.length ? { ...page, items: nextItems } : page;
      });
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        const nextItems = page.items.filter((hit) => !targetIDs.has(hit.id));
        const removed = page.items.length - nextItems.length;
        return removed > 0
          ? {
              ...page,
              items: nextItems,
              total_count:
                typeof page.total_count === 'number'
                  ? Math.max(0, page.total_count - removed)
                  : page.total_count,
            }
          : page;
      });
    }

    return data;
  };
}

export function createNoteFolderTrashTransform(
  userID: string,
  folder: Pick<NoteFolder, 'id' | 'path'>,
): OptimisticTransform {
  const driveTrash = createDriveTrashTransform(userID, [
    { id: folder.id, kind: 'folder', path: folder.path },
  ]);

  return (queryKey, data) => {
    if (!data || isNotesDeletedKey(queryKey, userID)) return data;

    if (queryKey[0] === 'drive') {
      return driveTrash(queryKey, data);
    }

    if (isNotesFoldersKey(queryKey, userID)) {
      const status = data as NoteFolderList;
      const nextCounts = status.note_counts?.filter((c) => c.folder_id !== folder.id);
      const nextItems = (status.items ?? []).filter(
        (item) => item.id !== folder.id && !item.path.startsWith(`${folder.path}/`),
      );
      return nextItems.length !== (status.items?.length ?? 0) ||
        nextCounts?.length !== status.note_counts?.length
        ? { ...status, items: nextItems, note_counts: nextCounts }
        : status;
    }

    if (isNotesListKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteList>;
      return mapInfiniteNotePages(inf, (page) => {
        if (!page.items) return page;
        const nextItems = page.items.filter((item) => !item.path.startsWith(`${folder.path}/`));
        return nextItems.length !== page.items.length ? { ...page, items: nextItems } : page;
      });
    }

    if (isNotesSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<NoteSearchResults>;
      return mapInfiniteNoteSearchPages(inf, (page) => {
        if (!page.items) return page;
        const nextItems = page.items.filter((hit) => !hit.path.startsWith(`${folder.path}/`));
        const removed = page.items.length - nextItems.length;
        return removed > 0
          ? {
              ...page,
              items: nextItems,
              total_count:
                typeof page.total_count === 'number'
                  ? Math.max(0, page.total_count - removed)
                  : page.total_count,
            }
          : page;
      });
    }

    return data;
  };
}

export function beginNotesOptimistic(
  queryClient: QueryClient,
  userID: string,
  apply: OptimisticTransform,
) {
  return driveNotesOptimisticScope(queryClient, userID).begin({
    prefixes: [
      ['notes', userID],
      ['drive', userID],
    ],
    apply,
  });
}

async function invalidateNotesListsAndFolders(queryClient: QueryClient, userID: string) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['notes', userID, 'list'] }),
    queryClient.invalidateQueries({ queryKey: ['notes', userID, 'folders'] }),
  ]);
}

async function invalidateNotesAndDrive(queryClient: QueryClient, userID: string) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
    queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
  ]);
}

/**
 * Optimistically pins or unpins one or more Notes, committing on server
 * confirmation or rolling back with an error toast on failure.
 */
export async function executeOptimisticNotesPin(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly notes: readonly (Pick<ListedNote, 'id' | 'pinned'> & { title?: string })[];
    readonly pinned: boolean;
    readonly fullNotes?: readonly ListedNote[];
  },
): Promise<boolean> {
  const { notes, pinned, fullNotes } = options;
  const scope = driveNotesOptimisticScope(queryClient, userID);
  const tx = beginNotesOptimistic(
    queryClient,
    userID,
    createNotesPinTransform(userID, notes, pinned, fullNotes),
  );
  const toChange = notes.filter((note) => note.pinned !== pinned);
  const invalidatePins = () => invalidateNotesListsAndFolders(queryClient, userID);
  try {
    await scope.serialize(
      toChange.map((note) => `notes:pin:${note.id}`),
      async () => {
        const results = await Promise.allSettled(
          toChange.map(async (note) => {
            checkResponse(
              await apiClient.PUT('/api/v1/notes/{id}/pin', {
                params: { path: { id: note.id } },
                body: { pinned },
              }),
            );
          }),
        );
        const firstRejected = results.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        if (firstRejected) throw firstRejected.reason;
      },
    );
    tx.commit({ onIdle: invalidatePins });
    return true;
  } catch (error) {
    tx.rollback({ onIdle: invalidatePins });
    const verb = pinned ? 'pin' : 'unpin';
    const label =
      notes.length === 1
        ? notes[0]?.title
          ? `“${notes[0].title}”`
          : 'the note'
        : `${notes.length} notes`;
    showToast({
      tone: 'error',
      message: `Could not ${verb} ${label}`,
      detail: error instanceof APIError || error instanceof Error ? error.message : undefined,
    });
    return false;
  }
}

/**
 * Optimistically renames a Notes folder across folder tree, Drive listings, and
 * descendant note paths, rolling back with an error toast on failure.
 */
export async function executeOptimisticNoteFolderRename(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly folder: NoteFolder;
    readonly nextName: string;
    readonly onRefresh?: () => Promise<void> | void;
  },
): Promise<boolean> {
  const { folder, nextName, onRefresh } = options;
  const tx = beginNotesOptimistic(
    queryClient,
    userID,
    createNoteFolderRenameTransform(userID, folder, nextName),
  );
  const reconcile = () => (onRefresh ? onRefresh() : invalidateNotesAndDrive(queryClient, userID));
  try {
    const result = requireData(
      await apiClient.PATCH('/api/v1/drive/items/{id}', {
        params: { path: { id: folder.id } },
        body: { name: nextName },
      }),
    );
    const queued = 'job_id' in result;
    tx.commit({ onIdle: queued ? undefined : reconcile });
    return true;
  } catch (reason) {
    tx.rollback({ onIdle: reconcile });
    showToast({
      tone: 'error',
      message: `Could not rename “${folder.name}”`,
      detail:
        reason instanceof APIError || reason instanceof Error
          ? reason.message
          : 'Could not rename the folder.',
    });
    return false;
  }
}

/**
 * Optimistically moves one or more Notes to Trash, updating the undo toast
 * in-place on confirmation or rolling back with an error toast on rejection.
 */
export async function executeOptimisticNotesTrash(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly notes: readonly {
      id: string;
      title: string;
      parent_id?: string;
      pinned?: boolean;
      path?: string;
    }[];
    readonly toastID: string;
    readonly onConfirmed?: (queued: boolean) => void;
    readonly onUndo?: () => void;
    readonly onRefresh?: () => Promise<void> | void;
  },
): Promise<boolean> {
  const { notes, toastID, onConfirmed, onUndo, onRefresh } = options;
  const single = notes.length === 1 ? notes[0] : undefined;
  const tx = beginNotesOptimistic(queryClient, userID, createNotesTrashTransform(userID, notes));
  const toastToken = claimSharedToastToken(toastID);
  const optimisticCopy = single
    ? formatSingleTrashToast(single.title, 'note')
    : formatBulkTrashToast(notes.length, 'note');
  let undoTriggered = false;
  let resolveDone!: (canUndo: boolean) => void;
  const donePromise = new Promise<boolean>((resolve) => {
    resolveDone = resolve;
  });
  showToast({
    id: toastID,
    ...optimisticCopy,
    action: onUndo
      ? {
          label: 'Undo',
          run: () => {
            undoTriggered = true;
            void donePromise.then((canUndo) => {
              if (canUndo) onUndo();
            });
          },
        }
      : undefined,
  });

  const reconcile = () => (onRefresh ? onRefresh() : invalidateNotesAndDrive(queryClient, userID));
  try {
    const response = await apiClient.POST('/api/v1/drive/trash', {
      body: { item_ids: notes.map((n) => n.id) },
    });
    checkResponse(response);
    const queued = response.response.status === 202;
    tx.commit({ onIdle: queued || undoTriggered ? undefined : reconcile });
    onConfirmed?.(queued);
    resolveDone(!queued);
    if (!undoTriggered && isLatestSharedToastToken(toastID, toastToken)) {
      if (queued) {
        const singleTitle = single?.title.trim() ?? '';
        showToast({
          id: toastID,
          message: singleTitle
            ? `Moving "${singleTitle}" to Trash…`
            : `Moving ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} to Trash…`,
          detail: single
            ? 'Restore it from Trash if you need it back.'
            : 'Restore them from Trash if you need them back.',
        });
      } else {
        showToast({
          id: toastID,
          ...optimisticCopy,
          action: onUndo ? { label: 'Undo', run: onUndo } : undefined,
        });
      }
    }
    return true;
  } catch (reason) {
    resolveDone(false);
    tx.rollback({ onIdle: reconcile });
    if (isLatestSharedToastToken(toastID, toastToken)) {
      closeToast(toastID);
    }
    const label = single
      ? single.title.trim()
        ? `“${single.title.trim()}”`
        : 'the note'
      : `${notes.length} notes`;
    showToast({
      message: `Could not move ${label} to Trash`,
      detail: reason instanceof Error ? reason.message : undefined,
      tone: 'error',
    });
    return false;
  }
}

/**
 * Optimistically moves a Notes folder to Trash, updating the undo toast
 * in-place on confirmation or rolling back with an error toast on HTTP/network failure.
 */
export async function executeOptimisticNoteFolderTrash(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly folder: NoteFolder;
    readonly toastID: string;
    readonly onConfirmed?: (queued: boolean) => void;
    readonly onUndo?: () => void;
    readonly onRefresh?: () => Promise<void> | void;
  },
): Promise<boolean> {
  const { folder, toastID, onConfirmed, onUndo, onRefresh } = options;
  const tx = beginNotesOptimistic(
    queryClient,
    userID,
    createNoteFolderTrashTransform(userID, folder),
  );
  const toastToken = claimSharedToastToken(toastID);
  const optimisticCopy = formatSingleTrashToast(folder.name, 'folder');
  let undoTriggered = false;
  let resolveDone!: (canUndo: boolean) => void;
  const donePromise = new Promise<boolean>((resolve) => {
    resolveDone = resolve;
  });
  showToast({
    id: toastID,
    ...optimisticCopy,
    action: onUndo
      ? {
          label: 'Undo',
          run: () => {
            undoTriggered = true;
            void donePromise.then((canUndo) => {
              if (canUndo) onUndo();
            });
          },
        }
      : undefined,
  });

  const reconcile = () => (onRefresh ? onRefresh() : invalidateNotesAndDrive(queryClient, userID));
  try {
    const response = await apiClient.POST('/api/v1/drive/trash', {
      body: { item_ids: [folder.id] },
    });
    checkResponse(response);
    const queued = response.response.status === 202;
    tx.commit({ onIdle: queued || undoTriggered ? undefined : reconcile });
    onConfirmed?.(queued);
    resolveDone(!queued);
    if (!undoTriggered && isLatestSharedToastToken(toastID, toastToken)) {
      if (queued) {
        const folderName = folder.name.trim();
        showToast({
          id: toastID,
          message: folderName ? `Moving "${folderName}" to Trash…` : 'Moving 1 folder to Trash…',
          detail: 'Restore it from Trash if you need it back.',
        });
      } else {
        showToast({
          id: toastID,
          ...optimisticCopy,
          action: onUndo ? { label: 'Undo', run: onUndo } : undefined,
        });
      }
    }
    return true;
  } catch (reason) {
    resolveDone(false);
    tx.rollback({ onIdle: reconcile });
    if (isLatestSharedToastToken(toastID, toastToken)) {
      closeToast(toastID);
    }
    showToast({
      message: `Could not move “${folder.name}” to Trash`,
      detail: reason instanceof APIError || reason instanceof Error ? reason.message : undefined,
      tone: 'error',
    });
    return false;
  }
}
