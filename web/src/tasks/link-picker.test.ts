import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import type { RecentItem } from '../shell/recent-items';
import type { TaskLink, WorkspaceSearchResults } from './api/types';
import {
  formatDeletedEmailSnapshot,
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
} from './link-picker';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('link-picker helpers', () => {
  it('formats deleted email snapshots with subject, sender, and date', () => {
    const emailLink: TaskLink = {
      kind: 'email',
      target_id: 'msg_1',
      status: 'deleted',
      title: 'Re: Invoice from Dana',
      sender: 'Dana Whitfield',
      date: '2026-12-03T15:04:00Z',
    };
    const formatted = formatDeletedEmailSnapshot(emailLink, 'UTC');
    expect(formatted).toContain('Re: Invoice from Dana');
    expect(formatted).toContain('Dana Whitfield');
    expect(formatted).toContain('Dec');
    expect(formatted).toContain('3');

    const minimalEmail: TaskLink = {
      kind: 'email',
      target_id: 'msg_2',
      status: 'deleted',
      title: '',
      sender: 'billing@example.com',
    };
    expect(formatDeletedEmailSnapshot(minimalEmail, 'UTC')).toBe(
      '(No subject), billing@example.com',
    );

    setDateTimePreferences({ dateFormat: 'dmy' });
    expect(formatDeletedEmailSnapshot(emailLink, 'UTC')).toBe(
      'Re: Invoice from Dana, Dana Whitfield, 3 Dec',
    );
    setDateTimePreferences({ dateFormat: 'ymd' });
    expect(formatDeletedEmailSnapshot(emailLink, 'UTC')).toBe(
      'Re: Invoice from Dana, Dana Whitfield, 2026-12-03',
    );
  });

  it('groups Unified Search results by kind while excluding self and already-linked items', () => {
    const results: WorkspaceSearchResults = {
      mail: [
        {
          id: 'msg_1',
          account_id: 'mac_1',
          etag: 'e1',
          folder_id: 'fld_1',
          folder_name: 'Inbox',
          folder_role: 'inbox',
          from: { name: 'Dana', address: 'dana@example.com' },
          has_attachments: false,
          has_html: false,
          is_answered: false,
          is_draft: false,
          is_flagged: false,
          is_pinned: false,
          is_read: true,
          received_at: '2026-12-05T10:00:00Z',
          size_bytes: 100,
          snippet: '',
          sort_at: '2026-12-05T10:00:00Z',
          subject: 'Q4 Budget',
          subject_highlight: { text: 'Q4 Budget', spans: [] },
          thread_id: 'thr_1',
          to: [],
          uid: 1,
        },
        {
          id: 'drf_1',
          account_id: 'mac_1',
          etag: 'e2',
          folder_id: 'fld_2',
          folder_name: 'Drafts',
          folder_role: 'drafts',
          has_attachments: false,
          has_html: false,
          is_answered: false,
          is_draft: true,
          is_flagged: false,
          is_pinned: false,
          is_read: true,
          received_at: '2026-12-05T10:00:00Z',
          size_bytes: 100,
          snippet: '',
          sort_at: '2026-12-05T10:00:00Z',
          subject: 'Draft budget',
          subject_highlight: { text: 'Draft budget', spans: [] },
          thread_id: 'thr_2',
          to: [],
          uid: 2,
        },
      ],
      calendar: [
        {
          id: 'evt_1',
          calendar: 'Work',
          calendar_id: 'cal_1',
          start: '2026-12-09T14:00:00Z',
          summary_highlight: { text: 'Budget review', spans: [] },
        },
      ],
      notes: [
        {
          id: 'itm_note_1',
          note_folder_id: 'fld_n',
          path: 'Notes/Budget.md',
          path_highlight: { text: 'Notes/Budget.md', spans: [] },
          title: 'Budget',
          title_highlight: { text: 'Budget', spans: [] },
        },
      ],
      drive: [
        {
          id: 'itm_file_1',
          hidden: false,
          in_trash: false,
          kind: 'file',
          media_category: 'document',
          name: 'budget.pdf',
          name_highlight: { text: 'budget.pdf', spans: [] },
          path: 'Docs/budget.pdf',
          path_highlight: { text: 'Docs/budget.pdf', spans: [] },
          size_bytes: 2048,
          starred: false,
        },
        {
          id: 'itm_folder_1',
          hidden: false,
          in_trash: false,
          kind: 'folder',
          media_category: 'folder',
          name: 'Budget Folder',
          name_highlight: { text: 'Budget Folder', spans: [] },
          path: 'Budget Folder',
          path_highlight: { text: 'Budget Folder', spans: [] },
          size_bytes: 0,
          starred: false,
        },
      ],
      contacts: [
        {
          id: 'cnt_1',
          address_book: 'Personal',
          address_book_id: 'ab_1',
          emails: ['dana@example.com'],
          name_highlight: { text: 'Dana Whitfield', spans: [] },
          organization: 'Acme',
        },
      ],
      tasks: [
        {
          id: 'tsk_self',
          column_id: 'col_1',
          column_name: 'Inbox',
          has_recurrence: false,
          is_done: false,
          priority: 'none',
          ref: 'T-01',
          task_number: 1,
          title: 'Current task',
          title_highlight: { text: 'Current task', spans: [] },
        },
        {
          id: 'tsk_other',
          column_id: 'col_2',
          column_name: 'To Do',
          has_recurrence: false,
          is_done: false,
          priority: 'high',
          ref: 'T-02',
          task_number: 2,
          title: 'Budget signoff',
          title_highlight: { text: 'Budget signoff', spans: [] },
        },
      ],
    };

    const groups = mapSearchResultsToLinkCandidates(results, {
      excludeTaskID: 'tsk_self',
      linkedKeys: new Set(['contact:cnt_1']),
      filterKind: 'all',
    });

    expect(groups.map((g) => g.kind)).toEqual(['note', 'file', 'event', 'email', 'task']);
    // Draft email (drf_1) is excluded; folder in Drive is excluded; self task and linked contact are excluded.
    expect(groups.find((g) => g.kind === 'email')?.items.map((i) => i.targetID)).toEqual(['msg_1']);
    expect(groups.find((g) => g.kind === 'file')?.items.map((i) => i.targetID)).toEqual([
      'itm_file_1',
    ]);
    expect(groups.find((g) => g.kind === 'task')?.items.map((i) => i.targetID)).toEqual([
      'tsk_other',
    ]);

    // Event from another year includes the year in the subtitle and honors dateFormat + timezone.
    const otherYearGroups = mapSearchResultsToLinkCandidates(
      {
        ...results,
        calendar: [
          {
            id: 'evt_past',
            calendar: 'Work',
            calendar_id: 'cal_1',
            start: '2024-03-05T02:00:00Z',
            summary_highlight: { text: 'Past summit', spans: [] },
          },
        ],
      },
      {
        filterKind: 'event',
        timezone: 'America/New_York',
        dateTimePrefs: { dateFormat: 'dmy', locale: 'en-US' },
      },
    );
    expect(otherYearGroups[0]?.items[0]?.subtitle).toBe('Work · 4 Mar 2024');
  });

  it('filters recent items by active kind, self task, and already-linked keys', () => {
    const recent: RecentItem[] = [
      { kind: 'task', id: 'tsk_self', title: 'Self', taskRef: 'T-01', openedAt: 500 },
      {
        kind: 'note',
        id: 'itm_1',
        title: 'Launch Plan',
        subtitle: 'Notes/Launch Plan.md',
        openedAt: 400,
      },
      { kind: 'file', id: 'itm_2', title: 'spec.pdf', subtitle: 'Docs/spec.pdf', openedAt: 300 },
      { kind: 'contact', id: 'cnt_1', title: 'Dana', subtitle: 'dana@example.com', openedAt: 200 },
    ];

    const all = mapRecentItemsToLinkCandidates(recent, {
      excludeTaskID: 'tsk_self',
      linkedKeys: new Set(['file:itm_2']),
      filterKind: 'all',
    });
    expect(all.map((i) => `${i.kind}:${i.targetID}`)).toEqual(['note:itm_1', 'contact:cnt_1']);

    const notesOnly = mapRecentItemsToLinkCandidates(recent, {
      excludeTaskID: 'tsk_self',
      linkedKeys: new Set(),
      filterKind: 'note',
    });
    expect(notesOnly.map((i) => `${i.kind}:${i.targetID}`)).toEqual(['note:itm_1']);
  });
});
