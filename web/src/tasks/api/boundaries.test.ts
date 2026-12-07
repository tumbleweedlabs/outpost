import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const apiDir = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(apiDir, '../..');

function resolveLocal(fromFile: string, specifier: string): string | null {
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
}

function staticRuntimeSpecifiers(filePath: string): string[] {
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
  return out;
}

function collectTransitiveStaticRuntimeImports(entryRelative: string): string[] {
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
}

describe('tasks/api leaf module boundaries', () => {
  it('removes legacy tasks/api.ts, tasks/counts-query.ts, and has no barrel index file', () => {
    expect(existsSync(resolve(srcRoot, 'tasks/api.ts'))).toBe(false);
    expect(existsSync(resolve(srcRoot, 'tasks/counts-query.ts'))).toBe(false);
    expect(existsSync(resolve(apiDir, 'index.ts'))).toBe(false);
    expect(existsSync(resolve(apiDir, 'index.tsx'))).toBe(false);
  });

  it('has no circular runtime imports among web/src/tasks/api modules', () => {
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
          const cycle = [...stack.slice(stack.indexOf(next)), next]
            .map((p) => relative(srcRoot, p).replaceAll('\\', '/'))
            .join(' -> ');
          cycles.push(cycle);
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

  it('keeps reminder-toasts, rail-badge, task-float-bar, and realtime/dispatcher free of Task mutation hooks and UI modules', () => {
    const forbiddenForAll = [
      /^tasks\/api\/mutations\.ts$/,
      /^tasks\/api\/columns\.ts$/,
      /^tasks\/api\/links\.ts$/,
      /^tasks\/tasks-page\.tsx$/,
      /^tasks\/card\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^tasks\/task-float\.tsx$/,
      /^tasks\/tasks\.css$/,
    ];

    for (const entry of [
      'tasks/reminder-toasts.tsx',
      'tasks/rail-badge.tsx',
      'tasks/task-float-bar.tsx',
      'realtime/dispatcher.ts',
    ]) {
      const imports = collectTransitiveStaticRuntimeImports(entry);
      const violations = imports.filter((file) => forbiddenForAll.some((pattern) => pattern.test(file)));
      expect(violations, `${entry} transitively imports forbidden Tasks modules`).toEqual([]);
    }

    for (const entry of ['tasks/rail-badge.tsx', 'tasks/task-float-bar.tsx']) {
      const imports = collectTransitiveStaticRuntimeImports(entry);
      expect(imports.filter((file) => file.startsWith('tasks/api/'))).toEqual(['tasks/api/counts.ts']);
    }

    const dispatcherImports = collectTransitiveStaticRuntimeImports('realtime/dispatcher.ts');
    expect(dispatcherImports.filter((file) => file.startsWith('tasks/api/'))).toEqual(['tasks/api/cache.ts']);

    const reminderImports = collectTransitiveStaticRuntimeImports('tasks/reminder-toasts.tsx');
    expect(reminderImports.filter((file) => file.startsWith('tasks/api/'))).toEqual([
      'tasks/api/cache.ts',
      'tasks/api/counts.ts',
      'tasks/api/queries.ts',
    ]);
  });
});
