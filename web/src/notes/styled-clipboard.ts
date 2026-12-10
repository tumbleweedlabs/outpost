import type { EditorState, TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  advancePastConcealedInlineMarks,
  concealedClosingHeadingEnd,
  concealedLineMarkers,
  isOnlyConcealedInlineMarks,
} from './line-markers';

export interface ExpandedClipboardRange {
  from: number;
  to: number;
  expanded: boolean;
}

/**
 * In Styled mode, a selection starting right after a concealed line marker
 * (`### `, `> `, `- `, `1. `, `- [ ] `) drops that prefix from the raw slice.
 * Expand the range back to `startLine.from` when:
 * - the selection covers the full visible content of a single line, or
 * - the selection spans multiple lines starting after a concealed line marker.
 * Partial intra-line selections stay literal plain text.
 */
export function expandStyledClipboardRange(
  state: EditorState,
  range: { from: number; to: number },
): ExpandedClipboardRange {
  if (range.from >= range.to) {
    return { from: range.from, to: range.to, expanded: false };
  }

  const startLine = state.doc.lineAt(range.from);
  const endLine = state.doc.lineAt(range.to);
  const markers = concealedLineMarkers(state, startLine);
  if (markers.length === 0) {
    return { from: range.from, to: range.to, expanded: false };
  }

  const prefixEnd = markers[markers.length - 1]!.end;
  if (range.from <= startLine.from) {
    return { from: range.from, to: range.to, expanded: false };
  }
  if (range.from > prefixEnd && !isOnlyConcealedInlineMarks(state, prefixEnd, range.from)) {
    return { from: range.from, to: range.to, expanded: false };
  }

  let effectiveTo = range.to;
  const isMultiLine = endLine.number > startLine.number;
  if (!isMultiLine) {
    const afterMarks = advancePastConcealedInlineMarks(state, range.to, startLine.to);
    const closingEnd = concealedClosingHeadingEnd(state, startLine, afterMarks);
    if (closingEnd !== null) {
      effectiveTo = closingEnd;
    } else if (!/\S/.test(state.sliceDoc(afterMarks, startLine.to))) {
      effectiveTo = afterMarks;
    } else {
      return { from: range.from, to: range.to, expanded: false };
    }
  }

  return { from: startLine.from, to: effectiveTo, expanded: true };
}

export function handleStyledClipboard(
  event: Pick<ClipboardEvent, 'type' | 'defaultPrevented' | 'clipboardData' | 'preventDefault' | 'target'>,
  view: { state: EditorState; dispatch(spec: TransactionSpec): void },
): boolean {
  if (event.defaultPrevented) return false;
  const targetTag = (event.target as { tagName?: string } | null)?.tagName;
  if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return false;
  const clipboard = event.clipboardData;
  if (!clipboard) return false;

  const { state } = view;
  const nonEmpty = state.selection.ranges.filter((range) => !range.empty);
  if (nonEmpty.length === 0) return false;

  const adjusted = nonEmpty.map((range) => expandStyledClipboardRange(state, range));
  if (!adjusted.some((item) => item.expanded)) return false;

  let text = adjusted.map(({ from, to }) => state.sliceDoc(from, to)).join(state.lineBreak);
  for (const filter of state.facet(EditorView.clipboardOutputFilter)) {
    text = filter(text, state);
  }

  event.preventDefault();
  clipboard.clearData?.();
  clipboard.setData('text/plain', text);
  if (event.type === 'cut' && !state.readOnly) {
    view.dispatch({
      changes: adjusted.map(({ from, to }) => ({ from, to })),
      scrollIntoView: true,
      userEvent: 'delete.cut',
    });
  }
  return true;
}

/**
 * Preserves concealed Markdown line prefixes (headings, blockquotes, lists,
 * checklists) on full-line and multi-line copy/cut in Styled mode without
 * leaving orphaned markers on cut. Omitted from Raw mode so Raw stays literal.
 */
export const styledClipboard = EditorView.domEventHandlers({
  copy(event, view) {
    return handleStyledClipboard(event, view);
  },
  cut(event, view) {
    return handleStyledClipboard(event, view);
  },
});
