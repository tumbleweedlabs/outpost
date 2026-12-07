import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { indentLess, indentMore, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  detectLineSeparator,
  serializeEditorDoc,
} from './editor-buffer';
import { isMarkdownFile, isPathInNoteFolders, toMarkdownFilename } from './api';
import { handleListPaste, listPaste, transformListPaste } from './list-paste';
import { formatSelection } from './styled-actions';
import { styledMarkdown } from './styled-markdown';
import { BULLET_MARKER_WIDTH_EM, TASK_MARKER_WIDTH_EM, orderedMarkerWidthEm } from './styled-widgets';

interface FixtureEntry {
  file: string;
  lineEnding: 'LF' | 'CRLF' | 'MIXED';
  hasFrontmatter: boolean;
  hasTrailingNewline: boolean;
  hasBOM: boolean;
  description: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = resolve(here, '../../../testdata/obsidian');
const manifest = JSON.parse(readFileSync(resolve(corpusDir, 'manifest.json'), 'utf8')) as {
  fixtures: FixtureEntry[];
};

describe('shared Obsidian fixture corpus round-tripping in CodeMirror 6', () => {
  it('loads the non-empty shared corpus manifest', () => {
    expect(manifest.fixtures.length).toBeGreaterThanOrEqual(5);
  });

  for (const entry of manifest.fixtures) {
    it(`preserves exact bytes, line endings, frontmatter, cursor, selection, and undo across Styled/Raw switches: ${entry.file}`, () => {
      const raw = readFileSync(resolve(corpusDir, entry.file), 'utf8');
      const expectedSep = entry.lineEnding === 'CRLF' ? '\r\n' : '\n';
      expect(detectLineSeparator(raw)).toBe(expectedSep);

      const modeCompartment = new Compartment();
      let state = createMarkdownEditorState({
        doc: raw,
        mode: 'styled',
        modeCompartment,
      });

      // Exact initial buffer round trip (including CRLF, UTF-8 BOM, no trailing newline, YAML comments).
      expect(serializeEditorDoc(state)).toBe(raw);
      expect(state.lineBreak).toBe(expectedSep);

      // Select a range inside the document, switch Styled -> Raw -> Styled, verify preservation.
      const anchor = Math.min(12, state.doc.length);
      const head = Math.min(24, state.doc.length);
      state = state.update({ selection: EditorSelection.range(anchor, head) }).state;

      state = state.update({
        effects: modeCompartment.reconfigure(createRawExtension()),
      }).state;
      expect(state.selection.main.anchor).toBe(anchor);
      expect(state.selection.main.head).toBe(head);
      expect(serializeEditorDoc(state)).toBe(raw);

      state = state.update({
        effects: modeCompartment.reconfigure(createStyledExtension()),
      }).state;
      expect(state.selection.main.anchor).toBe(anchor);
      expect(state.selection.main.head).toBe(head);
      expect(serializeEditorDoc(state)).toBe(raw);

      // Make a surgical edit at the end of the document, switch modes, verify untouched prefix & undo history.
      const insertPos = state.doc.length;
      const addition = `${expectedSep}Surgical edit`;
      // In CodeMirror 6 each line break occupies 1 position in doc.length regardless of LF vs CRLF.
      const expectedHead = insertPos + 1 + 'Surgical edit'.length;
      state = state.update({
        changes: { from: insertPos, to: insertPos, insert: addition },
        selection: { anchor: expectedHead },
      }).state;
      expect(serializeEditorDoc(state)).toBe(raw + addition);
      expect(undoDepth(state)).toBeGreaterThan(0);

      // Switch to Raw mode and undo; verify undo history survives mode switch and restores exact original bytes.
      state = state.update({
        effects: modeCompartment.reconfigure(createRawExtension()),
      }).state;
      expect(undoDepth(state)).toBeGreaterThan(0);
      expect(state.selection.main.head).toBe(expectedHead);

      const undoApplied = undo({
        state,
        dispatch: (tr) => {
          state = tr.state;
        },
      });
      expect(undoApplied).toBe(true);
      expect(serializeEditorDoc(state)).toBe(raw);
      expect(redoDepth(state)).toBeGreaterThan(0);

      // Switch back to Styled mode and redo; verify redo also survives mode switch.
      state = state.update({
        effects: modeCompartment.reconfigure(createStyledExtension()),
      }).state;
      const redoApplied = redo({
        state,
        dispatch: (tr) => {
          state = tr.state;
        },
      });
      expect(redoApplied).toBe(true);
      expect(serializeEditorDoc(state)).toBe(raw + addition);
    });
  }

  it('protects the hidden frontmatter delimiter at the start of the body', () => {
    const raw = '---\r\ntitle: Example\r\n---\r\nHello';
    const mode = new Compartment();
    const styled = createMarkdownEditorState({ doc: raw, mode: 'styled', modeCompartment: mode });
    const start = styled.selection.main.head;
    expect(start).toBe(styled.doc.line(4).from);
    const backspace = { from: start - 1, to: start };
    expect(serializeEditorDoc(styled.update({ changes: backspace, userEvent: 'delete.backward' }).state)).toBe(raw);
    expect(serializeEditorDoc(styled.update({ changes: { from: start, insert: 'Say ' } }).state)).toBe(raw.replace('Hello', 'Say Hello'));

    const rawMode = styled.update({ effects: mode.reconfigure(createRawExtension()) }).state;
    expect(serializeEditorDoc(rawMode.update({ changes: backspace }).state)).toBe(raw.replace('---\r\nHello', '---Hello'));
  });

  it('preserves mixed CRLF and LF line endings untouched', () => {
    const mixed = '---\r\ntitle: Mixed\r\n---\n\nLF paragraph\nCRLF line\r\n';
    const modeCompartment = new Compartment();
    const state = createMarkdownEditorState({ doc: mixed, mode: 'styled', modeCompartment });
    expect(serializeEditorDoc(state)).toBe(mixed);
  });

  it('wraps a backward multiline selection in the CRLF fixture, then undoes it from Raw', () => {
    const raw = readFileSync(resolve(corpusDir, '02-crlf-windows-obsidian.md'), 'utf8');
    const modeCompartment = new Compartment();
    let state = createMarkdownEditorState({ doc: raw, mode: 'styled', modeCompartment });
    const from = state.doc.line(10).from + '> [!warning] '.length;
    const to = state.doc.line(11).from + '> Every line'.length;
    state = state.update({ selection: EditorSelection.range(to, from) }).state;
    expect(formatSelection('highlight')({
      state,
      dispatch: (transaction) => { state = transaction.state; },
    })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(
      raw.replace('Line Endings\r\n> Every line', '==Line Endings\r\n> Every line=='),
    );
    expect(state.selection.main.anchor).toBe(to + 2);
    expect(state.selection.main.head).toBe(from + 2);

    state = state.update({ effects: modeCompartment.reconfigure(createRawExtension()) }).state;
    expect(undo({
      state,
      dispatch: (transaction) => { state = transaction.state; },
    })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(raw);
  });
});

describe('Notes routing and filename helpers', () => {
  it('recognizes Markdown files and Note Folder membership', () => {
    expect(isMarkdownFile('Untitled.md')).toBe(true);
    expect(isMarkdownFile('README.MD')).toBe(true);
    expect(isMarkdownFile('.md')).toBe(false);
    expect(isMarkdownFile('notes.txt')).toBe(false);

    const folders = [{ id: 'itm_notes', name: 'Notes', path: 'Notes' }];
    expect(isPathInNoteFolders('Notes/Untitled.md', folders)).toBe(true);
    expect(isPathInNoteFolders('Notes/Sub/Idea.md', folders)).toBe(true);
    expect(isPathInNoteFolders('Notes Archive/Old.md', folders)).toBe(false);
    expect(isPathInNoteFolders('Files/README.md', folders)).toBe(false);
  });

  it('normalizes inline titles to .md filenames without doubling the extension', () => {
    expect(toMarkdownFilename('Project Plan')).toBe('Project Plan.md');
    expect(toMarkdownFilename('Project Plan.md')).toBe('Project Plan.md');
    expect(toMarkdownFilename('Project Plan.MD')).toBe('Project Plan.md');
    expect(toMarkdownFilename('   ')).toBe('');
  });
});

function makeStyledState(doc: string, selection?: { anchor: number; head?: number }): EditorState {
  const state = createMarkdownEditorState({
    doc,
    mode: 'styled',
    modeCompartment: new Compartment(),
  });
  if (!selection) return state;
  return state.update({
    selection: EditorSelection.range(selection.anchor, selection.head ?? selection.anchor),
  }).state;
}

function applyPaste(state: EditorState, text: string): EditorState | null {
  const insert = transformListPaste(state, text);
  if (!insert) return null;
  const range = state.selection.main;
  return state.update({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + insert.length),
    userEvent: 'input.paste',
  }).state;
}

describe('double-bullet paste prevention in Styled mode', () => {
  it('strips duplicate Markdown and Unicode list markers on empty list and task lines', () => {
    const plainTargets = ['- ', '* ', '+ ', '1. ', '10) '];
    const taskTargets = ['- [ ] ', '- [x] '];
    const plainPastes = [
      '- Buy milk',
      '* Buy milk',
      '+ Buy milk',
      '2. Buy milk',
      '12) Buy milk',
      '• Buy milk',
      '◦ Buy milk',
      '▪ Buy milk',
      '– Buy milk',
      '— Buy milk',
      '•\tBuy milk',
      '•\u00a0Buy milk',
    ];
    const taskPastes = ['- [ ] Buy milk', '- [x] Buy milk', '- [X] Buy milk'];

    for (const target of [...plainTargets, ...taskTargets]) {
      for (const pasted of plainPastes) {
        const state = makeStyledState(target, { anchor: target.length });
        const next = applyPaste(state, pasted);
        expect(next, `target=${JSON.stringify(target)} pasted=${JSON.stringify(pasted)}`).not.toBeNull();
        expect(serializeEditorDoc(next!)).toBe(`${target}Buy milk`);
      }
    }

    // Pasting a task onto an existing task strips the duplicate checkbox cleanly.
    for (const target of taskTargets) {
      for (const pasted of taskPastes) {
        const state = makeStyledState(target, { anchor: target.length });
        const next = applyPaste(state, pasted);
        expect(next, `target=${JSON.stringify(target)} pasted=${JSON.stringify(pasted)}`).not.toBeNull();
        expect(serializeEditorDoc(next!)).toBe(`${target}Buy milk`);
      }
    }

    // Pasting a checklist onto a plain bullet preserves the checkbox instead of dropping it.
    const bulletState = makeStyledState('- ', { anchor: 2 });
    const pastedTasks = applyPaste(bulletState, '- [ ] Buy milk\n- [x] Eggs');
    expect(pastedTasks).not.toBeNull();
    expect(serializeEditorDoc(pastedTasks!)).toBe('- [ ] Buy milk\n- [x] Eggs');
  });

  it('strips duplicate markers when pasting over a selection starting at marker.end, but not when the marker itself is selected', () => {
    const base = '- Old item';
    // Forward selection starting at marker.end (`Old item`).
    const forward = applyPaste(makeStyledState(base, { anchor: 2, head: base.length }), '- New item');
    expect(serializeEditorDoc(forward!)).toBe('- New item');

    // Backward selection ending at marker.end (`Old item`).
    const backward = applyPaste(makeStyledState(base, { anchor: base.length, head: 2 }), '• Replacement');
    expect(serializeEditorDoc(backward!)).toBe('- Replacement');

    // Whole line selected (including `- `): let default paste replace the marker directly.
    expect(transformListPaste(makeStyledState(base, { anchor: 0, head: base.length }), '- Replacement')).toBeNull();

    // Empty caret at marker.end on a non-empty list item: keep paste literal.
    expect(transformListPaste(makeStyledState(base, { anchor: 2 }), '- Prefix')).toBeNull();

    // Caret in the middle of item text: keep paste literal.
    expect(transformListPaste(makeStyledState(base, { anchor: 6 }), '- Mid')).toBeNull();
  });

  it('preserves relative nesting on multi-line pastes across indent levels and blank lines', () => {
    // Top-level target receiving an indented sublist unindents relative to the first line.
    const topState = makeStyledState('- ', { anchor: 2 });
    const topNext = applyPaste(topState, '  - Child A\n    - Grandchild A1\n\n  - Child B\n');
    expect(serializeEditorDoc(topNext!)).toBe('- Child A\n  - Grandchild A1\n\n- Child B\n');

    // Indented target receiving a top-level nested list shifts subsequent lines by target indent.
    const nestedDoc = '- Parent\n  - ';
    const nestedState = makeStyledState(nestedDoc, { anchor: nestedDoc.length });
    const nestedNext = applyPaste(nestedState, '- Alpha\n  - Beta\n- Gamma');
    expect(serializeEditorDoc(nestedNext!)).toBe('- Parent\n  - Alpha\n    - Beta\n  - Gamma');

    // Deeper target receiving a shallower subsequent line steps back cleanly without negative indent.
    const deepDoc = '- Root\n  - Branch\n    - ';
    const deepState = makeStyledState(deepDoc, { anchor: deepDoc.length });
    const deepNext = applyPaste(deepState, '  - Deep\n- Shallower');
    expect(serializeEditorDoc(deepNext!)).toBe('- Root\n  - Branch\n    - Deep\n  - Shallower');

    // Tab-indented pasted list preserves relative nesting columns.
    const tabNext = applyPaste(makeStyledState('  - ', { anchor: 4 }), '\t- First\n\t  - Nested');
    expect(serializeEditorDoc(tabNext!)).toBe('  - First\n    - Nested');
  });

  it('respects CRLF vs LF state.lineBreak and leaves untouched bytes identical per ADR-0012', () => {
    const crlfDoc = '---\r\ntitle: CRLF\r\n---\r\n- \r\n* Kept untouched\r\n';
    const initial = makeStyledState(crlfDoc);
    const state = initial.update({ selection: EditorSelection.cursor(initial.doc.line(4).to) }).state;
    expect(state.lineBreak).toBe('\r\n');
    const next = applyPaste(state, '- One\n  - Two');
    expect(next).not.toBeNull();
    expect(serializeEditorDoc(next!)).toBe('---\r\ntitle: CRLF\r\n---\r\n- One\r\n  - Two\r\n* Kept untouched\r\n');

    const lfDoc = '- \n* Kept\n';
    const lfState = makeStyledState(lfDoc, { anchor: 2 });
    expect(lfState.lineBreak).toBe('\n');
    const lfNext = applyPaste(lfState, '- One\r\n  - Two');
    expect(serializeEditorDoc(lfNext!)).toBe('- One\n  - Two\n* Kept\n');
  });

  it('skips YAML frontmatter, FencedCode, CodeBlock, headings, plain text, non-bullet pastes, and read-only buffers', () => {
    // Inside YAML frontmatter (`- ` in YAML list).
    const fm = '---\ntags:\n  - \n---\nBody\n';
    expect(transformListPaste(makeStyledState(fm, { anchor: fm.indexOf('  - ') + 4 }), '- tag')).toBeNull();

    // Inside FencedCode.
    const fenced = '```md\n- \n```\n';
    expect(transformListPaste(makeStyledState(fenced, { anchor: fenced.indexOf('- ') + 2 }), '- code')).toBeNull();

    // Inside indented CodeBlock (4 spaces without parent list).
    const indentedCode = '    - ';
    expect(transformListPaste(makeStyledState(indentedCode, { anchor: indentedCode.length }), '- code')).toBeNull();

    // Heading, horizontal rule, marker without space, blockquote list, and non-bullet pastes.
    expect(transformListPaste(makeStyledState('# ', { anchor: 2 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('-', { anchor: 1 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('> - ', { anchor: 4 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), 'Plain text')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '---')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '-hyphenated')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '1.5 seconds')).toBeNull();

    // Read-only state.
    const readOnly = createMarkdownEditorState({
      doc: '- ',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: EditorState.readOnly.of(true),
    }).update({ selection: EditorSelection.cursor(2) }).state;
    expect(transformListPaste(readOnly, '- item')).toBeNull();
  });

  it('wires listPaste into Styled mode only and skips non-text attachment pastes', () => {
    expect(styledMarkdown).toContain(listPaste);
    const rawExtensions = createRawExtension();
    expect(Array.isArray(rawExtensions) && rawExtensions.includes(listPaste)).toBe(false);
    expect(Array.isArray(rawExtensions) && rawExtensions.includes(styledMarkdown)).toBe(false);

    // Non-text attachment paste (empty text/plain) returns false and never calls preventDefault.
    let prevented = false;
    let dispatched = false;
    const state = makeStyledState('- ', { anchor: 2 });
    const handledAttachment = handleListPaste(
      {
        defaultPrevented: false,
        clipboardData: { getData: () => '' } as unknown as DataTransfer,
        preventDefault: () => { prevented = true; },
      },
      { state, dispatch: () => { dispatched = true; } },
    );
    expect(handledAttachment).toBe(false);
    expect(prevented).toBe(false);
    expect(dispatched).toBe(false);

    // Plain-text bullet paste prevents default and dispatches the stripped change.
    let updated = state;
    const handledBullet = handleListPaste(
      {
        defaultPrevented: false,
        clipboardData: { getData: (type: string) => (type === 'text/plain' ? '- Clean item' : '') } as unknown as DataTransfer,
        preventDefault: () => { prevented = true; },
      },
      { state: updated, dispatch: (spec) => { updated = updated.update(spec).state; } },
    );
    expect(handledBullet).toBe(true);
    expect(prevented).toBe(true);
    expect(serializeEditorDoc(updated)).toBe('- Clean item');
  });
});

describe('theme-aware cursor styles and hanging indent sizing', () => {
  it('sets theme accent cursor colors in both Styled and Raw EditorView themes and hanging-indent .cm-line overrides in Styled mode', () => {
    const modeCompartment = new Compartment();
    const styled = createMarkdownEditorState({ doc: '- item', mode: 'styled', modeCompartment });
    const styledCSS = styled.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(styledCSS).toContain('border-left-color: var(--accent)');
    expect(styledCSS).toContain('caret-color: var(--accent)');
    expect(styledCSS).toContain('.cm-line.cm-styled-list-line');
    expect(styledCSS).toContain('padding-inline:');
    expect(styledCSS).toContain('text-indent:');

    const raw = styled.update({ effects: modeCompartment.reconfigure(createRawExtension()) }).state;
    const rawCSS = raw.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(rawCSS).toContain('border-left-color: var(--accent)');
    expect(rawCSS).toContain('caret-color: var(--accent)');
    expect(rawCSS).not.toContain('.cm-line.cm-styled-list-line');
  });

  it('scales ordered marker widths for multi-digit numbers and preserves Tab/Shift+Tab and caretAfterLineMarker', () => {
    expect(BULLET_MARKER_WIDTH_EM).toBe(1.5);
    expect(TASK_MARKER_WIDTH_EM).toBe(1.6);
    expect(orderedMarkerWidthEm('1.')).toBe(1.5);
    expect(orderedMarkerWidthEm('10.')).toBeGreaterThan(orderedMarkerWidthEm('1.'));
    expect(orderedMarkerWidthEm('100.')).toBeGreaterThan(orderedMarkerWidthEm('10.'));
    expect(orderedMarkerWidthEm('1000.')).toBeGreaterThan(orderedMarkerWidthEm('100.'));
    expect(orderedMarkerWidthEm('10)')).toBe(orderedMarkerWidthEm('10.'));

    // Caret landing inside leading spaces or marker of a nested list snaps to marker.end without mutating bytes.
    const doc = '- Parent\n  - Child\n  - [ ] Task';
    let state = makeStyledState(doc, { anchor: 9 }); // start of `  - Child`
    expect(state.selection.main.head).toBe(13); // right after `  - `
    expect(serializeEditorDoc(state)).toBe(doc);

    // Shift+Tab (indentLess) and Tab (indentMore) operate cleanly on nested list lines.
    expect(indentLess({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('- Parent\n- Child\n  - [ ] Task');
    expect(indentMore({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(doc);
  });
});
