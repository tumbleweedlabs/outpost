import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { useCompose } from '../mail/compose/store';
import { createShortcutMatcher, shortcutBinding, shortcuts, validateBindings } from '../shortcuts/registry';
import type { Task, TaskColumn } from './api/types';
import {
  isPopoutChannelMessage,
  isTasksPath,
  nextToggleOutcome,
  openTaskDialog,
  readStoredFloatView,
  resolveFloatSource,
  shouldMountTaskFloatSurface,
  shouldShowAddedToInboxFlash,
  taskFloatStorageKey,
  toSerializablePrefill,
  useTaskFloatStore,
  writeStoredFloatView,
  type TaskFloatMountTriggers,
} from './task-float-store';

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

  it('registers ctrl+] as the customizable Shell shortcut for Toggle Workbench', () => {
    expect(shortcutBinding('shell.toggleWorkbench', shortcuts)).toBe('ctrl+]');
    expect(createShortcutMatcher(shortcuts, 'Email').press('ctrl+]', 0)).toEqual({
      action: 'shell.toggleWorkbench',
    });
    // Conflicts with another Shell shortcut when remapped onto 'ctrl+['.
    expect(validateBindings({ 'shell.toggleWorkbench': 'ctrl+[' })['shell.toggleWorkbench']).toMatch(/conflicts/i);
  });

  it('activates lazy TaskFloatSurface mount on each of the mount triggers and stays lazy while minimized', () => {
    const idle: TaskFloatMountTriggers = {
      inTasks: false,
      isPhone: false,
      shown: true,
      popoutOpen: false,
      view: 'minimized',
      openTaskRef: null,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      broadcastTriggered: false,
      addToTaskPickerOpen: false,
    };

    expect(shouldMountTaskFloatSurface(idle)).toBe(false);
    // Stored docked/expanded view does not mount surface when hidden, on phone, or inside /tasks.
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'docked', shown: false })).toBe(false);
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'docked', isPhone: true })).toBe(false);
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'expanded', inTasks: true })).toBe(false);
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'docked', popoutOpen: true })).toBe(false);

    // Trigger 1: docked or expanded mode when visible on desktop outside /tasks.
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'docked' })).toBe(true);
    expect(shouldMountTaskFloatSurface({ ...idle, view: 'expanded' })).toBe(true);

    // Trigger 2: openTaskRef (linked task clicked from another Pillar, desktop or phone).
    expect(shouldMountTaskFloatSurface({ ...idle, openTaskRef: 'T-12' })).toBe(true);
    expect(shouldMountTaskFloatSurface({ ...idle, isPhone: true, openTaskRef: 'T-12' })).toBe(true);

    // Trigger 3: quickAddRequest (+ New -> New task or Add to Tasks).
    expect(shouldMountTaskFloatSurface({ ...idle, quickAddRequest: { id: 1, seed: 'Call plumber' } })).toBe(true);

    // Trigger 4: phoneQuickAddOpen.
    expect(shouldMountTaskFloatSurface({ ...idle, isPhone: true, phoneQuickAddOpen: true })).toBe(true);

    // Trigger 5: incoming BroadcastChannel pop-out window message.
    expect(shouldMountTaskFloatSurface({ ...idle, broadcastTriggered: true })).toBe(true);

    // Existing-task picker ("Add to a task…") also mounts the surface host.
    expect(shouldMountTaskFloatSurface({ ...idle, addToTaskPickerOpen: true })).toBe(true);
  });

  it('distinguishes pop-out window BroadcastChannel messages from tab pings and pref notices', () => {
    expect(isPopoutChannelMessage('popout-opened')).toBe(true);
    expect(isPopoutChannelMessage('popout-pong')).toBe(true);
    expect(isPopoutChannelMessage('popout-closed')).toBe(true);
    expect(isPopoutChannelMessage('focus-quick-add')).toBe(false);
    expect(isPopoutChannelMessage('popout-ping')).toBe(false);
    expect(isPopoutChannelMessage('prefs-updated')).toBe(false);
  });

  it('strips non-serializable extraChip render callbacks in toSerializablePrefill', () => {
    const serialized = toSerializablePrefill({
      title: 'Follow up',
      dueDate: '2026-12-10',
      links: [{ kind: 'event', targetID: 'evt_1', title: 'Design review' }],
      extraChips: [
        { id: 'shows', label: 'Shows 2 days before', removable: true },
        { id: 'custom', label: 'Custom', render: () => null },
      ],
    });
    expect(serialized).toEqual({
      title: 'Follow up',
      dueDate: '2026-12-10',
      links: [{ kind: 'event', targetID: 'evt_1', title: 'Design review' }],
      extraChips: [{ id: 'shows', label: 'Shows 2 days before', removable: true }],
    });
    expect(toSerializablePrefill(null)).toBeUndefined();
  });

  it('preserves pre-hydration openTaskRef on initial mount and clears ephemeral state on user switch', () => {
    const storage = makeMemoryStorage();
    openTaskDialog('T-09');
    useTaskFloatStore.getState().hydrateUser('usr_1', storage);
    expect(useTaskFloatStore.getState().openTaskRef).toBe('T-09');

    useTaskFloatStore.getState().hydrateUser('usr_2', storage);
    expect(useTaskFloatStore.getState().userID).toBe('usr_2');
    expect(useTaskFloatStore.getState().openTaskRef).toBeNull();
    expect(useTaskFloatStore.getState().broadcastTriggered).toBe(false);
  });

  it('keeps Workspace shell and task-float stub free of task-float.tsx, quick-add.tsx, task-dialog.tsx, and tasks.css', () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const resolveLocal = (fromFile: string, specifier: string): string | null => {
      if (!specifier.startsWith('.')) return null;
      const base = resolve(dirname(fromFile), specifier);
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.css`,
        resolve(base, 'index.ts'),
        resolve(base, 'index.tsx'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      }
      return null;
    };

    const staticRuntimeSpecifiers = (filePath: string): string[] => {
      const source = readFileSync(filePath, 'utf8');
      const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
      const out: string[] = [];
      for (const stmt of ast.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          if (stmt.importClause?.isTypeOnly) continue;
          out.push(stmt.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          if (stmt.isTypeOnly) continue;
          out.push(stmt.moduleSpecifier.text);
        }
      }
      return out;
    };

    const collectTransitiveRuntimeImports = (entryRelative: string): string[] => {
      const seen = new Set<string>();
      const queue = [resolve(srcRoot, entryRelative)];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (seen.has(current)) continue;
        seen.add(current);
        if (current.endsWith('.css')) continue;
        for (const spec of staticRuntimeSpecifiers(current)) {
          const target = resolveLocal(current, spec);
          if (target && !seen.has(target)) queue.push(target);
        }
      }
      return [...seen].map((file) => relative(srcRoot, file).replaceAll('\\', '/')).sort();
    };

    const shellEntries = [
      'tasks/task-float-store.ts',
      'tasks/task-float-bar.tsx',
      'shell/workspace.tsx',
      'shell/workspace-header.tsx',
      'shell/use-create-actions.ts',
    ];
    const forbidden = [
      /^tasks\/task-float\.tsx$/,
      /^tasks\/float\//,
      /^tasks\/quick-add\.tsx$/,
      /^tasks\/quick-add\//,
      /^tasks\/task-dialog\.tsx$/,
      /^tasks\/tasks\.css$/,
    ];

    for (const entry of shellEntries) {
      const imports = collectTransitiveRuntimeImports(entry);
      const violations = imports.filter((file) => forbidden.some((pattern) => pattern.test(file)));
      expect(violations, `${entry} transitively imports forbidden Tasks modules`).toEqual([]);
    }
  });
});
