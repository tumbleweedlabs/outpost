import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DueChip as CardDueChip, TaskCheck as CardTaskCheck } from './card';
import { DueChip, TaskCheck } from './card-primitives';

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

function collectTransitiveStaticRuntimeImports(entryRelative: string): {
  local: string[];
  external: string[];
} {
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

describe('card-primitives and lazy Drive picker/lightbox import boundaries', () => {
  it('re-exports DueChip and TaskCheck from tasks/card.tsx without duplicating implementations', () => {
    expect(CardDueChip).toBe(DueChip);
    expect(CardTaskCheck).toBe(TaskCheck);
  });

  it('keeps card-primitives and linked-tasks free of tasks/card.tsx, tasks.css, and pragmatic-drag-and-drop', () => {
    for (const entry of ['tasks/card-primitives.tsx', 'tasks/linked-tasks.tsx']) {
      const { local, external } = collectTransitiveStaticRuntimeImports(entry);
      expect(
        local.filter((file) => file === 'tasks/card.tsx' || file === 'tasks/tasks.css'),
        `${entry} transitively imports forbidden Tasks modules`,
      ).toEqual([]);
      expect(
        external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop')),
        `${entry} transitively imports pragmatic-drag-and-drop`,
      ).toEqual([]);
    }
  });

  it('keeps attachments, compose/drive-attach, and tasks/link-picker free of static Drive pickers, lightbox, and drive.css', () => {
    const forbiddenLocal = new Set([
      'drive/folder-picker.tsx',
      'drive/lightbox.tsx',
      'drive/item-picker.tsx',
      'drive/drive.css',
    ]);
    for (const entry of [
      'mail/attachments.tsx',
      'mail/compose/drive-attach.tsx',
      'tasks/link-picker.tsx',
    ]) {
      const { local } = collectTransitiveStaticRuntimeImports(entry);
      expect(
        local.filter((file) => forbiddenLocal.has(file)),
        `${entry} transitively imports forbidden Drive modules`,
      ).toEqual([]);
    }
  });

  it('keeps mail/mail-page.tsx free of pragmatic-drag-and-drop, Drive pickers/lightbox, and drive.css', () => {
    const { local, external } = collectTransitiveStaticRuntimeImports('mail/mail-page.tsx');
    const forbiddenLocal = new Set([
      'tasks/card.tsx',
      'tasks/tasks.css',
      'drive/folder-picker.tsx',
      'drive/lightbox.tsx',
      'drive/item-picker.tsx',
      'drive/drive.css',
    ]);
    expect(local.filter((file) => forbiddenLocal.has(file))).toEqual([]);
    expect(external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual([]);
  });
});
