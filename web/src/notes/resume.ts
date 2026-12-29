/*
 * Picking up where you left off: the note and list last open in Notes,
 * retirement of legacy per-item localStorage cursor/scroll positions, and
 * clean-up for a new note that was left empty.
 */
import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { isPersistentBrowserStorageAllowed } from '../cache/active-store';
import { getNoteRequest, type ListedNote, type NoteDocument, type NoteList } from './api';

export { retireLegacyEditorPositions } from './note-recovery';

export {
  clampEditorSelection,
  clampSelectionOffset,
  editorPositionKey,
  MAX_EDITOR_POSITIONS,
  resolveInitialEditorPosition,
  type EditorPosition,
  type EditorPositionSurface,
  type ResolvedInitialPosition,
  type ResolveInitialPositionOptions,
} from '@outpost/notes-editor-core/text';

interface LastNote {
  note: string;
  in?: string;
}

const key = (userID: string) => `outpost.notes.last.${userID}`;

export function rememberLastNote(userID: string, last: LastNote) {
  if (!isPersistentBrowserStorageAllowed(userID)) return;
  try {
    localStorage.setItem(key(userID), JSON.stringify(last));
  } catch {
    // Storage can be blocked; Notes then opens on the most recent note.
  }
}

export function readLastNote(userID: string): LastNote | undefined {
  if (!isPersistentBrowserStorageAllowed(userID)) return undefined;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(userID)) ?? 'null');
    if (value && typeof value === 'object' && typeof (value as LastNote).note === 'string')
      return value as LastNote;
  } catch {
    // Missing or unreadable: fall back to the most recent note.
  }
  return undefined;
}

/**
 * Verifies that a note kept warm in memory still exists inside a Notes folder
 * on the server. Only definitive missing/moved states (`404`/`410` or
 * `in_note_folder === false`) return `false`; transient network or server
 * errors are rethrown so the caller keeps the active note on screen.
 */
export async function validateWarmNote(itemID: string, signal: AbortSignal): Promise<boolean> {
  try {
    const doc = await getNoteRequest(itemID, signal);
    return Boolean(doc.in_note_folder);
  } catch (error) {
    if (error instanceof APIError && (error.status === 404 || error.status === 410)) {
      return false;
    }
    throw error;
  }
}

function pickNewestNote(items: readonly ListedNote[]): ListedNote | undefined {
  return items.reduce<ListedNote | undefined>(
    (newest, item) =>
      !newest || Date.parse(item.modified_at) > Date.parse(newest.modified_at) ? item : newest,
    undefined,
  );
}

function isFreshQuery(
  queryClient: QueryClient,
  query: {
    readonly queryKey: readonly unknown[];
    readonly state: {
      readonly status: string;
      readonly isInvalidated: boolean;
      readonly dataUpdatedAt: number;
    };
    isStaleByTime(staleTime?: number): boolean;
  },
): boolean {
  if (
    query.state.status !== 'success' ||
    query.state.isInvalidated ||
    query.state.dataUpdatedAt <= 0
  ) {
    return false;
  }
  const rawStale = queryClient.defaultQueryOptions({ queryKey: query.queryKey }).staleTime;
  const staleTime = typeof rawStale === 'function' ? rawStale(query as never) : (rawStale ?? 0);
  if (staleTime === 'static') return true;
  return !query.isStaleByTime(staleTime);
}

/** The note to open on arrival: the last one open, if it is still a note, else the most recently edited. */
export async function noteToResume(
  userID: string,
  signal: AbortSignal,
  queryClient?: QueryClient,
): Promise<LastNote | undefined> {
  const last = readLastNote(userID);
  if (last) {
    if (queryClient) {
      const noteQuery = queryClient.getQueryCache().find<NoteDocument>({
        queryKey: ['notes', userID, 'note', last.note],
        exact: true,
      });
      if (
        noteQuery &&
        isFreshQuery(queryClient, noteQuery) &&
        noteQuery.state.data?.in_note_folder
      ) {
        return last;
      }
    }
    const doc = await getNoteRequest(last.note, signal).catch(() => undefined);
    if (doc?.in_note_folder) return last;
  }
  if (queryClient) {
    const cachedLists = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['notes', userID, 'list'] });
    for (const query of cachedLists) {
      if (!isFreshQuery(queryClient, query)) continue;
      const params = query.queryKey[3] as
        | {
            view?: string;
            parentID?: string | null;
            sort?: string;
            direct?: boolean;
            pinned?: boolean;
          }
        | undefined;
      if (
        !params ||
        params.view !== 'all' ||
        params.parentID !== null ||
        params.sort !== 'modified' ||
        params.direct ||
        params.pinned
      ) {
        continue;
      }
      const data = query.state.data as InfiniteData<NoteList> | undefined;
      const firstPageItems = data?.pages?.[0]?.items;
      if (firstPageItems && firstPageItems.length > 0) {
        const note = pickNewestNote(firstPageItems);
        if (note) return { note: note.id };
      }
    }
  }
  // Pinned notes come first in the list, so take the newest of the first page.
  const recent = requireData(
    await apiClient.GET('/api/v1/notes', {
      signal,
      params: { query: { sort: 'modified', limit: 100 } },
    }),
  );
  const note = pickNewestNote(recent.items ?? []);
  return note ? { note: note.id } : undefined;
}

/**
 * Moves a note made with New note to Trash when it was left with no title and
 * no body. It is still under the name it was created with and holds only
 * whitespace. Leaving a note saves it first, so the server copy is the one to
 * check. It goes to Trash rather than away for good: if another tab wrote in
 * it after the check, it can still be restored from Recently deleted.
 */
export async function discardIfBlank(created: { id: string; name: string }): Promise<boolean> {
  const doc = await getNoteRequest(created.id).catch(() => undefined);
  if (!doc || doc.name !== created.name || doc.content.trim() !== '') return false;
  checkResponse(await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: [created.id] } }));
  return true;
}
