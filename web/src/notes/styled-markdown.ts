import { syntaxTree } from '@codemirror/language';
import type { EditorState, Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { idleSourceDecorations, selectionTouches } from './idle-source';
import { frontmatterEnd } from './obsidian-syntax';
import { CalloutLabel, CommentWidget, TableWidget, TaskWidget, type TableRow } from './styled-widgets';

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
const doneTaskLine = Decoration.line({ class: 'cm-styled-task-done' });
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
      if (name === 'TaskMarker') {
        const line = state.doc.lineAt(from);
        const listMarker = node.parent?.parent?.getChild('ListMark');
        const start = listMarker && listMarker.from >= line.from ? listMarker.from : from;
        const label = readText(state, node.parent!, to, line.to).trim() || 'Task';
        const widget = new TaskWidget(from + 1, /[xX]/.test(state.sliceDoc(from + 1, from + 2)), label);
        decorations.push(Decoration.replace({ widget }).range(start, to));
      }
    },
  });
  return decorations;
});

function inlineDecorations(view: EditorView) {
  const { state } = view;
  const visible = view.viewport;
  const decorations: Range<Decoration>[] = [];
  const markdownStart = frontmatterEnd(state);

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
  if (markdownStart > visible.to) return Decoration.set(decorations, true);

  syntaxTree(state).iterate({
    from: Math.max(visible.from, markdownStart),
    to: visible.to,
    enter({ node, name, from, to }) {
      if (to <= markdownStart || name === 'Frontmatter' || name === 'Table' || name === 'ObsidianComment') return false;
      if (name === 'FencedCode' || name === 'CodeBlock') {
        lineStyles(from, to, codeLine);
        return false;
      }
      if (name === 'TaskMarker' && /[xX]/.test(state.sliceDoc(from + 1, from + 2))) {
        decorations.push(doneTaskLine.range(state.doc.lineAt(from).from));
      }
      if (name === 'HorizontalRule' && !selectionTouches(state, from, to)) {
        decorations.push(dividerLine.range(state.doc.lineAt(from).from), hiddenMark.range(from, to));
      } else if (name.startsWith('ATXHeading')) {
        const line = state.doc.lineAt(from);
        const level = Number(name.at(-1));
        decorations.push(headingLines[level - 1]!.range(line.from));
        for (const marker of node.getChildren('HeaderMark')) {
          const spaces = /^[ \t]*/.exec(state.sliceDoc(marker.to, line.to))![0].length;
          hide(marker.from, marker.to + spaces);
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
          if (!selectionTouches(state, from, to)) {
            decorations.push(hiddenMark.range(from, start), hiddenMark.range(end, to));
          }
        }
      }
    },
  });

  return Decoration.set(decorations, true);
}

const inlinePreview = ViewPlugin.fromClass(class {
  decorations;
  constructor(view: EditorView) {
    this.decorations = inlineDecorations(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet || update.viewportChanged
        || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = inlineDecorations(update.view);
    }
  }
}, { decorations: (plugin) => plugin.decorations });

export const styledMarkdown = [
  idleWidgets,
  inlinePreview,
  EditorView.editorAttributes.of({ class: 'outpost-cm-styled' }),
];
