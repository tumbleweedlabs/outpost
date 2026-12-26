import { describe, expect, it, vi } from 'vitest';
import { createSwipeRemovalRunner } from '../components/ui/swipeable-row';
import {
  buildNoteRowSwipeActions,
  resolveSearchHitPinned,
} from './notes-swipe';

describe('Notes row swipe mapping & eligibility (#1467)', () => {
  it('maps right-swipe Pin/Unpin (in-place outside Pinned) and left-swipe Trash (removing)', () => {
    const onPin = vi.fn().mockResolvedValue(true);
    const onTrash = vi.fn().mockResolvedValue(true);

    const actions = buildNoteRowSwipeActions({
      note: { id: 'note_1', title: 'Roadmap' },
      pinned: false,
      viewKind: 'all',
      canDelete: true,
      touchSelecting: false,
      onPin,
      onTrash,
    });

    expect(actions.enabled).toBe(true);
    expect(actions.rightActions).toHaveLength(1);
    expect(actions.rightActions[0]).toMatchObject({
      key: 'pin',
      label: 'Pin',
      ariaLabel: 'Pin Roadmap',
      tone: 'accent',
      kind: 'in-place',
    });
    expect(actions.leftActions).toHaveLength(1);
    expect(actions.leftActions[0]).toMatchObject({
      key: 'trash',
      label: 'Trash',
      ariaLabel: 'Move Roadmap to Trash',
      tone: 'danger',
      kind: 'removing',
    });
  });

  it('uses removing slide-off when unpinning inside Pinned view and in-place elsewhere (including Search)', () => {
    const inPinned = buildNoteRowSwipeActions({
      note: { id: 'note_2', title: 'Checklist' },
      pinned: true,
      viewKind: 'pinned',
      canDelete: true,
      touchSelecting: false,
      onPin: vi.fn().mockResolvedValue(true),
      onTrash: vi.fn().mockResolvedValue(true),
    });
    expect(inPinned.rightActions[0]).toMatchObject({
      key: 'unpin',
      label: 'Unpin',
      ariaLabel: 'Unpin Checklist',
      tone: 'neutral',
      kind: 'removing',
    });

    for (const viewKind of ['all', 'recent', 'folder', 'search'] as const) {
      const result = buildNoteRowSwipeActions({
        note: { id: 'note_2', title: 'Checklist' },
        pinned: true,
        viewKind,
        canDelete: true,
        touchSelecting: false,
        onPin: vi.fn().mockResolvedValue(true),
        onTrash: vi.fn().mockResolvedValue(true),
      });
      expect(result.rightActions[0]).toMatchObject({
        key: 'unpin',
        kind: 'in-place',
      });
    }
  });

  it('disables swipes when !canDelete or while touch multi-select is active', () => {
    const readOnly = buildNoteRowSwipeActions({
      note: { id: 'note_3', title: 'Locked' },
      pinned: false,
      viewKind: 'all',
      canDelete: false,
      touchSelecting: false,
      onPin: vi.fn(),
      onTrash: vi.fn(),
    });
    expect(readOnly).toEqual({ enabled: false, leftActions: [], rightActions: [] });

    const selecting = buildNoteRowSwipeActions({
      note: { id: 'note_3', title: 'Locked' },
      pinned: false,
      viewKind: 'all',
      canDelete: true,
      touchSelecting: true,
      onPin: vi.fn(),
      onTrash: vi.fn(),
    });
    expect(selecting).toEqual({ enabled: false, leftActions: [], rightActions: [] });
  });

  it('restores a removing Note row cleanly on failed Unpin or cancelled Share Link Trash confirmation', async () => {
    const onRestoreUnpin = vi.fn();
    const unpinActions = buildNoteRowSwipeActions({
      note: { id: 'note_pin_fail', title: 'Pinned Note' },
      pinned: true,
      viewKind: 'pinned',
      canDelete: true,
      touchSelecting: false,
      onPin: vi.fn().mockResolvedValue(false),
      onTrash: vi.fn().mockResolvedValue(true),
    });
    const unpinRunner = createSwipeRemovalRunner();
    unpinRunner.start({
      action: unpinActions.rightActions[0]!,
      reducedMotion: true,
      onRestore: onRestoreUnpin,
    });
    await vi.waitFor(() => {
      expect(onRestoreUnpin).toHaveBeenCalledTimes(1);
    });

    const onRestoreTrash = vi.fn();
    const trashActions = buildNoteRowSwipeActions({
      note: { id: 'note_shared', title: 'Shared Note' },
      pinned: false,
      viewKind: 'all',
      canDelete: true,
      touchSelecting: false,
      onPin: vi.fn().mockResolvedValue(true),
      onTrash: vi.fn().mockResolvedValue(false),
    });
    const trashRunner = createSwipeRemovalRunner();
    trashRunner.start({
      action: trashActions.leftActions[0]!,
      reducedMotion: true,
      onRestore: onRestoreTrash,
    });
    await vi.waitFor(() => {
      expect(onRestoreTrash).toHaveBeenCalledTimes(1);
    });
  });

  it('resolves Notes Search hit pinned state from cached list queries with local override fallback', () => {
    expect(resolveSearchHitPinned('note_1', { pinned: true }, {})).toBe(true);
    expect(resolveSearchHitPinned('note_1', { pinned: false }, { note_1: true })).toBe(false);
    expect(resolveSearchHitPinned('note_2', undefined, { note_2: true })).toBe(true);
    expect(resolveSearchHitPinned('note_3', undefined, {})).toBe(false);
  });
});
