/** @jest-environment node */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, listRecentSearches } from '../../storage/recent-activity';
import {
  upsertCalendarSearchItems,
  upsertContactSearchItems,
  upsertDriveSearchItems,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  upsertTaskSearchItems,
} from '../../storage/search-index';
import { buildFts5MatchQuery, createOfflineSearchStore, type OfflineSearchStore } from './index';

describe('OfflineSearchStore (stores.search)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-offline-search-store-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function openTestCache(
    filename = 'cache.db',
  ): Promise<{ readonly cache: CacheStore; readonly searchStore: OfflineSearchStore }> {
    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({
      dbPath: path.join(tempDir, filename),
      driver,
    });
    const searchStore = createOfflineSearchStore({ cache });
    return { cache, searchStore };
  }

  describe('read-only surface invariants', () => {
    it('exposes only the documented read-only search methods and freezes the store instance', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        const keys = Object.keys(searchStore).sort();

        expect(keys).toEqual([
          'buildFts5MatchQuery',
          'listCachedCalendars',
          'searchCalendar',
          'searchContacts',
          'searchDrive',
          'searchMail',
          'searchNotes',
          'searchTasks',
          'searchUnified',
        ]);
        expect(Object.isFrozen(searchStore)).toBe(true);
        expect(
          keys.some((key) =>
            /upsert|write|insert|update|delete|evict|clear|reconcile|record|remove|ingest/i.test(
              key,
            ),
          ),
        ).toBe(false);
        expect(searchStore.buildFts5MatchQuery).toBe(buildFts5MatchQuery);
      } finally {
        await cache.close();
      }
    });

    it('never writes to recent_searches or recent_opened_items when executing queries', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertMailSearchItems(cache, [
          {
            messageId: 'msg_1',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Solstice planning',
            senderName: 'Ada',
            senderAddress: 'ada@example.test',
            date: '2026-12-19T10:00:00.000Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        const unified = await searchStore.searchUnified('solstice');
        expect(unified.mail.map((h) => h.messageId)).toEqual(['msg_1']);
        await searchStore.searchMail('solstice');
        await searchStore.listCachedCalendars();

        expect(await listRecentSearches(cache)).toEqual([]);
        expect(await listRecentOpenedItems(cache)).toEqual([]);
      } finally {
        await cache.close();
      }
    });

    it('isolates independent store instances bound to separate scoped cache.db files', async () => {
      const workspaceA = await openTestCache('cache-a.db');
      const workspaceB = await openTestCache('cache-b.db');

      try {
        await upsertMailSearchItems(workspaceA.cache, [
          {
            messageId: 'msg_a',
            threadId: 'thr_a',
            accountId: 'acc_a',
            folderId: 'fld_inbox',
            subject: 'Aurora telemetry',
            senderName: 'Alice',
            senderAddress: 'alice@a.example',
            date: '2026-12-19T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
        ]);
        await upsertMailSearchItems(workspaceB.cache, [
          {
            messageId: 'msg_b',
            threadId: 'thr_b',
            accountId: 'acc_b',
            folderId: 'fld_inbox',
            subject: 'Aurora invoice',
            senderName: 'Bob',
            senderAddress: 'bob@b.example',
            date: '2026-12-19T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        expect((await workspaceA.searchStore.searchMail('aurora')).map((h) => h.messageId)).toEqual(
          ['msg_a'],
        );
        expect((await workspaceB.searchStore.searchMail('aurora')).map((h) => h.messageId)).toEqual(
          ['msg_b'],
        );
      } finally {
        await workspaceA.cache.close();
        await workspaceB.cache.close();
      }
    });
  });

  describe('buildFts5MatchQuery', () => {
    it('returns null for empty, whitespace-only, or punctuation-only input', () => {
      expect(buildFts5MatchQuery('')).toBeNull();
      expect(buildFts5MatchQuery('    \t\n  ')).toBeNull();
      expect(buildFts5MatchQuery('   --- !!! () : ^ * ""   ')).toBeNull();
    });

    it('double-quotes every alphanumeric Unicode token with prefix matching and neutralizes FTS5 operators', () => {
      expect(buildFts5MatchQuery('hello world')).toBe('"hello"* "world"*');
      expect(buildFts5MatchQuery('NOT (OR) "café"* : ^ NEAR/3')).toBe(
        '"NOT"* "OR"* "café"* "NEAR"* "3"*',
      );
      expect(buildFts5MatchQuery('studio-nord.example')).toBe('"studio"* "nord"* "example"*');
      expect(buildFts5MatchQuery('Budget budget BUDGET plan')).toBe('"Budget"* "plan"*');
      expect(buildFts5MatchQuery('résumé naïve')).toBe('"résumé"* "naïve"*');
    });

    it('caps token count at 16 unique tokens', () => {
      const twentyTokens = Array.from({ length: 20 }, (_, i) => `tok${i + 1}`).join(' ');
      const result = buildFts5MatchQuery(twentyTokens);
      expect(result).not.toBeNull();
      expect(result!.split(' ')).toHaveLength(16);
      expect(result).toContain('"tok1"*');
      expect(result).toContain('"tok16"*');
      expect(result).not.toContain('"tok17"*');
    });
  });

  describe('searchMail', () => {
    it('supports diacritic-folded queries, prefix matching, all filter predicates, and operator-safe queries', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertMailSearchItems(cache, [
          {
            messageId: 'msg_cafe',
            threadId: 'thr_cafe',
            accountId: 'acc_work',
            folderId: 'fld_inbox',
            subject: 'Café résumé review — Q4',
            senderName: 'Renée Müller',
            senderAddress: 'renee.muller@studio-nord.example',
            snippet: 'Attached are the latest notes.',
            date: '2026-12-19T12:00:00.000Z',
            isRead: false,
            isStarred: true,
            hasAttachments: true,
          },
          {
            messageId: 'msg_invoice',
            threadId: 'thr_invoice',
            accountId: 'acc_personal',
            folderId: 'fld_archive',
            subject: 'Invoice #8841 — Studio Nord',
            senderName: 'Billing Desk',
            senderAddress: 'billing@studio-nord.example',
            snippet: 'Payment due next Friday.',
            date: '2026-12-18T09:30:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        // Diacritic folding & prefix matching
        expect((await searchStore.searchMail('cafe resu')).map((h) => h.messageId)).toEqual([
          'msg_cafe',
        ]);
        expect((await searchStore.searchMail('renee mul')).map((h) => h.messageId)).toEqual([
          'msg_cafe',
        ]);

        // Filter predicates
        expect(
          (await searchStore.searchMail('studio-nord', { unreadOnly: true })).map(
            (h) => h.messageId,
          ),
        ).toEqual(['msg_cafe']);
        expect(
          (await searchStore.searchMail('studio-nord', { starredOnly: true })).map(
            (h) => h.messageId,
          ),
        ).toEqual(['msg_cafe']);
        expect(
          (await searchStore.searchMail('studio-nord', { hasAttachmentsOnly: true })).map(
            (h) => h.messageId,
          ),
        ).toEqual(['msg_cafe']);
        expect(
          (await searchStore.searchMail('studio-nord', { accountId: 'acc_personal' })).map(
            (h) => h.messageId,
          ),
        ).toEqual(['msg_invoice']);
        expect(
          (await searchStore.searchMail('studio-nord', { folderId: 'fld_archive' })).map(
            (h) => h.messageId,
          ),
        ).toEqual(['msg_invoice']);

        // Filter-only search with empty text
        expect(
          (await searchStore.searchMail('', { unreadOnly: true })).map((h) => h.messageId),
        ).toEqual(['msg_cafe']);

        // Limit & empty / operator-laden queries
        expect(await searchStore.searchMail('studio-nord', { limit: 1 })).toHaveLength(1);
        expect(await searchStore.searchMail('')).toEqual([]);
        expect(await searchStore.searchMail('NOT (OR) "café"* : ^')).toEqual([]);
      } finally {
        await cache.close();
      }
    });
  });

  describe('searchContacts', () => {
    it('supports diacritic-folded names, organization, email/local phone matching, and book/group filters', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertContactSearchItems(cache, [
          {
            contactId: 'cnt_jose',
            addressBookId: 'ab_work',
            groupIds: ['grp_design', 'grp_eu'],
            displayName: 'José Álvarez',
            firstName: 'José',
            lastName: 'Álvarez',
            organization: 'Fjord & Co.',
            emails: ['jose@fjord.example', 'jalvarez@alt-mail.example'],
            phones: ['+1 (415) 555-0192'],
          },
          {
            contactId: 'cnt_lin',
            addressBookId: 'ab_personal',
            groupIds: ['grp_family'],
            displayName: 'Lin Chen',
            firstName: 'Lin',
            lastName: 'Chen',
            organization: 'Fjord Research',
            emails: ['lin@example.test'],
            phones: ['+1 (206) 555-0144'],
          },
        ]);

        expect((await searchStore.searchContacts('jose alv')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);
        expect((await searchStore.searchContacts('4155550192')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);
        expect(
          (await searchStore.searchContacts('fjord', { addressBookId: 'ab_personal' })).map(
            (h) => h.contactId,
          ),
        ).toEqual(['cnt_lin']);
        expect(
          (await searchStore.searchContacts('fjord', { groupId: 'grp_design' })).map(
            (h) => h.contactId,
          ),
        ).toEqual(['cnt_jose']);
        expect(await searchStore.searchContacts('   ---   ')).toEqual([]);
      } finally {
        await cache.close();
      }
    });
  });

  describe('searchCalendar and listCachedCalendars', () => {
    it('supports diacritic-folded queries, calendarId, date-range recurrence expansion, and excluded dates', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertCalendarSearchItems(cache, [
          {
            eventId: 'evt_standup',
            calendarId: 'cal_work',
            calendarName: 'Work',
            summary: 'Zürich Weekly Standup',
            location: 'Room B',
            description: 'Weekly engineering sync',
            attendees: ['ada@example.test'],
            start: '2026-12-07T09:00:00Z',
            end: '2026-12-07T09:30:00Z',
            wallStart: '2026-12-07T09:00:00',
            wallEnd: '2026-12-07T09:30:00',
            timezone: 'UTC',
            recurring: true,
            recurrence: { frequency: 'weekly', interval: 1 },
            excludedDates: ['2026-12-14'],
          },
          {
            eventId: 'evt_dentist',
            calendarId: 'cal_personal',
            calendarName: 'Personal',
            summary: 'Dentist Visit',
            location: 'Downtown Clinic',
            start: '2026-12-20T15:00:00Z',
            end: '2026-12-20T16:00:00Z',
            timezone: 'UTC',
          },
        ]);

        // Diacritic-folded text match
        expect((await searchStore.searchCalendar('zurich stan')).map((h) => h.eventId)).toEqual([
          'evt_standup',
        ]);

        // Recurring expansion skips excluded date 2026-12-14
        expect(
          await searchStore.searchCalendar('standup', {
            start: '2026-12-14',
            end: '2026-12-15',
            timezone: 'UTC',
          }),
        ).toEqual([]);

        // Recurring expansion finds 2026-12-21 occurrence
        const expanded = await searchStore.searchCalendar('standup', {
          start: '2026-12-21',
          end: '2026-12-22',
          timezone: 'UTC',
        });
        expect(expanded).toHaveLength(1);
        expect(expanded[0]?.eventId).toBe('evt_standup');
        expect(expanded[0]?.start).toBe('2026-12-21T09:00:00Z');

        // Filter-only calendarId lookup
        expect(
          (await searchStore.searchCalendar('', { calendarId: 'cal_personal' })).map(
            (h) => h.eventId,
          ),
        ).toEqual(['evt_dentist']);

        // Empty range and unfiltered empty query
        expect(
          await searchStore.searchCalendar('standup', {
            start: '2026-12-22',
            end: '2026-12-21',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(await searchStore.searchCalendar('')).toEqual([]);
      } finally {
        await cache.close();
      }
    });

    it('lists distinct cached calendars with CalendarResource shape, deduping blank/renamed rows and sorting deterministically', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        expect(await searchStore.listCachedCalendars()).toEqual([]);

        // Older event on cal_work with old name
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_old',
              calendarId: 'cal_work',
              calendarName: 'Old Work',
              summary: 'Older meeting',
              start: '2026-12-10T09:00:00Z',
            },
            {
              eventId: 'evt_personal_1',
              calendarId: 'cal_personal',
              calendarName: 'Personal',
              summary: 'Lunch',
              start: '2026-12-11T12:00:00Z',
            },
            {
              eventId: 'evt_unnamed',
              calendarId: 'cal_alpha_only_id',
              calendarName: '',
              summary: 'No calendar name cached',
              start: '2026-12-12T12:00:00Z',
            },
            {
              eventId: 'evt_blank_cal_id',
              calendarId: '',
              calendarName: 'Should Be Ignored',
              summary: 'Orphan',
              start: '2026-12-12T13:00:00Z',
            },
          ],
          { now: '2026-12-10T00:00:00.000Z' },
        );

        // Newer event on cal_work with updated name, plus an even newer event with blank calendarName
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_renamed',
              calendarId: 'cal_work',
              calendarName: 'Work',
              summary: 'Renamed calendar meeting',
              start: '2026-12-15T09:00:00Z',
            },
          ],
          { now: '2026-12-15T00:00:00.000Z' },
        );
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_blank_name',
              calendarId: 'cal_work',
              calendarName: '',
              summary: 'Partial occurrence without calendar name',
              start: '2026-12-16T09:00:00Z',
            },
          ],
          { now: '2026-12-16T00:00:00.000Z' },
        );

        const calendars = await searchStore.listCachedCalendars();
        expect(calendars).toEqual([
          {
            id: 'cal_alpha_only_id',
            name: 'cal_alpha_only_id',
            slug: 'cal_alpha_only_id',
            color: '',
            dav_exposed: false,
            hidden: false,
            order: 0,
            read_only: false,
            etag: '',
          },
          {
            id: 'cal_personal',
            name: 'Personal',
            slug: 'cal_personal',
            color: '',
            dav_exposed: false,
            hidden: false,
            order: 1,
            read_only: false,
            etag: '',
          },
          {
            id: 'cal_work',
            name: 'Work',
            slug: 'cal_work',
            color: '',
            dav_exposed: false,
            hidden: false,
            order: 2,
            read_only: false,
            etag: '',
          },
        ]);
      } finally {
        await cache.close();
      }
    });
  });

  describe('searchTasks', () => {
    it('supports diacritic folding, explicit T-ref scoping, lifecycle scopes (active/archive/trash), and all filter predicates', async () => {
      const { cache, searchStore } = await openTestCache();
      const today = '2026-12-20';

      try {
        await upsertTaskSearchItems(cache, [
          {
            taskId: 'tsk_today',
            taskNumber: 7,
            ref: 'T-07',
            columnId: 'col_todo',
            columnName: 'To Do',
            columnRole: 'default',
            title: 'Café release checklist',
            description: 'Verify build artifacts',
            priority: 'high',
            dueDate: today,
            hasRecurrence: true,
            isBlocked: true,
            tags: ['work/mobile', 'release'],
            waitingOn: ['QA sign-off'],
            updatedAt: '2026-12-20T08:00:00.000Z',
          },
          {
            taskId: 'tsk_overdue',
            taskNumber: 12,
            ref: 'T-12',
            columnId: 'col_doing',
            columnName: 'Doing',
            title: 'Renew domain certificate',
            priority: 'medium',
            dueDate: '2026-12-18',
            tags: ['work', 'ops'],
            updatedAt: '2026-12-18T08:00:00.000Z',
          },
          {
            taskId: 'tsk_done',
            taskNumber: 19,
            ref: 'T-19',
            columnId: 'col_done',
            columnName: 'Done',
            columnRole: 'done',
            title: 'Ship beta notes',
            priority: 'low',
            dueDate: '2026-12-17',
            completedAt: '2026-12-17T18:00:00.000Z',
            tags: ['workshop'],
            updatedAt: '2026-12-17T18:00:00.000Z',
          },
          {
            taskId: 'tsk_archived',
            taskNumber: 21,
            ref: 'T-21',
            columnId: 'col_done',
            title: 'Café archived retrospective',
            priority: 'none',
            archivedAt: '2026-12-15T10:00:00.000Z',
            updatedAt: '2026-12-15T10:00:00.000Z',
          },
          {
            taskId: 'tsk_trashed',
            taskNumber: 22,
            ref: 'T-22',
            columnId: 'col_todo',
            title: 'Café trashed draft',
            priority: 'none',
            deletedAt: '2026-12-16T10:00:00.000Z',
            updatedAt: '2026-12-16T10:00:00.000Z',
          },
        ]);

        // Diacritic folding + default scope excludes archived & trashed tasks
        expect((await searchStore.searchTasks('cafe', { today })).map((h) => h.taskId)).toEqual([
          'tsk_today',
        ]);

        // Explicit T-ref search (padded & unpadded, case-insensitive) vs bare digits not matching ref
        expect((await searchStore.searchTasks('t-7', { today })).map((h) => h.taskId)).toEqual([
          'tsk_today',
        ]);
        expect((await searchStore.searchTasks('T-07', { today })).map((h) => h.taskId)).toEqual([
          'tsk_today',
        ]);
        expect(await searchStore.searchTasks('7', { today })).toEqual([]);

        // Lifecycle scopes
        expect(
          (await searchStore.searchTasks('cafe', { today, inArchive: true })).map((h) => h.taskId),
        ).toEqual(['tsk_archived']);
        expect(
          (await searchStore.searchTasks('cafe', { today, inTrash: true })).map((h) => h.taskId),
        ).toEqual(['tsk_trashed']);
        expect(
          (await searchStore.searchTasks('cafe', { today, inArchive: true, inTrash: true }))
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_archived', 'tsk_trashed']);

        // Date / status / metadata predicates
        expect(
          (await searchStore.searchTasks('', { today, dueToday: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, overdue: true })).map((h) => h.taskId),
        ).toEqual(['tsk_overdue']);
        expect(
          (await searchStore.searchTasks('', { today, highPriority: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, priority: 'medium' })).map((h) => h.taskId),
        ).toEqual(['tsk_overdue']);
        expect(
          (await searchStore.searchTasks('', { today, openOnly: true }))
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_overdue', 'tsk_today']);
        const doneHits = await searchStore.searchTasks('', { today, doneOnly: true });
        expect(doneHits.map((h) => h.taskId)).toEqual(['tsk_done']);
        expect(doneHits[0]?.isDone).toBe(true);
        expect(
          (await searchStore.searchTasks('', { today, blockedOnly: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, recurringOnly: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, columnId: 'col_doing' })).map(
            (h) => h.taskId,
          ),
        ).toEqual(['tsk_overdue']);

        // Nested #tag matching: `#work` matches `work` and `work/mobile` but NOT `workshop`
        expect(
          (await searchStore.searchTasks('', { today, tag: '#work' })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_overdue', 'tsk_today']);

        // Empty query without filters returns []
        expect(await searchStore.searchTasks('', { today })).toEqual([]);
      } finally {
        await cache.close();
      }
    });
  });

  describe('searchNotes and searchDrive', () => {
    it('supports diacritic-folded Notes queries, body snippets, folder/parent/pinned/nested-tag filters', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertNotesOfflineText(cache, [
          {
            noteId: 'note_rigging',
            title: 'Rigging Checklist — Été',
            name: 'rigging.md',
            path: '/Notes/Sailing/rigging.md',
            relPath: 'Sailing/rigging.md',
            parentId: 'fld_sailing',
            noteFolderId: 'nf_main',
            inNoteFolder: true,
            pinned: true,
            tags: ['sailing/maintenance'],
            headings: [{ level: 1, text: 'Bilge & Rigging' }],
            content: 'Inspect bilge pump impeller and standing rigging tension.',
            etag: '"n1"',
            modifiedAt: '2026-12-19T10:00:00.000Z',
          },
          {
            noteId: 'note_recipes',
            title: 'Sourdough Notes',
            name: 'sourdough.md',
            path: '/Notes/Kitchen/sourdough.md',
            relPath: 'Kitchen/sourdough.md',
            parentId: 'fld_kitchen',
            noteFolderId: 'nf_other',
            inNoteFolder: true,
            pinned: false,
            tags: ['baking'],
            content: 'Hydration 78% with levain.',
            etag: '"n2"',
            modifiedAt: '2026-12-18T10:00:00.000Z',
          },
        ]);

        const noteHits = await searchStore.searchNotes('ete bilge');
        expect(noteHits.map((h) => h.noteId)).toEqual(['note_rigging']);
        expect(noteHits[0]?.snippet).toContain('bilge pump');

        expect(
          (await searchStore.searchNotes('', { tag: 'sailing', pinnedOnly: true })).map(
            (h) => h.noteId,
          ),
        ).toEqual(['note_rigging']);
        expect(
          (await searchStore.searchNotes('', { noteFolderId: 'nf_other' })).map((h) => h.noteId),
        ).toEqual(['note_recipes']);
        expect(
          (await searchStore.searchNotes('', { parentId: 'fld_kitchen' })).map((h) => h.noteId),
        ).toEqual(['note_recipes']);
        expect(await searchStore.searchNotes('')).toEqual([]);
      } finally {
        await cache.close();
      }
    });

    it('supports diacritic-folded Drive queries, hidden-file exclusion/inclusion, kind, parent, starred, extension, and nested tags', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await upsertDriveSearchItems(cache, [
          {
            itemId: 'drv_manual',
            parentId: 'drv_folder',
            kind: 'file',
            name: 'Résumé-Outboard-Manual.pdf',
            path: '/Boats/Résumé-Outboard-Manual.pdf',
            sizeBytes: 4096,
            starred: true,
            hidden: false,
            tags: ['marine/engine'],
            modifiedAt: '2026-12-19T09:00:00.000Z',
          },
          {
            itemId: 'drv_hidden',
            parentId: 'drv_folder',
            kind: 'file',
            name: '.outboard-secret.txt',
            path: '/Boats/.outboard-secret.txt',
            sizeBytes: 128,
            starred: false,
            hidden: true,
            tags: ['marine'],
            modifiedAt: '2026-12-18T09:00:00.000Z',
          },
          {
            itemId: 'drv_folder',
            parentId: null,
            kind: 'folder',
            name: 'Boats',
            path: '/Boats',
            starred: false,
            hidden: false,
            tags: ['marine'],
            modifiedAt: '2026-12-17T09:00:00.000Z',
          },
        ]);

        // Diacritic folding + hidden dotfiles excluded by default
        expect((await searchStore.searchDrive('resume outboard')).map((h) => h.itemId)).toEqual([
          'drv_manual',
        ]);
        expect((await searchStore.searchDrive('outboard')).map((h) => h.itemId)).toEqual([
          'drv_manual',
        ]);
        expect(
          (await searchStore.searchDrive('outboard', { includeHidden: true }))
            .map((h) => h.itemId)
            .sort(),
        ).toEqual(['drv_hidden', 'drv_manual']);

        // Filters: kind, parentId, starredOnly, extension, nested tag
        expect(
          (await searchStore.searchDrive('', { kind: 'folder' })).map((h) => h.itemId),
        ).toEqual(['drv_folder']);
        expect(
          (await searchStore.searchDrive('', { parentId: 'drv_folder', extension: '.PDF' })).map(
            (h) => h.itemId,
          ),
        ).toEqual(['drv_manual']);
        expect(
          (await searchStore.searchDrive('', { tag: 'marine', starredOnly: true })).map(
            (h) => h.itemId,
          ),
        ).toEqual(['drv_manual']);
        expect(await searchStore.searchDrive('')).toEqual([]);
      } finally {
        await cache.close();
      }
    });
  });

  describe('searchUnified', () => {
    it('queries all six FTS5 tables in scope=all, honors single-App scopes, limits, and filter-only queries', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        await Promise.all([
          upsertMailSearchItems(cache, [
            {
              messageId: 'm_1',
              threadId: 't_1',
              accountId: 'acc_1',
              folderId: 'fld_inbox',
              subject: 'Solstice itinerary',
              senderName: 'Ada',
              senderAddress: 'ada@example.test',
              date: '2026-12-19T10:00:00.000Z',
              isRead: false,
              isStarred: false,
              hasAttachments: false,
            },
            {
              messageId: 'm_2',
              threadId: 't_2',
              accountId: 'acc_1',
              folderId: 'fld_inbox',
              subject: 'Solstice backup plan',
              senderName: 'Ada',
              senderAddress: 'ada@example.test',
              date: '2026-12-18T10:00:00.000Z',
              isRead: true,
              isStarred: false,
              hasAttachments: false,
            },
          ]),
          upsertContactSearchItems(cache, [
            {
              contactId: 'c_1',
              addressBookId: 'ab_1',
              displayName: 'Solstice Host',
              emails: ['host@solstice.example'],
            },
          ]),
          upsertCalendarSearchItems(cache, [
            {
              eventId: 'e_1',
              calendarId: 'cal_1',
              calendarName: 'Trips',
              summary: 'Solstice Dinner',
              start: '2026-12-21T19:00:00Z',
            },
          ]),
          upsertTaskSearchItems(cache, [
            {
              taskId: 'k_1',
              taskNumber: 1,
              ref: 'T-01',
              columnId: 'col_todo',
              title: 'Pack for Solstice trip',
              priority: 'high',
            },
          ]),
          upsertNotesOfflineText(cache, [
            {
              noteId: 'n_1',
              title: 'Solstice Packing List',
              name: 'solstice.md',
              path: '/Notes/solstice.md',
              content: 'Warm coat and lantern for solstice night.',
              etag: '"ns1"',
              modifiedAt: '2026-12-19T08:00:00.000Z',
            },
          ]),
          upsertDriveSearchItems(cache, [
            {
              itemId: 'd_1',
              kind: 'file',
              name: 'solstice-tickets.pdf',
              path: '/Trips/solstice-tickets.pdf',
              starred: true,
              modifiedAt: '2026-12-19T07:00:00.000Z',
            },
          ]),
        ]);

        // Unified search across all 6 tables + per-App limit
        const all = await searchStore.searchUnified('  solstice  ', { mailLimit: 1 });
        expect(all.query).toBe('solstice');
        expect(all.mail).toHaveLength(1);
        expect(all.contacts.map((h) => h.contactId)).toEqual(['c_1']);
        expect(all.calendar.map((h) => h.eventId)).toEqual(['e_1']);
        expect(all.tasks.map((h) => h.taskId)).toEqual(['k_1']);
        expect(all.notes.map((h) => h.noteId)).toEqual(['n_1']);
        expect(all.drive.map((h) => h.itemId)).toEqual(['d_1']);

        // Single-App scope returns only that App
        const notesOnly = await searchStore.searchUnified('solstice', { scope: 'notes' });
        expect(notesOnly.notes.map((h) => h.noteId)).toEqual(['n_1']);
        expect(notesOnly.mail).toEqual([]);
        expect(notesOnly.contacts).toEqual([]);
        expect(notesOnly.calendar).toEqual([]);
        expect(notesOnly.tasks).toEqual([]);
        expect(notesOnly.drive).toEqual([]);

        const driveFilterOnly = await searchStore.searchUnified('', {
          scope: 'drive',
          drive: { starredOnly: true },
        });
        expect(driveFilterOnly.drive.map((h) => h.itemId)).toEqual(['d_1']);
        expect(driveFilterOnly.mail).toEqual([]);

        // Whitespace-only query with no filters returns empty slices across all 6 Apps
        expect(await searchStore.searchUnified('   ')).toEqual({
          query: '',
          mail: [],
          contacts: [],
          calendar: [],
          tasks: [],
          notes: [],
          drive: [],
        });
      } finally {
        await cache.close();
      }
    });
  });
});
