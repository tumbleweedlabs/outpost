import { Star } from 'lucide-react';
import type { DragEvent, MouseEvent, ReactNode } from 'react';
import type { DriveOrder, DriveSort, Item } from './listing';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { formatSize, modifiedTime } from './views';

export type DropTarget = (folder?: string, ancestors?: readonly string[]) => DropTargetProps;

type EntryProps = {
  items: Item[]; label: string; layout: Layout; sort: DriveSort; order: DriveOrder; selected: Set<string>;
  select: (id: string, range: boolean) => void;
  toggleStar: (item: Item) => void; starsPending: boolean;
  startDrag: (event: DragEvent, item: Item) => void; endDrag: () => void;
  dropTarget: DropTarget; ancestors: readonly string[];
  readOnly?: boolean;
  renderName: (item: Item) => ReactNode;
};

export function DriveEntries({
  items, label, layout, sort, order, selected, select, toggleStar, starsPending,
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
      'data-selected': selected.has(item.id) || undefined,
      ...(readOnly ? {} : {
        onDragStart: (event: DragEvent) => startDrag(event, item),
        onDragEnd: endDrag,
      }),
      onClickCapture: (event: MouseEvent) => {
        if ((event.target as Element).closest('input, label, button:not(.drive-file-trigger)') || !(event.shiftKey || event.metaKey || event.ctrlKey)) return;
        event.preventDefault();
        event.stopPropagation();
        select(item.id, event.shiftKey);
      },
    };
  }

  function selection(item: Item) {
    return (
      <label className="drive-checkbox">
        <input type="checkbox" checked={selected.has(item.id)} onChange={(event) =>
          select(item.id, event.nativeEvent instanceof window.MouseEvent && event.nativeEvent.shiftKey)} />
        <span className="sr-only">Select {item.name}</span>
      </label>
    );
  }

  function star(item: Item) {
    return (
      <button type="button" className="icon-button drive-star" aria-label={'Star ' + item.name}
        aria-pressed={item.starred} aria-disabled={starsPending} onClick={() => { if (!starsPending) toggleStar(item); }}>
        <Star size={16} aria-hidden="true" />
      </button>
    );
  }

  if (layout === 'grid') {
    return (
      <ul className="drive-grid" aria-label={label + ' grid'}>
        {items.map((item) => (
          <li key={item.id} className="drive-card" {...entryProps(item)}>
            <div className="drive-card-actions">{selection(item)}{star(item)}</div>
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
              <td className="drive-check-cell">{selection(item)}</td>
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
