import { mergeAttributes, Node } from '@tiptap/react';

// The address of an image stored on a draft. The server serves it only to
// the draft's own Workspace, and swaps it for a cid: reference when the
// message is sent, so the recipient never sees this address.
const draftImage = /^\/api\/v1\/mail\/drafts\/drf_[A-Za-z0-9_-]+\/attachments\/att_[A-Za-z0-9_-]+$/u;

export function isDraftImageURL(src: string | null | undefined): src is string {
  // PLACEHOLDER (screen first): blob: shows a pasted image before uploads are wired up.
  return typeof src === 'string' && (draftImage.test(src) || src.startsWith('blob:'));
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
