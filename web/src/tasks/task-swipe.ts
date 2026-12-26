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
 * - Already-done tasks (Reopen): removes only in Upcoming (Tasks or Workbench)
 *   when reopening clears `return_date` and the task does not have a future
 *   `start_date > today`; everywhere else Reopen is `'in-place'`.
 * - List view: removes when completing moves the task into a collapsed Done
 *   group (`!doneOpen`, `groupBy !== 'none'`, and for `'column'` grouping when
 *   a Done stage exists — top-level recurring tasks also move to Done on the server).
 * - Today view / Workbench `today`: always `false` (tasks checked off today stay
 *   visible and crossed out until tomorrow).
 * - Upcoming view / Workbench `upcoming`: removes open non-recurring, non-following
 *   tasks (recurring/following tasks remain in Upcoming pending the next `return_date`).
 * - Workbench `columns`: removes open tasks when a Done stage exists because
 *   Workbench excludes the Done stage.
 */
function isRepeatingTask(task: Pick<Task, 'has_recurrence' | 'follow'>): boolean {
  return Boolean(task.has_recurrence || task.follow?.kind === 'birthday' || task.follow?.repeating);
}

export function doesTaskCompleteRemoveRow(
  task: Pick<Task, 'completed_at' | 'return_date' | 'start_date' | 'has_recurrence' | 'follow'>,
  today: string,
  context: TaskSwipeSurface,
): boolean {
  const isUpcomingSurface =
    context.surface === 'upcoming'
    || (context.surface === 'workbench' && context.scope === 'upcoming');

  if (isTaskEffectivelyDone(task as Task, today)) {
    if (isUpcomingSurface) {
      return !(task.start_date && task.start_date > today);
    }
    return false;
  }

  switch (context.surface) {
    case 'list':
      if (context.doneOpen || context.groupBy === 'none') {
        return false;
      }
      if (context.groupBy === 'column') {
        return context.hasDoneColumn;
      }
      return true;

    case 'today':
      return false;

    case 'upcoming':
      return !isRepeatingTask(task);

    case 'workbench':
      if (context.scope === 'today') return false;
      if (context.scope === 'upcoming') return !isRepeatingTask(task);
      return context.hasDoneColumn;
  }
}

export function isTaskSwipeEnabled(
  task: Pick<Task, 'id'>,
  selectionDisablesSwipe: boolean,
): boolean {
  return !selectionDisablesSwipe && !isOptimisticTaskID(task.id);
}

export function taskSwipeResetKey(
  scopeKey: string,
  task: Pick<Task, 'id'>,
): string {
  return `${scopeKey}:${task.id}`;
}

export function buildTaskSwipeActions({
  task,
  today,
  surface,
  testIdPrefix,
  completeDisabled = false,
  onToggleDone,
  onSnoozeTask,
  onDeleteTask,
}: {
  task: Task;
  today: string;
  surface: TaskSwipeSurface;
  testIdPrefix: 'tasks' | 'workbench';
  completeDisabled?: boolean;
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
      disabled: completeDisabled,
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
      ariaLabel: `Move ${title} to Trash`,
      testID: `${testIdPrefix}-swipe-trash-${task.ref}`,
      onPress: () => onDeleteTask(task),
    });
  }

  return { rightActions, leftActions };
}
