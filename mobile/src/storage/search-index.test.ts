import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '../core/runtime/app-stores';
import { createMobileAppStores } from '../stores';
import {
  composeInvalidationRegistries,
  createPreferencesInvalidationRegistry,
  defaultQueryKeysForChange,
  invalidateQueriesForChanges,
} from '../sync';
import {
  createDiskFullGuard,
  evictCalendarSearchItems,
  evictCalendarSearchItemsByCalendar,
  evictDriveSearchItems,
  evictMailSearchItems,
  evictOfflineNotes,
  getOfflineNoteText,
  listRecentOpenedItems,
  openCacheDatabase,
  reconcileSearchIndexForSyncChanges,
  recordRecentOpenedItem,
  searchCalendarOffline,
  searchDriveOffline,
  searchMailOffline,
  searchNotesOffline,
  searchOfflineUnified,
  type CacheStore,
  upsertCalendarEventsFromDocuments,
  upsertCalendarOccurrences,
  upsertCalendarSearchItems,
  upsertDriveItemsFromListing,
  upsertMailConversationsFromSummaries,
  upsertMailMessagesFromSummaries,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  upsertTaskSearchItems,
} from './index';
import { createNodeSqliteDriver } from './node-sqlite-adapter';

function createManagedStoresForCache(cacheStore: CacheStore) {
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
  });
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: async () => 'tok',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardowns.add(fn);
      return () => {
        teardowns.delete(fn);
      };
    },
  });
  return {
    stores,
    dispose: async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn()).catch(() => undefined);
      }
    },
  };
}

function createStoresForCache(cacheStore: CacheStore) {
  return createManagedStoresForCache(cacheStore).stores;
}

describe('Wave 2 offline FTS5 search index (cache.db)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-search-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('indexes Email metadata with diacritic-folded FTS5 queries, filters, and safe query sanitization', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailSearchItems(store, [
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

      // Diacritic-folded ASCII query matches accented subject and sender name.
      const cafeHits = await searchMailOffline(store, 'cafe resume');
      expect(cafeHits.map((h) => h.messageId)).toEqual(['msg_cafe']);
      expect(cafeHits[0]).toMatchObject({
        messageId: 'msg_cafe',
        threadId: 'thr_cafe',
        accountId: 'acc_work',
        folderId: 'fld_inbox',
        isRead: false,
        isStarred: true,
        hasAttachments: true,
      });

      const senderHits = await searchMailOffline(store, 'renee muller');
      expect(senderHits.map((h) => h.messageId)).toEqual(['msg_cafe']);

      // Matches both messages; subject+sender match (`msg_invoice`) ranks above sender-only match (`msg_cafe`).
      const domainHits = await searchMailOffline(store, 'studio-nord.example');
      expect(domainHits.map((h) => h.messageId)).toEqual(['msg_invoice', 'msg_cafe']);

      // Filters narrow results accurately.
      expect(
        (await searchMailOffline(store, 'studio-nord', { unreadOnly: true })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { starredOnly: true })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { hasAttachmentsOnly: true })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { accountId: 'acc_personal' })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_invoice']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { folderId: 'fld_archive' })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_invoice']);

      // FTS5 operator / punctuation characters never throw syntax errors.
      expect(await searchMailOffline(store, 'NOT (OR) "café"* : ^')).toEqual([]);
      expect(await searchMailOffline(store, '---')).toEqual([]);

      // Updating an existing message reindexes FTS5 text cleanly.
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_cafe',
          threadId: 'thr_cafe',
          accountId: 'acc_work',
          folderId: 'fld_inbox',
          subject: 'Updated agenda',
          senderName: 'Renée Müller',
          senderAddress: 'renee.muller@studio-nord.example',
          date: '2026-12-19T12:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: true,
        },
      ]);
      expect(await searchMailOffline(store, 'cafe')).toEqual([]);
      expect((await searchMailOffline(store, 'agenda')).map((h) => h.messageId)).toEqual([
        'msg_cafe',
      ]);

      // Explicit eviction removes both base row and FTS5 entry.
      expect(await evictMailSearchItems(store, ['msg_cafe'])).toBe(1);
      expect(await searchMailOffline(store, 'agenda')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('enforces bounded mail retention cap by evicting oldest messages from both table and FTS5', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailSearchItems(
        store,
        [
          {
            messageId: 'msg_old_1',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr vintage oldest report',
            senderName: 'Alice',
            senderAddress: 'alice@example.test',
            date: '2026-12-01T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_mid_2',
            threadId: 'thr_2',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr mid report',
            senderName: 'Bob',
            senderAddress: 'bob@example.test',
            date: '2026-12-10T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_new_3',
            threadId: 'thr_3',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr newest report',
            senderName: 'Carol',
            senderAddress: 'carol@example.test',
            date: '2026-12-19T10:00:00.000Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_newest_4',
            threadId: 'thr_4',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr latest dispatch',
            senderName: 'Dan',
            senderAddress: 'dan@example.test',
            date: '2026-12-19T15:00:00.000Z',
            isRead: false,
            isStarred: true,
            hasAttachments: false,
          },
        ],
        { maxMailItems: 2 },
      );

      const hits = await searchMailOffline(store, 'zephyr');
      expect(hits.map((h) => h.messageId).sort()).toEqual(['msg_new_3', 'msg_newest_4']);
      expect(await searchMailOffline(store, 'vintage')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('hydrates Mail messages/conversations and runs scoped unified offline search across Email, Calendar, and Tasks', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailMessagesFromSummaries(store, [
        {
          id: 'msg_1',
          thread_id: 'thr_1',
          account_id: 'acc_1',
          folder_id: 'fld_inbox',
          subject: 'Solstice planning kickoff',
          from: { name: 'Claire', address: 'claire@solstice.example' },
          snippet: 'See you Monday',
          received_at: '2026-12-19T08:00:00.000Z',
          sort_at: '2026-12-19T08:00:00.000Z',
          is_read: false,
          is_flagged: true,
          has_attachments: false,
        },
      ]);
      await upsertMailConversationsFromSummaries(
        store,
        [
          {
            id: 'thr_2',
            latest_message_id: 'msg_2',
            account_id: 'acc_1',
            subject: 'Solstice catering quote',
            participants: [{ name: 'Bistro', address: 'hello@bistro.example' }],
            snippet: 'Menu attached',
            latest_at: '2026-12-19T09:00:00.000Z',
            sort_at: '2026-12-19T09:00:00.000Z',
            is_read: true,
            is_flagged: false,
            has_attachments: true,
          },
        ],
        { folderId: 'fld_inbox' },
      );
      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_solstice',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Solstice Banquet',
          start: '2026-12-21T18:00:00Z',
          end: '2026-12-21T20:00:00Z',
        },
      ]);
      await upsertTaskSearchItems(store, [
        {
          taskId: 'tsk_solstice',
          taskNumber: 21,
          ref: 'T-21',
          columnId: 'col_inbox',
          title: 'Confirm Solstice menu',
          priority: 'high',
        },
      ]);

      const all = await searchOfflineUnified(store, 'solstice');
      expect(all.mail.map((m) => m.messageId).sort()).toEqual(['msg_1', 'msg_2']);
      expect(all.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(all.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);

      const mailOnly = await searchOfflineUnified(store, 'solstice', { scope: 'mail' });
      expect(mailOnly.mail).toHaveLength(2);
      expect(mailOnly.calendar).toEqual([]);
      expect(mailOnly.tasks).toEqual([]);

      const calendarOnly = await searchOfflineUnified(store, 'solstice', {
        scope: 'calendar',
        calendar: { calendarId: 'cal_work' },
      });
      expect(calendarOnly.mail).toEqual([]);
      expect(calendarOnly.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(calendarOnly.tasks).toEqual([]);

      const tasksOnly = await searchOfflineUnified(store, 'solstice', {
        scope: 'tasks',
        tasks: { highPriority: true },
      });
      expect(tasksOnly.mail).toEqual([]);
      expect(tasksOnly.calendar).toEqual([]);
      expect(tasksOnly.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);

      // Empty query with no filters returns empty arrays for all 6 scopes.
      expect(await searchOfflineUnified(store, '   ')).toEqual({
        query: '',
        mail: [],
        contacts: [],
        calendar: [],
        tasks: [],
        notes: [],
        drive: [],
      });

      // Empty query WITH explicit Calendar or Task filters still returns matching hits.
      const calFilterOnly = await searchOfflineUnified(store, '', {
        scope: 'calendar',
        calendar: { calendarId: 'cal_work' },
      });
      expect(calFilterOnly.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(calFilterOnly.mail).toEqual([]);
      expect(calFilterOnly.tasks).toEqual([]);

      const taskFilterOnly = await searchOfflineUnified(store, '', {
        scope: 'tasks',
        tasks: { highPriority: true },
      });
      expect(taskFilterOnly.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);
      expect(taskFilterOnly.calendar).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('hydrates Contacts through stores.contacts and runs scoped unified offline search via stores.search', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-contacts-unified.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      await upsertMailMessagesFromSummaries(store, [
        {
          id: 'msg_1',
          thread_id: 'thr_1',
          account_id: 'acc_1',
          folder_id: 'fld_inbox',
          subject: 'Solstice planning kickoff',
          from: { name: 'Claire', address: 'claire@solstice.example' },
          snippet: 'See you Monday',
          received_at: '2026-12-19T08:00:00.000Z',
          sort_at: '2026-12-19T08:00:00.000Z',
          is_read: false,
          is_flagged: true,
          has_attachments: false,
        },
      ]);
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_solstice',
          address_book_id: 'ab_personal',
          display_name: 'Solstice Events',
          first_name: 'Solstice',
          last_name: 'Events',
          organization: 'Solstice Events LLC',
          email: 'events@solstice.example',
          phone: '+1 206 555 0144',
          etag: '"cnt_solstice-1"',
          details: [
            { kind: 'EMAIL', line: 1, label: 'Work', value: 'events@solstice.example' },
            { kind: 'TEL', line: 2, label: 'Work', value: '+1 206 555 0144' },
          ],
        },
        '"cnt_solstice-1"',
      );

      const all = await stores.search.searchUnified('solstice');
      expect(all.mail.map((m) => m.messageId)).toEqual(['msg_1']);
      expect(all.contacts.map((c) => c.contactId)).toEqual(['cnt_solstice']);

      const mailOnly = await stores.search.searchUnified('solstice', { scope: 'mail' });
      expect(mailOnly.mail).toHaveLength(1);
      expect(mailOnly.contacts).toEqual([]);

      const contactsOnly = await stores.search.searchUnified('solstice', { scope: 'contacts' });
      expect(contactsOnly.mail).toEqual([]);
      expect(contactsOnly.contacts.map((c) => c.contactId)).toEqual(['cnt_solstice']);
      expect(contactsOnly.calendar).toEqual([]);
      expect(contactsOnly.tasks).toEqual([]);

      expect((await stores.search.searchContacts('2065550144')).map((c) => c.contactId)).toEqual([
        'cnt_solstice',
      ]);
      expect(await stores.search.searchUnified('   ')).toEqual({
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
      await store.close();
    }
  });

  it('evicts deleted and moved Email rows via sync invalidation while keeping same-parent updates and composed registries intact', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const queryClient = new QueryClient();
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_delete_me',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha delete tombstone',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          date: '2026-12-19T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_move_me',
          threadId: 'thr_2',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha moved to trash',
          senderName: 'Bob',
          senderAddress: 'bob@example.test',
          date: '2026-12-19T10:01:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_keep_flag_toggle',
          threadId: 'thr_3',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha stays in inbox',
          senderName: 'Carol',
          senderAddress: 'carol@example.test',
          date: '2026-12-19T10:02:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_folder',
          threadId: 'thr_4',
          accountId: 'acc_1',
          folderId: 'fld_doomed',
          subject: 'Alpha folder wipe',
          senderName: 'Dan',
          senderAddress: 'dan@example.test',
          date: '2026-12-19T10:03:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_account',
          threadId: 'thr_5',
          accountId: 'acc_doomed',
          folderId: 'fld_other',
          subject: 'Alpha account wipe',
          senderName: 'Eve',
          senderAddress: 'eve@example.test',
          date: '2026-12-19T10:04:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ]);

      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_delete_me',
        title: 'Alpha delete tombstone',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_keep_flag_toggle',
        title: 'Alpha stays in inbox',
      });

      queryClient.setQueryData(['mail', 'list'], []);
      queryClient.setQueryData(['me', 'preferences'], { badge_mode: 'count' });

      const prefEvents: string[] = [];
      const composedRegistry = composeInvalidationRegistries(
        createPreferencesInvalidationRegistry((change) => {
          prefEvents.push(change.resource_id);
        }),
      );

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_delete_me',
            parent_id: 'fld_inbox',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_move_me',
            parent_id: 'fld_trash',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_keep_flag_toggle',
            parent_id: 'fld_inbox',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'mail',
            resource_type: 'mail_folder',
            resource_id: 'fld_doomed',
            parent_id: 'acc_1',
            op: 'delete',
          },
          {
            seq: 5,
            pillar: 'mail',
            resource_type: 'mail_account',
            resource_id: 'acc_doomed',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'prefs',
            op: 'upsert',
          },
        ],
        composedRegistry,
        { stores },
      );

      // Only the unchanged-parent mail message remains indexed.
      expect((await searchMailOffline(store, 'alpha')).map((h) => h.messageId)).toEqual([
        'msg_keep_flag_toggle',
      ]);

      // Deleted items were also pruned from recently opened items.
      expect((await listRecentOpenedItems(store)).map((i) => i.itemId)).toEqual([
        'msg_keep_flag_toggle',
      ]);

      // TanStack Query invalidations and composed preferences callback still fired cleanly.
      expect(queryClient.getQueryState(['mail', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated).toBe(true);
      expect(prefEvents).toEqual(['prefs']);
    } finally {
      queryClient.clear();
      await dispose();
      await store.close();
    }
  });

  it('reconciles deleted, moved, book-deleted, and group-deleted Contacts via sync invalidation through stores.contacts and stores.search', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-contacts-sync.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const queryClient = new QueryClient();
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_delete_me',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Deleted',
          first_name: 'Alpha',
          last_name: 'Deleted',
          organization: '',
          email: 'del@example.test',
          etag: '"cnt_delete_me-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'del@example.test' }],
        },
        '"cnt_delete_me-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_move_me',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Moved',
          first_name: 'Alpha',
          last_name: 'Moved',
          organization: '',
          email: 'move@example.test',
          etag: '"cnt_move_me-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'move@example.test' }],
        },
        '"cnt_move_me-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_group_member',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Stays',
          first_name: 'Alpha',
          last_name: 'Stays',
          organization: '',
          email: 'stay@example.test',
          etag: '"cnt_group_member-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'stay@example.test' }],
        },
        '"cnt_group_member-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_book_deleted',
          address_book_id: 'ab_doomed',
          display_name: 'Alpha Book Wiped',
          first_name: 'Alpha',
          last_name: 'Wiped',
          organization: '',
          email: 'book@example.test',
          etag: '"cnt_book_deleted-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'book@example.test' }],
        },
        '"cnt_book_deleted-1"',
      );
      await stores.contacts.setGroupMembers('grp_1', ['cnt_delete_me', 'cnt_move_me'], {
        addressBookId: 'ab_1',
      });
      await stores.contacts.setGroupMembers('grp_doomed', ['cnt_group_member'], {
        addressBookId: 'ab_1',
      });
      await stores.contacts.setGroupMembers('grp_keep', ['cnt_group_member'], {
        addressBookId: 'ab_1',
      });

      await recordRecentOpenedItem(store, {
        pillar: 'contacts',
        itemId: 'cnt_delete_me',
        title: 'Alpha Contact Deleted',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'contacts',
        itemId: 'cnt_group_member',
        title: 'Alpha Contact Stays',
      });

      queryClient.setQueryData(['contacts', 'list'], []);

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_delete_me',
            parent_id: 'ab_1',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_move_me',
            parent_id: 'ab_2',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'contacts',
            resource_type: 'address_book',
            resource_id: 'ab_doomed',
            op: 'delete',
          },
          {
            seq: 4,
            pillar: 'contacts',
            resource_type: 'contact_group',
            resource_id: 'grp_doomed',
            parent_id: 'ab_1',
            op: 'delete',
          },
        ],
        undefined,
        { stores },
      );

      // Moved contact updated in place from ab_1 -> ab_2 (resetting groupIds) while deleted
      // contact & deleted book were evicted from both bulk cache and FTS5.
      const remainingContacts = await stores.search.searchContacts('alpha');
      expect(remainingContacts.map((c) => c.contactId).sort()).toEqual([
        'cnt_group_member',
        'cnt_move_me',
      ]);
      const stayingContact = remainingContacts.find((c) => c.contactId === 'cnt_group_member');
      const movedContact = remainingContacts.find((c) => c.contactId === 'cnt_move_me');
      expect(stayingContact?.addressBookId).toBe('ab_1');
      expect(stayingContact?.groupIds).toEqual(['grp_keep']);
      expect(movedContact?.addressBookId).toBe('ab_2');
      expect(movedContact?.groupIds).toEqual([]);
      expect(
        (await stores.search.searchContacts('alpha', { addressBookId: 'ab_1' })).map(
          (c) => c.contactId,
        ),
      ).toEqual(['cnt_group_member']);
      expect(
        (await stores.search.searchContacts('alpha', { addressBookId: 'ab_2' })).map(
          (c) => c.contactId,
        ),
      ).toEqual(['cnt_move_me']);
      expect(await stores.search.searchContacts('alpha', { groupId: 'grp_doomed' })).toEqual([]);
      expect(await stores.search.searchContacts('alpha', { groupId: 'grp_1' })).toEqual([]);

      expect(await stores.contacts.readContact('cnt_delete_me')).toBeNull();
      expect(await stores.contacts.readContact('cnt_book_deleted')).toBeNull();
      expect(await stores.contacts.readContact('cnt_move_me')).toMatchObject({
        contactId: 'cnt_move_me',
        addressBookId: 'ab_2',
        groupIds: [],
      });
      expect(await stores.contacts.readContact('cnt_group_member')).toMatchObject({
        contactId: 'cnt_group_member',
        addressBookId: 'ab_1',
        groupIds: ['grp_keep'],
      });

      expect((await listRecentOpenedItems(store)).map((i) => i.itemId)).toEqual([
        'cnt_group_member',
      ]);
      expect(queryClient.getQueryState(['contacts', 'list'])?.isInvalidated).toBe(true);
    } finally {
      queryClient.clear();
      await dispose();
      await store.close();
    }
  });

  it('preserves grouped Unified View rows with empty folder_id on sync upserts (Spec #26) and supports offline filter-only Mail search (Spec #31)', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-filter.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailConversationsFromSummaries(
        store,
        [
          {
            id: 'thr_unified',
            latest_message_id: 'msg_unified',
            account_id: 'acc_1',
            subject: 'Unified view digest',
            participants: [{ name: 'Sam', address: 'sam@example.test' }],
            snippet: 'Unread summary',
            latest_at: '2026-12-19T10:00:00.000Z',
            sort_at: '2026-12-19T10:00:00.000Z',
            is_read: false,
            is_flagged: true,
            has_attachments: true,
          },
        ],
        { folderId: '' },
      );

      // Ordinary sync upsert carrying parent_id='fld_inbox' must NOT evict the folder_id='' row.
      await reconcileSearchIndexForSyncChanges(store, [
        {
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_unified',
          parent_id: 'fld_inbox',
          op: 'upsert',
        },
      ]);

      const afterSync = await searchMailOffline(store, 'digest');
      expect(afterSync.map((h) => h.messageId)).toEqual(['msg_unified']);

      // Filter-only offline search (empty text query + unread/starred/attachment filters) returns matches.
      const unreadOnly = await searchMailOffline(store, '', { unreadOnly: true });
      expect(unreadOnly.map((h) => h.messageId)).toEqual(['msg_unified']);

      const starredWithAttachment = await searchMailOffline(store, '', {
        starredOnly: true,
        hasAttachmentsOnly: true,
      });
      expect(starredWithAttachment.map((h) => h.messageId)).toEqual(['msg_unified']);
    } finally {
      await store.close();
    }
  });

  it('indexes Calendar events and occurrences with diacritic-folded FTS5, calendar/date-range filters, and eviction', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-calendar.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertCalendarEventsFromDocuments(
        store,
        [
          {
            id: 'evt_cafe',
            calendar_id: 'cal_work',
            summary: 'Café kickoff & résumé review',
            location: 'Zürich Studio Room B',
            description: 'Review Q4 milestones with the design team.',
            attendees: ['Renée Müller <renee@studio-nord.example>'],
            start: '2026-12-20T14:00:00Z',
            end: '2026-12-20T15:00:00Z',
            wall_start: '2026-12-20T09:00:00',
            wall_end: '2026-12-20T10:00:00',
            timezone: 'America/New_York',
            recurring: false,
            etag: '"evt_cafe-1"',
          },
          {
            id: 'evt_retreat',
            calendar_id: 'cal_personal',
            summary: 'Alpine Retreat',
            location: 'Chamonix',
            description: 'Annual winter cabin stay.',
            attendees: [],
            start: '2026-12-24',
            end: '2026-12-27',
            wall_start: '2026-12-24',
            wall_end: '2026-12-27',
            recurring: false,
            etag: '"evt_retreat-1"',
          },
        ],
        {
          calendarNameById: {
            cal_work: 'Work',
            cal_personal: 'Personal',
          },
        },
      );

      // Re-hydrating evt_cafe via summary/occurrence with the SAME etag keeps richer location/attendees/description.
      await upsertCalendarOccurrences(
        store,
        [
          {
            id: 'evt_cafe',
            calendar_id: 'cal_work',
            summary: 'Café kickoff & résumé review',
            start: '2026-12-20T14:00:00Z',
            end: '2026-12-20T15:00:00Z',
            recurring: false,
            etag: '"evt_cafe-1"',
          },
          {
            id: 'evt_occ_only',
            calendar_id: 'cal_work',
            summary: 'Solstice Sync',
            start: '2026-12-21T16:00:00Z',
            end: '2026-12-21T16:30:00Z',
            recurring: true,
            recurrence_id: '2026-12-21T16:00:00Z',
            etag: '"evt_occ_only-1"',
            occurrence_details: {
              location: 'Boardroom 4',
              description: 'Weekly solstice sync',
              attendees: ['claire@solstice.example'],
            },
          },
          {
            id: 'evt_occ_only',
            calendar_id: 'cal_work',
            summary: 'Solstice Sync',
            start: '2026-12-28T16:00:00Z',
            end: '2026-12-28T16:30:00Z',
            recurring: true,
            recurrence_id: '2026-12-28T16:00:00Z',
            etag: '"evt_occ_only-1"',
            occurrence_details: {
              location: 'Boardroom 4',
              description: 'Weekly solstice sync',
              attendees: ['claire@solstice.example'],
            },
          },
        ],
        { calendarNameById: new Map([['cal_work', 'Work']]) },
      );

      // Diacritic-folded summary, location, attendee, and description queries match.
      expect((await searchCalendarOffline(store, 'cafe resume')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'zurich')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'renee muller')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'milestones')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);

      // Multiple cached occurrences with identical text deduplicate to one hit per series.
      const solsticeNoRange = await searchCalendarOffline(store, 'solstice');
      expect(solsticeNoRange.map((h) => h.eventId)).toEqual(['evt_occ_only']);

      // Date range selects the matching cached occurrence in range.
      const solsticeLateDec = await searchCalendarOffline(store, 'solstice', {
        start: '2026-12-27',
        end: '2026-12-30',
        timezone: 'UTC',
      });
      expect(solsticeLateDec).toHaveLength(1);
      expect(solsticeLateDec[0]?.start).toBe('2026-12-28T16:00:00Z');
      expect(solsticeLateDec[0]?.recurrenceId).toBe('2026-12-28T16:00:00Z');

      // Multi-day all-day event overlaps middle day (2026-12-25) and stops before exclusive end (2026-12-27).
      expect(
        (
          await searchCalendarOffline(store, 'retreat', {
            start: '2026-12-25',
            end: '2026-12-26',
            timezone: 'UTC',
          })
        ).map((h) => h.eventId),
      ).toEqual(['evt_retreat']);
      expect(
        await searchCalendarOffline(store, 'retreat', {
          start: '2026-12-27',
          end: '2026-12-28',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Calendar filter + filter-only (empty query) search.
      expect(
        (await searchCalendarOffline(store, '', { calendarId: 'cal_personal' })).map(
          (h) => h.eventId,
        ),
      ).toEqual(['evt_retreat']);
      expect(await searchCalendarOffline(store, '')).toEqual([]);

      // Updating an event replaces FTS5 text cleanly.
      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_cafe',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Renamed roadmap sync',
          start: '2026-12-20T14:00:00Z',
          end: '2026-12-20T15:00:00Z',
        },
      ]);
      expect(await searchCalendarOffline(store, 'cafe')).toEqual([]);
      expect((await searchCalendarOffline(store, 'roadmap')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);

      // Explicit eviction by eventId and by calendarId.
      expect(await evictCalendarSearchItems(store, ['evt_occ_only'])).toBe(2);
      expect(await searchCalendarOffline(store, 'solstice')).toEqual([]);
      expect(await evictCalendarSearchItemsByCalendar(store, 'cal_work')).toBe(1);
      expect(await searchCalendarOffline(store, 'roadmap')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('expands repeating Calendar events via calendar-primitives/recurrence when filtering offline by date range', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-calendar-recur.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertCalendarEventsFromDocuments(store, [
        {
          id: 'evt_weekly_standup',
          calendar_id: 'cal_work',
          summary: 'Engineering Standup',
          start: '2026-01-05T14:00:00Z', // Monday 09:00 America/New_York (EST)
          end: '2026-01-05T14:30:00Z',
          wall_start: '2026-01-05T09:00:00',
          wall_end: '2026-01-05T09:30:00',
          timezone: 'America/New_York',
          recurring: true,
          recurrence: {
            frequency: 'weekly',
            interval: 2,
            weekdays: ['MO', 'WE'],
          },
          etag: '"evt_weekly_standup-1"',
        },
        {
          id: 'evt_monthly_31',
          calendar_id: 'cal_work',
          summary: 'Month-End Close',
          start: '2026-01-31',
          end: '2026-02-01',
          wall_start: '2026-01-31',
          wall_end: '2026-02-01',
          recurring: true,
          recurrence: {
            frequency: 'monthly',
            monthly_by: 'date',
          },
          etag: '"evt_monthly_31-1"',
        },
        {
          id: 'evt_monthly_weekday',
          calendar_id: 'cal_work',
          summary: 'Board Governance',
          start: '2026-01-13T15:00:00Z', // 2nd Tuesday of Jan 2026
          end: '2026-01-13T16:00:00Z',
          wall_start: '2026-01-13T15:00:00',
          wall_end: '2026-01-13T16:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: {
            frequency: 'monthly',
            monthly_by: 'weekday',
          },
          etag: '"evt_monthly_weekday-1"',
        },
        {
          id: 'evt_count_limited',
          calendar_id: 'cal_work',
          summary: 'Onboarding Sprint',
          start: '2026-03-01',
          end: '2026-03-02',
          wall_start: '2026-03-01',
          wall_end: '2026-03-02',
          recurring: true,
          recurrence: {
            frequency: 'daily',
            count: 3,
          },
          etag: '"evt_count_limited-1"',
        },
        {
          id: 'evt_until_limited',
          calendar_id: 'cal_personal',
          summary: 'Guitar Lesson',
          start: '2026-04-02',
          end: '2026-04-03',
          wall_start: '2026-04-02',
          wall_end: '2026-04-03',
          recurring: true,
          recurrence: {
            frequency: 'weekly',
            until: '2026-04-16',
          },
          etag: '"evt_until_limited-1"',
        },
        {
          id: 'evt_yearly_ical',
          calendar_id: 'cal_personal',
          summary: 'Founding Anniversary',
          start: '2024-02-29',
          end: '2024-03-01',
          wall_start: '2024-02-29',
          wall_end: '2024-03-01',
          recurring: true,
          icalendar:
            'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=YEARLY\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"evt_yearly_ical-1"',
        },
      ]);

      // Bi-weekly MO/WE standup: Jan 5 & 7 (week 0), skip week 1 (Jan 12 & 14), hit week 2 (Jan 19 & 21).
      expect(
        await searchCalendarOffline(store, 'standup', {
          start: '2026-01-12',
          end: '2026-01-16',
          timezone: 'America/New_York',
        }),
      ).toEqual([]);

      const standupJan21 = await searchCalendarOffline(store, 'standup', {
        start: '2026-01-20',
        end: '2026-01-22',
        timezone: 'America/New_York',
      });
      expect(standupJan21).toHaveLength(1);
      expect(standupJan21[0]?.eventId).toBe('evt_weekly_standup');
      expect(standupJan21[0]?.start).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.recurrenceId).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.start).not.toMatch(/\.\d+Z$/);
      expect(standupJan21[0]?.recurrenceId).not.toMatch(/\.\d+Z$/);

      // DST check: after US spring-forward (Mar 8, 2026), 09:00 America/New_York is 13:00Z (EDT), not 14:00Z.
      const standupEdt = await searchCalendarOffline(store, 'standup', {
        start: '2026-03-16',
        end: '2026-03-17',
        timezone: 'America/New_York',
      });
      expect(standupEdt).toHaveLength(1);
      expect(standupEdt[0]?.start).toBe('2026-03-16T13:00:00Z');
      expect(standupEdt[0]?.recurrenceId).toBe('2026-03-16T13:00:00Z');

      // Monthly on the 31st skips February and hits March 31.
      expect(
        await searchCalendarOffline(store, 'Month-End', {
          start: '2026-02-01',
          end: '2026-03-01',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      const mar31 = await searchCalendarOffline(store, 'Month-End', {
        start: '2026-03-31',
        end: '2026-04-01',
        timezone: 'UTC',
      });
      expect(mar31).toHaveLength(1);
      expect(mar31[0]?.start).toBe('2026-03-31');

      // Monthly on the 2nd Tuesday hits Feb 10, 2026.
      const febBoard = await searchCalendarOffline(store, 'Governance', {
        start: '2026-02-10',
        end: '2026-02-11',
        timezone: 'UTC',
      });
      expect(febBoard).toHaveLength(1);
      expect(febBoard[0]?.start).toBe('2026-02-10T15:00:00Z');

      // Count-limited daily rule (Mar 1, 2, 3) matches Mar 3 but NOT Mar 4.
      expect(
        (
          await searchCalendarOffline(store, 'Onboarding', {
            start: '2026-03-03',
            end: '2026-03-04',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-03']);
      expect(
        await searchCalendarOffline(store, 'Onboarding', {
          start: '2026-03-04',
          end: '2026-03-10',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Until-limited weekly rule matches Apr 16 (inclusive) but NOT Apr 23.
      expect(
        (
          await searchCalendarOffline(store, 'Guitar', {
            start: '2026-04-16',
            end: '2026-04-17',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-04-16']);
      expect(
        await searchCalendarOffline(store, 'Guitar', {
          start: '2026-04-23',
          end: '2026-04-24',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Yearly Feb 29 (parsed from RRULE in icalendar) skips non-leap 2026 and hits leap 2028.
      expect(
        await searchCalendarOffline(store, 'Anniversary', {
          start: '2026-02-01',
          end: '2026-03-05',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        (
          await searchCalendarOffline(store, 'Anniversary', {
            start: '2028-02-29',
            end: '2028-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2028-02-29']);

      // Imported BYDAY=-1FR (last Friday of every month) starting 2026-01-30 (5th Friday)
      // hits 2026-02-27 (4th/last Friday of Feb) and 2026-03-27 (4th/last Friday of Mar).
      await upsertCalendarEventsFromDocuments(store, [
        {
          id: 'evt_last_friday',
          calendar_id: 'cal_work',
          summary: 'Last Friday Demo',
          start: '2026-01-30',
          end: '2026-01-31',
          wall_start: '2026-01-30',
          wall_end: '2026-01-31',
          recurring: true,
          icalendar:
            'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"evt_last_friday-1"',
        },
        // Series with EXDATE (deleted occurrence on Dec 14) and RECURRENCE-ID override (Dec 21 moved to Dec 23).
        {
          id: 'evt_exdate_override',
          calendar_id: 'cal_work',
          summary: 'Weekly Operations Sync',
          start: '2026-12-07T14:00:00Z',
          end: '2026-12-07T15:00:00Z',
          wall_start: '2026-12-07T14:00:00',
          wall_end: '2026-12-07T15:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: { frequency: 'weekly', weekdays: ['MO'] },
          icalendar: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'DTSTART:20261207T140000Z',
            'DTEND:20261207T150000Z',
            'RRULE:FREQ=WEEKLY;BYDAY=MO',
            'EXDATE:20261214T140000Z',
            'SUMMARY:Weekly Operations Sync',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'RECURRENCE-ID:20261221T140000Z',
            'DTSTART:20261223T160000Z',
            'DTEND:20261223T170000Z',
            'SUMMARY:Weekly Operations Sync (Moved)',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
          etag: '"evt_exdate_override-1"',
        },
      ]);

      expect(
        (
          await searchCalendarOffline(store, 'Last Friday', {
            start: '2026-02-01',
            end: '2026-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-02-27']);
      expect(
        (
          await searchCalendarOffline(store, 'Last Friday', {
            start: '2026-03-01',
            end: '2026-04-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-27']);

      // Deleted (EXDATE) Dec 14 slot does NOT appear.
      expect(
        await searchCalendarOffline(store, 'Operations Sync', {
          start: '2026-12-14',
          end: '2026-12-15',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      // Original Dec 21 slot overridden by RECURRENCE-ID does NOT appear on Dec 21.
      expect(
        await searchCalendarOffline(store, 'Operations Sync', {
          start: '2026-12-21',
          end: '2026-12-22',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      // Moved override DOES appear on Dec 23 with its original recurrenceId.
      const movedHit = await searchCalendarOffline(store, 'Operations Sync', {
        start: '2026-12-23',
        end: '2026-12-24',
        timezone: 'UTC',
      });
      expect(movedHit).toHaveLength(1);
      expect(movedHit[0]).toMatchObject({
        eventId: 'evt_exdate_override',
        start: '2026-12-23T16:00:00Z',
        recurrenceId: '2026-12-21T14:00:00Z',
        summary: 'Weekly Operations Sync (Moved)',
      });
      // Subsequent normal slot (Dec 28) still expands cleanly.
      const dec28Hit = await searchCalendarOffline(store, 'Operations Sync', {
        start: '2026-12-28',
        end: '2026-12-29',
        timezone: 'UTC',
      });
      expect(dec28Hit).toHaveLength(1);
      expect(dec28Hit[0]?.start).toBe('2026-12-28T14:00:00Z');
    } finally {
      await store.close();
    }
  });

  it('reconciles Calendar tombstones/moves via sync invalidation and invalidates Mail sender-photos on Contacts changes', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-sync-wave2.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const queryClient = new QueryClient();

    try {
      // Contacts changes must invalidate Mail sender-photos so updated Contact avatars refresh immediately.
      expect(
        defaultQueryKeysForChange({
          seq: 1,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_1',
          op: 'upsert',
        }),
      ).toEqual(
        expect.arrayContaining([['contacts'], ['calendar-birthdays'], ['mail', 'sender-photos']]),
      );

      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_delete',
          calendarId: 'cal_1',
          summary: 'Delta event delete',
          start: '2026-12-20T10:00:00Z',
          end: '2026-12-20T11:00:00Z',
          etag: '"evt_delete-1"',
        },
        {
          eventId: 'evt_move',
          calendarId: 'cal_1',
          summary: 'Delta event move',
          start: '2026-12-20T11:00:00Z',
          end: '2026-12-20T12:00:00Z',
          etag: '"evt_move-1"',
        },
        {
          eventId: 'evt_edited',
          calendarId: 'cal_1',
          summary: 'Delta event edited remotely',
          start: '2026-12-20T12:00:00Z',
          end: '2026-12-20T13:00:00Z',
          etag: '"evt_edited-1"',
        },
        {
          eventId: 'evt_keep',
          calendarId: 'cal_1',
          summary: 'Delta event stays',
          start: '2026-12-20T13:00:00Z',
          end: '2026-12-20T14:00:00Z',
          etag: '"evt_keep-1"',
        },
        {
          eventId: 'evt_in_doomed_cal',
          calendarId: 'cal_doomed',
          summary: 'Delta doomed calendar event',
          start: '2026-12-20T14:00:00Z',
          end: '2026-12-20T15:00:00Z',
          etag: '"evt_in_doomed_cal-1"',
        },
        {
          eventId: 'evt_trash_restored',
          calendarId: 'cal_1',
          summary: 'Delta restored from trash',
          start: '2026-12-20T15:00:00Z',
          end: '2026-12-20T16:00:00Z',
          etag: '"evt_trash_restored-1"',
        },
      ]);

      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_delete',
        title: 'Delta event delete',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_keep',
        title: 'Delta event stays',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_trash_restored',
        title: 'Delta restored from trash',
      });

      queryClient.setQueryData(['calendar', 'occurrences'], []);
      queryClient.setQueryData(['mail', 'sender-photos', 'alice@example.test'], { url: '/photo' });

      // Reconcile Calendar deltas directly through `stores.reconcileSyncChanges` via `options.stores`.
      const stores = createStoresForCache(store);

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_delete',
            parent_id: 'cal_1',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_move',
            parent_id: 'cal_2',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_edited',
            parent_id: 'cal_1',
            etag: '"evt_edited-2"',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_keep',
            parent_id: 'cal_1',
            etag: '"evt_keep-1"',
            op: 'upsert',
          },
          {
            seq: 5,
            pillar: 'calendar',
            resource_type: 'calendar',
            resource_id: 'cal_doomed',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'calendar',
            resource_type: 'calendar_trash',
            resource_id: 'evt_trash_restored',
            op: 'delete',
          },
          {
            seq: 7,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_photo',
            parent_id: 'ab_1',
            op: 'upsert',
          },
        ],
        undefined,
        { stores },
      );

      // `calendar_trash` delete (emitted on restore/purge/empty-trash) must NOT wipe a restored live event.
      expect((await searchCalendarOffline(store, 'delta')).map((h) => h.eventId).sort()).toEqual([
        'evt_keep',
        'evt_trash_restored',
      ]);

      expect((await listRecentOpenedItems(store)).map((i) => i.itemId).sort()).toEqual([
        'evt_keep',
        'evt_trash_restored',
      ]);

      expect(queryClient.getQueryState(['calendar', 'occurrences'])?.isInvalidated).toBe(true);
      expect(
        queryClient.getQueryState(['mail', 'sender-photos', 'alice@example.test'])?.isInvalidated,
      ).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('indexes Mail snippet text, full Note Markdown, and Drive names/paths/tags in cache.db v5 FTS5 and reconciles Notes/Drive tombstones and moves', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-v4-fts5.db'),
      driver,
    });
    const queryClient = new QueryClient();

    try {
      // 1. Mail snippet FTS5: word "boat" appears ONLY in snippet (not subject or sender).
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_boat',
          threadId: 'thr_boat',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Weekend plans',
          senderName: 'Sam Rivera',
          senderAddress: 'sam@example.test',
          snippet: 'Remember to bring life jackets for the boat on Saturday morning.',
          date: '2026-12-20T09:00:00Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect((await searchMailOffline(store, 'boat')).map((h) => h.messageId)).toEqual([
        'msg_boat',
      ]);

      // Updating snippet replaces FTS tokens cleanly.
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_boat',
          threadId: 'thr_boat',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Weekend plans',
          senderName: 'Sam Rivera',
          senderAddress: 'sam@example.test',
          snippet: 'Switched plans to mountain hiking trail.',
          date: '2026-12-20T09:05:00Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect(await searchMailOffline(store, 'boat')).toEqual([]);
      expect((await searchMailOffline(store, 'hiking')).map((h) => h.messageId)).toEqual([
        'msg_boat',
      ]);

      // 2. Notes FTS5: full body text, tags, paths, and filters.
      await upsertNotesOfflineText(store, [
        {
          noteId: 'nt_harbor',
          title: 'Harbor Maintenance',
          name: 'Harbor Maintenance.md',
          path: 'Notes/Marine/Harbor Maintenance.md',
          relPath: 'Marine/Harbor Maintenance.md',
          parentId: 'fld_marine',
          noteFolderId: 'fld_notes',
          pinned: true,
          tags: ['sailing/rigging', 'ops'],
          content:
            '# Harbor Maintenance\nInspect the keel bolts and bilge pump before spring launch.',
          etag: '"nt-1"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          noteId: 'nt_delete',
          title: 'Temporary Scratch',
          name: 'Temporary Scratch.md',
          path: 'Notes/Marine/Temporary Scratch.md',
          parentId: 'fld_marine',
          noteFolderId: 'fld_notes',
          pinned: false,
          tags: ['temp'],
          content: 'Disposable note about keel paint.',
          etag: '"nt-2"',
          modifiedAt: '2026-12-19T10:00:00Z',
        },
      ]);

      expect((await searchNotesOffline(store, 'bilge pump')).map((h) => h.noteId)).toEqual([
        'nt_harbor',
      ]);
      expect(
        (await searchNotesOffline(store, '', { tag: 'sailing', pinnedOnly: true })).map(
          (h) => h.noteId,
        ),
      ).toEqual(['nt_harbor']);

      // 3. Drive FTS5: names, paths, tags, extensions, and hidden exclusion.
      await upsertDriveItemsFromListing(store, [
        {
          id: 'fld_marine',
          kind: 'folder',
          name: 'Marine',
          path: 'Projects/Marine',
          size_bytes: 0,
          starred: false,
          hidden: false,
          tags: ['ops'],
        },
        {
          id: 'drv_manual',
          parent_id: 'fld_marine',
          kind: 'file',
          name: 'Outboard-Manual.pdf',
          path: 'Projects/Marine/Outboard-Manual.pdf',
          size_bytes: 4096,
          starred: true,
          hidden: false,
          tags: ['marine/engine'],
          modified_at: '2026-12-20T08:00:00Z',
        },
        {
          id: 'drv_hidden',
          parent_id: 'fld_marine',
          kind: 'file',
          name: '.outboard-secret.pdf',
          path: 'Projects/Marine/.outboard-secret.pdf',
          size_bytes: 128,
          starred: false,
          hidden: true,
          tags: [],
        },
        {
          id: 'drv_move',
          parent_id: 'fld_marine',
          kind: 'file',
          name: 'Rigging-Spec.xlsx',
          path: 'Projects/Marine/Rigging-Spec.xlsx',
          size_bytes: 2048,
          starred: false,
          hidden: false,
          tags: ['rigging'],
        },
      ]);

      // Hidden dotfiles excluded by default, included when includeHidden=true.
      expect((await searchDriveOffline(store, 'outboard')).map((h) => h.itemId)).toEqual([
        'drv_manual',
      ]);
      expect(
        (await searchDriveOffline(store, 'outboard', { includeHidden: true }))
          .map((h) => h.itemId)
          .sort(),
      ).toEqual(['drv_hidden', 'drv_manual']);
      expect(
        (await searchDriveOffline(store, '', { tag: 'marine', starredOnly: true })).map(
          (h) => h.itemId,
        ),
      ).toEqual(['drv_manual']);

      // Unified search covers all 6 scopes including notes & drive.
      const unified = await searchOfflineUnified(store, 'rigging');
      expect(unified.notes.map((n) => n.noteId)).toEqual(['nt_harbor']);
      expect(unified.drive.map((d) => d.itemId)).toEqual(['drv_move']);

      // 4. Delta sync invalidation & tombstones for Notes and Drive:
      await recordRecentOpenedItem(store, {
        pillar: 'notes',
        itemId: 'nt_delete',
        title: 'Temporary Scratch',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'drive',
        itemId: 'drv_manual',
        title: 'Outboard-Manual.pdf',
      });

      queryClient.setQueryData(['notes', 'list'], []);
      queryClient.setQueryData(['drive', 'list'], []);
      const stores = createStoresForCache(store);

      await invalidateQueriesForChanges(
        queryClient,
        [
          // Unpinning a note (`note_pin` delete) toggles `pinned` in place without deleting the note!
          {
            seq: 1,
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_harbor',
            op: 'delete',
          },
          // Moving `nt_delete` to Trash (`trash_item` upsert) evicts it + its recent item.
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'nt_delete',
            op: 'upsert',
          },
          // Moving `drv_move` to another folder (`parent_id` changed) evicts stale path row.
          {
            seq: 3,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_move',
            parent_id: 'fld_archive',
            op: 'upsert',
          },
          // Deleting `drv_manual` evicts it + its recent item.
          {
            seq: 4,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_manual',
            op: 'delete',
          },
        ],
        undefined,
        { stores },
      );

      expect((await getOfflineNoteText(store, 'nt_harbor'))?.pinned).toBe(false);
      expect(await getOfflineNoteText(store, 'nt_delete')).toBeNull();
      expect(await searchNotesOffline(store, 'disposable')).toEqual([]);
      expect(await searchDriveOffline(store, 'rigging')).toEqual([]);
      expect(await searchDriveOffline(store, 'outboard')).toEqual([]);
      expect(await listRecentOpenedItems(store)).toEqual([]);
      expect(queryClient.getQueryState(['notes', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['drive', 'list'])?.isInvalidated).toBe(true);

      // Clean direct evict helpers also work cleanly.
      expect(await evictOfflineNotes(store, ['nt_harbor'])).toBe(1);
      expect(await evictDriveSearchItems(store, ['fld_marine'])).toBe(1);

      // 5. Moving a Drive file to the Workspace root omits `parent_id` (Go `omitempty`)
      //    and must still evict the stale subfolder entry; deleting an unindexed folder
      //    must cascade-evict nested subfolder notes by derived path prefix.
      await upsertDriveItemsFromListing(store, [
        {
          id: 'drv_to_root',
          parent_id: 'fld_sub',
          kind: 'file',
          name: 'MoveToRoot.pdf',
          path: 'Sub/MoveToRoot.pdf',
          size_bytes: 512,
          starred: false,
          hidden: false,
        },
      ]);
      await upsertNotesOfflineText(store, [
        {
          noteId: 'nt_direct_child',
          title: 'Direct Child',
          name: 'Direct Child.md',
          path: 'Notes/Team/Direct Child.md',
          parentId: 'fld_unindexed_team',
          noteFolderId: 'fld_notes',
          content: 'Direct child note inside deleted folder.',
          etag: '"dc-1"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          noteId: 'nt_nested_descendant',
          title: 'Nested Descendant',
          name: 'Nested Descendant.md',
          path: 'Notes/Team/Deep/Nested Descendant.md',
          parentId: 'fld_deep',
          noteFolderId: 'fld_notes',
          content: 'Deeply nested note inside deleted folder.',
          etag: '"nd-1"',
          modifiedAt: '2026-12-20T10:01:00Z',
        },
      ]);

      await reconcileSearchIndexForSyncChanges(store, [
        {
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'drv_to_root',
          // parent_id intentionally omitted (moved to Workspace root)
          op: 'upsert',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_unindexed_team',
          op: 'delete',
        },
      ]);

      expect(await searchDriveOffline(store, 'MoveToRoot')).toEqual([]);
      expect(await getOfflineNoteText(store, 'nt_direct_child')).toBeNull();
      expect(await getOfflineNoteText(store, 'nt_nested_descendant')).toBeNull();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});
