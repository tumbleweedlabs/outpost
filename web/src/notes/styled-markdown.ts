import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState as State, findClusterBreak, Prec, type Transaction, type EditorState, type Range, type RangeSet } from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { pendingStart } from './format-commands';
import { idleSourceDecorations, selectionTouches } from './idle-source';
import { listPaste } from './list-paste';
import { frontmatterEnd } from './obsidian-syntax';
import {
  BULLET_MARKER_WIDTH_EM,
  CalloutLabel,
  CommentWidget,
  LIST_INDENT_STEP_EM,
  ListMarkWidget,
  TASK_MARKER_WIDTH_EM,
  TableWidget,
  TaskWidget,
  orderedMarkerWidthEm,
  type TableRow,
} from './styled-widgets';

type MarkdownNode = ReturnType<typeof syntaxTree>['topNode'];

const hiddenMark = Decoration.replace({});
const inlineStyles = new Map<string, { decoration: Decoration; marker?: string }>(([
  ['InlineCode', ['cm-styled-inline-code', 'CodeMark']],
  ['StrongEmphasis', ['cm-styled-bold', 'EmphasisMark']],
  ['Emphasis', ['cm-styled-italic', 'EmphasisMark']],
  ['Strikethrough', ['cm-styled-strike', 'StrikethroughMark']],
  ['ObsidianHighlight', ['cm-styled-highlight', 'ObsidianHighlightMark']],
  ['ObsidianWikilink', ['cm-styled-wikilink']],
] as const).map(([name, [className, marker]]) => [name, { decoration: Decoration.mark({ class: className }), marker }]));

const frontmatterLine = Decoration.line({ class: 'cm-styled-frontmatter-line' });
const codeLine = Decoration.line({ class: 'cm-styled-code-line' });
const quoteLine = Decoration.line({ class: 'cm-styled-quote-line' });
const dividerLine = Decoration.line({ class: 'cm-styled-divider' });
/** A done task's text, struck through from its first character, so the checkbox and the gap before the text stay clear. */
const doneTask = Decoration.mark({ class: 'cm-styled-task-done' });
const headingLines = Array.from({ length: 6 }, (_, i) => Decoration.line({ class: `cm-styled-h${i + 1}` }));
const calloutPrefix = /^>[ \t]*\[!([a-z][\w-]*)\][+-]?[ \t]*/i;

function readText(state: EditorState, node: MarkdownNode, from: number, to: number): string {
  let text = '';
  node.cursor().iterate((ref) => {
    if (ref.from >= to || ref.to <= from) return false;
    if (ref.name === 'ObsidianComment') {
      text += state.sliceDoc(from, ref.from) + '…';
      from = ref.to;
      return false;
    }
  });
  return text + state.sliceDoc(from, to);
}

function readCells(state: EditorState, row: MarkdownNode): string[] {
  const separators = row.getChildren('TableDelimiter');
  const contents = row.getChildren('TableCell');
  const cells: string[] = [];
  let from = row.from;
  let index = 0;
  function cell(to: number) {
    const content = contents[index];
    if (!content || content.from < from || content.to > to) return '';
    index++;
    return readText(state, content, content.from, content.to).replace(/\\\|/g, '|');
  }
  for (const separator of separators) {
    const text = cell(separator.from);
    if (from !== row.from || text) cells.push(text);
    from = separator.to;
  }
  const last = cell(row.to);
  if (last || !separators.length) cells.push(last);
  return cells;
}

function tableWidget(state: EditorState, node: MarkdownNode): TableWidget | undefined {
  const header = node.getChild('TableHeader');
  const divider = node.getChild('TableDelimiter');
  if (!header || !divider) return;
  const row = (node: MarkdownNode): TableRow => ({ from: node.from, cells: readCells(state, node) });
  const alignments = state.sliceDoc(divider.from, divider.to).split('|')
    .map((part) => part.trim()).filter(Boolean)
    .map((part) => part.endsWith(':') ? (part.startsWith(':') ? 'center' : 'end') : 'start');
  return new TableWidget(row(header), node.getChildren('TableRow').map(row), alignments);
}

const idleWidgets = idleSourceDecorations((state) => {
  const decorations: Range<Decoration>[] = [];
  const markdownStart = frontmatterEnd(state);
  syntaxTree(state).iterate({
    from: markdownStart,
    enter(ref) {
      const { from, to, name, node } = ref;
      if (to <= markdownStart || name === 'Frontmatter') return false;
      if (name === 'Table') {
        const widget = tableWidget(state, node);
        if (widget) {
          decorations.push(Decoration.replace({ widget, block: true }).range(state.doc.lineAt(from).from, to));
        }
        return false;
      }
      if (name === 'ObsidianComment') {
        decorations.push(Decoration.replace({ widget: new CommentWidget(from) }).range(from, to));
        return false;
      }
    },
  });
  return decorations;
});

/*
 * Styled mode hides Markdown's markers (`**`, `*`, `~~`, `# `, `- `) even
 * beside the caret, so the note reads as formatted text while it is typed.
 * Hidden markers are atomic: the caret steps over them in one move. Inline
 * markers keep Backspace and Delete on the visible text (see `skipMarks`);
 * line markers (headings, list bullets) are removed whole, which turns the
 * line back into body text.
 */
interface StyledDecorations {
  decorations: DecorationSet;
  atomic: DecorationSet;
  inlineMarks: DecorationSet;
}

const pendingFormats = [['**', '**'], ['~~', '~~'], ['*', '*']] as const;

// Outranks CodeMirror's unlayered base `.cm-line { padding: 0 2px 0 6px }` rule.
const styledListTheme = EditorView.theme({
  '.cm-line.cm-styled-list-line': {
    paddingInlineStart: 'calc(6px + min(var(--cm-list-indent, 0em), 45%) + var(--cm-list-marker, 0em))',
    textIndent: 'calc(-1 * var(--cm-list-marker, 0em))',
  },
  '.cm-line.cm-styled-list-line > *': {
    textIndent: '0',
  },
});

function indentColumns(leading: string, tabSize: number): number {
  let cols = 0;
  for (const ch of leading) {
    cols += ch === '\t' ? tabSize - (cols % tabSize) : 1;
  }
  return cols;
}

function formatEm(value: number): string {
  return `${Number(value.toFixed(3))}em`;
}

function listLineDecoration(indentEm: number, markerEm: number): Decoration {
  return Decoration.line({
    class: 'cm-styled-list-line',
    attributes: {
      style: `--cm-list-indent: ${formatEm(indentEm)}; --cm-list-marker: ${formatEm(markerEm)};`,
    },
  });
}

function inlineDecorations(view: EditorView): StyledDecorations {
  const { state } = view;
  const visible = view.viewport;
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const inlineMarks: Range<Decoration>[] = [];
  const markdownStart = frontmatterEnd(state);

  function conceal(from: number, to: number, inline: boolean, decoration: Decoration = hiddenMark) {
    if (from >= to) return;
    decorations.push(decoration.range(from, to));
    atomic.push(hiddenMark.range(from, to));
    if (inline) inlineMarks.push(hiddenMark.range(from, to));
  }

  function applyListHangingIndent(lineFrom: number, markerStart: number, markerEm: number): number {
    const leading = state.sliceDoc(lineFrom, markerStart);
    if (!/^[ \t]*$/.test(leading)) return markerStart;
    const indentEm = indentColumns(leading, state.tabSize) * LIST_INDENT_STEP_EM;
    decorations.push(listLineDecoration(indentEm, markerEm).range(lineFrom));
    return lineFrom;
  }

  function result(): StyledDecorations {
    return {
      decorations: Decoration.set(decorations, true),
      atomic: Decoration.set(atomic, true),
      inlineMarks: Decoration.set(inlineMarks, true),
    };
  }

  function lineStyles(from: number, to: number, decoration: Decoration) {
    const first = state.doc.lineAt(Math.max(visible.from, from)).number;
    const last = state.doc.lineAt(Math.min(visible.to, to)).number;
    for (let number = first; number <= last; number++) {
      decorations.push(decoration.range(state.doc.line(number).from));
    }
  }

  function hide(from: number, to: number) {
    if (!selectionTouches(state, from, to)) decorations.push(hiddenMark.range(from, to));
  }

  if (markdownStart > visible.from) lineStyles(0, markdownStart - 1, frontmatterLine);
  if (markdownStart > visible.to) return result();

  syntaxTree(state).iterate({
    from: Math.max(visible.from, markdownStart),
    to: visible.to,
    enter({ node, name, from, to }) {
      if (to <= markdownStart || name === 'Frontmatter' || name === 'Table' || name === 'ObsidianComment') return false;
      if (name === 'FencedCode' || name === 'CodeBlock') {
        lineStyles(from, to, codeLine);
        return false;
      }
      if (name === 'TaskMarker') {
        const line = state.doc.lineAt(from);
        const listMarker = node.parent?.parent?.getChild('ListMark');
        const start = listMarker && listMarker.from >= line.from ? listMarker.from : from;
        const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
        const label = readText(state, node.parent!, to, line.to).trim() || 'Task';
        const checked = /[xX]/.test(state.sliceDoc(from + 1, from + 2));
        const widget = new TaskWidget(from + 1, checked, label);
        const replaceFrom = applyListHangingIndent(line.from, start, TASK_MARKER_WIDTH_EM);
        conceal(replaceFrom, to + space, false, Decoration.replace({ widget }));
        if (checked) {
          const textStart = to + /^[ \t]*/.exec(state.sliceDoc(to, line.to))![0].length;
          if (textStart < line.to) decorations.push(doneTask.range(textStart, line.to));
        }
      }
      if (name === 'HorizontalRule' && !selectionTouches(state, from, to)) {
        decorations.push(dividerLine.range(state.doc.lineAt(from).from), hiddenMark.range(from, to));
      } else if (name.startsWith('ATXHeading')) {
        const line = state.doc.lineAt(from);
        const level = Number(name.at(-1));
        decorations.push(headingLines[level - 1]!.range(line.from));
        for (const marker of node.getChildren('HeaderMark')) {
          const spaces = /^[ \t]*/.exec(state.sliceDoc(marker.to, line.to))![0].length;
          conceal(marker.from, marker.to + spaces, false);
        }
      } else if (name === 'Blockquote') {
        const first = state.doc.lineAt(from);
        const prefix = calloutPrefix.exec(state.sliceDoc(from, first.to));
        if (prefix) {
          const kind = prefix[1]!.toLowerCase();
          const end = from + prefix[0].length;
          const last = state.doc.lineAt(to);
          const accent = kind === 'warning' || kind === 'caution' ? 'warning'
            : kind === 'danger' || kind === 'error' ? 'danger'
              : kind === 'tip' || kind === 'success' ? 'tip' : 'note';
          const body = Decoration.line({ class: 'cm-styled-callout', attributes: { 'data-kind': accent } });
          lineStyles(from, to, body);
          decorations.push(Decoration.line({ class: 'cm-styled-callout-header' }).range(first.from));
          decorations.push(Decoration.line({ class: 'cm-styled-callout-footer' }).range(last.from));
          if (!selectionTouches(state, from, end)) {
            const marker = state.sliceDoc(end, first.to).trim()
              ? hiddenMark
              : Decoration.replace({ widget: new CalloutLabel(kind) });
            decorations.push(marker.range(from, end));
          }
        } else {
          lineStyles(from, to, quoteLine);
        }
      } else if (name === 'ListMark' && !node.parent?.getChild('Task')) {
        const list = node.parent?.parent?.name;
        if (list === 'BulletList' || list === 'OrderedList') {
          const line = state.doc.lineAt(from);
          const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
          const rawMarker = state.sliceDoc(from, to);
          const text = list === 'BulletList' ? '•' : rawMarker;
          const markerEm = list === 'BulletList' ? BULLET_MARKER_WIDTH_EM : orderedMarkerWidthEm(rawMarker);
          const replaceFrom = applyListHangingIndent(line.from, from, markerEm);
          conceal(replaceFrom, to + space, false, Decoration.replace({ widget: new ListMarkWidget(text) }));
        }
      } else if (name === 'QuoteMark') {
        let quote = node.parent;
        while (quote && quote.name !== 'Blockquote') quote = quote.parent;
        if (quote && from !== quote.from) {
          const first = state.doc.lineAt(quote.from);
          if (calloutPrefix.test(state.sliceDoc(quote.from, first.to))) {
            const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
            hide(from, to + space);
          }
        }
      }

      const inline = inlineStyles.get(name);
      if (inline) {
        const markers = inline.marker ? node.getChildren(inline.marker) : [];
        const first = markers[0];
        const last = markers.at(-1);
        const start = first?.to ?? from + 2;
        const end = last?.from ?? to - 2;
        if (start < end) {
          decorations.push(inline.decoration.range(start, end));
          if (inline.marker) {
            conceal(from, start, true);
            conceal(end, to, true);
          }
        }
      }
    },
  });

  // Marks turned on at the caret that Markdown does not read as a style
  // yet, `**|**` or `**word |**`, stay hidden while the caret is between them.
  const caret = state.selection.main;
  if (caret.empty && caret.head >= markdownStart && caret.head >= visible.from && caret.head <= visible.to) {
    for (const [open, close] of pendingFormats) {
      const start = pendingStart(state, caret, open, close);
      if (start < 0) continue;
      if (!decorations.some((range) => range.from < caret.head + close.length && range.to > start - open.length)) {
        conceal(start - open.length, start, true);
        conceal(caret.head, caret.head + close.length, true);
      }
      break;
    }
  }

  return result();
}

function touching(set: RangeSet<Decoration>, position: number, side: -1 | 1) {
  let found: { from: number; to: number } | null = null;
  set.between(position, position, (from, to) => {
    if (side < 0 ? to === position && from < to : from === position && from < to) {
      found = { from, to };
      return false;
    }
  });
  return found as { from: number; to: number } | null;
}

/**
 * Backspace or Delete beside a hidden inline marker edits the visible text
 * past it, so `**bold**|` + Backspace leaves `**bol**`, not `**bold`. Empty
 * marks turned on at the caret, `**|**`, go together.
 */
function skipMarks(side: -1 | 1) {
  return (view: EditorView) => {
    const plugin = view.plugin(inlinePreview);
    const { state } = view;
    const range = state.selection.main;
    if (!plugin || state.readOnly || !range.empty || state.selection.ranges.length > 1) return false;
    if (side < 0) {
      const marker = lineMarker(state, range.head);
      if (marker && range.head === marker.end && marker.end > marker.start) {
        view.dispatch({
          changes: { from: marker.start, to: marker.end },
          selection: EditorSelection.cursor(marker.start),
          userEvent: 'delete.backward',
        });
        return true;
      }
    }
    const marks = plugin.value.inlineMarks;
    const before = touching(marks, range.head, -1);
    const after = touching(marks, range.head, 1);
    if (before && after && before.to === after.from) {
      const open = state.sliceDoc(before.from, before.to);
      if (open === state.sliceDoc(after.from, after.to)) {
        view.dispatch({ changes: { from: before.from, to: after.to }, selection: EditorSelection.cursor(before.from), userEvent: 'delete' });
        return true;
      }
    }
    let position = range.head;
    for (let mark = touching(marks, position, side); mark; mark = touching(marks, position, side)) {
      position = side < 0 ? mark.from : mark.to;
    }
    if (position === range.head) return false;
    const line = state.doc.lineAt(position);
    if (side < 0 ? position === line.from : position === line.to) return false;
    const next = findClusterBreak(line.text, position - line.from, side > 0) + line.from;
    view.dispatch({
      changes: side < 0 ? { from: next, to: position } : { from: position, to: next },
      userEvent: side < 0 ? 'delete.backward' : 'delete.forward',
    });
    return true;
  };
}

/** Where a line's hidden heading, bullet, or task marker starts and the text after it begins. */
function lineMarker(state: EditorState, position: number) {
  const line = state.doc.lineAt(position);
  const indent = /^[ \t]*/.exec(line.text)![0].length;
  if (line.from + indent >= line.to || line.from < frontmatterEnd(state)) return null;
  const node = syntaxTree(state).resolveInner(line.from + indent, 1);
  const isHeading = node.name === 'HeaderMark' && node.parent?.name.startsWith('ATXHeading');
  const taskMarker = node.name === 'ListMark' ? node.parent?.getChild('Task')?.getChild('TaskMarker') : null;
  const isTask = Boolean(taskMarker && taskMarker.from >= line.from);
  const isList = node.name === 'ListMark' && !node.parent?.getChild('Task')
    && /^(Bullet|Ordered)List$/.test(node.parent?.parent?.name ?? '');
  if (node.from !== line.from + indent || !(isHeading || isList || isTask)) return null;
  const markerEnd = isTask ? taskMarker!.to : node.to;
  const spaces = /^[ \t]*/.exec(state.sliceDoc(markerEnd, line.to))![0].length;
  return { line, start: node.from, end: isHeading ? markerEnd + spaces : markerEnd + Math.min(spaces, 1) };
}

/**
 * Moving left from the text right after a hidden line marker goes to the end
 * of the line above (unlike `Home`, which keeps the caret at the text start).
 */
function leaveLineMarkerBack(view: EditorView) {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length > 1) return false;
  const marker = lineMarker(state, range.head);
  if (!marker || range.head !== marker.end || marker.end <= marker.start) return false;
  if (marker.line.number === 1) return true;
  const above = state.doc.line(marker.line.number - 1);
  if (above.from < frontmatterEnd(state)) return false;
  view.dispatch({ selection: EditorSelection.cursor(above.to), scrollIntoView: true, userEvent: 'select' });
  return true;
}

/**
 * Keeps a bare caret out of the gap before a hidden line marker, where typing
 * would break the heading, list, or task.
 */
const caretAfterLineMarker = State.transactionFilter.of((transaction: Transaction) => {
  const selection = transaction.selection;
  if (!selection || selection.ranges.length > 1 || !selection.main.empty) return transaction;
  const state = transaction.state;
  const head = selection.main.head;
  const marker = lineMarker(state, head);
  if (!marker || head > marker.start || marker.end <= marker.start) return transaction;
  if (marker.line.number > 1 && state.doc.line(marker.line.number - 1).from < frontmatterEnd(state)
    && !transaction.docChanged && transaction.startState.selection.main.empty
    && transaction.startState.selection.main.head === marker.end) {
    return transaction;
  }
  return [transaction, { selection: EditorSelection.cursor(marker.end), sequential: true }];
});

const inlinePreview = ViewPlugin.fromClass(class {
  value: StyledDecorations;
  constructor(view: EditorView) {
    this.value = inlineDecorations(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet || update.viewportChanged
        || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.value = inlineDecorations(update.view);
    }
  }
}, { decorations: (plugin) => plugin.value.decorations });

export const styledMarkdown = [
  styledListTheme,
  idleWidgets,
  inlinePreview,
  caretAfterLineMarker,
  listPaste,
  EditorView.atomicRanges.of((view) => view.plugin(inlinePreview)?.value.atomic ?? Decoration.none),
  Prec.highest(keymap.of([
    { key: 'ArrowLeft', run: leaveLineMarkerBack },
    { key: 'Backspace', run: skipMarks(-1) },
    { key: 'Delete', run: skipMarks(1) },
  ])),
  EditorView.editorAttributes.of({ class: 'outpost-cm-styled' }),
];
