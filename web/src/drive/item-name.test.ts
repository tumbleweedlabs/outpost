import { describe, expect, it } from 'vitest';
import { nameKeepIndex } from './item-name';

describe('nameKeepIndex', () => {
  it('keeps the extension and a few characters before it', () => {
    const name = 'Quarterly plan for the fiscal year.pdf';
    expect(name.slice(nameKeepIndex(name, 'file'))).toBe(' year.pdf');
  });

  it('keeps a space at the cut with the end, so the words stay apart', () => {
    const name = 'Budget 2027.xlsx';
    expect(name.slice(nameKeepIndex(name, 'file'))).toBe(' 2027.xlsx');
  });

  it('keeps nothing for folders, dotfiles and names with no extension', () => {
    expect(nameKeepIndex('Reports.2026', 'folder')).toBe('Reports.2026'.length);
    expect(nameKeepIndex('.hidden', 'file')).toBe('.hidden'.length);
    expect(nameKeepIndex('README', 'file')).toBe('README'.length);
  });

  it('lets a row cut a name whose "extension" is too long to keep', () => {
    const name = 'Notes.from-the-planning-meeting';
    expect(nameKeepIndex(name, 'file')).toBe(name.length);
  });

  it('always leaves something to cut on a short name', () => {
    expect(nameKeepIndex('ab.txt', 'file')).toBe(1);
  });
});
