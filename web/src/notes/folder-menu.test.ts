import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu';
import { canTransferTo } from '../drive/transfer';
import { folderMenuActions, type FolderMenuTarget } from './navigation';
import { noteMenuActionTable, type NoteMenuActions } from './note-actions';

describe('folderMenuActions', () => {
  const rootFolder = { id: 'fld-notes', name: 'Notes', path: 'Notes' };
  const subFolder = { id: 'fld-work', name: 'Work', path: 'Notes/Work' };

  it('offers only non-destructive actions on the root Notes folder', () => {
    const newNote = vi.fn();
    const newSubfolder = vi.fn();
    const showInDrive = vi.fn();
    const target: FolderMenuTarget = {
      folder: rootFolder,
      newNote,
      newSubfolder,
      showInDrive,
    };

    const resolved = resolveContextMenuEntries(folderMenuActions, { target, count: 1 });
    expect(resolved.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New note',
      'New subfolder',
      '---',
      'Show in Drive',
    ]);

    for (const entry of resolved) {
      if (entry.kind === 'item') entry.onSelect({ target, count: 1 });
    }
    expect(newNote).toHaveBeenCalledTimes(1);
    expect(newSubfolder).toHaveBeenCalledTimes(1);
    expect(showInDrive).toHaveBeenCalledTimes(1);
  });

  it('offers create, rename, move, Show in Drive, and danger delete on subfolders', () => {
    const target: FolderMenuTarget = {
      folder: subFolder,
      newNote: vi.fn(),
      newSubfolder: vi.fn(),
      startRename: vi.fn(),
      move: vi.fn(),
      showInDrive: vi.fn(),
      remove: vi.fn(),
    };

    const resolved = resolveContextMenuEntries(folderMenuActions, { target, count: 1 });
    expect(resolved.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New note',
      'New subfolder',
      '---',
      'Rename',
      'Move…',
      'Show in Drive',
      '---',
      'Delete',
    ]);
    const deleteItem = resolved.find((entry) => entry.kind === 'item' && entry.id === 'delete');
    expect(deleteItem?.kind === 'item' && deleteItem.tone).toBe('danger');
  });

  it('collapses separators when only Show in Drive is available (read-only)', () => {
    const target: FolderMenuTarget = {
      folder: subFolder,
      showInDrive: vi.fn(),
    };

    const resolved = resolveContextMenuEntries(folderMenuActions, { target, count: 1 });
    expect(resolved.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Show in Drive',
    ]);
  });
});

describe('folder move destination eligibility via canTransferTo', () => {
  const work = { id: 'fld-work', kind: 'folder' as const, path: 'Notes/Work', parent_id: 'fld-notes' };
  const deep = { id: 'fld-deep', kind: 'folder' as const, path: 'Notes/Work/Deep', parent_id: 'fld-work' };
  const rootNotes = { id: 'fld-notes', kind: 'folder' as const, path: 'Notes', parent_id: undefined };

  it('excludes current parent, self, and descendants when moving a folder', () => {
    expect(canTransferTo([work], 'fld-notes', [], 'move')).toBe(false);
    expect(canTransferTo([work], 'fld-work', ['fld-notes'], 'move')).toBe(false);
    expect(canTransferTo([work], 'fld-deep', ['fld-notes', 'fld-work'], 'move')).toBe(false);
    expect(canTransferTo([work], 'fld-leaf', ['fld-notes', 'fld-work', 'fld-deep'], 'move')).toBe(false);
  });

  it('allows moving a subfolder to a sibling or moving a nested subfolder up to Notes root', () => {
    expect(canTransferTo([work], 'fld-home', ['fld-notes'], 'move')).toBe(true);
    expect(canTransferTo([deep], 'fld-notes', [], 'move')).toBe(true);
    expect(canTransferTo([deep], 'fld-home', ['fld-notes'], 'move')).toBe(true);
  });

  it('never allows moving the protected Notes root folder', () => {
    expect(canTransferTo([rootNotes], 'fld-other', [], 'move')).toBe(false);
  });
});

describe('noteMenuActionTable', () => {
  it('includes Add to Tasks actions for single notes and omits single-only items in batch selection', () => {
    const actions: NoteMenuActions = {
      pinned: false,
      pin: vi.fn(),
      rename: vi.fn(),
      duplicate: vi.fn(),
      move: vi.fn(),
      showInDrive: vi.fn(),
      addToNewTask: vi.fn(),
      addToExistingTask: vi.fn(),
      remove: vi.fn(),
    };

    const single = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 1 });
    expect(single.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Pin',
      'Rename',
      'Duplicate',
      'Move…',
      'Show in Drive',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
      '---',
      'Delete',
    ]);

    const batch = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 2 });
    expect(batch.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Pin',
      'Move…',
      '---',
      'Delete',
    ]);
  });
});
