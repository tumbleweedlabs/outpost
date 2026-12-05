import { keepPreviousData, useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleHelp, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { isIndexing } from '../drive/listing';
import { HighlightedTextView } from '../drive/search';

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

/** Moves focus between the search box and the result links with the arrow keys. */
export function focusSearchHit(from: Element | null, step: 1 | -1): boolean {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('#notes-search-hits .notes-search-title')];
  if (links.length === 0) return false;
  const index = from instanceof HTMLAnchorElement ? links.indexOf(from) : -1;
  const next = index + step;
  if (next < 0) document.getElementById('pillar-filter')?.focus();
  else links[Math.min(next, links.length - 1)]?.focus();
  return true;
}

export function NoteSearchBox({ params, folder, onChange, onClear }: {
  params: NoteSearchParams;
  /** The folder the list shows; offers the "This folder" scope while searching. */
  folder?: { id: string; name: string };
  onChange: (next: NoteSearchParams, replace?: boolean) => void;
  onClear: () => void;
}) {
  const propertyHelpID = useId();
  const [draft, setDraft] = useState(params.q ?? '');
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const current = useRef({ params, onChange });
  current.current = { params, onChange };

  useEffect(() => {
    window.clearTimeout(timer.current);
    setDraft(params.q ?? '');
  }, [params.q]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function commit(value: string) {
    window.clearTimeout(timer.current);
    const { onChange, params } = current.current;
    if ((params.q ?? '') === (value.trim() ? value : '')) return;
    onChange({ ...params, q: value.trim() ? value : undefined }, isNoteSearchActive(params));
  }

  function update(value: string) {
    setDraft(value);
    window.clearTimeout(timer.current);
    if (!composing.current) timer.current = window.setTimeout(() => commit(value), 180);
  }

  function clear() {
    window.clearTimeout(timer.current);
    setDraft('');
    onClear();
  }

  const active = isNoteSearchActive(params) || Boolean(draft.trim());
  const scoped = Boolean(params.folder);
  const scopeFolder = scoped ? undefined : folder?.id;
  return (
    <search aria-label="Search Notes" className="drive-search notes-search">
      <form className="drive-search-form" action="/notes" method="get" onSubmit={(event) => {
        event.preventDefault();
        if (!composing.current) commit(draft);
      }}>
        <label className="sr-only" htmlFor="pillar-filter">Search Notes</label>
        <div className="drive-search-input-wrap">
          <Search size={16} strokeWidth={1.5} aria-hidden="true" />
          <input id="pillar-filter" data-testid="pillar-filter" type="search" name="q" maxLength={1024} aria-describedby={propertyHelpID}
            aria-controls="notes-search-hits" enterKeyHint="search"
            value={draft} placeholder="Search Notes" autoComplete="off" autoCapitalize="none" spellCheck={false}
            onChange={(event) => update(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape' && active) {
                event.preventDefault();
                clear();
              } else if (event.key === 'ArrowDown' && focusSearchHit(null, 1)) {
                event.preventDefault();
              }
            }}
            onCompositionStart={() => { composing.current = true; window.clearTimeout(timer.current); }}
            onCompositionEnd={(event) => { composing.current = false; update(event.currentTarget.value); }} />
          <Popover label="Search tips" side="bottom" align="end" testID="notes-search-tips" trigger={
            <IconButton icon={CircleHelp} label="Search tips" className="notes-search-help" />
          }>
            <p className="notes-search-tip">Type words to find notes that contain them.</p>
            <p className="notes-search-tip">Filter by a property with <code>status = draft</code>.</p>
            <p className="notes-search-tip">Use the arrow keys to move through the results, and Escape to go back to your list.</p>
          </Popover>
          {active && (
            <Tip label="Clear search">
              <button type="button" className="icon-button drive-search-clear" aria-label="Clear search" onClick={clear}>
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Tip>
          )}
        </div>
      </form>
      <p id={propertyHelpID} className="sr-only">Filter by property with status = draft.</p>
      {active && (folder || scoped || params.tag) && <div className="drive-search-chips notes-search-scope" role="group" aria-label="Notes search filters">
        {(folder || scoped) && <div className="notes-scope-switch" role="group" aria-label="Search in">
          <button type="button" aria-pressed={!scoped} onClick={() => {
            if (scoped) onChange({ ...params, q: draft.trim() ? draft : undefined, folder: undefined }, true);
          }}>All notes</button>
          <button type="button" aria-pressed={scoped} disabled={!scoped && !folder}
            title={folder && (!scoped || params.folder === folder.id) ? folder.name : undefined}
            onClick={() => {
              if (!scoped && scopeFolder) onChange({ ...params, q: draft.trim() ? draft : undefined, folder: scopeFolder }, true);
            }}>This folder</button>
        </div>}
        {params.tag && <button type="button" className="drive-chip" aria-label={`Remove tag #${params.tag}`}
          onClick={() => {
            window.clearTimeout(timer.current);
            onChange({ ...params, q: draft.trim() ? draft : undefined, tag: undefined });
          }}><bdi>#{params.tag}</bdi><X aria-hidden="true" size={13} /></button>}
      </div>}
    </search>
  );
}

export function NoteSearchResultList({ userID, params, noteID, onSort, onClear }: {
  userID: string;
  params: NoteSearchParams;
  noteID?: string;
  onSort: (sort: NoteSearchSort) => void;
  onClear: () => void;
}) {
  const { q, tag, folder, sort = 'relevance' } = params;
  const query = useInfiniteQuery<NoteSearchResults, Error, InfiniteData<NoteSearchResults>, QueryKey, string | undefined>({
    queryKey: ['notes', userID, 'search', q, tag, folder, sort],
    initialPageParam: undefined,
    // Keep the last results on screen while the next keystroke's results load.
    placeholderData: keepPreviousData,
    retry: (count, error) => !isIndexing(error) && count < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchNotesRequest({ q, tag, folder_id: folder, sort, cursor: pageParam }, signal),
  });
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const count = query.data?.pages[0]?.total_count ?? 0;
  const indexing = isIndexing(query.error);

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
