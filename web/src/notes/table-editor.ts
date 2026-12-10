import { isolateHistory, redo, undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import {
  Annotation,
  EditorSelection,
  EditorState as State,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type Range,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { frontmatterEnd } from './obsidian-syntax';
import {
  alignmentToCssTextAlign,
  appendTableRow,
  getCellMarkdownOffset,
  getTableCellText,
  getTableColumnAlignment,
  parseGfmTable,
  sanitizeTableCellText,
  serializeGfmTableLines,
  tableColumnCount,
  tableRowCount,
  updateTableCell,
  type TableModel,
} from './table-model';
import './table-editor.css';

/**
 * Facet indicating that the interactive Styled Table Editor is active for this
 * editor surface. `idleWidgets` checks this so Notes, Drive Markdown, and
 * Scratchpad use the interactive editor while Task descriptions keep the
 * read-only `TableWidget`.
 */
export const interactiveTableEditorEnabled = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

/**
 * Optional Facet wired by NoteMarkdownEditor so pressing `Mod-e` inside an
 * active table cell flushes edits, maps selection to the active cell, and
 * toggles Styled/Raw mode cleanly.
 */
export const tableToggleModeFacet = Facet.define<() => void, (() => void) | undefined>({
  combine: (values) => values[0],
});

export interface TableEditMeta {
  readonly tableID: number;
  readonly kind: 'cell-input' | 'cell-commit' | 'row-append' | 'structure';
  readonly row?: number;
  readonly col?: number;
}

export const tableEditAnnotation = Annotation.define<TableEditMeta>();

export interface TableFocusRequest {
  readonly tableID?: number;
  readonly tablePos?: number;
  readonly row: number;
  readonly col: number;
  readonly caret?: 'start' | 'end' | 'all';
}

export const focusTableCellEffect = StateEffect.define<TableFocusRequest>();

export interface TableEntry {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly source: string;
  readonly model: TableModel;
}

export interface TableEditorFieldState {
  readonly tables: readonly TableEntry[];
  readonly decorations: DecorationSet;
  readonly nextID: number;
}

interface CaretInfo {
  start: number;
  end: number;
  length: number;
  collapsed: boolean;
}

export type TableKeyAction =
  | { type: 'move'; row: number; col: number; caret: 'start' | 'end' }
  | { type: 'append-row'; col: number }
  | { type: 'exit'; direction: 'before' | 'after' }
  | { type: 'noop' }
  | null;

export interface TableKeyInput {
  key: string;
  shiftKey: boolean;
  row: number;
  col: number;
  rows: number;
  cols: number;
  readOnly: boolean;
  caret: CaretInfo | null;
}

/**
 * Pure keyboard navigation decision for table cells (`Tab`, `Shift+Tab`,
 * `Enter`, `Shift+Enter`, `Escape`, `ArrowUp/Down/Left/Right`).
 * Returns `null` when the key should be handled natively by the cell editor.
 */
export function resolveTableKeyAction(input: TableKeyInput): TableKeyAction {
  const { key, shiftKey, row, col, rows, cols, readOnly, caret } = input;

  if (key === 'Tab') {
    if (shiftKey) {
      if (col > 0) return { type: 'move', row, col: col - 1, caret: 'end' };
      if (row > 0) return { type: 'move', row: row - 1, col: cols - 1, caret: 'end' };
      return { type: 'exit', direction: 'before' };
    }
    if (col + 1 < cols) return { type: 'move', row, col: col + 1, caret: 'end' };
    if (row + 1 < rows) return { type: 'move', row: row + 1, col: 0, caret: 'end' };
    return readOnly ? { type: 'exit', direction: 'after' } : { type: 'append-row', col: 0 };
  }

  if (key === 'Enter') {
    if (shiftKey) {
      return row > 0 ? { type: 'move', row: row - 1, col, caret: 'end' } : { type: 'noop' };
    }
    if (row + 1 < rows) return { type: 'move', row: row + 1, col, caret: 'end' };
    return readOnly ? { type: 'noop' } : { type: 'append-row', col };
  }

  if (key === 'Escape' && !shiftKey) {
    return { type: 'exit', direction: 'after' };
  }

  if (key === 'ArrowUp' && !shiftKey) {
    return row > 0
      ? { type: 'move', row: row - 1, col, caret: 'end' }
      : { type: 'exit', direction: 'before' };
  }

  if (key === 'ArrowDown' && !shiftKey) {
    return row + 1 < rows
      ? { type: 'move', row: row + 1, col, caret: 'end' }
      : { type: 'exit', direction: 'after' };
  }

  if (key === 'ArrowLeft' && !shiftKey) {
    if (caret && caret.collapsed && caret.start === 0) {
      if (col > 0) return { type: 'move', row, col: col - 1, caret: 'end' };
      if (row > 0) return { type: 'move', row: row - 1, col: cols - 1, caret: 'end' };
    }
    return null;
  }

  if (key === 'ArrowRight' && !shiftKey) {
    if (caret && caret.collapsed && caret.end === caret.length) {
      if (col + 1 < cols) return { type: 'move', row, col: col + 1, caret: 'start' };
      if (row + 1 < rows) return { type: 'move', row: row + 1, col: 0, caret: 'start' };
    }
    return null;
  }

  return null;
}

/** Builds a CodeMirror TransactionSpec for updating a single table cell. */
export function buildCellEditTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
  rawText: string,
  options: { isolateBefore?: boolean; kind?: 'cell-input' | 'cell-commit' } = {},
): TransactionSpec | null {
  if (state.readOnly) return null;
  const nextModel = updateTableCell(entry.model, row, col, rawText);
  if (nextModel === entry.model) return null;

  const oldInternal = state.doc.sliceString(entry.from, entry.to, '\n');
  const newInternal = serializeGfmTableLines(nextModel).join('\n');
  const change = computeMinimalTableChange(oldInternal, newInternal, entry.from);
  if (!change) return null;

  const relOffset = getCellMarkdownOffset(nextModel, row, col, 1);
  return {
    changes: change,
    selection: EditorSelection.cursor(entry.from + relOffset),
    annotations: [
      tableEditAnnotation.of({
        tableID: entry.id,
        kind: options.kind ?? 'cell-input',
        row,
        col,
      }),
      ...(options.isolateBefore ? [isolateHistory.of('before')] : []),
    ],
    userEvent: 'input.type.table',
  };
}

/** Builds an atomic CodeMirror TransactionSpec for appending a new empty body row. */
export function buildAppendRowTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  targetCol = 0,
): { spec: TransactionSpec; newRowIndex: number } | null {
  if (state.readOnly) return null;
  const nextModel = appendTableRow(entry.model);
  const newRowIndex = tableRowCount(nextModel) - 1;
  const oldInternal = state.doc.sliceString(entry.from, entry.to, '\n');
  const newInternal = serializeGfmTableLines(nextModel).join('\n');
  const change = computeMinimalTableChange(oldInternal, newInternal, entry.from);
  if (!change) return null;

  const relOffset = getCellMarkdownOffset(nextModel, newRowIndex, targetCol, 1);
  return {
    newRowIndex,
    spec: {
      changes: change,
      selection: EditorSelection.cursor(entry.from + relOffset),
      annotations: [
        tableEditAnnotation.of({
          tableID: entry.id,
          kind: 'row-append',
          row: newRowIndex,
          col: targetCol,
        }),
        isolateHistory.of('full'),
      ],
      userEvent: 'input.table',
    },
  };
}

/**
 * Builds the CodeMirror TransactionSpec for exiting a table into surrounding
 * prose (`'before'` or `'after'`). When exiting `'before'` at the top of a
 * document (or immediately after frontmatter with no preceding line) or exiting
 * `'after'` at the end of the document (in a writable editor), inserts a blank
 * separator line so new prose starts as a Paragraph instead of corrupting or
 * being absorbed into the GFM table.
 */
export function buildExitTableTransactionSpec(
  state: EditorState,
  tableFrom: number,
  tableTo: number,
  direction: 'before' | 'after',
): TransactionSpec {
  if (direction === 'before') {
    const startLine = state.doc.lineAt(tableFrom);
    const minPos = frontmatterEnd(state);
    if (startLine.number > 1) {
      const prevLine = state.doc.line(startLine.number - 1);
      if (prevLine.from >= minPos) {
        return {
          selection: EditorSelection.cursor(prevLine.to),
          scrollIntoView: true,
          userEvent: 'select',
        };
      }
    }
    if (!state.readOnly) {
      const insert = Text.of(['', '', '']);
      return {
        changes: { from: tableFrom, insert },
        selection: EditorSelection.cursor(tableFrom),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(tableFrom),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const endLine = state.doc.lineAt(tableTo);
  if (endLine.number === state.doc.lines) {
    if (!state.readOnly) {
      const insert = Text.of(['', '', '']);
      return {
        changes: { from: endLine.to, insert },
        selection: EditorSelection.cursor(endLine.to + insert.length),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(state.doc.length),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const nextLine = state.doc.line(endLine.number + 1);
  if (endLine.number + 1 === state.doc.lines && nextLine.text.trim() === '') {
    if (!state.readOnly) {
      const insert = Text.of(['', '']);
      return {
        changes: { from: state.doc.length, insert },
        selection: EditorSelection.cursor(state.doc.length + insert.length),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(state.doc.length),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const targetPos = nextLine.text.trim() === '' && endLine.number + 2 <= state.doc.lines
    ? state.doc.line(endLine.number + 2).from
    : nextLine.from;
  return {
    selection: EditorSelection.cursor(targetPos),
    scrollIntoView: true,
    userEvent: 'select',
  };
}

function isMacPlatform(doc: Document): boolean {
  const nav = doc.defaultView?.navigator;
  if (!nav) return false;
  return /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent);
}

function isPrimaryMod(event: KeyboardEvent, doc: Document): boolean {
  return isMacPlatform(doc)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

function setCellEditableAttribute(el: HTMLElement, readOnly: boolean): void {
  if (readOnly) {
    el.removeAttribute('contenteditable');
    return;
  }
  el.setAttribute('contenteditable', 'plaintext-only');
  // Fallback for test/non-Chromium environments that ignore `plaintext-only`.
  if (el.getAttribute('contenteditable') !== 'plaintext-only') {
    el.setAttribute('contenteditable', 'true');
  }
}

function getCellCaretInfo(el: HTMLElement): CaretInfo | null {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;

  const length = (el.textContent ?? '').length;
  const preStart = doc.createRange();
  preStart.selectNodeContents(el);
  preStart.setEnd(range.startContainer, range.startOffset);
  const start = preStart.toString().length;
  if (range.collapsed) {
    return { start, end: start, length, collapsed: true };
  }
  const preEnd = doc.createRange();
  preEnd.selectNodeContents(el);
  preEnd.setEnd(range.endContainer, range.endOffset);
  const end = preEnd.toString().length;
  return { start, end, length, collapsed: false };
}

function placeCellCaret(el: HTMLElement, position: 'start' | 'end' | 'all' | number): void {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel) return;
  const range = doc.createRange();
  const text = el.textContent ?? '';

  if (position === 'all') {
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  if (text.length === 0) {
    range.setStart(el, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  const targetOffset = position === 'start'
    ? 0
    : position === 'end'
      ? text.length
      : Math.max(0, Math.min(position, text.length));

  const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let remaining = targetOffset;
  let node = walker.nextNode();
  while (node) {
    const len = node.textContent?.length ?? 0;
    if (remaining <= len) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= len;
    node = walker.nextNode();
  }

  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function insertPlainTextAtSelection(el: HTMLElement, text: string): void {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) {
    el.textContent = (el.textContent ?? '') + text;
    placeCellCaret(el, 'end');
    return;
  }
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
    el.textContent = (el.textContent ?? '') + text;
    placeCellCaret(el, 'end');
    return;
  }
  const before = getCellCaretInfo(el);
  const nextCaret = (before?.start ?? 0) + text.length;
  range.deleteContents();
  const textNode = doc.createTextNode(text);
  range.insertNode(textNode);
  el.normalize();
  placeCellCaret(el, nextCaret);
}

function computeMinimalTableChange(
  oldInternal: string,
  newInternal: string,
  baseFrom: number,
): { from: number; to: number; insert: Text } | null {
  if (oldInternal === newInternal) return null;
  let prefix = 0;
  const maxPrefix = Math.min(oldInternal.length, newInternal.length);
  while (prefix < maxPrefix && oldInternal.charCodeAt(prefix) === newInternal.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(oldInternal.length - prefix, newInternal.length - prefix);
  while (
    suffix < maxSuffix
    && oldInternal.charCodeAt(oldInternal.length - 1 - suffix)
      === newInternal.charCodeAt(newInternal.length - 1 - suffix)
  ) {
    suffix++;
  }
  const insertStr = newInternal.slice(prefix, newInternal.length - suffix);
  return {
    from: baseFrom + prefix,
    to: baseFrom + oldInternal.length - suffix,
    insert: Text.of(insertStr.split('\n')),
  };
}

function readCellCoords(el: HTMLElement): { row: number; col: number } | null {
  const row = Number(el.dataset.row);
  const col = Number(el.dataset.col);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) return null;
  return { row, col };
}

function findCellEditor(target: EventTarget | null, tableEl: HTMLTableElement): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  const editor = target.closest<HTMLElement>('.cm-table-cell-editor');
  return editor && tableEl.contains(editor) ? editor : null;
}

const domControllers = new WeakMap<HTMLElement, TableDOMController>();
const viewControllers = new WeakMap<EditorView, Set<TableDOMController>>();

function registerController(view: EditorView, controller: TableDOMController): void {
  let set = viewControllers.get(view);
  if (!set) {
    set = new Set();
    viewControllers.set(view, set);
  }
  set.add(controller);
}

function unregisterController(view: EditorView, controller: TableDOMController): void {
  viewControllers.get(view)?.delete(controller);
}

/**
 * Flushes any active inline table cell edit and aligns CodeMirror's selection
 * to that cell's Markdown offset (used before switching Styled -> Raw mode or
 * explicit save flushes). Returns `true` when focus was inside a table cell.
 */
export function flushActiveTableEditor(view: EditorView): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.isActive(active)) {
      controller.flushAndSyncSelection();
      return true;
    }
  }
  return false;
}

class TableDOMController {
  readonly dom: HTMLDivElement;
  readonly scrollEl: HTMLDivElement;
  readonly tableEl: HTMLTableElement;
  readonly theadEl: HTMLTableSectionElement;
  readonly tbodyEl: HTMLTableSectionElement;

  tableID: number;
  from: number;
  to: number;
  source: string;
  model: TableModel;
  readOnly: boolean;

  private activeCell: { row: number; col: number } | null = null;
  private hasEditedSinceFocus = false;
  private isComposing = false;
  private committingCell: { row: number; col: number } | null = null;

  constructor(readonly view: EditorView, widget: TableEditorWidget) {
    this.tableID = widget.tableID;
    this.from = widget.from;
    this.to = widget.to;
    this.source = widget.source;
    this.model = widget.model;
    this.readOnly = widget.readOnly;

    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement('div');
    this.dom.className = 'cm-table-editor';
    this.dom.dataset.testid = 'styled-table-editor';
    this.dom.dataset.tableId = String(widget.tableID);

    this.scrollEl = doc.createElement('div');
    this.scrollEl.className = 'cm-table-editor-scroll';
    this.scrollEl.setAttribute('role', 'region');

    this.tableEl = doc.createElement('table');
    this.tableEl.className = 'cm-table-editor-table';
    this.theadEl = this.tableEl.createTHead();
    this.tbodyEl = this.tableEl.createTBody();

    this.scrollEl.append(this.tableEl);
    this.dom.append(this.scrollEl);

    this.attachEvents();
    this.renderTable();

    domControllers.set(this.dom, this);
    registerController(view, this);
  }

  isActive(activeElement: Element | null): boolean {
    return Boolean(
      this.activeCell
      || (activeElement instanceof HTMLElement && this.dom.contains(activeElement)),
    );
  }

  destroy(): void {
    const active = this.view.root.activeElement;
    const hadFocus = active instanceof HTMLElement && this.dom.contains(active);
    this.activeCell = null;
    this.committingCell = null;
    domControllers.delete(this.dom);
    unregisterController(this.view, this);

    if (hadFocus && this.view.dom.isConnected) {
      queueMicrotask(() => {
        if (this.view.dom.isConnected && !this.view.hasFocus) {
          const currentActive = this.view.root.activeElement;
          if (!currentActive || currentActive === this.view.dom.ownerDocument.body || !this.view.dom.contains(currentActive)) {
            this.view.focus();
          }
        }
      });
    }
  }

  syncFromWidget(widget: TableEditorWidget): void {
    // Fast path: when prose changed above the table, only `from`/`to` shifted.
    if (this.source === widget.source && this.readOnly === widget.readOnly) {
      this.tableID = widget.tableID;
      this.from = widget.from;
      this.to = widget.to;
      this.model = widget.model;
      this.dom.dataset.tableId = String(widget.tableID);
      return;
    }

    const previousFocused = this.getFocusedCellCoords();
    const prevCaret = previousFocused
      ? getCellCaretInfo(this.getCellEditorElement(previousFocused.row, previousFocused.col)!)
      : null;

    this.tableID = widget.tableID;
    this.from = widget.from;
    this.to = widget.to;
    this.source = widget.source;
    this.model = widget.model;
    this.readOnly = widget.readOnly;
    this.dom.dataset.tableId = String(widget.tableID);

    const activeCellEl = previousFocused
      ? this.getCellEditorElement(previousFocused.row, previousFocused.col)
      : null;
    const prevActiveDomText = activeCellEl ? (activeCellEl.textContent ?? '') : null;

    this.renderTable();

    if (previousFocused) {
      const maxRow = tableRowCount(this.model) - 1;
      const maxCol = tableColumnCount(this.model) - 1;
      if (this.readOnly) {
        this.activeCell = null;
      } else if (previousFocused.row > maxRow || previousFocused.col > maxCol) {
        const nextRow = Math.max(0, Math.min(previousFocused.row, maxRow));
        const nextCol = Math.max(0, Math.min(previousFocused.col, maxCol));
        this.focusCell(nextRow, nextCol, 'end');
      } else {
        const isLocalCommit = this.committingCell?.row === previousFocused.row
          && this.committingCell?.col === previousFocused.col;
        if (!isLocalCommit) {
          const cellEl = this.getCellEditorElement(previousFocused.row, previousFocused.col);
          if (cellEl && (cellEl.textContent ?? '') !== prevActiveDomText) {
            const active = this.view.root.activeElement;
            if (active !== cellEl) {
              cellEl.focus({ preventScroll: true });
            }
            const nextLen = (cellEl.textContent ?? '').length;
            const offset = prevCaret ? Math.min(prevCaret.end, nextLen) : nextLen;
            placeCellCaret(cellEl, offset);
          }
        }
      }
    }
  }

  focusCell(row: number, col: number, caret: 'start' | 'end' | 'all' | number = 'end'): boolean {
    const maxRow = tableRowCount(this.model) - 1;
    const maxCol = tableColumnCount(this.model) - 1;
    if (maxRow < 0 || maxCol < 0) return false;
    const targetRow = Math.max(0, Math.min(row, maxRow));
    const targetCol = Math.max(0, Math.min(col, maxCol));
    const cellEl = this.getCellEditorElement(targetRow, targetCol);
    if (!cellEl) return false;
    if (this.readOnly) return false;

    cellEl.focus();
    placeCellCaret(cellEl, caret);
    this.activeCell = { row: targetRow, col: targetCol };
    this.hasEditedSinceFocus = false;
    return true;
  }

  flushAndSyncSelection(): void {
    const coords = this.getFocusedCellCoords() ?? this.activeCell;
    if (!coords) return;

    const cellEl = this.getCellEditorElement(coords.row, coords.col);
    if (cellEl && !this.readOnly) {
      this.isComposing = false;
      this.commitCellEdit(coords.row, coords.col, cellEl.textContent ?? '', true);
    }

    const latest = this.findCurrentEntry();
    if (!latest) return;
    const relOffset = getCellMarkdownOffset(latest.model, coords.row, coords.col, 1);
    const targetPos = Math.max(latest.from, Math.min(latest.from + relOffset, this.view.state.doc.length));
    const main = this.view.state.selection.main;
    if (!main.empty || main.head !== targetPos) {
      this.view.dispatch({
        selection: EditorSelection.cursor(targetPos),
        userEvent: 'select',
      });
    }
  }

  private getFocusedCellCoords(): { row: number; col: number } | null {
    const active = this.view.root.activeElement;
    if (!(active instanceof HTMLElement) || !this.tableEl.contains(active)) return null;
    const editor = active.closest<HTMLElement>('.cm-table-cell-editor');
    if (!editor || !this.tableEl.contains(editor)) return null;
    return readCellCoords(editor);
  }

  private getCellEditorElement(row: number, col: number): HTMLElement | null {
    const tr = row === 0
      ? this.theadEl.rows[0]
      : this.tbodyEl.rows[row - 1];
    const cell = tr?.cells[col];
    return cell?.querySelector<HTMLElement>('.cm-table-cell-editor') ?? null;
  }

  private findCurrentEntry(): TableEntry | null {
    const field = this.view.state.field(tableEditorField, false);
    if (!field) return null;
    return field.tables.find((entry) => entry.id === this.tableID) ?? null;
  }

  private renderTable(): void {
    const doc = this.dom.ownerDocument;
    this.dom.dataset.readonly = this.readOnly ? 'true' : 'false';
    this.scrollEl.setAttribute('aria-label', this.readOnly ? 'Table' : 'Editable table');
    if (this.readOnly) {
      this.scrollEl.tabIndex = 0;
    } else {
      this.scrollEl.removeAttribute('tabindex');
    }

    const colCount = tableColumnCount(this.model);

    // Reconcile header row in place.
    let headerTr = this.theadEl.rows[0];
    if (!headerTr) {
      headerTr = this.theadEl.insertRow();
    }
    this.reconcileRowCells(doc, headerTr, 0, colCount, true);

    // Reconcile body rows in place.
    const bodyCount = this.model.rows.length;
    while (this.tbodyEl.rows.length > bodyCount) {
      this.tbodyEl.deleteRow(this.tbodyEl.rows.length - 1);
    }
    for (let bodyIdx = 0; bodyIdx < bodyCount; bodyIdx++) {
      let tr = this.tbodyEl.rows[bodyIdx];
      if (!tr) {
        tr = this.tbodyEl.insertRow();
      }
      this.reconcileRowCells(doc, tr, bodyIdx + 1, colCount, false);
    }
  }

  private reconcileRowCells(
    doc: Document,
    tr: HTMLTableRowElement,
    rowIndex: number,
    colCount: number,
    isHeader: boolean,
  ): void {
    const tagName = isHeader ? 'th' : 'td';
    while (tr.cells.length > colCount) {
      tr.deleteCell(tr.cells.length - 1);
    }
    for (let col = 0; col < colCount; col++) {
      let cell = tr.cells[col] as HTMLTableCellElement | undefined;
      if (!cell || cell.tagName.toLowerCase() !== tagName) {
        const nextCell = doc.createElement(tagName);
        const editor = doc.createElement('div');
        editor.className = 'cm-table-cell-editor';
        editor.setAttribute('spellcheck', 'true');
        nextCell.append(editor);
        if (cell) {
          tr.replaceChild(nextCell, cell);
        } else {
          tr.append(nextCell);
        }
        cell = nextCell;
      }

      if (isHeader) {
        cell.setAttribute('scope', 'col');
      } else {
        cell.removeAttribute('scope');
      }
      cell.dataset.row = String(rowIndex);
      cell.dataset.col = String(col);
      cell.style.textAlign = alignmentToCssTextAlign(getTableColumnAlignment(this.model, col));

      let editor = cell.querySelector<HTMLElement>('.cm-table-cell-editor');
      if (!editor) {
        editor = doc.createElement('div');
        editor.className = 'cm-table-cell-editor';
        editor.setAttribute('spellcheck', 'true');
        cell.append(editor);
      }
      editor.dataset.row = String(rowIndex);
      editor.dataset.col = String(col);
      setCellEditableAttribute(editor, this.readOnly);

      const isLocallyCommitting = this.committingCell?.row === rowIndex && this.committingCell?.col === col;
      if (!isLocallyCommitting) {
        const expectedText = getTableCellText(this.model, rowIndex, col);
        const currentDomText = editor.textContent ?? '';
        const isFocusedCell = this.view.root.activeElement === editor;
        // Preserve mid-typing leading/trailing spaces in the focused cell when
        // an external update touched a different part of the document.
        if (currentDomText !== expectedText && !(isFocusedCell && sanitizeTableCellText(currentDomText).trim() === expectedText)) {
          editor.textContent = expectedText;
        }
      }
    }
  }

  private commitCellEdit(row: number, col: number, rawText: string, forceNormalizeDom = false): void {
    if (this.readOnly || this.view.state.readOnly) return;

    const latest = this.findCurrentEntry() ?? {
      id: this.tableID,
      from: this.from,
      to: this.to,
      source: this.source,
      model: this.model,
    };

    const isolateBefore = !this.hasEditedSinceFocus;
    const spec = buildCellEditTransactionSpec(this.view.state, latest, row, col, rawText, {
      isolateBefore,
      kind: forceNormalizeDom ? 'cell-commit' : 'cell-input',
    });
    if (!spec) {
      if (forceNormalizeDom) {
        const cellEl = this.getCellEditorElement(row, col);
        const expected = getTableCellText(latest.model, row, col);
        if (cellEl && (cellEl.textContent ?? '') !== expected) {
          cellEl.textContent = expected;
        }
      }
      return;
    }

    this.hasEditedSinceFocus = true;
    this.committingCell = forceNormalizeDom ? null : { row, col };
    try {
      this.view.dispatch(spec);
    } finally {
      this.committingCell = null;
    }
  }

  private appendRowAndFocus(targetCol: number): void {
    if (this.readOnly || this.view.state.readOnly) return;
    const latest = this.findCurrentEntry() ?? {
      id: this.tableID,
      from: this.from,
      to: this.to,
      source: this.source,
      model: this.model,
    };

    const result = buildAppendRowTransactionSpec(this.view.state, latest, targetCol);
    if (!result) return;
    this.view.dispatch(result.spec);
    this.focusCell(result.newRowIndex, targetCol, 'start');
  }

  private runUndo(): void {
    if (this.readOnly || this.view.state.readOnly) return;
    const coords = this.getFocusedCellCoords();
    if (coords) {
      const cellEl = this.getCellEditorElement(coords.row, coords.col);
      if (cellEl) {
        this.isComposing = false;
        this.commitCellEdit(coords.row, coords.col, cellEl.textContent ?? '', true);
      }
    }
    this.hasEditedSinceFocus = false;
    undo(this.view);
  }

  private runRedo(): void {
    if (this.readOnly || this.view.state.readOnly) return;
    this.hasEditedSinceFocus = false;
    redo(this.view);
  }

  private exitToProse(direction: 'before' | 'after'): void {
    const latest = this.findCurrentEntry();
    const tableFrom = latest?.from ?? this.from;
    const tableTo = latest?.to ?? this.to;

    this.activeCell = null;
    this.hasEditedSinceFocus = false;

    this.view.dispatch(buildExitTableTransactionSpec(this.view.state, tableFrom, tableTo, direction));
    this.view.focus();
  }

  private attachEvents(): void {
    this.tableEl.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || this.readOnly) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('.cm-table-cell-editor')) return;
      const cell = target.closest<HTMLTableCellElement>('th, td');
      if (!cell || !this.tableEl.contains(cell)) return;
      const coords = readCellCoords(cell);
      if (!coords) return;
      event.preventDefault();
      this.focusCell(coords.row, coords.col, 'end');
    });

    this.tableEl.addEventListener('focusin', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      if (!this.activeCell || this.activeCell.row !== coords.row || this.activeCell.col !== coords.col) {
        this.hasEditedSinceFocus = false;
      }
      this.activeCell = coords;
      // Align CodeMirror's selection to this cell before the first edit so
      // Undo restores selection at this table instead of scrolling far away.
      if (!this.readOnly) {
        const latest = this.findCurrentEntry();
        if (latest) {
          const relOffset = getCellMarkdownOffset(latest.model, coords.row, coords.col, 1);
          const targetPos = Math.max(latest.from, Math.min(latest.from + relOffset, this.view.state.doc.length));
          const main = this.view.state.selection.main;
          if (!main.empty || main.head !== targetPos) {
            this.view.dispatch({
              selection: EditorSelection.cursor(targetPos),
              userEvent: 'select',
            });
          }
        }
      }
    });

    this.tableEl.addEventListener('focusout', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (editor) {
        const coords = readCellCoords(editor);
        if (coords && !this.readOnly) {
          this.isComposing = false;
          this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '', true);
        }
      }
      this.hasEditedSinceFocus = false;
      const related = event.relatedTarget;
      if (!(related instanceof Node) || !this.tableEl.contains(related)) {
        this.activeCell = null;
      }
    });

    this.tableEl.addEventListener('compositionstart', () => {
      this.isComposing = true;
    });

    this.tableEl.addEventListener('compositionend', (event) => {
      this.isComposing = false;
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
    });

    this.tableEl.addEventListener('beforeinput', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      if (this.readOnly) {
        event.preventDefault();
        return;
      }
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
        return;
      }
      if (event.inputType === 'historyUndo') {
        event.preventDefault();
        this.runUndo();
        return;
      }
      if (event.inputType === 'historyRedo') {
        event.preventDefault();
        this.runRedo();
      }
    });

    this.tableEl.addEventListener('paste', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      event.preventDefault();
      if (this.readOnly) return;
      const pasted = event.clipboardData?.getData('text/plain') ?? '';
      const sanitized = sanitizeTableCellText(pasted);
      insertPlainTextAtSelection(editor, sanitized);
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
    });

    this.tableEl.addEventListener('input', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      if (this.readOnly) {
        editor.textContent = getTableCellText(this.model, coords.row, coords.col);
        return;
      }
      if (this.isComposing) return;

      const raw = editor.textContent ?? '';
      if (/[\r\n]/.test(raw)) {
        const caret = getCellCaretInfo(editor);
        const sanitized = sanitizeTableCellText(raw);
        editor.textContent = sanitized;
        placeCellCaret(editor, caret ? Math.min(caret.end, sanitized.length) : sanitized.length);
      }
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
    });

    this.tableEl.addEventListener('keydown', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      if (event.isComposing || this.isComposing) return;

      const doc = this.dom.ownerDocument;
      const lowerKey = event.key.toLowerCase();
      const mod = isPrimaryMod(event, doc);

      // Mod+A selects only the active cell's text (never the outer CodeMirror document).
      if (mod && !event.shiftKey && !event.altKey && lowerKey === 'a') {
        event.preventDefault();
        event.stopPropagation();
        placeCellCaret(editor, 'all');
        return;
      }

      // Native CodeMirror Undo / Redo from inside table cells.
      if (mod && !event.altKey && lowerKey === 'z') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          this.runRedo();
        } else {
          this.runUndo();
        }
        return;
      }
      if (!isMacPlatform(doc) && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && lowerKey === 'y') {
        event.preventDefault();
        event.stopPropagation();
        this.runRedo();
        return;
      }

      // Raw/Styled mode toggle (Cmd/Ctrl+E) from inside table cells.
      if (mod && !event.shiftKey && !event.altKey && lowerKey === 'e') {
        const toggleMode = this.view.state.facet(tableToggleModeFacet);
        if (toggleMode) {
          event.preventDefault();
          event.stopPropagation();
          this.flushAndSyncSelection();
          toggleMode();
          return;
        }
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const rows = tableRowCount(this.model);
      const cols = tableColumnCount(this.model);
      const { row, col } = coords;
      const caret = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
        ? getCellCaretInfo(editor)
        : null;

      const action = resolveTableKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        row,
        col,
        rows,
        cols,
        readOnly: this.readOnly,
        caret,
      });
      if (!action) return;

      event.preventDefault();
      event.stopPropagation();
      if (!this.readOnly) {
        this.commitCellEdit(row, col, editor.textContent ?? '', true);
      }
      if (action.type === 'move') {
        this.focusCell(action.row, action.col, action.caret);
      } else if (action.type === 'append-row') {
        this.appendRowAndFocus(action.col);
      } else if (action.type === 'exit') {
        this.exitToProse(action.direction);
      }
    });
  }
}

export class TableEditorWidget extends WidgetType {
  constructor(
    readonly tableID: number,
    readonly from: number,
    readonly to: number,
    readonly source: string,
    readonly model: TableModel,
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: TableEditorWidget): boolean {
    return this.tableID === other.tableID
      && this.from === other.from
      && this.to === other.to
      && this.readOnly === other.readOnly
      && this.source === other.source;
  }

  toDOM(view: EditorView): HTMLElement {
    const controller = new TableDOMController(view, this);
    return controller.dom;
  }

  updateDOM(dom: HTMLElement, _view: EditorView, prevWidget?: WidgetType): boolean {
    if (prevWidget && prevWidget instanceof TableEditorWidget && prevWidget.tableID !== this.tableID) {
      return false;
    }
    const controller = domControllers.get(dom);
    if (!controller) return false;
    controller.syncFromWidget(this);
    return true;
  }

  destroy(dom: HTMLElement): void {
    domControllers.get(dom)?.destroy();
  }

  ignoreEvent(): boolean {
    return true;
  }
}

type SyntaxNodeRef = ReturnType<typeof syntaxTree>['topNode'];

/**
 * Returns true when a Lezer `Table` node is handled by the interactive
 * Styled Table Editor (top-level GFM pipe table directly under `Document` that
 * parses cleanly). Tables nested inside blockquotes/lists or rejected by
 * `parseGfmTable` return `false` so `idleWidgets` continues rendering them via
 * the read-only `TableWidget`.
 */
export function isInteractiveTableNode(state: EditorState, node: SyntaxNodeRef): boolean {
  if (node.name !== 'Table' || node.parent?.name !== 'Document') return false;
  const lineFrom = state.doc.lineAt(node.from).from;
  if (!/^[ \t]*$/.test(state.sliceDoc(lineFrom, node.from))) return false;
  const source = state.doc.sliceString(lineFrom, node.to, '\n');
  const lineEnding: '\r\n' | '\n' = state.lineBreak === '\r\n' ? '\r\n' : '\n';
  return parseGfmTable(source, lineEnding) !== null;
}

function buildTableEditorState(
  state: EditorState,
  previousTables: readonly TableEntry[],
  changes: ChangeDesc | null,
  startNextID: number,
): TableEditorFieldState {
  const markdownStart = frontmatterEnd(state);
  const lineEnding: '\r\n' | '\n' = state.lineBreak === '\r\n' ? '\r\n' : '\n';
  const rawFound: Array<{ from: number; to: number; source: string; model: TableModel }> = [];

  syntaxTree(state).iterate({
    from: markdownStart,
    enter({ name, from, to, node }) {
      if (to <= markdownStart || name === 'Frontmatter') return false;
      if (name === 'Table') {
        if (node.parent?.name !== 'Document') return false;
        const lineFrom = state.doc.lineAt(from).from;
        if (!/^[ \t]*$/.test(state.sliceDoc(lineFrom, from))) return false;
        const source = state.doc.sliceString(lineFrom, to, '\n');
        const model = parseGfmTable(source, lineEnding);
        if (model) {
          rawFound.push({ from: lineFrom, to, source, model });
        }
        return false;
      }
      // Only top-level tables under `Document` become interactive editors; skip
      // entering paragraphs, headings, code blocks, lists, and blockquotes.
      if (name !== 'Document') return false;
    },
  });

  const mappedPrev = previousTables.map((entry) => ({
    id: entry.id,
    from: changes ? changes.mapPos(entry.from, -1) : entry.from,
    to: changes ? changes.mapPos(entry.to, 1) : entry.to,
  }));

  const usedIDs = new Set<number>();
  let nextID = startNextID;
  const tables: TableEntry[] = rawFound.map((item) => {
    let matchedID: number | undefined;
    for (const prev of mappedPrev) {
      if (usedIDs.has(prev.id)) continue;
      if (prev.from === item.from) {
        matchedID = prev.id;
        break;
      }
    }
    if (matchedID === undefined) {
      for (const prev of mappedPrev) {
        if (usedIDs.has(prev.id)) continue;
        if (item.from <= prev.to && item.to >= prev.from) {
          matchedID = prev.id;
          break;
        }
      }
    }
    const id = matchedID ?? nextID++;
    usedIDs.add(id);
    return {
      id,
      from: item.from,
      to: item.to,
      source: item.source,
      model: item.model,
    };
  });

  const ranges: Range<Decoration>[] = tables.map((entry) =>
    Decoration.replace({
      widget: new TableEditorWidget(entry.id, entry.from, entry.to, entry.source, entry.model, state.readOnly),
      block: true,
    }).range(entry.from, entry.to),
  );

  return {
    tables,
    decorations: Decoration.set(ranges, true),
    nextID,
  };
}

/**
 * Dedicated Styled block-widget `StateField` rendering GFM Markdown tables as
 * interactive inline editors (kept strictly outside `idleWidgets` so clicking
 * or editing a cell never falls back to raw pipe Markdown).
 */
export const tableEditorField = StateField.define<TableEditorFieldState>({
  create(state) {
    return buildTableEditorState(state, [], null, 1);
  },
  update(value, transaction) {
    if (
      transaction.docChanged
      || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      || transaction.startState.readOnly !== transaction.state.readOnly
    ) {
      return buildTableEditorState(transaction.state, value.tables, transaction.changes, value.nextID);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const tableEditorFocusPlugin = ViewPlugin.fromClass(class {
  update(update: ViewUpdate) {
    let request: TableFocusRequest | null = null;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(focusTableCellEffect)) {
          request = effect.value;
        }
      }
    }
    if (!request) return;
    const target = request;
    queueMicrotask(() => {
      if (!update.view.dom.isConnected) return;
      const controllers = viewControllers.get(update.view);
      if (!controllers) return;
      for (const controller of controllers) {
        const matchByID = target.tableID !== undefined && controller.tableID === target.tableID;
        const matchByPos = target.tablePos !== undefined
          && target.tablePos >= controller.from
          && target.tablePos <= controller.to;
        if (matchByID || matchByPos) {
          controller.focusCell(target.row, target.col, target.caret ?? 'start');
          return;
        }
      }
    });
  }
});

/**
 * Prevents bare CodeMirror typing at a table's start/end edge (or inside a
 * table after Raw->Styled switch or cursor restore) from corrupting the header
 * row (`x| A | B |`) or appending invisible text past the closing pipe
 * (`| 1 | 2 |x`). Instead, redirects typed text onto a clean prose line above
 * or below the table.
 */
const tableEdgeInputGuard = State.transactionFilter.of((tr: Transaction) => {
  if (
    !tr.docChanged
    || tr.state.readOnly
    || !tr.isUserEvent('input.type')
    || tr.annotation(tableEditAnnotation)
  ) {
    return tr;
  }
  const sel = tr.startState.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return tr;

  const tables = tr.startState.field(tableEditorField, false)?.tables;
  if (!tables || tables.length === 0) return tr;

  let changeCount = 0;
  let fromA = -1;
  let toA = -1;
  let inserted = '';
  tr.changes.iterChanges((fA, tA, _fB, _tB, text) => {
    changeCount++;
    fromA = fA;
    toA = tA;
    inserted = text.toString();
  });
  if (changeCount !== 1 || fromA !== toA || inserted.length === 0) return tr;

  const hit = tables.find((table) => fromA >= table.from && fromA <= table.to);
  if (!hit) return tr;

  const { doc } = tr.startState;
  if (fromA === hit.from) {
    const insert = Text.of([inserted, '', '']);
    return {
      changes: { from: hit.from, insert },
      selection: EditorSelection.cursor(hit.from + inserted.length),
      scrollIntoView: true,
      userEvent: 'input.type',
    };
  }

  const endLine = doc.lineAt(hit.to);
  if (endLine.number < doc.lines && doc.line(endLine.number + 1).text.trim() === '') {
    const blankLine = doc.line(endLine.number + 1);
    const insert = Text.of(['', inserted]);
    return {
      changes: { from: blankLine.to, insert },
      selection: EditorSelection.cursor(blankLine.to + 1 + inserted.length),
      scrollIntoView: true,
      userEvent: 'input.type',
    };
  }

  const insert = Text.of(['', '', inserted]);
  return {
    changes: { from: hit.to, insert },
    selection: EditorSelection.cursor(hit.to + 2 + inserted.length),
    scrollIntoView: true,
    userEvent: 'input.type',
  };
});

function focusTableControllerCell(view: EditorView, tableID: number, row: number, col: number, caret: 'start' | 'end'): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  for (const controller of controllers) {
    if (controller.tableID === tableID) {
      return controller.focusCell(row, col, caret);
    }
  }
  return false;
}

const tableBoundaryKeymap = Prec.high(keymap.of([
  {
    key: 'ArrowDown',
    run(view) {
      const { state } = view;
      if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const startLine = state.doc.lineAt(table.from);
        if (head === table.from || line.number + 1 === startLine.number) {
          return focusTableControllerCell(view, table.id, 0, 0, 'start');
        }
      }
      return false;
    },
  },
  {
    key: 'ArrowUp',
    run(view) {
      const { state } = view;
      if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const endLine = state.doc.lineAt(table.to);
        if (head === table.to || line.number === endLine.number + 1) {
          return focusTableControllerCell(view, table.id, tableRowCount(table.model) - 1, 0, 'end');
        }
      }
      return false;
    },
  },
  {
    key: 'Backspace',
    run(view) {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const endLine = state.doc.lineAt(table.to);
        // Never glue the line after a table onto its closing pipe row.
        if (head === table.to || (line.number === endLine.number + 1 && head === line.from)) {
          return focusTableControllerCell(
            view,
            table.id,
            tableRowCount(table.model) - 1,
            tableColumnCount(table.model) - 1,
            'end',
          ) || true;
        }
      }
      return false;
    },
  },
  {
    key: 'Delete',
    run(view) {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      for (const table of tables) {
        if (head === table.from) {
          return focusTableControllerCell(view, table.id, 0, 0, 'start') || true;
        }
      }
      return false;
    },
  },
]));

/** Complete Styled Table Editor extension for Notes, Drive Markdown, and Scratchpad. */
export const styledTableEditor: Extension = [
  interactiveTableEditorEnabled.of(true),
  tableEditorField,
  tableEditorFocusPlugin,
  tableEdgeInputGuard,
  tableBoundaryKeymap,
  EditorView.atomicRanges.of((view) => view.state.field(tableEditorField, false)?.decorations ?? Decoration.none),
];
