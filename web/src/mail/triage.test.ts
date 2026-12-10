import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import { buildMailRuleDraftFromMessage } from './rule-prefill';
import { availableActions, mailMessageContextActions, type MailContextMenuActions } from './triage';
import { movedNotice } from './undo';

function makeTarget(overrides: Partial<MailContextMenuActions> = {}): MailContextMenuActions {
  return {
    canSend: true,
    canReply: true,
    canAddToTasks: true,
    canAddToCalendar: true,
    canCreateRule: true,
    canPrint: true,
    allPinned: false,
    allFlagged: false,
    anyUnread: true,
    allowed: availableActions('inbox'),
    canSnooze: true,
    pending: false,
    onReply: vi.fn(),
    onReplyAll: vi.fn(),
    onForward: vi.fn(),
    onArchive: vi.fn(),
    onMoveToInbox: vi.fn(),
    onPin: vi.fn(),
    onFlag: vi.fn(),
    onToggleRead: vi.fn(),
    onSnooze: vi.fn(),
    onMove: vi.fn(),
    onAddToTasksNew: vi.fn(),
    onAddToTasksExisting: vi.fn(),
    onAddToCalendar: vi.fn(),
    onCreateRule: vi.fn(),
    onPrint: vi.fn(),
    onSpam: vi.fn(),
    onTrash: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

describe('availableActions', () => {
  it('offers move_to_inbox for Trash, Archive, custom folders, and mixed views, and excludes Inbox, Spam, Sent, Drafts, and Snoozed', () => {
    expect(availableActions('trash').has('move_to_inbox')).toBe(true);
    expect(availableActions('archive').has('move_to_inbox')).toBe(true);
    expect(availableActions('').has('move_to_inbox')).toBe(true);
    expect(availableActions(undefined).has('move_to_inbox')).toBe(true);

    expect(availableActions('inbox').has('move_to_inbox')).toBe(false);
    expect(availableActions('spam').has('move_to_inbox')).toBe(false);
    expect(availableActions('spam').has('not_spam')).toBe(true);
    expect(availableActions('sent').has('move_to_inbox')).toBe(false);
    expect(availableActions('drafts').has('move_to_inbox')).toBe(false);
    expect(availableActions('snoozed').has('move_to_inbox')).toBe(false);
  });
});

describe('mailMessageContextActions', () => {
  it('shows single-message reply, cross-pillar, utility, and inbox triage actions without View source or Move to Inbox', () => {
    const entries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget(),
      count: 1,
    });
    const labels = entries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(labels).toEqual([
      'Reply',
      'Reply all',
      'Forward',
      'Archive',
      'Pin',
      'Star',
      'Mark read',
      'Snooze',
      'Move',
      'Add to Tasks: New task',
      'Add to a task…',
      'Add to calendar',
      'Create rule…',
      'Print',
      'Spam',
      'Trash',
    ]);
    expect(labels).not.toContain('View source');
    expect(labels).not.toContain('Move to Inbox');
  });

  it('hides single-only actions for a multi-selection and collapses leading separators', () => {
    const entries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allPinned: true, allFlagged: true, anyUnread: false }),
      count: 3,
    });
    expect(entries[0]?.kind).toBe('item');
    const labels = entries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(labels).toEqual(['Archive', 'Unpin', 'Unstar', 'Mark unread', 'Snooze', 'Move', 'Spam', 'Trash']);
  });

  it('exposes Move to Inbox in Trash, Archive, and custom folders, and respects Spam, Sent, Drafts, Snoozed, and no-SMTP guards', () => {
    const trashEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('trash'), canSnooze: false }),
      count: 1,
    });
    const trashLabels = trashEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(trashLabels).toEqual([
      'Reply',
      'Reply all',
      'Forward',
      'Archive',
      'Move to Inbox',
      'Pin',
      'Star',
      'Mark read',
      'Move',
      'Add to Tasks: New task',
      'Add to a task…',
      'Add to calendar',
      'Create rule…',
      'Print',
      'Spam',
      'Delete forever',
    ]);

    const archiveEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('archive') }),
      count: 2,
    });
    const archiveLabels = archiveEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(archiveLabels).toEqual(['Move to Inbox', 'Pin', 'Star', 'Mark read', 'Snooze', 'Move', 'Spam', 'Trash']);

    const customEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('') }),
      count: 2,
    });
    const customLabels = customEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(customLabels).toEqual(['Archive', 'Move to Inbox', 'Pin', 'Star', 'Mark read', 'Snooze', 'Move', 'Spam', 'Trash']);

    const spamEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('spam'), canSnooze: false }),
      count: 2,
    });
    const spamLabels = spamEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(spamLabels).toEqual(['Pin', 'Star', 'Mark read', 'Move', 'Not spam', 'Trash', 'Delete forever']);

    const draftEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({
        allowed: availableActions('drafts'),
        canReply: false,
        canAddToTasks: false,
        canAddToCalendar: false,
        canCreateRule: false,
        canSnooze: false,
      }),
      count: 1,
    });
    const draftLabels = draftEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(draftLabels).toEqual(['Pin', 'Star', 'Mark read', 'Move', 'Print', 'Trash']);

    const snoozedEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('snoozed') }),
      count: 2,
    });
    const snoozedLabels = snoozedEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(snoozedLabels).not.toContain('Move to Inbox');

    const noSmtp = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ canSend: false }),
      count: 1,
    });
    const reply = noSmtp.find((e) => e.kind === 'item' && e.id === 'reply');
    expect(reply?.kind === 'item' && reply.disabled).toBe(true);
  });

  it('formats the Move to Inbox Undo toast notice', () => {
    expect(movedNotice('move_to_inbox', 1, 'message')).toBe('Moved 1 message to Inbox');
    expect(movedNotice('move_to_inbox', 3, 'conversation')).toBe('Moved 3 conversations to Inbox');
  });
});

describe('buildMailRuleDraftFromMessage', () => {
  it('pre-fills a mailing_list contains condition and label name when list_id is present', () => {
    expect(
      buildMailRuleDraftFromMessage({
        accountID: 'mac_123',
        from: { name: 'News Bot', address: 'news@lists.example.test' },
        listID: 'Engineering Updates <eng-updates.lists.example.test>',
      }),
    ).toEqual({
      name: 'Engineering Updates',
      mail_account_id: 'mac_123',
      match_mode: 'all',
      conditions: [
        {
          field: 'mailing_list',
          operator: 'contains',
          value: 'eng-updates.lists.example.test',
        },
      ],
    });
  });

  it('pre-fills a from contains condition with sender address when list_id is absent', () => {
    expect(
      buildMailRuleDraftFromMessage({
        accountID: 'mac_123',
        from: { name: 'Acme Billing', address: 'billing@acme.test' },
      }),
    ).toEqual({
      name: 'Acme Billing',
      mail_account_id: 'mac_123',
      match_mode: 'all',
      conditions: [
        {
          field: 'from',
          operator: 'contains',
          value: 'billing@acme.test',
        },
      ],
    });
  });
});
