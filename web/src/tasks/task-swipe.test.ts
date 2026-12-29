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
  it('returns true in List view when completing moves a task (including recurring) into a collapsed Done column', () => {
    const task = makeTask();
    const recurring = makeTask({ has_recurrence: true });
    expect(
      doesTaskCompleteRemoveRow(task, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(true);
    expect(
      doesTaskCompleteRemoveRow(recurring, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(true);
  });

  it('returns false in List view when Done is expanded, groupBy is none, or no Done column exists', () => {
    const task = makeTask();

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

  it('returns true in Upcoming view and Workbench upcoming scope for open non-repeating tasks, false for recurring or repeating-follow tasks', () => {
    const future = makeTask({ start_date: '2026-06-20' });
    const recurring = makeTask({ start_date: '2026-06-20', has_recurrence: true });
    const repeatingEvent = makeTask({
      start_date: '2026-06-20',
      follow: {
        kind: 'event',
        event_id: 'evt-1',
        target_title: 'Standup',
        repeating: true,
        show_days_before: 1,
      },
    });
    const birthday = makeTask({
      start_date: '2026-06-20',
      follow: { kind: 'birthday', contact_id: 'c-1', target_title: 'Alex', show_days_before: 3 },
    });
    const oneOffEvent = makeTask({
      start_date: '2026-06-20',
      follow: {
        kind: 'event',
        event_id: 'evt-2',
        target_title: 'Launch',
        repeating: false,
        show_days_before: 1,
      },
    });

    expect(doesTaskCompleteRemoveRow(future, TODAY, { surface: 'upcoming' })).toBe(true);
    expect(doesTaskCompleteRemoveRow(oneOffEvent, TODAY, { surface: 'upcoming' })).toBe(true);
    expect(doesTaskCompleteRemoveRow(recurring, TODAY, { surface: 'upcoming' })).toBe(false);
    expect(doesTaskCompleteRemoveRow(repeatingEvent, TODAY, { surface: 'upcoming' })).toBe(false);
    expect(doesTaskCompleteRemoveRow(birthday, TODAY, { surface: 'upcoming' })).toBe(false);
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

  it('returns true in Workbench columns scope for open tasks (including recurring) when a Done column exists', () => {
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
      doesTaskCompleteRemoveRow(recurring, TODAY, {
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
  });

  it('treats Reopen as in-place outside Upcoming, and removing in Upcoming when reopening removes a finished recurring task', () => {
    const doneTask = makeTask({ completed_at: '2026-06-15T10:00:00Z' });
    const doneRecurringInUpcoming = makeTask({
      completed_at: '2026-06-15T10:00:00Z',
      return_date: '2026-06-25',
      has_recurrence: true,
    });
    const doneRecurringWithFutureStart = makeTask({
      completed_at: '2026-06-15T10:00:00Z',
      start_date: '2026-06-20',
      return_date: '2026-06-25',
      has_recurrence: true,
    });

    expect(
      doesTaskCompleteRemoveRow(doneTask, TODAY, {
        surface: 'list',
        groupBy: 'column',
        doneOpen: false,
        hasDoneColumn: true,
      }),
    ).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(doneTask, TODAY, {
        surface: 'workbench',
        scope: 'columns',
        hasDoneColumn: true,
      }),
    ).toBe(false);

    // Reopening a completed recurring task without a future start_date clears return_date and removes it from Upcoming.
    expect(doesTaskCompleteRemoveRow(doneRecurringInUpcoming, TODAY, { surface: 'upcoming' })).toBe(
      true,
    );
    expect(
      doesTaskCompleteRemoveRow(doneRecurringInUpcoming, TODAY, {
        surface: 'workbench',
        scope: 'upcoming',
        hasDoneColumn: true,
      }),
    ).toBe(true);

    // If start_date > today, reopening keeps it in Upcoming.
    expect(
      doesTaskCompleteRemoveRow(doneRecurringWithFutureStart, TODAY, { surface: 'upcoming' }),
    ).toBe(false);
    expect(
      doesTaskCompleteRemoveRow(doneRecurringWithFutureStart, TODAY, {
        surface: 'workbench',
        scope: 'upcoming',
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
  it('disables swipes during multi-select or for optimistic unsaved task IDs', () => {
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
      disabled: false,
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

  it('disables only Complete/Reopen when completeDisabled is true without disabling Snooze or Trash', () => {
    const task = makeTask({ ref: 'T-08', title: 'Toggle in flight' });
    const { rightActions, leftActions } = buildTaskSwipeActions({
      task,
      today: TODAY,
      surface: { surface: 'today' },
      testIdPrefix: 'tasks',
      completeDisabled: true,
      onToggleDone: vi.fn(),
      onSnoozeTask: vi.fn(),
      onDeleteTask: vi.fn(),
    });

    expect(rightActions[0]!.disabled).toBe(true);
    expect(leftActions[0]!.disabled).toBeUndefined();
    expect(leftActions[1]!.disabled).toBeUndefined();
  });

  it('builds Reopen (in-place) for completed tasks in Today and respects Workbench testID prefix', () => {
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

  it('keeps reset keys stable across done-state toggles so in-place swipes spring back smoothly', () => {
    const task = makeTask({ id: 'task-42' });
    expect(taskSwipeResetKey('list:column:0', task)).toBe('list:column:0:task-42');
    expect(taskSwipeResetKey('workbench:today', task)).toBe('workbench:today:task-42');
  });
});
