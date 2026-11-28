import { pickedCompletion, type CompletionSource } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Range } from '@codemirror/state';
import { Decoration, type EditorView, WidgetType } from '@codemirror/view';
import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import { downloadItemURL } from '../drive/download';
import { APIError } from '../api/result';
import { canCompleteInMarkdown } from './attachment-actions';
import { idleSourceDecorations, revealSource } from './idle-source';
import { createWikilinkNote, isPlainLinkClick, noteLinkHref, resolveWikilink, suggestWikilinks } from './link-api';
import { frontmatterEnd } from './obsidian-syntax';

export interface WikilinkScope {
  queryClient: QueryClient;
  userID: string;
  noteID: string;
  notePath: string;
  canCreate: boolean;
  open: (id: string, line?: number) => void;
  announce: (message: string) => void;
}

export const wikilinkScope = Facet.define<WikilinkScope, WikilinkScope | undefined>({
  combine: (values) => values[0],
});

export const completeWikilink: CompletionSource = async (context) => {
  const { state, pos } = context;
  const scope = state.facet(wikilinkScope);
  if (!scope || !canCompleteInMarkdown(state, pos)) return null;
  const match = context.matchBefore(/(?<![!\[\\])\[\[[^\][|\r\n]{0,160}/);
  if (!match) return null;
  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
  const query = match.text.slice(2);
  const matches = await suggestWikilinks(scope.noteID, query, controller.signal).catch(() => undefined);
  if (context.aborted || !matches?.items?.length) return null;

  const suffix = state.sliceDoc(pos, Math.min(state.doc.length, pos + 2));
  return {
    from: match.from,
    to: pos + (/^\]{1,2}/.exec(suffix)?.[0].length ?? 0),
    filter: false,
    options: matches.items.map((item) => ({
      label: item.label,
      detail: item.path,
      apply(view, completion, from, to) {
        const insert = `[[${item.target}]]`;
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
          userEvent: 'input.complete',
          scrollIntoView: true,
        });
      },
    })),
  };
};

const disposeWidget = new WeakMap<HTMLElement, () => void>();

class WikilinkWidget extends WidgetType {
  constructor(readonly scope: WikilinkScope, readonly target: string) {
    super();
  }

  eq(other: WikilinkWidget) {
    return other.scope === this.scope && other.target === this.target;
  }

  toDOM(view: EditorView) {
    const { scope, target } = this;
    const doc = view.dom.ownerDocument;
    const delimiter = target.indexOf('|');
    const label = (delimiter < 0 ? target : target.slice(delimiter + 1).trim() || target.slice(0, delimiter)).trim();
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-note-wikilink';
    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-note-wikilink-edit';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit wikilink source: ${label}`);
    edit.addEventListener('click', () => revealSource(view, view.posAtDOM(wrapper)));
    wrapper.addEventListener('mousedown', (event) => {
      if (event.button === 0 && event.target instanceof HTMLElement && event.target.closest('button, a')) {
        event.preventDefault();
      }
    });

    const query = new QueryObserver(scope.queryClient, {
      queryKey: ['notes', scope.userID, 'wikilink', scope.noteID, scope.notePath, target],
      queryFn: ({ signal }) => resolveWikilink(scope.noteID, target, signal),
      staleTime: 30_000,
      retry: false,
    });

    let pending = false;
    let rendered = '';
    const render = ({ data, status }: ReturnType<typeof query.getCurrentResult>) => {
      const key = JSON.stringify([status, data, pending]);
      if (key === rendered) return;
      rendered = key;
      let control: HTMLElement;
      if (data?.target) {
        const destination = data.target;
        const link = doc.createElement('a');
        if (destination.in_note_folder) {
          link.href = noteLinkHref(destination.id, data.heading_line);
          link.addEventListener('click', (event) => {
            if (isPlainLinkClick(event)) {
              event.preventDefault();
              scope.announce('');
              scope.open(destination.id, data.heading_line);
            }
          });
        } else {
          link.href = downloadItemURL(destination.id);
          link.download = destination.name;
        }
        control = link;
      } else if (data?.creatable && scope.canCreate) {
        const create = doc.createElement('button');
        create.type = 'button';
        create.className = 'cm-note-wikilink-missing';
        create.setAttribute('aria-label', `Create Note: ${label}`);
        create.disabled = pending;
        create.addEventListener('click', async () => {
          if (pending) return;
          pending = true;
          create.disabled = true;
          scope.announce('');
          try {
            const created = await createWikilinkNote(scope.noteID, target);
            void scope.queryClient.invalidateQueries({ queryKey: ['notes', scope.userID] });
            if (wrapper.isConnected) scope.open(created.id);
          } catch (error) {
            // Another tab may have created this Note after the last resolution.
            if (error instanceof APIError && error.status === 409) {
              const latest = (await query.refetch()).data;
              if (latest?.target && wrapper.isConnected) {
                scope.open(latest.target.id, latest.heading_line);
                return;
              }
            }
            if (wrapper.isConnected) {
              scope.announce(error instanceof APIError ? error.message : 'Could not create the linked Note.');
            }
          } finally {
            pending = false;
            rendered = '';
            if (wrapper.isConnected) render(query.getCurrentResult());
          }
        });
        control = create;
      } else {
        control = doc.createElement('span');
        control.className = 'cm-note-wikilink-missing';
        if (data?.status === 'ambiguous') control.title = 'Multiple Notes match. Edit the link to use a folder path.';
        if (data?.status === 'missing') control.title = 'Note unavailable';
        if (status === 'error') control.title = 'Could not resolve this link';
      }
      control.textContent = label;
      wrapper.replaceChildren(control, edit);
      view.requestMeasure();
    };
    disposeWidget.set(wrapper, query.subscribe(render));
    render(query.getCurrentResult());
    return wrapper;
  }

  destroy(dom: HTMLElement) {
    disposeWidget.get(dom)?.();
    disposeWidget.delete(dom);
  }
}

function collectWikilinks(state: EditorState) {
  const scope = state.facet(wikilinkScope);
  const links: Range<Decoration>[] = [];
  if (!scope) return links;
  const start = frontmatterEnd(state);
  syntaxTree(state).iterate({
    from: start,
    enter({ name, from, to }) {
      if (to <= start || name === 'Table' || name === 'ObsidianComment' || name === 'Frontmatter') return false;
      if (name !== 'ObsidianWikilink') return;
      const target = state.sliceDoc(from + 2, to - 2);
      if (target.length <= 4096 && target.trim()) {
        links.push(Decoration.replace({ widget: new WikilinkWidget(scope, target) }).range(from, to));
      }
      return false;
    },
  });
  return links;
}

export const wikilinkWidgets = idleSourceDecorations(collectWikilinks,
  (before, after) => before.facet(wikilinkScope) !== after.facet(wikilinkScope));
