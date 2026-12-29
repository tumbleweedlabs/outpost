import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type NoteLinkTarget = components['schemas']['NoteLinkTarget'];
export type RelatedNoteLink = components['schemas']['RelatedNoteLink'];

export async function resolveWikilink(id: string, target: string, signal?: AbortSignal) {
  return requireData(
    await apiClient.GET('/api/v1/notes/{id}/wikilink', {
      signal,
      params: { path: { id }, query: { target } },
    }),
  );
}

export async function suggestWikilinks(id: string, q: string, signal: AbortSignal) {
  return requireData(
    await apiClient.GET('/api/v1/notes/{id}/wikilink-suggestions', {
      signal,
      params: { path: { id }, query: { q } },
    }),
  );
}

export async function createWikilinkNote(id: string, target: string) {
  return requireData(
    await apiClient.POST('/api/v1/notes/{id}/wikilink', {
      params: { path: { id } },
      body: { target },
    }),
  );
}

export async function readRelatedLinks(id: string, signal: AbortSignal) {
  return requireData(
    await apiClient.GET('/api/v1/notes/{id}/related', {
      signal,
      params: { path: { id } },
    }),
  );
}

export function noteLinkHref(id: string, line?: number) {
  return '/notes/' + encodeURIComponent(id) + (line ? '?line=' + line : '');
}

export function isPlainLinkClick(
  event: Pick<
    MouseEvent,
    'button' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'defaultPrevented'
  >,
) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}
