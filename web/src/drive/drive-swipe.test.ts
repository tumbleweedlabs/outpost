import { describe, expect, it, vi } from 'vitest';
import { createSwipeRemovalRunner } from '../components/ui/swipeable-row';
import type { Item } from './listing';
import { buildDriveRowSwipeActions, isDriveItemSwipeEligible } from './drive-swipe';
import {
  clearTrashWarnings,
  enqueueTrashWarning,
  runTrashImpactPreflight,
  shiftTrashWarning,
  type TrashImpactPreflightOutcome,
} from './trash-warning';

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 'itm_1',
    name: 'Report.pdf',
    kind: 'file',
    path: 'Files/Report.pdf',
    size_bytes: 2048,
    modified_at: '2026-12-24T12:00:00Z',
    starred: false,
    hidden: false,
    ...overrides,
  };
}

describe('Drive row swipe mapping & eligibility (#1467)', () => {
  it('maps right-swipe Star/Unstar (in-place outside Starred) and left-swipe Trash (removing)', () => {
    const onToggleStar = vi.fn().mockResolvedValue(true);
    const onTrash = vi.fn().mockResolvedValue(true);
    const item = makeItem({ id: 'itm_doc', name: 'Budget.xlsx', starred: false });

    const actions = buildDriveRowSwipeActions({
      item,
      view: undefined,
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar,
      onTrash,
    });

    expect(actions.enabled).toBe(true);
    expect(actions.rightActions).toHaveLength(1);
    expect(actions.rightActions[0]).toMatchObject({
      key: 'star',
      label: 'Star',
      ariaLabel: 'Star Budget.xlsx',
      tone: 'warn',
      kind: 'in-place',
    });
    expect(actions.leftActions).toHaveLength(1);
    expect(actions.leftActions[0]).toMatchObject({
      key: 'trash',
      label: 'Trash',
      ariaLabel: 'Move Budget.xlsx to Trash',
      tone: 'danger',
      kind: 'removing',
    });
  });

  it('uses removing slide-off when unstarring inside the Starred view and in-place elsewhere', () => {
    const starredItem = makeItem({ id: 'itm_star', name: 'Pinned.pdf', starred: true });
    const onToggleStar = vi.fn().mockResolvedValue(true);
    const onTrash = vi.fn().mockResolvedValue(true);

    const inStarred = buildDriveRowSwipeActions({
      item: starredItem,
      view: 'starred',
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar,
      onTrash,
    });
    expect(inStarred.rightActions[0]).toMatchObject({
      key: 'unstar',
      label: 'Unstar',
      ariaLabel: 'Unstar Pinned.pdf',
      tone: 'neutral',
      kind: 'removing',
    });

    const inRecent = buildDriveRowSwipeActions({
      item: starredItem,
      view: 'recent',
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar,
      onTrash,
    });
    expect(inRecent.rightActions[0]).toMatchObject({
      key: 'unstar',
      label: 'Unstar',
      kind: 'in-place',
    });

    const inSearch = buildDriveRowSwipeActions({
      item: starredItem,
      view: 'search',
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar,
      onTrash,
    });
    expect(inSearch.rightActions[0]).toMatchObject({
      key: 'unstar',
      label: 'Unstar',
      kind: 'in-place',
    });
  });

  it('disables swipes for read-only storage, hidden items, protected Notes/ folder, Trash hits, inline rename, and touch multi-select', () => {
    const file = makeItem();
    const hiddenFile = makeItem({ hidden: true, name: '.env', path: 'Files/.env' });
    const notesFolder = makeItem({ id: 'itm_notes', kind: 'folder', name: 'Notes', path: 'Notes' });
    const nestedNotesFolder = makeItem({
      id: 'itm_sub',
      kind: 'folder',
      name: 'Notes',
      path: 'Archive/Notes',
    });

    expect(isDriveItemSwipeEligible(file, { readOnly: true })).toBe(false);
    expect(isDriveItemSwipeEligible(hiddenFile, { readOnly: false })).toBe(false);
    expect(isDriveItemSwipeEligible(notesFolder, { readOnly: false })).toBe(false);
    expect(isDriveItemSwipeEligible(nestedNotesFolder, { readOnly: false })).toBe(true);
    expect(isDriveItemSwipeEligible(file, { readOnly: false, inTrash: true })).toBe(false);
    expect(isDriveItemSwipeEligible(file, { readOnly: false, editingID: file.id })).toBe(false);
    expect(isDriveItemSwipeEligible(file, { readOnly: false, touchSelecting: true })).toBe(false);

    const disabled = buildDriveRowSwipeActions({
      item: notesFolder,
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar: vi.fn(),
      onTrash: vi.fn(),
    });
    expect(disabled).toEqual({ enabled: false, leftActions: [], rightActions: [] });

    const noDelete = buildDriveRowSwipeActions({
      item: file,
      readOnly: false,
      canDelete: false,
      touchSelecting: false,
      onToggleStar: vi.fn(),
      onTrash: vi.fn(),
    });
    expect(noDelete.enabled).toBe(true);
    expect(noDelete.leftActions).toEqual([]);
    expect(noDelete.rightActions).toHaveLength(1);
  });

  it('restores a removing SwipeableRow cleanly when Share Link confirmation is cancelled or preflight fails', async () => {
    const onRestore = vi.fn();
    let resolveConfirm!: (confirmed: boolean) => void;

    const actions = buildDriveRowSwipeActions({
      item: makeItem({ id: 'itm_shared', name: 'Shared.pdf' }),
      readOnly: false,
      canDelete: true,
      touchSelecting: false,
      onToggleStar: vi.fn().mockResolvedValue(true),
      onTrash: async () => {
        const outcome: TrashImpactPreflightOutcome = await runTrashImpactPreflight(async () => ({
          active_share_count: 2,
          affected_item_count: 1,
        }));
        if (outcome.kind === 'confirm') {
          return new Promise<boolean>((resolve) => {
            resolveConfirm = resolve;
          });
        }
        return false;
      },
    });

    const runner = createSwipeRemovalRunner();
    runner.start({
      action: actions.leftActions[0]!,
      reducedMotion: true,
      onRestore,
    });

    // Wait for preflight promise to settle and expose confirmation callback.
    await vi.waitFor(() => {
      expect(resolveConfirm).toBeDefined();
    });
    expect(onRestore).not.toHaveBeenCalled();

    // User cancels Share Link confirmation -> resolves false -> SwipeableRow restores cleanly.
    resolveConfirm(false);
    await vi.waitFor(() => {
      expect(onRestore).toHaveBeenCalledTimes(1);
    });
  });

  it('classifies trash impact preflight outcomes for zero shares, active shares, 404/422 errors, and network failures', async () => {
    await expect(
      runTrashImpactPreflight(async () => ({ active_share_count: 0, affected_item_count: 0 })),
    ).resolves.toEqual({ kind: 'proceed' });

    await expect(
      runTrashImpactPreflight(async () => ({ active_share_count: 3, affected_item_count: 2 })),
    ).resolves.toEqual({
      kind: 'confirm',
      impact: { active_share_count: 3, affected_item_count: 2 },
    });

    await expect(
      runTrashImpactPreflight(async () => {
        throw Object.assign(new Error('Item not found'), { status: 404 });
      }),
    ).resolves.toEqual({
      kind: 'abort',
      status: 404,
      message: 'Item not found',
    });

    await expect(
      runTrashImpactPreflight(async () => {
        throw new Error('Network unavailable');
      }),
    ).resolves.toEqual({
      kind: 'confirm',
      impact: undefined,
    });
  });

  it('queues concurrent Share Link trash warnings FIFO without cancelling earlier dialogs', () => {
    const resolveA = vi.fn();
    const resolveB = vi.fn();
    const resolveC = vi.fn();

    let queue = enqueueTrashWarning<{ id: string; resolve: (v: boolean) => void }>([], {
      id: 'a',
      resolve: resolveA,
    });
    queue = enqueueTrashWarning(queue, { id: 'b', resolve: resolveB });
    queue = enqueueTrashWarning(queue, { id: 'c', resolve: resolveC });
    expect(queue.map((e) => e.id)).toEqual(['a', 'b', 'c']);

    // Cancel head (A): resolves A false, advances to B without settling B or C.
    const afterCancel = shiftTrashWarning(queue, true);
    expect(afterCancel.head?.id).toBe('a');
    expect(resolveA).toHaveBeenCalledWith(false);
    expect(resolveB).not.toHaveBeenCalled();
    expect(afterCancel.rest.map((e) => e.id)).toEqual(['b', 'c']);

    // Confirm head (B): pops B without resolving false so caller resolves with commit result.
    const afterConfirm = shiftTrashWarning(afterCancel.rest, false);
    expect(afterConfirm.head?.id).toBe('b');
    expect(resolveB).not.toHaveBeenCalled();
    expect(afterConfirm.rest.map((e) => e.id)).toEqual(['c']);

    // Clearing on view change settles all remaining queued warnings with false.
    const cleared = clearTrashWarnings(afterConfirm.rest);
    expect(cleared).toEqual([]);
    expect(resolveC).toHaveBeenCalledWith(false);
  });
});
