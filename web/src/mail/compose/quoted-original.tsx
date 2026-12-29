import { EditorContent, useEditor } from '@tiptap/react';
import { TextQuote, X } from 'lucide-react';
import { messageFormatting } from './editor';

// The original message below a reply or forward, collapsed until the user
// opens it. It is sent below what the user wrote. Quote inline moves it into
// the body so the user can answer point by point.
//
// The server already cleaned this HTML down to plain formatting. It is still
// shown through a read-only editor, which keeps only the formatting a message
// can hold, so nothing in it can run or load.
export function QuotedOriginal({
  html,
  forward,
  onQuoteInline,
  onRemove,
}: {
  html: string;
  forward: boolean;
  onQuoteInline: () => void;
  onRemove: () => void;
}) {
  const preview = useEditor({
    extensions: [messageFormatting()],
    content: html,
    editable: false,
    immediatelyRender: true,
    editorProps: {
      attributes: {
        class: 'compose-editor-content compose-quote-content',
        'data-testid': 'compose-quote',
      },
    },
  });

  return (
    <details className="compose-quote" open={forward}>
      <summary className="compose-quote-summary">
        {forward ? 'Forwarded message' : 'Show quoted text'}
      </summary>
      <EditorContent editor={preview} />
      <div className="compose-quote-actions">
        <button type="button" className="secondary-button" onClick={onQuoteInline}>
          <TextQuote size={14} aria-hidden="true" />
          <span>Quote inline</span>
        </button>
        <button type="button" className="secondary-button" onClick={onRemove}>
          <X size={14} aria-hidden="true" />
          <span>{forward ? 'Remove forwarded message' : 'Remove quote'}</span>
        </button>
      </div>
    </details>
  );
}
