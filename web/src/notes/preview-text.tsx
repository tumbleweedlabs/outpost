import { parser } from '@lezer/markdown';

const invisibleMarkdown = new Set(['CodeMark', 'EmphasisMark', 'LinkMark', 'LinkLabel', 'LinkTitle', 'URL', 'HTMLTag']);

function notePreviewText(prefix: string): string {
  const text = prefix.replace(/^\uFEFF/, '');
  const frontmatter = /^---\r?\n/.exec(text);
  let body = text;
  if (frontmatter) {
    const end = /^(?:---|\.\.\.)\r?$/m.exec(text.slice(frontmatter[0].length));
    if (!end) return '';
    body = text.slice(frontmatter[0].length + end.index + end[0].length);
  }

  let preview = '';
  parser.parse(body).iterate({
    enter(node) {
      if (preview) return false;
      if (node.name !== 'Paragraph') return;
      let position = node.from;
      let paragraph = '';
      node.node.cursor().iterate((part) => {
        if (!invisibleMarkdown.has(part.name)) return;
        paragraph += body.slice(position, part.from);
        position = part.to;
        return false;
      });
      paragraph += body.slice(position, node.to);
      preview = paragraph.replace(/\s+/gu, ' ').trim();
      return false;
    },
  });
  if (preview.length <= 160) return preview;
  return preview.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

export default function NotePreviewText({ markdown }: { markdown: string }) {
  const text = notePreviewText(markdown);
  return <span className="notes-preview" data-empty={text ? undefined : true}>{text || 'No additional text'}</span>;
}
