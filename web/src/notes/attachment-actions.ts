import { closeCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Facet, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { searchAttachmentImages } from './attachment-api';
import { frontmatterEnd } from './obsidian-syntax';

interface AttachmentActions {
  open: (view: EditorView, from: number, to: number, query?: string) => void;
  select: (view: EditorView, from: number, to: number, id: string) => void;
}

export const attachmentActions = Facet.define<AttachmentActions, AttachmentActions | undefined>({
  combine: (values) => values[0],
});

export function canCompleteInMarkdown(state: EditorState, pos: number) {
  if (state.readOnly || !state.selection.main.empty || pos < frontmatterEnd(state)) return false;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const node = tree.resolveInner(pos, -1).cursor();
  do {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'ObsidianComment', 'Frontmatter'].includes(node.name)) return false;
  } while (node.parent());
  return true;
}

export const openAttachmentPicker: Completion = {
  label: 'Embed Drive image',
  apply(view, _completion, from, to) {
    closeCompletion(view);
    view.state.facet(attachmentActions)?.open(view, from, to);
  },
};

export const completeAttachment: CompletionSource = async (context) => {
  const { state, pos } = context;
  const actions = state.facet(attachmentActions);
  if (!actions || !canCompleteInMarkdown(state, pos)) return null;
  const match = context.matchBefore(/!\[\[[^\][|\r\n]{0,120}/);
  if (!match || match.from < frontmatterEnd(state)) return null;
  const query = match.text.slice(3);
  const browse: Completion = {
    ...openAttachmentPicker,
    apply(view, _completion, from, to) {
      closeCompletion(view);
      actions.open(view, from, to, query);
    },
  };
  const options = [browse];
  if (query.trim()) {
    const controller = new AbortController();
    context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
    const matches = await searchAttachmentImages(query, controller.signal).catch(() => undefined);
    if (context.aborted) return null;
    for (const item of matches?.items ?? []) {
      options.push({
        label: item.name,
        detail: item.path,
        type: 'image',
        apply(view, _completion, from, to) {
          closeCompletion(view);
          actions.select(view, from, to, item.id);
        },
      });
    }
  }
  // CodeMirror automatically adds a closing bracket. Replace only the closer
  // that belongs to the in-progress embed.
  const suffix = state.sliceDoc(pos, Math.min(state.doc.length, pos + 2));
  return { from: match.from, to: pos + (/^\]{1,2}/.exec(suffix)?.[0].length ?? 0), options, filter: false };
};
