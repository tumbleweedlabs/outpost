import { Fragment } from 'react';
import type { components } from '../../api/schema';
import './highlighted-text.css';

export type HighlightedText = components['schemas']['HighlightedText'];
export type HighlightSpan = components['schemas']['HighlightSpan'];
export type HighlightedSegment = { text: string; highlighted: boolean };

export function splitHighlightedSegments(value: HighlightedText): HighlightedSegment[] {
  const chars = Array.from(value.text);
  const validSpans = [...(value.spans ?? [])]
    .filter(
      (span) =>
        Number.isInteger(span.start) &&
        Number.isInteger(span.end) &&
        span.start >= 0 &&
        span.end > span.start &&
        span.end <= chars.length,
    )
    .sort((a, b) => a.start - b.start);

  if (validSpans.length === 0) {
    return value.text ? [{ text: value.text, highlighted: false }] : [];
  }

  // Spans that touch or overlap are one match, so they draw as one mark.
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of validSpans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  const segments: HighlightedSegment[] = [];
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) {
      segments.push({ text: chars.slice(cursor, span.start).join(''), highlighted: false });
    }
    segments.push({ text: chars.slice(span.start, span.end).join(''), highlighted: true });
    cursor = span.end;
  }
  if (cursor < chars.length) {
    segments.push({ text: chars.slice(cursor).join(''), highlighted: false });
  }
  return segments;
}

export function HighlightedTextView({
  value,
  markClassName = 'search-highlight-mark',
}: {
  value: HighlightedText;
  markClassName?: string;
}) {
  const segments = splitHighlightedSegments(value);
  return (
    <>
      {segments.map((segment, index) =>
        segment.highlighted ? (
          <mark key={index} className={markClassName}>
            {segment.text}
          </mark>
        ) : (
          <Fragment key={index}>{segment.text}</Fragment>
        ),
      )}
    </>
  );
}
