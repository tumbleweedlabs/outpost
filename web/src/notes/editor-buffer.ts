import { Annotation, Compartment, EditorState, RangeSetBuilder, StateField, Text, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';

export type EditorMode = 'styled' | 'raw';
export const propertyEdit = Annotation.define<boolean>();

/**
 * Detect whether a UTF-8 Markdown document uses pure CRLF line endings.
 * Explicit lineSeparator configuration in CodeMirror 6 guarantees that untouched
 * lines, CRLF vs LF endings, mixed endings, missing trailing newlines, and UTF-8
 * BOMs round-trip byte-for-byte without normalization.
 */
export function detectLineSeparator(content: string): '\r\n' | '\n' {
  if (content.includes('\r\n') && !content.replace(/\r\n/g, '').includes('\n')) {
    return '\r\n';
  }
  return '\n';
}

/**
 * Serialize the CodeMirror document using the state's configured lineBreak
 * (unlike doc.toString(), which always joins lines with LF).
 */
export function serializeEditorDoc(state: EditorState): string {
  return state.doc.sliceString(0, state.doc.length, state.lineBreak);
}

export const outpostHighlightStyle = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--text-primary)', fontWeight: '650' },
  { tag: t.strong, fontWeight: '650', color: 'var(--text-primary)' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-muted)' },
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword], color: 'var(--accent-text)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--status-ok)' },
  { tag: [t.number, t.bool, t.atom], color: 'var(--status-warn)' },
  { tag: [t.comment, t.meta], color: 'var(--text-muted)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--accent-text)' },
  { tag: [t.processingInstruction, t.punctuation], color: 'var(--text-muted)' },
  { tag: t.link, color: 'var(--accent-text)', textDecoration: 'underline' },
  { tag: t.url, color: 'var(--text-muted)' },
]);

export const outpostSyntaxTheme = syntaxHighlighting(outpostHighlightStyle);

const hiddenMark = Decoration.replace({});
const inlineCodeMark = Decoration.mark({ class: 'cm-styled-inline-code' });
const boldMark = Decoration.mark({ class: 'cm-styled-bold' });
const italicMark = Decoration.mark({ class: 'cm-styled-italic' });
const strikeMark = Decoration.mark({ class: 'cm-styled-strike' });
const highlightMark = Decoration.mark({ class: 'cm-styled-highlight' });
const wikilinkMark = Decoration.mark({ class: 'cm-styled-wikilink' });
const commentMark = Decoration.mark({ class: 'cm-styled-comment' });
const frontmatterLine = Decoration.line({ class: 'cm-styled-frontmatter-line' });
const codeFenceLine = Decoration.line({ class: 'cm-styled-code-line' });
const blockquoteLine = Decoration.line({ class: 'cm-styled-quote-line' });
const headingLines = [
  Decoration.line({ class: 'cm-styled-h1' }),
  Decoration.line({ class: 'cm-styled-h2' }),
  Decoration.line({ class: 'cm-styled-h3' }),
  Decoration.line({ class: 'cm-styled-h4' }),
  Decoration.line({ class: 'cm-styled-h5' }),
  Decoration.line({ class: 'cm-styled-h6' }),
];

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function findFrontmatterEndLine(doc: Text): number {
  if (doc.lines < 2) return 0;
  const first = doc.line(1).text.replace(/^\uFEFF|\r$/g, '');
  if (first !== '---') return 0;
  for (let n = 2; n <= doc.lines; n++) {
    const text = doc.line(n).text.replace(/\r$/, '');
    if (text === '---' || text === '...') {
      return n;
    }
  }
  return 0;
}

interface DocumentStructure {
  fmEnd: number;
  codeLines: Set<number>;
}

function scanDocumentStructure(state: EditorState): DocumentStructure {
  const fmEnd = findFrontmatterEndLine(state.doc);
  let inCodeFence = false;
  let fenceChar = '';
  const codeLines = new Set<number>();
  for (let n = 1; n <= state.doc.lines; n++) {
    if (n <= fmEnd) continue;
    const text = state.doc.line(n).text;
    const fence = text.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inCodeFence) {
        inCodeFence = true;
        fenceChar = fence[1]![0]!;
        codeLines.add(n);
      } else if (fence[1]![0] === fenceChar) {
        codeLines.add(n);
        inCodeFence = false;
        fenceChar = '';
      } else {
        codeLines.add(n);
      }
    } else if (inCodeFence) {
      codeLines.add(n);
    }
  }
  return { fmEnd, codeLines };
}

function buildStyledDecorations(view: EditorView, structure: DocumentStructure): DecorationSet {
  const { state } = view;
  const items: Range<Decoration>[] = [];
  const { fmEnd, codeLines } = structure;

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = state.doc.lineAt(pos);
      const lineNum = line.number;
      const text = line.text;

      if (lineNum <= fmEnd) {
        items.push(frontmatterLine.range(line.from));
        pos = line.to + 1;
        continue;
      }

      if (codeLines.has(lineNum)) {
        items.push(codeFenceLine.range(line.from));
        pos = line.to + 1;
        continue;
      }

      const heading = text.match(/^(#{1,6})(\s+)/);
      if (heading) {
        const level = heading[1]!.length;
        items.push(headingLines[level - 1]!.range(line.from));
        const markerEnd = line.from + heading[0]!.length;
        if (!selectionTouches(state, line.from, markerEnd)) {
          items.push(hiddenMark.range(line.from, markerEnd));
        }
      } else if (/^\s*>\s?/.test(text)) {
        items.push(blockquoteLine.range(line.from));
      }

      // Token-local inline decorations: reveal raw syntax only when cursor touches token.
      const inlinePatterns: { regex: RegExp; open: number; close: number; mark: Decoration }[] = [
        { regex: /`([^`\n]+)`/g, open: 1, close: 1, mark: inlineCodeMark },
        { regex: /\*\*([^*\n]+)\*\*/g, open: 2, close: 2, mark: boldMark },
        { regex: /~~([^~\n]+)~~/g, open: 2, close: 2, mark: strikeMark },
        { regex: /==([^=\n]+)==/g, open: 2, close: 2, mark: highlightMark },
        { regex: /%%([^%\n]+)%%/g, open: 2, close: 2, mark: commentMark },
        { regex: /\[\[([^\]\n]+)\]\]/g, open: 2, close: 2, mark: wikilinkMark },
        { regex: /(?<!\*)\*([^*\n]+)\*(?!\*)/g, open: 1, close: 1, mark: italicMark },
        { regex: /(?<![\w_])_([^_\n]+)_(?![\w_])/g, open: 1, close: 1, mark: italicMark },
      ];

      const occupied: [number, number][] = [];
      const overlaps = (start: number, end: number) =>
        occupied.some(([a, b]) => start < b && end > a);

      for (const { regex, open, close, mark } of inlinePatterns) {
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(text)) !== null) {
          const mStart = line.from + match.index;
          const mEnd = mStart + match[0]!.length;
          if (overlaps(mStart, mEnd)) continue;
          occupied.push([mStart, mEnd]);
          const innerStart = mStart + open;
          const innerEnd = mEnd - close;
          if (innerEnd <= innerStart) continue;
          items.push(mark.range(innerStart, innerEnd));
          if (!selectionTouches(state, mStart, mEnd)) {
            items.push(hiddenMark.range(mStart, innerStart));
            items.push(hiddenMark.range(innerEnd, mEnd));
          }
        }
      }

      pos = line.to + 1;
    }
  }

  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of items) {
    builder.add(item.from, item.to, item.value);
  }
  return builder.finish();
}

function hideFrontmatter(state: EditorState): DecorationSet {
  const end = findFrontmatterEndLine(state.doc);
  if (!end || end === state.doc.lines) return Decoration.none;
  const to = state.doc.line(end).to;
  if (selectionTouches(state, 0, to)) return Decoration.none;
  return Decoration.set([Decoration.replace({ block: true }).range(0, to)]);
}

const styledFrontmatter = StateField.define<DecorationSet>({
  create: hideFrontmatter,
  update(value, transaction) {
    return transaction.docChanged || transaction.selection ? hideFrontmatter(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const protectHiddenFrontmatter = EditorState.changeFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(propertyEdit) ||
    transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return true;
  const hidden = transaction.startState.field(styledFrontmatter).iter();
  if (!hidden.value) return true;

  // Protect the closing delimiter's newline as well as the hidden text.
  // Inserting at the start of the first body line remains valid.
  let touchesFrontmatter = false;
  transaction.changes.iterChangedRanges((from) => {
    if (from <= hidden.to) touchesFrontmatter = true;
  });
  return !touchesFrontmatter;
});

export function createStyledExtension(): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      structure: DocumentStructure;
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.structure = scanDocumentStructure(view.state);
        this.decorations = buildStyledDecorations(view, this.structure);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.structure = scanDocumentStructure(update.state);
        }
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildStyledDecorations(update.view, this.structure);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [
    plugin,
    styledFrontmatter,
    protectHiddenFrontmatter,
    EditorView.atomicRanges.of((view) => view.state.field(styledFrontmatter)),
    EditorView.editorAttributes.of({ class: 'outpost-cm-styled' }),
  ];
}

export function createRawExtension(): Extension {
  return [
    lineNumbers(),
    EditorView.editorAttributes.of({ class: 'outpost-cm-raw' }),
  ];
}

export interface EditorBufferConfig {
  doc: string;
  mode: EditorMode;
  modeCompartment: Compartment;
  onToggleMode?: () => void;
  onDocChange?: (nextDoc: string) => void;
}

export function createMarkdownEditorState({
  doc,
  mode,
  modeCompartment,
  onToggleMode,
  onDocChange,
}: EditorBufferConfig): EditorState {
  const lineSeparator = detectLineSeparator(doc);
  const extensions: Extension[] = [
    EditorState.lineSeparator.of(lineSeparator),
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      'aria-label': 'Note editor',
      spellcheck: 'true',
    }),
    yamlFrontmatter({
      content: markdown({
        base: markdownLanguage,
        extensions: [GFM],
      }),
    }),
    outpostSyntaxTheme,
    keymap.of([
      ...(onToggleMode
        ? [{
            key: 'Mod-e',
            run: () => {
              onToggleMode();
              return true;
            },
          }]
        : []),
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
    ]),
    modeCompartment.of(mode === 'styled' ? createStyledExtension() : createRawExtension()),
  ];

  if (onDocChange) {
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onDocChange(serializeEditorDoc(update.state));
        }
      }),
    );
  }

  const text = Text.of(doc.split(lineSeparator));
  const yamlEnd = mode === 'styled' ? findFrontmatterEndLine(text) : 0;
  const anchor = yamlEnd > 0 && yamlEnd < text.lines ? text.line(yamlEnd + 1).from : 0;
  return EditorState.create({ doc: text, selection: { anchor }, extensions });
}
