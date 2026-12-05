import { nameEditorFocus } from './name-editor';
import { ContextMenu } from '@base-ui/react/context-menu';
import { ArrowDown, ArrowUp, Ellipsis, Star } from 'lucide-react';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { useRef, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import type { DriveOrder, DriveSort, Item } from './listing';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { fileKind, fileKindLabel } from './file-kind';
import { defaultOrder, listTime, sizeLabel } from './views';

export type DropTarget = (folder?: string, ancestors?: readonly string[], scope?: string) => DropTargetProps;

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
  /** Phone rows: the name over its size or date and a ⋯ button; checkboxes only while selecting. */
  compact?: boolean;
  /** Lets go of a row its ⋯ menu selected, once the menu closes (see DriveRowMenu). */
  releaseAfterMenu?: (id: string) => void;
};

function isRowControl(event: MouseEvent<HTMLElement>) {
  // Menus render in a portal, but their clicks still bubble through the row in React.
  return !event.currentTarget.contains(event.target as Node) ||
    (event.target as Element).closest('input, label, button');
}

/** When a long-press last selected a row: the tap that ends it must not open the row too. */
let longPressedAt = -Infinity;

/** A long-press on a phone row selects it, the way a phone's own file lists do. */
export function selectOnLongPress(id: string, { selected, select }: Pick<DriveEntrySelection, 'selected' | 'select'>) {
  longPressedAt = performance.now();
  // A press can report twice (the touch timer and the browser's own context menu), so it only ever adds.
  if (!selected.has(id)) select(id, 'toggle');
}

/*
 * A row or card: a plain click on the name follows its link and opens the
 * item. Ctrl, Cmd or Shift on the name, or a click anywhere else, selects.
 * A double-click on the row opens, and so does a tap on touch screens.
 * While `selecting` (phone rows with something selected), a tap anywhere on
 * the row adds it to the selection or takes it out.
 */
export function driveEntrySelectionProps(item: Item, { selected, select, openItem }: DriveEntrySelection, selecting = false) {
  return {
    'data-drive-item': item.id,
    'data-selected': selected.has(item.id) || undefined,
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0) return;
      if (performance.now() - longPressedAt < 1000) {
        event.preventDefault();
        event.stopPropagation();
        longPressedAt = -Infinity;
        return;
      }
      if (isRowControl(event)) return;
      const modified = event.shiftKey || event.metaKey || event.ctrlKey;
      if (selecting && !modified) {
        event.preventDefault();
        event.stopPropagation();
        select(item.id, 'toggle');
        return;
      }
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

/**
 * The ⋯ button on a row or card: the same actions as its right-click menu.
 * Opening it selects the row, since the actions work on the selection. With
 * `release`, a row the menu selected is let go again as the menu closes.
 */
export function DriveRowMenu({ item, selected, select, actions, release }: {
  item: Item; selected: DriveEntrySelection['selected']; select: DriveEntrySelection['select']; actions: ReactNode;
  release?: (id: string) => void;
}) {
  const selectedByMenu = useRef(false);
  return (
    <Menu side="bottom" label={'Actions for ' + item.name} finalFocus={nameEditorFocus}
      onOpenChange={(open) => {
        if (open) {
          selectedByMenu.current = !selected.has(item.id);
          if (selectedByMenu.current) select(item.id, 'replace');
        } else if (selectedByMenu.current) {
          selectedByMenu.current = false;
          release?.(item.id);
        }
      }}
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
  startDrag, endDrag, dropTarget, ancestors, readOnly = false, renderName, setSort, selectAll, editingID, draft, compact = false, releaseAfterMenu,
}: EntryProps) {
  const selecting = compact && selected.size > 0;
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
      ...driveEntrySelectionProps(item, { selected, select, openItem }, selecting),
      ...(readOnly ? {} : {
        onDragStart: (event: DragEvent) => startDrag(event, item),
        onDragEnd: endDrag,
      }),
    };
  }

  function star(item: Item) {
    return (
      <Tip label={item.starred ? 'Unstar' : 'Star'}>
        <button type="button" className="icon-button drive-star" aria-label={'Star ' + item.name}
          aria-pressed={item.starred} aria-disabled={starsPending} onClick={() => { if (!starsPending) toggleStar(item); }}>
          <Star size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </Tip>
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
                <DriveRowMenu item={item} selected={selected} select={select} actions={contextActions} release={releaseAfterMenu} />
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
              {sort === column && (order === 'asc' ? <ArrowUp size={14} strokeWidth={1.75} /> : <ArrowDown size={14} strokeWidth={1.75} />)}
            </span>
          </button>
        </th>
      );
    }

    const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));
    const someSelected = !allSelected && items.some((item) => selected.has(item.id));
    const selectAllBox = (
      <label className="drive-checkbox">
        <input type="checkbox" checked={allSelected} ref={(input) => { if (input) input.indeterminate = someSelected; }}
          onChange={() => selectAll(!allSelected)} />
        <span className="sr-only">Select all</span>
      </label>
    );

    if (compact) {
      // One column of two-line rows: sorting lives in the header's menu, so the column headers are for screen readers only.
      return (
        <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
          <table className="drive-table" data-compact="" data-selecting={selecting || undefined}>
            <caption className="sr-only">{label} list</caption>
            <thead className="drive-compact-head">
              <tr>
                <th scope="col">{selectAllBox}</th>
                <th scope="col">Name</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {draft && <tr className="drive-draft"><td className="drive-check-cell" /><td>{draft}</td><td /></tr>}
              {items.map((item) => (
                <tr key={item.id} {...entryProps(item)}>
                  <td className="drive-check-cell"><DriveEntryCheckbox item={item} selected={selected} select={select} /></td>
                  <td className="drive-compact-cell">
                    {renderName(item)}
                    <span className="drive-row-meta">
                      {sizeLabel(item)}{sizeLabel(item) && item.modified_at && ' · '}
                      {listTime(item.modified_at)}
                    </span>
                  </td>
                  <td className="drive-compact-end">
                    <DriveRowMenu item={item} selected={selected} select={select} actions={contextActions} release={releaseAfterMenu} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    return (
      <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
        <table className="drive-table">
          <caption className="sr-only">{label} list</caption>
          <thead>
            <tr>
              <th scope="col">{selectAllBox}</th>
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
                <td>{sizeLabel(item)}</td>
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

  return <DriveEntryContextMenu selected={selected} select={select} actions={contextActions} longPressSelects={compact}>{renderEntries()}</DriveEntryContextMenu>;
}

/**
 * Right-click or a long-press opens a row's actions. With `longPressSelects`
 * (phone rows, whose ⋯ button holds the actions) it selects the row instead.
 */
export function DriveEntryContextMenu({ selected, select, actions, children, longPressSelects = false }: {
  selected: DriveEntrySelection['selected']; select: DriveEntrySelection['select']; actions: ReactNode; children: ReactNode;
  longPressSelects?: boolean;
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
      if (longPressSelects) {
        details.cancel();
        selectOnLongPress(id, { selected, select });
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
