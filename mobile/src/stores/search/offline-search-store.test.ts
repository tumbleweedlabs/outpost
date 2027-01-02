/** @jest-environment node */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';

import type { CalendarEventDocument } from '../../calendar-primitives/types';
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
import type { TaskResource } from '../../tasks/types';
import { createCalendarReadThroughStore, type CalendarReadThroughStore } from '../calendar';
import { createContactsReadThroughStore, type ContactsReadThroughStore } from '../contacts';
import { createStoreCoreBundle } from '../core';
import { createDriveReadThroughStore, type DriveReadThroughStore } from '../drive';
import { createNotesReadThroughStore, type NotesReadThroughStore } from '../notes';
import { createTasksReadThroughStore, type TasksReadThroughStore } from '../tasks';
import { buildTaskFts5MatchQuery } from './fts-queries';
import {
  buildFts5MatchQuery,
  createOfflineSearchStore,
  DEFAULT_OFFLINE_SEARCH_LIMIT,
  type OfflineSearchStore,
} from './index';

interface SeedMailSearchItem {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName?: string;
  readonly senderAddress?: string;
  readonly snippet?: string;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
}

/**
 * Local SQLite test helper populating `mail_search_items` (and `mail_search_fts`
 * via schema triggers) without depending on legacy `storage/search-index`.
 * Replaced by `stores.mail` in #1793 once `stores.mail` lands.
 */
async function seedMailSearchItems(
  cache: CacheStore,
  items: readonly SeedMailSearchItem[],
  now = '2026-12-20T00:00:00.000Z',
): Promise<void> {
  await cache.withTransaction(async (tx) => {
    for (const item of items) {
      const parsedMs = item.date ? Date.parse(item.date) : 0;
      const dateMs = Number.isFinite(parsedMs) ? parsedMs : 0;
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id, thread_id, account_id, folder_id,
          subject, sender_name, sender_address, snippet,
          date_iso, date_ms, is_read, is_starred, has_attachments, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          account_id = excluded.account_id,
          folder_id = excluded.folder_id,
          subject = excluded.subject,
          sender_name = excluded.sender_name,
          sender_address = excluded.sender_address,
          snippet = excluded.snippet,
          date_iso = excluded.date_iso,
          date_ms = excluded.date_ms,
          is_read = excluded.is_read,
          is_starred = excluded.is_starred,
          has_attachments = excluded.has_attachments,
          indexed_at = excluded.indexed_at`,
        [
          item.messageId,
          item.threadId,
          item.accountId,
          item.folderId,
          item.subject,
          item.senderName ?? '',
          item.senderAddress ?? '',
          item.snippet ?? '',
          item.date,
          dateMs,
          item.isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          now,
        ],
      );
    }
  });
}

function makeCalendarDoc(
  overrides: Partial<CalendarEventDocument> & {
    readonly id: string;
    readonly calendar_id: string;
    readonly summary: string;
    readonly start: string;
  },
): CalendarEventDocument {
  return {
    location: '',
    description: '',
    attendees: null,
    end: '',
    wall_start: '',
    wall_end: '',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: `"${overrides.id}-1"`,
    icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
    alarm_offsets: null,
    other_alarms: 0,
    can_counter: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskResource> & { readonly id: string }): TaskResource {
  const num = overrides.task_number ?? 1;
  const defaultRef = num < 10 ? `T-0${num}` : `T-${num}`;
  return {
    task_number: num,
    ref: defaultRef,
    column_id: 'col_todo',
    title: `Task ${overrides.id}`,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    is_blocked: false,
    created_at: '2026-12-20T08:00:00.000Z',
    updated_at: '2026-12-20T08:00:00.000Z',
    version: 1,
    etag: `"${overrides.id}-1"`,
    ...overrides,
  };
}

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
    readonly calendarStore: CalendarReadThroughStore;
    readonly contactsStore: ContactsReadThroughStore;
    readonly driveStore: DriveReadThroughStore;
    readonly notesStore: NotesReadThroughStore;
    readonly tasksStore: TasksReadThroughStore;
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
    const calendarStore = createCalendarReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });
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
    const notesStore = createNotesReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });
    const tasksStore = createTasksReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });
    return {
      cache,
      searchStore,
      calendarStore,
      contactsStore,
      driveStore,
      notesStore,
      tasksStore,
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
      const { searchStore, dispose } = await openTestCache();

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
        expect(DEFAULT_OFFLINE_SEARCH_LIMIT).toBe(25);
      } finally {
        await dispose();
      }
    });

    it('performs zero SQLite mutations across all six FTS tables and recents when invoking every store method', async () => {
      const {
        cache,
        searchStore,
        calendarStore,
        contactsStore,
        driveStore,
        notesStore,
        tasksStore,
        dispose,
      } = await openTestCache();

      try {
        await seedMailSearchItems(cache, [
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
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_1',
              calendar_id: 'cal_1',
              summary: 'Solstice Gala',
              start: '2026-12-21T18:00:00Z',
            }),
          ],
          { calendarNameById: { cal_1: 'Events' } },
        );
        await tasksStore.upsertCachedTasks([
          makeTask({
            id: 'tsk_1',
            task_number: 1,
            ref: 'T-01',
            column_id: 'col_1',
            title: 'Solstice checklist',
          }),
        ]);
        await notesStore.upsertOfflineNotes([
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
        await seedMailSearchItems(workspaceA.cache, [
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
        await seedMailSearchItems(workspaceB.cache, [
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
        await workspaceA.dispose();
        await workspaceB.dispose();
      }
    });
  });

  describe('buildFts5MatchQuery and buildTaskFts5MatchQuery', () => {
    it('returns null for empty, whitespace-only, or punctuation-only input', () => {
      expect(buildFts5MatchQuery('')).toBeNull();
      expect(buildFts5MatchQuery('    \t\n  ')).toBeNull();
      expect(buildFts5MatchQuery('   --- !!! () : ^ * ""   ')).toBeNull();
      expect(buildTaskFts5MatchQuery('')).toBeNull();
      expect(buildTaskFts5MatchQuery('    \t\n  ')).toBeNull();
      expect(buildTaskFts5MatchQuery('   --- !!! () : ^ * ""   ')).toBeNull();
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

    it('caps token count at 16 unique tokens in both general and task query builders', () => {
      const twentyTokens = Array.from({ length: 20 }, (_, i) => `tok${i + 1}`).join(' ');
      const general = buildFts5MatchQuery(twentyTokens);
      expect(general).not.toBeNull();
      expect(general!.split(' ')).toHaveLength(16);
      expect(general).toContain('"tok1"*');
      expect(general).toContain('"tok16"*');
      expect(general).not.toContain('"tok17"*');

      const task = buildTaskFts5MatchQuery(twentyTokens);
      expect(task).not.toBeNull();
      expect(task!.split(' AND ')).toHaveLength(16);
      expect(task).toContain('"tok1"*');
      expect(task).toContain('"tok16"*');
      expect(task).not.toContain('"tok17"*');
    });

    it('scopes bare tokens away from task_ref while allowing explicit T-<digits> refs and splitting hyphenated non-ref words', () => {
      expect(buildTaskFts5MatchQuery('7')).toBe('{title tags description waiting_on} : "7"*');
      expect(buildTaskFts5MatchQuery('t')).toBe('{title tags description waiting_on} : "t"*');
      expect(buildTaskFts5MatchQuery('T-07')).toBe(
        '({task_ref} : ("t" "07"*) OR {title tags description waiting_on} : ("t"* "07"*))',
      );
      expect(buildTaskFts5MatchQuery('follow-up')).toBe(
        '{title tags description waiting_on} : "follow"* AND {title tags description waiting_on} : "up"*',
      );
      expect(buildTaskFts5MatchQuery('T-7 cafe')).toBe(
        '({task_ref} : ("t" "7"*) OR {title tags description waiting_on} : ("t"* "7"*)) AND {title tags description waiting_on} : "cafe"*',
      );
    });
  });

  describe('searchMail', () => {
    it('supports diacritic-folded queries, BM25 ranking, snippet FTS5, filter-only queries, limit clamping, and operator-safe queries', async () => {
      const { cache, searchStore, dispose } = await openTestCache();

      try {
        await seedMailSearchItems(cache, [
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
          {
            messageId: 'msg_boat',
            threadId: 'thr_boat',
            accountId: 'acc_work',
            folderId: '',
            subject: 'Weekend plans',
            senderName: 'Sam Rivera',
            senderAddress: 'sam@example.test',
            snippet: 'Remember to bring life jackets for the boat on Saturday morning.',
            date: '2026-12-20T09:00:00.000Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        // Diacritic folding & prefix matching + full hit payload shape
        const cafeHits = await searchStore.searchMail('cafe resu');
        expect(cafeHits.map((h) => h.messageId)).toEqual(['msg_cafe']);
        expect(cafeHits[0]).toMatchObject({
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
        });
        expect((await searchStore.searchMail('renee mul')).map((h) => h.messageId)).toEqual([
          'msg_cafe',
        ]);

        // BM25 ranking: subject+sender match (`msg_invoice`) ranks above sender-only match (`msg_cafe`)
        const domainHits = await searchStore.searchMail('studio-nord.example');
        expect(domainHits.map((h) => h.messageId)).toEqual(['msg_invoice', 'msg_cafe']);
        expect(domainHits[0]!.rank).toBeLessThan(domainHits[1]!.rank);

        // Snippet-only FTS5 match (word "boat" appears ONLY in snippet)
        expect((await searchStore.searchMail('boat')).map((h) => h.messageId)).toEqual([
          'msg_boat',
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

        // Filter-only search with empty text (ordered newest date_ms DESC, rank = 0)
        const unreadFilterOnly = await searchStore.searchMail('', { unreadOnly: true });
        expect(unreadFilterOnly.map((h) => h.messageId)).toEqual(['msg_boat', 'msg_cafe']);
        expect(unreadFilterOnly.every((h) => h.rank === 0)).toBe(true);
        expect(
          (
            await searchStore.searchMail('', {
              starredOnly: true,
              hasAttachmentsOnly: true,
            })
          ).map((h) => h.messageId),
        ).toEqual(['msg_cafe']);

        // Hostile / operator-heavy queries return actual matching hits safely without FTS5 syntax errors
        expect(
          (await searchStore.searchMail('"café":^ (résumé)* — !!!')).map((h) => h.messageId),
        ).toEqual(['msg_cafe']);
        expect(
          (await searchStore.searchMail('NOT (OR) "ready"* : ^ NEAR')).map((h) => h.messageId),
        ).toEqual(['msg_ops']);

        // Limit clamping (`limit <= 0` clamps to 1; `NaN` falls back to default)
        expect(await searchStore.searchMail('studio-nord', { limit: 1 })).toHaveLength(1);
        expect(await searchStore.searchMail('studio-nord', { limit: 0 })).toHaveLength(1);
        expect(await searchStore.searchMail('studio-nord', { limit: -5 })).toHaveLength(1);
        expect(await searchStore.searchMail('studio-nord', { limit: Number.NaN })).toHaveLength(2);

        // Empty / whitespace / punctuation / non-matching operator-laden queries
        expect(await searchStore.searchMail('')).toEqual([]);
        expect(await searchStore.searchMail('   \t  ')).toEqual([]);
        expect(await searchStore.searchMail('---')).toEqual([]);
        expect(await searchStore.searchMail('NOT (OR) "café"* : ^')).toEqual([]);

        // Updating snippet & subject reindexes FTS5 tokens cleanly via triggers
        await seedMailSearchItems(cache, [
          {
            messageId: 'msg_boat',
            threadId: 'thr_boat',
            accountId: 'acc_work',
            folderId: '',
            subject: 'Updated agenda',
            senderName: 'Sam Rivera',
            senderAddress: 'sam@example.test',
            snippet: 'Switched plans to mountain hiking trail.',
            date: '2026-12-20T09:05:00.000Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);
        expect(await searchStore.searchMail('boat')).toEqual([]);
        expect((await searchStore.searchMail('hiking')).map((h) => h.messageId)).toEqual([
          'msg_boat',
        ]);
        expect((await searchStore.searchMail('agenda')).map((h) => h.messageId)).toEqual([
          'msg_boat',
        ]);
      } finally {
        await dispose();
      }
    });
  });

  describe('searchContacts', () => {
    it('supports diacritic-folded names, organization, primary/secondary emails, international/local phone normalization, BM25 ranking, and book/group filters', async () => {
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
        await contactsStore.upsertFromDetail(
          {
            id: 'cnt_fjord_person',
            address_book_id: 'ab_work',
            display_name: 'Fjord Reception',
            first_name: 'Fjord',
            last_name: 'Reception',
            organization: 'North Desk',
            email: 'desk@north.example',
            etag: '"cnt_fjord_person-1"',
            details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'desk@north.example' }],
          },
          '"cnt_fjord_person-1"',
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

        // Diacritic folding & secondary email matching
        expect((await searchStore.searchContacts('jose alv')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);
        expect((await searchStore.searchContacts('alt-mail')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);

        // Phone normalization: local 10-digit, full international digits, and formatted punctuation
        expect((await searchStore.searchContacts('4155550192')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);
        expect((await searchStore.searchContacts('14155550192')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);
        expect((await searchStore.searchContacts('415-555-0192')).map((h) => h.contactId)).toEqual([
          'cnt_jose',
        ]);

        // BM25 ranking: display/first name match (`cnt_fjord_person`) outranks org-only (`cnt_lin`)
        const fjordHits = await searchStore.searchContacts('fjord');
        expect(fjordHits[0]?.contactId).toBe('cnt_fjord_person');

        // Book & group filters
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

        // Empty / whitespace / punctuation-only queries return [] even when filters are passed
        expect(await searchStore.searchContacts('')).toEqual([]);
        expect(await searchStore.searchContacts('   ', { addressBookId: 'ab_work' })).toEqual([]);
        expect(await searchStore.searchContacts('   ---   ')).toEqual([]);
      } finally {
        await dispose();
      }
    });
  });

  describe('searchCalendar and listCachedCalendars', () => {
    it('supports diacritic-folded queries, BM25 ranking, calendarId, date-range recurrence expansion, EXDATE, and RECURRENCE-ID overrides', async () => {
      const { searchStore, calendarStore, dispose } = await openTestCache();

      try {
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_standup',
              calendar_id: 'cal_work',
              summary: 'Zürich Weekly Standup',
              location: 'Room B',
              description: 'Weekly engineering sync',
              attendees: ['ada@example.test'],
              start: '2026-12-07T09:00:00Z',
              end: '2026-12-07T09:30:00Z',
              wall_start: '2026-12-07T09:00:00',
              wall_end: '2026-12-07T09:30:00',
              timezone: 'UTC',
              recurring: true,
              recurrence: { frequency: 'weekly', interval: 1 },
              icalendar: [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'BEGIN:VEVENT',
                'UID:evt_standup',
                'DTSTART:20261207T090000Z',
                'DTEND:20261207T093000Z',
                'RRULE:FREQ=WEEKLY;INTERVAL=1',
                'EXDATE:20261214T090000Z',
                'SUMMARY:Zürich Weekly Standup',
                'END:VEVENT',
                'BEGIN:VEVENT',
                'UID:evt_standup',
                'RECURRENCE-ID:20261228T090000Z',
                'DTSTART:20261229T110000Z',
                'DTEND:20261229T113000Z',
                'SUMMARY:Zürich Holiday Standup (Moved)',
                'LOCATION:Room C',
                'END:VEVENT',
                'BEGIN:VEVENT',
                'UID:evt_standup',
                'RECURRENCE-ID:20270104T090000Z',
                'STATUS:CANCELLED',
                'DTSTART:20270104T090000Z',
                'DTEND:20270104T093000Z',
                'END:VEVENT',
                'END:VCALENDAR',
              ].join('\r\n'),
            }),
            makeCalendarDoc({
              id: 'evt_dentist',
              calendar_id: 'cal_personal',
              summary: 'Dentist Visit',
              location: 'Downtown Clinic',
              description: 'Prepare standup talking points while waiting',
              start: '2026-12-20T15:00:00Z',
              end: '2026-12-20T16:00:00Z',
              timezone: 'UTC',
            }),
          ],
          { calendarNameById: { cal_work: 'Work', cal_personal: 'Personal' } },
        );

        // Diacritic-folded text match & distinct exception summary preserved alongside master
        const zurichHits = await searchStore.searchCalendar('zurich');
        expect(zurichHits.map((h) => h.summary).sort()).toEqual([
          'Zürich Holiday Standup (Moved)',
          'Zürich Weekly Standup',
        ]);

        // BM25 ranking: summary match (`evt_standup`) ranks above description-only match (`evt_dentist`)
        const standupRankHits = await searchStore.searchCalendar('standup');
        expect(standupRankHits[0]?.eventId).toBe('evt_standup');
        expect(standupRankHits[standupRankHits.length - 1]?.eventId).toBe('evt_dentist');

        // Recurring expansion skips EXDATE 2026-12-14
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

        // Rescheduled RECURRENCE-ID excludes original Dec 28 date and matches moved Dec 29 date
        expect(
          await searchStore.searchCalendar('standup', {
            start: '2026-12-28',
            end: '2026-12-29',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        const movedHits = await searchStore.searchCalendar('standup', {
          start: '2026-12-29',
          end: '2026-12-30',
          timezone: 'UTC',
        });
        expect(movedHits).toHaveLength(1);
        expect(movedHits[0]).toMatchObject({
          eventId: 'evt_standup',
          summary: 'Zürich Holiday Standup (Moved)',
          location: 'Room C',
          start: '2026-12-29T11:00:00Z',
        });

        // STATUS:CANCELLED RECURRENCE-ID excludes Jan 4 occurrence from master expansion
        expect(
          await searchStore.searchCalendar('standup', {
            start: '2027-01-04',
            end: '2027-01-05',
            timezone: 'UTC',
          }),
        ).toEqual([]);

        // Filter-only calendarId and date-window lookups
        expect(
          (await searchStore.searchCalendar('', { calendarId: 'cal_personal' })).map(
            (h) => h.eventId,
          ),
        ).toEqual(['evt_dentist']);
        expect(
          (
            await searchStore.searchCalendar('', {
              start: '2026-12-20T14:00:00Z',
              end: '2026-12-20T17:00:00Z',
            })
          ).map((h) => h.eventId),
        ).toEqual(['evt_dentist']);

        // Inverted range, malformed bounds, and unfiltered empty query return []
        expect(
          await searchStore.searchCalendar('standup', {
            start: '2026-12-22',
            end: '2026-12-21',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(
          await searchStore.searchCalendar('standup', {
            start: 'not-a-date',
            end: '2026-12-22',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(await searchStore.searchCalendar('')).toEqual([]);
      } finally {
        await dispose();
      }
    });

    it('evaluates daily, multi-weekday weekly, monthly day/ordinal-weekday, yearly leap-day, DST timezone, floating, and open-ended recurrence windows', async () => {
      const { searchStore, calendarStore, dispose } = await openTestCache(
        'cache-calendar-recurrence-matrix.db',
      );

      try {
        await calendarStore.upsertCachedEventDocuments(
          [
            // Daily with interval=2 and fast-forward across years (no count)
            makeCalendarDoc({
              id: 'evt_daily_fastforward',
              calendar_id: 'cal_work',
              summary: 'Daily Pulse',
              start: '2024-01-01T08:00:00Z',
              end: '2024-01-01T08:15:00Z',
              wall_start: '2024-01-01T08:00:00',
              timezone: 'UTC',
              recurring: true,
              recurrence: { frequency: 'daily', interval: 2 },
            }),
            // Daily with count=3 stops after 3 occurrences
            makeCalendarDoc({
              id: 'evt_daily_counted',
              calendar_id: 'cal_work',
              summary: 'Counted Sprint',
              start: '2026-12-01T10:00:00Z',
              end: '2026-12-01T10:30:00Z',
              wall_start: '2026-12-01T10:00:00',
              timezone: 'UTC',
              recurring: true,
              recurrence: { frequency: 'daily', interval: 1, count: 3 },
            }),
            // Weekly multi-weekday (MO, WE, FR) with interval=2 and UNTIL
            makeCalendarDoc({
              id: 'evt_weekly_mwf',
              calendar_id: 'cal_work',
              summary: 'MWF Biweekly Gym',
              start: '2026-11-02T07:00:00Z', // Monday
              end: '2026-11-02T08:00:00Z',
              wall_start: '2026-11-02T07:00:00',
              timezone: 'UTC',
              recurring: true,
              recurrence: {
                frequency: 'weekly',
                interval: 2,
                weekdays: ['MO', 'WE', 'FR'],
                until: '2026-11-20',
              },
            }),
            // Monthly by day-of-month (31st skips Feb & Apr)
            makeCalendarDoc({
              id: 'evt_monthly_31',
              calendar_id: 'cal_work',
              summary: 'Month End Audit',
              start: '2026-01-31',
              end: '2026-02-01',
              wall_start: '2026-01-31',
              wall_end: '2026-02-01',
              recurring: true,
              recurrence: { frequency: 'monthly', interval: 1, monthly_by: 'date' },
            }),
            // Monthly by negative ordinal weekday: last Friday (`BYDAY=-1FR`)
            makeCalendarDoc({
              id: 'evt_monthly_last_fri',
              calendar_id: 'cal_work',
              summary: 'Last Friday Demo',
              start: '2026-01-30T16:00:00Z',
              end: '2026-01-30T17:00:00Z',
              wall_start: '2026-01-30T16:00:00',
              timezone: 'UTC',
              recurring: true,
              icalendar: [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'BEGIN:VEVENT',
                'UID:evt_monthly_last_fri',
                'DTSTART:20260130T160000Z',
                'DTEND:20260130T170000Z',
                'RRULE:FREQ=MONTHLY;BYDAY=-1FR',
                'SUMMARY:Last Friday Demo',
                'END:VEVENT',
                'END:VCALENDAR',
              ].join('\r\n'),
            }),
            // Monthly by positive ordinal weekday: 2nd Tuesday (`BYDAY=2TU`)
            makeCalendarDoc({
              id: 'evt_monthly_2nd_tue',
              calendar_id: 'cal_work',
              summary: 'Second Tuesday Patch',
              start: '2026-01-13T14:00:00Z',
              end: '2026-01-13T15:00:00Z',
              wall_start: '2026-01-13T14:00:00',
              timezone: 'UTC',
              recurring: true,
              icalendar: [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'BEGIN:VEVENT',
                'UID:evt_monthly_2nd_tue',
                'DTSTART:20260113T140000Z',
                'DTEND:20260113T150000Z',
                'RRULE:FREQ=MONTHLY;BYDAY=2TU',
                'SUMMARY:Second Tuesday Patch',
                'END:VEVENT',
                'END:VCALENDAR',
              ].join('\r\n'),
            }),
            // Yearly leap-day event (Feb 29 skips 2025-2027, hits 2028)
            makeCalendarDoc({
              id: 'evt_yearly_leap',
              calendar_id: 'cal_personal',
              summary: 'Leap Day Tradition',
              start: '2024-02-29',
              end: '2024-03-01',
              wall_start: '2024-02-29',
              wall_end: '2024-03-01',
              recurring: true,
              recurrence: { frequency: 'yearly', interval: 1 },
            }),
            // DST-aware IANA timezone event: 09:00 America/New_York (14:00Z in Jan, 13:00Z in Jul)
            makeCalendarDoc({
              id: 'evt_ny_dst',
              calendar_id: 'cal_work',
              summary: 'Manhattan Morning Sync',
              start: '2026-01-05T14:00:00Z',
              end: '2026-01-05T14:30:00Z',
              wall_start: '2026-01-05T09:00:00',
              wall_end: '2026-01-05T09:30:00',
              timezone: 'America/New_York',
              recurring: true,
              recurrence: { frequency: 'weekly', interval: 1 },
            }),
            // Floating timed recurring event (no explicit timezone; evaluated in viewer timezone)
            makeCalendarDoc({
              id: 'evt_floating',
              calendar_id: 'cal_personal',
              summary: 'Floating Stretch Reminder',
              start: '2026-12-01T08:00:00',
              end: '2026-12-01T08:30:00',
              wall_start: '2026-12-01T08:00:00',
              wall_end: '2026-12-01T08:30:00',
              timezone: '',
              recurring: true,
              recurrence: { frequency: 'daily', interval: 1 },
            }),
          ],
          { calendarNameById: { cal_work: 'Work', cal_personal: 'Personal' } },
        );

        // Daily fast-forward across 2+ years hits exact even-day parity
        // (2024 is a leap year: 2024-01-01 -> 2026-12-20 is 1084 days [even], 2026-12-21 is 1085 [odd])
        const dailyHit = await searchStore.searchCalendar('Daily Pulse', {
          start: '2026-12-20',
          end: '2026-12-21',
          timezone: 'UTC',
        });
        expect(dailyHit).toHaveLength(1);
        expect(dailyHit[0]?.start).toBe('2026-12-20T08:00:00Z');
        expect(
          await searchStore.searchCalendar('Daily Pulse', {
            start: '2026-12-21',
            end: '2026-12-22',
            timezone: 'UTC',
          }),
        ).toEqual([]);

        // Counted daily stops after Dec 3
        expect(
          (
            await searchStore.searchCalendar('Counted Sprint', {
              start: '2026-12-03',
              end: '2026-12-04',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2026-12-03T10:00:00Z']);
        expect(
          await searchStore.searchCalendar('Counted Sprint', {
            start: '2026-12-04',
            end: '2026-12-10',
            timezone: 'UTC',
          }),
        ).toEqual([]);

        // Weekly MWF biweekly skips off-week (Nov 9-15), matches Nov 18 (Wed), stops after UNTIL Nov 20
        expect(
          await searchStore.searchCalendar('Biweekly Gym', {
            start: '2026-11-09',
            end: '2026-11-15',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(
          (
            await searchStore.searchCalendar('Biweekly Gym', {
              start: '2026-11-18',
              end: '2026-11-19',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2026-11-18T07:00:00Z']);
        expect(
          await searchStore.searchCalendar('Biweekly Gym', {
            start: '2026-11-21',
            end: '2026-12-10',
            timezone: 'UTC',
          }),
        ).toEqual([]);

        // Monthly 31st skips February and hits March 31
        expect(
          await searchStore.searchCalendar('Month End Audit', {
            start: '2026-02-01',
            end: '2026-03-01',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(
          (
            await searchStore.searchCalendar('Month End Audit', {
              start: '2026-03-01',
              end: '2026-04-01',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2026-03-31']);

        // Monthly last Friday (`BYDAY=-1FR`): Feb 2026 last Friday is Feb 27
        expect(
          (
            await searchStore.searchCalendar('Last Friday Demo', {
              start: '2026-02-01',
              end: '2026-03-01',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2026-02-27T16:00:00Z']);

        // Monthly 2nd Tuesday (`BYDAY=2TU`): Mar 2026 2nd Tuesday is Mar 10
        expect(
          (
            await searchStore.searchCalendar('Second Tuesday Patch', {
              start: '2026-03-01',
              end: '2026-04-01',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2026-03-10T14:00:00Z']);

        // Yearly leap day skips 2026 and hits 2028-02-29
        expect(
          await searchStore.searchCalendar('Leap Day Tradition', {
            start: '2026-02-01',
            end: '2026-03-05',
            timezone: 'UTC',
          }),
        ).toEqual([]);
        expect(
          (
            await searchStore.searchCalendar('Leap Day Tradition', {
              start: '2028-02-01',
              end: '2028-03-05',
              timezone: 'UTC',
            })
          ).map((h) => h.start),
        ).toEqual(['2028-02-29']);

        // DST transition in America/New_York: 09:00 EDT on 2026-07-06 is 13:00:00Z (not 14:00:00Z)
        const summerNy = await searchStore.searchCalendar('Manhattan Morning Sync', {
          start: '2026-07-06T12:30:00Z',
          end: '2026-07-06T13:30:00Z',
          timezone: 'America/New_York',
        });
        expect(summerNy).toHaveLength(1);
        expect(summerNy[0]?.start).toBe('2026-07-06T13:00:00Z');
        expect(summerNy[0]?.end).toBe('2026-07-06T13:30:00Z');

        // Floating timed recurring event evaluated with wall-clock bounds in viewer timezone
        const floatingHits = await searchStore.searchCalendar('Floating Stretch', {
          start: '2026-12-05T07:30:00',
          end: '2026-12-05T09:00:00',
          timezone: 'America/Los_Angeles',
        });
        expect(floatingHits).toHaveLength(1);
        expect(floatingHits[0]?.start).toBe('2026-12-05T08:00:00');
        expect(floatingHits[0]?.end).toBe('2026-12-05T08:30:00');

        // Open-ended `start`-only window expands forward without requiring `end`
        const openEndedHits = await searchStore.searchCalendar('Second Tuesday Patch', {
          start: '2026-04-01',
          timezone: 'UTC',
        });
        expect(openEndedHits).toHaveLength(1);
        expect(openEndedHits[0]?.start).toBe('2026-04-14T14:00:00Z');
      } finally {
        await dispose();
      }
    });

    it('deduplicates repeated cached occurrences for unfiltered searchCalendar while returning the matching occurrence in a date range', async () => {
      const { searchStore, calendarStore, dispose } = await openTestCache(
        'cache-calendar-series-dedupe.db',
      );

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
        await dispose();
      }
    });

    it('matches multi-day all-day events on overlapping middle days and excludes the exclusive end date', async () => {
      const { searchStore, calendarStore, dispose } = await openTestCache(
        'cache-calendar-allday-range.db',
      );

      try {
        const writeRes = await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_retreat',
              calendar_id: 'cal_personal',
              summary: 'Alpine Retreat',
              location: 'Chamonix',
              description: 'Annual winter cabin stay.',
              start: '2026-12-24',
              end: '2026-12-27',
              wall_start: '2026-12-24',
              wall_end: '2026-12-27',
            }),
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
        await dispose();
      }
    });

    it('lists distinct cached calendars with CalendarResource shape, preferring latest_indexed_at over rowid order and blank names', async () => {
      const { cache, searchStore, calendarStore, dispose } = await openTestCache();

      try {
        expect(await searchStore.listCachedCalendars()).toEqual([]);

        // Insert evt_work_first first (lower fts_rowid) and evt_work_second later (higher fts_rowid)
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_work_first',
              calendar_id: 'cal_work',
              summary: 'First meeting',
              start: '2026-12-10T09:00:00Z',
            }),
            makeCalendarDoc({
              id: 'evt_personal_1',
              calendar_id: 'cal_personal',
              summary: 'Lunch',
              start: '2026-12-11T12:00:00Z',
            }),
            makeCalendarDoc({
              id: 'evt_unnamed',
              calendar_id: 'cal_alpha_only_id',
              summary: 'No calendar name cached',
              start: '2026-12-12T12:00:00Z',
            }),
          ],
          {
            calendarNameById: {
              cal_work: 'Initial Work',
              cal_personal: 'Personal',
              cal_alpha_only_id: '',
            },
            now: '2026-12-10T00:00:00.000Z',
          },
        );

        // Also seed an orphan row with blank calendar_id directly to verify the SQL WHERE guard
        await cache.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO calendar_search_items (
              event_id, recurrence_id, calendar_id, calendar_name,
              summary, location, description, attendees_json, attendees_text,
              starts_at, ends_at, wall_start, wall_end, timezone,
              all_day, recurring, recurrence_json, excluded_dates_json, etag, indexed_at
            ) VALUES (?, '', '', 'Should Be Ignored', 'Orphan', '', '', '[]', '', '2026-12-12T13:00:00Z', '', '', '', '', 0, 0, NULL, '[]', NULL, '2026-12-10T00:00:00.000Z')`,
            ['evt_blank_cal_id'],
          );
        });

        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_work_second',
              calendar_id: 'cal_work',
              summary: 'Second meeting with higher rowid',
              start: '2026-12-12T09:00:00Z',
            }),
          ],
          {
            calendarNameById: { cal_work: 'Stale Work' },
            now: '2026-12-12T00:00:00.000Z',
          },
        );

        // Re-upsert evt_work_first (keeping its LOWER fts_rowid via ON CONFLICT DO UPDATE) with a
        // newer indexed_at and renamed calendarName, isolating latest_indexed_at from fts_rowid order.
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_work_first',
              calendar_id: 'cal_work',
              summary: 'First meeting refreshed after rename',
              start: '2026-12-10T09:00:00Z',
            }),
          ],
          {
            calendarNameById: { cal_work: 'Work' },
            now: '2026-12-20T00:00:00.000Z',
          },
        );

        // Even newer row with blank calendarName must NOT overwrite the non-empty name
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'evt_work_blank_name',
              calendar_id: 'cal_work',
              summary: 'Partial occurrence without calendar name',
              start: '2026-12-25T09:00:00Z',
            }),
          ],
          {
            calendarNameById: { cal_work: '' },
            now: '2026-12-25T00:00:00.000Z',
          },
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
        await dispose();
      }
    });
  });

  describe('searchTasks', () => {
    it('supports diacritic folding, BM25 ranking, explicit T-ref scoping, combined ref+text queries, return_date semantics, Subtask parentTitle, waiting_on, and all filter predicates', async () => {
      const { searchStore, tasksStore, dispose } = await openTestCache();
      const today = '2026-12-20';

      try {
        await tasksStore.upsertCachedTasks(
          [
            makeTask({
              id: 'tsk_today',
              task_number: 7,
              ref: 'T-07',
              column_id: 'col_todo',
              title: 'Prepare résumé & café menu',
              description: 'Verify build artifacts and NOT OR edge phrasing',
              priority: 'high',
              due_date: today,
              has_recurrence: true,
              is_blocked: true,
              tags: ['work/mobile', 'release', 'ops_2026/ci'],
              waiting_on: [
                {
                  kind: 'contact',
                  label: 'Renée Müller',
                  status: 'live',
                  target_id: 'cnt_renee',
                },
                {
                  kind: 'text',
                  label: 'QA sign-off',
                  status: 'live',
                  target_id: 'QA sign-off',
                },
              ],
              updated_at: '2026-12-20T08:00:00.000Z',
              subtasks: [
                makeTask({
                  id: 'tsk_sub_1',
                  task_number: 8,
                  ref: 'T-08',
                  parent_id: 'tsk_today',
                  parent_title: 'Prepare résumé & café menu',
                  column_id: 'col_todo',
                  title: 'Print handouts for café',
                  description: 'Follow-up after T-7 approval',
                  priority: 'low',
                  due_date: '2026-12-18',
                  tags: ['work/planning'],
                  updated_at: '2026-12-19T10:05:00.000Z',
                }),
              ],
            }),
            makeTask({
              id: 'tsk_ref_guard',
              task_number: 9,
              ref: 'T-09',
              column_id: 'col_doing',
              title: 'Pay electric bill',
              description: 'Monthly utility invoice with menu notes',
              priority: 'medium',
              due_date: '2026-12-22',
              tags: ['home', 'opsX2026/ci'],
              updated_at: '2026-12-18T08:00:00.000Z',
            }),
            makeTask({
              id: 'tsk_done_plain',
              task_number: 12,
              ref: 'T-12',
              column_id: 'col_done',
              title: 'Submit quarterly taxes',
              priority: 'low',
              due_date: '2026-12-15',
              completed_at: '2026-12-15T18:00:00.000Z',
              tags: ['workshop'],
              updated_at: '2026-12-15T18:00:00.000Z',
            }),
            makeTask({
              id: 'tsk_recurring_returned',
              task_number: 14,
              ref: 'T-14',
              column_id: 'col_todo',
              title: 'Water office ferns',
              description: 'Weekly plant care.',
              priority: 'none',
              due_date: '2026-12-19',
              completed_at: '2026-12-12T10:00:00.000Z',
              return_date: '2026-12-19', // return_date <= today -> counts as OPEN & OVERDUE
              has_recurrence: true,
              tags: ['office'],
              updated_at: '2026-12-12T10:00:00.000Z',
            }),
            makeTask({
              id: 'tsk_recurring_sleeping',
              task_number: 15,
              ref: 'T-15',
              column_id: 'col_done',
              title: 'Rotate backup keys',
              description: 'Monthly key rotation.',
              priority: 'high',
              due_date: '2026-12-19',
              completed_at: '2026-12-19T09:00:00.000Z',
              return_date: '2026-12-25', // return_date > today -> still DONE, not overdue
              has_recurrence: true,
              tags: ['security'],
              updated_at: '2026-12-19T09:00:00.000Z',
            }),
            makeTask({
              id: 'tsk_archived',
              task_number: 21,
              ref: 'T-21',
              column_id: 'col_done',
              title: 'Café archived retrospective',
              priority: 'none',
              archived_at: '2026-12-15T10:00:00.000Z',
              updated_at: '2026-12-15T10:00:00.000Z',
            }),
            makeTask({
              id: 'tsk_trashed',
              task_number: 22,
              ref: 'T-22',
              column_id: 'col_todo',
              title: 'Café trashed draft',
              priority: 'none',
              deleted_at: '2026-12-16T10:00:00.000Z',
              updated_at: '2026-12-16T10:00:00.000Z',
            }),
          ],
          {
            stageMetaById: {
              col_todo: { name: 'To Do', role: 'default' },
              col_doing: { name: 'Doing', role: '' },
              col_done: { name: 'Done', role: 'done' },
            },
          },
        );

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

        // BM25 ranking: title match (`tsk_today`) outranks description-only match (`tsk_ref_guard`)
        const menuHits = await searchStore.searchTasks('menu', { today });
        expect(menuHits.map((h) => h.taskId)).toEqual(['tsk_today', 'tsk_ref_guard']);
        expect(menuHits[0]!.rank).toBeLessThan(menuHits[1]!.rank);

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

        // Hyphenated non-ref query matches cleanly without throwing FTS5 errors
        expect(
          (await searchStore.searchTasks('follow-up', { today })).map((h) => h.taskId),
        ).toEqual(['tsk_sub_1']);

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

        // Nested #tag matching: `#work` matches `work/mobile` and `work/planning` but NOT `workshop`;
        // underscores in tag prefixes are escaped so `ops_2026` does NOT wildcard-match `opsX2026`.
        expect(
          (await searchStore.searchTasks('', { today, tag: '#work' })).map((h) => h.taskId).sort(),
        ).toEqual(['tsk_sub_1', 'tsk_today']);
        expect(
          (await searchStore.searchTasks('', { today, tag: 'ops_2026' })).map((h) => h.taskId),
        ).toEqual(['tsk_today']);

        // Empty query without filters returns []
        expect(await searchStore.searchTasks('', { today })).toEqual([]);
      } finally {
        await dispose();
      }
    });
  });

  describe('searchNotes and searchDrive', () => {
    it('supports diacritic-folded Notes queries, body snippets, BM25 ranking, filter-only leading truncation, and folder/parent/pinned/nested-tag filters', async () => {
      const { searchStore, notesStore, dispose } = await openTestCache();
      const longBody = `Inspect bilge pump impeller and standing rigging tension. ${'Extra maintenance detail '.repeat(10)}`;

      try {
        await notesStore.upsertOfflineNotes([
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
            content: longBody,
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
            tags: ['baking', 'sailingboat'],
            content: 'Hydration 78% with levain and rigging mention in body.',
            etag: '"n2"',
            modifiedAt: '2026-12-18T10:00:00.000Z',
          },
        ]);

        // Diacritic folding + FTS5 body snippet extraction
        const noteHits = await searchStore.searchNotes('ete bilge');
        expect(noteHits.map((h) => h.noteId)).toEqual(['note_rigging']);
        expect(noteHits[0]?.snippet).toContain('bilge pump');

        // BM25 ranking: title match (`note_rigging`) outranks body-only match (`note_recipes`)
        const riggingHits = await searchStore.searchNotes('rigging');
        expect(riggingHits.map((h) => h.noteId)).toEqual(['note_rigging', 'note_recipes']);
        expect(riggingHits[0]!.rank).toBeLessThan(riggingHits[1]!.rank);

        // Nested tag filter matches `sailing/maintenance` but NOT `sailingboat`, and truncates long leading snippet
        const taggedHits = await searchStore.searchNotes('', { tag: '#sailing' });
        expect(taggedHits.map((h) => h.noteId)).toEqual(['note_rigging']);
        expect(taggedHits[0]!.snippet.length).toBeLessThanOrEqual(160);
        expect(taggedHits[0]!.snippet.endsWith('…')).toBe(true);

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
        await dispose();
      }
    });

    it('supports diacritic-folded Drive queries, BM25 ranking, hidden-file exclusion/inclusion, kind, parent, starred, extension, and nested tags', async () => {
      const { searchStore, driveStore, dispose } = await openTestCache();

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

        // BM25 ranking: name match (`drv_folder`) outranks path-only match (`drv_manual`)
        const boatsHits = await searchStore.searchDrive('boats');
        expect(boatsHits.map((h) => h.itemId)).toEqual(['drv_folder', 'drv_manual']);
        expect(boatsHits[0]!.rank).toBeLessThan(boatsHits[1]!.rank);

        // Filter-only folder-first ordering
        expect((await searchStore.searchDrive('', { tag: 'marine' })).map((h) => h.itemId)).toEqual(
          ['drv_folder', 'drv_manual'],
        );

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
        await dispose();
      }
    });
  });

  describe('searchUnified', () => {
    it('queries all six FTS5 tables in scope=all, honors every single-App scope, per-App limits, and filter-only queries', async () => {
      const {
        cache,
        searchStore,
        calendarStore,
        contactsStore,
        driveStore,
        notesStore,
        tasksStore,
        dispose,
      } = await openTestCache();

      try {
        await seedMailSearchItems(cache, [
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
        ]);
        await contactsStore.upsertFromDetail(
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
        );
        await calendarStore.upsertCachedEventDocuments(
          [
            makeCalendarDoc({
              id: 'e_1',
              calendar_id: 'cal_1',
              summary: 'Solstice Dinner',
              start: '2026-12-21T19:00:00Z',
            }),
          ],
          { calendarNameById: { cal_1: 'Trips' } },
        );
        await tasksStore.upsertCachedTasks([
          makeTask({
            id: 'k_1',
            task_number: 1,
            ref: 'T-01',
            column_id: 'col_todo',
            title: 'Pack for Solstice trip',
            priority: 'high',
          }),
        ]);
        await notesStore.upsertOfflineNotes([
          {
            noteId: 'n_1',
            title: 'Solstice Packing List',
            name: 'solstice.md',
            path: '/Notes/solstice.md',
            pinned: true,
            content: 'Warm coat and lantern for solstice night.',
            etag: '"ns1"',
            modifiedAt: '2026-12-19T08:00:00.000Z',
          },
        ]);
        await driveStore.upsertCachedItems([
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

        // Every single-App scope isolates strictly to that App
        const mailOnly = await searchStore.searchUnified('solstice', { scope: 'mail' });
        expect(mailOnly.mail).toHaveLength(2);
        expect(mailOnly.contacts).toEqual([]);
        expect(mailOnly.calendar).toEqual([]);
        expect(mailOnly.tasks).toEqual([]);
        expect(mailOnly.notes).toEqual([]);
        expect(mailOnly.drive).toEqual([]);

        const contactsOnly = await searchStore.searchUnified('solstice', { scope: 'contacts' });
        expect(contactsOnly.contacts.map((h) => h.contactId)).toEqual(['c_1']);
        expect(contactsOnly.mail).toEqual([]);
        expect(contactsOnly.calendar).toEqual([]);
        expect(contactsOnly.tasks).toEqual([]);
        expect(contactsOnly.notes).toEqual([]);
        expect(contactsOnly.drive).toEqual([]);

        const calendarOnly = await searchStore.searchUnified('solstice', {
          scope: 'calendar',
          calendar: { calendarId: 'cal_1' },
        });
        expect(calendarOnly.calendar.map((h) => h.eventId)).toEqual(['e_1']);
        expect(calendarOnly.mail).toEqual([]);
        expect(calendarOnly.contacts).toEqual([]);
        expect(calendarOnly.tasks).toEqual([]);
        expect(calendarOnly.notes).toEqual([]);
        expect(calendarOnly.drive).toEqual([]);

        const tasksOnly = await searchStore.searchUnified('solstice', {
          scope: 'tasks',
          tasks: { highPriority: true },
        });
        expect(tasksOnly.tasks.map((h) => h.taskId)).toEqual(['k_1']);
        expect(tasksOnly.mail).toEqual([]);
        expect(tasksOnly.contacts).toEqual([]);
        expect(tasksOnly.calendar).toEqual([]);
        expect(tasksOnly.notes).toEqual([]);
        expect(tasksOnly.drive).toEqual([]);

        const notesOnly = await searchStore.searchUnified('solstice', { scope: 'notes' });
        expect(notesOnly.notes.map((h) => h.noteId)).toEqual(['n_1']);
        expect(notesOnly.mail).toEqual([]);
        expect(notesOnly.contacts).toEqual([]);
        expect(notesOnly.calendar).toEqual([]);
        expect(notesOnly.tasks).toEqual([]);
        expect(notesOnly.drive).toEqual([]);

        const driveOnly = await searchStore.searchUnified('solstice', { scope: 'drive' });
        expect(driveOnly.drive.map((h) => h.itemId)).toEqual(['d_1']);
        expect(driveOnly.mail).toEqual([]);
        expect(driveOnly.contacts).toEqual([]);
        expect(driveOnly.calendar).toEqual([]);
        expect(driveOnly.tasks).toEqual([]);
        expect(driveOnly.notes).toEqual([]);

        // Filter-only unified queries across Mail, Calendar, Tasks, Notes, and Drive
        const mailFilterOnly = await searchStore.searchUnified('', {
          scope: 'mail',
          mail: { unreadOnly: true },
        });
        expect(mailFilterOnly.mail.map((h) => h.messageId)).toEqual(['m_1']);
        expect(mailFilterOnly.calendar).toEqual([]);

        const calFilterOnly = await searchStore.searchUnified('', {
          scope: 'calendar',
          calendar: { calendarId: 'cal_1' },
        });
        expect(calFilterOnly.calendar.map((h) => h.eventId)).toEqual(['e_1']);
        expect(calFilterOnly.mail).toEqual([]);

        const taskFilterOnly = await searchStore.searchUnified('', {
          scope: 'tasks',
          tasks: { highPriority: true },
        });
        expect(taskFilterOnly.tasks.map((h) => h.taskId)).toEqual(['k_1']);
        expect(taskFilterOnly.calendar).toEqual([]);

        const notesFilterOnly = await searchStore.searchUnified('', {
          scope: 'notes',
          notes: { pinnedOnly: true },
        });
        expect(notesFilterOnly.notes.map((h) => h.noteId)).toEqual(['n_1']);
        expect(notesFilterOnly.drive).toEqual([]);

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
