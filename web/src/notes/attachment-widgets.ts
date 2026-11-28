import { syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Range } from '@codemirror/state';
import { Decoration, WidgetType, type EditorView } from '@codemirror/view';
import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import { contentItemURL, downloadItemURL } from '../drive/download';
import { resolveAttachment } from './attachment-api';
import { idleSourceDecorations, revealSource } from './idle-source';
import { frontmatterEnd } from './obsidian-syntax';

type AttachmentScope = { queryClient: QueryClient; userID: string; noteID: string; notePath: string };
export const attachmentScope = Facet.define<AttachmentScope, AttachmentScope | undefined>({
  combine: (values) => values[0],
});

type Asset = {
  syntax: 'wiki' | 'relative';
  target: string;
  label: string;
  image: boolean;
  dimensions?: { width: number; height?: number };
};

const cleanMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

function imageDimensions(size?: string) {
  const match = size?.trim().match(/^([1-9]\d{0,4})(?:x([1-9]\d{0,4}))?$/i);
  return match ? { width: Number(match[1]), height: match[2] ? Number(match[2]) : undefined } : undefined;
}

function relativeTarget(url: string) {
  let raw = url.startsWith('<') && url.endsWith('>') ? url.slice(1, -1) : url;
  // Match only Workspace-relative references. Never resolve a browser URL or
  // pass authored Markdown to an href or src.
  if (/^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(raw)) return;
  raw = cleanMarkdown(raw).split(/[?#]/, 1)[0]!;
  try {
    return decodeURIComponent(raw) || undefined;
  } catch {
    return undefined;
  }
}

const disposeWidget = new WeakMap<HTMLElement, () => void>();

class AttachmentWidget extends WidgetType {
  constructor(
    readonly scope: AttachmentScope,
    readonly asset: Asset,
    readonly source: string,
  ) { super(); }

  eq(other: AttachmentWidget) {
    return this.scope === other.scope && this.source === other.source;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const { asset, scope } = this;
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-note-attachment';
    const showSource = doc.createElement('button');
    showSource.type = 'button';
    showSource.className = 'cm-note-attachment-source';
    showSource.setAttribute('aria-label', `Edit ${asset.image ? 'image' : 'file link'} source: ${asset.label}`);
    showSource.addEventListener('mousedown', (event) => {
      if (event.button === 0) event.preventDefault();
    });
    showSource.addEventListener('click', () => revealSource(view, view.posAtDOM(wrapper)));
    wrapper.append(showSource);

    const query = new QueryObserver(scope.queryClient, {
      queryKey: ['note-attachments', scope.userID, scope.noteID, scope.notePath, asset.syntax, asset.target],
      queryFn: ({ signal }) => resolveAttachment(scope.noteID, { target: asset.target, syntax: asset.syntax }, signal),
      staleTime: 60_000,
      retry: false,
    });
    let rendered: string | undefined;
    const render = ({ data, status }: ReturnType<typeof query.getCurrentResult>) => {
      const key = status === 'success' ? [data.id, data.modified_at, data.size_bytes].join(':') : status;
      if (rendered === key) return;
      rendered = key;
      if (status !== 'success') {
        showSource.textContent = asset.image
          ? `${status === 'pending' ? 'Loading image' : 'Image unavailable'}: ${asset.label}`
          : this.source;
        wrapper.replaceChildren(showSource);
        return;
      }
      if (asset.image) {
        const image = doc.createElement('img');
        image.alt = asset.label;
        image.decoding = 'async';
        if (asset.dimensions) {
          const { width, height } = asset.dimensions;
          image.width = width;
          if (height) {
            image.height = height;
            image.style.aspectRatio = `${width} / ${height}`;
          }
        }
        image.addEventListener('load', () => view.requestMeasure());
        image.addEventListener('error', () => {
          if (showSource.contains(image)) showSource.textContent = `Image unavailable: ${asset.label}`;
          view.requestMeasure();
        });
        image.src = contentItemURL(data.id) + '?v=' + encodeURIComponent(key);
        showSource.replaceChildren(image);
        wrapper.replaceChildren(showSource);
      } else {
        const link = doc.createElement('a');
        link.href = downloadItemURL(data.id);
        link.download = data.name;
        link.textContent = asset.label;
        showSource.textContent = 'Edit source';
        showSource.classList.add('cm-note-file-edit');
        wrapper.replaceChildren(link, showSource);
      }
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

function collectAttachments(state: EditorState) {
  const scope = state.facet(attachmentScope);
  const decorations: Range<Decoration>[] = [];
  if (!scope) return decorations;
  const start = frontmatterEnd(state);
  syntaxTree(state).iterate({
    from: start,
    enter({ node, name, from, to }) {
      if (to <= start || ['Frontmatter', 'ObsidianComment', 'Table', 'InlineCode'].includes(name)) return false;
      if (name !== 'ObsidianEmbed' && name !== 'Image' && name !== 'Link') return;
      if (state.doc.lineAt(from).number !== state.doc.lineAt(to).number) return false;
      const source = state.sliceDoc(from, to);
      let asset: Asset;
      if (name === 'ObsidianEmbed') {
        const [path, size] = source.slice(3, -2).split('|', 2);
        const target = path?.split('#', 1)[0]?.trim();
        if (!target) return false;
        asset = { syntax: 'wiki', target, image: true, label: target.split('/').at(-1)!, dimensions: imageDimensions(size) };
      } else {
        const url = node.getChild('URL');
        const close = node.getChildren('LinkMark')[1];
        const target = url && relativeTarget(state.sliceDoc(url.from, url.to));
        const image = name === 'Image';
        if (!target || !close || (!image && (node.getChild('Image') || /\.md$/i.test(target)))) return;
        const rawLabel = state.sliceDoc(from + (image ? 2 : 1), close.from);
        const suffix = image ? /(?<!\\)\|([^|]+)$/.exec(rawLabel) : null;
        const dimensions = imageDimensions(suffix?.[1]);
        const label = cleanMarkdown(dimensions ? rawLabel.slice(0, suffix!.index).trimEnd() : rawLabel);
        asset = { syntax: 'relative', target, image, label: label || target.split('/').at(-1)!, dimensions };
      }
      decorations.push(Decoration.replace({ widget: new AttachmentWidget(scope, asset, source) }).range(from, to));
      return false;
    },
  });
  return decorations;
}

export const attachmentWidgets = idleSourceDecorations(collectAttachments,
  (before, after) => before.facet(attachmentScope) !== after.facet(attachmentScope));
