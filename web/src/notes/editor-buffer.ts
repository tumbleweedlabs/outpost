import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { obsidianSyntax } from './obsidian-syntax';
import { styledMarkdown } from './styled-markdown';
import { formattingKeys, styledActions } from './styled-actions';

export type EditorMode = 'styled' | 'raw';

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

export function createStyledExtension(): Extension {
  return [styledMarkdown, styledActions];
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
        extensions: [obsidianSyntax],
      }),
    }),
    outpostSyntaxTheme,
    formattingKeys,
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

  return EditorState.create({ doc, extensions });
}
