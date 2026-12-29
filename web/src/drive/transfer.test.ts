import { describe, expect, it } from 'vitest';
import { moveDestinationReason } from './folder-picker';
import { canTransferTo } from './transfer';

describe('canTransferTo', () => {
  it('allows moving a file or folder to a different folder', () => {
    expect(
      canTransferTo(
        [{ id: 'file_1', parent_id: 'fld_a', kind: 'file', path: 'A/file.txt' }],
        'fld_b',
        [],
      ),
    ).toBe(true);
    expect(
      canTransferTo(
        [{ id: 'fld_x', parent_id: 'fld_a', kind: 'folder', path: 'A/X' }],
        undefined,
        [],
      ),
    ).toBe(true);
  });

  it('blocks dropping an item into its current parent, including Workspace root', () => {
    expect(
      canTransferTo(
        [{ id: 'file_1', parent_id: 'fld_a', kind: 'file', path: 'A/file.txt' }],
        'fld_a',
        [],
      ),
    ).toBe(false);
    expect(
      canTransferTo(
        [{ id: 'fld_a', parent_id: undefined, kind: 'folder', path: 'A' }],
        undefined,
        [],
      ),
    ).toBe(false);
    expect(
      canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], undefined, []),
    ).toBe(false);
    expect(canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], '', [])).toBe(
      false,
    );
  });

  it('blocks dropping a folder into itself or any of its descendants', () => {
    expect(
      canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_a', []),
    ).toBe(false);
    expect(
      canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_b', [
        'fld_a',
      ]),
    ).toBe(false);
    expect(
      canTransferTo([{ id: 'fld_a', parent_id: '', kind: 'folder', path: 'A' }], 'fld_c', [
        'fld_a',
        'fld_b',
      ]),
    ).toBe(false);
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
      id: `file_${i}`,
      parent_id: 'fld_a',
      kind: 'file' as const,
      path: `A/${i}.txt`,
    }));
    expect(canTransferTo(tooMany, 'fld_b', [])).toBe(false);
  });
});

describe('moveDestinationReason', () => {
  const folderFiles = {
    id: 'fld_files',
    parent_id: '',
    kind: 'folder' as const,
    path: 'Files',
    hidden: false,
  };
  const folderReports = {
    id: 'fld_reports',
    parent_id: 'fld_files',
    kind: 'folder' as const,
    path: 'Files/Reports',
    hidden: false,
  };
  const fileSummary = {
    id: 'file_sum',
    parent_id: 'fld_reports',
    kind: 'file' as const,
    path: 'Files/Reports/Summary.txt',
    hidden: false,
  };

  it('allows moving a nested file to All files or another folder and refuses its current folder', () => {
    expect(moveDestinationReason([fileSummary], { id: undefined, path: '' })).toBeNull();
    expect(moveDestinationReason([fileSummary], { id: 'fld_music', path: 'Music' })).toBeNull();
    expect(moveDestinationReason([fileSummary], { id: 'fld_files', path: 'Files' })).toBeNull();
    expect(moveDestinationReason([fileSummary], { id: 'fld_reports', path: 'Files/Reports' })).toBe(
      'current',
    );
  });

  it('refuses moving a folder into itself, its descendant, or its current parent, while allowing sibling prefixes', () => {
    expect(moveDestinationReason([folderFiles], { id: undefined, path: '' })).toBe('current');
    expect(moveDestinationReason([folderFiles], { id: 'fld_files', path: 'Files' })).toBe('self');
    expect(moveDestinationReason([folderFiles], { id: 'fld_reports', path: 'Files/Reports' })).toBe(
      'descendant',
    );
    expect(
      moveDestinationReason([folderFiles], { id: 'fld_deep', path: 'Files/Reports/2026/Q1' }),
    ).toBe('descendant');
    expect(moveDestinationReason([folderFiles], { id: 'fld_files2', path: 'Files2' })).toBeNull();
    expect(moveDestinationReason([folderFiles], { id: 'fld_music', path: 'Music' })).toBeNull();
  });

  it('refuses moving the protected Notes root and hidden destinations or items', () => {
    const notesRoot = {
      id: 'fld_notes',
      parent_id: '',
      kind: 'folder' as const,
      path: 'Notes',
      hidden: false,
    };
    expect(moveDestinationReason([notesRoot], { id: 'fld_music', path: 'Music' })).toBe(
      'protected',
    );
    expect(
      moveDestinationReason([fileSummary], { id: 'fld_hidden', path: '.secret', hidden: true }),
    ).toBe('hidden');
    expect(
      moveDestinationReason([{ ...fileSummary, hidden: true }], { id: 'fld_music', path: 'Music' }),
    ).toBe('hidden');
  });

  it('refuses multi-item moves when any selected item conflicts with the destination', () => {
    expect(
      moveDestinationReason([fileSummary, folderReports], {
        id: 'fld_deep',
        path: 'Files/Reports/2026',
      }),
    ).toBe('descendant');
    expect(
      moveDestinationReason([fileSummary, folderReports], {
        id: 'fld_reports',
        path: 'Files/Reports',
      }),
    ).toBe('self');
    expect(
      moveDestinationReason([fileSummary, folderReports], { id: 'fld_files', path: 'Files' }),
    ).toBe('current');
    expect(
      moveDestinationReason([fileSummary, folderReports], { id: 'fld_music', path: 'Music' }),
    ).toBeNull();
  });
});
