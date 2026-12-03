import { nameEditorFocus } from './name-editor';
import { ContextMenu } from '@base-ui/react/context-menu';
import { ArrowDown, ArrowUp, Ellipsis, Star } from 'lucide-react';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { useRef, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import type { DriveOrder, DriveSort, Item } from './listing';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { fileKind, fileKindLabel } from './file-kind';
import { defaultOrder, formatSize, listTime } from './views';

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
  setSort: (sort: DriveSort, order: DriveOrder) => void;
  selectAll: (all: boolean) => void;
  /** The item whose name is being edited in place; its row does not drag. */
  editingID?: string;
  /** A draft row (a new folder's name editor) shown first. */
  draft?: ReactNode;
};

function isRowControl(event: MouseEvent<HTMLElement>) {
  // Menus render in a portal, but their clicks still bubble through the row in React.
  return !event.currentTarget.contains(event.target as Node) ||
    (event.target as Element).closest('input, label, button');
}

/*
 * A row or card: a plain click on the name follows its link and opens the
 * item. Ctrl, Cmd or Shift on the name, or a click anywhere else, selects.
 * A double-click on the row opens, and so does a tap on touch screens.
 */
export function driveEntrySelectionProps(item: Item, { selected, select, openItem }: DriveEntrySelection) {
  return {
    'data-drive-item': item.id,
    'data-selected': selected.has(item.id) || undefined,
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0 || isRowControl(event)) return;
      const modified = event.shiftKey || event.metaKey || event.ctrlKey;
      // A plain click on the name, or another link in the row such as a search path, follows it.
      if (!modified && (event.target as Element).closest('.drive-item-name, .drive-row-link')) return;
      event.preventDefault();
      event.stopPropagation();
      if (!modified && (event.nativeEvent as PointerEvent).pointerType === 'touch') {
        openItem(item);
        return;
      }
      event.currentTarget.querySelector<HTMLElement>('.drive-item-name')?.focus();
      select(item.id, event.shiftKey ? 'range' : event.metaKey || event.ctrlKey ? 'toggle' : 'replace');
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      // The name's first click already opened it.
      if (isRowControl(event) || (event.target as Element).closest('.drive-item-name, .drive-row-link') ||
        event.shiftKey || event.metaKey || event.ctrlKey) return;
      openItem(item);
    },
  };
}

/** The ⋯ button on a row or card: the same actions as its right-click menu. */
export function DriveRowMenu({ item, selected, select, actions }: {
  item: Item; selected: DriveEntrySelection['selected']; select: DriveEntrySelection['select']; actions: ReactNode;
}) {
  return (
    <Menu side="bottom" label={'Actions for ' + item.name} finalFocus={nameEditorFocus}
      onOpenChange={(open) => { if (open && !selected.has(item.id)) select(item.id, 'replace'); }}
      trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More actions" aria-label={'Actions for ' + item.name}
        className="drive-row-menu" />} />}>
      {actions}
    </Menu>
  );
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
  startDrag, endDrag, dropTarget, ancestors, readOnly = false, renderName, setSort, selectAll, editingID, draft,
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
      draggable: !readOnly && !item.hidden && item.id !== editingID,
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
          {draft && <li className="drive-card drive-draft">{draft}</li>}
          {items.map((item) => (
            <li key={item.id} className="drive-card" {...entryProps(item)}>
              <div className="drive-card-actions">
                <DriveEntryCheckbox item={item} selected={selected} select={select} />
                {star(item)}
                <DriveRowMenu item={item} selected={selected} select={select} actions={contextActions} />
              </div>
              {renderName(item)}
            </li>
          ))}
        </ul>
      );
    }

    function sortState(column: DriveSort) {
      if (sort === column) return order === 'asc' ? 'ascending' as const : 'descending' as const;
    }

    function header(column: DriveSort, text: string) {
      return (
        <th scope="col" aria-sort={sortState(column)} className="drive-sort-header">
          <button type="button" aria-description="Sortable"
            onClick={() => setSort(column, sort === column ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(column))}>
            {text}
            <span className="drive-sort-icon" aria-hidden="true">
              {sort === column && (order === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />)}
            </span>
          </button>
        </th>
      );
    }

    const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));
    const someSelected = !allSelected && items.some((item) => selected.has(item.id));

    return (
      <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
        <table className="drive-table">
          <caption className="sr-only">{label} list</caption>
          <thead>
            <tr>
              <th scope="col">
                <label className="drive-checkbox">
                  <input type="checkbox" checked={allSelected} ref={(input) => { if (input) input.indeterminate = someSelected; }}
                    onChange={() => selectAll(!allSelected)} />
                  <span className="sr-only">Select all</span>
                </label>
              </th>
              {header('name', 'Name')}
              {header('type', 'Kind')}
              {header('size', 'Size')}
              {header('modified', 'Modified')}
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {draft && (
              <tr className="drive-draft">
                <td className="drive-check-cell" />
                <td>{draft}</td>
                <td className="drive-kind-cell">{fileKindLabel('folder')}</td>
                <td /><td /><td />
              </tr>
            )}
            {items.map((item) => (
              <tr key={item.id} {...entryProps(item)}>
                <td className="drive-check-cell"><DriveEntryCheckbox item={item} selected={selected} select={select} /></td>
                <td>{renderName(item)}</td>
                <td className="drive-kind-cell">{fileKindLabel(fileKind(item))}</td>
                <td>{item.kind === 'file' ? formatSize(item.size_bytes) : null}</td>
                <td>{listTime(item.modified_at)}</td>
                <td><div className="drive-row-end">
                  {star(item)}
                  <DriveRowMenu item={item} selected={selected} select={select} actions={contextActions} />
                </div></td>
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
          <ContextMenu.Popup className="menu-popup" aria-label="Drive item actions"
            finalFocus={() => document.querySelector<HTMLElement>('.drive-name-editor input') ?? contextItem.current ?? true}>
            {actions}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
