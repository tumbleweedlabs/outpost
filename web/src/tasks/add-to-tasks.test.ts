import { describe, expect, it } from 'vitest';
import type { RecentItem } from '../shell/recent-items';
import type { Task } from './api/types';
import { cleanPrefilledWaitingTitle, resolveQuickAddCreateExtras } from './quick-add';
import { buildAddToTasksPrefill } from './add-to-tasks';
import {
  appendTaskLink,
  buildTaskPickerEmptyState,
  isTaskPickerSearchSettled,
  removeTaskLink,
} from './add-to-task-picker-dialog';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_1',
    ref: 'T-01',
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a',
    title: 'Sample task',
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: 'etag-1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('Add to Tasks prefill & picker helpers', () => {
  it('builds title + link chip prefill for non-contact Pillars', () => {
    const emailPrefill = buildAddToTasksPrefill({
      kind: 'email',
      id: 'msg_1',
      title: 'Re: Invoice from Dana',
    });
    expect(emailPrefill.title).toBe('Re: Invoice from Dana');
    expect(emailPrefill.links).toEqual([
      { kind: 'email', targetID: 'msg_1', title: 'Re: Invoice from Dana' },
    ]);
    expect(emailPrefill.waitingOn).toBeUndefined();

    const notePrefill = buildAddToTasksPrefill({
      kind: 'note',
      id: 'itm_note_1',
      title: 'Launch Plan',
    });
    expect(notePrefill.links).toEqual([
      { kind: 'note', targetID: 'itm_note_1', title: 'Launch Plan' },
    ]);
  });

  it('prefills Waiting on @Name for Contacts, while Birthday entries link to the Contact with their title', () => {
    const contactPrefill = buildAddToTasksPrefill({
      kind: 'contact',
      id: 'cnt_dana',
      title: 'Dana Whitfield',
    });
    expect(contactPrefill.title).toBe('Waiting on @Dana Whitfield');
    expect(contactPrefill.waitingOn).toEqual([
      { kind: 'contact', targetID: 'cnt_dana', label: 'Dana Whitfield' },
    ]);
    expect(contactPrefill.links).toBeUndefined();

    const birthdayPrefill = buildAddToTasksPrefill(
      {
        kind: 'contact',
        id: 'cnt_dana',
        title: "Dana Whitfield's birthday",
        isBirthday: true,
      },
      {
        dueDate: '2026-12-20',
        extraChips: [{ id: 'shows', label: 'Shows 1 week before' }],
        createExtras: { start_date: '2026-12-13' },
      },
    );
    expect(birthdayPrefill.title).toBe("Dana Whitfield's birthday");
    expect(birthdayPrefill.links).toEqual([
      { kind: 'contact', targetID: 'cnt_dana', title: "Dana Whitfield's birthday" },
    ]);
    expect(birthdayPrefill.waitingOn).toBeUndefined();
    expect(birthdayPrefill.dueDate).toBe('2026-12-20');
    expect(birthdayPrefill.extraChips).toHaveLength(1);
    expect(birthdayPrefill.createExtras).toEqual({ start_date: '2026-12-13' });
  });

  it('cleans prefilled Waiting on @Name mentions without losing multi-word surnames', () => {
    const waiting = [{ kind: 'contact' as const, label: 'Dana Whitfield' }];
    expect(cleanPrefilledWaitingTitle('Waiting on @Dana Whitfield', waiting)).toBe(
      'Waiting on Dana Whitfield',
    );
    expect(
      cleanPrefilledWaitingTitle('Waiting on @Dana Whitfield for signed contract', waiting),
    ).toBe('Waiting on Dana Whitfield for signed contract');
    expect(cleanPrefilledWaitingTitle('Buy flowers', waiting)).toBe('Buy flowers');
  });

  it('builds Today + recently opened empty state, excluding archived/trashed and marking already linked tasks', () => {
    const tToday = makeTask({
      id: 'tsk_today',
      ref: 'T-01',
      title: 'Due today',
      due_date: '2026-12-06',
    });
    const tRecent = makeTask({
      id: 'tsk_recent',
      ref: 'T-02',
      title: 'Recently viewed',
      links: [{ kind: 'note', target_id: 'itm_1', title: 'Launch Plan', status: 'live' }],
    });
    const tArchived = makeTask({
      id: 'tsk_arch',
      ref: 'T-03',
      title: 'Old archived',
      archived_at: '2026-12-01T00:00:00Z',
    });
    const tOther = makeTask({ id: 'tsk_other', ref: 'T-04', title: 'Backlog item' });

    const recentItems: RecentItem[] = [
      { kind: 'note', id: 'itm_1', title: 'Launch Plan', openedAt: 300 },
      { kind: 'task', id: 'tsk_today', title: 'Due today', taskRef: 'T-01', openedAt: 250 },
      { kind: 'task', id: 'tsk_recent', title: 'Recently viewed', taskRef: 'T-02', openedAt: 200 },
      { kind: 'task', id: 'tsk_arch', title: 'Old archived', taskRef: 'T-03', openedAt: 150 },
    ];

    const state = buildTaskPickerEmptyState({
      todayTasks: [tToday, tArchived],
      boardTasks: [tToday, tRecent, tOther],
      recentItems,
      linkedTaskIDs: new Set(['tsk_recent']),
    });

    expect(state.today.map((c) => c.id)).toEqual(['tsk_today']);
    expect(state.recent.map((c) => ({ id: c.id, alreadyLinked: c.alreadyLinked }))).toEqual([
      { id: 'tsk_recent', alreadyLinked: true },
    ]);
    expect(state.fallback).toEqual([]);
  });

  it('falls back to active board tasks only when Today and recent tasks are both empty', () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', title: 'Inbox item' });
    const state = buildTaskPickerEmptyState({
      todayTasks: [],
      boardTasks: [t1],
      recentItems: [],
      linkedTaskIDs: new Set(),
    });
    expect(state.today).toEqual([]);
    expect(state.recent).toEqual([]);
    expect(state.fallback.map((c) => c.id)).toEqual(['tsk_1']);
  });

  it('appends and surgically removes a single link for Undo without clobbering concurrent links', () => {
    const existing = [{ kind: 'note' as const, target_id: 'itm_1' }];
    const added = appendTaskLink(existing, { kind: 'email', target_id: 'msg_9' });
    expect(added.alreadyPresent).toBe(false);
    expect(added.links).toEqual([
      { kind: 'note', target_id: 'itm_1' },
      { kind: 'email', target_id: 'msg_9' },
    ]);

    const duplicate = appendTaskLink(added.links, { kind: 'email', target_id: 'msg_9' });
    expect(duplicate.alreadyPresent).toBe(true);
    expect(duplicate.links).toEqual(added.links);

    // Simulate another link being added before Undo runs.
    const withConcurrent = [...added.links, { kind: 'file' as const, target_id: 'itm_file' }];
    const undone = removeTaskLink(withConcurrent, { kind: 'email', target_id: 'msg_9' });
    expect(undone).toEqual([
      { kind: 'note', target_id: 'itm_1' },
      { kind: 'file', target_id: 'itm_file' },
    ]);
  });

  it('tracks whether the picker search input has settled to prevent stale Enter selection', () => {
    expect(isTaskPickerSearchSettled('', '')).toBe(true);
    expect(isTaskPickerSearchSettled('  ', '')).toBe(true);
    expect(isTaskPickerSearchSettled('T-12', '')).toBe(false);
    expect(isTaskPickerSearchSettled('T-12 ', 'T-12')).toBe(true);
    expect(isTaskPickerSearchSettled('T-120', 'T-12')).toBe(false);
  });

  it('omits dismissed extra-chip payloads while retaining active extension fields (#602 slot)', () => {
    const prefill = {
      createExtras: { start_date: '2026-12-13', priority: 'high' as const },
      extraChips: [
        {
          id: 'shows',
          label: 'Shows 1 week before',
          removable: true,
          omitCreateExtras: ['start_date'] as const,
          createExtras: { due_date: '2026-12-20' },
        },
      ],
    };

    expect(resolveQuickAddCreateExtras(prefill, [])).toEqual({
      start_date: '2026-12-13',
      priority: 'high',
      due_date: '2026-12-20',
    });

    expect(resolveQuickAddCreateExtras(prefill, ['shows'])).toEqual({
      priority: 'high',
    });
  });
});
