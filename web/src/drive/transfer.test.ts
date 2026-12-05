import { describe, expect, it } from 'vitest';
import { canTransferTo } from './transfer';

describe('canTransferTo', () => {
  it('allows moving a file or folder to a different folder', () => {
    expect(canTransferTo([{ id: 'file_1', parent_id: 'fld_a', kind: 'file', path: 'A/file.txt' }], 'fld_b', [])).toBe(true);
    expect(canTransferTo([{ id: 'fld_x', parent_id: 'fld_a', kind: 'folder', path: 'A/X' }], undefined, [])).toBe(true);
  });

  it('blocks dropping an item into its current parent, including Workspace root', () => {
    expect(canTransferTo([{ id: 'file_1', parent_id: 'fld_a', kind: 'file', path: 'A/file.txt' }], 'fld_a', [])).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: undefined, kind: 'folder', path: 'A' }], undefined, [])).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], undefined, [])).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], '', [])).toBe(false);
  });

  it('blocks dropping a folder into itself or any of its descendants', () => {
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_a', [])).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_b', ['fld_a'])).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_c', ['fld_a', 'fld_b'])).toBe(false);
  });

  it('blocks a multi-item drop when any item is invalid', () => {
    const items = [
      { id: 'file_1', parent_id: 'fld_a', kind: 'file' as const, path: 'A/file.txt' },
      { id: 'fld_b', parent_id: 'fld_a', kind: 'folder' as const, path: 'A/B' },
    ];
    expect(canTransferTo(items, 'fld_c', ['fld_a', 'fld_b'])).toBe(false);
    expect(canTransferTo(items, 'fld_other', [])).toBe(true);
  });

  it('blocks moving the protected root Notes folder while allowing copying it', () => {
    const notesRoot = [{ id: 'fld_notes', parent_id: '', kind: 'folder' as const, path: 'Notes' }];
    expect(canTransferTo(notesRoot, 'fld_other', [], 'move')).toBe(false);
    expect(canTransferTo(notesRoot, 'fld_other', [], 'copy')).toBe(true);
  });

  it('blocks empty selections and selections over 100 items', () => {
    expect(canTransferTo([], 'fld_a', [])).toBe(false);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      id: `file_${i}`, parent_id: 'fld_a', kind: 'file' as const, path: `A/${i}.txt`,
    }));
    expect(canTransferTo(tooMany, 'fld_b', [])).toBe(false);
  });
});
