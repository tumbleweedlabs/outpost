import { ContextMenu } from '@base-ui/react/context-menu';
import { Star } from 'lucide-react';
import { useRef, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import type { DriveOrder, DriveSort, Item } from './listing';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { formatSize, modifiedTime } from './views';

export type DropTarget = (folder?: string, ancestors?: readonly string[]) => DropTargetProps;

export type DriveEntrySelection = {
  selected: Set<string>;
  select: (id: string, mode: 'replace' | 'toggle' | 'range') => void;
  openItem: (item: Item) => void;
};

type EntryProps = DriveEntrySelection & {
  items: Item[]; label: string; layout: Layout; sort: DriveSort; order: DriveOrder;
  contextActions: ReactNode;
  toggleStar: (item: Item) => void; starsPending: boolean;
  startDrag: (event: DragEvent, item: Item) => void; endDrag: () => void;
  dropTarget: DropTarget; ancestors: readonly string[];
  readOnly?: boolean;
  renderName: (item: Item) => ReactNode;
};

function isRowControl(event: MouseEvent) {
  return (event.target as Element).closest('input, label, .drive-star');
}

export function driveEntrySelectionProps(item: Item, { selected, select, openItem }: DriveEntrySelection) {
  return {
    'data-drive-item': item.id,
    'data-selected': selected.has(item.id) || undefined,
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0 || isRowControl(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.querySelector<HTMLElement>('.drive-item-name')?.focus();
      select(item.id, event.shiftKey ? 'range' : event.metaKey || event.ctrlKey ? 'toggle' : 'replace');
    },
    onDoubleClick: (event: MouseEvent) => {
      if (isRowControl(event) || event.shiftKey || event.metaKey || event.ctrlKey) return;
      openItem(item);
    },
  };
}

export function DriveEntryCheckbox({ item, selected, select }: {
  item: Item; selected: DriveEntrySelection['selected']; select: DriveEntrySelection['select'];
}) {
  return (
    <label className="drive-checkbox">
      <input type="checkbox" checked={selected.has(item.id)} onChange={(event) =>
        select(item.id, event.nativeEvent instanceof window.MouseEvent && event.nativeEvent.shiftKey ? 'range' : 'toggle')} />
      <span className="sr-only">Select {item.name}</span>
    </label>
  );
}

export function DriveEntries({
  items, label, layout, sort, order, selected, select, openItem, contextActions, toggleStar, starsPending,
  startDrag, endDrag, dropTarget, ancestors, readOnly = false, renderName,
}: EntryProps) {
  function rejectDrop(event: DragEvent) {
    // A drop over an unwritable folder must not fall through to the containing folder.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'none';
  }

  function entryProps(item: Item) {
    const folderTarget = item.kind === 'folder' && !readOnly
      ? (item.hidden ? { onDragOver: rejectDrop, onDrop: rejectDrop } : dropTarget(item.id, ancestors))
      : {};
    return {
      ...folderTarget,
      draggable: !readOnly && !item.hidden,
      ...driveEntrySelectionProps(item, { selected, select, openItem }),
      ...(readOnly ? {} : {
        onDragStart: (event: DragEvent) => startDrag(event, item),
        onDragEnd: endDrag,
      }),
    };
  }

  function star(item: Item) {
    return (
      <button type="button" className="icon-button drive-star" aria-label={'Star ' + item.name}
        aria-pressed={item.starred} aria-disabled={starsPending} onClick={() => { if (!starsPending) toggleStar(item); }}>
        <Star size={16} aria-hidden="true" />
      </button>
    );
  }

  function renderEntries() {
    if (layout === 'grid') {
      return (
        <ul className="drive-grid" aria-label={label + ' grid'}>
          {items.map((item) => (
            <li key={item.id} className="drive-card" {...entryProps(item)}>
              <div className="drive-card-actions"><DriveEntryCheckbox item={item} selected={selected} select={select} />{star(item)}</div>
              {renderName(item)}
            </li>
          ))}
        </ul>
      );
    }

    function sortState(column: DriveSort) {
      if (sort === column) return order === 'asc' ? 'ascending' as const : 'descending' as const;
    }

    return (
      <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
        <table className="drive-table">
          <caption className="sr-only">{label} list</caption>
          <thead>
            <tr>
              <th scope="col"><span className="sr-only">Select</span></th>
              <th scope="col" aria-sort={sortState('name')}>Name</th>
              <th scope="col" aria-sort={sortState('size')}>Size</th>
              <th scope="col" aria-sort={sortState('modified')}>Modified</th>
              <th scope="col"><span className="sr-only">Star</span></th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} {...entryProps(item)}>
                <td className="drive-check-cell"><DriveEntryCheckbox item={item} selected={selected} select={select} /></td>
                <td>{renderName(item)}</td>
                <td>{item.kind === 'file' ? formatSize(item.size_bytes) : '—'}</td>
                <td>{modifiedTime(item.modified_at)}</td>
                <td>{star(item)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return <DriveEntryContextMenu selected={selected} select={select} actions={contextActions}>{renderEntries()}</DriveEntryContextMenu>;
}

export function DriveEntryContextMenu({ selected, select, actions, children }: {
  selected: DriveEntrySelection['selected']; select: DriveEntrySelection['select']; actions: ReactNode; children: ReactNode;
}) {
  const contextItem = useRef<HTMLElement>(null);
  return (
    <ContextMenu.Root onOpenChange={(open, details) => {
      if (!open) return;
      const target = details.event.target;
      const row = target instanceof Element ? target.closest<HTMLElement>('[data-drive-item]') : null;
      const id = row?.dataset.driveItem;
      if (!id) {
        details.cancel();
        return;
      }
      contextItem.current = row?.querySelector('.drive-item-name') ?? null;
      if (!selected.has(id)) select(id, 'replace');
    }}>
      <ContextMenu.Trigger className="drive-entry-list">{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="menu-positioner" sideOffset={4}>
          <ContextMenu.Popup className="menu-popup" aria-label="Drive item actions" finalFocus={contextItem}>
            {actions}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
