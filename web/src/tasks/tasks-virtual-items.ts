import type { Task, TaskColumn } from './api/types';
import type { ListGroup } from './list-view';
import { isTaskBlocked } from './waiting-picker';

/** Imperative navigation handle exposed by virtualized Tasks Board and List views. */
export interface TasksVirtualHandle {
  scrollToTask: (
    id: string,
    options?: {
      focus?: boolean;
      align?: 'auto' | 'center' | 'start' | 'end';
    },
  ) => void;
}

export type TasksListVirtualItem =
  | {
      kind: 'header';
      key: string;
      group: ListGroup;
      groupIndex: number;
      slug: string;
    }
  | {
      kind: 'task';
      key: string;
      task: Task;
      groupKey: string;
      groupIndex: number;
      /** 0-based index across all visible tasks. */
      rowIndex: number;
      /** 0-based index within the task's group (used for per-group `aria-posinset = groupRowIndex + 1`). */
      groupRowIndex: number;
    };

export interface TasksListVirtualGroupSpan {
  group: ListGroup;
  groupIndex: number;
  slug: string;
  headerIndex: number | null;
  firstIndex: number;
  lastIndex: number;
  visibleRowCount: number;
}

export interface TasksListVirtualModel {
  items: TasksListVirtualItem[];
  spans: TasksListVirtualGroupSpan[];
  indexByTaskID: Map<string, number>;
  totalVisibleTasks: number;
}

export function listGroupSlug(group: ListGroup): string {
  return group.column
    ? group.column.role || group.column.name.toLowerCase().replace(/\s+/g, '-')
    : group.key;
}

/**
 * Flattens grouped Tasks List sections into a single virtualizer sequence while
 * preserving per-group index spans so each `<section>` drop target retains exact
 * vertical geometry and O(1) task-ID lookup for keyboard navigation.
 */
export function buildTasksListVirtualModel(
  groups: readonly ListGroup[],
  doneOpen: boolean,
): TasksListVirtualModel {
  const items: TasksListVirtualItem[] = [];
  const spans: TasksListVirtualGroupSpan[] = [];
  const indexByTaskID = new Map<string, number>();
  let rowIndex = 0;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]!;
    const slug = listGroupSlug(group);
    const collapsed = Boolean(group.collapsible && !doneOpen);
    const visibleRows = collapsed ? [] : group.tasks;
    const firstIndex = items.length;
    let headerIndex: number | null = null;

    if (!group.hideHeading) {
      headerIndex = items.length;
      items.push({
        kind: 'header',
        key: `header:${group.key}`,
        group,
        groupIndex,
        slug,
      });
    }

    for (let groupRowIndex = 0; groupRowIndex < visibleRows.length; groupRowIndex += 1) {
      const task = visibleRows[groupRowIndex]!;
      indexByTaskID.set(task.id, items.length);
      items.push({
        kind: 'task',
        key: task.id,
        task,
        groupKey: group.key,
        groupIndex,
        rowIndex,
        groupRowIndex,
      });
      rowIndex += 1;
    }

    const lastIndex = items.length - 1;
    spans.push({
      group,
      groupIndex,
      slug,
      headerIndex,
      firstIndex: lastIndex >= firstIndex ? firstIndex : -1,
      lastIndex: lastIndex >= firstIndex ? lastIndex : -1,
      visibleRowCount: visibleRows.length,
    });
  }

  return {
    items,
    spans,
    indexByTaskID,
    totalVisibleTasks: rowIndex,
  };
}

/**
 * Initial height estimate for a Board task Card before ResizeObserver measurement settles.
 * Accounts for multi-line titles, tags, inline subtasks, waiting-on lines, and banners.
 */
export function estimateTaskCardHeight(task: Task | undefined): number {
  if (!task) return 76;
  let height = 74;
  if (task.title.length > 36) {
    height += Math.min(3, Math.floor((task.title.length - 1) / 36)) * 18;
  }
  if ((task.tags?.length ?? 0) > 0) {
    height += 24;
  }
  const subtasks = (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at);
  if (subtasks.length > 0) {
    const openCount = subtasks.filter((s) => !s.completed_at).length;
    const doneCount = subtasks.length - openCount;
    height += Math.min(openCount, 5) * 24;
    if (openCount > 5) height += 20;
    if (doneCount > 0) height += 20;
    height += 6;
  }
  if (isTaskBlocked(task)) {
    height += 24;
  }
  if (task.follow_event_deleted && !task.deleted_at && !task.archived_at) {
    height += 42;
  }
  return height;
}

/** Initial height estimate for a Tasks List header or task row before ResizeObserver settles. */
export function estimateTasksListItemHeight(
  item: TasksListVirtualItem | undefined,
  isPhone: boolean,
): number {
  if (!item) return isPhone ? 56 : 38;
  if (item.kind === 'header') {
    return isPhone ? 38 : 40;
  }
  let height = isPhone ? 56 : 38;
  if (isPhone && item.task.title.length > 36) {
    height += 20;
  }
  if (isTaskBlocked(item.task) && isPhone) {
    height += 20;
  }
  if (item.task.follow_event_deleted && !item.task.deleted_at && !item.task.archived_at) {
    height += isPhone ? 34 : 8;
  }
  return height;
}

/**
 * Resolves the column-level or list-level edge task for `Home` / `End` keyboard jumps.
 * When a task is active in a multi-column Board, jumps to the first/last card in that
 * column; in single-group List view, jumps to the first/last visible task overall.
 */
export function resolveTasksEdgeTask(
  groups: readonly (readonly Task[])[],
  currentID: string | null,
  edge: 'first' | 'last',
): Task | undefined {
  if (currentID) {
    const group = groups.find((bucket) => bucket.some((task) => task.id === currentID));
    if (group && group.length > 0) {
      return edge === 'first' ? group[0] : group[group.length - 1];
    }
  }
  const flat = groups.flat();
  if (flat.length === 0) return undefined;
  return edge === 'first' ? flat[0] : flat[flat.length - 1];
}

/** Collects indices to keep mounted in a virtualized Board column (focused, first tabbable, dragging). */
export function collectBoardPinnedIndices(options: {
  cards: readonly Task[];
  activeID: string | null;
  anySelected: boolean;
  firstID: string | null;
  draggingCardID: string | null;
  draggingSubtaskParentID: string | null;
}): number[] {
  const { cards, activeID, anySelected, firstID, draggingCardID, draggingSubtaskParentID } =
    options;
  if (cards.length === 0) return [];
  const wanted = new Set<string>();
  if (activeID) wanted.add(activeID);
  if (!anySelected && firstID) wanted.add(firstID);
  if (draggingCardID) wanted.add(draggingCardID);
  if (draggingSubtaskParentID) wanted.add(draggingSubtaskParentID);
  if (wanted.size === 0) return [];

  const indices: number[] = [];
  for (let i = 0; i < cards.length; i += 1) {
    if (wanted.has(cards[i]!.id)) indices.push(i);
  }
  return indices;
}

/** Collects indices to keep mounted in a virtualized Tasks List (focused, first tabbable, dragging). */
export function collectTasksListPinnedIndices(options: {
  indexByTaskID: ReadonlyMap<string, number>;
  activeID: string | null;
  anySelected: boolean;
  firstID: string | null;
  draggingID: string | null;
}): number[] {
  const { indexByTaskID, activeID, anySelected, firstID, draggingID } = options;
  const indices = new Set<number>();
  const add = (id: string | null) => {
    if (!id) return;
    const idx = indexByTaskID.get(id);
    if (idx !== undefined) indices.add(idx);
  };
  add(activeID);
  if (!anySelected) add(firstID);
  add(draggingID);
  return [...indices].sort((a, b) => a - b);
}

/** Helper to look up a column slug consistently across Board and List. */
export function taskColumnSlug(column: TaskColumn): string {
  return column.role || column.name.toLowerCase().replace(/\s+/g, '-');
}
