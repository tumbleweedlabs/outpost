import { describe, expect, it, vi } from 'vitest';
import type { Task } from './api/types';
import {
  buildTaskSwipeActions,
  doesTaskCompleteRemoveRow,
  isTaskSwipeEnabled,
  taskSwipeResetKey,
} from './task-swipe';

const TODAY = '2026-06-15';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col-inbox',
    title: 'Prepare release checklist',
    description: '',
    position: 'a0',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    tags: [],
    links: [],
    waiting_on: [],
    etag: '"v1"',
    created_at: '2026-06-10T09:00:00Z',
    updated_at: '2026-06-10T09:00:00Z',
    ...overrides,
  };
}

describe('doesTaskCompleteRemoveRow', () => {
  it('returns true in List view when completing moves a non-recurring task into a collapsed Done column', () => {
    const task = makeTask();
    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(true);
  });

  it('returns false in List view when Done is expanded, groupBy is none, no Done column exists, or task is recurring in column grouping', () => {
    const task = makeTask();
    const recurring = makeTask({ has_recurrence: true });

    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: true,
        hasDoneColumn: true,
      }),
    ).toBe(false);

    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'list',
        groupBy: 'none',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(false);

    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: false,
      }),
    ).toBe(false);

    expect(
      doesTaskCompleteRemoveRow(recurring, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(false);
  });

  it('returns true in List view for due/priority/tag groupings when Done group is collapsed, and false when expanded', () => {
    const task = makeTask();
    for (const groupBy of ['due', 'priority', 'tag'] as const) {
      expect(
        doesTaskCompleteRemoveRow(task, TODAY, {
          surface: 'list',
          groupBy,
          doneOpen: false,
          hasDoneColumn: false,
        }),
      ).toBe(true);
      expect(
        doesTaskCompleteRemoveRow(task, TODAY, {
          surface: 'list',
          groupBy,
          doneOpen: true,
          hasDoneColumn: true,
        }),
      ).toBe(false);
    }
  });

  it('returns false in Today view and Workbench today scope because tasks checked off today remain visible', () => {
    const overdue = makeTask({ due_date: '2026-06-14' });
    const dueToday = makeTask({ due_date: TODAY });

    expect(doesTaskCompleteRemoveRow(overdue, TODAY, { surface: 'today' })).toBe(false);
    expect(doesTaskCompleteRemoveRow(dueToday, TODAY, { surface: 'today' })).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(dueToday, TODAY, {
        surface: 'workbench',
        scope: 'today',
        hasDoneColumn: true,
      }),
    ).toBe(false);
  });

  it('returns true in Upcoming view and Workbench upcoming scope for open non-recurring tasks, false for recurring', () => {
    const future = makeTask({ start_date: '2026-06-20' });
    const recurring = makeTask({ start_date: '2026-06-20', has_recurrence: true });

    expect(doesTaskCompleteRemoveRow(future, TODAY, { surface: 'upcoming' })).toBe(true);
    expect(doesTaskCompleteRemoveRow(recurring, TODAY, { surface: 'upcoming' })).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(future, TODAY, {
        surface: 'workbench',
        scope: 'upcoming',
        hasDoneColumn: true,
      }),
    ).toBe(true);
    expect(
      doesTaskCompleteRemoveRow(recurring, TODAY, {
        surface: 'workbench',
        scope: 'upcoming',
        hasDoneColumn: true,
      }),
    ).toBe(false);
  });

  it('returns true in Workbench columns scope for open non-recurring tasks when a Done column exists', () => {
    const task = makeTask();
    const recurring = makeTask({ has_recurrence: true });

    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'workbench',
        scope: 'columns',
        hasDoneColumn: true,
      }),
    ).toBe(true);
    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'workbench',
        scope: 'columns',
        hasDoneColumn: false,
      }),
    ).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(recurring, TODAY, {
        surface: 'workbench',
        scope: 'columns',
        hasDoneColumn: true,
      }),
    ).toBe(false);
  });

  it('always returns false for already-completed tasks (Reopen is always in-place)', () => {
    const doneTask = makeTask({ completed_at: '2026-06-15T10:00:00Z' });
    expect(
      doesTaskCompleteRemoveRow(doneTask, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(false);
    expect(doesTaskCompleteRemoveRow(doneTask, TODAY, { surface: 'upcoming' })).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(doneTask, TODAY, {
        surface: 'workbench',
        scope: 'columns',
        hasDoneColumn: true,
      }),
    ).toBe(false);
  });

  it('treats a returned recurring task (return_date <= today) as open again', () => {
    const returned = makeTask({
      completed_at: '2026-06-01T10:00:00Z',
      return_date: TODAY,
      has_recurrence: true,
    });
    expect(
      doesTaskCompleteRemoveRow(returned, TODAY, {
        surface: 'list',
        groupBy: 'due',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(true);
  });
});

describe('isTaskSwipeEnabled', () => {
  it('disables swipes during touch multi-select or for optimistic unsaved task IDs', () => {
    expect(isTaskSwipeEnabled(makeTask(), false)).toBe(true);
    expect(isTaskSwipeEnabled(makeTask(), true)).toBe(false);
    expect(isTaskSwipeEnabled(makeTask({ id: 'optimistic-task-123' }), false)).toBe(false);
  });
});

describe('buildTaskSwipeActions', () => {
  it('builds right Complete (removing when hidden) and left Snooze (inner, accent, in-place) + Trash (outer-edge, danger, removing)', async () => {
    const task = makeTask({ ref: 'T-07', title: 'Ship swipe actions' });
    const onToggleDone = vi.fn().mockResolvedValue(true);
    const onSnoozeTask = vi.fn();
    const onDeleteTask = vi.fn().mockResolvedValue(false);

    const { rightActions, leftActions } = buildTaskSwipeActions({
      task,
      today: TODAY,
      surface: { surface: 'list', groupBy: 'column', doneOpen: false, hasDoneColumn: true },
      testIdPrefix: 'tasks',
      onToggleDone,
      onSnoozeTask,
      onDeleteTask,
    });

    expect(rightActions).toHaveLength(1);
    expect(rightActions[0]).toMatchObject({
      key: 'complete',
      label: 'Complete',
      tone: 'accent',
      kind: 'removing',
      ariaLabel: 'Complete Ship swipe actions',
      testID: 'tasks-swipe-complete-T-07',
    });
    await expect(rightActions[0]!.onPress()).resolves.toBe(true);
    expect(onToggleDone).toHaveBeenCalledWith(task, true);

    expect(leftActions).toHaveLength(2);
    expect(leftActions[0]).toMatchObject({
      key: 'snooze',
      label: 'Snooze',
      tone: 'accent',
      kind: 'in-place',
      ariaLabel: 'Snooze Ship swipe actions',
      testID: 'tasks-swipe-snooze-T-07',
    });
    leftActions[0]!.onPress();
    expect(onSnoozeTask).toHaveBeenCalledWith(task);

    expect(leftActions[1]).toMatchObject({
      key: 'trash',
      label: 'Trash',
      tone: 'danger',
      kind: 'removing',
      ariaLabel: 'Move Ship swipe actions to Trash',
      testID: 'tasks-swipe-trash-T-07',
    });
    await expect(leftActions[1]!.onPress()).resolves.toBe(false);
    expect(onDeleteTask).toHaveBeenCalledWith(task);
  });

  it('builds Reopen (in-place) for completed tasks and respects Workbench testID prefix', () => {
    const doneTask = makeTask({
      ref: 'T-09',
      title: 'Already finished',
      completed_at: '2026-06-15T11:00:00Z',
    });
    const onToggleDone = vi.fn();

    const { rightActions } = buildTaskSwipeActions({
      task: doneTask,
      today: TODAY,
      surface: { surface: 'workbench', scope: 'today', hasDoneColumn: true },
      testIdPrefix: 'workbench',
      onToggleDone,
    });

    expect(rightActions[0]).toMatchObject({
      key: 'complete',
      label: 'Reopen',
      tone: 'accent',
      kind: 'in-place',
      ariaLabel: 'Reopen Already finished',
      testID: 'workbench-swipe-complete-T-09',
    });
    rightActions[0]!.onPress();
    expect(onToggleDone).toHaveBeenCalledWith(doneTask, false);
  });

  it('builds stable reset keys that change when scope or completion state changes', () => {
    const task = makeTask({ id: 'task-42' });
    expect(taskSwipeResetKey('list:column:0', task, false)).toBe('list:column:0:task-42:0');
    expect(taskSwipeResetKey('list:column:0', task, true)).toBe('list:column:0:task-42:1');
  });
});
