import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { File, Folder, Search, X } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { isIndexing } from './listing';
import { formatSize, modifiedTime } from './views';

export type SearchResults = components['schemas']['SearchResults'];
export type SearchHit = components['schemas']['SearchHit'];
export type HighlightedText = components['schemas']['HighlightedText'];
export type HighlightSpan = components['schemas']['HighlightSpan'];
type SearchQuery = NonNullable<operations['searchDriveItems']['parameters']['query']>;

export async function searchDriveRequest(query: SearchQuery, signal: AbortSignal): Promise<SearchResults> {
  return requireData(await apiClient.GET('/api/v1/drive/search', { signal, params: { query } }));
}

export type DriveSearchSort = NonNullable<SearchQuery['sort']>;
export type DriveSearchScope = 'folder' | 'trash';

export interface DriveSearchParams {
  q?: string;
  type?: string;
  scope?: DriveSearchScope;
  hidden?: boolean;
  sort?: DriveSearchSort;
}

const typeChips: readonly { value: string; label: string }[] = [
  { value: 'folder', label: 'Folders' },
  { value: 'document', label: 'Documents' },
  { value: 'pdf', label: 'PDF' },
  { value: 'image', label: 'Images' },
  { value: 'audio', label: 'Audio' },
  { value: 'video', label: 'Video' },
  { value: 'code', label: 'Code' },
];

const categoryLabels: Record<string, string> = {
  folder: 'Folder',
  pdf: 'PDF',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  markdown: 'Markdown',
  document: 'Document',
  spreadsheet: 'Spreadsheet',
  presentation: 'Presentation',
  text: 'Text',
  code: 'Code',
  archive: 'Archive',
  other: 'File',
};

export function isDriveSearchActive(params: DriveSearchParams): boolean {
  return Boolean(
    params.q?.trim() ||
    params.type ||
    params.scope ||
    params.hidden,
  );
}

export function splitHighlightedSegments(value: HighlightedText): Array<{ text: string; highlighted: boolean }> {
  const chars = Array.from(value.text);
  const validSpans = [...(value.spans ?? [])]
    .filter((span) => Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end > span.start && span.end <= chars.length)
    .sort((a, b) => a.start - b.start);

  if (validSpans.length === 0) {
    return value.text ? [{ text: value.text, highlighted: false }] : [];
  }

  const segments: Array<{ text: string; highlighted: boolean }> = [];
  let cursor = 0;
  for (const span of validSpans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      segments.push({ text: chars.slice(cursor, span.start).join(''), highlighted: false });
    }
    segments.push({ text: chars.slice(span.start, span.end).join(''), highlighted: true });
    cursor = span.end;
  }
  if (cursor < chars.length) {
    segments.push({ text: chars.slice(cursor).join(''), highlighted: false });
  }
  return segments;
}

export function HighlightedTextView({ value }: { value: HighlightedText }) {
  const segments = splitHighlightedSegments(value);
  return (
    <>
      {segments.map((segment, index) => segment.highlighted
        ? <mark key={index} className="drive-search-mark">{segment.text}</mark>
        : <Fragment key={index}>{segment.text}</Fragment>)}
    </>
  );
}

function formatHitType(hit: SearchHit): string {
  const base = categoryLabels[hit.media_category] ?? hit.media_category;
  if (hit.kind === 'folder' || !hit.extension) return base;
  if (hit.media_category === 'pdf' && hit.extension === 'pdf') return 'PDF';
  return `${base} · ${hit.extension}`;
}

export function DriveSearchBar({
  params, folder, folderLabel, inTrash, allowTrash, onChange, onClear,
}: {
  params: DriveSearchParams;
  folder?: string;
  folderLabel?: string;
  inTrash: boolean;
  allowTrash: boolean;
  onChange: (next: DriveSearchParams) => void;
  onClear: () => void;
}) {
  const [draft, setDraft] = useState(params.q ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<number | undefined>(undefined);
  const latestParams = useRef(params);
  latestParams.current = params;
  const active = isDriveSearchActive(params);
  const searchLabel = inTrash ? 'Search Trash' : 'Search Drive';
  const formID = useId();

  useEffect(() => {
    setDraft(params.q ?? '');
  }, [params.q]);

  useEffect(() => () => {
    window.clearTimeout(debounceRef.current);
  }, []);

  function commitQuery(value: string) {
    window.clearTimeout(debounceRef.current);
    const trimmed = value.trim();
    const next: DriveSearchParams = { ...latestParams.current, q: trimmed || undefined };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function handleInputChange(value: string) {
    setDraft(value);
    window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      commitQuery(value);
    }, 180);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    commitQuery(draft);
  }

  function toggleType(value: string) {
    window.clearTimeout(debounceRef.current);
    const nextType = params.type === value ? undefined : value;
    const next: DriveSearchParams = { ...params, q: draft.trim() || undefined, type: nextType };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function toggleScope(scope: DriveSearchScope) {
    window.clearTimeout(debounceRef.current);
    const nextScope = params.scope === scope ? undefined : scope;
    const next: DriveSearchParams = { ...params, q: draft.trim() || undefined, scope: nextScope };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function toggleHidden() {
    window.clearTimeout(debounceRef.current);
    const nextHidden = params.hidden ? undefined : true;
    const next: DriveSearchParams = { ...params, q: draft.trim() || undefined, hidden: nextHidden };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function handleClear() {
    window.clearTimeout(debounceRef.current);
    setDraft('');
    onClear();
    inputRef.current?.focus();
  }

  return (
    <search aria-label={searchLabel} className="drive-search">
      <form id={formID} className="drive-search-form" onSubmit={handleSubmit}>
        <label htmlFor="pillar-filter" className="sr-only">{searchLabel}</label>
        <div className="drive-search-input-wrap">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            id="pillar-filter"
            data-testid="drive-search-input"
            type="search"
            name="q"
            value={draft}
            placeholder={`${searchLabel} by name, path, or type (/)`}
            autoComplete="off"
            onChange={(event) => handleInputChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && (draft || active)) {
                event.preventDefault();
                handleClear();
              }
            }}
          />
          {(draft || active) && (
            <button type="button" className="icon-button drive-search-clear" aria-label="Clear search" onClick={handleClear}>
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <button type="submit" className="secondary-button">Search</button>
      </form>
      <div className="drive-search-chips" role="group" aria-label="Search filters">
        {typeChips.map((chip) => (
          <button
            key={chip.value}
            type="button"
            className="drive-chip"
            aria-pressed={params.type === chip.value}
            onClick={() => toggleType(chip.value)}
          >
            {chip.label}
          </button>
        ))}
        {folder && folderLabel && (
          <button
            type="button"
            className="drive-chip"
            aria-pressed={params.scope === 'folder'}
            onClick={() => toggleScope('folder')}
          >
            In <bdi>{folderLabel}</bdi>
          </button>
        )}
        {allowTrash && !inTrash && <button
          type="button"
          className="drive-chip"
          aria-pressed={params.scope === 'trash'}
          onClick={() => toggleScope('trash')}
        >
          In Trash
        </button>}
        <button
          type="button"
          className="drive-chip"
          aria-pressed={!!params.hidden}
          onClick={toggleHidden}
        >
          Include hidden
        </button>
      </div>
    </search>
  );
}

export function DriveSearchResults({
  userID, params, folder, inTrash, onSortChange, onClear,
}: {
  userID: string;
  params: DriveSearchParams;
  folder?: string;
  inTrash: boolean;
  onSortChange: (sort: DriveSearchSort) => void;
  onClear: () => void;
}) {
  const sort: DriveSearchSort = params.sort ?? 'relevance';
  const queryParams: Omit<SearchQuery, 'cursor'> = {
    q: params.q?.trim() || undefined,
    type: params.type || undefined,
    folder_id: params.scope === 'folder' ? folder : undefined,
    in_trash: inTrash || params.scope === 'trash' ? true : undefined,
    include_hidden: params.hidden ? true : undefined,
    sort,
  };

  const query = useInfiniteQuery<SearchResults, Error, InfiniteData<SearchResults>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, 'search', queryParams],
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (q) => isIndexing(q.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchDriveRequest({ ...queryParams, cursor: pageParam }, signal),
  });

  const indexing = isIndexing(query.error);
  const unavailable = query.error instanceof APIError && query.error.code === 'storage_unavailable';
  const missingScope = query.error instanceof APIError && query.error.status === 404;
  const pages = query.data?.pages ?? [];
  const items = pages.flatMap((page) => page.items ?? []);
  const totalCount = pages[0]?.total_count ?? 0;

  let summary: ReactNode = '';
  if (query.isSuccess) {
    summary = totalCount === 0
      ? 'No matching items found.'
      : `${totalCount} ${totalCount === 1 ? 'result' : 'results'}`;
  }

  return (
    <div className="drive-search-results">
      <div className="drive-search-toolbar">
        <p className="drive-search-summary" role="status">{summary}</p>
        <div className="drive-search-controls">
          <label className="drive-sort">
            Sort results
            <select value={sort} onChange={(event) => onSortChange(event.currentTarget.value as DriveSearchSort)}>
              <option value="relevance">Relevance</option>
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="name">Name</option>
              <option value="size">Size</option>
            </select>
          </label>
          <button type="button" className="secondary-button" onClick={onClear}>Clear search</button>
        </div>
      </div>

      {query.isPending && <p>Searching Drive…</p>}
      {indexing && <p role="status">Indexing files…</p>}
      {query.isError && !indexing && !query.data && (
        <div className="drive-search-error">
          <p role="alert">
            {missingScope
              ? 'The selected folder is no longer available.'
              : unavailable
                ? 'Drive storage is unavailable.'
                : 'Could not search Drive.'}
          </p>
          {!missingScope && (
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
          )}
        </div>
      )}

      {query.isSuccess && items.length > 0 && (
        <div className="drive-table-scroll" role="region" aria-label="Drive search results" tabIndex={0}>
          <table className="drive-table drive-search-table">
            <caption className="sr-only">Drive search results</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Path</th>
                <th scope="col">Type</th>
                <th scope="col">Size</th>
                <th scope="col">{items[0]?.in_trash ? 'Expires' : 'Modified'}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((hit) => {
                const Icon = hit.kind === 'folder' ? Folder : File;
                const destination = hit.in_trash
                  ? { view: 'trash' as const }
                  : hit.kind === 'folder'
                    ? { folder: hit.id }
                    : hit.parent_id
                      ? { folder: hit.parent_id }
                      : {};
                return (
                  <tr key={hit.id}>
                    <th scope="row">
                      <div className="drive-search-hit-name">
                        <Link to="/drive" search={destination} className="drive-item-name">
                          <Icon size={16} aria-hidden="true" />
                          <bdi><HighlightedTextView value={hit.name_highlight} /></bdi>
                        </Link>
                        {hit.in_trash && <span className="drive-badge">Trash</span>}
                        {hit.hidden && <span className="drive-badge">Hidden</span>}
                      </div>
                      {hit.body_snippet && (
                        <p className="drive-search-snippet"><bdi><HighlightedTextView value={hit.body_snippet} /></bdi></p>
                      )}
                    </th>
                    <td className="drive-search-path"><bdi><HighlightedTextView value={hit.path_highlight} /></bdi></td>
                    <td>{formatHitType(hit)}</td>
                    <td>{hit.kind === 'file' || hit.in_trash ? formatSize(hit.size_bytes) : '—'}</td>
                    <td>{hit.in_trash ? modifiedTime(hit.expires_at) : modifiedTime(hit.modified_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {query.isFetchNextPageError && <p role="status">Could not load more results.</p>}
      {query.hasNextPage && (
        <button
          type="button"
          className="secondary-button"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
}
