import { useWindowVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Ellipsis, Star } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { SelectionController } from '../components/selection';
import { ContextMenu } from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { SwipeableListProvider, SwipeableRow } from '../components/ui/swipeable-row';
import { TagPillList } from '../components/ui/tag-pill-list';
import {
  buildStickyRangeExtractor,
  DEFAULT_VIRTUAL_INITIAL_RECT,
  safeMeasureElement,
  useActivityVirtualizerMeasure,
  useWindowScrollMargin,
} from '../lib/virtual-list';
import { buildDriveRowSwipeActions } from './drive-swipe';
import {
  buildDriveGridVirtualModel,
  buildDriveTableVirtualModel,
  computeDriveGridColumns,
  estimateDriveGridRowHeight,
  estimateDriveTableRowHeight,
  type DriveEntriesHandle,
} from './drive-virtual-items';
import { fileKind, fileKindLabel } from './file-kind';
import type { DriveOrder, DriveSort, DriveView, Item } from './listing';
import { nameEditorFocus } from './name-editor';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { defaultOrder, listTime, sizeLabel } from './views';

export type DropTarget = (
  folder?: string,
  ancestors?: readonly string[],
  scope?: string,
) => DropTargetProps;
export type { DriveEntriesHandle };

export type DriveEntrySelection = Pick<
  SelectionController<Item>,
  'selectedIds' | 'setSingle' | 'touchMode' | 'getItemProps'
>;

type EntryProps = {
  selection: DriveEntrySelection;
  items: Item[];
  label: string;
  layout: Layout;
  sort: DriveSort;
  order: DriveOrder;
  view?: DriveView;
  contextActions: ReactNode;
  toggleStar: (item: Item) => void | boolean | Promise<void | boolean>;
  onTrash?: (item: Item) => void | boolean | Promise<void | boolean>;
  startDrag: (event: DragEvent, item: Item) => void;
  endDrag: () => void;
  dropTarget: DropTarget;
  ancestors: readonly string[];
  readOnly?: boolean;
  canDelete?: boolean;
  renderName: (item: Item) => ReactNode;
  setSort: (sort: DriveSort, order: DriveOrder) => void;
  /** The item whose name is being edited in place; its row does not drag. */
  editingID?: string;
  /** A draft row (a new folder's name editor) shown first. */
  draft?: ReactNode;
  /** Phone rows: the name over its size or date and a ⋯ button. */
  compact?: boolean;
  /** Lets go of a row its ⋯ menu selected, once the menu closes (see DriveRowMenu). */
  releaseAfterMenu?: (id: string) => void;
  /** Optional handler invoked when a user clicks a compact tag pill on a row or card. */
  onTagClick?: (tag: string) => void;
  /** Scope key for resetting SwipeableRow state when switching folders or views. */
  swipeResetScope?: string;
  /** Optional imperative handle for scrolling off-screen virtualized rows/cards into view. */
  handleRef?: RefObject<DriveEntriesHandle | null>;
};

const DRIVE_GRID_GAP_PX = 12;
const DRIVE_PHONE_GRID_TOP_OFFSET_PX = 8;

/**
 * The ⋯ button on a row or card: the same actions as its right-click menu.
 * Opening it selects the row, since the actions work on the selection. With
 * `release`, a row the menu selected is let go again as the menu closes.
 */
export function DriveRowMenu({
  item,
  selectedIds,
  setSingle,
  actions,
  release,
}: {
  item: Item;
  selectedIds: DriveEntrySelection['selectedIds'];
  setSingle: DriveEntrySelection['setSingle'];
  actions: ReactNode;
  release?: (id: string) => void;
}) {
  const selectedByMenu = useRef(false);
  return (
    <Menu
      side="bottom"
      label={'Actions for ' + item.name}
      finalFocus={nameEditorFocus}
      popupProps={{ 'data-testid': 'drive-row-menu' }}
      onOpenChange={(open) => {
        if (open) {
          selectedByMenu.current = !selectedIds.has(item.id);
          if (selectedByMenu.current) setSingle(item.id);
        } else if (selectedByMenu.current) {
          selectedByMenu.current = false;
          release?.(item.id);
        }
      }}
      trigger={
        <MenuTrigger
          render={
            <IconButton
              icon={Ellipsis}
              label="More actions"
              aria-label={'Actions for ' + item.name}
              className="drive-row-menu"
            />
          }
        />
      }
    >
      {actions}
    </Menu>
  );
}

function rejectDrop(event: DragEvent) {
  // A drop over an unwritable folder must not fall through to the containing folder.
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = 'none';
}

export function DriveEntries(props: EntryProps) {
  const {
    selection,
    contextActions,
    compact = false,
    layout,
    readOnly = false,
    dropTarget,
    ancestors,
    editingID,
    startDrag,
    endDrag,
    toggleStar,
  } = props;
  const [draggingID, setDraggingID] = useState<string | null>(null);

  const entryProps = useCallback(
    (item: Item) => {
      const folderTarget =
        item.kind === 'folder' && !readOnly
          ? item.hidden
            ? { onDragOver: rejectDrop, onDrop: rejectDrop }
            : dropTarget(item.id, ancestors)
          : {};
      return {
        ...folderTarget,
        draggable: !compact && !readOnly && !item.hidden && item.id !== editingID,
        'data-drive-item': item.id,
        ...selection.getItemProps(item),
        ...(readOnly
          ? {}
          : {
              onDragStart: (event: DragEvent) => {
                setDraggingID(item.id);
                startDrag(event, item);
              },
              onDragEnd: () => {
                setDraggingID(null);
                endDrag();
              },
            }),
      };
    },
    [ancestors, compact, dropTarget, editingID, endDrag, readOnly, selection, startDrag],
  );

  const star = useCallback(
    (item: Item) => (
      <Tip label={item.starred ? 'Unstar' : 'Star'}>
        <button
          type="button"
          className="icon-button drive-star"
          aria-label={'Star ' + item.name}
          aria-pressed={item.starred}
          onClick={() => toggleStar(item)}
        >
          <Star size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </Tip>
    ),
    [toggleStar],
  );

  return (
    <DriveEntryContextMenu
      selectedIds={selection.selectedIds}
      setSingle={selection.setSingle}
      actions={contextActions}
      suppressTouch={compact}
    >
      {layout === 'grid' ? (
        <VirtualizedDriveGrid
          {...props}
          compact={compact}
          draggingID={draggingID}
          entryProps={entryProps}
          star={star}
        />
      ) : (
        <VirtualizedDriveTable
          {...props}
          compact={compact}
          draggingID={draggingID}
          entryProps={entryProps}
          star={star}
        />
      )}
    </DriveEntryContextMenu>
  );
}

type SharedVirtualProps = EntryProps & {
  compact: boolean;
  draggingID: string | null;
  entryProps: (item: Item) => Record<string, unknown>;
  star: (item: Item) => ReactNode;
};

function VirtualizedDriveTable({
  items,
  label,
  sort,
  order,
  view,
  selection,
  contextActions,
  toggleStar,
  onTrash,
  readOnly = false,
  canDelete = false,
  renderName,
  setSort,
  editingID,
  draft,
  compact,
  releaseAfterMenu,
  onTagClick,
  swipeResetScope,
  handleRef,
  draggingID,
  entryProps,
  star,
}: SharedVirtualProps) {
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const [focusedID, setFocusedID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);

  const model = useMemo(() => buildDriveTableVirtualModel(items, Boolean(draft)), [draft, items]);

  const scrollMargin = useWindowScrollMargin(tbodyRef, true);
  const scrollPaddingStart = compact ? 96 : 104;

  const pinnedIndices = useMemo(() => {
    const pinned = new Set<number>();
    if (draft) pinned.add(0);
    const addID = (id: string | null | undefined) => {
      if (!id) return;
      const idx = model.indexByItemID.get(id);
      if (idx !== undefined) pinned.add(idx);
    };
    addID(focusedID);
    addID(editingID);
    addID(draggingID);
    return [...pinned].sort((a, b) => a - b);
  }, [draft, draggingID, editingID, focusedID, model.indexByItemID]);

  const rangeExtractor = useMemo(
    () =>
      buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: model.items.length }),
    [model.items.length, pinnedIndices],
  );

  const virtualizer = useWindowVirtualizer({
    count: model.items.length,
    estimateSize: (index) => estimateDriveTableRowHeight(model.items[index], compact),
    getItemKey: (index) => model.items[index]?.key ?? index,
    measureElement: safeMeasureElement,
    overscan: 4,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    scrollMargin,
    scrollPaddingStart,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(
    virtualizer,
    `table:${compact ? 'c' : 'd'}:${draft ? 1 : 0}:${editingID ?? ''}`,
  );

  const modelRef = useRef(model);
  modelRef.current = model;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  useImperativeHandle(
    handleRef,
    () => ({
      getColumnCount: () => 1,
      scrollToItem: (id, options) => {
        const idx = modelRef.current.indexByItemID.get(id);
        if (idx === undefined) return;
        virtualizerRef.current.scrollToIndex(idx, { align: options?.align ?? 'auto' });
        if (options?.focus) {
          setFocusedID(id);
          const existing = tbodyRef.current?.querySelector<HTMLElement>(
            `[data-drive-item="${CSS.escape(id)}"] .drive-item-name`,
          );
          if (existing) {
            pendingFocusIDRef.current = null;
            existing.focus({ preventScroll: true });
          } else {
            pendingFocusIDRef.current = id;
          }
        }
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const pendingID = pendingFocusIDRef.current;
    if (!pendingID) return;
    const link = tbodyRef.current?.querySelector<HTMLElement>(
      `[data-drive-item="${CSS.escape(pendingID)}"] .drive-item-name`,
    );
    if (!link) return;
    pendingFocusIDRef.current = null;
    link.focus({ preventScroll: true });
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const sortableDescID = useId();

  useEffect(() => {
    const tbody = tbodyRef.current;
    if (!tbody) return;
    const handleFocusOut = (event: FocusEvent) => {
      if (!tbody.contains(event.relatedTarget as Node | null)) {
        setFocusedID(null);
      }
    };
    tbody.addEventListener('focusout', handleFocusOut);
    return () => tbody.removeEventListener('focusout', handleFocusOut);
  }, []);

  function sortState(column: DriveSort) {
    if (sort === column) return order === 'asc' ? ('ascending' as const) : ('descending' as const);
  }

  function header(column: DriveSort, text: string) {
    return (
      <th scope="col" aria-sort={sortState(column)} className="drive-sort-header">
        <button
          type="button"
          aria-describedby={sortableDescID}
          onClick={() =>
            setSort(
              column,
              sort === column ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(column),
            )
          }
        >
          {text}
          <span className="drive-sort-icon" aria-hidden="true">
            {sort === column &&
              (order === 'asc' ? (
                <ArrowUp size={14} strokeWidth={1.75} />
              ) : (
                <ArrowDown size={14} strokeWidth={1.75} />
              ))}
          </span>
        </button>
      </th>
    );
  }

  return (
    <SwipeableListProvider>
      <div className="drive-table-scroll" role="region" aria-label={label + ' contents'}>
        <span id={sortableDescID} className="sr-only">
          Sortable
        </span>
        <table
          className="drive-table"
          aria-label={label + ' list'}
          aria-rowcount={items.length + 1 + (draft ? 1 : 0)}
          data-virtualized="true"
          data-compact={compact ? '' : undefined}
          data-selecting={compact && selection.touchMode ? true : undefined}
        >
          <caption className="sr-only">{label} list</caption>
          <thead className={compact ? 'drive-compact-head' : undefined}>
            {compact ? (
              <tr aria-rowindex={1}>
                <th scope="col">Name</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            ) : (
              <tr aria-rowindex={1}>
                {header('name', 'Name')}
                {header('type', 'Kind')}
                {header('size', 'Size')}
                {header('modified', 'Modified')}
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            )}
          </thead>
          <tbody ref={tbodyRef} style={{ height: `${totalSize}px` }}>
            {virtualItems.map((vItem) => {
              const entry = model.items[vItem.index];
              if (!entry) return null;
              const offsetY = vItem.start - scrollMargin;

              if (entry.kind === 'draft') {
                return compact ? (
                  <tr
                    key={entry.key}
                    ref={virtualizer.measureElement}
                    data-index={vItem.index}
                    aria-rowindex={2}
                    className="drive-draft"
                    style={{ transform: `translateY(${offsetY}px)` }}
                  >
                    <td className="drive-compact-cell">{draft}</td>
                    <td className="drive-compact-end">
                      <span className="sr-only">No actions</span>
                    </td>
                  </tr>
                ) : (
                  <tr
                    key={entry.key}
                    ref={virtualizer.measureElement}
                    data-index={vItem.index}
                    aria-rowindex={2}
                    className="drive-draft"
                    style={{ transform: `translateY(${offsetY}px)` }}
                  >
                    <td>{draft}</td>
                    <td className="drive-kind-cell">{fileKindLabel('folder')}</td>
                    <td>
                      <span className="sr-only">No size</span>
                    </td>
                    <td>
                      <span className="sr-only">Not yet saved</span>
                    </td>
                    <td>
                      <span className="sr-only">No actions</span>
                    </td>
                  </tr>
                );
              }

              const { item, itemIndex } = entry;
              const isLast = itemIndex === items.length - 1;
              const rowIndex = itemIndex + (draft ? 3 : 2);
              const rowStyle = { transform: `translateY(${offsetY}px)` };
              const swipe = buildDriveRowSwipeActions({
                item,
                view,
                readOnly,
                canDelete,
                editingID,
                touchSelecting: selection.touchMode,
                onToggleStar: toggleStar,
                onTrash,
              });
              const resetKey = swipeResetScope ? `${swipeResetScope}:${item.id}` : item.id;

              if (compact) {
                return (
                  <SwipeableRow
                    key={item.id}
                    as="tr"
                    rowId={item.id}
                    resetKey={resetKey}
                    containerRef={virtualizer.measureElement}
                    data-index={vItem.index}
                    data-last-row={isLast ? 'true' : undefined}
                    aria-rowindex={rowIndex}
                    aria-posinset={itemIndex + 1}
                    aria-setsize={items.length}
                    style={rowStyle}
                    leftActions={swipe.leftActions}
                    rightActions={swipe.rightActions}
                    enabled={swipe.enabled}
                    {...entryProps(item)}
                    onFocus={() => setFocusedID(item.id)}
                  >
                    <td className="drive-compact-cell">
                      {renderName(item)}
                      <span className="drive-row-meta">
                        {sizeLabel(item)}
                        {sizeLabel(item) && item.modified_at && ' · '}
                        {listTime(item.modified_at)}
                      </span>
                      {item.id !== editingID && item.tags && item.tags.length > 0 && (
                        <TagPillList
                          tags={item.tags}
                          maxVisible={2}
                          onTagClick={onTagClick}
                          className="drive-compact-tags"
                          testID={`drive-item-tags-${item.id}`}
                        />
                      )}
                    </td>
                    <td className="drive-compact-end">
                      <DriveRowMenu
                        item={item}
                        selectedIds={selection.selectedIds}
                        setSingle={selection.setSingle}
                        actions={contextActions}
                        release={releaseAfterMenu}
                      />
                    </td>
                  </SwipeableRow>
                );
              }

              return (
                <SwipeableRow
                  key={item.id}
                  as="tr"
                  rowId={item.id}
                  resetKey={resetKey}
                  containerRef={virtualizer.measureElement}
                  data-index={vItem.index}
                  data-last-row={isLast ? 'true' : undefined}
                  aria-rowindex={rowIndex}
                  aria-posinset={itemIndex + 1}
                  aria-setsize={items.length}
                  style={rowStyle}
                  leftActions={swipe.leftActions}
                  rightActions={swipe.rightActions}
                  enabled={swipe.enabled}
                  {...entryProps(item)}
                  onFocus={() => setFocusedID(item.id)}
                >
                  <td>
                    <div className="drive-row-name-cell">
                      {renderName(item)}
                      {item.id !== editingID && item.tags && item.tags.length > 0 && (
                        <TagPillList
                          tags={item.tags}
                          maxVisible={3}
                          onTagClick={onTagClick}
                          className="drive-row-tags"
                          testID={`drive-item-tags-${item.id}`}
                        />
                      )}
                    </div>
                  </td>
                  <td className="drive-kind-cell">{fileKindLabel(fileKind(item))}</td>
                  <td>{sizeLabel(item)}</td>
                  <td>{listTime(item.modified_at)}</td>
                  <td>
                    <div className="drive-row-end">
                      {star(item)}
                      <DriveRowMenu
                        item={item}
                        selectedIds={selection.selectedIds}
                        setSingle={selection.setSingle}
                        actions={contextActions}
                      />
                    </div>
                  </td>
                </SwipeableRow>
              );
            })}
          </tbody>
        </table>
      </div>
    </SwipeableListProvider>
  );
}

function VirtualizedDriveGrid({
  items,
  label,
  selection,
  contextActions,
  renderName,
  editingID,
  draft,
  compact,
  releaseAfterMenu,
  onTagClick,
  handleRef,
  draggingID,
  entryProps,
  star,
}: SharedVirtualProps) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [columnCount, setColumnCount] = useState<number>(() => (compact ? 2 : 4));
  const columnCountRef = useRef(columnCount);
  columnCountRef.current = columnCount;
  const [focusedID, setFocusedID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el || typeof window === 'undefined') return;
    const updateColumns = (inlineWidth?: number) => {
      const style = window.getComputedStyle(el);
      const padInline =
        (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      const rawWidth =
        inlineWidth !== undefined ? inlineWidth : el.getBoundingClientRect().width - padInline;
      // Ignore 0px collapses under `<Activity mode="hidden">` or jsdom layout.
      if (rawWidth <= 0) return;
      const rootFontSize =
        Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
      const next = computeDriveGridColumns(rawWidth, { compact, rootFontSize });
      setColumnCount((prev) => (prev === next ? prev : next));
    };
    updateColumns();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const contentInline = entry?.contentBoxSize?.[0]?.inlineSize;
      if (typeof contentInline === 'number' && contentInline > 0) {
        updateColumns(contentInline);
      } else {
        updateColumns();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [compact]);

  const model = useMemo(
    () => buildDriveGridVirtualModel(items, Boolean(draft), columnCount),
    [columnCount, draft, items],
  );

  const scrollMargin = useWindowScrollMargin(gridRef, true);
  const scrollPaddingStart = compact ? 96 : 104;

  const pinnedIndices = useMemo(() => {
    const pinned = new Set<number>();
    if (draft) pinned.add(0);
    const addID = (id: string | null | undefined) => {
      if (!id) return;
      const rowIdx = model.rowIndexByItemID.get(id);
      if (rowIdx !== undefined) pinned.add(rowIdx);
    };
    addID(focusedID);
    addID(editingID);
    addID(draggingID);
    return [...pinned].sort((a, b) => a - b);
  }, [draft, draggingID, editingID, focusedID, model.rowIndexByItemID]);

  const rangeExtractor = useMemo(
    () => buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: model.rows.length }),
    [model.rows.length, pinnedIndices],
  );

  const virtualizer = useWindowVirtualizer({
    count: model.rows.length,
    estimateSize: (rowIdx) => estimateDriveGridRowHeight(model.rows[rowIdx], compact),
    getItemKey: (rowIdx) => model.rows[rowIdx]?.key ?? rowIdx,
    gap: DRIVE_GRID_GAP_PX,
    overscan: 3,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    measureElement: safeMeasureElement,
    scrollMargin,
    scrollPaddingStart,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(
    virtualizer,
    `grid:${columnCount}:${compact ? 'c' : 'd'}:${draft ? 1 : 0}:${editingID ?? ''}`,
  );

  const modelRef = useRef(model);
  modelRef.current = model;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  useImperativeHandle(
    handleRef,
    () => ({
      getColumnCount: () => columnCountRef.current,
      scrollToItem: (id, options) => {
        const rowIdx = modelRef.current.rowIndexByItemID.get(id);
        if (rowIdx === undefined) return;
        virtualizerRef.current.scrollToIndex(rowIdx, { align: options?.align ?? 'auto' });
        if (options?.focus) {
          setFocusedID(id);
          const existing = gridRef.current?.querySelector<HTMLElement>(
            `[data-drive-item="${CSS.escape(id)}"] .drive-item-name`,
          );
          if (existing) {
            pendingFocusIDRef.current = null;
            existing.focus({ preventScroll: true });
          } else {
            pendingFocusIDRef.current = id;
          }
        }
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const pendingID = pendingFocusIDRef.current;
    if (!pendingID) return;
    const link = gridRef.current?.querySelector<HTMLElement>(
      `[data-drive-item="${CSS.escape(pendingID)}"] .drive-item-name`,
    );
    if (!link) return;
    pendingFocusIDRef.current = null;
    link.focus({ preventScroll: true });
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize() + (compact ? DRIVE_PHONE_GRID_TOP_OFFSET_PX : 0);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const handleFocusIn = (event: FocusEvent) => {
      const card = (event.target as Element | null)?.closest<HTMLElement>('[data-drive-item]');
      const id = card?.dataset.driveItem;
      if (id) setFocusedID(id);
    };
    const handleFocusOut = (event: FocusEvent) => {
      if (!grid.contains(event.relatedTarget as Node | null)) {
        setFocusedID(null);
      }
    };
    grid.addEventListener('focusin', handleFocusIn);
    grid.addEventListener('focusout', handleFocusOut);
    return () => {
      grid.removeEventListener('focusin', handleFocusIn);
      grid.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  return (
    <div
      ref={gridRef}
      role="list"
      className="drive-grid"
      aria-label={label + ' grid'}
      data-row-count={items.length}
      data-virtualized="true"
      style={{ height: `${totalSize}px` }}
    >
      {virtualItems.map((vRow) => {
        const row = model.rows[vRow.index];
        if (!row) return null;
        const offsetY = vRow.start - scrollMargin;
        return (
          <div
            key={row.key}
            ref={virtualizer.measureElement}
            data-index={vRow.index}
            role="presentation"
            className="drive-grid-row"
            style={{
              transform: `translateY(${offsetY}px)`,
              gridTemplateColumns: `repeat(${model.columnCount}, minmax(0, 1fr))`,
            }}
          >
            {row.cells.map((cell) =>
              cell.kind === 'draft' ? (
                <div key={cell.key} role="listitem" className="drive-card drive-draft">
                  {draft}
                </div>
              ) : (
                <div
                  key={cell.item.id}
                  role="listitem"
                  aria-posinset={cell.itemIndex + 1}
                  aria-setsize={items.length}
                  className="drive-card"
                  {...entryProps(cell.item)}
                >
                  <div className="drive-card-actions">
                    {star(cell.item)}
                    <DriveRowMenu
                      item={cell.item}
                      selectedIds={selection.selectedIds}
                      setSingle={selection.setSingle}
                      actions={contextActions}
                      release={releaseAfterMenu}
                    />
                  </div>
                  {renderName(cell.item)}
                  {cell.item.id !== editingID && cell.item.tags && cell.item.tags.length > 0 && (
                    <TagPillList
                      tags={cell.item.tags}
                      maxVisible={2}
                      onTagClick={onTagClick}
                      className="drive-card-tags"
                      testID={`drive-item-tags-${cell.item.id}`}
                    />
                  )}
                </div>
              ),
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Right-click opens a row's actions via the shared selection-aware ContextMenu.
 * Shift+right-click and editable text fields (such as inline rename inputs)
 * keep the browser's own context menu. Touch long-press is owned by the shared
 * selection controller, so touch context opens are cancelled.
 */
export function DriveEntryContextMenu({
  selectedIds,
  setSingle,
  actions,
  children,
  suppressTouch = false,
}: {
  selectedIds: DriveEntrySelection['selectedIds'];
  setSingle: DriveEntrySelection['setSingle'];
  actions: ReactNode;
  children: ReactNode;
  suppressTouch?: boolean;
}) {
  return (
    <ContextMenu
      selection={{ selectedIds, setSingle }}
      triggerClassName="drive-entry-list"
      label="Drive item actions"
      suppressTouch={suppressTouch}
      ignoreTouchEvents
      focusSelector=".drive-item-name"
      finalFocus={(state) => {
        const editorInput = document.querySelector<HTMLElement>('.drive-name-editor input');
        if (editorInput) return editorInput;
        const itemLink = state?.element.querySelector<HTMLElement>('.drive-item-name');
        return itemLink?.isConnected ? itemLink : true;
      }}
      resolveTarget={(event) => {
        const target = event.target;
        const el =
          target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('[data-drive-item]') ?? null;
        const id = row?.dataset.driveItem;
        return row && id ? { id, element: row, target: id } : null;
      }}
      renderMenu={() => actions}
    >
      {children}
    </ContextMenu>
  );
}
