import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Compartment, EditorSelection } from '@codemirror/state';
import { redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { describe, expect, it } from 'vitest';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  detectLineSeparator,
  serializeEditorDoc,
} from './editor-buffer';
import { isMarkdownFile, isPathInNoteFolders, toMarkdownFilename } from './api';
import { formatSelection } from './styled-actions';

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
