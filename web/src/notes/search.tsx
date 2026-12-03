import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleHelp, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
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
  return out;
}

export function isNoteSearchActive(params: NoteSearchParams): boolean {
  return Boolean(params.q?.trim() || params.tag || params.folder);
}

export function NoteSearchBox({ params, folder, live, onChange }: {
  params: NoteSearchParams;
  folder?: { id: string; name: string };
  live: boolean;
  onChange: (next: NoteSearchParams, replace?: boolean) => void;
}) {
  const propertyHelpID = useId();
  const [draft, setDraft] = useState(params.q ?? '');
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef({ params, live, onChange });
  current.current = { params, live, onChange };

  useEffect(() => {
    window.clearTimeout(timer.current);
    setDraft(params.q ?? '');
  }, [params.q]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function commit(value: string, replace = false) {
    window.clearTimeout(timer.current);
    const { onChange, params } = current.current;
    onChange({ ...params, q: value.trim() ? value : undefined }, replace && isNoteSearchActive(params));
  }

  function update(value: string) {
    setDraft(value);
    window.clearTimeout(timer.current);
    if (live && !composing.current) {
      timer.current = window.setTimeout(() => {
        if (current.current.live) commit(value, true);
      }, 180);
    }
  }

  function clear() {
    window.clearTimeout(timer.current);
    setDraft('');
    onChange({});
    input.current?.focus();
  }

  const scoped = Boolean(params.folder);
  return (
    <search aria-label="Search Notes" className="drive-search">
      <form className="drive-search-form" action="/notes" method="get" onSubmit={(event) => {
        event.preventDefault();
        if (!composing.current) commit(draft);
      }}>
        <label className="sr-only" htmlFor="pillar-filter">Search Notes</label>
        <div className="drive-search-input-wrap">
          <Search size={16} aria-hidden="true" />
          <input ref={input} id="pillar-filter" data-testid="pillar-filter" type="search" name="q" maxLength={1024} aria-describedby={propertyHelpID}
            value={draft} placeholder="Search Notes" autoComplete="off" autoCapitalize="none" spellCheck={false}
            onChange={(event) => update(event.currentTarget.value)}
            onCompositionStart={() => { composing.current = true; window.clearTimeout(timer.current); }}
            onCompositionEnd={(event) => { composing.current = false; update(event.currentTarget.value); }} />
          <Popover label="Search tips" side="bottom" align="end" testID="notes-search-tips" trigger={
            <button type="button" className="icon-button notes-search-help" aria-label="Search tips" title="Search tips">
              <CircleHelp size={15} aria-hidden="true" />
            </button>
          }>
            <p className="notes-search-tip">Type words to find notes that contain them.</p>
            <p className="notes-search-tip">Filter by a property with <code>status = draft</code>.</p>
          </Popover>
          {(draft || isNoteSearchActive(params)) && (
            <button type="button" className="icon-button drive-search-clear" aria-label="Clear search" onClick={clear}>
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <button type="submit" className="secondary-button">Search</button>
      </form>
      <p id={propertyHelpID} className="sr-only">Filter by property with status = draft.</p>
      {(folder || scoped || params.tag) && <div className="drive-search-chips" role="group" aria-label="Notes search filters">
        {(folder || scoped) && <button type="button" className="drive-chip" aria-pressed={scoped}
          title={folder && (!scoped || params.folder === folder.id) ? folder.name : undefined}
          onClick={() => {
            window.clearTimeout(timer.current);
            onChange({ ...params, q: draft.trim() ? draft : undefined, folder: scoped ? undefined : folder?.id });
          }}>This folder</button>}
        {params.tag && <button type="button" className="drive-chip" aria-label={`Remove tag #${params.tag}`}
          onClick={() => {
            window.clearTimeout(timer.current);
            onChange({ ...params, q: draft.trim() ? draft : undefined, tag: undefined });
          }}><bdi>#{params.tag}</bdi><X aria-hidden="true" size={13} /></button>}
      </div>}
    </search>
  );
}

export function NoteSearchResultList({ userID, params, onSort }: {
  userID: string;
  params: NoteSearchParams;
  onSort: (sort: NoteSearchSort) => void;
}) {
  const { q, tag, folder, sort = 'relevance' } = params;
  const query = useInfiniteQuery<NoteSearchResults, Error, InfiniteData<NoteSearchResults>, QueryKey, string | undefined>({
    queryKey: ['notes', userID, 'search', q, tag, folder, sort],
    initialPageParam: undefined,
    retry: (count, error) => !isIndexing(error) && count < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchNotesRequest({ q, tag, folder_id: folder, sort, cursor: pageParam }, signal),
  });
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const count = query.data?.pages[0]?.total_count ?? 0;
  const indexing = isIndexing(query.error);

  return (
    <section className="work-surface notes-search-results" aria-labelledby="notes-search-heading">
      <div className="drive-search-toolbar">
        <h2 id="notes-search-heading">Notes search results</h2>
        <label className="drive-sort">Sort results
          <select value={sort} onChange={(event) => onSort(event.currentTarget.value as NoteSearchSort)}>
            <option value="relevance">Relevance</option>
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="name">Name</option>
          </select>
        </label>
      </div>
      <p className="drive-search-summary" role="status">
        {indexing ? 'Indexing notes…' : query.isPending ? 'Searching Notes…' : query.data
          ? (count === 0 ? 'No matching notes.' : `${count} ${count === 1 ? 'result' : 'results'}`) : ''}
      </p>
      {query.isError && !query.data && !indexing && <div className="drive-search-error">
        <p role="alert">{query.error.message || 'Could not search Notes.'}</p>
        <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
      </div>}
      {items.length > 0 && <ul className="notes-search-hits">
        {items.map((hit) => (
          <li key={hit.id}>
            <Link to="/notes/$noteId" params={{ noteId: hit.id }} search={params} className="notes-list-link">
              <bdi><HighlightedTextView value={hit.title_highlight} /></bdi>
            </Link>
            <p className="notes-search-path"><bdi><HighlightedTextView value={hit.path_highlight} /></bdi></p>
            {hit.snippet && <p className="notes-search-snippet"><bdi><HighlightedTextView value={hit.snippet} /></bdi></p>}
          </li>
        ))}
      </ul>}
      {query.isFetchNextPageError && <p role="alert">Could not load more results.</p>}
      {query.hasNextPage && <button type="button" className="secondary-button" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</button>}
    </section>
  );
}
