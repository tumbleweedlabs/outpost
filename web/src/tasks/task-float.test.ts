import { beforeEach, describe, expect, it } from 'vitest';
import { useCompose } from '../mail/compose/store';
import { createShortcutMatcher, shortcutBinding, shortcuts, validateBindings } from '../shortcuts/registry';
import type { Task, TaskColumn } from './api';
import {
  isTasksPath,
  nextToggleOutcome,
  readStoredFloatView,
  resolveFloatSource,
  shouldShowAddedToInboxFlash,
  taskFloatStorageKey,
  useTaskFloatStore,
  writeStoredFloatView,
} from './task-float';

function makeColumn(overrides: Partial<TaskColumn> & { id: string; name: string }): TaskColumn {
  return {
    position: 'a',
    task_count: 0,
    etag: 'etag-1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_1',
    ref: 'T-01',
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a',
    title: 'Sample task',
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: 'etag-1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe('floating Task List state & helpers', () => {
  beforeEach(() => {
    useTaskFloatStore.getState().reset();
    useCompose.getState().reset();
  });

  it('defaults a brand-new User to minimized view in localStorage and scopes by userID', () => {
    const storage = makeMemoryStorage();
    expect(readStoredFloatView('usr_1', storage)).toBe('minimized');

    writeStoredFloatView('usr_1', 'docked', storage);
    expect(readStoredFloatView('usr_1', storage)).toBe('docked');
    expect(readStoredFloatView('usr_2', storage)).toBe('minimized');

    writeStoredFloatView('usr_1', 'expanded', storage);
    expect(readStoredFloatView('usr_1', storage)).toBe('expanded');

    // Corrupt or unknown values fall back safely to minimized.
    storage.setItem(taskFloatStorageKey('usr_1'), 'bogus');
    expect(readStoredFloatView('usr_1', storage)).toBe('minimized');
  });

  it('resolves tasks_float_source against today, upcoming, inbox, and Workspace Columns', () => {
    const columns: TaskColumn[] = [
      makeColumn({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeColumn({ id: 'col_todo', name: 'To Do' }),
      makeColumn({ id: 'col_done', name: 'Done', role: 'done' }),
    ];

    expect(resolveFloatSource(undefined, columns)).toEqual({ value: 'today', kind: 'today' });
    expect(resolveFloatSource('today', columns)).toEqual({ value: 'today', kind: 'today' });
    expect(resolveFloatSource('upcoming', columns)).toEqual({ value: 'upcoming', kind: 'upcoming' });
    expect(resolveFloatSource('inbox', columns)).toEqual({
      value: 'inbox',
      kind: 'column',
      columnID: 'col_inbox',
    });
    // Raw Inbox column ID normalizes cleanly to 'inbox'.
    expect(resolveFloatSource('col_inbox', columns)).toEqual({
      value: 'inbox',
      kind: 'column',
      columnID: 'col_inbox',
    });
    expect(resolveFloatSource('col_todo', columns)).toEqual({
      value: 'col_todo',
      kind: 'column',
      columnID: 'col_todo',
    });
    // Deleted or unknown Column falls back to today.
    expect(resolveFloatSource('col_deleted', columns)).toEqual({ value: 'today', kind: 'today' });
  });

  it('decides when to flash "Added to Inbox · T-XX" after quick-add', () => {
    const today = '2026-12-06';
    const noDue = makeTask({ ref: 'T-42' });
    const dueToday = makeTask({ ref: 'T-43', due_date: '2026-12-06' });
    const overdue = makeTask({ ref: 'T-44', due_date: '2026-12-04' });
    const dueTomorrow = makeTask({ ref: 'T-45', due_date: '2026-12-07' });

    // Viewing Inbox: task lands directly in view, so no flash.
    expect(shouldShowAddedToInboxFlash({ value: 'inbox', kind: 'column', columnID: 'col_inbox' }, noDue, today)).toBe(false);

    // Viewing Today: due today or overdue lands directly in view; no due date or future due date flashes.
    expect(shouldShowAddedToInboxFlash({ value: 'today', kind: 'today' }, dueToday, today)).toBe(false);
    expect(shouldShowAddedToInboxFlash({ value: 'today', kind: 'today' }, overdue, today)).toBe(false);
    expect(shouldShowAddedToInboxFlash({ value: 'today', kind: 'today' }, noDue, today)).toBe(true);
    expect(shouldShowAddedToInboxFlash({ value: 'today', kind: 'today' }, dueTomorrow, today)).toBe(true);

    // Viewing Upcoming or another Column: always flashes since quick-add lands in Inbox.
    expect(shouldShowAddedToInboxFlash({ value: 'upcoming', kind: 'upcoming' }, dueTomorrow, today)).toBe(true);
    expect(shouldShowAddedToInboxFlash({ value: 'col_todo', kind: 'column', columnID: 'col_todo' }, dueToday, today)).toBe(true);
  });

  it('computes header toggle and ] transitions across hidden, minimized, docked, and expanded', () => {
    expect(nextToggleOutcome(false, 'minimized')).toEqual({ nextShown: true, nextView: 'docked', focusQuickAdd: true });
    expect(nextToggleOutcome(false, 'docked')).toEqual({ nextShown: true, nextView: 'docked', focusQuickAdd: true });
    expect(nextToggleOutcome(true, 'minimized')).toEqual({ nextShown: true, nextView: 'docked', focusQuickAdd: true });
    expect(nextToggleOutcome(true, 'docked')).toEqual({ nextShown: false, nextView: 'docked', focusQuickAdd: false });
    expect(nextToggleOutcome(true, 'expanded')).toEqual({ nextShown: false, nextView: 'docked', focusQuickAdd: false });
  });

  it('identifies Tasks Pillar paths cleanly', () => {
    expect(isTasksPath('/tasks')).toBe(true);
    expect(isTasksPath('/tasks/T-12')).toBe(true);
    expect(isTasksPath('/mail')).toBe(false);
    expect(isTasksPath('/settings/tasks')).toBe(false);
  });

  it('enforces mutual exclusion on expanded state with the Mail composer', async () => {
    const storage = makeMemoryStorage();
    useTaskFloatStore.getState().hydrateUser('usr_1', storage);
    useTaskFloatStore.getState().setView('expanded', 'usr_1', storage);
    expect(useTaskFloatStore.getState().view).toBe('expanded');

    // Expanding Mail composer steps an expanded Task List back to docked.
    await useCompose.getState().open({});
    useCompose.getState().setView('expanded');
    expect(useCompose.getState().view).toBe('expanded');
    expect(useTaskFloatStore.getState().view).toBe('docked');

    // Expanding Task List minimizes an open Mail composer (docked or expanded) so it never covers the expanded sheet.
    useTaskFloatStore.getState().expand('usr_1', storage);
    expect(useTaskFloatStore.getState().view).toBe('expanded');
    expect(useCompose.getState().view).toBe('minimized');
  });

  it('registers ] as the customizable Shell shortcut for Toggle Task List', () => {
    expect(shortcutBinding('shell.toggleTaskList', shortcuts)).toBe(']');
    expect(createShortcutMatcher(shortcuts, 'Email').press(']', 0)).toEqual({
      action: 'shell.toggleTaskList',
    });
    // Conflicts with another Shell shortcut when remapped onto '['.
    expect(validateBindings({ 'shell.toggleTaskList': '[' })['shell.toggleTaskList']).toMatch(/conflicts/i);
  });
});
