import { Check, Clock, RotateCcw, Trash2 } from 'lucide-react';
import { createElement } from 'react';
import type { SwipeableRowAction } from '../components/ui/swipeable-row';
import { isTaskEffectivelyDone } from './api/format';
import { isOptimisticTaskID } from './api/optimistic-core';
import type { Task } from './api/types';

export type TaskListGroupBy = 'column' | 'due' | 'priority' | 'tag' | 'none';

export type TaskSwipeSurface =
  | {
      readonly surface: 'list';
      readonly groupBy: TaskListGroupBy;
      readonly doneOpen: boolean;
      readonly hasDoneColumn: boolean;
    }
  | { readonly surface: 'today' }
  | { readonly surface: 'upcoming' }
  | {
      readonly surface: 'workbench';
      readonly scope: 'columns' | 'today' | 'upcoming';
      readonly hasDoneColumn: boolean;
    };

/**
 * Returns `true` only when executing the right-swipe Complete/Reopen action
 * immediately removes `task` from the currently visible surface/view:
 * - Already-done tasks (Reopen) always return `false` (`'in-place'`).
 * - List view: removes only when completing moves the task into a collapsed Done
 *   group (`!doneOpen`, `groupBy !== 'none'`, and for `'column'` grouping only
 *   non-recurring tasks when a Done stage exists).
 * - Today view / Workbench `today`: always `false` (tasks checked off today stay
 *   visible and crossed out until tomorrow).
 * - Upcoming view / Workbench `upcoming`: removes open non-recurring tasks (they
 *   leave Upcoming immediately; recurring tasks return under their next return date).
 * - Workbench `columns`: removes open non-recurring tasks when a Done stage exists
 *   because Workbench excludes the Done stage.
 */
export function doesTaskCompleteRemoveRow(
  task: Pick<Task, 'completed_at' | 'return_date' | 'has_recurrence'>,
  today: string,
  context: TaskSwipeSurface,
): boolean {
  if (isTaskEffectivelyDone(task as Task, today)) {
    return false;
  }

  switch (context.surface) {
    case 'list':
      if (context.doneOpen || context.groupBy === 'none') {
        return false;
      }
      if (context.groupBy === 'column') {
        return !task.has_recurrence && context.hasDoneColumn;
      }
      return true;

    case 'today':
      return false;

    case 'upcoming':
      return !task.has_recurrence;

    case 'workbench':
      if (context.scope === 'today') return false;
      if (context.scope === 'upcoming') return !task.has_recurrence;
      return !task.has_recurrence && context.hasDoneColumn;
  }
}

export function isTaskSwipeEnabled(
  task: Pick<Task, 'id'>,
  touchSelectionActive: boolean,
): boolean {
  return !touchSelectionActive && !isOptimisticTaskID(task.id);
}

export function taskSwipeResetKey(
  scopeKey: string,
  task: Pick<Task, 'id'>,
  done: boolean,
): string {
  return `${scopeKey}:${task.id}:${done ? 1 : 0}`;
}

export function buildTaskSwipeActions({
  task,
  today,
  surface,
  testIdPrefix,
  disabled = false,
  onToggleDone,
  onSnoozeTask,
  onDeleteTask,
}: {
  task: Task;
  today: string;
  surface: TaskSwipeSurface;
  testIdPrefix: 'tasks' | 'workbench';
  disabled?: boolean;
  onToggleDone: (task: Task, nextDone: boolean) => void | boolean | Promise<void | boolean>;
  onSnoozeTask?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void | boolean | Promise<void | boolean>;
}): {
  readonly rightActions: readonly SwipeableRowAction[];
  readonly leftActions: readonly SwipeableRowAction[];
} {
  const done = isTaskEffectivelyDone(task, today);
  const title = task.title.trim() || task.ref;
  const completeRemoves = doesTaskCompleteRemoveRow(task, today, surface);

  const rightActions: SwipeableRowAction[] = [
    {
      key: 'complete',
      label: done ? 'Reopen' : 'Complete',
      shortLabel: done ? 'Reopen' : 'Complete',
      tone: 'accent',
      kind: completeRemoves ? 'removing' : 'in-place',
      icon: done
        ? createElement(RotateCcw, { size: 16, strokeWidth: 2, 'aria-hidden': true })
        : createElement(Check, { size: 16, strokeWidth: 2.2, 'aria-hidden': true }),
      disabled,
      ariaLabel: done ? `Reopen ${title}` : `Complete ${title}`,
      testID: `${testIdPrefix}-swipe-complete-${task.ref}`,
      onPress: () => onToggleDone(task, !done),
    },
  ];

  // Left actions are listed inner-to-outer and paired with `fullSwipeLeftTarget="outer-edge"`
  // so partial swipe reveals Snooze + Trash and full left-swipe stretches & commits Trash.
  const leftActions: SwipeableRowAction[] = [];
  if (onSnoozeTask) {
    leftActions.push({
      key: 'snooze',
      label: 'Snooze',
      shortLabel: 'Snooze',
      tone: 'accent',
      kind: 'in-place',
      icon: createElement(Clock, { size: 16, strokeWidth: 1.9, 'aria-hidden': true }),
      disabled,
      ariaLabel: `Snooze ${title}`,
      testID: `${testIdPrefix}-swipe-snooze-${task.ref}`,
      onPress: () => onSnoozeTask(task),
    });
  }
  if (onDeleteTask) {
    leftActions.push({
      key: 'trash',
      label: 'Trash',
      shortLabel: 'Trash',
      tone: 'danger',
      kind: 'removing',
      icon: createElement(Trash2, { size: 16, strokeWidth: 1.9, 'aria-hidden': true }),
      disabled,
      ariaLabel: `Move ${title} to Trash`,
      testID: `${testIdPrefix}-swipe-trash-${task.ref}`,
      onPress: () => onDeleteTask(task),
    });
  }

  return { rightActions, leftActions };
}
