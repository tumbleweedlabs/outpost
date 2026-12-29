import { monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Task, TaskColumn } from './api/types';
import {
  canNestTask,
  dropPoint,
  isNoOpDrop,
  isPointerInsideRect,
  isTaskCardDrag,
  isTaskColumnDrag,
  isTaskSubtaskDrag,
  NEST_HOLD_MS,
  resolveColumnReorder,
  resolveMoveNeighbor,
  sameDrop,
  type DropSpot,
} from './drag';

export interface ColumnDropState {
  columnID: string;
  edge: 'left' | 'right';
}

export function useBoardDrag({
  columns,
  tasksByColumn,
  taskByID,
  onDropMoveTask,
  onMakeSubtask,
  onPromoteSubtask,
  onDragReorderColumn,
}: {
  columns: readonly TaskColumn[];
  tasksByColumn: ReadonlyMap<string, Task[]>;
  taskByID: ReadonlyMap<string, Task>;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
  ) => void;
  onMakeSubtask: (source: Task, targetParent: Task) => void;
  onPromoteSubtask: (
    subtask: Task,
    destColumn?: TaskColumn,
    neighbor?: { before_id?: string; after_id?: string },
  ) => void;
  onDragReorderColumn: (
    column: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
  ) => void;
}) {
  const [draggingCardID, setDraggingCardID] = useState<string | null>(null);
  const [draggingSubtaskID, setDraggingSubtaskID] = useState<string | null>(null);
  const [draggingColumnID, setDraggingColumnID] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropSpot | null>(null);
  const [armedID, setArmedID] = useState<string | null>(null);
  const [colDrop, setColDrop] = useState<ColumnDropState | null>(null);

  const dropRef = useRef<DropSpot | null>(null);
  const armedRef = useRef<string | null>(null);
  const middleRef = useRef<string | null>(null);
  const nestTimerRef = useRef<number | undefined>(undefined);
  const colDropRef = useRef<ColumnDropState | null>(null);

  const latestRef = useRef({
    columns,
    tasksByColumn,
    taskByID,
    onDropMoveTask,
    onMakeSubtask,
    onPromoteSubtask,
    onDragReorderColumn,
  });
  latestRef.current = {
    columns,
    tasksByColumn,
    taskByID,
    onDropMoveTask,
    onMakeSubtask,
    onPromoteSubtask,
    onDragReorderColumn,
  };

  const setDropSynced = useCallback((next: DropSpot | null) => {
    if (sameDrop(dropRef.current, next)) return;
    dropRef.current = next;
    setDrop(next);
  }, []);

  const setColDropSynced = useCallback((next: ColumnDropState | null) => {
    if (
      colDropRef.current?.columnID === next?.columnID &&
      colDropRef.current?.edge === next?.edge
    ) {
      return;
    }
    colDropRef.current = next;
    setColDrop(next);
  }, []);

  const disarmNest = useCallback(() => {
    if (nestTimerRef.current !== undefined) {
      window.clearTimeout(nestTimerRef.current);
      nestTimerRef.current = undefined;
    }
    middleRef.current = null;
    if (armedRef.current !== null) {
      armedRef.current = null;
      setArmedID(null);
    }
  }, []);

  const armCandidate = useCallback(
    (targetID: string) => {
      if (armedRef.current === targetID || middleRef.current === targetID) return;
      disarmNest();
      middleRef.current = targetID;
      nestTimerRef.current = window.setTimeout(() => {
        nestTimerRef.current = undefined;
        armedRef.current = targetID;
        setArmedID(targetID);
        dropRef.current = null;
        setDrop(null);
      }, NEST_HOLD_MS);
    },
    [disarmNest],
  );

  const resetDrag = useCallback(() => {
    disarmNest();
    dropRef.current = null;
    setDrop(null);
    colDropRef.current = null;
    setColDrop(null);
    setDraggingCardID(null);
    setDraggingSubtaskID(null);
    setDraggingColumnID(null);
  }, [disarmNest]);

  useEffect(
    () => () => {
      if (nestTimerRef.current !== undefined) {
        window.clearTimeout(nestTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    return monitorForElements({
      canMonitor: ({ source }) =>
        (isTaskCardDrag(source.data) && source.data.surface === 'board') ||
        isTaskSubtaskDrag(source.data) ||
        isTaskColumnDrag(source.data),
      onDragStart: ({ source }) => {
        if (isTaskCardDrag(source.data)) {
          setDraggingCardID(source.data.taskID);
        } else if (isTaskSubtaskDrag(source.data)) {
          setDraggingSubtaskID(source.data.taskID);
        } else if (isTaskColumnDrag(source.data)) {
          setDraggingColumnID(source.data.columnID);
        }
      },
      onDropTargetChange: ({ location }) => {
        if (location.current.dropTargets.length === 0) {
          disarmNest();
          setDropSynced(null);
          setColDropSynced(null);
        }
      },
      onDrop: ({ source, location }) => {
        const currentDrop = dropRef.current;
        const currentArmed = armedRef.current;
        const currentColDrop = colDropRef.current;
        resetDrag();

        if (location.current.dropTargets.length === 0) return;

        const {
          columns: curCols,
          tasksByColumn: curByCol,
          taskByID: curByID,
          onDropMoveTask: moveCard,
          onMakeSubtask: nestCard,
          onPromoteSubtask: promoteSub,
          onDragReorderColumn: reorderCol,
        } = latestRef.current;

        if (isTaskColumnDrag(source.data)) {
          let resolvedColDrop = currentColDrop;
          if (!resolvedColDrop) {
            const colTarget = location.current.dropTargets.find(
              (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
            );
            const edge = colTarget ? extractClosestEdge(colTarget.data) : null;
            if (colTarget && (edge === 'left' || edge === 'right')) {
              resolvedColDrop = { columnID: colTarget.data.columnID as string, edge };
            }
          }
          if (!resolvedColDrop) return;
          const sourceCol = curCols.find((c) => c.id === source.data.columnID);
          if (!sourceCol) return;
          const neighbor = resolveColumnReorder(
            curCols,
            source.data.columnID,
            resolvedColDrop.columnID,
            resolvedColDrop.edge,
          );
          if (neighbor) reorderCol(sourceCol, neighbor);
          return;
        }

        if (isTaskCardDrag(source.data)) {
          const dragged = curByID.get(source.data.taskID);
          if (!dragged) return;
          if (currentArmed) {
            const targetParent = curByID.get(currentArmed);
            if (targetParent && canNestTask(source.data, targetParent)) {
              nestCard(dragged, targetParent);
            }
            return;
          }
          let resolvedDrop = currentDrop;
          const colTarget = location.current.dropTargets.find(
            (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
          );
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const targetColID = colTarget.data.columnID as string;
            const before = dropPoint(
              colTarget.element,
              location.current.input.clientY,
              dragged.id,
              '.task-card',
            );
            resolvedDrop = { group: targetColID, before };
          }
          if (!resolvedDrop) return;
          const destCol = curCols.find((c) => c.id === resolvedDrop.group);
          if (!destCol) return;
          const destCards = curByCol.get(destCol.id) ?? [];
          if (isNoOpDrop(destCards, resolvedDrop, destCol.id, dragged.id)) return;
          const neighbor = resolveMoveNeighbor(destCards, resolvedDrop.before, dragged.id);
          moveCard(dragged, destCol, neighbor);
          return;
        }

        if (isTaskSubtaskDrag(source.data)) {
          const subtask = curByID.get(source.data.taskID);
          if (!subtask) return;
          const colTarget = location.current.dropTargets.find(
            (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
          );
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const parentCardEl = colTarget.element.querySelector<HTMLElement>(
              `.task-card[data-task-id="${CSS.escape(source.data.parentID)}"]`,
            );
            if (
              parentCardEl &&
              isPointerInsideRect(
                location.current.input.clientX,
                location.current.input.clientY,
                parentCardEl.getBoundingClientRect(),
              )
            ) {
              // Dropping a Subtask back inside its own parent Card is a no-op (Story 25).
              return;
            }
          }
          let resolvedDrop = currentDrop;
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const targetColID = colTarget.data.columnID as string;
            const before = dropPoint(
              colTarget.element,
              location.current.input.clientY,
              subtask.id,
              '.task-card',
            );
            resolvedDrop = { group: targetColID, before };
          }
          if (!resolvedDrop) return;
          const destCol = curCols.find((c) => c.id === resolvedDrop.group);
          if (!destCol) return;
          const destCards = curByCol.get(destCol.id) ?? [];
          const neighbor = resolveMoveNeighbor(destCards, resolvedDrop.before, subtask.id);
          promoteSub(subtask, destCol, neighbor);
        }
      },
    });
  }, [disarmNest, resetDrag, setColDropSynced, setDropSynced]);

  return {
    draggingCardID,
    draggingSubtaskID,
    draggingColumnID,
    drop,
    armedID,
    armedRef,
    colDrop,
    setDropSynced,
    armCandidate,
    disarmNest,
    setColDropSynced,
  };
}
