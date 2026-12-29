import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAIL_SWIPE_LEFT,
  DEFAULT_MAIL_SWIPE_RIGHT,
  MAIL_SWIPE_ACTION_OPTIONS,
  buildMailSwipeTrayActions,
  resolveConfiguredMailSwipeAction,
  resolveMailSwipeActionKind,
  resolveSecondaryMailSwipeActions,
} from './mail-swipe';

const unreadRow = { isRead: false, isPinned: false, isFlagged: false };
const readStarredPinnedRow = { isRead: true, isPinned: true, isFlagged: true };

describe('mail-swipe resolution', () => {
  it('exposes canonical defaults and settings options matching ADR-0038 & Spec #489', () => {
    expect(DEFAULT_MAIL_SWIPE_LEFT).toBe('archive');
    expect(DEFAULT_MAIL_SWIPE_RIGHT).toBe('toggle_read');
    expect(MAIL_SWIPE_ACTION_OPTIONS.map((o) => [o.value, o.label])).toEqual([
      ['archive', 'Archive'],
      ['trash', 'Trash'],
      ['toggle_read', 'Mark read / unread'],
      ['snooze', 'Snooze'],
      ['pin', 'Pin'],
      ['star', 'Star'],
      ['move', 'Move'],
      ['none', 'Off'],
    ]);
  });

  it('adapts configured primary swipe actions by folder role just like native mobile', () => {
    // Archive adapts across Archive, Spam, Trash, Sent, Drafts, Inbox
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'inbox')?.actionKind).toBe(
      'archive',
    );
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'archive')).toMatchObject({
      actionKind: 'move_to_inbox',
      label: 'Move to Inbox',
    });
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'spam')).toMatchObject({
      actionKind: 'not_spam',
      label: 'Not spam',
    });
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'trash')).toMatchObject({
      actionKind: 'delete',
      label: 'Delete permanently',
      requiresConfirm: true,
    });
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'sent')?.actionKind).toBe(
      'trash',
    );
    expect(resolveConfiguredMailSwipeAction('archive', unreadRow, 'drafts')?.actionKind).toBe(
      'trash',
    );

    // Trash adapts to Delete permanently in Trash
    expect(resolveConfiguredMailSwipeAction('trash', unreadRow, 'inbox')).toMatchObject({
      actionKind: 'trash',
      label: 'Trash',
      tone: 'danger',
    });
    expect(resolveConfiguredMailSwipeAction('trash', unreadRow, 'trash')).toMatchObject({
      actionKind: 'delete',
      label: 'Delete permanently',
      requiresConfirm: true,
    });

    // Snooze falls back to Mark read / unread where snooze is disallowed
    expect(resolveConfiguredMailSwipeAction('snooze', unreadRow, 'inbox')).toMatchObject({
      actionKind: 'snooze',
      requiresPicker: 'snooze',
    });
    expect(resolveConfiguredMailSwipeAction('snooze', unreadRow, 'trash')?.actionKind).toBe(
      'mark_read',
    );
    expect(
      resolveConfiguredMailSwipeAction('snooze', readStarredPinnedRow, 'spam')?.actionKind,
    ).toBe('mark_unread');
    expect(resolveConfiguredMailSwipeAction('snooze', unreadRow, 'sent')?.actionKind).toBe(
      'mark_read',
    );
    expect(resolveConfiguredMailSwipeAction('snooze', unreadRow, 'drafts')?.actionKind).toBe(
      'mark_read',
    );

    // Toggle actions reflect current row state
    expect(resolveConfiguredMailSwipeAction('toggle_read', unreadRow, 'inbox')?.actionKind).toBe(
      'mark_read',
    );
    expect(
      resolveConfiguredMailSwipeAction('toggle_read', readStarredPinnedRow, 'inbox')?.actionKind,
    ).toBe('mark_unread');
    expect(resolveConfiguredMailSwipeAction('pin', unreadRow, 'inbox')?.actionKind).toBe('pin');
    expect(resolveConfiguredMailSwipeAction('pin', readStarredPinnedRow, 'inbox')?.actionKind).toBe(
      'unpin',
    );
    expect(resolveConfiguredMailSwipeAction('star', unreadRow, 'inbox')?.actionKind).toBe('flag');
    expect(
      resolveConfiguredMailSwipeAction('star', readStarredPinnedRow, 'inbox')?.actionKind,
    ).toBe('unflag');

    // Move & Off
    expect(resolveConfiguredMailSwipeAction('move', unreadRow, 'inbox')).toMatchObject({
      actionKind: 'move',
      requiresPicker: 'move',
    });
    expect(resolveConfiguredMailSwipeAction('none', unreadRow, 'inbox')).toBeNull();
  });

  it('deduplicates secondary actions and caps to 1 secondary (2 total) when rowWidth < 380px', () => {
    const wide = buildMailSwipeTrayActions({
      swipeLeft: 'archive',
      swipeRight: 'toggle_read',
      item: unreadRow,
      folderRole: 'inbox',
      rowWidth: 390,
    });
    expect(wide.left.map((a) => a.actionKind)).toEqual(['archive', 'trash', 'snooze']);
    expect(wide.right.map((a) => a.actionKind)).toEqual(['mark_read', 'pin', 'flag']);

    // Narrow row (< 380px, e.g. tablet 2-pane split or compact phone): capped to 1 secondary (2 total)
    const narrow = buildMailSwipeTrayActions({
      swipeLeft: 'archive',
      swipeRight: 'toggle_read',
      item: unreadRow,
      folderRole: 'inbox',
      rowWidth: 340,
    });
    expect(narrow.left.map((a) => a.actionKind)).toEqual(['archive', 'trash']);
    expect(narrow.right.map((a) => a.actionKind)).toEqual(['mark_read', 'pin']);

    // Opposite primary is never duplicated as a secondary button
    const deduped = buildMailSwipeTrayActions({
      swipeLeft: 'archive',
      swipeRight: 'trash',
      item: unreadRow,
      folderRole: 'inbox',
      rowWidth: 420,
    });
    expect(deduped.left.map((a) => a.actionKind)).toEqual(['archive', 'snooze', 'move']);
    expect(deduped.left.some((a) => a.actionKind === 'trash')).toBe(false);

    // Off disables that side completely (no secondary buttons either)
    const leftOff = buildMailSwipeTrayActions({
      swipeLeft: 'none',
      swipeRight: 'toggle_read',
      item: unreadRow,
      folderRole: 'inbox',
      rowWidth: 390,
    });
    expect(leftOff.left).toEqual([]);
    expect(leftOff.right.length).toBe(3);

    // Trash folder replaces trash secondary with move_to_inbox and omits snooze
    const trashPrimary = resolveConfiguredMailSwipeAction('trash', unreadRow, 'trash');
    const trashSecondaries = resolveSecondaryMailSwipeActions(
      'left',
      trashPrimary,
      null,
      unreadRow,
      'trash',
      2,
    );
    expect(trashSecondaries.map((a) => a.actionKind)).toEqual(['move_to_inbox', 'move']);
  });

  it('uses removing slide-off only when the action removes the row from the active view', () => {
    // Inbox folder: archive & trash remove; mark_read, snooze, move, delete stay in-place
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'trash',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'snooze',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'move',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'delete',
        selection: { kind: 'folder', id: 'fld_trash' },
        folderRole: 'trash',
      }),
    ).toBe('in-place');

    // Account without selectable Archive folder prompts first -> archive stays in-place
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
        needsCreateArchive: true,
      }),
    ).toBe('in-place');

    // Unified views: All Inboxes removes on archive; All Mail keeps on archive; Starred removes on unflag
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'unified', id: 'all_inboxes' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'unified', id: 'all_mail' },
        folderRole: 'inbox',
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'unflag',
        selection: { kind: 'unified', id: 'flagged' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'unified', id: 'flagged' },
        folderRole: 'inbox',
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'unified', id: 'snoozed' },
        folderRole: 'snoozed',
      }),
    ).toBe('removing');

    // Mail Views: trash and archive remove (unless the rule-backed view keeps archived rows); move_to_inbox stays in-place
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'mail_view', id: 'vip' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'mail_view', id: 'mrl_archive_rule' },
        folderRole: 'inbox',
        archiveStaysInActiveView: true,
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'move_to_inbox',
        selection: { kind: 'mail_view', id: 'vip' },
        folderRole: 'archive',
      }),
    ).toBe('in-place');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'trash',
        selection: { kind: 'mail_view', id: 'vip' },
        folderRole: 'inbox',
      }),
    ).toBe('removing');

    // Search: aligned with action-queue isEntryHiddenInScope — queued moves slide off cleanly
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'archive',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
        searchActive: true,
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'trash',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
        searchActive: true,
      }),
    ).toBe('removing');
    expect(
      resolveMailSwipeActionKind({
        actionKind: 'mark_read',
        selection: { kind: 'folder', id: 'fld_inbox' },
        folderRole: 'inbox',
        searchActive: true,
      }),
    ).toBe('in-place');
  });
});
