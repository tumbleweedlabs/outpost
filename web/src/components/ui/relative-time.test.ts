import { describe, expect, it } from 'vitest';
import { keyChipStrokes, keyChipText } from './key-chips';
import { formatDayTime, formatRelativeTime } from './relative-time';

describe('formatRelativeTime', () => {
  const now = new Date(2026, 2, 12, 15, 0, 0); // Thursday 12 March 2026, 15:00
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);
  const cases: [string, Date, string][] = [
    ['seconds ago', at(-20_000), 'Just now'],
    ['minutes ago', at(-2 * 60_000), '2 minutes ago'],
    ['hours ago today', at(-3 * 3_600_000), '3 hours ago'],
    ['yesterday', new Date(2026, 2, 11, 9, 0), 'Yesterday'],
    ['this week', new Date(2026, 2, 9, 9, 0), 'Monday'],
    ['this year', new Date(2026, 0, 4, 9, 0), 'Jan 4'],
    ['an earlier year', new Date(2024, 11, 24, 9, 0), 'Dec 24, 2024'],
    ['in a few minutes', at(5 * 60_000), 'In 5 minutes'],
    ['tomorrow', new Date(2026, 2, 13, 9, 0), 'Tomorrow'],
  ];
  for (const [name, date, label] of cases) {
    it(name, () => expect(formatRelativeTime(date, now, 'en-US')).toBe(label));
  }
});

describe('formatDayTime', () => {
  const now = new Date(2026, 2, 12, 15, 0, 0);
  const cases: [string, Date, string][] = [
    ['earlier today', new Date(2026, 2, 12, 8, 16), 'Today, 8:16 AM'],
    ['yesterday', new Date(2026, 2, 11, 21, 5), 'Yesterday'],
    ['this week', new Date(2026, 2, 9, 9, 0), 'Mar 9'],
    ['an earlier year', new Date(2024, 11, 24, 9, 0), 'Dec 24, 2024'],
  ];
  for (const [name, date, label] of cases) {
    it(name, () => expect(formatDayTime(date, now, 'en-US')).toBe(label));
  }
});

describe('keyChipStrokes', () => {
  it('splits a modifier stroke', () => {
    expect(keyChipStrokes('mod+k', false)).toEqual([['Ctrl', 'K']]);
    expect(keyChipStrokes('mod+k', true)).toEqual([['⌘', 'K']]);
  });
  it('splits a chord into strokes', () => {
    expect(keyChipStrokes('g e', false)).toEqual([['G'], ['E']]);
  });
  it('names arrows and keeps symbols', () => {
    expect(keyChipStrokes('shift+arrowleft', false)).toEqual([['Shift', '←']]);
    expect(keyChipStrokes('?', false)).toEqual([['?']]);
    expect(keyChipStrokes('mod++', false)).toEqual([['Ctrl', '+']]);
  });
  it('reads as text', () => {
    expect(keyChipText('g e')).toBe('G then E');
    expect(keyChipText('')).toBe('');
  });
});

describe('formatRelativeTime midSentence', () => {
  const now = new Date(2026, 2, 10, 12, 0);
  it('keeps relative words in lower case and dates as they are', () => {
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 59, 50), now, 'en-US', true)).toBe('just now');
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 55), now, 'en-US', true)).toBe('5 minutes ago');
    expect(formatRelativeTime(new Date(2026, 2, 9, 12, 0), now, 'en-US', true)).toBe('yesterday');
    expect(formatRelativeTime(new Date(2026, 1, 1), now, 'en-US', true)).toBe('Feb 1');
    expect(formatRelativeTime(new Date(2026, 2, 10, 11, 59, 50), now, 'en-US')).toBe('Just now');
  });
});
