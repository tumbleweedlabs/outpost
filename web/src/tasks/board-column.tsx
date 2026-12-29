import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { attachClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import { useVirtualizer } from '@tanstack/react-virtual';
import { MoreHorizontal, Plus } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import {
  buildStickyRangeExtractor,
  DEFAULT_VIRTUAL_INITIAL_RECT,
  safeMeasureElement,
  safeObserveElementRect,
  useActivityVirtualizerMeasure,
} from '../lib/virtual-list';
import { useAutoFocus } from '../lib/use-auto-focus';
import type { Task, TaskCardSlots, TaskColumn, TaskWaitingOn } from './api/types';
import { Card } from './card';
import {
  canNestTask,
  dropPoint,
  findCardAtPointerY,
  isInNestZone,
  isPointerInsideRect,
  isTaskCardDrag,
  isTaskColumnDrag,
  isTaskItemDrag,
  isTaskSubtaskDrag,
  resolveColumnReorder,
  type DropSpot,
  type TaskColumnDragData,
} from './drag';
import { isTaskKeyBlockedTarget, isTaskKeyOverlayOpen } from './keys';
import { TaskQuickAdd, type QuickAddSubmitPayload } from './quick-add';
import {
  collectBoardPinnedIndices,
  estimateTaskCardHeight,
  taskColumnSlug,
} from './tasks-virtual-items';
import './board.css';
import type { ColumnDropState } from './use-board-drag';

export type ColumnCardScroller = (
  cardIndex: number,
  taskID: string,
  options?: { focus?: boolean; align?: 'auto' | 'center' | 'start' | 'end' },
) => void;

const BOARD_CARD_GAP_PX = 6;

export function BoardColumn({
  userID,
  column,
  columns,
  index,
  cards,
  taskByID,
  today,
  timeFormat,
  activeID,
  anySelected,
  firstID,
  selection,
  renaming,
  renameValue,
  renamingColumnRef,
  renameInputRef,
  adding,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  draggingCardID,
  draggingSubtaskID,
  draggingColumn,
  armedID,
  armedRef,
  dropLinesMap,
  dropEnd,
  colDropEdge,
  onUpdateDrop,
  onArmCandidate,
  onDisarmNest,
  onUpdateColDrop,
  onStartRename,
  onChangeRename,
  onCommitRename,
  onCancelRename,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onOpen,
  onToggleDone,
  onReorderColumn,
  onRequestDeleteColumn,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  cardSlots,
  columnMenuExtra,
  registerColumnScroller,
}: {
  userID: string;
  column: TaskColumn;
  columns: readonly TaskColumn[];
  index: number;
  cards: readonly Task[];
  taskByID: ReadonlyMap<string, Task>;
  today: string;
  timeFormat: TimeFormat;
  activeID: string | null;
  anySelected: boolean;
  firstID: string | null;
  selection: SelectionController<Task>;
  renaming: boolean;
  renameValue: string;
  renamingColumnRef: React.RefObject<string | null>;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  adding: boolean;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  draggingCardID: string | null;
  draggingSubtaskID: string | null;
  draggingColumn: boolean;
  armedID: string | null;
  armedRef: React.RefObject<string | null>;
  dropLinesMap: ReadonlyMap<string, 'before' | 'after'>;
  dropEnd: boolean;
  colDropEdge: 'left' | 'right' | null;
  onUpdateDrop: (next: DropSpot | null) => void;
  onArmCandidate: (targetID: string) => void;
  onDisarmNest: () => void;
  onUpdateColDrop: (next: ColumnDropState | null) => void;
  onStartRename: (column: TaskColumn) => void;
  onChangeRename: (val: string) => void;
  onCommitRename: (column: TaskColumn) => Promise<void>;
  onCancelRename: () => void;
  onToggleAdd: (columnID: string, trigger?: HTMLElement | null) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, payload: QuickAddSubmitPayload) => Promise<boolean>;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
  registerColumnScroller?: (columnID: string, scroller: ColumnCardScroller | null) => void;
}) {
  const columnRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const cardsRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);
  const slug = taskColumnSlug(column);

  const draggingSubtaskParentID = draggingSubtaskID
    ? (taskByID.get(draggingSubtaskID)?.parent_id ?? null)
    : null;

  const pinnedIndices = useMemo(
    () =>
      collectBoardPinnedIndices({
        cards,
        activeID,
        anySelected,
        firstID,
        draggingCardID,
        draggingSubtaskParentID,
      }),
    [activeID, anySelected, cards, draggingCardID, draggingSubtaskParentID, firstID],
  );

  const rangeExtractor = useMemo(
    () => buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: cards.length }),
    [cards.length, pinnedIndices],
  );

  const virtualizer = useVirtualizer({
    count: cards.length,
    getScrollElement: () => cardsRef.current,
    estimateSize: (cardIdx) => estimateTaskCardHeight(cards[cardIdx]),
    getItemKey: (cardIdx) => cards[cardIdx]?.id ?? cardIdx,
    gap: BOARD_CARD_GAP_PX,
    overscan: 4,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    observeElementRect: safeObserveElementRect,
    measureElement: safeMeasureElement,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(virtualizer, column.id);

  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  useEffect(() => {
    if (!registerColumnScroller) return;
    const scroller: ColumnCardScroller = (cardIndex, taskID, options) => {
      const colEl = columnRef.current;
      const surface = colEl?.closest<HTMLElement>('.tasks-surface');
      if (colEl && surface && surface.scrollWidth > surface.clientWidth) {
        const colRect = colEl.getBoundingClientRect();
        const surfRect = surface.getBoundingClientRect();
        if (colRect.left < surfRect.left) {
          surface.scrollLeft -= surfRect.left - colRect.left + 12;
        } else if (colRect.right > surfRect.right) {
          surface.scrollLeft += colRect.right - surfRect.right + 12;
        }
      }
      virtualizerRef.current.scrollToIndex(cardIndex, { align: options?.align ?? 'auto' });
      if (options?.focus) {
        if (isTaskKeyBlockedTarget(document.activeElement) || isTaskKeyOverlayOpen()) return;
        const existing = cardsRef.current?.querySelector<HTMLElement>(
          `.task-card[data-task-id="${CSS.escape(taskID)}"]`,
        );
        if (existing) {
          pendingFocusIDRef.current = null;
          existing.focus({ preventScroll: true });
        } else {
          pendingFocusIDRef.current = taskID;
        }
      }
    };
    registerColumnScroller(column.id, scroller);
    return () => registerColumnScroller(column.id, null);
  }, [column.id, registerColumnScroller]);

  useLayoutEffect(() => {
    const pendingID = pendingFocusIDRef.current;
    if (!pendingID) return;
    if (isTaskKeyBlockedTarget(document.activeElement) || isTaskKeyOverlayOpen()) {
      pendingFocusIDRef.current = null;
      return;
    }
    const el = cardsRef.current?.querySelector<HTMLElement>(
      `.task-card[data-task-id="${CSS.escape(pendingID)}"]`,
    );
    if (!el) return;
    pendingFocusIDRef.current = null;
    el.focus({ preventScroll: true });
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  const latestRef = useRef({
    column,
    columns,
    taskByID,
    renaming,
    onUpdateDrop,
    onArmCandidate,
    onDisarmNest,
    onUpdateColDrop,
  });
  latestRef.current = {
    column,
    columns,
    taskByID,
    renaming,
    onUpdateDrop,
    onArmCandidate,
    onDisarmNest,
    onUpdateColDrop,
  };

  useEffect(() => {
    const colEl = columnRef.current;
    const headerEl = headerRef.current;
    if (!colEl || !headerEl || renaming) return;
    return draggable({
      element: colEl,
      dragHandle: headerEl,
      canDrag: () => !latestRef.current.renaming,
      getInitialData: (): TaskColumnDragData => ({
        kind: 'task-column',
        columnID: latestRef.current.column.id,
        columnName: latestRef.current.column.name,
      }),
    });
  }, [renaming]);

  useEffect(() => {
    const colEl = columnRef.current;
    const cardsEl = cardsRef.current;
    if (!colEl || !cardsEl) return;

    const handlePointerMove = (
      sourceData: Record<string | symbol, unknown>,
      selfData: Record<string | symbol, unknown>,
      clientX: number,
      clientY: number,
    ) => {
      const {
        column: curCol,
        columns: curCols,
        taskByID: curByID,
        onUpdateDrop: setNextDrop,
        onArmCandidate: arm,
        onDisarmNest: disarm,
        onUpdateColDrop: setNextColDrop,
      } = latestRef.current;

      if (isTaskColumnDrag(sourceData)) {
        const edge = extractClosestEdge(selfData);
        if (edge === 'left' || edge === 'right') {
          const valid = resolveColumnReorder(curCols, sourceData.columnID, curCol.id, edge);
          setNextColDrop(valid ? { columnID: curCol.id, edge } : null);
        } else {
          setNextColDrop(null);
        }
        return;
      }

      if (isTaskCardDrag(sourceData) && sourceData.surface === 'board') {
        const over = findCardAtPointerY(colEl, clientY, sourceData.taskID);
        if (over) {
          const targetTask = curByID.get(over.id);
          if (targetTask && canNestTask(sourceData, targetTask)) {
            if (armedRef.current === over.id) {
              setNextDrop(null);
              return;
            }
            if (isInNestZone(clientY, over.rect)) {
              arm(over.id);
              const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
              setNextDrop({ group: curCol.id, before });
              return;
            }
          }
        }
        disarm();
        const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
        setNextDrop({ group: curCol.id, before });
        return;
      }

      if (isTaskSubtaskDrag(sourceData)) {
        disarm();
        const parentCardEl = colEl.querySelector<HTMLElement>(
          `.task-card[data-task-id="${CSS.escape(sourceData.parentID)}"]`,
        );
        if (
          parentCardEl &&
          isPointerInsideRect(clientX, clientY, parentCardEl.getBoundingClientRect())
        ) {
          setNextDrop(null);
          return;
        }
        const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
        setNextDrop({ group: curCol.id, before });
      }
    };

    return combine(
      dropTargetForElements({
        element: colEl,
        canDrop: ({ source }) =>
          (isTaskCardDrag(source.data) && source.data.surface === 'board') ||
          isTaskSubtaskDrag(source.data) ||
          isTaskColumnDrag(source.data),
        getData: ({ input, element, source }) => {
          const base = { kind: 'tasks-column', columnID: latestRef.current.column.id };
          if (isTaskColumnDrag(source.data)) {
            return attachClosestEdge(base, {
              input,
              element,
              allowedEdges: ['left', 'right'],
            });
          }
          return base;
        },
        onDragStart: ({ source, self, location }) => {
          handlePointerMove(
            source.data,
            self.data,
            location.current.input.clientX,
            location.current.input.clientY,
          );
        },
        onDragEnter: ({ source, self, location }) => {
          handlePointerMove(
            source.data,
            self.data,
            location.current.input.clientX,
            location.current.input.clientY,
          );
        },
        onDrag: ({ source, self, location }) => {
          handlePointerMove(
            source.data,
            self.data,
            location.current.input.clientX,
            location.current.input.clientY,
          );
        },
      }),
      autoScrollForElements({
        element: cardsEl,
        canScroll: ({ source }) => isTaskItemDrag(source.data),
      }),
    );
  }, [armedRef]);

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const renameCallbacksRef = useRef({ onStartRename, column });
  useEffect(() => {
    renameCallbacksRef.current = { onStartRename, column };
  }, [onStartRename, column]);
  useAutoFocus(renaming, renameInputRef);
  useEffect(() => {
    const heading = headingRef.current;
    if (!heading || renaming) return;
    const handleDoubleClick = () => {
      renameCallbacksRef.current.onStartRename(renameCallbacksRef.current.column);
    };
    heading.addEventListener('dblclick', handleDoubleClick);
    return () => heading.removeEventListener('dblclick', handleDoubleClick);
  }, [renaming]);

  return (
    <section
      ref={columnRef}
      className="tasks-column"
      aria-label={column.name}
      data-column-id={column.id}
      data-column-role={column.role || undefined}
      data-testid={`tasks-column-${slug}`}
      data-column-dragging={draggingColumn ? 'true' : undefined}
      data-col-drop-edge={colDropEdge ?? undefined}
    >
      <header
        ref={headerRef}
        className="tasks-column-header"
        data-testid={`tasks-column-header-${slug}`}
      >
        {renaming ? (
          <input
            ref={renameInputRef}
            type="text"
            className="tasks-column-rename"
            data-testid="tasks-column-rename-input"
            aria-label={`Rename ${column.name}`}
            maxLength={120}
            value={renameValue}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => onChangeRename(event.target.value)}
            onBlur={() => {
              void onCommitRename(column);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void onCommitRename(column);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onCancelRename();
              }
            }}
          />
        ) : (
          <h2 ref={headingRef} title="Double-click to rename, drag to reorder">
            {column.name}
          </h2>
        )}
        <span className="tasks-column-count" data-testid="tasks-column-count">
          {cards.length}
        </span>
        <button
          type="button"
          className="tasks-column-add"
          aria-label={`Add a task to ${column.name}`}
          onClick={(event) => onToggleAdd(column.id, event.currentTarget)}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
        <Menu
          side="bottom"
          align="end"
          sideOffset={4}
          label={`Actions for ${column.name}`}
          finalFocus={() =>
            renamingColumnRef.current === column.id ? (renameInputRef.current ?? false) : true
          }
          trigger={
            <MenuTrigger
              className="tasks-column-menu-trigger"
              aria-label={`Stage actions for ${column.name}`}
              data-testid={`tasks-column-menu-${slug}`}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </MenuTrigger>
          }
        >
          <MenuItem className="menu-item" onClick={() => onStartRename(column)}>
            Rename
          </MenuItem>
          <MenuItem
            className="menu-item"
            disabled={index === 0}
            onClick={() => onReorderColumn(column, 'left')}
          >
            Move left
          </MenuItem>
          <MenuItem
            className="menu-item"
            disabled={index === columns.length - 1}
            onClick={() => onReorderColumn(column, 'right')}
          >
            Move right
          </MenuItem>
          {columnMenuExtra?.(column)}
          {!column.role && (
            <>
              <MenuSeparator className="menu-separator" />
              <MenuItem
                className="menu-item tasks-menu-danger"
                onClick={() => onRequestDeleteColumn(column, cards.length)}
              >
                Delete stage permanently…
              </MenuItem>
            </>
          )}
        </Menu>
      </header>
      {adding && (
        <TaskQuickAdd
          userID={userID}
          today={today}
          timeFormat={timeFormat}
          placeholder={`Add a task to ${column.name}…`}
          ariaLabel={`New task in ${column.name}`}
          initialValue={quickAddSeed}
          inputRef={quickAddInputRef}
          onClose={onCloseAdd}
          onSubmit={(payload) => onSubmitAdd(column.id, payload)}
        />
      )}
      <div
        ref={cardsRef}
        className="tasks-column-cards"
        data-drop-end={dropEnd ? 'true' : undefined}
      >
        {cards.length > 0 && (
          <div
            className="tasks-column-cards-inner"
            role="list"
            aria-label={`${column.name} tasks`}
            data-row-count={cards.length}
            data-virtualized="true"
            style={{ height: `${totalSize}px` }}
          >
            {virtualItems.map((vItem) => {
              const task = cards[vItem.index];
              if (!task) return null;
              return (
                <div
                  key={task.id}
                  ref={virtualizer.measureElement}
                  data-index={vItem.index}
                  role="listitem"
                  aria-posinset={vItem.index + 1}
                  aria-setsize={cards.length}
                  className="tasks-board-virtual-item"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  <Card
                    task={task}
                    today={today}
                    timeFormat={timeFormat}
                    selected={selection.isSelected(task.id)}
                    tabbable={anySelected ? activeID === task.id : task.id === firstID}
                    pending={pendingToggle}
                    draggableEnabled
                    showNestSlot={draggingCardID !== null && draggingCardID !== task.id}
                    armed={armedID === task.id}
                    dragging={draggingCardID === task.id}
                    dropLine={dropLinesMap.get(task.id) ?? null}
                    draggingSubtaskID={draggingSubtaskID}
                    selectionProps={selection.getItemProps(task)}
                    onOpen={onOpen}
                    onToggleDone={onToggleDone}
                    onDismissDeletedBlocker={onDismissDeletedBlocker}
                    onKeepAfterEventDeleted={onKeepAfterEventDeleted}
                    onDeleteTask={onDeleteTask}
                    slots={cardSlots}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
