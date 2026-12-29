import {
  announce,
  cleanup as cleanupLiveRegion,
} from '@atlaskit/pragmatic-drag-and-drop-live-region';
import { isOptimisticTaskID } from './api/optimistic-core';
import type { Task, TaskColumn } from './api/types';

export const NEST_HOLD_MS = 500;

export type DropSpot = { group: string; before: string | null };

export interface TaskCardDragData extends Record<string | symbol, unknown> {
  kind: 'task-card';
  taskID: string;
  taskRef: string;
  title: string;
  columnID: string;
  hasRecurrence: boolean;
  surface: 'board' | 'list' | 'workbench';
}

export interface TaskSubtaskDragData extends Record<string | symbol, unknown> {
  kind: 'task-subtask';
  taskID: string;
  taskRef: string;
  title: string;
  parentID: string;
  columnID: string;
}

export interface TaskColumnDragData extends Record<string | symbol, unknown> {
  kind: 'task-column';
  columnID: string;
  columnName: string;
}

export type TasksDragData = TaskCardDragData | TaskSubtaskDragData | TaskColumnDragData;

export function isTaskCardDrag(data: Record<string | symbol, unknown>): data is TaskCardDragData {
  return data.kind === 'task-card' && typeof data.taskID === 'string';
}

export function isTaskSubtaskDrag(
  data: Record<string | symbol, unknown>,
): data is TaskSubtaskDragData {
  return (
    data.kind === 'task-subtask' &&
    typeof data.taskID === 'string' &&
    typeof data.parentID === 'string'
  );
}

export function isTaskColumnDrag(
  data: Record<string | symbol, unknown>,
): data is TaskColumnDragData {
  return data.kind === 'task-column' && typeof data.columnID === 'string';
}

export function isTaskItemDrag(
  data: Record<string | symbol, unknown>,
): data is TaskCardDragData | TaskSubtaskDragData {
  return isTaskCardDrag(data) || isTaskSubtaskDrag(data);
}

export interface VerticalRect {
  id: string;
  top: number;
  height: number;
}

/**
 * Pure pointer-height hit test: returns the ID of the first non-dragged item
 * whose vertical midpoint is below `clientY`, or `null` for the end of the group.
 */
export function dropPointFromRects(
  rects: readonly VerticalRect[],
  clientY: number,
  draggingID: string,
): string | null {
  for (const rect of rects) {
    if (!rect.id || rect.id === draggingID) continue;
    if (clientY < rect.top + rect.height / 2) return rect.id;
  }
  return null;
}

/**
 * Computes where a dragged task would land inside a Column or List group from
 * the pointer's height across the whole container, avoiding flicker over gaps
 * or over the dragged item itself.
 */
export function dropPoint(
  container: HTMLElement,
  clientY: number,
  draggingID: string,
  selector: string,
): string | null {
  const rects: VerticalRect[] = [];
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    const id = el.dataset.taskId;
    if (!id) continue;
    const box = el.getBoundingClientRect();
    rects.push({ id, top: box.top, height: box.height });
  }
  rects.sort((a, b) => a.top - b.top);
  return dropPointFromRects(rects, clientY, draggingID);
}

/**
 * Returns true when dropping `draggingID` at `drop` in `group` would leave it
 * in the exact position it already occupies (or when there is no valid drop).
 */
export function isNoOpDrop(
  items: readonly { id: string }[],
  drop: DropSpot | null,
  group: string,
  draggingID: string | null,
): boolean {
  if (!drop || !draggingID || drop.group !== group) return true;
  const at = items.findIndex((item) => item.id === draggingID);
  if (at < 0) return false;
  if (drop.before === draggingID) return true;
  return (items[at + 1]?.id ?? null) === drop.before;
}

/**
 * Computes which item gets an overlay drop line (`before` or `after`), or
 * `end: true` when dropping into an empty group. No-op drops produce no line.
 */
export function dropLines(
  items: readonly { id: string }[],
  drop: DropSpot | null,
  group: string,
  draggingID: string | null,
): { lines: Map<string, 'before' | 'after'>; end: boolean } {
  const lines = new Map<string, 'before' | 'after'>();
  if (isNoOpDrop(items, drop, group, draggingID)) {
    return { lines, end: false };
  }
  const others = items.filter((item) => item.id !== draggingID);
  if (drop!.before) {
    lines.set(drop!.before, 'before');
  } else if (others.length > 0) {
    lines.set(others[others.length - 1]!.id, 'after');
  }
  return { lines, end: others.length === 0 };
}

export function sameDrop(a: DropSpot | null, b: DropSpot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.group === b.group && a.before === b.before;
}

/**
 * Translates a `dropBefore` target (`string | null`) into explicit API
 * `before_id` or `after_id` neighbor params. Passing `after_id` for end drops
 * ensures cross-column moves and Subtask promotions land at the bottom rather
 * than falling back to the backend's top-of-column default.
 */
export function resolveMoveNeighbor(
  items: readonly { id: string }[],
  dropBefore: string | null,
  draggingID: string,
): { before_id?: string; after_id?: string } {
  const persisted = items.filter((item) => item.id !== draggingID && !isOptimisticTaskID(item.id));
  if (dropBefore && !isOptimisticTaskID(dropBefore)) {
    return { before_id: dropBefore };
  }
  if (dropBefore && isOptimisticTaskID(dropBefore)) {
    const rawIdx = items.findIndex((item) => item.id === dropBefore);
    const nextReal =
      rawIdx >= 0
        ? items
            .slice(rawIdx + 1)
            .find((item) => item.id !== draggingID && !isOptimisticTaskID(item.id))
        : undefined;
    if (nextReal) return { before_id: nextReal.id };
  }
  if (persisted.length > 0) {
    return { after_id: persisted[persisted.length - 1]!.id };
  }
  return {};
}

/** True when `clientY` lies in the middle 50% (25%..75%) of a Card's height. */
export function isInNestZone(clientY: number, rect: { top: number; height: number }): boolean {
  if (rect.height <= 0) return false;
  const ratio = (clientY - rect.top) / rect.height;
  return ratio > 0.25 && ratio < 0.75;
}

/**
 * Checks whether a dragged item can be nested as a Subtask of `target`
 * (Board top-level non-recurring Card onto a different top-level Card).
 */
export function canNestTask(
  source: { kind: string; taskID: string; hasRecurrence?: boolean },
  target: { id: string; parent_id?: string | null },
): boolean {
  if (source.kind !== 'task-card') return false;
  if (source.hasRecurrence) return false;
  if (source.taskID === target.id) return false;
  if (target.parent_id) return false;
  return true;
}

/**
 * Finds the `.task-card` element inside a Column currently enclosing `clientY`
 * (excluding the dragged card itself), returning its ID and bounding rect.
 */
export function findCardAtPointerY(
  container: HTMLElement,
  clientY: number,
  draggingID: string,
): { id: string; rect: DOMRect } | null {
  for (const el of container.querySelectorAll<HTMLElement>('.task-card')) {
    const id = el.dataset.taskId;
    if (!id || id === draggingID) continue;
    const rect = el.getBoundingClientRect();
    if (clientY >= rect.top && clientY <= rect.bottom) {
      return { id, rect };
    }
  }
  return null;
}

/**
 * Resolves a Column drag reorder into `{ before_id }` or `{ after_id }`, or
 * `null` if the drop leaves the Column in its current position.
 */
export function resolveColumnReorder(
  columns: readonly { id: string }[],
  sourceColumnID: string,
  targetColumnID: string,
  edge: 'left' | 'right',
): { before_id?: string; after_id?: string } | null {
  if (sourceColumnID === targetColumnID) return null;
  const targetIdx = columns.findIndex((c) => c.id === targetColumnID);
  if (targetIdx < 0) return null;
  if (edge === 'left') {
    if (columns[targetIdx - 1]?.id === sourceColumnID) return null;
    return { before_id: targetColumnID };
  }
  if (columns[targetIdx + 1]?.id === sourceColumnID) return null;
  return { after_id: targetColumnID };
}

/** Computes the neighbor for `Shift+ArrowUp` / `Shift+ArrowDown` within a Column. */
export function computeVerticalReorder(
  items: readonly Task[],
  taskID: string,
  direction: 'up' | 'down',
): { before_id?: string; after_id?: string; newIndex: number; total: number } | null {
  const idx = items.findIndex((t) => t.id === taskID);
  if (idx < 0) return null;
  if (direction === 'up') {
    if (idx === 0) return null;
    return { before_id: items[idx - 1]!.id, newIndex: idx - 1, total: items.length };
  }
  if (idx >= items.length - 1) return null;
  return { after_id: items[idx + 1]!.id, newIndex: idx + 1, total: items.length };
}

/** Computes the destination Column for `Shift+ArrowLeft` / `Shift+ArrowRight`. */
export function computeHorizontalColumnMove(
  columns: readonly TaskColumn[],
  currentColumnID: string,
  direction: 'left' | 'right',
): TaskColumn | null {
  const idx = columns.findIndex((c) => c.id === currentColumnID);
  if (idx < 0) return null;
  const nextIdx = direction === 'left' ? idx - 1 : idx + 1;
  return columns[nextIdx] ?? null;
}

/** True when `(clientX, clientY)` lies inside `rect`. */
export function isPointerInsideRect(
  clientX: number,
  clientY: number,
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return (
    clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
  );
}

/**
 * Optimistically moves a top-level task inside a cached Board/List task array
 * to `destColumn` at `neighbor` so drops and keyboard moves never jump back
 * while the mutation refetch is in flight.
 */
export function optimisticallyMoveTask(
  tasks: readonly Task[],
  taskID: string,
  destColumn: TaskColumn,
  neighbor: { before_id?: string; after_id?: string },
): Task[] {
  const source = tasks.find((t) => t.id === taskID && !t.parent_id);
  if (!source) return [...tasks];

  const crossColumn = source.column_id !== destColumn.id;
  const movedIntoDone = crossColumn && destColumn.role === 'done' && !source.completed_at;
  const movedOutOfDone = crossColumn && destColumn.role !== 'done' && Boolean(source.completed_at);

  const updated: Task = {
    ...source,
    column_id: destColumn.id,
    ...(movedIntoDone
      ? {
          completed_at: new Date().toISOString(),
          previous_column_id: source.column_id,
        }
      : movedOutOfDone
        ? {
            completed_at: undefined,
            previous_column_id: undefined,
            return_date: undefined,
          }
        : {}),
  };

  const remaining = tasks.filter((t) => t.id !== taskID);

  if (neighbor.before_id) {
    const idx = remaining.findIndex((t) => t.id === neighbor.before_id);
    if (idx >= 0) {
      return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
    }
  }
  if (neighbor.after_id) {
    const idx = remaining.findIndex((t) => t.id === neighbor.after_id);
    if (idx >= 0) {
      return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
    }
  }
  if (crossColumn) {
    // Matches backend default placement ("top" on cross-column move without neighbor).
    const firstInCol = remaining.findIndex((t) => !t.parent_id && t.column_id === destColumn.id);
    if (firstInCol >= 0) {
      return [...remaining.slice(0, firstInCol), updated, ...remaining.slice(firstInCol)];
    }
    return [updated, ...remaining];
  }
  return [...remaining, updated];
}

/**
 * Announces a drag or keyboard move politely via pragmatic-drag-and-drop's
 * shared `role="status"` live region (tagged with `aria-live="polite"`).
 */
export function announceTaskAction(message: string): void {
  if (typeof document === 'undefined' || !message) return;
  announce(message);
  const candidates = document.querySelectorAll<HTMLElement>('body > div[role="status"]');
  for (const node of candidates) {
    if (node.style.position === 'absolute' && node.style.width === '1px') {
      if (!node.hasAttribute('aria-live')) {
        node.setAttribute('aria-live', 'polite');
      }
      break;
    }
  }
}

export function cleanupTaskLiveRegion(): void {
  if (typeof document === 'undefined') return;
  cleanupLiveRegion();
}
