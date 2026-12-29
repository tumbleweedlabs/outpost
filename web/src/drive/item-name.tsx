import { Fragment } from 'react';
import type { HighlightedSegment } from '../components/ui/highlighted-text';
import '../components/ui/highlighted-text.css';

/** Which side of a highlight the middle cut runs through, so its two pieces draw as one. */
type Cut = 'start' | 'end';

/** How many characters before a file's extension stay with it when a name is cut short. */
const keptBeforeExtension = 4;
/** An "extension" longer than this is part of the name, so a narrow row can still cut it. */
const longestExtension = 10;

/**
 * Where a long name may be cut: everything before the returned index can
 * shrink behind an ellipsis, and the rest (the extension and a few characters
 * before it) always shows. A space just before the cut stays with the end, so
 * a cut name still reads as separate words ("Quarterly pl… 2027.pdf"). A name
 * with no extension, or one too long to be an extension, keeps nothing.
 */
export function nameKeepIndex(name: string, kind: 'file' | 'folder' | string) {
  const chars = Array.from(name);
  const dot = kind === 'file' ? name.lastIndexOf('.') : -1;
  if (dot <= 0) return chars.length;
  const extensionLength = Array.from(name.slice(dot)).length;
  if (extensionLength > longestExtension) return chars.length;
  let index = Math.max(1, chars.length - extensionLength - keptBeforeExtension);
  while (index > 1 && /\s/u.test(chars[index - 1] ?? '')) index -= 1;
  return index;
}

function splitSegments(
  segments: HighlightedSegment[],
  index: number,
): [HighlightedSegment[], HighlightedSegment[]] {
  const head: HighlightedSegment[] = [];
  const tail: HighlightedSegment[] = [];
  let at = 0;
  for (const segment of segments) {
    const chars = Array.from(segment.text);
    const cut = Math.min(Math.max(index - at, 0), chars.length);
    if (cut > 0) head.push({ ...segment, text: chars.slice(0, cut).join('') });
    if (cut < chars.length) tail.push({ ...segment, text: chars.slice(cut).join('') });
    at += chars.length;
  }
  return [head, tail];
}

function render(segments: HighlightedSegment[], cut?: { index: number; side: Cut }) {
  return segments.map((segment, index) =>
    segment.highlighted ? (
      <mark
        key={index}
        className="search-highlight-mark"
        data-cut={cut?.index === index ? cut.side : undefined}
      >
        {segment.text}
      </mark>
    ) : (
      <Fragment key={index}>{segment.text}</Fragment>
    ),
  );
}

/**
 * An item's name. Where space is short (phone rows) it is cut in the middle,
 * so "Quarterly plan for the…year.pdf" keeps its extension. The whole name
 * stays in the page: the cut is only how it is drawn. The two parts read as
 * two words to assistive technology, so a link around it takes the full name
 * as its label.
 */
export function ItemName({
  name,
  kind,
  segments,
}: {
  name: string;
  kind: string;
  segments?: HighlightedSegment[];
}) {
  const [head, tail] = splitSegments(
    segments ?? [{ text: name, highlighted: false }],
    nameKeepIndex(name, kind),
  );
  // A match the cut runs through is drawn as one piece across the two parts.
  const markCut = head.at(-1)?.highlighted && tail[0]?.highlighted;
  return (
    <bdi className="drive-name">
      <span className="drive-name-head">
        {render(head, markCut ? { index: head.length - 1, side: 'end' } : undefined)}
      </span>
      <span className="drive-name-tail">
        {render(tail, markCut ? { index: 0, side: 'start' } : undefined)}
      </span>
    </bdi>
  );
}
