import { ensureSyntaxTree, language, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';

const MAX_PARSE_ATTEMPTS = 50;
const PARSE_TIMEOUT_MS = 10_000;

/**
 * Deterministically completes CodeMirror 6's incremental syntax-tree parse for
 * `state` and materializes the finished tree into a new `EditorState` so
 * `syntaxTree(state)` and every syntax-dependent `StateField` observe the full
 * tree regardless of CPU load or the 20 ms `LanguageState.apply` parse budget.
 */
export function finishParse(state: EditorState): EditorState {
  if (!state.facet(language)) return state;
  const end = state.doc.length;
  let tree = ensureSyntaxTree(state, end, PARSE_TIMEOUT_MS);
  for (
    let attempts = 1;
    (!tree || !syntaxTreeAvailable(state, end)) && attempts < MAX_PARSE_ATTEMPTS;
    attempts++
  ) {
    tree = ensureSyntaxTree(state, end, PARSE_TIMEOUT_MS);
  }
  if (!tree || !syntaxTreeAvailable(state, end)) {
    throw new Error(`finishParse: syntax tree did not complete up to ${end}`);
  }
  if (syntaxTree(state) === tree) return state;
  return state.update({}).state;
}
