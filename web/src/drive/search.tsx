import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Folder, ListFilter, Search, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { DriveEntryCheckbox, DriveEntryContextMenu, driveEntrySelectionProps, DriveRowMenu, type DriveEntrySelection } from './entries';
import { isIndexing } from './listing';
import { folderPath, formatSize, listTime } from './views';
import { ItemName } from './item-name';
import { FileIcon } from './file-icon';
import { fileKind, fileKindLabel, isFileKind } from './file-kind';
import './drive.css';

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
  { value: 'markdown', label: 'Markdown' },
  { value: 'folder', label: 'Folders' },
  { value: 'document', label: 'Documents' },
  { value: 'pdf', label: 'PDF' },
  { value: 'image', label: 'Images' },
  { value: 'audio', label: 'Audio' },
  { value: 'video', label: 'Video' },
  { value: 'code', label: 'Code' },
];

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

  // Spans that touch or overlap are one match, so they draw as one mark.
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of validSpans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  const segments: Array<{ text: string; highlighted: boolean }> = [];
  let cursor = 0;
  for (const span of merged) {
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

export function HighlightedTextView({ value, markClassName = 'drive-search-mark' }: { value: HighlightedText; markClassName?: string }) {
  const segments = splitHighlightedSegments(value);
  return (
    <>
      {segments.map((segment, index) => segment.highlighted
        ? <mark key={index} className={markClassName}>{segment.text}</mark>
        : <Fragment key={index}>{segment.text}</Fragment>)}
    </>
  );
}

/**
 * A hit's kind as the file list words it. For a name the list cannot place,
 * the search's own category, so the row agrees with the type filter.
 */
function hitKindLabel(hit: SearchHit) {
  const kind = fileKind(hit);
  if (kind !== 'other') return fileKindLabel(kind);
  return isFileKind(hit.media_category) ? fileKindLabel(hit.media_category) : fileKindLabel('other');
}

/**
 * A hit's folder, written as folderPath writes it ("All files › Documents ›
 * Reports"), keeping any match highlighted in the folder names.
 */
function HitFolderPath({ hit }: { hit: SearchHit }) {
  const chars = Array.from(hit.path_highlight.text);
  const cut = chars.lastIndexOf('/');
  if (cut < 0) return <>All files</>;
  const folders = splitHighlightedSegments(hit.path_highlight).reduce<{ at: number; segments: Array<{ text: string; highlighted: boolean }> }>(
    (acc, segment) => {
      const segmentChars = Array.from(segment.text);
      const kept = segmentChars.slice(0, Math.max(0, cut - acc.at)).join('');
      if (kept) acc.segments.push({ ...segment, text: kept });
      acc.at += segmentChars.length;
      return acc;
    }, { at: 0, segments: [] }).segments;
  return (
    <>
      All files ›{' '}
      {folders.map((segment, index) => {
        const text = segment.text.replaceAll('/', ' › ');
        return segment.highlighted
          ? <mark key={index} className="drive-search-mark">{text}</mark>
          : <Fragment key={index}>{text}</Fragment>;
      })}
    </>
  );
}

export function DriveSearchBar({
  params, inTrash, allowTrash, onChange, onClear,
}: {
  params: DriveSearchParams;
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
      <form className="drive-search-form" onSubmit={handleSubmit}>
        <label htmlFor="pillar-filter" className="sr-only">{searchLabel}</label>
        <div className="drive-search-input-wrap">
          <Search size={16} strokeWidth={1.5} aria-hidden="true" />
          <input
            ref={inputRef}
            id="pillar-filter"
            data-testid="drive-search-input"
            type="search"
            name="q"
            title={`${searchLabel} (/)`}
            value={draft}
            placeholder={searchLabel}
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
            <Tip label="Clear search">
              <button type="button" className="icon-button drive-search-clear" aria-label="Clear search" onClick={handleClear}>
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Tip>
          )}
        </div>
      </form>
      <Menu side="bottom" trigger={<MenuTrigger render={<IconButton icon={ListFilter} label="Search filters" className="drive-search-filters"
        data-active={!!(params.type || params.scope === 'trash' || params.hidden) || undefined} />} />}>
        {typeChips.map((chip) => (
          <BaseMenu.CheckboxItem key={chip.value} className="menu-item drive-search-filter" checked={params.type === chip.value}
            closeOnClick onCheckedChange={() => toggleType(chip.value)}>{chip.label}</BaseMenu.CheckboxItem>
        ))}
        {allowTrash && !inTrash && <BaseMenu.CheckboxItem className="menu-item drive-search-filter"
          checked={params.scope === 'trash'} closeOnClick onCheckedChange={() => toggleScope('trash')}>In Trash</BaseMenu.CheckboxItem>}
        <BaseMenu.CheckboxItem className="menu-item drive-search-filter" checked={!!params.hidden}
          closeOnClick onCheckedChange={toggleHidden}>Include hidden</BaseMenu.CheckboxItem>
      </Menu>
    </search>
  );
}

export function useDriveSearchResults(userID: string, params: DriveSearchParams, folder: string | undefined, inTrash: boolean, enabled: boolean) {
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
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (q) => isIndexing(q.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchDriveRequest({ ...queryParams, cursor: pageParam }, signal),
  });

  const pages = query.data?.pages ?? [];
  return {
    query,
    sort,
    hits: pages.flatMap((page) => page.items ?? []),
    totalCount: pages[0]?.total_count ?? 0,
    selectionKey: JSON.stringify(queryParams),
  };
}

export function DriveSearchResults({ results, selection, contextActions, renderName, onSortChange, scope, compact = false, releaseAfterMenu }: {
  results: ReturnType<typeof useDriveSearchResults>;
  /** Phone rows: the name over the folder it is in, and a ⋯ button; checkboxes only while selecting. */
  compact?: boolean;
  /** Lets a row its ⋯ menu selected go again when the menu closes (see DriveRowMenu). */
  releaseAfterMenu?: (id: string) => void;
  selection?: DriveEntrySelection;
  contextActions: ReactNode;
  renderName: (hit: SearchHit, name: ReactNode) => ReactNode;
  onSortChange: (sort: DriveSearchSort) => void;
  /** Where to search, when there is a current folder to narrow to. All of Drive is the default. */
  scope?: { folderLabel: string; inFolder: boolean; set: (inFolder: boolean) => void };
}) {
  const { query, sort, hits, totalCount } = results;
  const indexing = isIndexing(query.error);
  const unavailable = query.error instanceof APIError && query.error.code === 'storage_unavailable';
  const missingScope = query.error instanceof APIError && query.error.status === 404;

  let summary: ReactNode = '';
  if (query.isSuccess) {
    summary = totalCount === 0
      ? 'No matching items found.'
      : `${totalCount} ${totalCount === 1 ? 'result' : 'results'}`;
  }

  const hitName = (hit: SearchHit) => <ItemName name={hit.name_highlight.text} kind={hit.kind} segments={splitHighlightedSegments(hit.name_highlight)} />;
  const pathLink = (hit: SearchHit) => hit.in_trash
    ? <bdi><HitFolderPath hit={hit} /></bdi>
    : <Link to="/drive" search={{ folder: hit.parent_id || undefined, select: hit.id }} className="drive-row-link" aria-label={'Go to folder ' + folderPath(hit.path)}>
      <bdi><HitFolderPath hit={hit} /></bdi>
    </Link>;
  const nameCell = (hit: SearchHit, name: ReactNode) => (
    <div className="drive-search-hit-name">
      {hit.in_trash ? <Link to="/drive" search={{ view: 'trash' }} className="drive-item-name" aria-label={hit.name}>
        <FileIcon item={hit} size={16} />{name}
      </Link> : renderName(hit, name)}
      {hit.in_trash && <span className="drive-badge">Trash</span>}
      {hit.hidden && <span className="drive-badge">Hidden</span>}
    </div>
  );
  const selecting = compact && !!selection && selection.selected.size > 0;

  const table = compact ? (
    <div className="drive-table-scroll" role="region" aria-label="Drive search results" tabIndex={0}>
      <table className="drive-table drive-search-table" data-compact="" data-selecting={selecting || undefined} data-selectable={!!selection || undefined}>
        <caption className="sr-only">Drive search results</caption>
        <thead className="drive-compact-head">
          <tr>
            <th scope="col"><span className="sr-only">Select</span></th>
            <th scope="col">Name</th>
            <th scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {hits.map((hit) => {
            const interaction = hit.in_trash ? undefined : selection;
            return (
              <tr key={hit.id} {...(interaction && driveEntrySelectionProps(hit, interaction, selecting))}>
                <td className="drive-check-cell">{interaction && <DriveEntryCheckbox item={hit} {...interaction} />}</td>
                <th scope="row" className="drive-compact-cell">
                  {nameCell(hit, hitName(hit))}
                  <span className="drive-row-meta drive-search-path">{pathLink(hit)}</span>
                </th>
                <td className="drive-compact-end">
                  {interaction && <DriveRowMenu item={hit} selected={interaction.selected} select={interaction.select} actions={contextActions} release={releaseAfterMenu} />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  ) : (
    <div className="drive-table-scroll" role="region" aria-label="Drive search results" tabIndex={0}>
      <table className="drive-table drive-search-table" data-selectable={!!selection || undefined}>
        <caption className="sr-only">Drive search results</caption>
        <thead>
          <tr>
            {selection && <th scope="col"><span className="sr-only">Select</span></th>}
            <th scope="col">Name</th>
            <th scope="col">Folder</th>
            <th scope="col">Kind</th>
            <th scope="col">Size</th>
            <th scope="col">{hits[0]?.in_trash ? 'Expires' : 'Modified'}</th>
          </tr>
        </thead>
        <tbody>
          {hits.map((hit) => {
            const interaction = hit.in_trash ? undefined : selection;
            return (
              <tr key={hit.id} {...(interaction && driveEntrySelectionProps(hit, interaction))}>
                {selection && <td>{interaction && <DriveEntryCheckbox item={hit} {...interaction} />}</td>}
                <th scope="row">
                  {nameCell(hit, hitName(hit))}
                  {hit.body_snippet && (
                    <p className="drive-search-snippet"><bdi><HighlightedTextView value={hit.body_snippet} /></bdi></p>
                  )}
                </th>
                <td className="drive-search-path">{pathLink(hit)}</td>
                <td>{hitKindLabel(hit)}</td>
                <td>{hit.kind === 'file' || hit.in_trash ? formatSize(hit.size_bytes) : null}</td>
                <td>{listTime(hit.in_trash ? hit.expires_at : hit.modified_at)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="drive-search-results">
      <div className="drive-search-toolbar">
        <p className="drive-search-summary" role="status">{summary}</p>
        {scope && (
          <div className="drive-search-scope" role="group" aria-label="Search in">
            <button type="button" className="drive-chip" aria-pressed={!scope.inFolder} onClick={() => scope.set(false)}>All of Drive</button>
            <button type="button" className="drive-chip" aria-pressed={scope.inFolder} onClick={() => scope.set(true)}>
              <Folder size={14} aria-hidden="true" /><bdi>{scope.folderLabel}</bdi>
            </button>
          </div>
        )}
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

      {query.isSuccess && hits.length > 0 && (selection
        ? <DriveEntryContextMenu {...selection} actions={contextActions}>{table}</DriveEntryContextMenu>
        : table)}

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
