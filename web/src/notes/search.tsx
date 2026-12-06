import { keepPreviousData, useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { isIndexing } from '../drive/listing';
import { registerSearchFocusFirstResult } from '../shell/search-adapter';
import { formatOperatorChipLabel, parseQueryOperators, removeOperatorToken } from '../shell/search-operators';
import { useShellState } from '../shell/state';
import '../drive/drive.css';

type SearchQuery = NonNullable<operations['searchNotes']['parameters']['query']>;
type NoteSearchSort = NonNullable<SearchQuery['sort']>;
type NoteSearchResults = components['schemas']['NoteSearchResults'];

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

/** Moves focus between the Workspace Header search bar and the result links with the arrow keys. */
export function focusSearchHit(from: Element | null, step: 1 | -1): boolean {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('#notes-search-hits .notes-search-title')];
  if (links.length === 0) return false;
  const index = from instanceof HTMLAnchorElement ? links.indexOf(from) : -1;
  const next = index + step;
  if (next < 0) useShellState.getState().focusHeaderSearch('notes', { open: false });
  else links[Math.min(next, links.length - 1)]?.focus();
  return true;
}

export function NoteSearchResultList({ userID, params, folder, noteID, onChange, onSort, onClear }: {
  userID: string;
  params: NoteSearchParams;
  /** The folder the list shows; offers the "This folder" scope while searching. */
  folder?: { id: string; name: string };
  noteID?: string;
  onChange: (next: NoteSearchParams, replace?: boolean) => void;
  onSort: (sort: NoteSearchSort) => void;
  onClear: () => void;
}) {
  const { q, tag, folder: scopedFolder, sort = 'relevance' } = params;
  const [settledQ, setSettledQ] = useState(q);
  useEffect(() => registerSearchFocusFirstResult('notes', () => focusSearchHit(null, 1)), []);
  useEffect(() => {
    if (!q || !settledQ) {
      setSettledQ(q);
      return;
    }
    if (q === settledQ) return;
    const timer = window.setTimeout(() => setSettledQ(q), 150);
    return () => window.clearTimeout(timer);
  }, [q, settledQ]);

  const query = useInfiniteQuery<NoteSearchResults, Error, InfiniteData<NoteSearchResults>, QueryKey, string | undefined>({
    queryKey: ['notes', userID, 'search', settledQ, tag, scopedFolder, sort],
    initialPageParam: undefined,
    // Keep the last results on screen while the next keystroke's results load.
    placeholderData: keepPreviousData,
    retry: (count, error) => !isIndexing(error) && count < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchNotesRequest({ q: settledQ, tag, folder_id: scopedFolder, sort, cursor: pageParam }, signal),
  });
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const count = query.data?.pages[0]?.total_count ?? 0;
  const indexing = isIndexing(query.error);
  const scoped = Boolean(scopedFolder);
  const scopeFolder = scoped ? undefined : folder?.id;
  const typedOperators = useMemo(
    () => parseQueryOperators(q ?? '', ['notes']).operators,
    [q],
  );

  return (
    <section className="notes-search-results" aria-labelledby="notes-search-heading" data-stale={query.isPlaceholderData || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClear();
        } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.target instanceof HTMLAnchorElement
          && focusSearchHit(event.target, event.key === 'ArrowDown' ? 1 : -1)) {
          event.preventDefault();
        }
      }}>
      <h2 id="notes-search-heading" className="sr-only">Notes search results</h2>
      {(folder || scoped || tag || typedOperators.length > 0) && (
        <div className="drive-search-chips notes-search-scope" role="group" aria-label="Notes search filters" data-testid="notes-search-chips">
          {(folder || scoped) && (
            <div className="notes-scope-switch" role="group" aria-label="Search in">
              <button type="button" aria-pressed={!scoped} onClick={() => {
                if (scoped) onChange({ ...params, folder: undefined }, true);
              }}>All notes</button>
              <button type="button" aria-pressed={scoped} disabled={!scoped && !folder}
                title={folder && (!scoped || scopedFolder === folder.id) ? folder.name : undefined}
                onClick={() => {
                  if (!scoped && scopeFolder) onChange({ ...params, folder: scopeFolder }, true);
                }}>This folder</button>
            </div>
          )}
          {tag && (
            <button type="button" className="drive-chip" aria-label={`Remove tag #${tag}`}
              onClick={() => onChange({ ...params, tag: undefined })}>
              <bdi>#{tag}</bdi><X aria-hidden="true" size={13} />
            </button>
          )}
          {typedOperators.map((op) => {
            const label = formatOperatorChipLabel(op, 'notes');
            return (
              <button
                key={`${op.key}-${op.canonicalValue}-${op.start}`}
                type="button"
                className="drive-chip"
                aria-pressed="true"
                aria-label={`Remove filter: ${label}`}
                onClick={() => {
                  const nextQ = removeOperatorToken(q ?? '', op).trim() || undefined;
                  onChange({ ...params, q: nextQ }, true);
                }}
              >
                <bdi>{label}</bdi><X aria-hidden="true" size={13} />
              </button>
            );
          })}
        </div>
      )}
      <div className="notes-search-bar">
        <p className="notes-search-summary" role="status">
          {indexing ? 'Indexing notes…' : query.isPending ? 'Searching Notes…' : query.data
            ? (count === 0 ? 'No matching notes.' : `${count} ${count === 1 ? 'result' : 'results'}`) : ''}
        </p>
        <select className="notes-search-sort" value={sort} aria-label="Sort results"
          onChange={(event) => onSort(event.currentTarget.value as NoteSearchSort)}>
          <option value="relevance">Relevance</option>
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="name">Name</option>
        </select>
      </div>
      {query.isError && !query.data && !indexing && <div className="drive-search-error">
        <p role="alert">{query.error.message || 'Could not search Notes.'}</p>
        <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
      </div>}
      <ul className="notes-search-hits" id="notes-search-hits">
        {items.map((hit) => (
          <li key={hit.id} className="notes-search-hit">
            <Link to="/notes/$noteId" params={{ noteId: hit.id }} search={params} className="notes-search-title"
              aria-current={hit.id === noteID ? 'page' : undefined}>
              <bdi><HighlightedTextView value={hit.title_highlight} markClassName="notes-search-mark" /></bdi>
            </Link>
            <p className="notes-search-path"><bdi><HighlightedTextView value={hit.path_highlight} markClassName="notes-search-mark" /></bdi></p>
            {hit.snippet && <p className="notes-search-snippet"><bdi><HighlightedTextView value={hit.snippet} markClassName="notes-search-mark" /></bdi></p>}
          </li>
        ))}
      </ul>
      {query.isFetchNextPageError && <p role="alert">Could not load more results.</p>}
      {query.hasNextPage && <button type="button" className="secondary-button notes-list-more" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</button>}
    </section>
  );
}
