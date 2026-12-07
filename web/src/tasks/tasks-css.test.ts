import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const tasksDir = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(tasksDir, '..');

const SPLIT_STYLESHEETS = [
  'tasks.css',
  'board.css',
  'list.css',
  'sidebar.css',
  'dialog/dialog.css',
] as const;

interface ParsedCssRule {
  atStack: string[];
  selector: string;
  orderIndex: number;
}

interface ParsedCssFile {
  relPath: string;
  references: string[];
  topLevelStatements: { kind: 'at-rule' | 'rule'; header: string }[];
  layerChildren: { kind: 'media' | 'rule' | 'other-at'; header: string }[];
  rules: ParsedCssRule[];
}

function collectFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out.sort();
}

function splitSelectorList(raw: string): string[] {
  const selectors: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const ch of raw) {
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;

    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const normalized = normalizeSelector(current);
      if (normalized) selectors.push(normalized);
      current = '';
    } else {
      current += ch;
    }
  }
  const normalized = normalizeSelector(current);
  if (normalized) selectors.push(normalized);
  return selectors;
}

function normalizeSelector(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*([>+~])\s*/g, ' $1 ');
}

function parseCssFile(absPath: string): ParsedCssFile {
  const relPath = relative(tasksDir, absPath).replaceAll('\\', '/');
  const source = readFileSync(absPath, 'utf8');
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const references: string[] = [];
  const topLevelStatements: ParsedCssFile['topLevelStatements'] = [];
  const layerChildren: ParsedCssFile['layerChildren'] = [];
  const rules: ParsedCssRule[] = [];

  let i = 0;
  let orderIndex = 0;

  const skipWs = () => {
    while (i < clean.length && /\s/.test(clean[i]!)) i++;
  };

  const parseBlock = (atStack: string[]) => {
    while (i < clean.length) {
      skipWs();
      if (i >= clean.length || clean[i] === '}') {
        if (clean[i] === '}') i++;
        return;
      }

      if (clean[i] === '@') {
        let header = '';
        while (i < clean.length && clean[i] !== '{' && clean[i] !== ';') {
          header += clean[i++];
        }
        header = header.trim().replace(/\s+/g, ' ');
        if (clean[i] === ';') {
          i++;
          if (atStack.length === 0) {
            topLevelStatements.push({ kind: 'at-rule', header });
            const refMatch = header.match(/^@reference\s+["']([^"']+)["']$/);
            if (refMatch) references.push(refMatch[1]!);
          }
          continue;
        }
        if (clean[i] === '{') {
          i++;
          if (atStack.length === 0) {
            topLevelStatements.push({ kind: 'at-rule', header });
          } else if (atStack.length === 1 && atStack[0] === '@layer components.tasks') {
            layerChildren.push({
              kind: header.startsWith('@media') ? 'media' : 'other-at',
              header,
            });
          }
          parseBlock([...atStack, header]);
        }
      } else {
        let sel = '';
        while (i < clean.length && clean[i] !== '{' && clean[i] !== '}') {
          sel += clean[i++];
        }
        if (clean[i] === '{') {
          i++;
          let depth = 1;
          while (i < clean.length && depth > 0) {
            if (clean[i] === '{') depth++;
            else if (clean[i] === '}') depth--;
            i++;
          }
          const selectors = splitSelectorList(sel);
          if (atStack.length === 0) {
            topLevelStatements.push({ kind: 'rule', header: selectors.join(', ') });
          } else if (atStack.length === 1 && atStack[0] === '@layer components.tasks') {
            layerChildren.push({ kind: 'rule', header: selectors.join(', ') });
          }
          for (const selector of selectors) {
            rules.push({ atStack, selector, orderIndex: orderIndex++ });
          }
        }
      }
    }
  };

  parseBlock([]);
  return { relPath, references, topLevelStatements, layerChildren, rules };
}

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
      out.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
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

describe('tasks CSS surface split cascade safety', () => {
  const allCssAbsPaths = collectFiles(tasksDir, '.css');
  const allParsed = allCssAbsPaths.map(parseCssFile);

  it('has zero duplicate equal-specificity selectors across any two CSS files under web/src/tasks/', () => {
    const byContextAndSelector = new Map<string, Set<string>>();

    for (const file of allParsed) {
      for (const rule of file.rules) {
        if (!rule.atStack.includes('@layer components.tasks')) continue;
        const key = `${rule.atStack.join(' > ')} :: ${rule.selector}`;
        let owners = byContextAndSelector.get(key);
        if (!owners) {
          owners = new Set<string>();
          byContextAndSelector.set(key, owners);
        }
        owners.add(file.relPath);
      }
    }

    const collisions: string[] = [];
    for (const [key, owners] of byContextAndSelector) {
      if (owners.size > 1) {
        collisions.push(`${key} -> [${[...owners].sort().join(', ')}]`);
      }
    }

    expect(collisions, 'Duplicate equal-specificity selectors across tasks CSS files').toEqual([]);
  });

  it('declares @layer components.tasks and valid @reference paths in every tasks CSS file', () => {
    for (const file of allParsed) {
      const expectedRef = file.relPath.includes('/') ? '../../styles.css' : '../styles.css';
      expect(file.references, `${file.relPath} @reference`).toEqual([expectedRef]);

      const resolvedStyles = resolve(dirname(resolve(tasksDir, file.relPath)), expectedRef);
      expect(existsSync(resolvedStyles), `${file.relPath} @reference target exists`).toBe(true);

      const nonRefTopLevel = file.topLevelStatements.filter(
        (stmt) => !stmt.header.startsWith('@reference'),
      );
      expect(
        nonRefTopLevel,
        `${file.relPath} should wrap all rules inside @layer components.tasks`,
      ).toEqual([{ kind: 'at-rule', header: '@layer components.tasks' }]);
    }
  });

  it('places @media, forced-colors, and prefers-reduced-motion overrides after base rules in every split stylesheet', () => {
    for (const rel of SPLIT_STYLESHEETS) {
      const parsed = allParsed.find((f) => f.relPath === rel);
      expect(parsed, `${rel} exists`).toBeDefined();

      let sawMedia = false;
      const misorderedBaseRules: string[] = [];
      for (const child of parsed!.layerChildren) {
        if (child.kind === 'media') {
          sawMedia = true;
        } else if (child.kind === 'rule' && sawMedia) {
          misorderedBaseRules.push(child.header);
        }
      }
      expect(
        misorderedBaseRules,
        `${rel} has base style rules after @media overrides`,
      ).toEqual([]);
    }
  });

  it('ensures every Tasks TSX component directly imports every split stylesheet whose classes it renders', () => {
    // Map each class name defined in SPLIT_STYLESHEETS -> owning split stylesheet.
    const classToFile = new Map<string, string>();
    for (const rel of SPLIT_STYLESHEETS) {
      const parsed = allParsed.find((f) => f.relPath === rel)!;
      for (const rule of parsed.rules) {
        for (const match of rule.selector.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
          const cls = match[1]!;
          if (cls === 'notes-editor-host' || cls === 'task-check' || cls === 'task-number') continue;
          if (!classToFile.has(cls)) classToFile.set(cls, rel);
        }
      }
    }
    // `.task-number` is owned by `tasks.css` (list.css only overrides `.tasks-row .task-number`).
    classToFile.set('task-number', 'tasks.css');

    const tsxFiles = collectFiles(tasksDir, '.tsx');
    const missingImports: string[] = [];

    for (const tsxAbs of tsxFiles) {
      const relTsx = relative(tasksDir, tsxAbs).replaceAll('\\', '/');
      const source = readFileSync(tsxAbs, 'utf8');
      const directCssImports = new Set<string>();
      for (const spec of staticRuntimeSpecifiers(tsxAbs)) {
        if (!spec.endsWith('.css')) continue;
        const resolved = resolveLocal(tsxAbs, spec);
        if (resolved) directCssImports.add(relative(tasksDir, resolved).replaceAll('\\', '/'));
      }

      // Inspect JSX className string/template literal values via the TypeScript AST.
      const ast = ts.createSourceFile(tsxAbs, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const renderedClasses = new Set<string>();
      const collectClassString = (text: string) => {
        for (const token of text.split(/\s+/)) {
          if (token) renderedClasses.add(token);
        }
      };
      const visitClassExpr = (node: ts.Node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          collectClassString(node.text);
        } else if (ts.isTemplateExpression(node)) {
          collectClassString(node.head.text);
          for (const span of node.templateSpans) {
            visitClassExpr(span.expression);
            collectClassString(span.literal.text);
          }
        } else {
          ts.forEachChild(node, visitClassExpr);
        }
      };
      const visit = (node: ts.Node) => {
        if (
          ts.isJsxAttribute(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === 'className' &&
          node.initializer
        ) {
          visitClassExpr(node.initializer);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);

      const neededCss = new Set<string>();
      for (const cls of renderedClasses) {
        const owner = classToFile.get(cls);
        if (owner) neededCss.add(owner);
      }

      for (const cssRel of [...neededCss].sort()) {
        if (!directCssImports.has(cssRel)) {
          missingImports.push(`${relTsx} renders classes from ${cssRel} without directly importing it`);
        }
      }
    }

    expect(missingImports).toEqual([]);
  });

  it('keeps lightweight shell and cross-pillar Task modules free of split surface stylesheets', () => {
    const forbidden = new Set(SPLIT_STYLESHEETS.map((rel) => `tasks/${rel}`));
    for (const entry of [
      'workbench/workbench-stub.tsx',
      'workbench/workbench-store.ts',
      'tasks/rail-badge.tsx',
      'tasks/linked-tasks.tsx',
      'tasks/card-primitives.tsx',
    ]) {
      const imports = collectTransitiveStaticRuntimeImports(entry);
      const violations = imports.filter((file) => forbidden.has(file));
      expect(violations, `${entry} transitively imports split Tasks stylesheets`).toEqual([]);
    }
  });
});
