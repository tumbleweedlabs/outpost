import type { components } from '@outpost/api-client';

import { noteListPreview } from './preview';
import { NOTES_PAGE_LIMIT } from './query-keys';
import { PINNED_NOTES_SCOPE, RECENT_NOTES_SCOPE, isFolderScope } from './scopes';
import { noteMatchesAnyTag } from './tags';
import type {
  ListedNote,
  NoteCounts,
  NoteFolder,
  NoteFolderList,
  NoteListItem,
  NoteOfflineSummary,
  NoteTrashItem,
  NotesFolderTreeNode,
  NotesListRequest,
  NotesSort,
  NotesTagCount,
} from './types';

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** RFC 3339 time as epoch ms (offsets and fractions compare correctly); 0 when unparsable. */
function timeMs(value: string | null | undefined): number {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function noteItemFromListed(
  note: ListedNote,
  knownTags?: ReadonlyMap<string, readonly string[]>,
): NoteListItem {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    relPath: note.rel_path ?? '',
    parentId: note.parent_id ?? null,
    noteFolderId: note.note_folder_id ?? null,
    pinned: note.pinned,
    modifiedAt: note.modified_at,
    preview: noteListPreview(note.preview_markdown),
    tags: knownTags?.get(note.id) ?? [],
    sizeBytes: note.size_bytes,
  };
}

export function noteItemFromOffline(summary: NoteOfflineSummary): NoteListItem {
  return {
    id: summary.noteId,
    title: summary.title,
    name: summary.name,
    path: summary.path,
    relPath: summary.relPath,
    parentId: summary.parentId,
    noteFolderId: summary.noteFolderId,
    pinned: summary.pinned,
    modifiedAt: summary.modifiedAt,
    preview: noteListPreview(summary.contentPrefix),
    tags: summary.tags,
    sizeBytes: summary.contentBytes,
  };
}

/**
 * Pinned notes first, then the synced `notes_sort`. The offline store has no
 * creation time, so `created` falls back to most recently modified offline.
 */
export function sortNoteItems(items: readonly NoteListItem[], sort: NotesSort): NoteListItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (sort === 'name') {
      return nameCollator.compare(a.title || a.name, b.title || b.name) || a.id.localeCompare(b.id);
    }
    return timeMs(b.modifiedAt) - timeMs(a.modifiedAt) || a.id.localeCompare(b.id);
  });
}

/**
 * Matches server `ListNotesInRegisteredFolders` (`internal/db/queries/notes.sql`)
 * recent ordering (`modified_at DESC, lower(title) ASC, id ASC`) without pin boost.
 */
export function compareNotesByRecent(
  a: Pick<NoteListItem, 'id' | 'title' | 'name' | 'modifiedAt'>,
  b: Pick<NoteListItem, 'id' | 'title' | 'name' | 'modifiedAt'>,
): number {
  const diff = timeMs(b.modifiedAt) - timeMs(a.modifiedAt);
  if (diff !== 0) {
    return diff;
  }
  if (a.modifiedAt !== b.modifiedAt) {
    return a.modifiedAt < b.modifiedAt ? 1 : -1;
  }
  const aName = (a.title || a.name).toLowerCase();
  const bName = (b.title || b.name).toLowerCase();
  if (aName !== bName) {
    return aName < bName ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

/**
 * Orders fetched rows for the active scope:
 * - `recent`: keeps server order verbatim when `serverRecent` is true; on older servers
 *   (`serverRecent === false`), re-sorts loaded pages strictly by `modified_at DESC` without
 *   pinned-first boost.
 * - All other views: keeps pinned notes floated above unpinned notes across pages.
 */
export function orderNotesForScope(
  rows: readonly NoteListItem[],
  scopeId: string,
  serverRecent: boolean,
): NoteListItem[] {
  if (scopeId === RECENT_NOTES_SCOPE) {
    return serverRecent ? [...rows] : [...rows].sort(compareNotesByRecent);
  }
  return [...rows.filter((n) => n.pinned), ...rows.filter((n) => !n.pinned)];
}

/** Offline version of the server's list filters for one scope. */
export function filterNoteItemsForScope(
  items: readonly NoteListItem[],
  scopeId: string,
  selectedTags: readonly string[],
): NoteListItem[] {
  return items.filter((note) => {
    if (scopeId === PINNED_NOTES_SCOPE && !note.pinned) {
      return false;
    }
    if (isFolderScope(scopeId) && note.parentId !== scopeId) {
      return false;
    }
    return noteMatchesAnyTag(note.tags, selectedTags);
  });
}

export function countNotesFromFolderList(list: NoteFolderList | null | undefined): NoteCounts {
  const byFolder: Record<string, number> = {};
  let total = 0;
  for (const entry of list?.note_counts ?? []) {
    byFolder[entry.folder_id] = entry.count;
    total += entry.count;
  }
  return { total, pinned: list?.pinned_count ?? 0, byFolder };
}

export function countNoteItems(items: readonly NoteListItem[]): NoteCounts {
  const byFolder: Record<string, number> = {};
  let pinned = 0;
  for (const note of items) {
    if (note.pinned) {
      pinned += 1;
    }
    if (note.parentId) {
      byFolder[note.parentId] = (byFolder[note.parentId] ?? 0) + 1;
    }
  }
  return { total: items.length, pinned, byFolder };
}

/** Tag list with counts from offline notes, including parent paths like the server. */
export function aggregateNoteTags(items: readonly NoteListItem[]): NotesTagCount[] {
  const counts = new Map<string, number>();
  for (const note of items) {
    const paths = new Set<string>();
    for (const raw of note.tags) {
      const tag = raw.trim().replace(/^#/, '');
      if (!tag) {
        continue;
      }
      const parts = tag.split('/');
      for (let i = 1; i <= parts.length; i += 1) {
        paths.add(parts.slice(0, i).join('/'));
      }
    }
    for (const path of paths) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

// -----------------------------------------------------------------------------
// Folders
// -----------------------------------------------------------------------------

/**
 * Folder tree for the App Drawer: the folders inside the Workspace Notes folder
 * (`folders[0]` is the Notes folder itself), nested by path.
 */
export function buildNotesFolderTree(
  folders: readonly NoteFolder[],
): readonly NotesFolderTreeNode[] {
  const root = folders[0];
  if (!root) {
    return [];
  }
  const inside = folders.slice(1);
  const normalize = (p: string) => p.replace(/\/+$/, '');
  const byPath = new Map(inside.map((folder) => [normalize(folder.path), folder]));
  const children = new Map<string | null, NoteFolder[]>();
  for (const folder of inside) {
    const path = normalize(folder.path);
    const parentPath = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const parent = byPath.get(parentPath);
    const key = parent ? parent.id : null;
    const list = children.get(key) ?? [];
    list.push(folder);
    children.set(key, list);
  }
  const build = (parentId: string | null, depth: number): NotesFolderTreeNode[] =>
    (children.get(parentId) ?? [])
      .slice()
      .sort((a, b) => nameCollator.compare(a.name, b.name))
      .map((folder) => ({ folder, depth, children: build(folder.id, depth + 1) }));
  return build(null, 0);
}

/**
 * Offline fallback when no folder list has been saved on this device yet: the
 * Notes folder and the folders that hold notes, rebuilt from each note's path.
 */
export function deriveNoteFoldersFromItems(items: readonly NoteListItem[]): NoteFolder[] {
  const withRoot = items.find(
    (note) => note.noteFolderId && note.relPath && note.path.endsWith(`/${note.relPath}`),
  );
  if (!withRoot?.noteFolderId) {
    return [];
  }
  const rootPath = withRoot.path.slice(0, withRoot.path.length - withRoot.relPath.length - 1);
  const root: NoteFolder = {
    id: withRoot.noteFolderId,
    name: rootPath.slice(rootPath.lastIndexOf('/') + 1) || 'Notes',
    path: rootPath,
  };
  const byId = new Map<string, NoteFolder>();
  for (const note of items) {
    if (!note.parentId || note.parentId === root.id || byId.has(note.parentId)) {
      continue;
    }
    const rel = note.relPath.slice(0, Math.max(0, note.relPath.lastIndexOf('/')));
    if (!rel) {
      continue;
    }
    byId.set(note.parentId, {
      id: note.parentId,
      name: rel.slice(rel.lastIndexOf('/') + 1),
      path: `${rootPath}/${rel}`,
    });
  }
  return [root, ...byId.values()];
}

/** The folder name shown on a row: the Notes folder's own name for top-level notes. */
export function noteFolderLabel(
  note: NoteListItem,
  foldersById: ReadonlyMap<string, NoteFolder>,
): string {
  if (note.parentId) {
    const folder = foldersById.get(note.parentId);
    if (folder) {
      return folder.name;
    }
  }
  const rel = note.relPath || note.path;
  const parent = rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

// -----------------------------------------------------------------------------
// Recently deleted
// -----------------------------------------------------------------------------

/** Notes and note folders, without attachments deleted alongside them (matches web). */
export function isNoteTrashEntry(item: NoteTrashItem): boolean {
  return item.kind === 'folder' || /\.md$/i.test(item.original_path);
}

export function trashEntryName(item: NoteTrashItem): string {
  const name = item.original_path.slice(item.original_path.lastIndexOf('/') + 1);
  return item.kind === 'file' ? name.replace(/\.md$/i, '') : name;
}

/** The folder the entry was in, as Notes shows it. */
export function trashEntryFolder(item: NoteTrashItem): string {
  const parent = item.original_path.slice(0, Math.max(0, item.original_path.lastIndexOf('/')));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

// -----------------------------------------------------------------------------
// Query parameter builder
// -----------------------------------------------------------------------------

export function buildNotesListQueryParams(
  request: NotesListRequest,
  cursor: string | undefined,
): NonNullable<components['schemas']['NoteList']> extends never
  ? never
  : {
      readonly view?: 'recent';
      readonly sort?: NotesSort;
      readonly preview: boolean;
      readonly limit: number;
      readonly parent_id?: string;
      readonly direct?: boolean;
      readonly pinned?: boolean;
      readonly tag?: string[];
      readonly cursor?: string;
    } {
  if (request.scopeId === RECENT_NOTES_SCOPE) {
    if (request.serverRecent) {
      return {
        view: 'recent',
        preview: true,
        limit: NOTES_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      };
    }
    // Graceful ADR-0037 fallback for older servers lacking `notes_recent_view`:
    // omit `view=recent` (which older servers reject with 422) and page `sort=modified`.
    return {
      sort: 'modified',
      preview: true,
      limit: NOTES_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    };
  }
  const folder = isFolderScope(request.scopeId) ? request.scopeId : undefined;
  return {
    sort: request.sort,
    preview: true,
    limit: NOTES_PAGE_LIMIT,
    ...(folder ? { parent_id: folder, direct: true } : {}),
    ...(request.scopeId === PINNED_NOTES_SCOPE ? { pinned: true } : {}),
    ...(request.tags.length > 0 ? { tag: [...request.tags] } : {}),
    ...(cursor ? { cursor } : {}),
  };
}
