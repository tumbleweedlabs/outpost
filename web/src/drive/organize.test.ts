import { describe, expect, it } from 'vitest';
import { trashRoots } from './organize';

describe('trashRoots', () => {
  it('drops items that go to Trash with a selected folder', () => {
    const items = [
      { id: 'a', path: 'Files/Reports' },
      { id: 'b', path: 'Files/Reports/Summary.txt' },
      { id: 'c', path: 'Files/Reports/2026/Q1.txt' },
      { id: 'd', path: 'Files/Reports 2026.txt' },
      { id: 'e', path: 'Music' },
    ];
    expect(trashRoots(items).map((item) => item.id)).toEqual(['a', 'd', 'e']);
  });
});
