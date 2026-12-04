import { describe, expect, it } from 'vitest';
import { isDriveSearchActive, splitHighlightedSegments } from './search';

describe('Drive search helpers', () => {
  it('splits safe plain-text highlight spans by Unicode code points', () => {
    const text = '📁 Café <img src=x>.pdf';
    const segments = splitHighlightedSegments({
      text,
      spans: [
        { start: 2, end: 6 },
        { start: 8, end: 11 },
      ],
    });
    expect(segments).toEqual([
      { text: '📁 ', highlighted: false },
      { text: 'Café', highlighted: true },
      { text: ' <', highlighted: false },
      { text: 'img', highlighted: true },
      { text: ' src=x>.pdf', highlighted: false },
    ]);
  });

  it('ignores out-of-bounds spans and joins overlapping ones', () => {
    const segments = splitHighlightedSegments({
      text: 'Budget.pdf',
      spans: [
        { start: -1, end: 3 },
        { start: 0, end: 6 },
        { start: 3, end: 8 },
        { start: 6, end: 99 },
      ],
    });
    expect(segments).toEqual([
      { text: 'Budget.p', highlighted: true },
      { text: 'df', highlighted: false },
    ]);
  });

  it('draws spans that touch as one match', () => {
    const segments = splitHighlightedSegments({ text: 'summary.txt', spans: [{ start: 0, end: 3 }, { start: 3, end: 7 }] });
    expect(segments).toEqual([
      { text: 'summary', highlighted: true },
      { text: '.txt', highlighted: false },
    ]);
  });

  it('detects active search state from query and scope filters', () => {
    expect(isDriveSearchActive({})).toBe(false);
    expect(isDriveSearchActive({ q: '   ' })).toBe(false);
    expect(isDriveSearchActive({ scope: 'folder' })).toBe(true);
    expect(isDriveSearchActive({ q: 'budget' })).toBe(true);
    expect(isDriveSearchActive({ type: 'pdf' })).toBe(true);
    expect(isDriveSearchActive({ scope: 'trash' })).toBe(true);
    expect(isDriveSearchActive({ hidden: true })).toBe(true);
  });
});
