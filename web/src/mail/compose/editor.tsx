import { Placeholder } from '@tiptap/extensions';
import { EditorContent, Extension, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  Code,
  Heading,
  Italic,
  Link2,
  List,
  ListOrdered,
  Quote,
  Strikethrough,
  Underline,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { InlineImage } from './inline-image';
import { Signature } from './signature-node';

const allowedLink = /^(?:https?:\/\/|mailto:)/iu;

// The formatting a message can hold. Anything else in HTML handed to the
// editor (scripts, images, styles) is dropped as it loads.
export function messageFormatting() {
  return StarterKit.configure({
    heading: { levels: [1, 2, 3] },
    link: {
      openOnClick: false,
      autolink: true,
      defaultProtocol: 'https',
      protocols: ['http', 'https', 'mailto'],
      isAllowedUri: (url) => allowedLink.test(url),
    },
  });
}

// Image files in a paste or drop. Anything else is left to the editor.
function imageFiles(data: DataTransfer | null): File[] {
  return Array.from(data?.files ?? []).filter((file) => file.type.startsWith('image/'));
}

// Rich text only: StarterKit carries the Markdown input rules the ticket asks
// for (**bold**, "- ", "> ", "# ", backticks), so typing Markdown formats as
// you go and there is no raw-source mode.
function extensions(onSubmit: () => void, onEscape: () => boolean) {
  return [
    messageFormatting(),
    InlineImage,
    Signature,
    Placeholder.configure({ placeholder: 'Write your message' }),
    // Mod-Enter is a hard break in StarterKit; here it sends.
    // ProseMirror prevents default on Escape (keyCode 27), so the sheet's
    // onKeyDown would see defaultPrevented; handle Escape here directly.
    Extension.create({
      name: 'composeSubmit',
      priority: 1000,
      addKeyboardShortcuts: () => ({
        'Mod-Enter': () => {
          onSubmit();
          return true;
        },
        Escape: () => onEscape(),
      }),
    }),
  ];
}

export function ComposeEditor({
  initialHTML,
  onChange,
  onSubmit,
  onEscape,
  onImages,
  onReady,
  labelledBy,
  autoFocus = false,
}: {
  initialHTML: string;
  onChange: (html: string) => void;
  onSubmit: () => void;
  onEscape?: () => boolean;
  // Images pasted or dropped into the body. The sheet stores each on the
  // draft and puts it back in the body with insertInlineImage.
  onImages?: (files: File[]) => void;
  onReady?: (editor: Editor | null) => void;
  labelledBy: string;
  // A reply starts with the cursor in the body, above the quote.
  autoFocus?: boolean;
}) {
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onEscapeRef = useRef(onEscape);
  const onImagesRef = useRef(onImages);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
    onEscapeRef.current = onEscape;
    onImagesRef.current = onImages;
  }, [onChange, onSubmit, onEscape, onImages]);

  const editor = useEditor({
    extensions: extensions(
      () => onSubmitRef.current(),
      () => onEscapeRef.current?.() ?? false,
    ),
    content: initialHTML,
    immediatelyRender: true,
    autofocus: autoFocus ? 'start' : false,
    editorProps: {
      attributes: {
        class: 'compose-editor-content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-labelledby': labelledBy,
        'data-testid': 'compose-body',
      },
      handlePaste: (_view, event) => {
        const files = imageFiles(event.clipboardData);
        if (files.length === 0 || !onImagesRef.current) return false;
        event.preventDefault();
        onImagesRef.current(files);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = moved ? [] : imageFiles(event.dataTransfer);
        if (files.length === 0 || !onImagesRef.current) return false;
        event.preventDefault();
        // The images land where they were dropped.
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (at) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos))));
        onImagesRef.current(files);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => onChangeRef.current(current.isEmpty ? '' : current.getHTML()),
  });

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    onReadyRef.current?.(editor);
    return () => onReadyRef.current?.(null);
  }, [editor]);

  return (
    <div className="compose-editor">
      <EditorContent editor={editor} className="compose-editor-scroll" />
      <Toolbar editor={editor} />
    </div>
  );
}

interface MarkButton {
  name: string;
  label: string;
  icon: LucideIcon;
  run: (editor: Editor) => void;
  active: (editor: Editor) => boolean;
}

const buttons: readonly MarkButton[] = [
  { name: 'bold', label: 'Bold', icon: Bold, run: (e) => e.chain().focus().toggleBold().run(), active: (e) => e.isActive('bold') },
  { name: 'italic', label: 'Italic', icon: Italic, run: (e) => e.chain().focus().toggleItalic().run(), active: (e) => e.isActive('italic') },
  { name: 'underline', label: 'Underline', icon: Underline, run: (e) => e.chain().focus().toggleUnderline().run(), active: (e) => e.isActive('underline') },
  { name: 'strike', label: 'Strikethrough', icon: Strikethrough, run: (e) => e.chain().focus().toggleStrike().run(), active: (e) => e.isActive('strike') },
  { name: 'heading', label: 'Heading', icon: Heading, run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(), active: (e) => e.isActive('heading') },
  { name: 'bulletList', label: 'Bulleted list', icon: List, run: (e) => e.chain().focus().toggleBulletList().run(), active: (e) => e.isActive('bulletList') },
  { name: 'orderedList', label: 'Numbered list', icon: ListOrdered, run: (e) => e.chain().focus().toggleOrderedList().run(), active: (e) => e.isActive('orderedList') },
  { name: 'blockquote', label: 'Quote', icon: Quote, run: (e) => e.chain().focus().toggleBlockquote().run(), active: (e) => e.isActive('blockquote') },
  { name: 'code', label: 'Code', icon: Code, run: (e) => e.chain().focus().toggleCode().run(), active: (e) => e.isActive('code') },
];

export function Toolbar({ editor }: { editor: Editor }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      ...Object.fromEntries(buttons.map((button) => [button.name, button.active(current)])),
      link: current.isActive('link'),
    }) as Record<string, boolean>,
  });
  const [linkOpen, setLinkOpen] = useState(false);
  const [href, setHref] = useState('');

  function applyLink() {
    const value = href.trim();
    const url = value && !/^[a-z][a-z0-9+.-]*:/iu.test(value) ? `https://${value}` : value;
    if (url && allowedLink.test(url)) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    }
    setLinkOpen(false);
    setHref('');
  }

  return (
    <div className="compose-toolbar" role="toolbar" aria-label="Formatting">
      {buttons.map(({ name, label, icon: Icon, run }) => (
        <button key={name} type="button" className="icon-button compose-tool" aria-label={label} title={label}
          aria-pressed={active[name] ?? false} onMouseDown={(event) => event.preventDefault()} onClick={() => run(editor)}>
          <Icon size={15} aria-hidden="true" />
        </button>
      ))}
      <button type="button" className="icon-button compose-tool" aria-label="Link" title="Link"
        aria-pressed={active.link ?? false} onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (editor.isActive('link')) editor.chain().focus().extendMarkRange('link').unsetLink().run();
          else setLinkOpen((open) => !open);
        }}>
        <Link2 size={15} aria-hidden="true" />
      </button>
      {linkOpen && (
        // Not a <form>: this toolbar also sits inside the Settings signature
        // form, and a nested form would submit the page.
        <div
          className="compose-link-form"
          role="group"
          aria-label="Add a link"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setLinkOpen(false);
              editor.commands.focus();
            }
          }}
        >
          <input type="url" aria-label="Link address" placeholder="https://" autoFocus value={href}
            onChange={(event) => setHref(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); applyLink(); }
            }} />
          <button type="button" className="secondary-button" onClick={applyLink}>Add</button>
        </div>
      )}
    </div>
  );
}
