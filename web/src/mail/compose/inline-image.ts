import { mergeAttributes, Node, type Editor } from '@tiptap/react';
import type { Node as DocNode } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';

// The address of an image stored on a draft. The server serves it only to
// the draft's own Workspace, and swaps it for a cid: reference when the
// message is sent, so the recipient never sees this address.
const draftImage = /^\/api\/v1\/mail\/drafts\/drf_[A-Za-z0-9_-]+\/attachments\/att_[A-Za-z0-9_-]+$/u;

export function isDraftImageURL(src: string | null | undefined): src is string {
  return typeof src === 'string' && draftImage.test(src);
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    inlineImage: {
      insertInlineImage: (attrs: { src: string; alt?: string }) => ReturnType;
    };
  }
}

// An image pasted or dropped into the body. Only images stored on a draft
// load: any other <img> in HTML handed to the editor is dropped, so a quote
// or a pasted page can never make the composer fetch a remote address.
export const InlineImage = Node.create({
  name: 'inlineImage',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: '' },
    };
  },

  parseHTML() {
    return [{
      tag: 'img[src]',
      getAttrs: (element) => {
        const src = element.getAttribute('src');
        return isDraftImageURL(src) ? { src, alt: element.getAttribute('alt') ?? '' } : false;
      },
    }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes, { class: 'compose-inline-image' })];
  },

  addCommands() {
    return {
      insertInlineImage: (attrs) => ({ commands }) => isDraftImageURL(attrs.src) &&
        commands.insertContent({ type: this.name, attrs }),
    };
  },
});

// pinCursor remembers where the cursor is and follows that place as the text
// changes, so images that finish uploading later land where they were pasted
// or dropped. insert puts the stored images there, in order, and lets go.
// When the editor was replaced meanwhile, they go at its cursor instead.
export function pinCursor(editor: Editor) {
  let at = pinPosition(editor.state.doc, editor.state.selection.from);
  const follow = ({ transaction }: { transaction: Transaction }) => {
    at = transaction.mapping.map(at, -1);
  };
  editor.on('transaction', follow);
  return (current: Editor | null, images: { src: string; alt: string }[]) => {
    editor.off('transaction', follow);
    const nodes = images.filter((image) => isDraftImageURL(image.src)).map((attrs) => ({ type: 'inlineImage', attrs }));
    if (!current || nodes.length === 0) return;
    if (current === editor && !editor.isDestroyed) {
      current.chain().focus().insertContentAt(Math.min(at, current.state.doc.content.size), nodes).run();
    } else {
      current.chain().focus().insertContent(nodes).run();
    }
  };
}

// pinPosition is the place to follow for a cursor at `from`. A click below
// the last line can leave the cursor between blocks instead of in the text.
// Followed from there, the place would slide past everything typed next, so
// it moves to the end of the block before it.
export function pinPosition(doc: DocNode, from: number): number {
  const place = doc.resolve(from);
  return place.parent.inlineContent ? from : Selection.near(place, -1).to;
}
