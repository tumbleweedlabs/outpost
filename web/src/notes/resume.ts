/*
 * Picking up where you left off: the note and list last open in Notes, kept
 * in this browser, and clean-up for a new note that was left empty.
 */
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import { getNoteRequest, type ListedNote } from './api';

interface LastNote {
  note: string;
  in?: string;
}

const key = (userID: string) => `outpost.notes.last.${userID}`;

export function rememberLastNote(userID: string, last: LastNote) {
  try {
    localStorage.setItem(key(userID), JSON.stringify(last));
  } catch {
    // Storage can be blocked; Notes then opens on the most recent note.
  }
}

function readLastNote(userID: string): LastNote | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(userID)) ?? 'null');
    if (value && typeof value === 'object' && typeof (value as LastNote).note === 'string') return value as LastNote;
  } catch {
    // Missing or unreadable: fall back to the most recent note.
  }
  return undefined;
}

/** The note to open on arrival: the last one open, if it is still a note, else the most recently edited. */
export async function noteToResume(userID: string, signal: AbortSignal): Promise<LastNote | undefined> {
  const last = readLastNote(userID);
  if (last) {
    const doc = await getNoteRequest(last.note, signal).catch(() => undefined);
    if (doc?.in_note_folder) return last;
  }
  // Pinned notes come first in the list, so take the newest of the first page.
  const recent = requireData(await apiClient.GET('/api/v1/notes', {
    signal, params: { query: { sort: 'modified', limit: 100 } },
  }));
  const note = (recent.items ?? []).reduce<ListedNote | undefined>(
    (newest, item) => !newest || Date.parse(item.modified_at) > Date.parse(newest.modified_at) ? item : newest, undefined);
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
