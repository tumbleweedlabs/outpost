import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import {
  collapsedRowIDsFromSections,
  dateBucketForTimestamp,
  groupMailListRows,
  isPinnedFirstList,
  shouldGroupMailList,
  visibleRowsFromSections,
} from './mail-list-groups';
import { conversationRow, messageRow } from './mail-list-rows';
import type { MailConversationSummary, MailMessageSummary } from './api';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

interface StubRow {
  id: string;
  isPinned: boolean;
  sortAt: string;
  receivedAt: string;
}

function row(
  id: string,
  receivedAt: string,
  opts: { isPinned?: boolean; sortAt?: string } = {},
): StubRow {
  return {
    id,
    isPinned: opts.isPinned ?? false,
    receivedAt,
    sortAt: opts.sortAt ?? receivedAt,
  };
}

describe('shouldGroupMailList', () => {
  it('enables grouping for chronological views and omits Search, Outbox, Scheduled, and Drafts', () => {
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'all_inboxes' },
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'sent' },
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'all_mail' },
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'flagged' },
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f1' },
        selectedFolderRole: 'inbox',
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f2' },
        selectedFolderRole: 'archive',
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f3' },
        selectedFolderRole: 'trash',
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f4' },
        selectedFolderRole: 'spam',
      }),
    ).toBe(true);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f5' },
        selectedFolderRole: '',
      }),
    ).toBe(true);

    expect(
      shouldGroupMailList({
        searchActive: true,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'all_inboxes' },
      }),
    ).toBe(false);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: true,
        selection: { kind: 'unified', id: 'all_inboxes' },
      }),
    ).toBe(false);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'scheduled' },
      }),
    ).toBe(false);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'unified', id: 'drafts' },
      }),
    ).toBe(false);
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'folder', id: 'f6' },
        selectedFolderRole: 'drafts',
      }),
    ).toBe(false);
  });
});

describe('isPinnedFirstList', () => {
  it('returns true only for Inbox and All Inboxes under default sort', () => {
    expect(isPinnedFirstList({ selection: { kind: 'unified', id: 'all_inboxes' } })).toBe(true);
    expect(
      isPinnedFirstList({ selection: { kind: 'folder', id: 'f1' }, selectedFolderRole: 'inbox' }),
    ).toBe(true);

    expect(
      isPinnedFirstList({ selection: { kind: 'unified', id: 'all_inboxes' }, sort: 'newest' }),
    ).toBe(false);
    expect(
      isPinnedFirstList({
        selection: { kind: 'folder', id: 'f1' },
        selectedFolderRole: 'inbox',
        sort: 'newest',
      }),
    ).toBe(false);

    expect(isPinnedFirstList({ selection: { kind: 'unified', id: 'all_mail' } })).toBe(false);
    expect(isPinnedFirstList({ selection: { kind: 'unified', id: 'flagged' } })).toBe(false);
    expect(isPinnedFirstList({ selection: { kind: 'unified', id: 'sent' } })).toBe(false);
    expect(
      isPinnedFirstList({ selection: { kind: 'folder', id: 'f2' }, selectedFolderRole: 'archive' }),
    ).toBe(false);
    expect(
      isPinnedFirstList({ selection: { kind: 'folder', id: 'f3' }, selectedFolderRole: 'trash' }),
    ).toBe(false);
    expect(
      isPinnedFirstList({ selection: { kind: 'folder', id: 'f4' }, selectedFolderRole: 'spam' }),
    ).toBe(false);
  });
});

describe('dateBucketForTimestamp', () => {
  it('buckets all seven Outlook-style date tiers in order', () => {
    // Thursday, Dec 24, 2026 at 18:00 UTC
    const now = new Date('2026-12-24T18:00:00Z');
    const opts = { zone: 'UTC', weekStart: 'sunday' as const, now };

    expect(dateBucketForTimestamp('2026-12-24T09:00:00Z', opts)).toEqual({
      key: 'today',
      label: 'Today',
    });
    expect(dateBucketForTimestamp('2026-12-25T01:00:00Z', opts)).toEqual({
      key: 'today',
      label: 'Today',
    });
    expect(dateBucketForTimestamp('2026-12-23T23:59:00Z', opts)).toEqual({
      key: 'yesterday',
      label: 'Yesterday',
    });
    // Sun Dec 20 .. Tue Dec 22 -> This week
    expect(dateBucketForTimestamp('2026-12-22T12:00:00Z', opts)).toEqual({
      key: 'this_week',
      label: 'This week',
    });
    expect(dateBucketForTimestamp('2026-12-20T00:00:00Z', opts)).toEqual({
      key: 'this_week',
      label: 'This week',
    });
    // Sun Dec 13 .. Sat Dec 19 -> Last week
    expect(dateBucketForTimestamp('2026-12-19T23:59:00Z', opts)).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    expect(dateBucketForTimestamp('2026-12-13T00:00:00Z', opts)).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    // Dec 1 .. Dec 12 -> Earlier this month
    expect(dateBucketForTimestamp('2026-12-12T23:59:00Z', opts)).toEqual({
      key: 'earlier_this_month',
      label: 'Earlier this month',
    });
    expect(dateBucketForTimestamp('2026-12-01T00:00:00Z', opts)).toEqual({
      key: 'earlier_this_month',
      label: 'Earlier this month',
    });
    // Nov 1 .. Nov 30 -> Last month
    expect(dateBucketForTimestamp('2026-11-30T23:59:00Z', opts)).toEqual({
      key: 'last_month',
      label: 'Last month',
    });
    expect(dateBucketForTimestamp('2026-11-01T00:00:00Z', opts)).toEqual({
      key: 'last_month',
      label: 'Last month',
    });
    // Older months -> Month Year
    expect(dateBucketForTimestamp('2026-10-31T23:59:00Z', { ...opts, locale: 'en-US' })).toEqual({
      key: 'month:2026-10',
      label: 'October 2026',
    });
    expect(dateBucketForTimestamp('2025-12-15T12:00:00Z', { ...opts, locale: 'en-US' })).toEqual({
      key: 'month:2025-12',
      label: 'December 2025',
    });
  });

  it('formats older month-year section headers using the active locale rather than hardcoded en-US', () => {
    const now = new Date('2026-12-24T18:00:00Z');
    expect(
      dateBucketForTimestamp('2026-10-15T12:00:00Z', {
        zone: 'UTC',
        weekStart: 'sunday',
        locale: 'fr-FR',
        now,
      }),
    ).toEqual({
      key: 'month:2026-10',
      label: 'octobre 2026',
    });
  });

  it('defaults zone and weekStart from shared date/time preferences when omitted', () => {
    // Wednesday, Dec 23, 2026 12:00 UTC; Sunday Dec 20 is Last week under monday weekStart.
    const now = new Date('2026-12-23T12:00:00Z');
    setDateTimePreferences({ timezone: 'UTC', weekStart: 'monday' });
    expect(dateBucketForTimestamp('2026-12-20T15:00:00Z', { now })).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
  });

  it('respects sunday vs monday week start boundaries', () => {
    // Wednesday, Dec 23, 2026
    const now = new Date('2026-12-23T12:00:00Z');
    // Sunday Dec 20 is This week when weeks start on Sunday, but Last week when weeks start on Monday.
    expect(
      dateBucketForTimestamp('2026-12-20T15:00:00Z', { zone: 'UTC', weekStart: 'sunday', now }),
    ).toEqual({
      key: 'this_week',
      label: 'This week',
    });
    expect(
      dateBucketForTimestamp('2026-12-20T15:00:00Z', { zone: 'UTC', weekStart: 'monday', now }),
    ).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    // Monday Dec 21 is This week under both.
    expect(
      dateBucketForTimestamp('2026-12-21T08:00:00Z', { zone: 'UTC', weekStart: 'monday', now }),
    ).toEqual({
      key: 'this_week',
      label: 'This week',
    });
    // Sunday Dec 13 is Last week under Sunday start, but Earlier this month under Monday start (last week was Mon Dec 14..Sun Dec 20).
    expect(
      dateBucketForTimestamp('2026-12-13T15:00:00Z', { zone: 'UTC', weekStart: 'sunday', now }),
    ).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    expect(
      dateBucketForTimestamp('2026-12-13T15:00:00Z', { zone: 'UTC', weekStart: 'monday', now }),
    ).toEqual({
      key: 'earlier_this_month',
      label: 'Earlier this month',
    });
  });

  it('projects dates into the configured IANA timezone and handles DST and year rollover', () => {
    // 2026-12-08T02:00:00Z is Dec 7 18:00 in America/Los_Angeles and Dec 8 02:00 in UTC.
    const now = new Date('2026-12-08T06:00:00Z'); // Dec 7 22:00 LA, Dec 8 06:00 UTC
    expect(
      dateBucketForTimestamp('2026-12-08T02:00:00Z', {
        zone: 'America/Los_Angeles',
        weekStart: 'sunday',
        now,
      }),
    ).toEqual({
      key: 'today',
      label: 'Today',
    });
    // 2026-12-07T06:00:00Z is Dec 6 22:00 in LA (Yesterday relative to Dec 7), Dec 7 in UTC (Yesterday relative to Dec 8).
    // 2026-12-07T10:00:00Z is Dec 7 02:00 in LA (Today relative to Dec 7), Dec 7 10:00 in UTC (Yesterday relative to Dec 8).
    expect(
      dateBucketForTimestamp('2026-12-07T10:00:00Z', {
        zone: 'America/Los_Angeles',
        weekStart: 'sunday',
        now,
      }),
    ).toEqual({
      key: 'today',
      label: 'Today',
    });
    expect(
      dateBucketForTimestamp('2026-12-07T10:00:00Z', { zone: 'UTC', weekStart: 'sunday', now }),
    ).toEqual({
      key: 'yesterday',
      label: 'Yesterday',
    });

    // Fall-back DST (Nov 1, 2026 in America/Los_Angeles is 25h): Nov 2 -> Today, Nov 1 -> Yesterday.
    const dstNow = new Date('2026-11-02T17:00:00Z'); // Nov 2 09:00 PST
    expect(
      dateBucketForTimestamp('2026-11-01T08:30:00Z', {
        zone: 'America/Los_Angeles',
        weekStart: 'sunday',
        now: dstNow,
      }),
    ).toEqual({
      key: 'yesterday',
      label: 'Yesterday',
    });

    // Year rollover: Jan 15, 2027 -> Dec 2026 is Last month, Nov 2026 is November 2026.
    const janNow = new Date('2027-01-15T12:00:00Z');
    expect(
      dateBucketForTimestamp('2026-12-10T12:00:00Z', {
        zone: 'UTC',
        weekStart: 'sunday',
        now: janNow,
      }),
    ).toEqual({
      key: 'last_month',
      label: 'Last month',
    });
    expect(
      dateBucketForTimestamp('2026-11-20T12:00:00Z', {
        zone: 'UTC',
        weekStart: 'sunday',
        locale: 'en-US',
        now: janNow,
      }),
    ).toEqual({
      key: 'month:2026-11',
      label: 'November 2026',
    });

    // Invalid timezone and timestamp fall back safely without throwing.
    expect(
      dateBucketForTimestamp('2026-12-08T02:00:00Z', {
        zone: 'Invalid/Zone',
        weekStart: 'sunday',
        now,
      }),
    ).toEqual({
      key: 'today',
      label: 'Today',
    });
    expect(dateBucketForTimestamp('not-a-date', { zone: 'UTC', weekStart: 'sunday', now })).toEqual(
      {
        key: 'older',
        label: 'Older',
      },
    );
  });

  it('keeps week buckets monotonic across month boundaries', () => {
    // Thursday Dec 10, 2026 (Sunday start): This week = Dec 6..8, Last week = Nov 29..Dec 5, Last month = Nov 1..28.
    const now = new Date('2026-12-10T12:00:00Z');
    const opts = { zone: 'UTC', weekStart: 'sunday' as const, now };
    expect(dateBucketForTimestamp('2026-12-01T10:00:00Z', opts)).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    expect(dateBucketForTimestamp('2026-11-29T10:00:00Z', opts)).toEqual({
      key: 'last_week',
      label: 'Last week',
    });
    expect(dateBucketForTimestamp('2026-11-28T23:00:00Z', opts)).toEqual({
      key: 'last_month',
      label: 'Last month',
    });
  });
});

describe('groupMailListRows', () => {
  const now = new Date('2026-12-24T18:00:00Z');

  it('renders a top Pinned section when pinnedFirst is true and omits it when no rows are pinned', () => {
    const rows = [
      row('p1', '2026-10-05T10:00:00Z', { isPinned: true }),
      row('t1', '2026-12-24T12:00:00Z'),
      row('y1', '2026-12-23T12:00:00Z'),
    ];
    const sections = groupMailListRows(rows, {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    expect(sections.map((s) => [s.key, s.kind, s.label, s.rows.map((r) => r.id)])).toEqual([
      ['pinned', 'pinned', 'Pinned', ['p1']],
      ['today', 'date', 'Today', ['t1']],
      ['yesterday', 'date', 'Yesterday', ['y1']],
    ]);

    const unpinnedOnly = groupMailListRows(rows.slice(1), {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    expect(unpinnedOnly.map((s) => s.key)).toEqual(['today', 'yesterday']);
  });

  it('keeps pinned rows inline in chronological date sections when pinnedFirst is false (sort=newest / non-Inbox)', () => {
    const rows = [
      row('t1', '2026-12-24T12:00:00Z'),
      row('y1', '2026-12-23T12:00:00Z', { isPinned: true }),
      row('o1', '2026-10-05T10:00:00Z', { isPinned: true }),
    ];
    const sections = groupMailListRows(rows, {
      pinnedFirst: false,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    expect(sections.map((s) => [s.key, s.kind, s.rows.map((r) => r.id)])).toEqual([
      ['today', 'date', ['t1']],
      ['yesterday', 'date', ['y1']],
      ['month:2026-10', 'date', ['o1']],
    ]);
  });

  it('buckets resurfaced snoozed messages by sortAt instead of receivedAt so headers never split', () => {
    const rows = [
      row('today_new', '2026-12-24T15:00:00Z'),
      // Received in October, resurfaced from Snooze today at 14:00
      row('resurfaced', '2026-10-02T09:00:00Z', { sortAt: '2026-12-24T14:00:00Z' }),
      row('today_earlier', '2026-12-24T08:00:00Z'),
      row('october_old', '2026-10-12T09:00:00Z'),
    ];
    const sections = groupMailListRows(rows, {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    expect(sections.map((s) => [s.key, s.rows.map((r) => r.id)])).toEqual([
      ['today', ['today_new', 'resurfaced', 'today_earlier']],
      ['month:2026-10', ['october_old']],
    ]);
  });

  it('carries sort_at onto ListRow in conversationRow and messageRow', () => {
    const conv: MailConversationSummary = {
      id: 'thr_1',
      account_id: 'acc_1',
      latest_message_id: 'msg_1',
      latest_at: '2026-10-01T10:00:00Z',
      sort_at: '2026-12-24T09:00:00Z',
      subject: 'Snoozed thread',
      snippet: 'Back again',
      participants: [{ name: 'Alex', address: 'alex@example.test' }],
      message_count: 2,
      unread_count: 1,
      is_read: false,
      is_flagged: false,
      is_pinned: false,
      has_attachments: false,
    };
    expect(conversationRow(conv).sortAt).toBe('2026-12-24T09:00:00Z');

    const msg: MailMessageSummary = {
      id: 'msg_2',
      account_id: 'acc_1',
      folder_id: 'fld_1',
      thread_id: 'thr_2',
      etag: 'e1',
      uid: 42,
      received_at: '2026-10-01T10:00:00Z',
      sort_at: '2026-12-24T11:00:00Z',
      subject: 'Snoozed message',
      snippet: 'Woke up',
      to: null,
      size_bytes: 100,
      has_html: false,
      has_attachments: false,
      is_read: false,
      is_answered: false,
      is_flagged: false,
      is_pinned: false,
      is_draft: false,
    };
    expect(messageRow(msg).sortAt).toBe('2026-12-24T11:00:00Z');
  });

  it('excludes collapsed sections from visibleRows and reports collapsedRowIDs accurately', () => {
    const rows = [
      row('p1', '2026-10-01T10:00:00Z', { isPinned: true }),
      row('t1', '2026-12-24T12:00:00Z'),
      row('t2', '2026-12-24T11:00:00Z'),
      row('y1', '2026-12-23T12:00:00Z'),
    ];
    const sections = groupMailListRows(rows, {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });

    expect(visibleRowsFromSections(sections, new Set()).map((r) => r.id)).toEqual([
      'p1',
      't1',
      't2',
      'y1',
    ]);
    expect([...collapsedRowIDsFromSections(sections, new Set())]).toEqual([]);

    const collapsedToday = new Set(['today']);
    expect(visibleRowsFromSections(sections, collapsedToday).map((r) => r.id)).toEqual([
      'p1',
      'y1',
    ]);
    expect([...collapsedRowIDsFromSections(sections, collapsedToday)]).toEqual(['t1', 't2']);

    const collapsedAll = new Set(['pinned', 'today', 'yesterday']);
    expect(visibleRowsFromSections(sections, collapsedAll)).toEqual([]);
    expect([...collapsedRowIDsFromSections(sections, collapsedAll)]).toEqual([
      'p1',
      't1',
      't2',
      'y1',
    ]);
  });
});
