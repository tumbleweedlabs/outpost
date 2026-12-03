export interface FrontmatterRange {
  from: number;
  to: number;
  bodyFrom: number;
}

/** Source offsets use the serialized buffer, including BOMs and line endings. */
export function frontmatterRange(source: string): FrontmatterRange | undefined {
  const start = source.startsWith('\uFEFF') ? 1 : 0;
  const opening = /^---\r?\n/.exec(source.slice(start));
  if (!opening) return;
  const from = start + opening[0].length;
  const closing = /^(?:---|\.\.\.)(?:\r?\n|$)/gm;
  closing.lastIndex = from;
  const match = closing.exec(source);
  if (match) return { from, to: match.index, bodyFrom: match.index + match[0].length };
}

/** The text of a level-1 heading on the first non-blank line after the frontmatter. */
export function leadingHeading(source: string): string | null {
  const range = frontmatterRange(source);
  const body = source.slice(range ? range.bodyFrom : source.startsWith('\uFEFF') ? 1 : 0);
  const line = /^(?:[ \t]*\r?\n)*([^\r\n]*)/.exec(body)![1]!;
  const match = /^ {0,3}#[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  return match && match[1] ? match[1] : null;
}
