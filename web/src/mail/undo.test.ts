import { describe, expect, it, vi } from 'vitest';
import type { UndoPoint } from './mail-list-rows';
import { claimMoves, restoreUndoPoint, stillUndoable, type UndoRestoreTargets } from './undo';
import { mailSelectionScopeKey } from './unified-nav';

function makeTargets(): UndoRestoreTargets {
  return {
    clearSelection: vi.fn(),
    enterTouchMode: vi.fn(),
    toggleSelection: vi.fn(),
    setSingleSelection: vi.fn(),
    openPassively: vi.fn(),
  };
}

describe('mailSelectionScopeKey', () => {
  it('stays stable when the default view switches from All Inboxes to the sole account Inbox after initial sync', () => {
    const beforeFoldersSync = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const afterFoldersSync = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });

    expect(beforeFoldersSync).toBe('default:false');
    expect(afterFoldersSync).toBe(beforeFoldersSync);
  });

  it('stays stable with list filters across automatic default-view transitions', () => {
    const before = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: true,
      filtersOnList: true,
      filter: ' is:unread ',
      grouping: true,
    });
    const after = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: true,
      filtersOnList: true,
      filter: 'is:unread',
      grouping: true,
    });

    expect(before).toBe('search:default:is:unread');
    expect(after).toBe(before);
  });

  it('changes when the user explicitly switches folders, views, search, or grouping', () => {
    const defaultScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const archiveScope = mailSelectionScopeKey({
      validPickedSelection: { kind: 'folder', id: 'mfl_archive' },
      selection: { kind: 'folder', id: 'mfl_archive' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const groupedScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: true,
    });
    const searchScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: true,
      filtersOnList: false,
      filter: 'alder',
      grouping: false,
    });

    expect(archiveScope).not.toBe(defaultScope);
    expect(groupedScope).not.toBe(defaultScope);
    expect(searchScope).not.toBe(defaultScope);
  });

  it('returns scheduled whenever the active selection is scheduled', () => {
    expect(
      mailSelectionScopeKey({
        validPickedSelection: null,
        selection: { kind: 'scheduled' },
        searchActive: false,
        filtersOnList: false,
        filter: '',
        grouping: false,
      }),
    ).toBe('scheduled');
    expect(
      mailSelectionScopeKey({
        validPickedSelection: { kind: 'scheduled' },
        selection: { kind: 'scheduled' },
        searchActive: false,
        filtersOnList: false,
        filter: '',
        grouping: true,
      }),
    ).toBe('scheduled');
  });
});

describe('restoreUndoPoint', () => {
  it('reopens the restored message passively after an automatic default-view switch', () => {
    const beforeScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const afterScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const before: UndoPoint = {
      scopeKey: beforeScope,
      open: 'msg_alder',
      selected: ['msg_alder'],
      touchMode: false,
    };
    const targets = makeTargets();

    expect(restoreUndoPoint(before, afterScope, false, targets)).toBe(true);
    expect(targets.setSingleSelection).toHaveBeenCalledWith('msg_alder');
    expect(targets.openPassively).toHaveBeenCalledWith('msg_alder');
    expect(targets.clearSelection).not.toHaveBeenCalled();
  });

  it('does not restore open state or selection when the user navigated to another scope', () => {
    const before: UndoPoint = {
      scopeKey: 'default:false',
      open: 'msg_alder',
      selected: ['msg_alder'],
      touchMode: false,
    };
    const targets = makeTargets();

    expect(restoreUndoPoint(before, 'folder:mfl_archive:false', false, targets)).toBe(false);
    expect(targets.setSingleSelection).not.toHaveBeenCalled();
    expect(targets.openPassively).not.toHaveBeenCalled();
    expect(targets.clearSelection).not.toHaveBeenCalled();
  });

  it('restores bulk selection on desktop and touch selection in touch mode', () => {
    const desktopTargets = makeTargets();
    restoreUndoPoint(
      { scopeKey: 'unified:all_inboxes:false', open: null, selected: ['msg_1', 'msg_2'], touchMode: false },
      'unified:all_inboxes:false',
      false,
      desktopTargets,
    );
    expect(desktopTargets.clearSelection).toHaveBeenCalledOnce();
    expect(desktopTargets.toggleSelection).toHaveBeenNthCalledWith(1, 'msg_1');
    expect(desktopTargets.toggleSelection).toHaveBeenNthCalledWith(2, 'msg_2');
    expect(desktopTargets.openPassively).not.toHaveBeenCalled();

    const touchTargets = makeTargets();
    restoreUndoPoint(
      { scopeKey: 'default:false', open: 'msg_1', selected: ['msg_1'], touchMode: true },
      'default:false',
      true,
      touchTargets,
    );
    expect(touchTargets.clearSelection).toHaveBeenCalledOnce();
    expect(touchTargets.enterTouchMode).toHaveBeenCalledWith('msg_1');
    expect(touchTargets.openPassively).not.toHaveBeenCalled();
  });

  it('does not reopen a single message on a stacked phone viewport', () => {
    const targets = makeTargets();
    expect(
      restoreUndoPoint(
        { scopeKey: 'default:false', open: 'msg_alder', selected: ['msg_alder'], touchMode: false },
        'default:false',
        true,
        targets,
      ),
    ).toBe(true);
    expect(targets.setSingleSelection).not.toHaveBeenCalled();
    expect(targets.openPassively).not.toHaveBeenCalled();
  });
});

describe('claimMoves / stillUndoable', () => {
  it('excludes messages moved again by a newer action', () => {
    const first = [
      { message_id: 'msg_undo_1', from_folder_id: 'mfl_inbox', was_unread: true },
      { message_id: 'msg_undo_2', from_folder_id: 'mfl_inbox', was_unread: false },
    ];
    const token = claimMoves(first);
    claimMoves([{ message_id: 'msg_undo_2', from_folder_id: 'mfl_archive', was_unread: false }]);

    expect(stillUndoable(token, first)).toEqual([first[0]]);
  });
});
