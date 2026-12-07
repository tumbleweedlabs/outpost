import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { shouldCloseWorkbenchOnEscape } from './workbench-drawer';
import {
  clampWorkbenchWidth,
  effectiveWorkbenchTab,
  isTasksPath,
  openTaskDialog,
  readStoredWorkbenchWidth,
  requestToggleWorkbench,
  requestWorkbenchQuickAdd,
  setAddToTaskPickerOpen,
  shouldMountWorkbenchDrawer,
  useWorkbenchStore,
  WORKBENCH_DEFAULT_WIDTH,
  WORKBENCH_MAX_WIDTH,
  WORKBENCH_MIN_WIDTH,
  workbenchWidthBounds,
  workbenchWidthStorageKey,
  writeStoredWorkbenchWidth,
  type WorkbenchMountTriggers,
} from './workbench-store';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('workbench store & helpers', () => {
  beforeEach(() => {
    useWorkbenchStore.getState().reset();
  });

  it('clamps width to [300, min(560, 50vw)] and persists per user in localStorage', () => {
    expect(workbenchWidthBounds(1440)).toEqual({ min: WORKBENCH_MIN_WIDTH, max: WORKBENCH_MAX_WIDTH });
    expect(workbenchWidthBounds(1000)).toEqual({ min: 300, max: 500 });
    expect(workbenchWidthBounds(768)).toEqual({ min: 300, max: 384 });
    // Narrow fallback never lets max drop below min.
    expect(workbenchWidthBounds(500)).toEqual({ min: 300, max: 300 });

    expect(clampWorkbenchWidth(200, 1440)).toBe(300);
    expect(clampWorkbenchWidth(420, 1440)).toBe(420);
    expect(clampWorkbenchWidth(700, 1440)).toBe(560);
    expect(clampWorkbenchWidth(500, 900)).toBe(450);
    expect(clampWorkbenchWidth(Number.NaN, 1440)).toBe(WORKBENCH_DEFAULT_WIDTH);

    const storage = makeMemoryStorage();
    expect(workbenchWidthStorageKey('usr_alice')).toBe('outpost:workbench-width:usr_alice');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    writeStoredWorkbenchWidth('usr_alice', 444, storage);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBe('444');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(444);
    expect(readStoredWorkbenchWidth('usr_bob', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    // Persisted values outside bounds are clamped on read.
    storage.setItem('outpost:workbench-width:usr_alice', '900');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_MAX_WIDTH);
    storage.setItem('outpost:workbench-width:usr_alice', '100');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_MIN_WIDTH);
    storage.setItem('outpost:workbench-width:usr_alice', 'not-a-number');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    // Store hydrate, live setWidth, persist, resetWidth, and user switch.
    storage.setItem('outpost:workbench-width:usr_alice', '460');
    storage.setItem('outpost:workbench-width:usr_bob', '330');
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage);
    expect(useWorkbenchStore.getState().width).toBe(460);

    useWorkbenchStore.getState().setWidth(510, { persist: true, viewportWidth: 1440, storage });
    expect(useWorkbenchStore.getState().width).toBe(510);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBe('510');

    useWorkbenchStore.getState().resetWidth({ storage });
    expect(useWorkbenchStore.getState().width).toBe(WORKBENCH_DEFAULT_WIDTH);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBeNull();

    // Switching users resets transient state and loads the next user's stored width.
    // A stale cleanup for user A running after user B hydrates must not wipe user B's width.
    useWorkbenchStore.getState().openWorkbench('scratchpad');
    useWorkbenchStore.getState().hydrateUser('usr_bob', storage);
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().activeTab).toBe('tasks');
    expect(useWorkbenchStore.getState().width).toBe(330);

    useWorkbenchStore.getState().reset('usr_alice');
    expect(useWorkbenchStore.getState().userID).toBe('usr_bob');
    expect(useWorkbenchStore.getState().width).toBe(330);

    useWorkbenchStore.getState().reset('usr_bob');
    expect(useWorkbenchStore.getState().userID).toBeNull();
    expect(useWorkbenchStore.getState().width).toBe(WORKBENCH_DEFAULT_WIDTH);
  });

  it('hides the Tasks tab on /tasks while preserving preferred tab for other Pillars', () => {
    expect(isTasksPath('/tasks')).toBe(true);
    expect(isTasksPath('/tasks/T-04')).toBe(true);
    expect(isTasksPath('/mail')).toBe(false);
    expect(isTasksPath('/settings/tasks')).toBe(false);

    expect(effectiveWorkbenchTab('tasks', '/mail')).toBe('tasks');
    expect(effectiveWorkbenchTab('scratchpad', '/mail')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('tasks', '/tasks')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('tasks', '/tasks/T-12')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('scratchpad', '/tasks')).toBe('scratchpad');
  });

  it('exposes cross-pillar trigger API and activates lazy drawer mount only when needed', () => {
    const idle: WorkbenchMountTriggers = {
      isPhone: false,
      open: false,
      openTaskRef: null,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      addToTaskPickerOpen: false,
    };

    expect(shouldMountWorkbenchDrawer(idle)).toBe(false);
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, open: true })).toBe(false);

    // Trigger 1: desktop drawer open.
    expect(shouldMountWorkbenchDrawer({ ...idle, open: true })).toBe(true);
    // Trigger 2: openTaskDialog from another Pillar (desktop or phone).
    expect(shouldMountWorkbenchDrawer({ ...idle, openTaskRef: 'T-09' })).toBe(true);
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, openTaskRef: 'T-09' })).toBe(true);
    // Trigger 3: desktop quick-add trigger.
    expect(shouldMountWorkbenchDrawer({ ...idle, quickAddRequest: { id: 1, seed: 'Call Alice' } })).toBe(true);
    // Trigger 4: phone quick-add dialog.
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, phoneQuickAddOpen: true })).toBe(true);
    // Trigger 5: cross-pillar Add to Task picker.
    expect(shouldMountWorkbenchDrawer({ ...idle, addToTaskPickerOpen: true })).toBe(true);

    // Imperative trigger helpers update store cleanly.
    requestToggleWorkbench();
    expect(useWorkbenchStore.getState().open).toBe(true);
    requestToggleWorkbench();
    expect(useWorkbenchStore.getState().open).toBe(false);

    // Phone toggle is a no-op.
    useWorkbenchStore.getState().toggle(true);
    expect(useWorkbenchStore.getState().open).toBe(false);

    openTaskDialog('T-42');
    expect(useWorkbenchStore.getState().openTaskRef).toBe('T-42');

    setAddToTaskPickerOpen(true);
    expect(useWorkbenchStore.getState().addToTaskPickerOpen).toBe(true);

    useWorkbenchStore.getState().setActiveTab('scratchpad');
    requestWorkbenchQuickAdd({ title: 'Follow up with vendor' });
    const afterQuickAdd = useWorkbenchStore.getState();
    expect(afterQuickAdd.open).toBe(true);
    expect(afterQuickAdd.activeTab).toBe('tasks');
    expect(afterQuickAdd.quickAddRequest?.seed).toBe('Follow up with vendor');
    expect(afterQuickAdd.quickAddRequest?.prefill?.title).toBe('Follow up with vendor');

    useWorkbenchStore.getState().clearQuickAddRequest(afterQuickAdd.quickAddRequest!.id);
    expect(useWorkbenchStore.getState().quickAddRequest).toBeNull();

    // Phone quick-add routes to phoneQuickAddOpen instead of opening desktop drawer.
    useWorkbenchStore.getState().closeWorkbench();
    useWorkbenchStore.getState().requestQuickAdd({ title: 'Mobile capture' }, true);
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(true);
    expect(useWorkbenchStore.getState().phoneQuickAddSeed).toBe('Mobile capture');
    useWorkbenchStore.getState().closePhoneQuickAdd();
    expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(false);
  });

  it('closes on Escape inside Workbench unless an inner popover, menu, dialog, or input consumes it', () => {
    const emptyDoc = { querySelector: () => null };
    const overlayDoc = { querySelector: () => ({} as Element) };
    const baseEvent = {
      key: 'Escape',
      defaultPrevented: false,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target: null,
    };

    expect(shouldCloseWorkbenchOnEscape(baseEvent, emptyDoc)).toBe(true);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, key: 'Enter' }, emptyDoc)).toBe(false);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, defaultPrevented: true }, emptyDoc)).toBe(false);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, isComposing: true }, emptyDoc)).toBe(false);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, shiftKey: true }, emptyDoc)).toBe(false);
    expect(shouldCloseWorkbenchOnEscape(baseEvent, overlayDoc)).toBe(false);

    const populatedSearch = { tagName: 'INPUT', type: 'search', value: 'milk' } as unknown as EventTarget;
    const emptySearch = { tagName: 'INPUT', type: 'search', value: '' } as unknown as EventTarget;
    const expandedCombo = { closest: (sel: string) => (sel.includes('combobox') ? {} : null) } as unknown as EventTarget;
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, target: populatedSearch }, emptyDoc)).toBe(false);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, target: emptySearch }, emptyDoc)).toBe(true);
    expect(shouldCloseWorkbenchOnEscape({ ...baseEvent, target: expandedCombo }, emptyDoc)).toBe(false);

    // Non-Workbench top-layer popovers (such as reminder trays) must not match the inner overlay selector.
    let queriedSelector = '';
    const capturingDoc = {
      querySelector: (selector: string) => {
        queriedSelector = selector;
        return null;
      },
    };
    expect(shouldCloseWorkbenchOnEscape(baseEvent, capturingDoc)).toBe(true);
    expect(queriedSelector).toContain('[data-workbench] [popover]:popover-open');
    expect(queriedSelector).not.toMatch(/(?:^|,\s*)\[popover\]:popover-open/);
  });

  it('keeps Workspace shell and Workbench stub free of workbench-drawer, Tasks UI/CSS, Calendar CSS, and drag-and-drop', () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const resolveLocal = (fromFile: string, specifier: string): string | null => {
      if (!specifier.startsWith('.')) return null;
      const base = resolve(dirname(fromFile), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.css`,
        resolve(base, 'index.ts'),
        resolve(base, 'index.tsx'),
      ]) {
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
          if (
            stmt.importClause &&
            !stmt.importClause.name &&
            stmt.importClause.namedBindings &&
            ts.isNamedImports(stmt.importClause.namedBindings) &&
            stmt.importClause.namedBindings.elements.length > 0 &&
            stmt.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
          ) {
            continue;
          }
          out.push(stmt.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          if (stmt.isTypeOnly) continue;
          out.push(stmt.moduleSpecifier.text);
        }
      }
      return out;
    };
    const collectGraph = (entryRel: string): { local: string[]; external: string[] } => {
      const seen = new Set<string>();
      const external = new Set<string>();
      const queue = [resolve(srcRoot, entryRel)];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (seen.has(current)) continue;
        seen.add(current);
        if (current.endsWith('.css')) continue;
        for (const spec of staticRuntimeSpecifiers(current)) {
          if (spec.startsWith('.')) {
            const target = resolveLocal(current, spec);
            if (target && !seen.has(target)) queue.push(target);
          } else {
            external.add(spec);
          }
        }
      }
      return {
        local: [...seen].map((file) => relative(srcRoot, file).replaceAll('\\', '/')).sort(),
        external: [...external].sort(),
      };
    };

    const forbiddenLocal = [
      /^workbench\/workbench-drawer\.tsx$/,
      /^workbench\/workbench-tasks-panel\.tsx$/,
      /^workbench\/task-phone-quick-add\.tsx$/,
      /^tasks\/quick-add\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^tasks\/dialog\//,
      /^tasks\/tasks\.css$/,
      /^calendar\/calendar\.css$/,
    ];

    for (const entry of [
      'shell/workspace.tsx',
      'workbench/workbench-store.ts',
      'workbench/workbench-stub.tsx',
    ]) {
      const { local, external } = collectGraph(entry);
      const localViolations = local.filter((file) => forbiddenLocal.some((pattern) => pattern.test(file)));
      expect(localViolations, `${entry} statically imports lazy Workbench/Pillar modules`).toEqual([]);
      expect(
        external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop') || pkg.startsWith('@codemirror/')),
        `${entry} statically imports heavy vendor libraries`,
      ).toEqual([]);
    }
  });
});
