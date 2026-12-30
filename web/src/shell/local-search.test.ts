import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUserCacheStore } from '../cache/idb-store';
import { createFakeIndexedDB } from '../cache/test-idb';
import type { CacheRecord, UserCacheStore } from '../cache/types';
import type { CacheRevision } from '../session/ports';
import { bindProductionSessionForTest } from '../session/test-helpers';
import type { SearchPillar } from './search-entries';
import {
  buildHighlightedText,
  clearLocalSearchSessionCache,
  searchLocalCache,
  type LocalSearchCache,
} from './local-search';

const ALL_PILLARS: readonly SearchPillar[] = [
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
];
const USER_ID = 'usr_local_search_1';

function createSearchCacheFromStore(store: UserCacheStore): LocalSearchCache {
  const sessionToken = Symbol(`test-search-cache:${store.userID}`);
  return {
    async getRevision() {
      if (store.isDisabled()) return null;
      await store.open().catch(() => undefined);
      if (store.isDisabled()) return null;
      const stats = store.getStats();
      return {
        sessionToken,
        generation: stats.generation,
        syncSeq: stats.syncSeq,
        entryCount: stats.entryCount,
        totalBytes: stats.totalBytes,
      };
    },
    async listRecords(app, entityType) {
      if (store.isDisabled()) return [];
      return store.listRecords(app, entityType);
    },
    async listSnapshots(app) {
      if (store.isDisabled()) return [];
      return store.listSnapshots(app);
    },
  };
}

function makeStore(disabled = false) {
  const { factory } = createFakeIndexedDB();
  const store = createUserCacheStore({
    userID: USER_ID,
    indexedDB: factory,
    disabled,
  });
  return { store, cache: createSearchCacheFromStore(store) };
}

describe('searchLocalCache', () => {
  afterEach(() => {
    clearLocalSearchSessionCache();
  });
  it('computes Unicode code-point highlight spans accurately across astral characters', () => {
    const highlighted = buildHighlightedText('🚀 Beacon Launch', ['beacon']);
    // '🚀' is 1 code point (index 0), ' ' is index 1, 'Beacon' is code points 2..8.
    expect(highlighted).toEqual({
      text: '🚀 Beacon Launch',
      spans: [{ start: 2, end: 8 }],
    });
  });

  it('queries per-User IndexedDB records across all six Apps instantaneously', async () => {
    const { store, cache } = makeStore();
    await store.open();
    const queryClient = new QueryClient();
    queryClient.setQueryData(['notes', USER_ID, 'folders'], {
      items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      former_folders: [],
      note_counts: [],
      pinned_count: 0,
    });

    await store.putRecords([
      {
        app: 'mail',
        entityType: 'mail_conversation',
        id: 'thr_1',
        tier: 'core_metadata',
        data: {
          id: 'thr_1',
          account_id: 'acc_1',
          latest_message_id: 'msg_1',
          subject: 'Beacon quarterly invoice',
          snippet: 'Please review the attached Beacon summary.',
          from: { name: 'Samira Chen', address: 'samira@example.test' },
          participants: [{ name: 'Samira Chen', address: 'samira@example.test' }],
          has_attachments: true,
          is_flagged: true,
          is_pinned: false,
          is_read: false,
          latest_at: '2026-12-20T10:00:00Z',
          sort_at: '2026-12-20T10:00:00Z',
          message_count: 2,
          unread_count: 1,
        },
      },
      {
        app: 'calendar',
        entityType: 'calendar',
        id: 'cal_1',
        tier: 'core_metadata',
        data: { id: 'cal_1', name: 'Work', order: 0 },
      },
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_1:2026-12-26T10:00:00Z',
        tier: 'core_metadata',
        data: {
          id: 'evt_1',
          calendar_id: 'cal_1',
          summary: 'Beacon Sync',
          start: '2026-12-26T10:00:00Z',
          end: '2026-12-26T11:00:00Z',
          recurring: true,
          recurrence_id: '20261226T100000Z',
          editable_start: true,
          etag: 'e1',
        },
      },
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_1:2027-01-02T10:00:00Z',
        tier: 'core_metadata',
        data: {
          id: 'evt_1',
          calendar_id: 'cal_1',
          summary: 'Beacon Sync',
          start: '2027-01-02T10:00:00Z',
          end: '2027-01-02T11:00:00Z',
          recurring: true,
          recurrence_id: '20270102T100000Z',
          editable_start: true,
          etag: 'e1',
        },
      },
      {
        app: 'contacts',
        entityType: 'address_book',
        id: 'ab_1',
        tier: 'core_metadata',
        data: { id: 'ab_1', name: 'Personal' },
      },
      {
        app: 'contacts',
        entityType: 'contact',
        id: 'cnt_1',
        tier: 'detail',
        data: {
          id: 'cnt_1',
          address_book_id: 'ab_1',
          display_name: 'Beacon Coordinator',
          first_name: 'Beacon',
          last_name: 'Coordinator',
          email: 'beacon@example.test',
          organization: 'Tumbleweed',
          etag: 'e2',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'beacon@example.test' }],
        },
      },
      {
        app: 'tasks',
        entityType: 'column',
        id: 'col_todo',
        tier: 'core_metadata',
        data: { id: 'col_todo', name: 'To Do', role: 'inbox' },
      },
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_1',
        tier: 'core_metadata',
        data: {
          id: 'tsk_1',
          task_number: 1,
          ref: 'T-01',
          column_id: 'col_todo',
          title: 'Beacon Task',
          description: 'Ship instant local search',
          priority: 'high',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: 'e3',
          tags: ['project', 'work/q4'],
          subtasks: [
            {
              id: 'tsk_2',
              task_number: 2,
              ref: 'T-02',
              parent_id: 'tsk_1',
              column_id: 'col_todo',
              title: 'Beacon Subtask',
              description: '',
              priority: 'none',
              has_recurrence: false,
              position: 'a',
              created_at: '2026-12-01T00:00:00Z',
              updated_at: '2026-12-20T00:00:00Z',
              version: 1,
              etag: 'e4',
            },
          ],
        },
      },
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_note_1',
        tier: 'note_body',
        data: {
          id: 'itm_note_1',
          name: 'Beacon Guide.md',
          title: 'Beacon Guide',
          path: 'Notes/Beacon Guide.md',
          note_folder_id: 'fld_notes',
          modified_at: '2026-12-21T00:00:00Z',
          content: '# Beacon Guide\nDetailed local markdown body.',
          tags: ['project'],
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_note_1',
        tier: 'core_metadata',
        data: {
          id: 'itm_note_1',
          kind: 'file',
          name: 'Beacon Guide.md',
          path: 'Notes/Beacon Guide.md',
          hidden: false,
          starred: false,
          size_bytes: 120,
          modified_at: '2026-12-21T00:00:00Z',
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_drive_1',
        tier: 'core_metadata',
        data: {
          id: 'itm_drive_1',
          kind: 'file',
          name: 'Beacon Spec.pdf',
          path: 'Files/Reports/Beacon Spec.pdf',
          mime_type: 'application/pdf',
          hidden: false,
          starred: true,
          size_bytes: 2048,
          modified_at: '2026-12-22T00:00:00Z',
          tags: ['project'],
        },
      },
    ]);

    const res = await searchLocalCache({
      userID: USER_ID,
      query: 'beacon',
      pillars: ALL_PILLARS,
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now: () => new Date('2026-12-24T12:00:00Z'),
    });

    expect(res.mail.map((m) => m.id)).toEqual(['msg_1']);
    expect(res.mail[0]!.thread_id).toBe('thr_1');
    expect(res.mail[0]!.subject_highlight.spans).toEqual([{ start: 0, end: 6 }]);

    // Recurring calendar event collapses to nearest upcoming occurrence.
    expect(res.calendar).toHaveLength(1);
    expect(res.calendar[0]!.id).toBe('evt_1');
    expect(res.calendar[0]!.calendar).toBe('Work');
    expect(res.calendar[0]!.recurrence_id).toBe('20261226T100000Z');

    expect(res.contacts.map((c) => c.id)).toEqual(['cnt_1']);
    expect(res.contacts[0]!.address_book).toBe('Personal');

    // Includes both parent Task and Subtask with parent metadata.
    expect(res.tasks.map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
    expect(res.tasks[1]!.parent_ref).toBe('T-01');
    expect(res.tasks[1]!.parent_title).toBe('Beacon Task');

    expect(res.notes.map((n) => n.id)).toEqual(['itm_note_1']);
    // Note file is deduplicated out of Drive automatically.
    expect(res.drive.map((d) => d.id)).toEqual(['itm_drive_1']);
  });

  it('falls back to warm TanStack Query RAM cache when browser cache / IndexedDB is disabled', async () => {
    const { cache: disabledCache } = makeStore(true);
    const queryClient = new QueryClient();

    queryClient.setQueryData(['mail', USER_ID, 'conversations', '', '', 'all_inboxes'], {
      pages: [
        {
          items: [
            {
              id: 'thr_ram',
              account_id: 'acc_1',
              latest_message_id: 'msg_ram',
              subject: 'Shared device email',
              snippet: 'RAM fallback works cleanly',
              from: { name: 'Alex', address: 'alex@example.test' },
              participants: [],
              has_attachments: false,
              is_flagged: false,
              is_pinned: false,
              is_read: true,
              latest_at: '2026-12-24T00:00:00Z',
              sort_at: '2026-12-24T00:00:00Z',
              message_count: 1,
              unread_count: 0,
            },
          ],
        },
      ],
      pageParams: [undefined],
    });
    queryClient.setQueryData(
      ['tasks', USER_ID, 'list', 'board', 'UTC'],
      [
        {
          id: 'tsk_ram',
          task_number: 7,
          ref: 'T-07',
          column_id: 'col_1',
          title: 'Shared device task',
          description: '',
          priority: 'none',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-24T00:00:00Z',
          updated_at: '2026-12-24T00:00:00Z',
          version: 1,
          etag: 'e',
        },
      ],
    );
    queryClient.setQueryData(['notes', USER_ID, 'note', 'itm_ram_note'], {
      id: 'itm_ram_note',
      title: 'Shared device note',
      path: 'Notes/Shared device note.md',
      note_folder_id: 'fld_n',
      content: 'In-memory note content',
    });
    queryClient.setQueryData(
      ['drive', USER_ID, null, false, { sort: 'name', order: 'asc', show_hidden: false }],
      {
        pages: [
          {
            items: [
              {
                id: 'itm_ram_drive',
                kind: 'file',
                name: 'Shared device spec.txt',
                path: 'Files/Shared device spec.txt',
                hidden: false,
                starred: false,
                size_bytes: 42,
              },
            ],
          },
        ],
        pageParams: [undefined],
      },
    );
    queryClient.setQueryData(['contacts', USER_ID, 'card', 'cnt_ram'], {
      card: {
        id: 'cnt_ram',
        address_book_id: 'ab_1',
        display_name: 'Shared device contact',
        first_name: 'Shared',
        last_name: 'Contact',
        organization: '',
        details: [],
        etag: 'e',
      },
    });
    queryClient.setQueryData(
      ['calendar', USER_ID, 'occurrences', '2026-06-01', '2027-06-01', 'UTC'],
      {
        items: [
          {
            id: 'evt_ram',
            calendar_id: 'cal_1',
            summary: 'Shared device standup',
            start: '2026-12-25T09:00:00Z',
            end: '2026-12-25T09:30:00Z',
            recurring: false,
            editable_start: true,
            etag: 'e',
          },
        ],
      },
    );

    const res = await searchLocalCache({
      userID: USER_ID,
      query: 'shared device',
      pillars: ALL_PILLARS,
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache: disabledCache,
      now: () => new Date('2026-12-24T12:00:00Z'),
    });

    expect(res.mail.map((m) => m.id)).toEqual(['msg_ram']);
    expect(res.tasks.map((t) => t.id)).toEqual(['tsk_ram']);
    expect(res.notes.map((n) => n.id)).toEqual(['itm_ram_note']);
    expect(res.drive.map((d) => d.id)).toEqual(['itm_ram_drive']);
    expect(res.contacts.map((c) => c.id)).toEqual(['cnt_ram']);
    expect(res.calendar.map((e) => e.id)).toEqual(['evt_ram']);
  });

  it('enforces Task ref pinning, bare-number scoping, and typed operator filters without false positives', async () => {
    const { store, cache } = makeStore();
    await store.open();
    const queryClient = new QueryClient();

    await store.putRecords([
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_1',
        tier: 'core_metadata',
        data: {
          id: 'tsk_1',
          task_number: 1,
          ref: 'T-01',
          column_id: 'col_1',
          title: 'Plan winter retreat',
          description: '',
          priority: 'high',
          due_date: '2026-12-24',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: 'e1',
          tags: ['project', 'work/q4'],
        },
      },
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_3',
        tier: 'core_metadata',
        data: {
          id: 'tsk_3',
          task_number: 3,
          ref: 'T-03',
          column_id: 'col_1',
          title: 'Buy 1 lantern',
          description: '',
          priority: 'low',
          has_recurrence: false,
          position: 'b',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: 'e2',
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_pdf',
        tier: 'core_metadata',
        data: {
          id: 'itm_pdf',
          kind: 'file',
          name: 'Manual.pdf',
          path: 'Files/Manual.pdf',
          mime_type: 'application/pdf',
          hidden: false,
          starred: false,
          size_bytes: 100,
          tags: ['project'],
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_hidden',
        tier: 'core_metadata',
        data: {
          id: 'itm_hidden',
          kind: 'file',
          name: '.env',
          path: 'Files/.env',
          hidden: true,
          starred: false,
          size_bytes: 20,
        },
      },
    ]);

    const now = () => new Date('2026-12-24T12:00:00Z');

    // Unscoped bare `1` matches text ("Buy 1 lantern"), NOT T-01 by task_number.
    const unscopedOne = await searchLocalCache({
      userID: USER_ID,
      query: '1',
      pillars: ALL_PILLARS,
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(unscopedOne.tasks.map((t) => t.id)).toEqual(['tsk_3']);

    // Scoped `tasks:1` pins T-01 at index 0.
    const scopedOne = await searchLocalCache({
      userID: USER_ID,
      query: '1',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(scopedOne.tasks[0]!.id).toBe('tsk_1');
    expect(scopedOne.tasks[0]!.pinned).toBe(true);

    // Explicit `t-001` unscoped pins T-01.
    const explicitRef = await searchLocalCache({
      userID: USER_ID,
      query: 't-001',
      pillars: ALL_PILLARS,
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(explicitRef.tasks.map((t) => ({ id: t.id, pinned: t.pinned }))).toEqual([
      { id: 'tsk_1', pinned: true },
    ]);

    // Hierarchical tag + operator filtering (`#work` matches `work/q4`; `type:pdf` matches Manual.pdf).
    const byTag = await searchLocalCache({
      userID: USER_ID,
      query: '#work',
      pillars: ['tasks', 'drive', 'notes'],
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(byTag.tasks.map((t) => t.id)).toEqual(['tsk_1']);
    expect(byTag.drive).toEqual([]);

    const byType = await searchLocalCache({
      userID: USER_ID,
      query: 'type:pdf',
      pillars: ['drive'],
      scopedPillar: 'drive',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(byType.drive.map((d) => d.id)).toEqual(['itm_pdf']);

    // Hidden files excluded unless include:hidden / is:hidden.
    const hiddenExcluded = await searchLocalCache({
      userID: USER_ID,
      query: 'env',
      pillars: ['drive'],
      scopedPillar: 'drive',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(hiddenExcluded.drive).toEqual([]);

    const hiddenIncluded = await searchLocalCache({
      userID: USER_ID,
      query: 'is:hidden env',
      pillars: ['drive'],
      scopedPillar: 'drive',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
      now,
    });
    expect(hiddenIncluded.drive.map((d) => d.id)).toEqual(['itm_hidden']);
  });

  it('prefers fresher QueryClient RAM edits over stale IDB records across Tasks, Drive, and Contacts', async () => {
    clearLocalSearchSessionCache();
    const { store, cache } = makeStore();
    await store.open();
    const queryClient = new QueryClient();

    await store.putRecords([
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_edit',
        tier: 'core_metadata',
        data: {
          id: 'tsk_edit',
          task_number: 5,
          ref: 'T-05',
          column_id: 'col_1',
          title: 'Paint fence',
          description: '',
          priority: 'none',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: 'e1',
        },
        searchText: 'Paint fence',
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_edit',
        tier: 'core_metadata',
        data: {
          id: 'itm_edit',
          kind: 'file',
          name: 'OldName.pdf',
          path: 'Files/OldName.pdf',
          hidden: false,
          starred: false,
          size_bytes: 100,
        },
        searchText: 'OldName.pdf',
      },
      {
        app: 'contacts',
        entityType: 'contact',
        id: 'cnt_edit',
        tier: 'core_metadata',
        data: {
          id: 'cnt_edit',
          address_book_id: 'ab_1',
          display_name: 'Old Contact',
          first_name: 'Old',
          last_name: 'Contact',
          organization: '',
          etag: 'c1',
        },
        searchText: 'Old Contact',
      },
    ]);

    // User edits all three items in-session -> TanStack Query holds the fresh copies.
    queryClient.setQueryData(
      ['tasks', USER_ID, 'list', 'board', 'UTC'],
      [
        {
          id: 'tsk_edit',
          task_number: 5,
          ref: 'T-05',
          column_id: 'col_1',
          title: 'Paint gate',
          description: '',
          priority: 'none',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-24T12:00:00Z',
          version: 2,
          etag: 'e2',
        },
      ],
    );
    queryClient.setQueryData(
      ['drive', USER_ID, null, false, { sort: 'name', order: 'asc', show_hidden: false }],
      {
        pages: [
          {
            items: [
              {
                id: 'itm_edit',
                kind: 'file',
                name: 'RenamedGate.pdf',
                path: 'Files/RenamedGate.pdf',
                hidden: false,
                starred: false,
                size_bytes: 100,
              },
            ],
          },
        ],
        pageParams: [undefined],
      },
    );
    queryClient.setQueryData(
      ['contacts', USER_ID, 'list', 'ab_1', 'window', 'first', '', '', 'after'],
      {
        pages: [
          {
            items: [
              {
                id: 'cnt_edit',
                address_book_id: 'ab_1',
                display_name: 'Gate Keeper',
                first_name: 'Gate',
                last_name: 'Keeper',
                organization: '',
                etag: 'c2',
              },
            ],
          },
        ],
        pageParams: [undefined],
      },
    );

    const newMatch = await searchLocalCache({
      userID: USER_ID,
      query: 'gate',
      pillars: ['tasks', 'drive', 'contacts'],
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(newMatch.tasks.map((t) => t.title)).toEqual(['Paint gate']);
    expect(newMatch.drive.map((d) => d.name)).toEqual(['RenamedGate.pdf']);
    expect(newMatch.contacts.map((c) => c.name_highlight.text)).toEqual(['Gate Keeper']);

    const staleMatch = await searchLocalCache({
      userID: USER_ID,
      query: 'fence',
      pillars: ['tasks'],
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(staleMatch.tasks).toEqual([]);
  });

  it('excludes Trash/Spam Mail from ordinary queries, matches from: strictly on sender, and handles length-changing Unicode case folding', async () => {
    clearLocalSearchSessionCache();
    const highlighted = buildHighlightedText('İstanbul Beacon', ['beacon']);
    // 'İ' is 1 code point in the original string (index 0), so 'Beacon' starts at code point 9.
    expect(highlighted.spans).toEqual([{ start: 9, end: 15 }]);

    const { store, cache } = makeStore();
    await store.open();
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      ['mail', USER_ID, 'folders'],
      [
        { id: 'fld_inbox', display_name: 'Inbox', role: 'inbox' },
        { id: 'fld_trash', display_name: 'Trash', role: 'trash' },
      ],
    );
    queryClient.setQueryData(['mail', USER_ID, 'conversations', '', 'fld_trash', ''], {
      pages: [
        {
          items: [
            {
              id: 'thr_trash',
              account_id: 'acc_1',
              latest_message_id: 'msg_trash',
              subject: 'Trashed invoice',
              snippet: 'Should not appear in ordinary search',
              from: { name: 'Billing', address: 'billing@example.test' },
              participants: [{ name: 'Billing', address: 'billing@example.test' }],
              has_attachments: false,
              is_flagged: false,
              is_pinned: false,
              is_read: true,
              latest_at: '2026-12-20T00:00:00Z',
              sort_at: '2026-12-20T00:00:00Z',
              message_count: 1,
              unread_count: 0,
            },
          ],
        },
      ],
      pageParams: [undefined],
    });
    queryClient.setQueryData(['mail', USER_ID, 'conversations', '', 'fld_inbox', ''], {
      pages: [
        {
          items: [
            {
              id: 'thr_inbox',
              account_id: 'acc_1',
              latest_message_id: 'msg_inbox',
              subject: 'Active invoice',
              snippet: 'Thread with Ann and Bob',
              from: { name: 'Ann', address: 'ann@example.test' },
              participants: [
                { name: 'Ann', address: 'ann@example.test' },
                { name: 'Bob', address: 'bob@example.test' },
              ],
              has_attachments: false,
              is_flagged: false,
              is_pinned: false,
              is_read: false,
              latest_at: '2026-12-21T00:00:00Z',
              sort_at: '2026-12-21T00:00:00Z',
              message_count: 2,
              unread_count: 1,
            },
          ],
        },
      ],
      pageParams: [undefined],
    });

    // Ordinary search excludes Trash mail.
    const ordinary = await searchLocalCache({
      userID: USER_ID,
      query: 'invoice',
      pillars: ['mail'],
      scopedPillar: 'mail',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(ordinary.mail.map((m) => m.id)).toEqual(['msg_inbox']);

    // `in:trash` finds Trash mail.
    const inTrash = await searchLocalCache({
      userID: USER_ID,
      query: 'in:trash invoice',
      pillars: ['mail'],
      scopedPillar: 'mail',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(inTrash.mail.map((m) => m.id)).toEqual(['msg_trash']);

    // `from:bob` must NOT match a message whose sender is Ann (even if Bob is a thread participant).
    const fromBob = await searchLocalCache({
      userID: USER_ID,
      query: 'from:bob invoice',
      pillars: ['mail'],
      scopedPillar: 'mail',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(fromBob.mail).toEqual([]);

    // `-from:bob` must KEEP the message from Ann.
    const notFromBob = await searchLocalCache({
      userID: USER_ID,
      query: '-from:bob invoice',
      pillars: ['mail'],
      scopedPillar: 'mail',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(notFromBob.mail.map((m) => m.id)).toEqual(['msg_inbox']);
  });

  it('ranks and highlights top hits cleanly across large caches exceeding the RAM mirror cap', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: USER_ID,
      indexedDB: idb.factory,
      maxBytes: 250 * 1024 * 1024,
      ramMirrorMaxBytes: 256 * 1024,
      estimateStorage: async () => ({ quota: 10 * 1024 * 1024 * 1024 }),
    });
    const queryClient = new QueryClient();

    const records = Array.from({ length: 3000 }, (_, i) => ({
      app: 'mail' as const,
      entityType: 'mail_message',
      id: `msg_${String(i).padStart(4, '0')}`,
      tier: 'core_metadata' as const,
      data: {
        id: `msg_${String(i).padStart(4, '0')}`,
        thread_id: `thr_${i}`,
        account_id: 'acc_1',
        folder_id: 'fld_inbox',
        subject: i === 2999 ? 'Quarterly' : `Update on quarterly review ${i}`,
        snippet: `Detailed quarterly notes for batch ${i}`,
        received_at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
        is_read: true,
        is_flagged: false,
        is_pinned: false,
        is_draft: false,
        has_attachments: false,
        has_html: false,
        size_bytes: 1024,
        etag: `"e${i}"`,
        uid: i,
      },
      byteSize: 1024,
    }));
    expect(await store.putRecords(records)).toBe(true);

    const res = await searchLocalCache({
      userID: USER_ID,
      query: 'quarterly',
      pillars: ['mail'],
      scopedPillar: 'mail',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache: createSearchCacheFromStore(store),
    });
    expect(res.mail).toHaveLength(5);
    expect(res.mail[0]?.id).toBe('msg_2999');
    expect(res.mail[0]?.subject_highlight.spans).toEqual([{ start: 0, end: 9 }]);
    expect(res.mail[0]?.excerpt?.spans?.length).toBeGreaterThan(0);
  });

  it('memoizes per-keystroke IndexedDB reads via getRevision(), invalidates on revision changes or clear, and clears stale data when cache disables', async () => {
    const queryClient = new QueryClient();
    const initialToken = Symbol('session-1');
    let revision: CacheRevision | null = {
      sessionToken: initialToken,
      generation: 1,
      syncSeq: 10n,
      entryCount: 1,
      totalBytes: 256,
    };
    let taskTitle = 'Beacon Alpha';

    const makeTaskRecord = (title: string): CacheRecord => ({
      key: 'tasks:task:tsk_memo',
      app: 'tasks',
      entityType: 'task',
      id: 'tsk_memo',
      tier: 'core_metadata',
      byteSize: 256,
      updatedAt: 1,
      lastAccessedAt: 1,
      data: {
        id: 'tsk_memo',
        task_number: 1,
        ref: 'T-01',
        column_id: 'col_1',
        title,
        description: '',
        priority: 'none',
        has_recurrence: false,
        position: 'a',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
        version: 1,
        etag: 'e1',
      },
    });

    const getRevision = vi.fn(async () => revision);
    const listRecords = vi.fn(async (app: string, entityType?: string) => {
      if (app === 'tasks' && entityType === 'task') return [makeTaskRecord(taskTitle)];
      return [];
    });
    const listSnapshots = vi.fn(async () => []);
    const cache: LocalSearchCache = {
      getRevision,
      listRecords: listRecords as LocalSearchCache['listRecords'],
      listSnapshots,
    };

    // Repeated keystrokes with unchanged revision hit listRecords only once per (app, type).
    const r1 = await searchLocalCache({
      userID: USER_ID,
      query: 'bea',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    const r2 = await searchLocalCache({
      userID: USER_ID,
      query: 'beacon',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(r1.tasks.map((t) => t.title)).toEqual(['Beacon Alpha']);
    expect(r2.tasks.map((t) => t.title)).toEqual(['Beacon Alpha']);
    expect(getRevision).toHaveBeenCalledTimes(2);
    expect(listRecords).toHaveBeenCalledTimes(2); // tasks:task + tasks:column once each

    // Advancing syncSeq invalidates memoized entries and observes updated record.
    taskTitle = 'Beacon Beta';
    revision = { ...revision, syncSeq: 11n };
    const r3 = await searchLocalCache({
      userID: USER_ID,
      query: 'beta',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(r3.tasks.map((t) => t.title)).toEqual(['Beacon Beta']);
    expect(listRecords).toHaveBeenCalledTimes(4);

    // Changing totalBytes, entryCount, generation, and sessionToken each invalidate the memo.
    taskTitle = 'Beacon Gamma';
    revision = { ...revision, totalBytes: 300 };
    expect(
      (
        await searchLocalCache({
          userID: USER_ID,
          query: 'gamma',
          pillars: ['tasks'],
          scopedPillar: 'tasks',
          limit: 5,
          timezone: 'UTC',
          queryClient,
          cache,
        })
      ).tasks.map((t) => t.title),
    ).toEqual(['Beacon Gamma']);
    expect(listRecords).toHaveBeenCalledTimes(6);

    taskTitle = 'Beacon EntryCount';
    revision = { ...revision, entryCount: 2 };
    expect(
      (
        await searchLocalCache({
          userID: USER_ID,
          query: 'entrycount',
          pillars: ['tasks'],
          scopedPillar: 'tasks',
          limit: 5,
          timezone: 'UTC',
          queryClient,
          cache,
        })
      ).tasks.map((t) => t.title),
    ).toEqual(['Beacon EntryCount']);
    expect(listRecords).toHaveBeenCalledTimes(8);

    taskTitle = 'Beacon Generation';
    revision = { ...revision, generation: 2 };
    expect(
      (
        await searchLocalCache({
          userID: USER_ID,
          query: 'generation',
          pillars: ['tasks'],
          scopedPillar: 'tasks',
          limit: 5,
          timezone: 'UTC',
          queryClient,
          cache,
        })
      ).tasks.map((t) => t.title),
    ).toEqual(['Beacon Generation']);
    expect(listRecords).toHaveBeenCalledTimes(10);

    taskTitle = 'Beacon Delta';
    revision = { ...revision, sessionToken: Symbol('session-2') };
    expect(
      (
        await searchLocalCache({
          userID: USER_ID,
          query: 'delta',
          pillars: ['tasks'],
          scopedPillar: 'tasks',
          limit: 5,
          timezone: 'UTC',
          queryClient,
          cache,
        })
      ).tasks.map((t) => t.title),
    ).toEqual(['Beacon Delta']);
    expect(listRecords).toHaveBeenCalledTimes(12);

    // Explicit clearLocalSearchSessionCache() forces a fresh read even with same revision.
    clearLocalSearchSessionCache();
    await searchLocalCache({
      userID: USER_ID,
      query: 'delta',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(listRecords).toHaveBeenCalledTimes(14);

    // Returning null from getRevision() (disabled/wiped cache) skips IDB reads and clears memoized state.
    const savedRevision = revision;
    revision = null;
    const rDisabled = await searchLocalCache({
      userID: USER_ID,
      query: 'delta',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(rDisabled.tasks).toEqual([]);
    expect(listRecords).toHaveBeenCalledTimes(14);

    // If cache later returns the same revision shape again, it re-reads instead of serving pre-disable cache.
    taskTitle = 'Beacon Epsilon';
    revision = savedRevision;
    const rReenabled = await searchLocalCache({
      userID: USER_ID,
      query: 'epsilon',
      pillars: ['tasks'],
      scopedPillar: 'tasks',
      limit: 5,
      timezone: 'UTC',
      queryClient,
      cache,
    });
    expect(rReenabled.tasks.map((t) => t.title)).toEqual(['Beacon Epsilon']);
    expect(listRecords).toHaveBeenCalledTimes(16);
  });

  it('defaults to the active workspaceSessionHost session cache for the matching userID when cache is omitted', async () => {
    const bound = bindProductionSessionForTest({ userID: USER_ID });
    try {
      await bound.store.open();
      await bound.store.putRecords([
        {
          app: 'tasks',
          entityType: 'task',
          id: 'tsk_host_default',
          tier: 'core_metadata',
          data: {
            id: 'tsk_host_default',
            task_number: 42,
            ref: 'T-42',
            column_id: 'col_1',
            title: 'Session Host Task',
            description: '',
            priority: 'medium',
            has_recurrence: false,
            position: 'a',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z',
            version: 1,
            etag: 'e42',
          },
        },
      ]);

      const getRevisionSpy = vi.spyOn(bound.session.cache, 'getRevision');
      const matching = await searchLocalCache({
        userID: USER_ID,
        query: 'session host',
        pillars: ['tasks'],
        scopedPillar: 'tasks',
        limit: 5,
        timezone: 'UTC',
        queryClient: bound.queryClient,
      });
      expect(matching.tasks.map((t) => t.id)).toEqual(['tsk_host_default']);
      expect(getRevisionSpy).toHaveBeenCalledTimes(1);

      // Searching for a different userID must never read the active user's session cache.
      const otherUser = await searchLocalCache({
        userID: 'usr_other_account',
        query: 'session host',
        pillars: ['tasks'],
        scopedPillar: 'tasks',
        limit: 5,
        timezone: 'UTC',
        queryClient: new QueryClient(),
      });
      expect(otherUser.tasks).toEqual([]);
      expect(getRevisionSpy).toHaveBeenCalledTimes(1);
    } finally {
      bound.cleanup();
    }
  });
});
