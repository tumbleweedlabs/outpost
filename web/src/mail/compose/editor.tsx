import { Placeholder } from '@tiptap/extensions';
import { EditorContent, Extension, useEditor, useEditorState, type Editor } from '@tiptap/react';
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
import { useEffect, useRef, useState, type FormEvent } from 'react';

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

// Rich text only: StarterKit carries the Markdown input rules the ticket asks
// for (**bold**, "- ", "> ", "# ", backticks), so typing Markdown formats as
// you go and there is no raw-source mode.
function extensions(onSubmit: () => void) {
  return [
    messageFormatting(),
    Placeholder.configure({ placeholder: 'Write your message' }),
    // Mod-Enter is a hard break in StarterKit; here it sends.
    Extension.create({
      name: 'composeSubmit',
      priority: 1000,
      addKeyboardShortcuts: () => ({
        'Mod-Enter': () => {
          onSubmit();
          return true;
        },
      }),
    }),
  ];
}

export function ComposeEditor({
  initialHTML,
  onChange,
  onSubmit,
  labelledBy,
  autoFocus = false,
}: {
  initialHTML: string;
  onChange: (html: string) => void;
  onSubmit: () => void;
  labelledBy: string;
  // A reply starts with the cursor in the body, above the quote.
  autoFocus?: boolean;
}) {
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
  }, [onChange, onSubmit]);

  const editor = useEditor({
    extensions: extensions(() => onSubmitRef.current()),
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
    },
    onUpdate: ({ editor: current }) => onChangeRef.current(current.isEmpty ? '' : current.getHTML()),
  });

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

function Toolbar({ editor }: { editor: Editor }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      ...Object.fromEntries(buttons.map((button) => [button.name, button.active(current)])),
      link: current.isActive('link'),
    }) as Record<string, boolean>,
  });
  const [linkOpen, setLinkOpen] = useState(false);
  const [href, setHref] = useState('');

  function applyLink(event: FormEvent) {
    event.preventDefault();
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
        <form className="compose-link-form" onSubmit={applyLink}>
          <input type="url" aria-label="Link address" placeholder="https://" autoFocus value={href}
            onChange={(event) => setHref(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setLinkOpen(false); } }} />
          <button type="submit" className="secondary-button">Add</button>
        </form>
      )}
    </div>
  );
}
