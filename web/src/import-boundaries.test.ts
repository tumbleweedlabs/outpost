import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript/ast';
import { API as TypeScriptAPI } from 'typescript/sync';
import { afterAll, describe, expect, it } from 'vitest';

const srcRoot = dirname(fileURLToPath(import.meta.url));

const specifierCache = new Map<string, string[]>();
let tsApi: TypeScriptAPI | null = null;

function parseSourceFile<T>(
  filePath: string,
  source: string,
  readAst: (ast: ts.SourceFile) => T,
): T {
  tsApi ??= new TypeScriptAPI();
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const rootedPath = filePath.startsWith('/') ? filePath : `/${filePath.replace(/^\/+/, '')}`;
  const retained = tsApi.createSourceFile(rootedPath, source, { scriptKind });
  try {
    return readAst(retained.sourceFile);
  } finally {
    retained.dispose();
  }
}

afterAll(() => {
  tsApi?.close();
  tsApi = null;
});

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
  const out = parseSourceFile(filePath, source, (ast) => {
    const specs: string[] = [];
    for (const stmt of ast.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (stmt.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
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
        specs.push(stmt.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        if (stmt.isTypeOnly) continue;
        if (
          stmt.exportClause &&
          ts.isNamedExports(stmt.exportClause) &&
          stmt.exportClause.elements.length > 0 &&
          stmt.exportClause.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
        specs.push(stmt.moduleSpecifier.text);
      }
    }
    return specs;
  });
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
      expect(
        local.filter((f) => splitTasksCss.includes(f)),
        `${entry} imports split Tasks CSS`,
      ).toEqual([]);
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
      expect(
        local.filter((f) => forbiddenForLeafTasks.some((p) => p.test(f))),
        `${entry} imports forbidden Tasks modules`,
      ).toEqual([]);
    }
    for (const entry of ['tasks/rail-badge.tsx', 'workbench/workbench-stub.tsx']) {
      expect(collectGraph(entry).local.filter((f) => f.startsWith('tasks/api/'))).toEqual([
        'tasks/api/counts.ts',
      ]);
    }
    expect(
      collectGraph('workbench/workbench-store.ts').local.filter((f) => f.startsWith('tasks/')),
    ).toEqual([]);
    expect(
      collectGraph('realtime/dispatcher.ts').local.filter((f) => f.startsWith('tasks/api/')),
    ).toEqual(['tasks/api/cache.ts']);
    expect(
      collectGraph('tasks/reminder-toasts.tsx').local.filter((f) => f.startsWith('tasks/api/')),
    ).toEqual(['tasks/api/cache.ts', 'tasks/api/counts.ts', 'tasks/api/queries.ts']);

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
      /^mail\/mail\.css$/,
      /^mail\/mail-page\.tsx$/,
      /^mail\/outbox\/outbox\.css$/,
      /^mail\/outbox\/outbox-nav\.css$/,
      /^mail\/outbox\/outbox-view\.tsx$/,
      /^mail\/outbox\/outbox-nav\.tsx$/,
      /^mail\/outbox\/outbox\.ts$/,
    ];
    for (const entry of [
      'shell/workspace.tsx',
      'shell/notifications.ts',
      'shell/header-notifications.tsx',
      'workbench/workbench-store.ts',
      'workbench/workbench-stub.tsx',
    ]) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenForShell.some((p) => p.test(f))),
        `${entry} imports lazy Workbench/Pillar modules`,
      ).toEqual([]);
      expect(
        external.filter(
          (pkg) =>
            pkg.startsWith('@atlaskit/pragmatic-drag-and-drop') || pkg.startsWith('@codemirror/'),
        ),
        `${entry} imports heavy vendor libraries`,
      ).toEqual([]);
    }

    const outboxQuery = collectGraph('mail/outbox/outbox-query.ts');
    expect(
      outboxQuery.local.filter(
        (f) => f !== 'mail/outbox/outbox-query.ts' && (f.startsWith('mail/') || f.endsWith('.css')),
      ),
      'mail/outbox/outbox-query.ts must stay free of Mail UI, Compose, and CSS imports',
    ).toEqual([]);

    const drawer = collectGraph('workbench/workbench-drawer.tsx');
    expect(
      drawer.local.filter((f) => /^notes\/(markdown-editor\.tsx|notes\.css)$/.test(f)),
    ).toEqual([]);
    expect(
      drawer.external.filter(
        (pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core',
      ),
    ).toEqual([]);

    for (const taskDialogEntry of [
      'tasks/dialog/host.tsx',
      'tasks/dialog/body.tsx',
      'tasks/dialog/new-task-dialog.tsx',
    ]) {
      const { local, external } = collectGraph(taskDialogEntry);
      expect(
        local.filter((f) => /^notes\/(markdown-editor\.tsx|format-bar\.tsx|notes\.css)$/.test(f)),
        `${taskDialogEntry} must keep DialogMarkdownEditor, FormatBar, and notes.css lazy-loaded`,
      ).toEqual([]);
      expect(
        external.filter(
          (pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core',
        ),
        `${taskDialogEntry} must stay free of eager CodeMirror and notes-editor-core imports`,
      ).toEqual([]);
    }

    for (const nonEditorEntry of [
      'notes/frontmatter.ts',
      'notes/preview-text.ts',
      'notes/markdown-text.ts',
      'notes/item-link-uri.ts',
      'notes/resume.ts',
      'notes/note-preview.tsx',
      'notes/note-editor-pane.tsx',
      'notes/use-scratchpad.ts',
    ]) {
      const { external } = collectGraph(nonEditorEntry);
      expect(
        external.filter(
          (pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core',
        ),
        `${nonEditorEntry} must stay free of CodeMirror and main @outpost/notes-editor-core`,
      ).toEqual([]);
    }

    for (const entry of [
      'notes/editor-buffer.ts',
      'notes/markdown-editor.tsx',
      'notes/note-editor-pane.tsx',
    ]) {
      expect(
        collectGraph(entry).local.filter((f) => f === 'workbench/workbench-drawer.tsx'),
        `${entry} imports lazy Workbench drawer bundle`,
      ).toEqual([]);
    }
  });

  it('keeps card-primitives, linked-tasks, Mail, and Drive link-pickers free of eager Drive/DnD bundles', () => {
    for (const entry of ['tasks/card-primitives.tsx', 'tasks/linked-tasks.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(local.filter((f) => f === 'tasks/card.tsx' || f === 'tasks/tasks.css')).toEqual([]);
      expect(external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual(
        [],
      );
    }

    const forbiddenDrive = new Set([
      'drive/folder-picker.tsx',
      'drive/drive-previewer.tsx',
      'drive/item-picker.tsx',
      'drive/drive.css',
      'preview/file-previewer.tsx',
    ]);
    for (const entry of [
      'mail/attachments.tsx',
      'mail/compose/drive-attach.tsx',
      'tasks/link-picker.tsx',
    ]) {
      expect(
        collectGraph(entry).local.filter((f) => forbiddenDrive.has(f)),
        `${entry} imports Drive picker or previewer`,
      ).toEqual([]);
    }

    const mail = collectGraph('mail/mail-page.tsx');
    const forbiddenMail = new Set(['tasks/card.tsx', 'tasks/tasks.css', ...forbiddenDrive]);
    expect(mail.local.filter((f) => forbiddenMail.has(f))).toEqual([]);
    expect(
      mail.external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop')),
    ).toEqual([]);
  });

  it('keeps web/src/preview/** free of static pdfjs-dist imports and Workspace/App/Pillar modules', () => {
    const previewGraph = collectGraph('preview/file-previewer.tsx');
    expect(
      previewGraph.external.filter((pkg) => pkg === 'pdfjs-dist' || pkg.startsWith('pdfjs-dist/')),
      'preview/file-previewer.tsx must keep pdfjs-dist strictly lazy-loaded on PDF open',
    ).toEqual([]);
    const forbiddenPreview =
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|shares|shell|tasks|workbench)\//;
    expect(
      previewGraph.local.filter((f) => forbiddenPreview.test(f)),
      'preview/file-previewer.tsx must stay isolated from Workspace, Drive, Mail, Tasks, and other App modules so Public Share Links can reuse it cleanly',
    ).toEqual([]);
  });

  it('keeps Public Share Links isolated from Workspace, Drive, Tasks, App modules, and eager previewer/PDF chunks', () => {
    const forbiddenShareDeps =
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    for (const entry of ['shares/public.tsx', 'shares/folder.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter(
          (f) =>
            forbiddenShareDeps.test(f) ||
            f === 'shell/workspace.tsx' ||
            f === 'preview/file-previewer.tsx',
        ),
        `${entry} must stay free of Workspace, Drive, Tasks, App modules, and eager FilePreviewer imports`,
      ).toEqual([]);
      expect(
        external.filter(
          (pkg) =>
            pkg === 'pdfjs-dist' || pkg.startsWith('pdfjs-dist/') || pkg === 'react-markdown',
        ),
        `${entry} must keep pdfjs-dist and react-markdown strictly lazy-loaded`,
      ).toEqual([]);
    }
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
      expect(
        external.filter(
          (pkg) => pkg.startsWith('@codemirror/') || pkg.startsWith('emojibase-data'),
        ),
        `${entry} eagerly imports heavy vendor data`,
      ).toEqual([]);
    }
  });

  it('prevents components/ui from importing any App folder or App CSS', () => {
    const allowedTopFolders = new Set([
      'lib',
      'api',
      'cache',
      'session',
      'shortcuts',
      'routing',
      'shell',
      'styles.css',
    ]);
    const allowedComponentSubfolders = new Set(['ui', 'selection']);

    const isAllowedDependency = (relPath: string): boolean => {
      const [top = '', second = ''] = relPath.split('/');
      if (allowedTopFolders.has(top)) return true;
      if (top === 'components' && allowedComponentSubfolders.has(second)) return true;
      return false;
    };

    const walkFiles = (dir: string): string[] => {
      const entries: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
          entries.push(...walkFiles(full));
        } else if (dirent.isFile() && !/\.test\.tsx?$/.test(dirent.name)) {
          entries.push(full);
        }
      }
      return entries.sort();
    };

    const allModuleSpecifiers = (filePath: string): string[] => {
      const source = readFileSync(filePath, 'utf8');
      return parseSourceFile(filePath, source, (ast) => {
        const out: string[] = [];
        const visit = (node: ts.Node) => {
          if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            out.push(node.moduleSpecifier.text);
          } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          ) {
            out.push(node.moduleSpecifier.text);
          } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length > 0 &&
            ts.isStringLiteral(node.arguments[0]!)
          ) {
            out.push(node.arguments[0]!.text);
          }
          node.forEachChild(visit);
        };
        visit(ast);
        return out;
      });
    };

    const cssLocalSpecifiers = (filePath: string): string[] => {
      const stripped = readFileSync(filePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const out: string[] = [];
      const re =
        /@(?:import|reference)\s+(?:url\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)|(['"])([^'"]+)\4)/g;
      for (const match of stripped.matchAll(re)) {
        const spec = match[2] ?? match[3] ?? match[5];
        if (spec && spec.startsWith('.')) out.push(spec);
      }
      return out;
    };

    const uiDir = resolve(srcRoot, 'components/ui');
    const uiFiles = walkFiles(uiDir);
    const uiRelative = uiFiles.map((file) => relative(srcRoot, file).replaceAll('\\', '/'));
    expect(uiRelative).toContain('components/ui/mini-month.tsx');
    expect(uiRelative).toContain('components/ui/date-picker.tsx');
    expect(uiRelative).toContain('components/ui/time-combobox.tsx');
    expect(uiRelative).toContain('components/ui/tag-browser.tsx');
    expect(uiRelative).toContain('components/ui/tag-pill-list.tsx');

    const violations: string[] = [];
    for (const file of uiFiles) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      if (file.endsWith('.css')) {
        for (const spec of cssLocalSpecifiers(file)) {
          const target = resolveLocal(file, spec);
          if (!target) continue;
          const targetRel = relative(srcRoot, target).replaceAll('\\', '/');
          if (!isAllowedDependency(targetRel)) {
            violations.push(`${rel} -> ${targetRel}`);
          }
        }
        continue;
      }
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue;

      for (const spec of allModuleSpecifiers(file)) {
        const target = resolveLocal(file, spec);
        if (!target) continue;
        const targetRel = relative(srcRoot, target).replaceAll('\\', '/');
        if (!isAllowedDependency(targetRel)) {
          violations.push(`${rel} -> ${targetRel}`);
        }
      }

      const { local } = collectGraph(rel);
      for (const dep of local) {
        if (!isAllowedDependency(dep)) {
          violations.push(`${rel} (transitive) -> ${dep}`);
        }
      }
    }

    expect(
      violations,
      'components/ui modules may only import shared UI/selection, lib/, api/, cache/, session/, shortcuts/, routing/, shell/, and styles.css',
    ).toEqual([]);
  });

  it('keeps web/src/cache free of App folders, CSS, and heavy vendor bundles', () => {
    const forbiddenForCache =
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|shares|shell|tasks|workbench)\//;
    for (const entry of [
      'cache/types.ts',
      'cache/budget.ts',
      'cache/idb-store.ts',
      'cache/etag-middleware.ts',
      'cache/query-persistence.ts',
      'cache/terminal-wipe.ts',
      'cache/calendar-range.ts',
      'cache/warmup-types.ts',
      'cache/warmup.ts',
      'cache/prefetch-mail.ts',
      'cache/prefetch-calendar.ts',
      'cache/prefetch-contacts.ts',
      'cache/prefetch-tasks.ts',
      'cache/prefetch-drive.ts',
      'cache/prefetch-notes.ts',
    ]) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenForCache.test(f) || f.endsWith('.css')),
        `${entry} imports App or CSS modules`,
      ).toEqual([]);
      expect(
        external.filter(
          (pkg) =>
            pkg.startsWith('@codemirror/') ||
            pkg.startsWith('@tiptap/') ||
            pkg.startsWith('@atlaskit/') ||
            pkg === 'pdfjs-dist',
        ),
        `${entry} imports heavy vendor packages`,
      ).toEqual([]);
    }
  });

  it('keeps web/src/session kernel & React adapter acyclic, lean, and free of App, CSS, heavy vendor, and lazy cache/realtime/runtime imports', () => {
    const forbiddenLocal = [
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|shares|shell|tasks|workbench)\//,
      /\.css$/,
      /^cache\/(?:budget|idb-store|query-persistence|terminal-wipe|warmup)\.ts$/,
      /^realtime\//,
      /^api\/queries\.ts$/,
      /^session\/runtime\.ts$/,
    ];
    const isHeavyVendor = (pkg: string) =>
      pkg === 'react-dom' ||
      pkg.startsWith('@codemirror/') ||
      pkg.startsWith('@tiptap/') ||
      pkg.startsWith('@atlaskit/') ||
      pkg.startsWith('@base-ui/') ||
      pkg.startsWith('emojibase-data') ||
      pkg === 'pdfjs-dist' ||
      pkg === 'lucide-react' ||
      pkg === 'zustand';
    const isReactPkg = (pkg: string) =>
      pkg === 'react' || pkg === 'react-dom' || pkg.startsWith('react/');

    const sessionKernelEntries = [
      'session/host.ts',
      'session/ports.ts',
      'session/browser-platform-adapter.ts',
      'session/query-persistence-suppression.ts',
    ];

    for (const entry of sessionKernelEntries) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenLocal.some((pattern) => pattern.test(f))),
        `${entry} statically imports forbidden App, CSS, lazy cache/realtime/runtime, or api/queries modules`,
      ).toEqual([]);
      expect(
        external.filter((pkg) => isReactPkg(pkg) || isHeavyVendor(pkg)),
        `${entry} statically imports React or heavy vendor packages`,
      ).toEqual([]);
    }

    // Thin React adapter stays free of App folders, CSS, heavy vendors, lazy cache/realtime/runtime, and api/queries.
    const reactAdapter = collectGraph('session/react.tsx');
    expect(
      reactAdapter.local.filter((f) => forbiddenLocal.some((pattern) => pattern.test(f))),
      'session/react.tsx statically imports forbidden App, CSS, lazy cache/realtime/runtime, or api/queries modules',
    ).toEqual([]);
    expect(
      reactAdapter.external.filter(isHeavyVendor),
      'session/react.tsx statically imports heavy vendor packages',
    ).toEqual([]);

    // Stage 1 lazy runtime keeps realtime/*, cache/warmup, prefetch-*, React, App folders, and CSS out of its static graph.
    const forbiddenForStage1Runtime = [
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|shares|shell|tasks|workbench)\//,
      /\.css$/,
      /^realtime\//,
      /^cache\/warmup(?:-types)?\.ts$/,
      /^cache\/prefetch-/,
    ];
    const runtimeGraph = collectGraph('session/runtime.ts');
    expect(
      runtimeGraph.local.filter((f) => forbiddenForStage1Runtime.some((p) => p.test(f))),
      'session/runtime.ts Stage 1 statically imports realtime/*, warmup, prefetch adapters, App folders, or CSS',
    ).toEqual([]);
    expect(
      runtimeGraph.external.filter((pkg) => isReactPkg(pkg) || isHeavyVendor(pkg)),
      'session/runtime.ts Stage 1 statically imports React or heavy vendor packages',
    ).toEqual([]);

    // Ensure web/src/session production modules have no circular runtime imports.
    const sessionDir = resolve(srcRoot, 'session');
    const sessionFiles = readdirSync(sessionDir)
      .filter(
        (name) =>
          /\.(?:ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== 'test-helpers.ts',
      )
      .map((name) => resolve(sessionDir, name));

    const sessionSet = new Set(sessionFiles);
    const adj = new Map<string, string[]>();
    for (const file of sessionFiles) {
      const deps: string[] = [];
      for (const spec of staticRuntimeSpecifiers(file)) {
        const target = resolveLocal(file, spec);
        if (target && sessionSet.has(target)) deps.push(target);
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
    for (const file of sessionFiles) {
      if (!visited.has(file)) visit(file, [file]);
    }
    expect(cycles).toEqual([]);

    // Ban direct runtime imports of `session/host` from the 7 internal `cache/*` and `realtime/*` modules.
    // `cache/*` internal modules may only runtime-import `session/query-persistence-suppression.ts` (and type-only `session/ports.ts`).
    const internalCacheModules = [
      'cache/etag-middleware.ts',
      'cache/query-persistence.ts',
      'cache/terminal-wipe.ts',
      'cache/warmup.ts',
    ];
    const internalRealtimeModules = [
      'realtime/delta-sync.ts',
      'realtime/sync-leader.ts',
      'realtime/dispatcher.ts',
    ];
    for (const entry of [...internalCacheModules, ...internalRealtimeModules]) {
      const full = resolve(srcRoot, entry);
      const directSessionImports = staticRuntimeSpecifiers(full)
        .map((spec) => resolveLocal(full, spec))
        .filter((target): target is string => target !== null)
        .map((target) => relative(srcRoot, target).replaceAll('\\', '/'))
        .filter((rel) => rel.startsWith('session/'));
      expect(
        directSessionImports.filter((rel) => rel === 'session/host.ts'),
        `${entry} must not directly runtime-import session/host.ts`,
      ).toEqual([]);
      if (entry.startsWith('cache/')) {
        expect(
          directSessionImports.filter((rel) => rel !== 'session/query-persistence-suppression.ts'),
          `${entry} may only runtime-import session/query-persistence-suppression.ts from session/`,
        ).toEqual([]);
      }
    }
  });

  it('never registers any browser `unload` listener anywhere in web/src (preserving bfcache)', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (
          entry.isFile() &&
          /\.(?:ts|tsx)$/.test(entry.name) &&
          !/\.test\.tsx?$/.test(entry.name)
        ) {
          out.push(full);
        }
      }
      return out;
    };

    const violations: string[] = [];
    const unloadRe = /addEventListener\(\s*['"]unload['"]|\bonunload\s*=/;
    for (const file of walk(srcRoot)) {
      const stripped = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      if (unloadRe.test(stripped)) {
        violations.push(relative(srcRoot, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps shared tag helpers free of App imports and Tasks route parser zero-import', () => {
    const appFolderPattern = /^(?:calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    for (const entry of ['api/tags.ts', 'lib/tags.ts']) {
      const { local } = collectGraph(entry);
      expect(
        local.filter((f) => appFolderPattern.test(f)),
        `${entry} imports App module`,
      ).toEqual([]);
    }
    const tasksSearchParams = collectGraph('tasks/search-params.ts');
    expect(tasksSearchParams.local).toEqual(['tasks/search-params.ts']);
    expect(tasksSearchParams.external).toEqual([]);
  });

  it('keeps shared MCP permission helpers pure and matrix free of Admin/Settings/App imports', () => {
    const mcpPerms = collectGraph('mcp/permissions.ts');
    expect(mcpPerms.local).toEqual(['mcp/permissions.ts']);
    expect(mcpPerms.external).toEqual([]);

    const mcpMatrix = collectGraph('mcp/permission-matrix.tsx');
    const forbiddenForMCP =
      /^(?:admin|calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    expect(
      mcpMatrix.local.filter((f) => forbiddenForMCP.test(f)),
      'mcp/permission-matrix.tsx must stay free of Admin/Settings/App imports',
    ).toEqual([]);
  });

  it('enforces explicit boundary rules for shared packages/* imports', () => {
    const allowedWebSharedPackages = new Set([
      '@outpost/api-client',
      '@outpost/mail-composer-core',
      '@outpost/notes-editor-core',
      '@outpost/swipe-math',
      '@outpost/tasks-quick-add',
    ]);
    const allowedApiClientExternalDeps = new Set(['openapi-fetch', '@tanstack/react-query']);
    const allowedMailComposerCoreExternalDeps = new Set([
      '@tiptap/core',
      '@tiptap/pm',
      '@tiptap/starter-kit',
    ]);
    const allowedNotesEditorCoreExternalDeps = new Set([
      '@codemirror/autocomplete',
      '@codemirror/commands',
      '@codemirror/lang-markdown',
      '@codemirror/lang-yaml',
      '@codemirror/language',
      '@codemirror/search',
      '@codemirror/state',
      '@codemirror/view',
      '@lezer/common',
      '@lezer/highlight',
      '@lezer/markdown',
      'emojibase-data',
      'unicode-case-folding',
    ]);
    const allowedSwipeMathExternalDeps = new Set<string>();
    const allowedTasksQuickAddExternalDeps = new Set<string>();

    const walkSourceFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
          files.push(...walkSourceFiles(full));
        } else if (
          dirent.isFile() &&
          /\.(?:ts|tsx)$/.test(dirent.name) &&
          !/\.test\.tsx?$/.test(dirent.name)
        ) {
          files.push(full);
        }
      }
      return files.sort();
    };

    const allModuleSpecifiers = (filePath: string): string[] => {
      const source = readFileSync(filePath, 'utf8');
      return parseSourceFile(filePath, source, (ast) => {
        const out: string[] = [];
        const visit = (node: ts.Node) => {
          if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            out.push(node.moduleSpecifier.text);
          } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          ) {
            out.push(node.moduleSpecifier.text);
          } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length > 0 &&
            ts.isStringLiteral(node.arguments[0]!)
          ) {
            out.push(node.arguments[0]!.text);
          }
          node.forEachChild(visit);
        };
        visit(ast);
        return out;
      });
    };

    const webViolations: string[] = [];
    for (const file of walkSourceFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToSrc = relative(srcRoot, resolved).replaceAll('\\', '/');
          if (relToSrc.startsWith('..')) {
            webViolations.push(
              `${rel} -> ${spec} (escapes web/src; import shared packages by @outpost/* name)`,
            );
          }
        } else if (spec.startsWith('@outpost/')) {
          const [scope, pkg] = spec.split('/');
          const pkgName = pkg ? `${scope}/${pkg}` : spec;
          if (!allowedWebSharedPackages.has(pkgName)) {
            webViolations.push(
              `${rel} -> ${spec} (shared package ${pkgName} is not allowlisted for web/)`,
            );
          }
        }
      }
    }
    expect(webViolations).toEqual([]);

    const apiClientSrcRoot = resolve(srcRoot, '../../packages/api-client/src');
    const apiClientFiles = walkSourceFiles(apiClientSrcRoot);
    expect(apiClientFiles.length).toBeGreaterThan(0);

    const apiClientViolations: string[] = [];
    for (const file of apiClientFiles) {
      const rel = relative(apiClientSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(apiClientSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            apiClientViolations.push(`${rel} -> ${spec} (escapes packages/api-client/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedApiClientExternalDeps.has(pkgName)) {
            apiClientViolations.push(
              `${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/api-client)`,
            );
          }
        }
      }
    }
    expect(apiClientViolations).toEqual([]);

    const mailComposerCoreSrcRoot = resolve(srcRoot, '../../packages/mail-composer-core/src');
    const mailComposerCoreFiles = walkSourceFiles(mailComposerCoreSrcRoot);
    expect(mailComposerCoreFiles.length).toBeGreaterThan(0);

    const mailComposerCoreViolations: string[] = [];
    for (const file of mailComposerCoreFiles) {
      const rel = relative(mailComposerCoreSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(mailComposerCoreSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            mailComposerCoreViolations.push(
              `${rel} -> ${spec} (escapes packages/mail-composer-core/src)`,
            );
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedMailComposerCoreExternalDeps.has(pkgName)) {
            mailComposerCoreViolations.push(
              `${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/mail-composer-core)`,
            );
          }
        }
      }
    }
    expect(mailComposerCoreViolations).toEqual([]);

    const notesEditorCoreSrcRoot = resolve(srcRoot, '../../packages/notes-editor-core/src');
    const notesEditorCoreFiles = walkSourceFiles(notesEditorCoreSrcRoot);
    expect(notesEditorCoreFiles.length).toBeGreaterThan(0);

    const notesEditorCoreViolations: string[] = [];
    for (const file of notesEditorCoreFiles) {
      const rel = relative(notesEditorCoreSrcRoot, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      if (/\blocalStorage\b/.test(source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))) {
        notesEditorCoreViolations.push(`${rel} references localStorage directly`);
      }
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(notesEditorCoreSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            notesEditorCoreViolations.push(
              `${rel} -> ${spec} (escapes packages/notes-editor-core/src)`,
            );
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedNotesEditorCoreExternalDeps.has(pkgName)) {
            notesEditorCoreViolations.push(
              `${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/notes-editor-core)`,
            );
          }
        }
      }
    }
    expect(notesEditorCoreViolations).toEqual([]);

    // Separate CodeMirror-free entry points: emoji-data.ts, note-session.ts,
    // and text.ts (plus its leaf modules) must never import @codemirror/*.
    for (const cmFreeRel of [
      'emoji-data.ts',
      'note-session.ts',
      'link-updates.ts',
      'three-way-merge.ts',
    ]) {
      const cmFreeSpecs = allModuleSpecifiers(resolve(notesEditorCoreSrcRoot, cmFreeRel));
      expect(
        cmFreeSpecs.filter((spec) => spec.startsWith('@codemirror/') || spec.startsWith('@lezer/')),
        `packages/notes-editor-core/src/${cmFreeRel} must stay free of CodeMirror/Lezer imports`,
      ).toEqual([]);
    }
    for (const textRel of [
      'text.ts',
      'frontmatter.ts',
      'markdown-text.ts',
      'inline-tags.ts',
      'preview-text.ts',
      'item-link-uri.ts',
      'obsidian-syntax.ts',
      'position-math.ts',
    ]) {
      const textSpecs = allModuleSpecifiers(resolve(notesEditorCoreSrcRoot, textRel));
      expect(
        textSpecs.filter((spec) => spec.startsWith('@codemirror/')),
        `packages/notes-editor-core/src/${textRel} must stay free of CodeMirror imports`,
      ).toEqual([]);
    }

    // Standalone CSS under packages/notes-editor-core/src must stay free of
    // Tailwind @reference and @apply so both web and mobile WebViews consume it.
    const walkCssFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) out.push(...walkCssFiles(full));
        else if (dirent.isFile() && dirent.name.endsWith('.css')) out.push(full);
      }
      return out.sort();
    };
    const coreCssFiles = walkCssFiles(notesEditorCoreSrcRoot);
    expect(coreCssFiles.length).toBeGreaterThan(0);
    for (const cssFile of coreCssFiles) {
      const css = readFileSync(cssFile, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const rel = relative(notesEditorCoreSrcRoot, cssFile).replaceAll('\\', '/');
      expect(css, `${rel} must not use @reference`).not.toMatch(/@reference\b/);
      expect(css, `${rel} must not use @apply`).not.toMatch(/@apply\b/);
    }

    const swipeMathSrcRoot = resolve(srcRoot, '../../packages/swipe-math/src');
    const swipeMathFiles = walkSourceFiles(swipeMathSrcRoot);
    expect(swipeMathFiles.length).toBeGreaterThan(0);

    const swipeMathViolations: string[] = [];
    for (const file of swipeMathFiles) {
      const rel = relative(swipeMathSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(swipeMathSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            swipeMathViolations.push(`${rel} -> ${spec} (escapes packages/swipe-math/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedSwipeMathExternalDeps.has(pkgName)) {
            swipeMathViolations.push(
              `${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/swipe-math)`,
            );
          }
        }
      }
    }
    expect(swipeMathViolations).toEqual([]);

    const tasksQuickAddSrcRoot = resolve(srcRoot, '../../packages/tasks-quick-add/src');
    const tasksQuickAddFiles = walkSourceFiles(tasksQuickAddSrcRoot);
    expect(tasksQuickAddFiles.length).toBeGreaterThan(0);

    const tasksQuickAddViolations: string[] = [];
    for (const file of tasksQuickAddFiles) {
      const rel = relative(tasksQuickAddSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(tasksQuickAddSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            tasksQuickAddViolations.push(
              `${rel} -> ${spec} (escapes packages/tasks-quick-add/src)`,
            );
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedTasksQuickAddExternalDeps.has(pkgName)) {
            tasksQuickAddViolations.push(
              `${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/tasks-quick-add)`,
            );
          }
        }
      }
    }
    expect(tasksQuickAddViolations).toEqual([]);
  });

  it('keeps calendar/shared-rules and calendar/grid-timing free of Calendar views, CSS, api/client, and event-session', () => {
    const wallClock = collectGraph('lib/wall-clock.ts');
    expect(wallClock.local).toEqual(['lib/wall-clock.ts']);
    expect(wallClock.external).toEqual([]);

    const forbiddenLocal = [
      /^calendar\/.*\.tsx$/,
      /\.css$/,
      /^api\/client\.ts$/,
      /^api\/queries\.ts$/,
      /^calendar\/event-session/,
    ];
    const forbiddenExternal = new Set(['react', 'react-dom', '@tanstack/react-query']);

    for (const entry of ['calendar/shared-rules.ts', 'calendar/grid-timing.ts']) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenLocal.some((pattern) => pattern.test(f))),
        `${entry} imports forbidden Calendar view, CSS, network client, or event-session modules`,
      ).toEqual([]);
      expect(
        external.filter((pkg) => forbiddenExternal.has(pkg)),
        `${entry} imports framework/query packages`,
      ).toEqual([]);
      expect(
        local.filter((f) => f !== entry && f !== 'lib/wall-clock.ts'),
        `${entry} must stay limited to pure zero-dependency wall-clock helpers`,
      ).toEqual([]);
      expect(external, `${entry} must have no external runtime dependencies`).toEqual([]);
    }
  });

  it('keeps calendar/event-session/draft-slot zero-local/zero-React and event-session/ free of React, React-zustand, Query, api/client, and mail/identities', () => {
    const draftSlot = collectGraph('calendar/event-session/draft-slot.ts');
    expect(
      draftSlot.local,
      'calendar/event-session/draft-slot.ts must have zero local runtime imports',
    ).toEqual(['calendar/event-session/draft-slot.ts']);
    expect(
      draftSlot.external,
      'calendar/event-session/draft-slot.ts must depend solely on zustand/vanilla (zero React)',
    ).toEqual(['zustand/vanilla']);

    const sessionDir = resolve(srcRoot, 'calendar/event-session');
    const sessionFiles = readdirSync(sessionDir)
      .filter((name) => /\.(?:ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name))
      .map((name) => `calendar/event-session/${name}`)
      .sort();
    expect(sessionFiles.length).toBeGreaterThan(0);

    const forbiddenLocal = [
      /^api\/client\.ts$/,
      /^api\/queries\.ts$/,
      /^mail\/identities/,
      /^mail\//,
      /\.tsx$/,
      /\.css$/,
    ];
    const forbiddenExternal = new Set(['react', 'react-dom', 'zustand', '@tanstack/react-query']);

    for (const entry of sessionFiles) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenLocal.some((pattern) => pattern.test(f))),
        `${entry} imports forbidden network, mail, view, or CSS modules`,
      ).toEqual([]);
      expect(
        external.filter(
          (pkg) =>
            forbiddenExternal.has(pkg) || pkg.startsWith('react/') || pkg.startsWith('react-dom/'),
        ),
        `${entry} imports forbidden React, React-entry zustand, or TanStack Query packages`,
      ).toEqual([]);
    }
  });

  it('keeps calendar/event-session-executor free of direct React imports and keeps executor & hook free of Calendar-only grid/combobox helpers', () => {
    const directCalendarOnlyHelpers = new Set([
      'calendar/event-actions.ts',
      'calendar/attendees.ts',
    ]);

    const executorDirect = staticRuntimeSpecifiers(
      resolve(srcRoot, 'calendar/event-session-executor.ts'),
    );
    expect(
      executorDirect.filter(
        (spec) =>
          spec === 'react' ||
          spec === 'react-dom' ||
          spec.startsWith('react/') ||
          spec.startsWith('react-dom/') ||
          spec === 'zustand',
      ),
      'calendar/event-session-executor.ts must stay free of direct React and React-zustand imports',
    ).toEqual([]);

    for (const entry of ['calendar/event-session-executor.ts', 'calendar/use-event-session.ts']) {
      const directLocal = staticRuntimeSpecifiers(resolve(srcRoot, entry))
        .map((spec) => resolveLocal(resolve(srcRoot, entry), spec))
        .filter((resolved): resolved is string => resolved !== null)
        .map((file) => relative(srcRoot, file).replaceAll('\\', '/'));
      expect(
        directLocal.filter((f) => directCalendarOnlyHelpers.has(f)),
        `${entry} must not directly import Calendar-only grid/combobox helpers`,
      ).toEqual([]);
    }
  });

  it('keeps shell/drafts isolated from the Calendar event session state machine, views, and CSS', () => {
    const shellDraftsDirect = staticRuntimeSpecifiers(resolve(srcRoot, 'shell/drafts.ts'))
      .map((spec) => resolveLocal(resolve(srcRoot, 'shell/drafts.ts'), spec))
      .filter((resolved): resolved is string => resolved !== null)
      .map((file) => relative(srcRoot, file).replaceAll('\\', '/'));
    expect(
      shellDraftsDirect.filter((f) => f.startsWith('calendar/')),
      'shell/drafts.ts must import calendar/event-session/draft-slot.ts directly (never the event-session barrel)',
    ).toEqual(['calendar/event-session/draft-slot.ts']);

    const shellDrafts = collectGraph('shell/drafts.ts');
    const forbiddenCalendarFromShellDrafts = [
      /^calendar\/event-session\/(?!draft-slot\.ts$)/,
      /^calendar\/event-session-executor\.ts$/,
      /^calendar\/use-event-session\.ts$/,
      /^calendar\/.*\.tsx$/,
      /^calendar\/.*\.css$/,
    ];
    expect(
      shellDrafts.local.filter((f) =>
        forbiddenCalendarFromShellDrafts.some((pattern) => pattern.test(f)),
      ),
      'shell/drafts.ts must never transitively import the Calendar event session state machine, Calendar views, or Calendar CSS',
    ).toEqual([]);
  });
});
