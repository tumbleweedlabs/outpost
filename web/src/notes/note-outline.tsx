import { parser } from '@lezer/markdown';
import { useMemo } from 'react';
import { frontmatterRange } from './frontmatter';

interface Heading {
  text: string;
  level: number;
  position: number;
}

function headingsFrom(source: string): Heading[] {
  const start = frontmatterRange(source)?.bodyFrom ?? (source.startsWith('\uFEFF') ? 1 : 0);
  const body = source.slice(start);
  const headings: Heading[] = [];
  parser.parse(body).iterate({
    enter(node) {
      const type = /^(ATX|Setext)Heading([1-6])$/.exec(node.name);
      if (!type) return;
      const heading = node.node;
      const first = heading.firstChild;
      const last = heading.lastChild;
      const from = type[1] === 'ATX' && first?.name === 'HeaderMark' ? first.to : node.from;
      const to = last?.name === 'HeaderMark' && last.from >= from ? last.from : node.to;
      const text = body
        .slice(from, to)
        .trim()
        .replace(/\s*\r?\n\s*/g, ' ');
      if (text) headings.push({ text, level: Number(type[2]), position: start + node.from });
      return false;
    },
  });
  return headings;
}

export function NoteOutline({
  source,
  onJump,
}: {
  source: string;
  onJump: (position: number) => void;
}) {
  const headings = useMemo(() => headingsFrom(source), [source]);
  if (!headings.length) return <p>No headings yet.</p>;
  return (
    <ol className="notes-outline-list">
      {headings.map(({ text, level, position }) => (
        <li key={position} data-level={level}>
          <button type="button" onClick={() => onJump(position)}>
            {text}
          </button>
        </li>
      ))}
    </ol>
  );
}
