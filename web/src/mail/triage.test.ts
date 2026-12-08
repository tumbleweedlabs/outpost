import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import { availableActions, mailMessageContextActions, type MailContextMenuActions } from './triage';

function makeTarget(overrides: Partial<MailContextMenuActions> = {}): MailContextMenuActions {
  return {
    canSend: true,
    canReply: true,
    canAddToTasks: true,
    canAddToCalendar: true,
    canPrint: true,
    canViewSource: true,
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
    onPin: vi.fn(),
    onFlag: vi.fn(),
    onToggleRead: vi.fn(),
    onSnooze: vi.fn(),
    onMove: vi.fn(),
    onAddToTasksNew: vi.fn(),
    onAddToTasksExisting: vi.fn(),
    onAddToCalendar: vi.fn(),
    onPrint: vi.fn(),
    onViewSource: vi.fn(),
    onSpam: vi.fn(),
    onTrash: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

describe('mailMessageContextActions', () => {
  it('shows single-message reply, cross-pillar, utility, and inbox triage actions for a single item', () => {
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
      'Print',
      'View source',
      'Spam',
      'Trash',
    ]);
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

  it('respects Trash, Spam, Sent, Drafts, and no-SMTP guards', () => {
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
      'Pin',
      'Star',
      'Mark read',
      'Move',
      'Add to Tasks: New task',
      'Add to a task…',
      'Add to calendar',
      'Print',
      'View source',
      'Spam',
      'Delete forever',
    ]);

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
        canSnooze: false,
      }),
      count: 1,
    });
    const draftLabels = draftEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(draftLabels).toEqual(['Pin', 'Star', 'Mark read', 'Move', 'Print', 'View source', 'Trash']);

    const noSmtp = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ canSend: false }),
      count: 1,
    });
    const reply = noSmtp.find((e) => e.kind === 'item' && e.id === 'reply');
    expect(reply?.kind === 'item' && reply.disabled).toBe(true);
  });
});
