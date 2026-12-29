import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcRoot = dirname(fileURLToPath(import.meta.url));

/**
 * Shell-level chrome mounted outside `<Activity>` slots in WorkspaceChrome /
 * DriveUploads / ToastHost / MailDockedComposerMount. Only these selectors may
 * appear inside `:root:has(...)` / `.workspace:has(...)` / `.workspace-main:has(...)`
 * without a `[data-activity-state="visible"]` scope.
 */
const SHELL_CHROME_SELECTORS = [
  '.workspace-header',
  '.upload-tray',
  '.compose-sheet',
  '.compose-notice',
  '.task-reminder-tray',
  '.calendar-reminder-tray',
] as const;

function walkCssFiles(dir: string): string[] {
  const files: string[] = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, dirent.name);
    if (dirent.isDirectory()) {
      files.push(...walkCssFiles(full));
    } else if (dirent.isFile() && dirent.name.endsWith('.css')) {
      files.push(full);
    }
  }
  return files.sort();
}

/** Strips CSS block comments while preserving line breaks so line numbers stay exact. */
function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Extracts the balanced parenthesized body starting at `openParenIndex`. */
function extractParenBody(
  source: string,
  openParenIndex: number,
): { body: string; closeIndex: number } {
  let depth = 0;
  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { body: source.slice(openParenIndex + 1, i), closeIndex: i };
      }
    }
  }
  return { body: source.slice(openParenIndex + 1), closeIndex: source.length - 1 };
}

/** Splits a selector list by top-level commas (ignoring commas inside `(...)` or `[...]`). */
function splitTopLevelCommas(input: string): string[] {
  const out: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      out.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function isAllowedShellChromeArg(arg: string): boolean {
  const trimmed = arg.replace(/^>\s*/, '').trim();
  return SHELL_CHROME_SELECTORS.some((selector) => {
    if (!trimmed.startsWith(selector)) return false;
    const nextChar = trimmed[selector.length];
    return nextChar === undefined || /[\s.:[#>,+~)]/.test(nextChar);
  });
}

/**
 * Strips `:not(...)` bodies so a negated `[data-activity-state="visible"]`
 * (such as `:not([data-activity-state="visible"])`) cannot satisfy the guard.
 */
function stripNotPseudoArgs(selector: string): string {
  let out = '';
  let i = 0;
  while (i < selector.length) {
    if (selector.slice(i, i + 5).toLowerCase() === ':not(') {
      const { closeIndex } = extractParenBody(selector, i + 4);
      out += ':not()';
      i = closeIndex + 1;
      continue;
    }
    out += selector[i];
    i += 1;
  }
  return out;
}

/**
 * True only when the argument positively scopes descendants under
 * `[data-activity-state="visible"]` (not negated inside `:not(...)`).
 */
function isScopedToVisibleActivity(arg: string): boolean {
  const positive = stripNotPseudoArgs(arg).replace(/^>\s*/, '').trim();
  return /(?:^|[\s>+~(])\[data-activity-state=["']visible["']\](?=[\s>+~.:[#]|$)/.test(positive);
}

/**
 * Finds the start of the compound selector immediately preceding `:has(` (or
 * `:not(:has(`) so we can tell whether `:has(...)` attaches to `:root`,
 * `.workspace`, `.workspace-main`, or nested `&` rather than a descendant such
 * as `.tasks-rail-slot:has(...)` or `.standalone-panel:has(...)`.
 */
function precedingCompoundSelector(source: string, hasIndex: number): string {
  let i = hasIndex - 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i >= 0) {
    const ch = source[i]!;
    if (ch === ')') {
      parenDepth += 1;
    } else if (ch === '(') {
      if (parenDepth === 0) {
        const before = source.slice(Math.max(0, i - 16), i);
        const pseudoMatch = before.match(/:(?:not|is|where)$/i);
        if (pseudoMatch) {
          i -= pseudoMatch[0].length + 1;
          continue;
        }
        break;
      }
      parenDepth -= 1;
    } else if (ch === ']') {
      bracketDepth += 1;
    } else if (ch === '[') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (parenDepth === 0 && bracketDepth === 0 && /[\s,>{};+~]/.test(ch)) {
      break;
    }
    i -= 1;
  }
  return source.slice(i + 1, hasIndex);
}

function targetsShellAncestor(compound: string): boolean {
  return /(?:^|(?<![\w-]))(?::root|\.workspace(?:-main)?)(?![\w-])/.test(compound);
}

/**
 * Returns the active enclosing selector stack (nearest enclosing rule first) at
 * `index`, ignoring `@media`/`@layer`/`@supports` blocks, so CSS-nested
 * `&:has(...)` rules inside `:root { ... }` or `.workspace { ... }` are checked.
 */
function enclosingSelectorHeaders(source: string, index: number): string[] {
  const stack: Array<{ header: string; isAtRule: boolean }> = [];
  let segStart = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < index; i += 1) {
    const ch = source[i]!;
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === '{') {
        const header = source.slice(segStart, i).trim();
        stack.push({ header, isAtRule: header.startsWith('@') });
        segStart = i + 1;
      } else if (ch === '}') {
        stack.pop();
        segStart = i + 1;
      } else if (ch === ';') {
        segStart = i + 1;
      }
    }
  }
  return stack.filter((entry) => !entry.isAtRule).map((entry) => entry.header);
}

function nestedParentTargetsShellAncestor(source: string, hasIndex: number): string | null {
  const headers = enclosingSelectorHeaders(source, hasIndex);
  const nearest = headers[headers.length - 1];
  if (!nearest) return null;
  for (const part of splitTopLevelCommas(nearest)) {
    // Check the rightmost compound selector of the parent rule.
    const trimmed = part.trim();
    const lastSegment = trimmed.split(/[\s>+~]+/).at(-1) ?? '';
    if (targetsShellAncestor(lastSegment)) {
      return lastSegment;
    }
  }
  return null;
}

/**
 * Scans CSS source for `:has(...)` rules attached directly to `:root`,
 * `.workspace`, or `.workspace-main` (including CSS-nested `&:has(...)`) that
 * are neither positively scoped to `[data-activity-state="visible"]` nor
 * targeting allowlisted shell-level chrome outside `<Activity>`.
 */
export function scanCssForUnscopedActivityHas(relPath: string, source: string): string[] {
  const stripped = stripCssComments(source);
  const violations: string[] = [];
  const hasRe = /:has\(/g;

  for (const match of stripped.matchAll(hasRe)) {
    const hasIndex = match.index ?? 0;
    const compound = precedingCompoundSelector(stripped, hasIndex);
    let targetLabel = compound.trim();

    if (!targetsShellAncestor(compound)) {
      if (compound.includes('&')) {
        const inherited = nestedParentTargetsShellAncestor(stripped, hasIndex);
        if (!inherited) continue;
        targetLabel = `${inherited} (${compound.trim()})`;
      } else {
        continue;
      }
    }

    const openParenIndex = hasIndex + 4;
    const { body } = extractParenBody(stripped, openParenIndex);
    const args = splitTopLevelCommas(body);
    const unscopedArgs = args.filter(
      (arg) => !isScopedToVisibleActivity(arg) && !isAllowedShellChromeArg(arg),
    );

    if (unscopedArgs.length > 0) {
      const line = lineNumberAt(stripped, hasIndex);
      violations.push(
        `${relPath}:${line}: unscoped :has(${body.replace(/\s+/g, ' ').trim()}) on ${targetLabel} — scope App/content selectors with [data-activity-state="visible"]`,
      );
    }
  }

  return violations;
}

describe('Activity CSS :has() scoping guard', () => {
  it('requires every :has() rule on :root, .workspace, or .workspace-main across web/src/** to scope App/content selectors to [data-activity-state="visible"]', () => {
    const violations: string[] = [];
    for (const file of walkCssFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      violations.push(...scanCssForUnscopedActivityHas(rel, readFileSync(file, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  it('catches unscoped, negated, and CSS-nested :has() rules targeting :root, .workspace, and .workspace-main while allowing scoped and shell-chrome rules', () => {
    expect(
      scanCssForUnscopedActivityHas(
        'fake/bad.css',
        `
        .workspace:has(.calendar-time-scroll) { block-size: 100dvh; }
        .workspace-main:has([data-pillar="drive"] .notes-editor-surface) { min-block-size: 0; }
        :root[data-surface="phone"]:has(.notes-workspace[data-phone-screen="note"]) .rail { display: none; }
        :root:not([data-surface="phone"]) .workspace:has([data-bar-layout="panes"], [data-activity-state="visible"] .ok) { block-size: 100dvh; }
        .workspace:has(:not([data-activity-state="visible"]) .tasks-board) { block-size: 100dvh; }
        .workspace { &:has(.tasks-board) { block-size: 100dvh; } }
        `,
      ),
    ).toEqual([
      'fake/bad.css:2: unscoped :has(.calendar-time-scroll) on .workspace — scope App/content selectors with [data-activity-state="visible"]',
      'fake/bad.css:3: unscoped :has([data-pillar="drive"] .notes-editor-surface) on .workspace-main — scope App/content selectors with [data-activity-state="visible"]',
      'fake/bad.css:4: unscoped :has(.notes-workspace[data-phone-screen="note"]) on :root[data-surface="phone"] — scope App/content selectors with [data-activity-state="visible"]',
      'fake/bad.css:5: unscoped :has([data-bar-layout="panes"], [data-activity-state="visible"] .ok) on .workspace — scope App/content selectors with [data-activity-state="visible"]',
      'fake/bad.css:6: unscoped :has(:not([data-activity-state="visible"]) .tasks-board) on .workspace — scope App/content selectors with [data-activity-state="visible"]',
      'fake/bad.css:7: unscoped :has(.tasks-board) on .workspace (&) — scope App/content selectors with [data-activity-state="visible"]',
    ]);

    expect(
      scanCssForUnscopedActivityHas(
        'fake/good.css',
        `
        .workspace:has([data-activity-state="visible"] .calendar-time-scroll) { block-size: 100dvh; }
        .workspace-main:has([data-activity-state="visible"] [data-pillar="drive"] .notes-editor-surface) { min-block-size: 0; }
        :root[data-surface="phone"]:has([data-activity-state="visible"] .notes-workspace[data-phone-screen="note"]) .rail { display: none; }
        :root:has(.upload-tray) { --upload-tray-offset: 3.75rem; }
        :root[data-surface="phone"]:not(:has(.workspace-header)) { --workspace-sticky-top: 0px; }
        :root[data-surface="phone"] .tasks-surface:has(.tasks-board) { overflow: visible; }
        .workspace { &:has([data-activity-state="visible"] .tasks-board) { block-size: 100dvh; } }
        `,
      ),
    ).toEqual([]);
  });
});
