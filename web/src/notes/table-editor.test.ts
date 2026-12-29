import { redo, undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state';
import { Decoration } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import {
  createMarkdownEditorState,
  createRawExtension,
  externalSync,
  serializeEditorDoc,
} from './editor-buffer';
import { formatSelection, insertLink, setBlockStyle } from './format-commands';
import { insertItemLinkTrigger } from './item-link-autocomplete';
import { createStandaloneMarkdownState } from './markdown-editor';
import { TableWidget } from './styled-widgets';
import {
  applyInlineFormatToCellText,
  buildAppendRowTransactionSpec,
  buildCellEditTransactionSpec,
  buildDeleteColumnTransactionSpec,
  buildDeleteRowTransactionSpec,
  buildDeleteTableTransactionSpec,
  buildExitTableTransactionSpec,
  buildInsertColumnLeftTransactionSpec,
  buildInsertColumnRightTransactionSpec,
  buildInsertRowAboveTransactionSpec,
  buildInsertRowBelowTransactionSpec,
  buildSetColumnAlignmentTransactionSpec,
  interactiveTableEditorEnabled,
  isInteractiveTableNode,
  isPosInInteractiveTable,
  isSelectionInInteractiveTable,
  resolveTableKeyAction,
  tableEditorField,
  TableEditorWidget,
  tableToggleModeFacet,
  type TableEntry,
} from './table-editor';
import { hasFormattedInlinePreview, parseTableCellInline } from './table-cell-markdown';
import { getTableCellText } from './table-model';
import { finishParse } from './test-parse';

const SAMPLE_TABLE = ['| Key   | Value |', '| :---- | ----: |', '| eol   | crlf  |'].join('\n');

function collectTableEditorWidgets(
  state: EditorState,
): Array<{ from: number; to: number; widget: TableEditorWidget }> {
  const field = state.field(tableEditorField, false);
  if (!field) return [];
  const out: Array<{ from: number; to: number; widget: TableEditorWidget }> = [];
  const cursor = field.decorations.iter();
  while (cursor.value) {
    const widget = cursor.value.spec.widget;
    if (widget instanceof TableEditorWidget) {
      out.push({ from: cursor.from, to: cursor.to, widget });
    }
    cursor.next();
  }
  return out;
}

function hasReadOnlyTableWidget(state: EditorState): boolean {
  let found = false;
  // Check EditorView.decorations facet providers via StateField iteration:
  // when interactiveTableEditorEnabled is false, idleWidgets produces a TableWidget.
  for (const field of [tableEditorField]) {
    if (state.field(field, false)) return false;
  }
  const tree = syntaxTree(state);
  tree.iterate({
    enter({ name }) {
      if (name === 'Table') found = true;
    },
  });
  return found && !state.facet(interactiveTableEditorEnabled);
}

function makeNotesState(
  doc: string,
  options: { mode?: 'styled' | 'raw'; readOnly?: boolean; onToggleMode?: () => void } = {},
) {
  const modeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const state = finishParse(
    createMarkdownEditorState({
      doc,
      mode: options.mode ?? 'styled',
      modeCompartment,
      onToggleMode: options.onToggleMode,
      resourceExtensions: readOnlyCompartment.of([
        EditorState.readOnly.of(Boolean(options.readOnly)),
      ]),
    }),
  );
  return { state, modeCompartment, readOnlyCompartment };
}

function runHistoryCommand(state: EditorState, command: typeof undo): EditorState {
  let next = state;
  command({
    state,
    dispatch(tr) {
      next = finishParse(tr.state);
    },
  });
  return next;
}

describe('table-editor: surface scoping and StateField behavior', () => {
  it('activates interactive TableEditorWidget in Notes Styled mode and keeps it active even when selection enters the table', () => {
    const doc = `Before\n\n${SAMPLE_TABLE}\n\nAfter`;
    const { state } = makeNotesState(doc);

    expect(state.facet(interactiveTableEditorEnabled)).toBe(true);
    const widgets = collectTableEditorWidgets(state);
    expect(widgets).toHaveLength(1);
    const { from, to, widget } = widgets[0]!;
    expect(widget.ignoreEvent()).toBe(true);
    expect(widget.readOnly).toBe(false);
    expect(getTableCellText(widget.model, 1, 1)).toBe('crlf');

    // Moving selection inside the table must NOT fall back to raw Markdown.
    const moved = state.update({ selection: EditorSelection.cursor(from + 4) }).state;
    const afterMove = collectTableEditorWidgets(moved);
    expect(afterMove).toHaveLength(1);
    expect(afterMove[0]!.widget.tableID).toBe(widget.tableID);
    expect(afterMove[0]!.from).toBe(from);
    expect(afterMove[0]!.to).toBe(to);
  });

  it('activates interactive TableEditorWidget in Scratchpad and Workbench, while Task descriptions keep TableWidget', () => {
    const scratchpad = finishParse(
      createStandaloneMarkdownState({
        doc: SAMPLE_TABLE,
        surface: 'scratchpad',
      }),
    );
    expect(scratchpad.facet(interactiveTableEditorEnabled)).toBe(true);
    expect(collectTableEditorWidgets(scratchpad)).toHaveLength(1);

    const workbench = finishParse(
      createStandaloneMarkdownState({
        doc: SAMPLE_TABLE,
        surface: 'workbench',
      }),
    );
    expect(workbench.facet(interactiveTableEditorEnabled)).toBe(true);
    expect(collectTableEditorWidgets(workbench)).toHaveLength(1);

    const task = finishParse(
      createStandaloneMarkdownState({
        doc: SAMPLE_TABLE,
        surface: 'task',
      }),
    );
    expect(task.facet(interactiveTableEditorEnabled)).toBe(false);
    expect(collectTableEditorWidgets(task)).toHaveLength(0);
    expect(hasReadOnlyTableWidget(task)).toBe(true);
    // Ensure TableWidget class itself remains intact and constructible for Task descriptions.
    expect(new TableWidget({ from: 0, cells: ['Key'] }, [], ['start'])).toBeInstanceOf(TableWidget);
  });

  it('does not render TableEditorWidget in Raw mode or inside code fences or blockquotes', () => {
    const raw = makeNotesState(SAMPLE_TABLE, { mode: 'raw' }).state;
    expect(collectTableEditorWidgets(raw)).toHaveLength(0);

    const fencedAndQuoted = makeNotesState(
      [
        '```markdown',
        SAMPLE_TABLE,
        '```',
        '',
        '> | A | B |',
        '> | --- | --- |',
        '> | 1 | 2 |',
      ].join('\n'),
    ).state;
    expect(collectTableEditorWidgets(fencedAndQuoted)).toHaveLength(0);

    // Blockquote-nested tables are declined by `isInteractiveTableNode` so `idleWidgets` keeps drawing them.
    let quotedTableFound = false;
    syntaxTree(fencedAndQuoted).iterate({
      enter({ name, node }) {
        if (name === 'Table') {
          quotedTableFound = true;
          expect(isInteractiveTableNode(fencedAndQuoted, node)).toBe(false);
        }
      },
    });
    expect(quotedTableFound).toBe(true);
  });

  it('preserves stable tableID across edits above the table, edits inside the table, and multiple tables', () => {
    const secondTable = '| X | Y |\n| --- | --- |\n| 1 | 2 |';
    const doc = `Intro\n\n${SAMPLE_TABLE}\n\nMiddle\n\n${secondTable}`;
    let { state } = makeNotesState(doc);

    const initial = state.field(tableEditorField).tables;
    expect(initial).toHaveLength(2);
    const [firstID, secondID] = [initial[0]!.id, initial[1]!.id];
    expect(firstID).not.toBe(secondID);

    // Edit prose above table 1: both tables shift offsets but keep their stable IDs.
    state = finishParse(state.update({ changes: { from: 0, insert: 'Prepended line\n' } }).state);
    const afterPrepend = state.field(tableEditorField).tables;
    expect(afterPrepend.map((t) => t.id)).toEqual([firstID, secondID]);

    // Edit cell inside table 1: both tables still keep their exact IDs.
    const editSpec = buildCellEditTransactionSpec(state, afterPrepend[0]!, 1, 1, 'lf', {
      isolateBefore: true,
    });
    expect(editSpec).not.toBeNull();
    state = finishParse(state.update(editSpec!).state);
    const afterCellEdit = state.field(tableEditorField).tables;
    expect(afterCellEdit.map((t) => t.id)).toEqual([firstID, secondID]);
    expect(getTableCellText(afterCellEdit[0]!.model, 1, 1)).toBe('lf');
    expect(getTableCellText(afterCellEdit[1]!.model, 1, 1)).toBe('2');
  });

  it('handles external sync updates and dynamic readOnly compartment switches cleanly', () => {
    const doc = `Notes\n\n${SAMPLE_TABLE}`;
    const { state: startState, readOnlyCompartment } = makeNotesState(doc);
    let state = startState;
    const originalID = state.field(tableEditorField).tables[0]!.id;

    // Simulate external SSE / sibling-tab update (externalSync + addToHistory: false).
    const crlfIndex = state.doc.toString().indexOf('crlf');
    state = finishParse(
      state.update({
        changes: { from: crlfIndex, to: crlfIndex + 4, insert: 'remote' },
        annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
      }).state,
    );

    const syncedTable = state.field(tableEditorField).tables[0]!;
    expect(syncedTable.id).toBe(originalID);
    expect(getTableCellText(syncedTable.model, 1, 1)).toBe('remote');

    // Toggle readOnly dynamically -> widget updates readOnly flag while preserving tableID.
    state = state.update({
      effects: readOnlyCompartment.reconfigure([EditorState.readOnly.of(true)]),
    }).state;
    const roWidgets = collectTableEditorWidgets(state);
    expect(roWidgets).toHaveLength(1);
    expect(roWidgets[0]!.widget.readOnly).toBe(true);
    expect(roWidgets[0]!.widget.tableID).toBe(originalID);

    // Edits and row appends are blocked while readOnly.
    expect(
      buildCellEditTransactionSpec(
        state,
        state.field(tableEditorField).tables[0]!,
        1,
        1,
        'blocked',
      ),
    ).toBeNull();
    expect(
      buildAppendRowTransactionSpec(state, state.field(tableEditorField).tables[0]!),
    ).toBeNull();
  });
});

describe('table-editor: keyboard navigation state machine', () => {
  it('handles Tab, Shift+Tab, Enter, Shift+Enter, Arrow keys, and Escape accurately', () => {
    // 2 rows (header + 1 body), 2 cols.
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: false,
        row: 0,
        col: 0,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'move', row: 0, col: 1, caret: 'end' });
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: false,
        row: 0,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'move', row: 1, col: 0, caret: 'end' });
    // Tab on last cell appends a new row when writable, or exits when readOnly.
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'append-row', col: 0 });
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: true,
        caret: null,
      }),
    ).toEqual({ type: 'exit', direction: 'after' });

    // Shift+Tab moves backward and exits above from (0, 0).
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: true,
        row: 1,
        col: 0,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'move', row: 0, col: 1, caret: 'end' });
    expect(
      resolveTableKeyAction({
        key: 'Tab',
        shiftKey: true,
        row: 0,
        col: 0,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'exit', direction: 'before' });

    // Enter moves down same column, appends from last row (unless readOnly); Shift+Enter moves up.
    expect(
      resolveTableKeyAction({
        key: 'Enter',
        shiftKey: false,
        row: 0,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'move', row: 1, col: 1, caret: 'end' });
    expect(
      resolveTableKeyAction({
        key: 'Enter',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'append-row', col: 1 });
    expect(
      resolveTableKeyAction({
        key: 'Enter',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: true,
        caret: null,
      }),
    ).toEqual({ type: 'noop' });
    expect(
      resolveTableKeyAction({
        key: 'Enter',
        shiftKey: true,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'move', row: 0, col: 1, caret: 'end' });
    expect(
      resolveTableKeyAction({
        key: 'Enter',
        shiftKey: true,
        row: 0,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'noop' });

    // ArrowLeft / ArrowRight move only at collapsed text boundaries.
    expect(
      resolveTableKeyAction({
        key: 'ArrowLeft',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: { start: 0, end: 0, length: 4, collapsed: true },
      }),
    ).toEqual({ type: 'move', row: 1, col: 0, caret: 'end' });
    expect(
      resolveTableKeyAction({
        key: 'ArrowLeft',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: { start: 2, end: 2, length: 4, collapsed: true },
      }),
    ).toBeNull();
    expect(
      resolveTableKeyAction({
        key: 'ArrowLeft',
        shiftKey: false,
        row: 1,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: { start: 0, end: 2, length: 4, collapsed: false },
      }),
    ).toBeNull();
    expect(
      resolveTableKeyAction({
        key: 'ArrowRight',
        shiftKey: false,
        row: 0,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: { start: 5, end: 5, length: 5, collapsed: true },
      }),
    ).toEqual({ type: 'move', row: 1, col: 0, caret: 'start' });

    // ArrowUp on row 0, ArrowDown on last row, and Escape exit cleanly.
    expect(
      resolveTableKeyAction({
        key: 'ArrowUp',
        shiftKey: false,
        row: 0,
        col: 0,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'exit', direction: 'before' });
    expect(
      resolveTableKeyAction({
        key: 'ArrowDown',
        shiftKey: false,
        row: 1,
        col: 0,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'exit', direction: 'after' });
    expect(
      resolveTableKeyAction({
        key: 'Escape',
        shiftKey: false,
        row: 0,
        col: 1,
        rows: 2,
        cols: 2,
        readOnly: false,
        caret: null,
      }),
    ).toEqual({ type: 'exit', direction: 'after' });
  });
});

describe('table-editor: Undo/Redo history, CRLF preservation, Raw parity, and exit prose', () => {
  it('commits isolated Undo/Redo steps for cell edits and row appends while preserving CRLF and untouched cells', () => {
    const crlfDoc = '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | crlf  |';
    let { state } = makeNotesState(crlfDoc);

    const entry = (): TableEntry => state.field(tableEditorField).tables[0]!;

    // Continuous typing in one cell ('a' -> 'a|' -> 'a|b') groups into a single Undo step.
    state = finishParse(
      state.update(
        buildCellEditTransactionSpec(state, entry(), 1, 1, 'a', { isolateBefore: true })!,
      ).state,
    );
    state = finishParse(
      state.update(
        buildCellEditTransactionSpec(state, entry(), 1, 1, 'a|', { isolateBefore: false })!,
      ).state,
    );
    state = finishParse(
      state.update(
        buildCellEditTransactionSpec(state, entry(), 1, 1, 'a|b', { isolateBefore: false })!,
      ).state,
    );
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |',
    );

    // Append row -> isolated step 2.
    const append = buildAppendRowTransactionSpec(state, entry(), 0)!;
    state = finishParse(state.update(append.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |\r\n|  |  |',
    );

    // Edit new row cell (2, 0) -> isolated step 3.
    state = finishParse(
      state.update(
        buildCellEditTransactionSpec(state, entry(), 2, 0, 'fresh', { isolateBefore: true })!,
      ).state,
    );
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |\r\n| fresh |  |',
    );

    // Undo 3 -> clears "fresh".
    state = runHistoryCommand(state, undo);
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |\r\n|  |  |',
    );

    // Undo 2 -> removes appended row.
    state = runHistoryCommand(state, undo);
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |',
    );

    // Undo 1 -> restores original CRLF document byte-for-byte.
    state = runHistoryCommand(state, undo);
    expect(serializeEditorDoc(state)).toBe(crlfDoc);

    // Redo restores step-by-step.
    state = runHistoryCommand(state, redo);
    expect(serializeEditorDoc(state)).toBe(
      '# Heading\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | a\\|b |',
    );
  });

  it('inserts a blank separator line when exiting below a table at EOF so following text is a Paragraph', () => {
    let { state } = makeNotesState(SAMPLE_TABLE);
    const table = state.field(tableEditorField).tables[0]!;

    state = finishParse(
      state.update(buildExitTableTransactionSpec(state, table.from, table.to, 'after')).state,
    );
    expect(serializeEditorDoc(state)).toBe(`${SAMPLE_TABLE}\n\n`);
    expect(state.selection.main.head).toBe(state.doc.length);

    // Typing after exiting must parse as a Paragraph, NOT as a TableRow.
    state = finishParse(
      state.update({ changes: { from: state.selection.main.head, insert: 'After table' } }).state,
    );
    const nodeNames: string[] = [];
    syntaxTree(state).iterate({
      enter({ name }) {
        if (name === 'Table' || name === 'Paragraph' || name === 'TableRow') nodeNames.push(name);
      },
    });
    expect(nodeNames).toEqual(['Table', 'TableRow', 'Paragraph']);
  });

  it('inserts a blank line above when exiting upward from a table at the top of a document or right after frontmatter', () => {
    let { state } = makeNotesState(SAMPLE_TABLE);
    const table = state.field(tableEditorField).tables[0]!;

    state = finishParse(
      state.update(buildExitTableTransactionSpec(state, table.from, table.to, 'before')).state,
    );
    expect(serializeEditorDoc(state)).toBe(`\n\n${SAMPLE_TABLE}`);
    expect(state.selection.main.head).toBe(0);

    state = finishParse(state.update({ changes: { from: 0, insert: 'Top prose' } }).state);
    expect(serializeEditorDoc(state)).toBe(`Top prose\n\n${SAMPLE_TABLE}`);
    expect(state.field(tableEditorField).tables).toHaveLength(1);

    // Table directly after frontmatter with no preceding body line also gets a clean line above.
    const fmDoc = `---\ntitle: FM\n---\n${SAMPLE_TABLE}`;
    let { state: fmState } = makeNotesState(fmDoc);
    const fmTable = fmState.field(tableEditorField).tables[0]!;
    fmState = finishParse(
      fmState.update(buildExitTableTransactionSpec(fmState, fmTable.from, fmTable.to, 'before'))
        .state,
    );
    expect(serializeEditorDoc(fmState)).toBe(`---\ntitle: FM\n---\n\n\n${SAMPLE_TABLE}`);
    expect(fmState.selection.main.head).toBe(fmTable.from);
  });

  it('redirects bare CodeMirror typing at table start/end edges into clean prose instead of corrupting the table', () => {
    const { state: base } = makeNotesState(SAMPLE_TABLE);
    const table = base.field(tableEditorField).tables[0]!;

    // Typing at table.from creates a paragraph above instead of "x| Key | Value |".
    const atStart = base.update({ selection: EditorSelection.cursor(table.from) }).state;
    const typedStart = finishParse(
      atStart.update({
        changes: { from: table.from, insert: 'x' },
        userEvent: 'input.type',
      }).state,
    );
    expect(serializeEditorDoc(typedStart)).toBe(`x\n\n${SAMPLE_TABLE}`);
    expect(typedStart.field(tableEditorField).tables).toHaveLength(1);

    // Typing at table.to creates a paragraph below instead of vanishing into extraRaw.
    const atEnd = base.update({ selection: EditorSelection.cursor(table.to) }).state;
    const typedEnd = finishParse(
      atEnd.update({
        changes: { from: table.to, insert: 'x' },
        userEvent: 'input.type',
      }).state,
    );
    expect(serializeEditorDoc(typedEnd)).toBe(`${SAMPLE_TABLE}\n\nx`);
    expect(typedEnd.field(tableEditorField).tables).toHaveLength(1);
  });

  it('does not insert extra lines when exiting below in readOnly mode or when prose already follows', () => {
    const withProse = `Above\n\n${SAMPLE_TABLE}\n\nBelow prose`;
    let { state } = makeNotesState(withProse);
    const table = state.field(tableEditorField).tables[0]!;

    const below = state.update(
      buildExitTableTransactionSpec(state, table.from, table.to, 'after'),
    ).state;
    expect(serializeEditorDoc(below)).toBe(withProse);
    expect(below.doc.lineAt(below.selection.main.head).text).toBe('Below prose');

    const above = state.update(
      buildExitTableTransactionSpec(state, table.from, table.to, 'before'),
    ).state;
    expect(serializeEditorDoc(above)).toBe(withProse);
    expect(above.doc.lineAt(above.selection.main.head).text).toBe('');

    const ro = makeNotesState(SAMPLE_TABLE, { readOnly: true }).state;
    const roTable = ro.field(tableEditorField).tables[0]!;
    const roExit = ro.update(
      buildExitTableTransactionSpec(ro, roTable.from, roTable.to, 'after'),
    ).state;
    expect(serializeEditorDoc(roExit)).toBe(SAMPLE_TABLE);
  });

  it('switches cleanly to Raw mode preserving exact valid GFM Markdown and cell cursor position', () => {
    let toggled = 0;
    const { state: initialState, modeCompartment } = makeNotesState(SAMPLE_TABLE, {
      onToggleMode: () => {
        toggled++;
      },
    });
    expect(initialState.facet(tableToggleModeFacet)).toBeTypeOf('function');
    initialState.facet(tableToggleModeFacet)?.();
    expect(toggled).toBe(1);

    const entry = initialState.field(tableEditorField).tables[0]!;
    const edited = initialState.update(
      buildCellEditTransactionSpec(initialState, entry, 1, 1, 'updated', { isolateBefore: true })!,
    ).state;

    const raw = edited.update({
      effects: modeCompartment.reconfigure(createRawExtension()),
    }).state;
    expect(collectTableEditorWidgets(raw)).toHaveLength(0);
    expect(serializeEditorDoc(raw)).toBe(
      '| Key   | Value |\n| :---- | ----: |\n| eol   | updated |',
    );
    const head = raw.selection.main.head;
    expect(raw.sliceDoc(head, head + 7)).toBe('updated');
  });

  it('uses Decoration.replace block widgets with eq() sensitivity to range, readOnly, and source', () => {
    const { state } = makeNotesState(SAMPLE_TABLE);
    const field = state.field(tableEditorField);
    const iter = field.decorations.iter();
    expect(iter.value).toBeInstanceOf(Decoration);
    expect(iter.value!.spec.block).toBe(true);
    const widget = iter.value!.spec.widget as TableEditorWidget;
    expect(widget.eq(widget)).toBe(true);
    expect(
      widget.eq(
        new TableEditorWidget(
          widget.tableID,
          widget.from,
          widget.to,
          widget.source,
          widget.model,
          true,
        ),
      ),
    ).toBe(false);
    expect(
      widget.eq(
        new TableEditorWidget(
          widget.tableID + 1,
          widget.from,
          widget.to,
          widget.source,
          widget.model,
          false,
        ),
      ),
    ).toBe(false);
  });
});

describe('table-editor: structural row/column/alignment/delete TransactionSpecs & atomic Undo/Redo', () => {
  it('commits row insert/delete, column insert/delete, and column alignment as atomic Undo/Redo steps preserving untouched rows and CRLF', () => {
    const crlfDoc = '# Spec\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | crlf  |';
    let { state } = makeNotesState(crlfDoc);
    const entry = (): TableEntry => state.field(tableEditorField).tables[0]!;

    // 1. Insert row below header (row 0) -> lands at row 1.
    const rBelow = buildInsertRowBelowTransactionSpec(state, entry(), 0, 1)!;
    expect(rBelow.targetRow).toBe(1);
    expect(rBelow.targetCol).toBe(1);
    state = finishParse(state.update(rBelow.spec).state);
    const afterInsertBelow = serializeEditorDoc(state);
    expect(afterInsertBelow).toBe(
      '# Spec\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n|  |  |\r\n| eol   | crlf  |',
    );

    // 2. Insert row above body row 2 -> lands at row 2.
    const rAbove = buildInsertRowAboveTransactionSpec(state, entry(), 2, 0)!;
    expect(rAbove.targetRow).toBe(2);
    state = finishParse(state.update(rAbove.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Spec\r\n\r\n| Key   | Value |\r\n| :---- | ----: |\r\n|  |  |\r\n|  |  |\r\n| eol   | crlf  |',
    );

    // Header row cannot insert above or delete.
    expect(buildInsertRowAboveTransactionSpec(state, entry(), 0, 0)).toBeNull();
    expect(buildDeleteRowTransactionSpec(state, entry(), 0, 0)).toBeNull();

    // 3. Delete body row 2 -> returns to 2 body rows.
    const rDel = buildDeleteRowTransactionSpec(state, entry(), 2, 0)!;
    expect(rDel.targetRow).toBe(2);
    state = finishParse(state.update(rDel.spec).state);
    expect(serializeEditorDoc(state)).toBe(afterInsertBelow);

    // 4. Insert column right of col 0 -> new middle column at col 1.
    const cRight = buildInsertColumnRightTransactionSpec(state, entry(), 0, 0)!;
    expect(cRight.targetCol).toBe(1);
    state = finishParse(state.update(cRight.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Spec\r\n\r\n| Key   |  | Value |\r\n| :---- | --- | ----: |\r\n|  |  |  |\r\n| eol   |  | crlf  |',
    );

    // 5. Set middle column alignment to center -> only delimiter col 1 changes.
    const alignCenter = buildSetColumnAlignmentTransactionSpec(state, entry(), 0, 1, 'center')!;
    state = finishParse(state.update(alignCenter.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Spec\r\n\r\n| Key   |  | Value |\r\n| :---- | :---: | ----: |\r\n|  |  |  |\r\n| eol   |  | crlf  |',
    );

    // 6. Insert column left of col 0.
    const cLeft = buildInsertColumnLeftTransactionSpec(state, entry(), 1, 0)!;
    expect(cLeft.targetCol).toBe(0);
    state = finishParse(state.update(cLeft.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Spec\r\n\r\n|  | Key   |  | Value |\r\n| --- | :---- | :---: | ----: |\r\n|  |  |  |  |\r\n|  | eol   |  | crlf  |',
    );

    // 7. Delete col 0 -> restores 3-column table.
    const cDel = buildDeleteColumnTransactionSpec(state, entry(), 1, 0)!;
    expect(cDel.targetCol).toBe(0);
    state = finishParse(state.update(cDel.spec).state);
    expect(serializeEditorDoc(state)).toBe(
      '# Spec\r\n\r\n| Key   |  | Value |\r\n| :---- | :---: | ----: |\r\n|  |  |  |\r\n| eol   |  | crlf  |',
    );

    // Undo all 7 structural steps one by one back to original CRLF bytes.
    for (let i = 0; i < 7; i++) {
      state = runHistoryCommand(state, undo);
    }
    expect(serializeEditorDoc(state)).toBe(crlfDoc);

    // Redo restores the first step cleanly.
    state = runHistoryCommand(state, redo);
    expect(serializeEditorDoc(state)).toBe(afterInsertBelow);
  });

  it('blocks deleting the last column and blocks all structural mutations in readOnly mode', () => {
    const oneCol = '| Only |\n| --- |\n| val |';
    const { state: writableOne } = makeNotesState(oneCol);
    const oneEntry = writableOne.field(tableEditorField).tables[0]!;
    expect(buildDeleteColumnTransactionSpec(writableOne, oneEntry, 0, 0)).toBeNull();

    const { state: roState } = makeNotesState(SAMPLE_TABLE, { readOnly: true });
    const roEntry = roState.field(tableEditorField).tables[0]!;
    expect(buildInsertRowAboveTransactionSpec(roState, roEntry, 1, 0)).toBeNull();
    expect(buildInsertRowBelowTransactionSpec(roState, roEntry, 0, 0)).toBeNull();
    expect(buildDeleteRowTransactionSpec(roState, roEntry, 1, 0)).toBeNull();
    expect(buildInsertColumnLeftTransactionSpec(roState, roEntry, 0, 0)).toBeNull();
    expect(buildInsertColumnRightTransactionSpec(roState, roEntry, 0, 0)).toBeNull();
    expect(buildDeleteColumnTransactionSpec(roState, roEntry, 0, 0)).toBeNull();
    expect(buildSetColumnAlignmentTransactionSpec(roState, roEntry, 0, 0, 'center')).toBeNull();
    expect(buildDeleteTableTransactionSpec(roState, roEntry.from, roEntry.to)).toBeNull();
  });

  it('deletes the entire table cleanly across surrounding prose, frontmatter, and EOF with single-step Undo', () => {
    // Between prose with blank lines -> collapses cleanly to a single blank line.
    const between = `Above\n\n${SAMPLE_TABLE}\n\nBelow`;
    let { state } = makeNotesState(between);
    let table = state.field(tableEditorField).tables[0]!;
    state = finishParse(
      state.update(buildDeleteTableTransactionSpec(state, table.from, table.to)!).state,
    );
    expect(serializeEditorDoc(state)).toBe('Above\n\nBelow');
    expect(state.field(tableEditorField).tables).toHaveLength(0);
    state = runHistoryCommand(state, undo);
    expect(serializeEditorDoc(state)).toBe(between);

    // Table directly after YAML frontmatter -> frontmatter stays untouched.
    const afterFm = `---\ntitle: Keep\n---\n${SAMPLE_TABLE}`;
    let { state: fmState } = makeNotesState(afterFm);
    table = fmState.field(tableEditorField).tables[0]!;
    fmState = finishParse(
      fmState.update(buildDeleteTableTransactionSpec(fmState, table.from, table.to)!).state,
    );
    expect(serializeEditorDoc(fmState)).toBe('---\ntitle: Keep\n---\n');
    fmState = runHistoryCommand(fmState, undo);
    expect(serializeEditorDoc(fmState)).toBe(afterFm);

    // Table at EOF after prose -> removes trailing blank line cleanly.
    const atEof = `Above\n\n${SAMPLE_TABLE}`;
    let { state: eofState } = makeNotesState(atEof);
    table = eofState.field(tableEditorField).tables[0]!;
    eofState = finishParse(
      eofState.update(buildDeleteTableTransactionSpec(eofState, table.from, table.to)!).state,
    );
    expect(serializeEditorDoc(eofState)).toBe('Above');
  });
});

describe('table-cell-markdown: inline preview AST and dangerous scheme rejection', () => {
  it('parses bold, italic, strikethrough, highlight, inline code, and nested inline styles', () => {
    const nodes = parseTableCellInline('**bold** *italic* ~~strike~~ ==mark== `code` ***both***');
    expect(nodes.map((n) => n.kind)).toEqual([
      'bold',
      'text',
      'italic',
      'text',
      'strike',
      'text',
      'highlight',
      'text',
      'code',
      'text',
      'italic',
    ]);
    expect(hasFormattedInlinePreview('**bold**', parseTableCellInline('**bold**'))).toBe(true);
    expect(hasFormattedInlinePreview('plain text', parseTableCellInline('plain text'))).toBe(false);
    expect(hasFormattedInlinePreview('', parseTableCellInline(''))).toBe(false);
  });

  it('parses external links, autolinks, bare URLs, wikilinks, and outpost-item:// Item Links', () => {
    const ext = parseTableCellInline(
      'See [Docs](https://example.com/a "Guide") and https://bare.example and mailto:hi@example.com',
    );
    const links = ext.filter((n) => n.kind === 'external-link');
    expect(links).toHaveLength(3);
    expect(links[0]).toMatchObject({
      kind: 'external-link',
      href: 'https://example.com/a',
      plainLabel: 'Docs',
      linkKind: 'markdown',
      tooltip: 'Guide — https://example.com/a',
    });
    expect(links[1]).toMatchObject({
      kind: 'external-link',
      href: 'https://bare.example/',
      plainLabel: 'https://bare.example',
      linkKind: 'bare',
    });
    expect(links[2]).toMatchObject({
      kind: 'external-link',
      href: 'mailto:hi@example.com',
      linkKind: 'bare',
    });

    const wiki = parseTableCellInline('Ref [[Project Plan|Plan]]');
    expect(wiki).toEqual([
      { kind: 'text', text: 'Ref ' },
      { kind: 'wikilink', target: 'Project Plan|Plan', label: 'Plan' },
    ]);

    const item = parseTableCellInline('Owner [Alice](outpost-item://contact/c-42)');
    expect(item).toEqual([
      { kind: 'text', text: 'Owner ' },
      {
        kind: 'item-link',
        parsed: {
          kind: 'contact',
          targetID: 'c-42',
          rawURI: 'outpost-item://contact/c-42',
        },
        plainLabel: 'Alice',
        children: [{ kind: 'text', text: 'Alice' }],
      },
    ]);
  });

  it('rejects dangerous URI schemes (javascript:, data:, vbscript:) and prevents block-level syntax inside cells', () => {
    const dangerous = [
      '[click](javascript:alert(1))',
      '[data](data:text/html,<script>alert(1)</script>)',
      '[vb](vbscript:msgbox(1))',
      '<javascript:alert(1)>',
      '[mcp](outpost://notes/123)',
    ];
    for (const sample of dangerous) {
      const nodes = parseTableCellInline(sample);
      expect(nodes.some((n) => n.kind === 'external-link' || n.kind === 'item-link')).toBe(false);
    }

    // Block-level markers at start of cell remain inline text, never headings/lists/quotes.
    expect(parseTableCellInline('# Not a heading')).toEqual([
      { kind: 'text', text: '# Not a heading' },
    ]);
    expect(parseTableCellInline('- Not a list')).toEqual([{ kind: 'text', text: '- Not a list' }]);
    expect(parseTableCellInline('> Not a quote')).toEqual([
      { kind: 'text', text: '> Not a quote' },
    ]);
    expect(parseTableCellInline('---')).toEqual([{ kind: 'text', text: '---' }]);
  });
});

describe('applyInlineFormatToCellText and interactive table command guards', () => {
  it('applies and toggles Bold, Italic, and Link cleanly on cell selections and collapsed carets while sanitizing newlines', () => {
    // Bold wrap & toggle off (surrounding and self-wrapped).
    expect(applyInlineFormatToCellText('hello world', 0, 5, 'bold')).toEqual({
      text: '**hello** world',
      selectionStart: 2,
      selectionEnd: 7,
    });
    expect(applyInlineFormatToCellText('**hello** world', 2, 7, 'bold')).toEqual({
      text: 'hello world',
      selectionStart: 0,
      selectionEnd: 5,
    });
    expect(applyInlineFormatToCellText('**hello**', 0, 9, 'bold')).toEqual({
      text: 'hello',
      selectionStart: 0,
      selectionEnd: 5,
    });
    expect(applyInlineFormatToCellText('hello', 5, 5, 'bold')).toEqual({
      text: 'hello****',
      selectionStart: 7,
      selectionEnd: 7,
    });
    expect(applyInlineFormatToCellText('hello****', 7, 7, 'bold')).toEqual({
      text: 'hello',
      selectionStart: 5,
      selectionEnd: 5,
    });

    // Italic wrap & toggle off without clobbering **bold** marks.
    expect(applyInlineFormatToCellText('hello world', 6, 11, 'italic')).toEqual({
      text: 'hello *world*',
      selectionStart: 7,
      selectionEnd: 12,
    });
    expect(applyInlineFormatToCellText('hello *world*', 7, 12, 'italic')).toEqual({
      text: 'hello world',
      selectionStart: 6,
      selectionEnd: 11,
    });
    expect(applyInlineFormatToCellText('**bold**', 2, 6, 'italic')).toEqual({
      text: '***bold***',
      selectionStart: 3,
      selectionEnd: 7,
    });
    expect(applyInlineFormatToCellText('***bold***', 3, 7, 'italic')).toEqual({
      text: '**bold**',
      selectionStart: 2,
      selectionEnd: 6,
    });
    expect(applyInlineFormatToCellText('', 0, 0, 'italic')).toEqual({
      text: '**',
      selectionStart: 1,
      selectionEnd: 1,
    });
    expect(applyInlineFormatToCellText('**', 1, 1, 'italic')).toEqual({
      text: '',
      selectionStart: 0,
      selectionEnd: 0,
    });

    // Link wraps selection or inserts placeholder and selects https://.
    expect(applyInlineFormatToCellText('Read Docs now', 5, 9, 'link')).toEqual({
      text: 'Read [Docs](https://) now',
      selectionStart: 12,
      selectionEnd: 20,
    });
    expect(applyInlineFormatToCellText('See ', 4, 4, 'link')).toEqual({
      text: 'See [link text](https://)',
      selectionStart: 16,
      selectionEnd: 24,
    });

    // Embedded newlines are sanitized to single spaces so pipe rows cannot split.
    expect(applyInlineFormatToCellText('line1\nline2', 0, 11, 'bold')).toEqual({
      text: '**line1 line2**',
      selectionStart: 2,
      selectionEnd: 13,
    });
  });

  it('guards block styles, raw inline format commands, and @ trigger inside interactive Styled tables while leaving Raw mode editable', () => {
    const doc = `Intro\n\n${SAMPLE_TABLE}\n\nOutro`;
    const tableStart = doc.indexOf('| Key');
    const insideTablePos = tableStart + 4;

    const styledInside = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'styled',
        modeCompartment: new Compartment(),
      }),
    ).update({ selection: EditorSelection.cursor(insideTablePos) }).state;

    expect(isSelectionInInteractiveTable(styledInside)).toBe(true);
    expect(isPosInInteractiveTable(styledInside, insideTablePos)).toBe(true);
    expect(isPosInInteractiveTable(styledInside, 0)).toBe(false);

    for (const command of [
      setBlockStyle('heading'),
      setBlockStyle('checklist'),
      setBlockStyle('bullets'),
      setBlockStyle('code'),
      setBlockStyle('body'),
      formatSelection('bold'),
      formatSelection('italic'),
      insertLink,
      insertItemLinkTrigger,
    ]) {
      let dispatched = false;
      expect(
        command({
          state: styledInside,
          dispatch: () => {
            dispatched = true;
          },
        }),
      ).toBe(false);
      expect(dispatched).toBe(false);
    }

    // Raw mode disables the interactive table editor, so raw Markdown editing still works.
    const rawInside = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'raw',
        modeCompartment: new Compartment(),
      }),
    ).update({ selection: EditorSelection.cursor(insideTablePos) }).state;

    expect(isSelectionInInteractiveTable(rawInside)).toBe(false);
    let rawDispatched = false;
    expect(
      formatSelection('bold')({
        state: rawInside,
        dispatch: () => {
          rawDispatched = true;
        },
      }),
    ).toBe(true);
    expect(rawDispatched).toBe(true);
  });
});
