import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';

type SearchQuery = NonNullable<operations['searchNotes']['parameters']['query']>;
export type NoteSearchSort = NonNullable<SearchQuery['sort']>;
export type NoteSearchResults = components['schemas']['NoteSearchResults'];

export async function searchNotesRequest(query: SearchQuery, signal: AbortSignal): Promise<NoteSearchResults> {
  return requireData(await apiClient.GET('/api/v1/notes/search', { signal, params: { query } }));
}

export interface NoteSearchParams {
  q?: string;
  tag?: string;
  folder?: string;
  sort?: NoteSearchSort;
  /** What the note list shows: `all`, or a folder ID. Not part of the search itself. */
  in?: string;
  /** On a phone, the folders screen in front of the list. */
  view?: 'folders';
}

export function validateNoteSearch(search: Record<string, unknown>): NoteSearchParams {
  const out: NoteSearchParams = {};
  if (typeof search.q === 'string' && search.q.trim()) out.q = search.q;
  if (typeof search.tag === 'string' && search.tag.trim()) out.tag = search.tag;
  if (typeof search.folder === 'string' && search.folder) out.folder = search.folder;
  if (search.sort === 'relevance' || search.sort === 'newest' || search.sort === 'oldest' || search.sort === 'name') {
    out.sort = search.sort;
  }
  if (typeof search.in === 'string' && search.in) out.in = search.in;
  if (search.view === 'folders') out.view = 'folders';
  return out;
}

export function isNoteSearchActive(params: NoteSearchParams): boolean {
  return Boolean(params.q?.trim() || params.tag || params.folder);
}
