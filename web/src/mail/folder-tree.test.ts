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
    canEmpty: false,
    checkedCount: 0,
    takesChecked: false,
    onMoveChecked: vi.fn(),
    onNewFolderInside: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onEmpty: vi.fn(),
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

  it('offers Empty Trash (disabled when empty, danger when populated) and Empty Spam only on those roles', () => {
    const emptyTrash = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_trash', imap_name: 'Trash', display_name: 'Trash', role: 'trash', total_count: 0 }),
        protected: true,
        canEmpty: true,
      }),
      count: 1,
    });
    expect(emptyTrash.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Trash',
    ]);
    const emptyTrashItem = emptyTrash.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(emptyTrashItem?.kind === 'item' && emptyTrashItem.disabled).toBe(true);
    expect(emptyTrashItem?.kind === 'item' && emptyTrashItem.tone).toBe('danger');

    const onEmpty = vi.fn();
    const spamTarget = makeTarget({
      folder: makeFolder({ id: 'fld_spam', imap_name: 'Junk', display_name: 'Spam', role: 'spam', total_count: 4 }),
      protected: true,
      canEmpty: true,
      onEmpty,
    });
    const fullSpam = resolveContextMenuEntries(mailFolderMenuActions, { target: spamTarget, count: 1 });
    expect(fullSpam.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Spam',
    ]);
    const emptySpamItem = fullSpam.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(emptySpamItem?.kind === 'item' && emptySpamItem.disabled).toBe(false);
    if (emptySpamItem?.kind === 'item') emptySpamItem.onSelect({ target: spamTarget, count: 1 });
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it('offers Empty Drafts on the drafts role using emptyCount (reflecting local + remote drafts)', () => {
    const emptyDrafts = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_drafts', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts', total_count: 0 }),
        protected: true,
        canEmpty: true,
        emptyCount: 0,
      }),
      count: 1,
    });
    expect(emptyDrafts.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Drafts',
    ]);
    const disabledItem = emptyDrafts.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(disabledItem?.kind === 'item' && disabledItem.disabled).toBe(true);
    expect(disabledItem?.kind === 'item' && disabledItem.tone).toBe('danger');

    const onEmpty = vi.fn();
    const populatedTarget = makeTarget({
      folder: makeFolder({ id: 'fld_drafts', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts', total_count: 0 }),
      protected: true,
      canEmpty: true,
      emptyCount: 2,
      onEmpty,
    });
    const populatedDrafts = resolveContextMenuEntries(mailFolderMenuActions, { target: populatedTarget, count: 1 });
    const enabledItem = populatedDrafts.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(enabledItem?.kind === 'item' && enabledItem.disabled).toBe(false);
    if (enabledItem?.kind === 'item') enabledItem.onSelect({ target: populatedTarget, count: 1 });
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });
});
