import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';

type Item = components['schemas']['Item'];
type Listing = components['schemas']['Listing'];
type Breadcrumb = components['schemas']['Breadcrumb'];

const drive = pillars.find((pillar) => pillar.path === '/drive')!;
const modifiedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function isIndexing(error: unknown) {
  return error instanceof APIError && error.code === 'drive_indexing';
}

function useListing(userID: string, folder: string | undefined, foldersOnly: boolean) {
  return useInfiniteQuery<Listing, Error, InfiniteData<Listing>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, folder ?? null, foldersOnly],
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ signal, pageParam }): Promise<Listing> => requireData(await apiClient.GET('/api/v1/drive/items', {
      signal,
      params: { query: { parent_id: folder, folders_only: foldersOnly, cursor: pageParam } },
    })),
  });
}

function FolderLink({ folder, className, children }: { folder?: string; className?: string; children: ReactNode }) {
  return (
    <Link to="/drive" search={{ folder }} className={className}
      activeOptions={{ exact: true, includeSearch: true, explicitUndefined: true }}>
      {children}
    </Link>
  );
}

function FolderNode({ userID, item, trail }: { userID: string; item: Item; trail: Set<string> }) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? trail.has(item.id);
  const childrenID = useId();
  return (
    <li>
      <div className="drive-tree-row">
        <button type="button" className="icon-button drive-disclosure"
          aria-label={(open ? 'Collapse ' : 'Expand ') + item.name} aria-expanded={open}
          aria-controls={childrenID} onClick={() => setExpanded(!open)}>
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </button>
        <FolderLink folder={item.id} className="drive-tree-link">
          <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi>
        </FolderLink>
      </div>
      <div id={childrenID} hidden={!open}>
        {open && <FolderBranch userID={userID} parent={item.id} trail={trail} />}
      </div>
    </li>
  );
}

function FolderBranch({ userID, parent, trail }: { userID: string; parent?: string; trail: Set<string> }) {
  const query = useListing(userID, parent, true);
  const indexing = isIndexing(query.error);
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  return (
    <>
      {(query.isPending || indexing) && <p className="drive-tree-status">Loading folders…</p>}
      {items.length > 0 && (
        <ul className="drive-tree-list">
          {items.map((item) => <FolderNode key={item.id} userID={userID} item={item} trail={trail} />)}
        </ul>
      )}
      {query.data && items.length === 0 && <p className="drive-tree-status">No subfolders</p>}
      {query.isError && !indexing && <p className="drive-tree-status" role="status">Could not load folders.</p>}
      {query.hasNextPage && <PageButton pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />}
      {query.isError && !indexing && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>}
    </>
  );
}

function PageButton({ pending, onClick }: { pending: boolean; onClick: () => void }) {
  return <button type="button" className="secondary-button" disabled={pending} onClick={onClick}>{pending ? 'Loading…' : 'Load more'}</button>;
}

function Breadcrumbs({ crumbs }: { crumbs: Breadcrumb[] }) {
  return (
    <nav aria-label="Drive breadcrumbs" className="drive-breadcrumbs">
      <ol>
        <li><FolderLink>All Files</FolderLink></li>
        {crumbs.map((folder) => <li key={folder.id}><FolderLink folder={folder.id}><bdi>{folder.name}</bdi></FolderLink></li>)}
      </ol>
    </nav>
  );
}

function formatSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit += 1;
  }
  return sizeFormat.format(bytes) + ' ' + units[unit];
}

function FileList({ items, label }: { items: Item[]; label: string }) {
  return (
    <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
      <table className="drive-table">
        <caption className="sr-only">{label} list</caption>
        <thead><tr><th scope="col">Name</th><th scope="col">Size</th><th scope="col">Modified</th></tr></thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id}>
              <td>
                {item.kind === 'folder' ? (
                  <FolderLink folder={item.id} className="drive-item-name">
                    <Folder size={18} aria-hidden="true" /><bdi>{item.name}</bdi>
                  </FolderLink>
                ) : <span className="drive-item-name"><File size={18} aria-hidden="true" /><bdi>{item.name}</bdi></span>}
              </td>
              <td>{item.kind === 'file' ? formatSize(item.size_bytes) : '—'}</td>
              <td>{item.modified_at ? <time dateTime={item.modified_at}>{modifiedFormat.format(new Date(item.modified_at))}</time> : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DriveBrowser({ userID, folder }: { userID: string; folder?: string }) {
  const query = useListing(userID, folder, false);
  const indexing = isIndexing(query.error);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const label = crumbs.at(-1)?.name ?? (folder ? 'Folder' : 'All Files');
  const trail = new Set(crumbs.map((crumb) => crumb.id));
  const title = useRef<HTMLHeadingElement>(null);
  const previousFolder = useRef(folder);
  useEffect(() => {
    if (folder !== previousFolder.current && !query.isPending) {
      previousFolder.current = folder;
      title.current?.focus();
    }
  }, [folder, query.isPending]);

  return (
    <PillarLayout pillar={drive} sidebar={
      <nav className="drive-sidebar" aria-label="Drive folders">
        <FolderLink className="drive-tree-link drive-tree-root"><FolderOpen size={18} aria-hidden="true" />All Files</FolderLink>
        <FolderBranch userID={userID} trail={trail} />
      </nav>
    }>
      <section className="work-surface drive-browser" aria-labelledby="drive-folder-title">
        <Breadcrumbs crumbs={crumbs} />
        <h2 id="drive-folder-title" ref={title} tabIndex={-1}><bdi>{label}</bdi></h2>
        {query.isPending && <p>Loading files…</p>}
        {indexing && <p role="status">Indexing files…</p>}
        {query.isError && !indexing && !query.data && (
          <>
            <p role="status">{query.error instanceof APIError && query.error.status === 404
              ? 'This folder is no longer available.' : 'Could not load files.'}</p>
            {query.error instanceof APIError && query.error.status === 404
              ? <FolderLink className="drive-back">Back to All Files</FolderLink>
              : <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>}
          </>
        )}
        {query.data && (items.length > 0 ? <FileList items={items} label={label} /> : <p>This folder is empty.</p>)}
        {query.isFetchNextPageError && <p role="status">Could not load more files.</p>}
        {query.hasNextPage && <PageButton pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />}
      </section>
    </PillarLayout>
  );
}
