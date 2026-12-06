import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import type { MailFolder } from './api';
import { mailFolderMenuActions, type MailFolderMenuTarget } from './folder-tree';

function makeFolder(overrides: Partial<MailFolder> = {}): MailFolder {
  return {
    id: 'fld_custom',
    account_id: 'acc_1',
    imap_name: 'Projects',
    display_name: 'Projects',
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...overrides,
  };
}

function makeTarget(overrides: Partial<MailFolderMenuTarget> = {}): MailFolderMenuTarget {
  return {
    folder: makeFolder(),
    protected: false,
    checkedCount: 0,
    takesChecked: false,
    onMoveChecked: vi.fn(),
    onNewFolderInside: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

describe('mailFolderMenuActions', () => {
  it('offers New folder inside, Rename, and a separated danger Delete for custom folders', () => {
    const entries = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget(),
      count: 1,
    });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      'Rename',
      '---',
      'Delete',
    ]);
    const deleteEntry = entries.find((entry) => entry.kind === 'item' && entry.id === 'delete');
    expect(deleteEntry?.kind === 'item' && deleteEntry.tone).toBe('danger');
  });

  it('omits Rename, Delete, and trailing separators for protected folders', () => {
    const entries = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
        protected: true,
      }),
      count: 1,
    });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
    ]);
  });

  it('prepends Move N selected here when checked messages can move to the folder', () => {
    const onMoveChecked = vi.fn();
    const target = makeTarget({ checkedCount: 3, takesChecked: true, onMoveChecked });
    const entries = resolveContextMenuEntries(mailFolderMenuActions, { target, count: 1 });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Move 3 selected here',
      'New folder inside',
      'Rename',
      '---',
      'Delete',
    ]);
    const moveEntry = entries[0];
    expect(moveEntry?.kind).toBe('item');
    if (moveEntry?.kind === 'item') moveEntry.onSelect({ target, count: 1 });
    expect(onMoveChecked).toHaveBeenCalledTimes(1);
  });
});
