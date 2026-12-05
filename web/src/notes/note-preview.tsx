import { notePreviewText } from './preview-text';

export default function NotePreviewText({ markdown, title }: { markdown: string; title?: string }) {
  const text = notePreviewText(markdown, title);
  if (!text) return null;
  return <span className="notes-preview">{text}</span>;
}
