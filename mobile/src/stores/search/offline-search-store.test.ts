/** @jest-environment node */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';

import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import {
  listRecentOpenedItems,
  listRecentSearches,
  recordRecentOpenedItem,
  recordRecentSearch,
} from '../../storage/recent-activity';
import {
  upsertCalendarSearchItems,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  upsertTaskSearchItems,
} from '../../storage/search-index';
import { createCalendarReadThroughStore } from '../calendar';
import { createContactsReadThroughStore, type ContactsReadThroughStore } from '../contacts';
import { createStoreCoreBundle } from '../core';
import { createDriveReadThroughStore, type DriveReadThroughStore } from '../drive';
import { buildFts5MatchQuery, createOfflineSearchStore, type OfflineSearchStore } from './index';

describe('OfflineSearchStore (stores.search)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-offline-search-store-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function openTestCache(filename = 'cache.db'): Promise<{
    readonly cache: CacheStore;
    readonly searchStore: OfflineSearchStore;
    readonly contactsStore: ContactsReadThroughStore;
    readonly driveStore: DriveReadThroughStore;
    readonly dispose: () => Promise<void>;
  }> {
    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({
      dbPath: path.join(tempDir, filename),
      driver,
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
    });
    const teardowns = new Set<SessionTeardownCallback>();
    const core = createStoreCoreBundle({
      storage: { cache, durable: null },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      registerSessionTeardown: (fn) => {
        teardowns.add(fn);
        return () => {
          teardowns.delete(fn);
        };
      },
    });
    const searchStore = createOfflineSearchStore({ cache });
    const contactsStore = createContactsReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });
    const driveStore = createDriveReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });
    return {
      cache,
      searchStore,
      contactsStore,
      driveStore,
      dispose: async () => {
        for (const fn of teardowns) {
          await Promise.resolve(fn()).catch(() => undefined);
        }
        await cache.close();
      },
    };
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

    it('performs zero SQLite mutations across all six FTS tables and recents when invoking every store method', async () => {
      const { cache, searchStore, contactsStore, driveStore, dispose } = await openTestCache();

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
        await contactsStore.upsertFromDetail(
          {
            id: 'cnt_1',
            address_book_id: 'ab_1',
            display_name: 'Solstice Coordinator',
            first_name: 'Solstice',
            last_name: 'Coordinator',
            organization: '',
            email: 'coord@solstice.example',
            etag: '"cnt_1-1"',
            details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'coord@solstice.example' }],
          },
          '"cnt_1-1"',
        );
        await upsertCalendarSearchItems(cache, [
          {
            eventId: 'evt_1',
            calendarId: 'cal_1',
            calendarName: 'Events',
            summary: 'Solstice Gala',
            start: '2026-12-21T18:00:00Z',
          },
        ]);
        await upsertTaskSearchItems(cache, [
          {
            taskId: 'tsk_1',
            taskNumber: 1,
            ref: 'T-01',
            columnId: 'col_1',
            title: 'Solstice checklist',
          },
        ]);
        await upsertNotesOfflineText(cache, [
          {
            noteId: 'note_1',
            title: 'Solstice Notes',
            name: 'solstice.md',
            path: '/Notes/solstice.md',
            content: 'Solstice notes body',
            etag: '"n1"',
            modifiedAt: '2026-12-19T10:00:00.000Z',
          },
        ]);
        await driveStore.upsertCachedItems([
          {
            id: 'drv_1',
            kind: 'file',
            name: 'solstice-budget.pdf',
            path: '/Solstice/solstice-budget.pdf',
            hidden: false,
            starred: false,
            size_bytes: 1024,
            modified_at: '2026-12-19T10:00:00.000Z',
          },
        ]);
        await recordRecentSearch(cache, {
          query: 'existing recent',
          scope: 'all',
          searchedAt: '2026-12-19T09:00:00.000Z',
        });
        await recordRecentOpenedItem(cache, {
          pillar: 'tasks',
          itemId: 'tsk_1',
          title: 'Solstice checklist',
          openedAt: '2026-12-19T09:05:00.000Z',
        });

        const snapshotDbState = () =>
          cache.withDatabase(async (db) => {
            const changesRow = await db.getFirst<{ readonly total: number }>(
              'SELECT total_changes() AS total',
            );
            const tables = [
              'mail_search_items',
              'contacts_search_items',
              'calendar_search_items',
              'tasks_search_items',
              'notes_offline_text',
              'drive_search_items',
              'recent_searches',
              'recent_opened_items',
            ] as const;
            const counts: Record<string, number> = {};
            for (const table of tables) {
              const row = await db.getFirst<{ readonly c: number }>(
                `SELECT COUNT(*) AS c FROM ${table}`,
              );
              counts[table] = Number(row?.c ?? 0);
            }
            return { totalChanges: Number(changesRow?.total ?? 0), counts };
          });

        const before = await snapshotDbState();
        const recentSearchesBefore = await listRecentSearches(cache);
        const recentOpenedBefore = await listRecentOpenedItems(cache);

        const unified = await searchStore.searchUnified('solstice');
        expect(unified.mail).toHaveLength(1);
        expect(unified.contacts).toHaveLength(1);
        expect(unified.calendar).toHaveLength(1);
        expect(unified.tasks).toHaveLength(1);
        expect(unified.notes).toHaveLength(1);
        expect(unified.drive).toHaveLength(1);

        expect(await searchStore.searchMail('solstice')).toHaveLength(1);
        expect(await searchStore.searchContacts('solstice')).toHaveLength(1);
        expect(await searchStore.searchCalendar('solstice')).toHaveLength(1);
        expect(await searchStore.searchTasks('solstice')).toHaveLength(1);
        expect(await searchStore.searchNotes('solstice')).toHaveLength(1);
        expect(await searchStore.searchDrive('solstice')).toHaveLength(1);
        expect(await searchStore.listCachedCalendars()).toHaveLength(1);

        const after = await snapshotDbState();
        expect(after).toEqual(before);
        expect(await listRecentSearches(cache)).toEqual(recentSearchesBefore);
        expect(await listRecentOpenedItems(cache)).toEqual(recentOpenedBefore);
      } finally {
        await dispose();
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
          {
            messageId: 'msg_ops',
            threadId: 'thr_ops',
            accountId: 'acc_work',
            folderId: 'fld_inbox',
            subject: 'NOT ready OR pending deployment',
            senderName: 'Ops Bot',
            senderAddress: 'ops@example.test',
            snippet: 'Deploy checklist near completion.',
            date: '2026-12-17T08:00:00.000Z',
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

        // Hostile / operator-heavy queries return actual matching hits safely without FTS5 syntax errors
        expect(
          (await searchStore.searchMail('"café":^ (résumé)* — !!!')).map((h) => h.messageId),
        ).toEqual(['msg_cafe']);
        expect(
          (await searchStore.searchMail('NOT (OR) "ready"* : ^ NEAR')).map((h) => h.messageId),
        ).toEqual(['msg_ops']);

        // Limit & empty / non-matching operator-laden queries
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
      const { searchStore, contactsStore, dispose } = await openTestCache();

      try {
        await contactsStore.upsertFromDetail(
          {
            id: 'cnt_jose',
            address_book_id: 'ab_work',
            display_name: 'José Álvarez',
            first_name: 'José',
            last_name: 'Álvarez',
            organization: 'Fjord & Co.',
            email: 'jose@fjord.example',
            phone: '+1 (415) 555-0192',
            etag: '"cnt_jose-1"',
            details: [
              { kind: 'EMAIL', line: 1, label: 'Work', value: 'jose@fjord.example' },
              { kind: 'EMAIL', line: 2, label: 'Home', value: 'jalvarez@alt-mail.example' },
              { kind: 'TEL', line: 3, label: 'Mobile', value: '+1 (415) 555-0192' },
            ],
          },
          '"cnt_jose-1"',
        );
        await contactsStore.upsertFromDetail(
          {
            id: 'cnt_lin',
            address_book_id: 'ab_personal',
            display_name: 'Lin Chen',
            first_name: 'Lin',
            last_name: 'Chen',
            organization: 'Fjord Research',
            email: 'lin@example.test',
            phone: '+1 (206) 555-0144',
            etag: '"cnt_lin-1"',
            details: [
              { kind: 'EMAIL', line: 1, label: 'Work', value: 'lin@example.test' },
              { kind: 'TEL', line: 2, label: 'Mobile', value: '+1 (206) 555-0144' },
            ],
          },
          '"cnt_lin-1"',
        );
        await contactsStore.setGroupMembers('grp_design', ['cnt_jose'], {
          addressBookId: 'ab_work',
        });
        await contactsStore.setGroupMembers('grp_eu', ['cnt_jose'], {
          addressBookId: 'ab_work',
        });
        await contactsStore.setGroupMembers('grp_family', ['cnt_lin'], {
          addressBookId: 'ab_personal',
        });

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
        await dispose();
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

    it('deduplicates repeated cached occurrences for unfiltered searchCalendar while returning the matching occurrence in a date range', async () => {
      const { cache, searchStore } = await openTestCache('cache-calendar-series-dedupe.db');
      const teardownController = new AbortController();
      const teardowns: (() => Promise<void> | void)[] = [];
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      });
      const core = createStoreCoreBundle({
        storage: { cache },
        createDiskFullGuard,
        teardownSignal: teardownController.signal,
        registerSessionTeardown: (fn) => {
          teardowns.push(fn);
          return () => undefined;
        },
      });
      const calendarStore = createCalendarReadThroughStore({
        core,
        apiClient,
        backgroundApiClient: apiClient,
      });

      try {
        const writeRes = await calendarStore.upsertCachedOccurrences(
          [
            {
              id: 'evt_occ_only',
              calendar_id: 'cal_work',
              summary: 'Solstice Sync',
              start: '2026-12-21T16:00:00Z',
              end: '2026-12-21T16:30:00Z',
              editable_start: true,
              recurring: true,
              recurrence_id: '2026-12-21T16:00:00Z',
              etag: '"evt_occ_only-1"',
              occurrence_details: {
                location: 'Boardroom 4',
                description: 'Weekly solstice sync',
                attendees: ['claire@solstice.example'],
                alarm_offsets: null,
                availability: 'busy',
                other_alarms: 0,
                wall_start: '2026-12-21T16:00:00',
              },
            },
            {
              id: 'evt_occ_only',
              calendar_id: 'cal_work',
              summary: 'Solstice Sync',
              start: '2026-12-28T16:00:00Z',
              end: '2026-12-28T16:30:00Z',
              editable_start: true,
              recurring: true,
              recurrence_id: '2026-12-28T16:00:00Z',
              etag: '"evt_occ_only-1"',
              occurrence_details: {
                location: 'Boardroom 4',
                description: 'Weekly solstice sync',
                attendees: ['claire@solstice.example'],
                alarm_offsets: null,
                availability: 'busy',
                other_alarms: 0,
                wall_start: '2026-12-28T16:00:00',
              },
            },
          ],
          { calendarNameById: new Map([['cal_work', 'Work']]) },
        );
        expect(writeRes.ok).toBe(true);
        expect(writeRes.writtenCount).toBe(2);

        // Multiple cached occurrences with identical text collapse to 1 hit per series.
        const solsticeNoRange = await searchStore.searchCalendar('solstice');
        expect(solsticeNoRange.map((h) => h.eventId)).toEqual(['evt_occ_only']);

        // Date-range query selects the Dec 28 occurrence with its exact recurrenceId.
        const solsticeLateDec = await searchStore.searchCalendar('solstice', {
          start: '2026-12-27',
          end: '2026-12-30',
          timezone: 'UTC',
        });
        expect(solsticeLateDec).toHaveLength(1);
        expect(solsticeLateDec[0]?.eventId).toBe('evt_occ_only');
        expect(solsticeLateDec[0]?.start).toBe('2026-12-28T16:00:00Z');
        expect(solsticeLateDec[0]?.recurrenceId).toBe('2026-12-28T16:00:00Z');
      } finally {
        teardownController.abort();
        for (const fn of teardowns) {
          await Promise.resolve(fn());
        }
        await cache.close();
      }
    });

    it('matches multi-day all-day events on overlapping middle days and excludes the exclusive end date', async () => {
      const { cache, searchStore } = await openTestCache('cache-calendar-allday-range.db');
      const teardownController = new AbortController();
      const teardowns: (() => Promise<void> | void)[] = [];
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      });
      const core = createStoreCoreBundle({
        storage: { cache },
        createDiskFullGuard,
        teardownSignal: teardownController.signal,
        registerSessionTeardown: (fn) => {
          teardowns.push(fn);
          return () => undefined;
        },
      });
      const calendarStore = createCalendarReadThroughStore({
        core,
        apiClient,
        backgroundApiClient: apiClient,
      });

      try {
        const writeRes = await calendarStore.upsertCachedEventDocuments(
          [
            {
              id: 'evt_retreat',
              calendar_id: 'cal_personal',
              summary: 'Alpine Retreat',
              location: 'Chamonix',
              description: 'Annual winter cabin stay.',
              attendees: null,
              start: '2026-12-24',
              end: '2026-12-27',
              wall_start: '2026-12-24',
              wall_end: '2026-12-27',
              availability: 'busy',
              editable_start: true,
              recurring: false,
              etag: '"evt_retreat-1"',
              icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
              alarm_offsets: null,
              other_alarms: 0,
              can_counter: false,
            },
          ],
          { calendarNameById: { cal_personal: 'Personal' } },
        );
        expect(writeRes.ok).toBe(true);
        expect(writeRes.writtenCount).toBe(1);

        // Overlaps middle day (Dec 25–26).
        expect(
          (
            await searchStore.searchCalendar('retreat', {
              start: '2026-12-25',
              end: '2026-12-26',
              timezone: 'UTC',
            })
          ).map((h) => h.eventId),
        ).toEqual(['evt_retreat']);

        // Stops before exclusive end date (Dec 27–28).
        expect(
          await searchStore.searchCalendar('retreat', {
            start: '2026-12-27',
            end: '2026-12-28',
            timezone: 'UTC',
          }),
        ).toEqual([]);
      } finally {
        teardownController.abort();
        for (const fn of teardowns) {
          await Promise.resolve(fn());
        }
        await cache.close();
      }
    });

    it('lists distinct cached calendars with CalendarResource shape, preferring latest_indexed_at over rowid order and blank names', async () => {
      const { cache, searchStore } = await openTestCache();

      try {
        expect(await searchStore.listCachedCalendars()).toEqual([]);

        // Insert evt_work_first first (lower fts_rowid) and evt_work_second later (higher fts_rowid)
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_first',
              calendarId: 'cal_work',
              calendarName: 'Initial Work',
              summary: 'First meeting',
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

        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_second',
              calendarId: 'cal_work',
              calendarName: 'Stale Work',
              summary: 'Second meeting with higher rowid',
              start: '2026-12-12T09:00:00Z',
            },
          ],
          { now: '2026-12-12T00:00:00.000Z' },
        );

        // Re-upsert evt_work_first (keeping its LOWER fts_rowid via ON CONFLICT DO UPDATE) with a
        // newer indexed_at and renamed calendarName, isolating latest_indexed_at from fts_rowid order.
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_first',
              calendarId: 'cal_work',
              calendarName: 'Work',
              summary: 'First meeting refreshed after rename',
              start: '2026-12-10T09:00:00Z',
            },
          ],
          { now: '2026-12-20T00:00:00.000Z' },
        );

        // Even newer row with blank calendarName must NOT overwrite the non-empty name
        await upsertCalendarSearchItems(
          cache,
          [
            {
              eventId: 'evt_work_blank_name',
              calendarId: 'cal_work',
              calendarName: '',
              summary: 'Partial occurrence without calendar name',
              start: '2026-12-25T09:00:00Z',
            },
          ],
          { now: '2026-12-25T00:00:00.000Z' },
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
    it('supports diacritic folding, explicit T-ref scoping, combined ref+text queries, return_date semantics, Subtask parentTitle, waiting_on, and all filter predicates', async () => {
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
            title: 'Prepare résumé & café menu',
            description: 'Verify build artifacts and NOT OR edge phrasing',
            priority: 'high',
            dueDate: today,
            hasRecurrence: true,
            isBlocked: true,
            tags: ['work/mobile', 'release'],
            waitingOn: ['Renée Müller', 'QA sign-off'],
            updatedAt: '2026-12-20T08:00:00.000Z',
          },
          {
            taskId: 'tsk_sub_1',
            taskNumber: 8,
            ref: 'T-08',
            parentId: 'tsk_today',
            parentTitle: 'Prepare résumé & café menu',
            columnId: 'col_todo',
            columnName: 'To Do',
            columnRole: 'default',
            title: 'Print handouts for café',
            description: 'Follow-up after T-7 approval',
            priority: 'low',
            dueDate: '2026-12-18',
            tags: ['work/planning'],
            updatedAt: '2026-12-19T10:05:00.000Z',
          },
          {
            taskId: 'tsk_ref_guard',
            taskNumber: 9,
            ref: 'T-09',
            columnId: 'col_doing',
            columnName: 'Doing',
            title: 'Pay electric bill',
            description: 'Monthly utility invoice',
            priority: 'medium',
            dueDate: '2026-12-22',
            tags: ['home'],
            updatedAt: '2026-12-18T08:00:00.000Z',
          },
          {
            taskId: 'tsk_done_plain',
            taskNumber: 12,
            ref: 'T-12',
            columnId: 'col_done',
            columnName: 'Done',
            columnRole: 'done',
            title: 'Submit quarterly taxes',
            priority: 'low',
            dueDate: '2026-12-15',
            completedAt: '2026-12-15T18:00:00.000Z',
            tags: ['workshop'],
            updatedAt: '2026-12-15T18:00:00.000Z',
          },
          {
            taskId: 'tsk_recurring_returned',
            taskNumber: 14,
            ref: 'T-14',
            columnId: 'col_todo',
            columnName: 'To Do',
            title: 'Water office ferns',
            description: 'Weekly plant care.',
            priority: 'none',
            dueDate: '2026-12-19',
            completedAt: '2026-12-12T10:00:00.000Z',
            returnDate: '2026-12-19', // return_date <= today -> counts as OPEN & OVERDUE
            hasRecurrence: true,
            tags: ['office'],
            updatedAt: '2026-12-12T10:00:00.000Z',
          },
          {
            taskId: 'tsk_recurring_sleeping',
            taskNumber: 15,
            ref: 'T-15',
            columnId: 'col_done',
            columnName: 'Done',
            columnRole: 'done',
            title: 'Rotate backup keys',
            description: 'Monthly key rotation.',
            priority: 'high',
            dueDate: '2026-12-19',
            completedAt: '2026-12-19T09:00:00.000Z',
            returnDate: '2026-12-25', // return_date > today -> still DONE, not overdue
            hasRecurrence: true,
            tags: ['security'],
            updatedAt: '2026-12-19T09:00:00.000Z',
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

        // Diacritic folding across title, description, and waiting_on; default scope excludes Archive & Trash
        expect(
          (await searchStore.searchTasks('cafe', { today })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect((await searchStore.searchTasks('resume', { today })).map((h) => h.taskId)).toEqual([
          'tsk_today',
        ]);
        expect(
          (await searchStore.searchTasks('renee muller', { today })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);

        // Subtask preserves parentId, parentTitle, and Stage metadata
        const subHits = await searchStore.searchTasks('handouts', { today });
        expect(subHits).toHaveLength(1);
        expect(subHits[0]).toMatchObject({
          taskId: 'tsk_sub_1',
          parentId: 'tsk_today',
          parentTitle: 'Prepare résumé & café menu',
          columnId: 'col_todo',
          columnName: 'To Do',
          columnRole: 'default',
        });

        // Explicit T-ref search (padded & unpadded, case-insensitive) vs bare digits and bare `t` guard
        expect((await searchStore.searchTasks('t-9', { today })).map((h) => h.taskId)).toEqual([
          'tsk_ref_guard',
        ]);
        expect((await searchStore.searchTasks('T-09', { today })).map((h) => h.taskId)).toEqual([
          'tsk_ref_guard',
        ]);
        expect(await searchStore.searchTasks('9', { today })).toEqual([]);
        expect((await searchStore.searchTasks('t', { today })).map((h) => h.taskId)).not.toContain(
          'tsk_ref_guard',
        );

        // Combined T-ref + text and multi-ref queries must never throw FTS5 syntax errors
        // (regression for clauses joined with explicit `AND` in buildTaskFts5MatchQuery).
        expect(
          (await searchStore.searchTasks('T-7 cafe', { today })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect(
          (await searchStore.searchTasks('cafe T-7', { today })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect(
          (await searchStore.searchTasks('cafe T-7 menu', { today })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect((await searchStore.searchTasks('T-7 T-8', { today })).map((h) => h.taskId)).toEqual([
          'tsk_sub_1',
        ]);

        // Same combined ref queries through searchUnified
        expect(
          (await searchStore.searchUnified('T-7 cafe', { scope: 'tasks', tasks: { today } })).tasks
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect(
          (await searchStore.searchUnified('cafe T-7', { scope: 'tasks', tasks: { today } })).tasks
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect(
          (
            await searchStore.searchUnified('cafe T-7 menu', { scope: 'tasks', tasks: { today } })
          ).tasks.map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (
            await searchStore.searchUnified('T-7 T-8', { scope: 'tasks', tasks: { today } })
          ).tasks.map((h) => h.taskId),
        ).toEqual(['tsk_sub_1']);

        // Hostile / operator-heavy queries return matching hits cleanly in searchTasks
        expect(
          (await searchStore.searchTasks('"café":^ (menu)* — !!!', { today })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('NOT (OR) "artifacts"* : ^', { today })).map(
            (h) => h.taskId,
          ),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('("T-7"): ^ "menu"*', { today })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);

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

        // Date / status / return_date / metadata predicates
        expect(
          (await searchStore.searchTasks('', { today, dueToday: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        // Returned repeating task (returnDate <= today) counts as overdue; sleeping repeating task (returnDate > today) does not
        expect(
          (await searchStore.searchTasks('', { today, overdue: true })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_recurring_returned', 'tsk_sub_1']);
        expect(
          (await searchStore.searchTasks('', { today, highPriority: true }))
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_recurring_sleeping', 'tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, priority: 'medium' })).map((h) => h.taskId),
        ).toEqual(['tsk_ref_guard']);

        const openHits = await searchStore.searchTasks('', { today, openOnly: true });
        expect(openHits.map((h) => h.taskId).sort()).toEqual([
          'tsk_recurring_returned',
          'tsk_ref_guard',
          'tsk_sub_1',
          'tsk_today',
        ]);
        expect(openHits.find((h) => h.taskId === 'tsk_recurring_returned')?.isDone).toBe(false);

        const doneHits = await searchStore.searchTasks('', { today, doneOnly: true });
        expect(doneHits.map((h) => h.taskId).sort()).toEqual([
          'tsk_done_plain',
          'tsk_recurring_sleeping',
        ]);
        expect(doneHits.every((h) => h.isDone)).toBe(true);

        expect(
          (await searchStore.searchTasks('', { today, blockedOnly: true })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, recurringOnly: true }))
            .map((h) => h.taskId)
            .sort(),
        ).toEqual(['tsk_recurring_returned', 'tsk_recurring_sleeping', 'tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, columnId: 'col_doing' })).map(
            (h) => h.taskId,
          ),
        ).toEqual(['tsk_ref_guard']);

        // Nested #tag matching: `#work` matches `work/mobile` and `work/planning` but NOT `workshop`
        expect(
          (await searchStore.searchTasks('', { today, tag: '#work' })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);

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
      const { cache, searchStore, driveStore } = await openTestCache();

      try {
        await driveStore.upsertCachedItems([
          {
            id: 'drv_manual',
            parent_id: 'drv_folder',
            kind: 'file',
            name: 'Résumé-Outboard-Manual.pdf',
            path: '/Boats/Résumé-Outboard-Manual.pdf',
            size_bytes: 4096,
            starred: true,
            hidden: false,
            tags: ['marine/engine'],
            modified_at: '2026-12-19T09:00:00.000Z',
          },
          {
            id: 'drv_hidden',
            parent_id: 'drv_folder',
            kind: 'file',
            name: '.outboard-secret.txt',
            path: '/Boats/.outboard-secret.txt',
            size_bytes: 128,
            starred: false,
            hidden: true,
            tags: ['marine'],
            modified_at: '2026-12-18T09:00:00.000Z',
          },
          {
            id: 'drv_folder',
            kind: 'folder',
            name: 'Boats',
            path: '/Boats',
            size_bytes: 0,
            starred: false,
            hidden: false,
            tags: ['marine'],
            modified_at: '2026-12-17T09:00:00.000Z',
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
      const { cache, searchStore, contactsStore, driveStore, dispose } = await openTestCache();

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
          contactsStore.upsertFromDetail(
            {
              id: 'c_1',
              address_book_id: 'ab_1',
              display_name: 'Solstice Host',
              first_name: 'Solstice',
              last_name: 'Host',
              organization: '',
              email: 'host@solstice.example',
              etag: '"c_1-1"',
              details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'host@solstice.example' }],
            },
            '"c_1-1"',
          ),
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
          driveStore.upsertCachedItems([
            {
              id: 'd_1',
              kind: 'file',
              name: 'solstice-tickets.pdf',
              path: '/Trips/solstice-tickets.pdf',
              size_bytes: 512,
              starred: true,
              hidden: false,
              modified_at: '2026-12-19T07:00:00.000Z',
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
        await dispose();
      }
    });
  });
});
