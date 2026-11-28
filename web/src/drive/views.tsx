import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Check, Info, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { Menu, MenuTrigger } from '../components/ui/menu';
import type { DriveOrder, DriveSort, Item } from './listing';
import { ShareLinkManager } from './shares';
import { DriveThumbnail } from './thumbnails';
import type { FolderLayout, Layout } from './view-state';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function modifiedTime(value?: string) {
  return value ? <time dateTime={value}>{dateFormat.format(new Date(value))}</time> : '—';
}

export function formatSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit += 1;
  }
  return sizeFormat.format(bytes) + ' ' + units[unit];
}

export function DisplayControls({
  sort, order, setSort, setOrder, folderLayout, effectiveLayout, fallback, showHidden, disabled,
  setFolderLayout, setFallback, setHidden, detailsID, detailsOpen, toggleDetails, detailsButton,
}: {
  sort: DriveSort; order: DriveOrder; setSort: (sort: DriveSort) => void; setOrder: () => void;
  folderLayout?: FolderLayout; effectiveLayout: Layout; fallback: Layout; showHidden: boolean; disabled: boolean;
  setFolderLayout: (layout: FolderLayout) => void; setFallback: (layout: Layout) => void; setHidden: (show: boolean) => void;
  detailsID: string; detailsOpen: boolean; toggleDetails: () => void; detailsButton: Ref<HTMLButtonElement>;
}) {
  return (
    <div className="drive-display">
      <label className="drive-sort">
        Sort by
        <select value={sort} onChange={(event) => setSort(event.currentTarget.value as DriveSort)}>
          <option value="name">Name</option>
          <option value="modified">Modified</option>
          <option value="size">Size</option>
          <option value="type">Type</option>
        </select>
      </label>
      <button type="button" className="icon-button" aria-label={order === 'asc' ? 'Sort descending' : 'Sort ascending'}
        title={order === 'asc' ? 'Sort descending' : 'Sort ascending'} onClick={setOrder}>
        {order === 'asc' ? <ArrowUp size={16} aria-hidden="true" /> : <ArrowDown size={16} aria-hidden="true" />}
      </button>
      <Menu side="bottom" trigger={<MenuTrigger className="secondary-button"><SlidersHorizontal size={16} aria-hidden="true" />Display</MenuTrigger>}>
        {folderLayout !== undefined && (
          <BaseMenu.RadioGroup value={folderLayout} onValueChange={(value) => setFolderLayout(value as FolderLayout)} aria-label="This folder">
            <div aria-hidden="true" className="drive-menu-label">This folder</div>
            <LayoutChoice disabled={disabled} value="default">Default ({effectiveLayout === 'grid' ? 'Grid' : 'List'})</LayoutChoice>
            <LayoutChoice disabled={disabled} value="list">List</LayoutChoice>
            <LayoutChoice disabled={disabled} value="grid">Grid</LayoutChoice>
          </BaseMenu.RadioGroup>
        )}
        <BaseMenu.RadioGroup value={fallback} onValueChange={(value) => setFallback(value as Layout)} aria-label="Default for other folders">
          <div aria-hidden="true" className="drive-menu-label">Default for other folders</div>
          <LayoutChoice disabled={disabled} value="list">List</LayoutChoice>
          <LayoutChoice disabled={disabled} value="grid">Grid</LayoutChoice>
        </BaseMenu.RadioGroup>
        <BaseMenu.CheckboxItem className="menu-item drive-menu-choice" checked={showHidden} disabled={disabled} closeOnClick onCheckedChange={setHidden}>
          <span className="drive-menu-indicator"><BaseMenu.CheckboxItemIndicator><Check size={15} aria-hidden="true" /></BaseMenu.CheckboxItemIndicator></span>
          Show hidden files
        </BaseMenu.CheckboxItem>
      </Menu>
      <button ref={detailsButton} type="button" className="secondary-button" aria-expanded={detailsOpen}
        aria-controls={detailsOpen ? detailsID : undefined} onClick={toggleDetails}>
        <Info size={16} aria-hidden="true" />Details
      </button>
    </div>
  );
}

function LayoutChoice({ value, disabled, children }: { value: FolderLayout; disabled: boolean; children: ReactNode }) {
  return <BaseMenu.RadioItem value={value} className="menu-item drive-menu-choice" disabled={disabled} closeOnClick>
    <span className="drive-menu-indicator"><BaseMenu.RadioItemIndicator><Check size={15} aria-hidden="true" /></BaseMenu.RadioItemIndicator></span>
    {children}
  </BaseMenu.RadioItem>;
}

export function DetailsInspector({ id, userID, item, close, onShare }: {
  id: string; userID: string; item?: Item; close: () => void; onShare?: (item: Item) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const metadata = useQuery({
    queryKey: ['drive', 'details-metadata', userID, item?.id, item?.hidden, item?.modified_at, item?.size_bytes],
    enabled: item?.kind === 'file',
    retry: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
      signal,
      params: { path: { id: item!.id }, query: item?.hidden ? { show_hidden: true } : undefined },
    })),
  }).data;
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <aside id={id} className="drive-details" aria-labelledby={id + '-title'}>
      <header>
        <h3 id={id + '-title'} tabIndex={-1} ref={heading}>Details</h3>
        <button type="button" className="icon-button" aria-label="Close Details" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {item ? (
        <>
          {metadata?.thumbnail_supported && <DriveThumbnail userID={userID} item={item} />}
          <dl>
            <div><dt>Name</dt><dd><bdi>{item.name}</bdi></dd></div>
            <div><dt>Path</dt><dd><bdi>/{item.path}</bdi></dd></div>
            <div><dt>Type</dt><dd>{item.kind === 'folder' ? 'Folder' : 'File'}</dd></div>
            {metadata?.category === 'image' && <div><dt>Format</dt><dd>{metadata.media_type}</dd></div>}
            {metadata?.width && metadata.height && (
              <div><dt>Dimensions</dt><dd>{metadata.width} × {metadata.height} px</dd></div>
            )}
            {item.kind === 'file' && <div><dt>Size</dt><dd>{formatSize(metadata?.size_bytes ?? item.size_bytes)}</dd></div>}
            {item.modified_at && <div><dt>Modified</dt><dd>{modifiedTime(item.modified_at)}</dd></div>}
          </dl>
          {!item.hidden && (
            <section className="drive-details-shares" aria-label="Share Links">
              <ShareLinkManager userID={userID} item={item} compact openDialog={onShare ? () => onShare(item) : undefined} />
            </section>
          )}
        </>
      ) : <p>Select one item to see its details.</p>}
    </aside>
  );
}
