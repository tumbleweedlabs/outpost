import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, FolderPlus, Upload } from 'lucide-react';
import { useEffect, useId, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { APIError } from '../api/result';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { downloadItemURL, downloadSelectionURL, DriveDownloadButton } from './download';
import { isIndexing, useListing, type Breadcrumb, type Item } from './listing';
import { DriveOrganizeDialog, runDriveAction, type DriveAction } from './organize';
import { canTransferTo, type DropTargetProps } from './transfer';
import { formatUploadLimit, useDriveUploads } from './uploads';
import { DriveWatch } from './watch';

const drive = pillars.find((pillar) => pillar.path === '/drive')!;
const modifiedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

type DropTarget = (folder?: string, ancestors?: readonly string[]) => DropTargetProps;

function FolderLink({ folder, className, children, dropTarget, ancestors }: {
  folder?: string; className?: string; children: ReactNode; dropTarget?: DropTarget; ancestors?: readonly string[];
}) {
  return (
    <Link to="/drive" search={{ folder }} className={className}
      draggable={false} {...dropTarget?.(folder, ancestors)}
      activeOptions={{ exact: true, includeSearch: true, explicitUndefined: true }}>
      {children}
    </Link>
  );
}

function FolderNode({ userID, item, trail, dropTarget, ancestors }: {
  userID: string; item: Item; trail: Set<string>; dropTarget: DropTarget; ancestors: readonly string[];
}) {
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
        <FolderLink folder={item.id} className="drive-tree-link" dropTarget={dropTarget} ancestors={ancestors}>
          <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi>
        </FolderLink>
      </div>
      <div id={childrenID} hidden={!open}>
        {open && <FolderBranch userID={userID} parent={item.id} trail={trail} dropTarget={dropTarget} ancestors={[...ancestors, item.id]} />}
      </div>
    </li>
  );
}

function FolderBranch({ userID, parent, trail, dropTarget, ancestors = [] }: {
  userID: string; parent?: string; trail: Set<string>; dropTarget: DropTarget; ancestors?: readonly string[];
}) {
  const query = useListing(userID, parent, true);
  const indexing = isIndexing(query.error);
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  return (
    <>
      {(query.isPending || indexing) && <p className="drive-tree-status">Loading folders…</p>}
      {items.length > 0 && (
        <ul className="drive-tree-list">
          {items.map((item) => <FolderNode key={item.id} userID={userID} item={item} trail={trail} dropTarget={dropTarget} ancestors={ancestors} />)}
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

function Breadcrumbs({ crumbs, dropTarget }: { crumbs: Breadcrumb[]; dropTarget: DropTarget }) {
  return (
    <nav aria-label="Drive breadcrumbs" className="drive-breadcrumbs">
      <ol>
        <li><FolderLink dropTarget={dropTarget}>All Files</FolderLink></li>
        {crumbs.map((folder, index) => (
          <li key={folder.id}>
            <FolderLink folder={folder.id} dropTarget={dropTarget} ancestors={crumbs.slice(0, index).map((crumb) => crumb.id)}>
              <bdi>{folder.name}</bdi>
            </FolderLink>
          </li>
        ))}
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

function FileList({ items, label, selected, select, startDrag, endDrag, dropTarget, ancestors }: {
  items: Item[]; label: string; selected: Set<string>;
  select: (id: string, range: boolean) => void;
  startDrag: (event: DragEvent, item: Item) => void;
  endDrag: () => void;
  dropTarget: DropTarget;
  ancestors: readonly string[];
}) {
  return (
    <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
      <table className="drive-table">
        <caption className="sr-only">{label} list</caption>
        <thead><tr><th scope="col"><span className="sr-only">Select</span></th><th scope="col">Name</th><th scope="col">Size</th><th scope="col">Modified</th></tr></thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} draggable data-selected={selected.has(item.id) || undefined}
              {...(item.kind === 'folder' ? dropTarget(item.id, ancestors) : undefined)}
              onDragStart={(event) => startDrag(event, item)} onDragEnd={endDrag}
              onClickCapture={(event: MouseEvent) => {
                if ((event.target as HTMLElement).closest('input, label') || !(event.shiftKey || event.metaKey || event.ctrlKey)) return;
                event.preventDefault();
                select(item.id, event.shiftKey);
              }}>
              <td className="drive-check-cell">
                <label className="drive-checkbox">
                  <input type="checkbox" checked={selected.has(item.id)} onChange={(event) =>
                    select(item.id, event.nativeEvent instanceof window.MouseEvent && event.nativeEvent.shiftKey)} />
                  <span className="sr-only">Select {item.name}</span>
                </label>
              </td>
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
  const unavailable = query.error instanceof APIError && query.error.code === 'storage_unavailable';
  const missing = query.error instanceof APIError && query.error.status === 404;
  const showListing = query.data && !unavailable && !missing;
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const label = crumbs.at(-1)?.name ?? (folder ? 'Folder' : 'All Files');
  const trail = new Set(crumbs.map((crumb) => crumb.id));
  const title = useRef<HTMLHeadingElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const { enqueue, limit, loading: uploadsLoading } = useDriveUploads();
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState<{ folder?: string; ids: Set<string>; anchor?: string }>({ ids: new Set() });
  const selected = selection.folder === folder ? selection.ids : new Set<string>();
  const selectedItems = items.filter((item) => selected.has(item.id));
  const singleItem = selectedItems.length === 1 ? selectedItems[0] : undefined;
  const [dialog, setDialog] = useState<{ folder?: string; action: DriveAction }>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const dragItems = useRef<Item[]>([]);
  const [dropHighlight, setDropHighlight] = useState<string>();
  const dialogAction = dialog && dialog.folder === folder ? dialog.action : undefined;

  function select(id: string, range: boolean) {
    const ids = new Set(selected);
    const previous = selection.folder === folder ? selection.anchor : undefined;
    const anchor = items.findIndex((item) => item.id === previous);
    if (range && anchor >= 0) {
      const index = items.findIndex((item) => item.id === id);
      for (const item of items.slice(Math.min(anchor, index), Math.max(anchor, index) + 1)) ids.add(item.id);
    } else if (!ids.delete(id)) {
      ids.add(id);
    }
    setSelection({ folder, ids, anchor: range && anchor >= 0 ? previous : id });
  }

  async function submit(action: DriveAction, value?: string) {
    const message = await runDriveAction(action, value);
    await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    if (action.kind === 'move') setSelection({ folder, ids: new Set() });
    setNotice(message);
  }

  function open(action: DriveAction) {
    setNotice('');
    setDialog({ folder, action });
  }

  function startDrag(event: DragEvent, item: Item) {
    if (busy || dialogAction) {
      event.preventDefault();
      return;
    }
    dragItems.current = selected.has(item.id) ? selectedItems : [item];
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData('application/x-outpost-drive-items', '');
  }

  function endDrag() {
    dragItems.current = [];
    setDropHighlight(undefined);
  }

  function dropTarget(destination?: string, ancestors: readonly string[] = []): DropTargetProps {
    const key = destination ?? '';
    function operation(event: DragEvent) {
      return event.altKey || event.ctrlKey ? 'copy' : 'move';
    }
    function accepts(event: DragEvent) {
      return event.dataTransfer.types.includes('application/x-outpost-drive-items') &&
        canTransferTo(dragItems.current, destination, ancestors);
    }
    function hasFiles(event: DragEvent) {
      return event.dataTransfer.types.includes('Files');
    }
    return {
      'data-drive-drop': dropHighlight === key || undefined,
      onDragOver: (event) => {
        const external = hasFiles(event);
        if (!external && !accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = external ? 'copy' : operation(event);
        if (!external || limit) setDropHighlight(key);
      },
      onDragLeave: (event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setDropHighlight((current) => current === key ? undefined : current);
      },
      onDrop: (event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          event.stopPropagation();
          setDropHighlight(undefined);
          if (!limit) {
            setNotice(uploadsLoading ? 'Upload availability is still loading. Try again in a moment.' : 'Uploads are currently unavailable.');
            return;
          }
          const entries = Array.from(event.dataTransfer.items).filter((item) => item.kind === 'file');
          const directories = entries.filter((item) => item.webkitGetAsEntry?.()?.isDirectory);
          const files = directories.length
            ? entries.filter((item) => !directories.includes(item)).flatMap((item) => item.getAsFile() ?? [])
            : Array.from(event.dataTransfer.files);
          setNotice(directories.length ? 'Choose individual files to upload.' : '');
          enqueue(files, destination);
          return;
        }
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        const action = { kind: operation(event), items: dragItems.current } as const;
        endDrag();
        setBusy(true);
        setNotice('');
        void submit(action, destination).catch((error: unknown) => {
          setNotice(error instanceof APIError ? error.message : 'The storage operation failed. Check both folders before retrying.');
          return queryClient.invalidateQueries({ queryKey: ['drive', userID] });
        }).finally(() => setBusy(false));
      },
    };
  }
  const previousFolder = useRef(folder);
  useEffect(() => { setDialog(undefined); }, [folder]);
  useEffect(() => {
    if (folder !== previousFolder.current && !query.isPending) {
      previousFolder.current = folder;
      title.current?.focus();
    }
  }, [folder, query.isPending]);

  return (
    <PillarLayout pillar={drive} sidebar={
      <nav className="drive-sidebar" aria-label="Drive folders">
        <FolderLink className="drive-tree-link drive-tree-root" dropTarget={dropTarget}><FolderOpen size={18} aria-hidden="true" />All Files</FolderLink>
        <FolderBranch userID={userID} trail={trail} dropTarget={dropTarget} />
      </nav>
    }>
      <section className="work-surface drive-browser" aria-labelledby="drive-folder-title" {...dropTarget(folder, [...trail])}>
        <Breadcrumbs crumbs={crumbs} dropTarget={dropTarget} />
        <h2 id="drive-folder-title" ref={title} tabIndex={-1}><bdi>{label}</bdi></h2>
        <DriveWatch userID={userID} />
        {showListing && (
          <div className="drive-actions">
            {limit && <>
              <input ref={filePicker} type="file" multiple hidden aria-label="Files to upload" onChange={(event) => {
                enqueue(Array.from(event.currentTarget.files ?? []), folder);
                event.currentTarget.value = '';
              }} />
              <button type="button" className="secondary-button" onClick={() => filePicker.current?.click()}>
                <Upload size={16} aria-hidden="true" />Upload files
              </button>
              <small>{formatUploadLimit(limit)} per file</small>
            </>}
            <button type="button" className="secondary-button" disabled={busy}
              onClick={() => open({ kind: 'new-folder', parent: folder })}><FolderPlus size={16} aria-hidden="true" />New folder</button>
            {folder && crumbs.at(-1)?.id === folder &&
              <DriveDownloadButton href={downloadItemURL(folder)} label="Download folder" setNotice={setNotice} />}
            {selectedItems.length > 0 && (
              <div className="drive-selection" role="group" aria-label="Selection actions">
                <span role="status">{selectedItems.length} selected</span>
                {selectedItems.length <= 100 && (
                  <DriveDownloadButton href={singleItem ? downloadItemURL(singleItem.id) : downloadSelectionURL(selectedItems.map((item) => item.id))}
                    label={singleItem ? 'Download' : 'Download ZIP'} setNotice={setNotice} />
                )}
                {singleItem && <button type="button" className="secondary-button" disabled={busy}
                  onClick={() => open({ kind: 'rename', item: singleItem })}>Rename</button>}
                <button type="button" className="secondary-button" disabled={busy || selectedItems.length > 100}
                  onClick={() => open({ kind: 'move', items: selectedItems })}>Move to…</button>
                <button type="button" className="secondary-button" disabled={busy || selectedItems.length > 100}
                  onClick={() => open({ kind: 'copy', items: selectedItems })}>Copy to…</button>
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelection({ folder, ids: new Set() })}>Clear selection</button>
              </div>
            )}
          </div>
        )}
        {selectedItems.length > 100 && <p role="status">Select up to 100 items to download, move, or copy at once.</p>}
        <p className="drive-notice" role="status">{notice}</p>
        {query.isPending && <p>Loading files…</p>}
        {indexing && <p role="status">Indexing files…</p>}
        {query.isError && !indexing && !showListing && !unavailable && (
          <>
            <p role="status">{missing ? 'This folder is no longer available.' : 'Could not load files.'}</p>
            {missing
              ? <FolderLink className="drive-back">Back to All Files</FolderLink>
              : <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>}
          </>
        )}
        {showListing && (items.length > 0 ? <FileList items={items} label={label} selected={selected} select={select} startDrag={startDrag} endDrag={endDrag} dropTarget={dropTarget} ancestors={[...trail]} /> : <p>This folder is empty.</p>)}
        {showListing && query.isFetchNextPageError && <p role="status">Could not load more files.</p>}
        {showListing && query.hasNextPage && <PageButton pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />}
        {dialogAction && <DriveOrganizeDialog userID={userID} action={dialogAction}
          close={() => setDialog(undefined)} submit={submit}
          refresh={() => queryClient.invalidateQueries({ queryKey: ['drive', userID] })} />}
      </section>
    </PillarLayout>
  );
}
