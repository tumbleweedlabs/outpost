import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useRef } from 'react';
import { FloatingEmojiShortcodeMenu, useTipTapEmojiShortcode } from './compose-emoji';
import { messageFormatting, Toolbar } from './editor';

// The signature box in Settings → Mail: the composer's formatting (bold,
// lists, links) without images, so a signature looks the same in a message.
export function SignatureEditor({
  initialHTML,
  onChange,
  labelledBy,
  describedBy,
}: {
  initialHTML: string;
  onChange: (html: string) => void;
  labelledBy: string;
  describedBy?: string;
}) {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  const emojiShortcode = useTipTapEmojiShortcode();
  const { bindEditor } = emojiShortcode;
  const editor = useEditor({
    extensions: [
      messageFormatting(),
      Placeholder.configure({ placeholder: 'Add a signature' }),
      emojiShortcode.extension,
    ],
    content: initialHTML,
    immediatelyRender: true,
    editorProps: {
      attributes: {
        class: 'compose-editor-content signature-editor-content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-labelledby': labelledBy,
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        'data-testid': 'identity-signature',
      },
    },
    onUpdate: ({ editor: current }) =>
      onChangeRef.current(current.isEmpty ? '' : current.getHTML()),
  });
  useEffect(() => {
    bindEditor(editor);
    return () => bindEditor(null);
  }, [bindEditor, editor]);
  return (
    <div className="compose-editor signature-editor">
      <EditorContent editor={editor} className="compose-editor-scroll" />
      <FloatingEmojiShortcodeMenu
        controller={emojiShortcode.controller}
        anchorRect={emojiShortcode.anchorRect}
      />
      <Toolbar editor={editor} onPickerOpen={emojiShortcode.closeMenu} />
    </div>
  );
}
