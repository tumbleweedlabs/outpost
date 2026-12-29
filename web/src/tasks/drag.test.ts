import { describe, expect, it } from 'vitest';
import type { Task, TaskColumn } from './api/types';
import {
  canNestTask,
  computeHorizontalColumnMove,
  computeVerticalReorder,
  dropLines,
  dropPointFromRects,
  isInNestZone,
  isNoOpDrop,
  isPointerInsideRect,
  NEST_HOLD_MS,
  optimisticallyMoveTask,
  resolveColumnReorder,
  resolveMoveNeighbor,
  sameDrop,
  type DropSpot,
} from './drag';
import { resolveTaskReorderCommand, type TaskKeyEventLike } from './keys';
import { buildListGroups, loadListPrefs, saveListPrefs, sortListTasks } from './list-view';

function makeTask(id: string, ref: string, columnID: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    task_number: Number(ref.slice(2)),
    ref,
    column_id: columnID,
    position: 'a0',
    title: `Task ${ref}`,
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: `"${id}:1"`,
    created_at: '2026-12-06T12:00:00Z',
    updated_at: '2026-12-06T12:00:00Z',
    ...overrides,
  };
}

function makeColumn(id: string, name: string, role?: TaskColumn['role']): TaskColumn {
  return {
    id,
    name,
    ...(role ? { role } : {}),
    position: 'a0',
    task_count: 0,
    etag: `"${id}:1"`,
    created_at: '2026-12-06T12:00:00Z',
    updated_at: '2026-12-06T12:00:00Z',
  };
}

function keyEvent(overrides: Partial<TaskKeyEventLike> = {}): TaskKeyEventLike {
  return {
    key: 'ArrowDown',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
    defaultPrevented: false,
    isBlockedTarget: false,
    isInteractiveTarget: false,
    ...overrides,
  };
}

describe('Board & List pointer-height drop geometry (Stories 23, 26)', () => {
  const rects = [
    { id: 'tsk_1', top: 100, height: 60 }, // midpoint 130
    { id: 'tsk_2', top: 170, height: 60 }, // midpoint 200
    { id: 'tsk_3', top: 240, height: 60 }, // midpoint 270
  ];

  it('picks the first non-dragged item whose vertical midpoint is below pointerY, or null at the end', () => {
    expect(dropPointFromRects(rects, 90, 'tsk_x')).toBe('tsk_1');
    expect(dropPointFromRects(rects, 129, 'tsk_x')).toBe('tsk_1');
    // Gap between tsk_1 (ends 160) and tsk_2 (starts 170): still stably resolves to before tsk_2
    expect(dropPointFromRects(rects, 165, 'tsk_x')).toBe('tsk_2');
    expect(dropPointFromRects(rects, 199, 'tsk_x')).toBe('tsk_2');
    expect(dropPointFromRects(rects, 200, 'tsk_x')).toBe('tsk_3');
    expect(dropPointFromRects(rects, 270, 'tsk_x')).toBeNull();
    expect(dropPointFromRects(rects, 500, 'tsk_x')).toBeNull();
  });

  it('skips the dragged item so passing over its own slot never flickers', () => {
    // Dragging tsk_2: passing over tsk_2 (y=180..220) stays before tsk_3 (which is its own slot!)
    expect(dropPointFromRects(rects, 140, 'tsk_2')).toBe('tsk_3');
    expect(dropPointFromRects(rects, 200, 'tsk_2')).toBe('tsk_3');
    expect(dropPointFromRects(rects, 269, 'tsk_2')).toBe('tsk_3');
    expect(dropPointFromRects(rects, 271, 'tsk_2')).toBeNull();
  });

  it('suppresses no-op drops that leave a task in its current spot', () => {
    const items = [
      makeTask('tsk_1', 'T-01', 'col_inbox'),
      makeTask('tsk_2', 'T-02', 'col_inbox'),
      makeTask('tsk_3', 'T-03', 'col_inbox'),
    ];
    // tsk_1 before tsk_2 is a no-op
    expect(isNoOpDrop(items, { group: 'col_inbox', before: 'tsk_2' }, 'col_inbox', 'tsk_1')).toBe(
      true,
    );
    expect(dropLines(items, { group: 'col_inbox', before: 'tsk_2' }, 'col_inbox', 'tsk_1')).toEqual(
      {
        lines: new Map(),
        end: false,
      },
    );
    // tsk_3 at end (before: null) is a no-op
    expect(isNoOpDrop(items, { group: 'col_inbox', before: null }, 'col_inbox', 'tsk_3')).toBe(
      true,
    );
    expect(dropLines(items, { group: 'col_inbox', before: null }, 'col_inbox', 'tsk_3')).toEqual({
      lines: new Map(),
      end: false,
    });
    // tsk_1 before tsk_3 is a real move -> line before tsk_3
    const beforeT3 = dropLines(
      items,
      { group: 'col_inbox', before: 'tsk_3' },
      'col_inbox',
      'tsk_1',
    );
    expect(beforeT3.end).toBe(false);
    expect(beforeT3.lines.get('tsk_3')).toBe('before');
    // tsk_1 at end -> line after tsk_3
    const afterT3 = dropLines(items, { group: 'col_inbox', before: null }, 'col_inbox', 'tsk_1');
    expect(afterT3.end).toBe(false);
    expect(afterT3.lines.get('tsk_3')).toBe('after');
  });

  it('marks end=true for empty target groups or groups containing only another column task', () => {
    const empty = dropLines([], { group: 'col_todo', before: null }, 'col_todo', 'tsk_1');
    expect(empty.end).toBe(true);
    expect(empty.lines.size).toBe(0);

    // Different group gets no lines
    const otherGroup = dropLines([], { group: 'col_inbox', before: null }, 'col_todo', 'tsk_1');
    expect(otherGroup.end).toBe(false);
    expect(otherGroup.lines.size).toBe(0);
  });

  it('resolves exact API move neighbor (before_id or after_id) including cross-column end drops', () => {
    const items = [makeTask('tsk_1', 'T-01', 'col_todo'), makeTask('tsk_2', 'T-02', 'col_todo')];
    expect(resolveMoveNeighbor(items, 'tsk_1', 'tsk_9')).toEqual({ before_id: 'tsk_1' });
    // Dropping at the end of a non-empty column passes after_id of last non-dragged item
    // so the backend does not place a cross-column move at the top.
    expect(resolveMoveNeighbor(items, null, 'tsk_9')).toEqual({ after_id: 'tsk_2' });
    expect(resolveMoveNeighbor(items, null, 'tsk_2')).toEqual({ after_id: 'tsk_1' });
    expect(resolveMoveNeighbor([], null, 'tsk_9')).toEqual({});
  });

  it('compares DropSpot equality accurately', () => {
    const a: DropSpot = { group: 'col_1', before: 'tsk_2' };
    expect(sameDrop(a, { group: 'col_1', before: 'tsk_2' })).toBe(true);
    expect(sameDrop(a, { group: 'col_1', before: null })).toBe(false);
    expect(sameDrop(null, null)).toBe(true);
    expect(sameDrop(a, null)).toBe(false);
  });
});

describe('Half-second nest zone & eligibility (Story 24)', () => {
  it('detects the middle 50% of a card (25%..75%) as the nest zone', () => {
    expect(NEST_HOLD_MS).toBe(500);
    const box = { top: 100, height: 100 };
    expect(isInNestZone(120, box)).toBe(false);
    expect(isInNestZone(125, box)).toBe(false);
    expect(isInNestZone(126, box)).toBe(true);
    expect(isInNestZone(150, box)).toBe(true);
    expect(isInNestZone(174, box)).toBe(true);
    expect(isInNestZone(175, box)).toBe(false);
    expect(isInNestZone(190, box)).toBe(false);
    expect(isInNestZone(100, { top: 100, height: 0 })).toBe(false);
  });

  it('enforces max depth 1 and rejects self-nesting, subtasks, and recurring tasks', () => {
    const target = makeTask('tsk_2', 'T-02', 'col_inbox');
    const subtaskTarget = makeTask('tsk_3', 'T-03', 'col_inbox', { parent_id: 'tsk_2' });
    expect(canNestTask({ kind: 'task-card', taskID: 'tsk_1', hasRecurrence: false }, target)).toBe(
      true,
    );
    expect(canNestTask({ kind: 'task-card', taskID: 'tsk_2', hasRecurrence: false }, target)).toBe(
      false,
    );
    expect(canNestTask({ kind: 'task-card', taskID: 'tsk_1', hasRecurrence: true }, target)).toBe(
      false,
    );
    expect(
      canNestTask({ kind: 'task-card', taskID: 'tsk_1', hasRecurrence: false }, subtaskTarget),
    ).toBe(false);
    expect(
      canNestTask({ kind: 'task-subtask', taskID: 'tsk_4', hasRecurrence: false }, target),
    ).toBe(false);
  });
});

describe('Column header drag reorder (Story 10)', () => {
  const cols = [
    makeColumn('col_inbox', 'Inbox', 'inbox'),
    makeColumn('col_todo', 'To Do'),
    makeColumn('col_prog', 'In Progress'),
    makeColumn('col_done', 'Done', 'done'),
  ];

  it('suppresses no-op column drops and resolves before_id / after_id otherwise', () => {
    // Dropping on self is a no-op
    expect(resolveColumnReorder(cols, 'col_todo', 'col_todo', 'left')).toBeNull();
    // Dropping col_inbox on left of col_todo is already its current spot -> no-op
    expect(resolveColumnReorder(cols, 'col_inbox', 'col_todo', 'left')).toBeNull();
    // Dropping col_prog on right of col_todo is already its current spot -> no-op
    expect(resolveColumnReorder(cols, 'col_prog', 'col_todo', 'right')).toBeNull();
    // Dropping col_prog on left of col_todo -> before_id: col_todo
    expect(resolveColumnReorder(cols, 'col_prog', 'col_todo', 'left')).toEqual({
      before_id: 'col_todo',
    });
    // Dropping col_inbox on right of col_prog -> after_id: col_prog
    expect(resolveColumnReorder(cols, 'col_inbox', 'col_prog', 'right')).toEqual({
      after_id: 'col_prog',
    });
  });
});

describe('Keyboard Shift+Arrow reordering & moving (Story 27)', () => {
  const cols = [
    makeColumn('col_inbox', 'Inbox', 'inbox'),
    makeColumn('col_todo', 'To Do'),
    makeColumn('col_done', 'Done', 'done'),
  ];
  const t1 = makeTask('tsk_1', 'T-01', 'col_inbox');
  const t2 = makeTask('tsk_2', 'T-02', 'col_inbox');
  const t3 = makeTask('tsk_3', 'T-03', 'col_inbox');

  it('computes vertical reorder neighbor within a column and clamps at boundaries', () => {
    expect(computeVerticalReorder([t1, t2, t3], 'tsk_1', 'up')).toBeNull();
    expect(computeVerticalReorder([t1, t2, t3], 'tsk_2', 'up')).toEqual({
      before_id: 'tsk_1',
      newIndex: 0,
      total: 3,
    });
    expect(computeVerticalReorder([t1, t2, t3], 'tsk_2', 'down')).toEqual({
      after_id: 'tsk_3',
      newIndex: 2,
      total: 3,
    });
    expect(computeVerticalReorder([t1, t2, t3], 'tsk_3', 'down')).toBeNull();
  });

  it('computes adjacent column for horizontal Shift+Left/Right', () => {
    expect(computeHorizontalColumnMove(cols, 'col_inbox', 'left')).toBeNull();
    expect(computeHorizontalColumnMove(cols, 'col_inbox', 'right')?.id).toBe('col_todo');
    expect(computeHorizontalColumnMove(cols, 'col_todo', 'right')?.id).toBe('col_done');
    expect(computeHorizontalColumnMove(cols, 'col_done', 'right')).toBeNull();
    expect(computeHorizontalColumnMove(cols, 'col_done', 'left')?.id).toBe('col_todo');
  });

  it('maps Shift+Arrow events to reorder commands and ignores non-Shift or blocked targets', () => {
    const opts = { canReorderVertical: true, canMoveColumn: true, hasActiveTask: true };
    expect(resolveTaskReorderCommand(keyEvent({ key: 'ArrowUp' }), opts)).toEqual({
      type: 'reorder-vertical',
      direction: 'up',
    });
    expect(resolveTaskReorderCommand(keyEvent({ key: 'ArrowDown' }), opts)).toEqual({
      type: 'reorder-vertical',
      direction: 'down',
    });
    expect(resolveTaskReorderCommand(keyEvent({ key: 'ArrowLeft' }), opts)).toEqual({
      type: 'move-column',
      direction: 'left',
    });
    expect(resolveTaskReorderCommand(keyEvent({ key: 'ArrowRight' }), opts)).toEqual({
      type: 'move-column',
      direction: 'right',
    });
    expect(
      resolveTaskReorderCommand(keyEvent({ key: 'ArrowRight', shiftKey: false }), opts),
    ).toBeNull();
    expect(
      resolveTaskReorderCommand(keyEvent({ key: 'ArrowUp', isBlockedTarget: true }), opts),
    ).toBeNull();
    expect(
      resolveTaskReorderCommand(keyEvent({ key: 'ArrowUp' }), { ...opts, hasActiveTask: false }),
    ).toBeNull();
    expect(
      resolveTaskReorderCommand(keyEvent({ key: 'ArrowLeft' }), { ...opts, canMoveColumn: false }),
    ).toBeNull();
  });
});

describe('List view grouping, sorting, and remembered preferences (Story 30)', () => {
  const today = '2026-12-06';
  const cols = [
    makeColumn('col_inbox', 'Inbox', 'inbox'),
    makeColumn('col_todo', 'To Do'),
    makeColumn('col_done', 'Done', 'done'),
  ];
  const tOverdue = makeTask('tsk_1', 'T-01', 'col_inbox', {
    due_date: '2026-12-05',
    priority: 'low',
    tags: ['work/api'],
    created_at: '2026-12-01T10:00:00Z',
  });
  const tTodayHigh = makeTask('tsk_2', 'T-02', 'col_todo', {
    due_date: '2026-12-06',
    due_time: '09:00',
    priority: 'high',
    tags: ['home'],
    created_at: '2026-12-05T10:00:00Z',
  });
  const tTomorrowMed = makeTask('tsk_3', 'T-03', 'col_todo', {
    due_date: '2026-12-07',
    priority: 'medium',
    created_at: '2026-12-06T10:00:00Z',
  });
  const tLaterNoPrio = makeTask('tsk_4', 'T-04', 'col_inbox', {
    due_date: '2026-12-20',
    priority: 'none',
    tags: ['alpha', 'zebra'],
    created_at: '2026-12-03T10:00:00Z',
  });
  const tDone = makeTask('tsk_5', 'T-05', 'col_done', {
    completed_at: '2026-12-06T11:00:00Z',
    priority: 'high',
    due_date: '2026-12-06',
    created_at: '2026-12-02T10:00:00Z',
  });
  const tSubtask = makeTask('tsk_6', 'T-06', 'col_inbox', { parent_id: 'tsk_1' });
  const all = [tOverdue, tTodayHigh, tTomorrowMed, tLaterNoPrio, tDone, tSubtask];

  it('sorts tasks by manual, due, priority, and newest', () => {
    const open = [tLaterNoPrio, tTomorrowMed, tOverdue, tTodayHigh];
    expect(sortListTasks(open, 'manual').map((t) => t.id)).toEqual([
      'tsk_4',
      'tsk_3',
      'tsk_1',
      'tsk_2',
    ]);
    expect(sortListTasks(open, 'due').map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
      'tsk_3',
      'tsk_4',
    ]);
    expect(sortListTasks(open, 'priority').map((t) => t.id)).toEqual([
      'tsk_2',
      'tsk_3',
      'tsk_1',
      'tsk_4',
    ]);
    expect(sortListTasks(open, 'newest').map((t) => t.id)).toEqual([
      'tsk_3',
      'tsk_2',
      'tsk_4',
      'tsk_1',
    ]);
  });

  it('groups by column in Board order with Done marked collapsible', () => {
    const groups = buildListGroups(all, cols, { groupBy: 'column', sortBy: 'manual', today });
    expect(
      groups.map((g) => ({
        key: g.key,
        label: g.label,
        collapsible: Boolean(g.collapsible),
        ids: g.tasks.map((t) => t.id),
      })),
    ).toEqual([
      { key: 'col_inbox', label: 'Inbox', collapsible: false, ids: ['tsk_1', 'tsk_4'] },
      { key: 'col_todo', label: 'To Do', collapsible: false, ids: ['tsk_2', 'tsk_3'] },
      { key: 'col_done', label: 'Done', collapsible: true, ids: ['tsk_5'] },
    ]);
  });

  it('groups by due date with Overdue tone and collapsible Done', () => {
    const groups = buildListGroups(all, cols, { groupBy: 'due', sortBy: 'manual', today });
    expect(
      groups.map((g) => ({
        key: g.key,
        label: g.label,
        tone: g.tone,
        ids: g.tasks.map((t) => t.id),
      })),
    ).toEqual([
      { key: 'due:overdue', label: 'Overdue', tone: 'overdue', ids: ['tsk_1'] },
      { key: 'due:today', label: 'Today', tone: undefined, ids: ['tsk_2'] },
      { key: 'due:tomorrow', label: 'Tomorrow', tone: undefined, ids: ['tsk_3'] },
      { key: 'due:later', label: 'Later', tone: undefined, ids: ['tsk_4'] },
      { key: 'done', label: 'Done', tone: undefined, ids: ['tsk_5'] },
    ]);
  });

  it('groups by priority and by tag without duplicating multi-tag tasks', () => {
    const byPrio = buildListGroups(all, cols, { groupBy: 'priority', sortBy: 'manual', today });
    expect(byPrio.map((g) => [g.label, g.tasks.map((t) => t.id)])).toEqual([
      ['High', ['tsk_2']],
      ['Medium', ['tsk_3']],
      ['Low', ['tsk_1']],
      ['No priority', ['tsk_4']],
      ['Done', ['tsk_5']],
    ]);

    const byTag = buildListGroups(all, cols, { groupBy: 'tag', sortBy: 'manual', today });
    expect(byTag.map((g) => [g.label, g.tasks.map((t) => t.id)])).toEqual([
      ['#alpha', ['tsk_4']],
      ['#home', ['tsk_2']],
      ['#work/api', ['tsk_1']],
      ['Untagged', ['tsk_3']],
      ['Done', ['tsk_5']],
    ]);
  });

  it('renders a single unheaded flat group for groupBy=none', () => {
    const flat = buildListGroups(all, cols, { groupBy: 'none', sortBy: 'priority', today });
    expect(flat).toHaveLength(1);
    expect(flat[0]!.hideHeading).toBe(true);
    expect(flat[0]!.tasks.map((t) => t.id)).toEqual(['tsk_2', 'tsk_5', 'tsk_3', 'tsk_1', 'tsk_4']);
  });

  it('remembers groupBy and sortBy in storage and rejects invalid stored values', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(loadListPrefs('usr_1', fakeStorage)).toEqual({ groupBy: 'column', sortBy: 'manual' });
    saveListPrefs('usr_1', { groupBy: 'priority', sortBy: 'due' }, fakeStorage);
    expect(loadListPrefs('usr_1', fakeStorage)).toEqual({ groupBy: 'priority', sortBy: 'due' });
    store.set(
      'outpost.tasks.listPrefs:usr_1',
      JSON.stringify({ groupBy: 'bogus', sortBy: 'newest' }),
    );
    expect(loadListPrefs('usr_1', fakeStorage)).toEqual({ groupBy: 'column', sortBy: 'newest' });
  });
});

describe('Optimistic cache moves and parent-card Subtask guard', () => {
  const inbox = makeColumn('col_inbox', 'Inbox', 'inbox');
  const todo = makeColumn('col_todo', 'To Do');
  const done = makeColumn('col_done', 'Done', 'done');
  const t1 = makeTask('tsk_1', 'T-01', 'col_inbox');
  const t2 = makeTask('tsk_2', 'T-02', 'col_inbox');
  const t3 = makeTask('tsk_3', 'T-03', 'col_todo');

  it('reorders within a column and updates column/completion on cross-column move', () => {
    const reordered = optimisticallyMoveTask([t1, t2, t3], 'tsk_1', inbox, { after_id: 'tsk_2' });
    expect(reordered.map((t) => t.id)).toEqual(['tsk_2', 'tsk_1', 'tsk_3']);

    const movedToDone = optimisticallyMoveTask([t1, t2, t3], 'tsk_1', done, {});
    const doneTask = movedToDone.find((t) => t.id === 'tsk_1')!;
    expect(doneTask.column_id).toBe('col_done');
    expect(doneTask.completed_at).toBeTruthy();
    expect(doneTask.previous_column_id).toBe('col_inbox');

    const movedBack = optimisticallyMoveTask(movedToDone, 'tsk_1', todo, { before_id: 'tsk_3' });
    const backTask = movedBack.find((t) => t.id === 'tsk_1')!;
    expect(backTask.column_id).toBe('col_todo');
    expect(backTask.completed_at).toBeUndefined();
    expect(movedBack.filter((t) => t.column_id === 'col_todo').map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_3',
    ]);
  });

  it('detects whether a pointer is still inside a parent card rect', () => {
    const rect = { left: 100, right: 300, top: 200, bottom: 320 };
    expect(isPointerInsideRect(200, 260, rect)).toBe(true);
    expect(isPointerInsideRect(100, 200, rect)).toBe(true);
    expect(isPointerInsideRect(99, 260, rect)).toBe(false);
    expect(isPointerInsideRect(200, 321, rect)).toBe(false);
  });
});
