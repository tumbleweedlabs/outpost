import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const srcRoot = dirname(fileURLToPath(import.meta.url));

const specifierCache = new Map<string, string[]>();

function resolveLocal(fromFile: string, specifier: string): string | null {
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
}

function staticRuntimeSpecifiers(filePath: string): string[] {
  const cached = specifierCache.get(filePath);
  if (cached) return cached;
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
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      out.push(stmt.moduleSpecifier.text);
    }
  }
  specifierCache.set(filePath, out);
  return out;
}

function collectGraph(entryRelative: string): { local: string[]; external: string[] } {
  const seen = new Set<string>();
  const external = new Set<string>();
  const queue = [resolve(srcRoot, entryRelative)];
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
}

describe('static runtime import boundaries', () => {
  it('has no circular runtime imports among web/src/tasks/api modules', () => {
    const apiDir = resolve(srcRoot, 'tasks/api');
    const apiFiles = readdirSync(apiDir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => resolve(apiDir, name));

    const apiSet = new Set(apiFiles);
    const adj = new Map<string, string[]>();
    for (const file of apiFiles) {
      const deps: string[] = [];
      for (const spec of staticRuntimeSpecifiers(file)) {
        const target = resolveLocal(file, spec);
        if (target && apiSet.has(target)) deps.push(target);
      }
      adj.set(file, deps);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[] = [];
    const visit = (node: string, stack: string[]) => {
      visiting.add(node);
      for (const next of adj.get(node) ?? []) {
        if (visiting.has(next)) {
          cycles.push(
            [...stack.slice(stack.indexOf(next)), next]
              .map((p) => relative(srcRoot, p).replaceAll('\\', '/'))
              .join(' -> '),
          );
        } else if (!visited.has(next)) {
          visit(next, [...stack, next]);
        }
      }
      visiting.delete(node);
      visited.add(node);
    };
    for (const file of apiFiles) {
      if (!visited.has(file)) visit(file, [file]);
    }
    expect(cycles).toEqual([]);
  });

  it('keeps shell, workbench, and lightweight task modules free of heavy lazy UI, CSS, and vendor bundles', () => {
    const splitTasksCss = [
      'tasks/tasks.css',
      'tasks/board.css',
      'tasks/list.css',
      'tasks/sidebar.css',
      'tasks/dialog/dialog.css',
    ];
    for (const entry of [
      'workbench/workbench-stub.tsx',
      'workbench/workbench-store.ts',
      'tasks/rail-badge.tsx',
      'tasks/linked-tasks.tsx',
      'tasks/card-primitives.tsx',
    ]) {
      const { local } = collectGraph(entry);
      expect(local.filter((f) => splitTasksCss.includes(f)), `${entry} imports split Tasks CSS`).toEqual([]);
    }

    const forbiddenForLeafTasks = [
      /^tasks\/api\/mutations\.ts$/,
      /^tasks\/api\/columns\.ts$/,
      /^tasks\/api\/links\.ts$/,
      /^tasks\/tasks-page\.tsx$/,
      /^tasks\/card\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^workbench\/workbench-drawer\.tsx$/,
      /^tasks\/tasks\.css$/,
    ];
    for (const entry of [
      'tasks/reminder-toasts.tsx',
      'tasks/rail-badge.tsx',
      'workbench/workbench-stub.tsx',
      'workbench/workbench-store.ts',
      'realtime/dispatcher.ts',
    ]) {
      const { local } = collectGraph(entry);
      expect(local.filter((f) => forbiddenForLeafTasks.some((p) => p.test(f))), `${entry} imports forbidden Tasks modules`).toEqual([]);
    }
    for (const entry of ['tasks/rail-badge.tsx', 'workbench/workbench-stub.tsx']) {
      expect(collectGraph(entry).local.filter((f) => f.startsWith('tasks/api/'))).toEqual(['tasks/api/counts.ts']);
    }
    expect(collectGraph('workbench/workbench-store.ts').local.filter((f) => f.startsWith('tasks/'))).toEqual([]);
    expect(collectGraph('realtime/dispatcher.ts').local.filter((f) => f.startsWith('tasks/api/'))).toEqual(['tasks/api/cache.ts']);
    expect(collectGraph('tasks/reminder-toasts.tsx').local.filter((f) => f.startsWith('tasks/api/'))).toEqual([
      'tasks/api/cache.ts',
      'tasks/api/counts.ts',
      'tasks/api/queries.ts',
    ]);

    const forbiddenForShell = [
      /^workbench\/workbench-drawer\.tsx$/,
      /^workbench\/workbench-tasks-panel\.tsx$/,
      /^workbench\/workbench-tasks-filter\.tsx$/,
      /^workbench\/workbench-tasks\.css$/,
      /^workbench\/workbench-scratchpad-panel\.tsx$/,
      /^workbench\/workbench-scratchpad\.css$/,
      /^workbench\/task-phone-quick-add\.tsx$/,
      /^notes\/markdown-editor\.tsx$/,
      /^notes\/notes\.css$/,
      /^tasks\/quick-add\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^tasks\/dialog\//,
      /^tasks\/tasks\.css$/,
      /^calendar\/calendar\.css$/,
    ];
    for (const entry of ['shell/workspace.tsx', 'workbench/workbench-store.ts', 'workbench/workbench-stub.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(local.filter((f) => forbiddenForShell.some((p) => p.test(f))), `${entry} imports lazy Workbench/Pillar modules`).toEqual([]);
      expect(
        external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop') || pkg.startsWith('@codemirror/')),
        `${entry} imports heavy vendor libraries`,
      ).toEqual([]);
    }

    const drawer = collectGraph('workbench/workbench-drawer.tsx');
    expect(drawer.local.filter((f) => /^notes\/(markdown-editor\.tsx|notes\.css)$/.test(f))).toEqual([]);
    expect(drawer.external.filter((pkg) => pkg.startsWith('@codemirror/'))).toEqual([]);
  });

  it('keeps card-primitives, linked-tasks, Mail, and Drive link-pickers free of eager Drive/DnD bundles', () => {
    for (const entry of ['tasks/card-primitives.tsx', 'tasks/linked-tasks.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(local.filter((f) => f === 'tasks/card.tsx' || f === 'tasks/tasks.css')).toEqual([]);
      expect(external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual([]);
    }

    const forbiddenDrive = new Set(['drive/folder-picker.tsx', 'drive/lightbox.tsx', 'drive/item-picker.tsx', 'drive/drive.css']);
    for (const entry of ['mail/attachments.tsx', 'mail/compose/drive-attach.tsx', 'tasks/link-picker.tsx']) {
      expect(collectGraph(entry).local.filter((f) => forbiddenDrive.has(f)), `${entry} imports Drive picker/lightbox`).toEqual([]);
    }

    const mail = collectGraph('mail/mail-page.tsx');
    const forbiddenMail = new Set(['tasks/card.tsx', 'tasks/tasks.css', ...forbiddenDrive]);
    expect(mail.local.filter((f) => forbiddenMail.has(f))).toEqual([]);
    expect(mail.external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual([]);
  });

  it('keeps the five Pillar search adapters free of Pillar search UI, schedule, tasks, and Pillar CSS imports', () => {
    const forbidden = [
      /^calendar\/schedule\.tsx$/,
      /^(?:calendar|contacts|drive|notes|mail|tasks)\/.*\.css$/,
      /^tasks\//,
      /^(?:calendar|contacts|drive|notes|mail)\/search\.tsx$/,
    ];
    for (const adapter of [
      'calendar/search-adapter.ts',
      'contacts/search-adapter.ts',
      'drive/search-adapter.ts',
      'notes/search-adapter.ts',
      'mail/search-adapter.ts',
    ]) {
      expect(
        collectGraph(adapter).local.filter((f) => forbidden.some((p) => p.test(f))),
        `${adapter} transitively imports forbidden modules`,
      ).toEqual([]);
    }
  });

  it('keeps emoji data lazy and Mail composer free of CodeMirror', () => {
    for (const entry of [
      'components/emoji/emoji-data.ts',
      'components/emoji/index.ts',
      'components/emoji/emoji-picker.tsx',
      'components/emoji/emoji-shortcode-menu.tsx',
      'mail/compose/compose-emoji.tsx',
      'mail/compose/compose-sheet.tsx',
      'mail/compose/signature-editor.tsx',
    ]) {
      const { external } = collectGraph(entry);
      expect(external.filter((pkg) => pkg.startsWith('@codemirror/') || pkg.startsWith('emojibase-data')), `${entry} eagerly imports heavy vendor data`).toEqual([]);
    }
  });
});
