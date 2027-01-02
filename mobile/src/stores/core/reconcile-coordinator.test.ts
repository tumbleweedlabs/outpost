/** @jest-environment node */
import type { DriveItem } from '../../drive';
import { openCacheDatabase, serializeCacheFtsWrite, type CacheStore } from '../../storage/cache-db';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import type { TaskResource } from '../../tasks/types';
import { createCalendarReadThroughStore } from '../calendar';
import { createContactsReadThroughStore } from '../contacts';
import {
  createDriveReadThroughStore,
  createDriveSyncReconcileDelegate,
  upsertDriveBulkItemsTx,
  upsertDriveSearchItemsTx,
} from '../drive';
import { createMailReadThroughStore } from '../mail';
import {
  createNotesReadThroughStore,
  readNoteFromStore,
  upsertNotesOfflineTextTx,
  type NoteOfflineUpsertInput,
} from '../notes';
import { createOfflineSearchStore } from '../search';
import { createTasksReadThroughStore } from '../tasks';
import {
  coalesceSyncChanges,
  createDiskFullGuard,
  createStoreCoreBundle,
  createSyncReconcileCoordinator,
  evictDriveAndNoteSubtreeInTx,
  type StoreCoreBundle,
  type StoreSyncChange,
  type SyncReconcileStoreDelegates,
} from './index';
import {
  createDeferred,
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  flushMicrotasks,
  type StoreCoreTestContext,
} from './test-harness';

function createRealStoresForCore(core: StoreCoreBundle, ctx: StoreCoreTestContext['ctx']) {
  const mail = createMailReadThroughStore({
    core,
    userId: ctx.scope.userId,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    httpTransport: ctx.httpTransport,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
    registerSessionTeardown: ctx.registerSessionTeardown,
  });
  const calendar = createCalendarReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
  });
  const contacts = createContactsReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
  });
  const tasks = createTasksReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getPreferences: ctx.getPreferences,
  });
  const drive = createDriveReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
    registerSessionTeardown: ctx.registerSessionTeardown,
  });
  const notes = createNotesReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    registerSessionTeardown: ctx.registerSessionTeardown,
  });
  const search = createOfflineSearchStore({ cache: core.cache });
  const storeDelegates: SyncReconcileStoreDelegates = {
    mail: mail.reconcileSyncChanges,
    calendar: calendar.reconcileSyncChanges,
    contacts: contacts.reconcileSyncChanges,
    tasks: tasks.reconcileSyncChanges,
    drive: drive.reconcileSyncChanges,
    notes: notes.reconcileSyncChanges,
  };
  return { mail, calendar, contacts, tasks, drive, notes, search, storeDelegates };
}

function makeDriveItem(
  overrides: Omit<Partial<DriveItem>, 'parent_id'> &
    Pick<DriveItem, 'id' | 'name' | 'path'> & { readonly parent_id?: string | null },
): DriveItem {
  const { parent_id, ...rest } = overrides;
  return {
    kind: 'file',
    hidden: false,
    starred: false,
    size_bytes: 256,
    modified_at: '2026-12-20T10:00:00.000Z',
    ...rest,
    ...(parent_id ? { parent_id } : {}),
  };
}

function makeTaskResource(
  overrides: Partial<TaskResource> & { readonly id: string },
): TaskResource {
  const num = overrides.task_number ?? 1;
  return {
    task_number: num,
    ref: overrides.ref ?? `T-${num}`,
    column_id: overrides.column_id ?? 'col_1',
    title: overrides.title ?? overrides.id,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    is_blocked: false,
    tags: [],
    version: 1,
    etag: `"t-${num}"`,
    created_at: '2026-12-20T10:00:00.000Z',
    updated_at: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

async function seedDriveBulkItems(cache: CacheStore, items: readonly DriveItem[]): Promise<void> {
  await serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      await upsertDriveBulkItemsTx(tx, items);
    }),
  );
}

async function seedDriveSearchItems(cache: CacheStore, items: readonly DriveItem[]): Promise<void> {
  await serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      await upsertDriveSearchItemsTx(tx, items);
    }),
  );
}

async function seedNotesOffline(
  cache: CacheStore,
  items: readonly NoteOfflineUpsertInput[],
): Promise<void> {
  await serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      await upsertNotesOfflineTextTx(tx, items);
    }),
  );
}

describe('mobile/src/stores/core — SyncReconcileCoordinator (#1690)', () => {
  describe('test-harness strict storeDelegates guard (#1800)', () => {
    it('throws loudly when an unconfigured pillar receives a change while delegating configured pillars normally', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const handled: string[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            tasks: async (change) => {
              handled.push(`${change.pillar}:${change.resource_id}`);
              return { evicted: 1 };
            },
          }),
        });

        const okRes = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_ok', op: 'delete' },
        ]);
        expect(okRes.ok).toBe(true);
        expect(okRes.tasksEvicted).toBe(1);
        expect(handled).toEqual(['tasks:tsk_ok']);

        await expect(
          coordinator.reconcileSyncChanges([
            { pillar: 'notes', resource_type: 'note', resource_id: 'nt_unwired', op: 'delete' },
          ]),
        ).rejects.toThrow(
          'Unexpected SyncReconcileCoordinator change for unconfigured pillar "notes"',
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 1: synchronous markSyncTombstones & atomic-per-resource recents-before-delete', () => {
    it('fences delete/trash tombstones synchronously across all 6 Apps, excludes Stage deletes and note_pin unpins, and does not bump fence epoch on subsequent reconcileSyncChanges of the same batch', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: stores.storeDelegates,
        });

        const staleToken = h.core.fences.captureFetchToken();

        const changes: readonly StoreSyncChange[] = [
          { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_1', op: 'delete' },
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_1', op: 'delete' },
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'delete' },
          // Stage deletes move Tasks rather than deleting them — must NOT fence Tasks.
          { pillar: 'tasks', resource_type: 'column', resource_id: 'col_1', op: 'delete' },
          { pillar: 'tasks', resource_type: 'task_column', resource_id: 'col_2', op: 'delete' },
          { pillar: 'drive', resource_type: 'item', resource_id: 'drv_1', op: 'delete' },
          { pillar: 'drive', resource_type: 'trash_item', resource_id: 'drv_2', op: 'upsert' },
          { pillar: 'notes', resource_type: 'note', resource_id: 'nt_1', op: 'delete' },
          // note_pin op='delete' means unpinned, NOT deleted — must NOT fence Notes.
          { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_unpin', op: 'delete' },
        ];

        const marked = coordinator.markSyncTombstones(changes);
        expect(marked.markedCount).toBe(7);
        expect(marked.alreadyMarked).toBe(true);
        expect(marked.markEpoch).toBeGreaterThan(staleToken);

        // Stale in-flight fetches started before markSyncTombstones are fenced.
        expect(h.core.fences.isIdFenced('mail', 'msg_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('contacts', 'cnt_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('calendar', 'evt_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('tasks', 'tsk_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('drive', 'drv_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'drv_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('drive', 'drv_2', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'drv_2', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'nt_1', staleToken)).toBe(true);

        // Stage deletes and note_pin unpins are NOT fenced.
        expect(h.core.fences.isIdFenced('tasks', 'col_1', staleToken)).toBe(false);
        expect(h.core.fences.isIdFenced('tasks', 'col_2', staleToken)).toBe(false);
        expect(h.core.fences.isIdFenced('notes', 'nt_unpin', staleToken)).toBe(false);

        // A post-fence refetch triggered right after markSyncTombstones captures a newer token.
        const postFenceToken = h.core.fences.captureFetchToken();
        expect(h.core.fences.isIdFenced('tasks', 'tsk_1', postFenceToken)).toBe(false);

        // Running reconcileSyncChanges on the SAME batch must not bump the epoch past postFenceToken.
        const res = await coordinator.reconcileSyncChanges(changes);
        expect(res.ok).toBe(true);
        expect(res.skipped).toBe(false);
        expect(h.core.fences.isIdFenced('tasks', 'tsk_1', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('tasks', 'tsk_1', postFenceToken)).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('reconciles all 6 Apps with recent_opened_items deleted strictly before FTS5 rows and excludes Stage deletes from recent_opened_items cascades', async () => {
      const sqlLog: string[] = [];
      const baseDriver = createNodeSqliteDriver();
      const recordingDriver: SqliteDatabaseDriver = {
        async open(filePath: string): Promise<SqliteDatabase> {
          const inner = await baseDriver.open(filePath);
          return {
            path: inner.path,
            exec: (sql) => inner.exec(sql),
            run(sql, params) {
              sqlLog.push(sql.replace(/\s+/g, ' ').trim());
              return inner.run(sql, params);
            },
            getFirst: (sql, params) => inner.getFirst(sql, params),
            getAll: (sql, params) => inner.getAll(sql, params),
            close: () => inner.close(),
            transaction: (fn) =>
              inner.transaction(async (tx) =>
                fn({
                  exec: (sql) => tx.exec(sql),
                  run(sql, params) {
                    sqlLog.push(sql.replace(/\s+/g, ' ').trim());
                    return tx.run(sql, params);
                  },
                  getFirst: (sql, params) => tx.getFirst(sql, params),
                  getAll: (sql, params) => tx.getAll(sql, params),
                }),
              ),
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const h = await createStoreCoreTestContext();
      const { store: cache } = await openCacheDatabase({
        dbPath: `${h.tempDir}/recording-cache.db`,
        driver: recordingDriver,
      });

      const recCore = createStoreCoreBundle({
        ...h.ctx,
        storage: { cache, durable: null },
      });
      const stores = createRealStoresForCore(recCore, h.ctx);

      try {
        await stores.mail.upsertSearchItems([
          {
            messageId: 'msg_del',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'MailDeleteToken',
            date: '2026-12-20T10:00:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_fld_del',
            threadId: 'thr_2',
            accountId: 'acc_1',
            folderId: 'fld_doomed',
            subject: 'MailFolderDeleteToken',
            date: '2026-12-20T10:01:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_move',
            threadId: 'thr_3',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'MailMoveToken',
            date: '2026-12-20T10:02:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_unified_view',
            threadId: 'thr_4',
            accountId: 'acc_1',
            folderId: '',
            subject: 'MailUnifiedViewToken',
            date: '2026-12-20T10:03:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        await stores.contacts.upsertFromDetail(
          {
            id: 'cnt_del',
            address_book_id: 'ab_1',
            display_name: 'ContactDeleteToken',
            first_name: 'ContactDeleteToken',
            last_name: '',
            organization: '',
            etag: '"c-del-1"',
            details: [],
          },
          '"c-del-1"',
        );
        await stores.contacts.upsertFromDetail(
          {
            id: 'cnt_group',
            address_book_id: 'ab_1',
            display_name: 'ContactGroupToken',
            first_name: 'ContactGroupToken',
            last_name: '',
            organization: '',
            etag: '"c-grp-1"',
            details: [],
          },
          '"c-grp-1"',
        );
        await stores.contacts.setGroupMembers('grp_doomed', ['cnt_group'], {
          addressBookId: 'ab_1',
        });
        await stores.contacts.setGroupMembers('grp_keep', ['cnt_group'], {
          addressBookId: 'ab_1',
        });
        await stores.calendar.ingestSearchHits(
          [
            {
              eventId: 'evt_del',
              calendarId: 'cal_1',
              summary: 'EventDeleteToken',
              start: '2026-12-21T10:00:00Z',
            },
            {
              eventId: 'evt_keep_restored',
              calendarId: 'cal_1',
              summary: 'EventRestoredToken',
              start: '2026-12-21T11:00:00Z',
            },
          ],
          { fenceToken: stores.calendar.captureFenceToken() },
        );
        await stores.tasks.ingestSearchHits(
          [
            {
              taskId: 'tsk_parent',
              columnId: 'col_keep',
              title: 'TaskParentDeleteToken',
            },
            {
              taskId: 'tsk_child',
              parentId: 'tsk_parent',
              columnId: 'col_keep',
              title: 'TaskChildCascadeToken',
            },
            {
              taskId: 'tsk_in_deleted_stage',
              columnId: 'col_doomed',
              title: 'TaskStageDeleteToken',
            },
          ],
          { fenceToken: stores.tasks.captureFenceToken() },
        );
        await stores.notes.upsertOfflineNotes([
          {
            noteId: 'nt_pin_toggle',
            title: 'NotePinToken',
            name: 'NotePinToken.md',
            path: '/Notes/NotePinToken.md',
            pinned: true,
            content: 'Pin toggle test body',
            etag: '"n-1"',
          },
          {
            noteId: 'nt_del',
            title: 'NoteDeleteToken',
            name: 'NoteDeleteToken.md',
            path: '/Notes/NoteDeleteToken.md',
            content: 'Delete note test body',
            etag: '"n-2"',
          },
        ]);
        await seedDriveSearchItems(cache, [
          makeDriveItem({
            id: 'drv_to_root',
            parent_id: 'fld_sub',
            kind: 'file',
            name: 'DriveMoveRootToken.pdf',
            path: '/Sub/DriveMoveRootToken.pdf',
            write_etag: '"d-1"',
          }),
        ]);

        for (const rec of [
          { pillar: 'mail' as const, itemId: 'msg_del', title: 'Msg' },
          { pillar: 'mail' as const, itemId: 'msg_fld_del', title: 'MsgFld' },
          { pillar: 'contacts' as const, itemId: 'cnt_del', title: 'Cnt' },
          { pillar: 'calendar' as const, itemId: 'evt_del', title: 'Evt' },
          { pillar: 'calendar' as const, itemId: 'evt_keep_restored', title: 'EvtRestored' },
          { pillar: 'tasks' as const, itemId: 'tsk_parent', title: 'Parent' },
          { pillar: 'tasks' as const, itemId: 'tsk_child', title: 'Child' },
          { pillar: 'tasks' as const, itemId: 'tsk_in_deleted_stage', title: 'StageTask' },
          { pillar: 'notes' as const, itemId: 'nt_del', title: 'Note' },
        ]) {
          await recordRecentOpenedItem(cache, rec);
        }

        const coordinator = createSyncReconcileCoordinator({
          cache: recCore.cache,
          queue: recCore.queue,
          fences: recCore.fences,
          storeDelegates: stores.storeDelegates,
        });

        sqlLog.length = 0;

        const result = await coordinator.reconcileSyncChanges([
          { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_del', op: 'delete' },
          {
            pillar: 'mail',
            resource_type: 'mail_folder',
            resource_id: 'fld_doomed',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_move',
            parent_id: 'fld_trash',
            op: 'upsert',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_unified_view',
            parent_id: 'fld_archive',
            op: 'upsert',
          },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_del', op: 'delete' },
          {
            pillar: 'contacts',
            resource_type: 'contact_group',
            resource_id: 'grp_doomed',
            op: 'delete',
          },
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_del', op: 'delete' },
          {
            pillar: 'calendar',
            resource_type: 'calendar_trash',
            resource_id: 'evt_keep_restored',
            op: 'delete',
          },
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_parent', op: 'delete' },
          { pillar: 'tasks', resource_type: 'column', resource_id: 'col_doomed', op: 'delete' },
          {
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_pin_toggle',
            op: 'delete',
          },
          { pillar: 'notes', resource_type: 'note', resource_id: 'nt_del', op: 'delete' },
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_to_root',
            // omitted parent_id => moved to Workspace root
            op: 'upsert',
          },
        ]);

        expect(result).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 13,
          chunksCommitted: 1,
          mailEvicted: 3,
          contactsEvicted: 2,
          calendarEvicted: 1,
          tasksEvicted: 3,
          notesEvicted: 1,
          driveEvicted: 1,
          recentItemsRemoved: 7,
          mailAffectedThreadIds: [],
        });

        // Verify SQL ordering: every DELETE FROM recent_opened_items ran STRICTLY BEFORE its table delete,
        // covering BOTH Mail message delete AND Mail folder delete separately.
        const mailRecentIndices = sqlLog
          .map((sql, idx) =>
            sql.includes("DELETE FROM recent_opened_items WHERE pillar = 'mail'") ? idx : -1,
          )
          .filter((idx) => idx >= 0);
        const mailMessageDelIdx = sqlLog.findIndex((s) =>
          s.includes('DELETE FROM mail_search_items WHERE message_id'),
        );
        const mailFolderDelIdx = sqlLog.findIndex((s) =>
          s.includes('DELETE FROM mail_search_items WHERE folder_id = ?'),
        );
        expect(mailRecentIndices.length).toBeGreaterThanOrEqual(2);
        expect(mailMessageDelIdx).toBeGreaterThan(mailRecentIndices[0]!);
        const mailFolderRecentIdx = mailRecentIndices.find((idx) => idx > mailMessageDelIdx);
        expect(mailFolderRecentIdx).toBeDefined();
        expect(mailFolderDelIdx).toBeGreaterThan(mailFolderRecentIdx!);

        const pairs: readonly [string, string][] = [
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'contacts'",
            'DELETE FROM contacts_search_items',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'calendar'",
            'DELETE FROM calendar_search_items',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'tasks'",
            'DELETE FROM tasks_search_items',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'notes'",
            'DELETE FROM notes_offline_text',
          ],
        ];
        for (const [recSql, delSql] of pairs) {
          const recIdx = sqlLog.findIndex((s) => s.includes(recSql));
          const delIdx = sqlLog.findIndex((s) => s.includes(delSql));
          expect({ recSql, recIdx, delIdx }).toEqual({
            recSql,
            recIdx: expect.any(Number),
            delIdx: expect.any(Number),
          });
          expect(recIdx).toBeGreaterThanOrEqual(0);
          expect(recIdx).toBeLessThan(delIdx);
        }

        // Verify Stage delete evicted tasks_search_items WITHOUT removing recent_opened_items.
        const remainingRecents = await listRecentOpenedItems(cache);
        expect(remainingRecents.map((r) => `${r.pillar}:${r.itemId}`).sort()).toEqual([
          'calendar:evt_keep_restored',
          'tasks:tsk_in_deleted_stage',
        ]);

        // Verify search table post-state.
        expect(await stores.search.searchMail('MailDeleteToken')).toEqual([]);
        expect(await stores.search.searchMail('MailFolderDeleteToken')).toEqual([]);
        expect(await stores.search.searchMail('MailMoveToken')).toEqual([]);
        expect(await stores.search.searchMail('MailUnifiedViewToken')).toHaveLength(1);

        expect(await stores.search.searchContacts('ContactDeleteToken')).toEqual([]);
        const groupContact = await stores.search.searchContacts('ContactGroupToken');
        expect(groupContact).toHaveLength(1);
        expect(groupContact[0]?.groupIds).toEqual(['grp_keep']);

        expect(await stores.search.searchCalendar('EventDeleteToken')).toEqual([]);
        expect(await stores.search.searchCalendar('EventRestoredToken')).toHaveLength(1);

        expect(await stores.search.searchTasks('TaskParentDeleteToken')).toEqual([]);
        expect(await stores.search.searchTasks('TaskChildCascadeToken')).toEqual([]);
        expect(await stores.search.searchTasks('TaskStageDeleteToken')).toEqual([]);

        const unpinnedNote = await stores.notes.readNote('nt_pin_toggle');
        expect(unpinnedNote).not.toBeNull();
        expect(unpinnedNote?.pinned).toBe(false);
        expect(await stores.search.searchNotes('NoteDeleteToken')).toEqual([]);

        expect(await stores.search.searchDrive('DriveMoveRootToken')).toEqual([]);
      } finally {
        await recCore.queue.teardown();
        await cache.close();
        await h.cleanup();
      }
    });
  });

  describe('Slice 2: bounded chunking, foreground read interleaving, rebuild safety, teardown & disk-full outcomes', () => {
    it('runs bounded chunks yielding to foreground normal-priority reads and is idempotent on replay', async () => {
      const order: string[] = [];
      let readScheduled = false;
      let foregroundReadPromise: Promise<unknown> | null = null;
      let testCacheRef: Awaited<ReturnType<typeof createStoreCoreTestContext>>['cache'] | null =
        null;

      const h = await createStoreCoreTestContext({
        onTransactionStart: (txNumber) => {
          order.push(`tx:${txNumber}`);
          if (txNumber === 1 && !readScheduled && testCacheRef) {
            readScheduled = true;
            foregroundReadPromise = testCacheRef.withDatabase(
              async (db) => {
                await db.getFirst('SELECT 1 AS ok');
                order.push('foreground-read');
              },
              { priority: 'normal' },
            );
          }
        },
      });
      testCacheRef = h.cache;

      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        await stores.tasks.ingestSearchHits(
          Array.from({ length: 5 }, (_, i) => ({
            taskId: `tsk_chunk_${i}`,
            columnId: 'col_1',
            title: `ChunkTask_${i}`,
          })),
          { fenceToken: stores.tasks.captureFenceToken() },
        );

        h.sqlite.resetCounts();
        order.length = 0;
        readScheduled = false;
        foregroundReadPromise = null;

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 2,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            tasks: stores.tasks.reconcileSyncChanges,
          }),
        });

        const changes: readonly StoreSyncChange[] = Array.from({ length: 5 }, (_, i) => ({
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: `tsk_chunk_${i}`,
          op: 'delete',
        }));

        const first = await coordinator.reconcileSyncChanges(changes);
        await foregroundReadPromise;

        expect(first).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 5,
          chunksCommitted: 3,
          mailEvicted: 0,
          contactsEvicted: 0,
          calendarEvicted: 0,
          tasksEvicted: 5,
          notesEvicted: 0,
          driveEvicted: 0,
          recentItemsRemoved: 0,
          mailAffectedThreadIds: [],
        });

        // Foreground normal-priority read interleaved BEFORE chunk 3 (right after chunk 1).
        const readIndex = order.indexOf('foreground-read');
        const tx2Index = order.indexOf('tx:2');
        expect(readIndex).toBeGreaterThan(0);
        expect(readIndex).toBeLessThan(tx2Index);

        // Idempotent replay of the exact same batch succeeds with zero double-counted evictions.
        const replay = await coordinator.reconcileSyncChanges(changes);
        expect(replay).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 5,
          chunksCommitted: 3,
          mailEvicted: 0,
          contactsEvicted: 0,
          calendarEvicted: 0,
          tasksEvicted: 0,
          notesEvicted: 0,
          driveEvicted: 0,
          recentItemsRemoved: 0,
          mailAffectedThreadIds: [],
        });
      } finally {
        await h.cleanup();
      }
    });

    it('stops cleanly and reflects stale_generation, disk_full, aborted, and teardown in ReconcileSyncChangesResult', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 2,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            tasks: stores.tasks.reconcileSyncChanges,
          }),
        });

        // 1. Stale generation captured before cache.rebuild().
        const staleGen = h.core.queue.captureGeneration();
        await h.cache.rebuild();
        await stores.tasks.ingestSearchHits(
          [{ taskId: 'tsk_fresh', columnId: 'col_1', title: 'FreshTaskSurvives' }],
          { fenceToken: stores.tasks.captureFenceToken() },
        );
        const staleRes = await coordinator.reconcileSyncChanges(
          [{ pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_fresh', op: 'delete' }],
          { expectedGeneration: staleGen },
        );
        expect(staleRes.ok).toBe(false);
        expect(staleRes.skipped).toBe(true);
        expect(staleRes.stoppedReason).toBe('stale_generation');
        expect(staleRes.chunksCommitted).toBe(0);
        expect(await stores.search.searchTasks('FreshTaskSurvives')).toHaveLength(1);

        // 2. Disk-full on chunk 2: chunk 1 commits, chunk 2 fails cleanly, stateless recovery works after.
        await stores.tasks.ingestSearchHits(
          [
            { taskId: 'tsk_df_1', columnId: 'col_1', title: 'DiskFullOne' },
            { taskId: 'tsk_df_2', columnId: 'col_1', title: 'DiskFullTwo' },
            { taskId: 'tsk_df_3', columnId: 'col_1', title: 'DiskFullThree' },
          ],
          { fenceToken: stores.tasks.captureFenceToken() },
        );
        const sqliteFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          errcode: 13,
        });
        h.sqlite.resetCounts();
        h.sqlite.failOnTransactionNumber(2, sqliteFullErr);

        const dfRes = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df_1', op: 'delete' },
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df_2', op: 'delete' },
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df_3', op: 'delete' },
        ]);
        expect(dfRes.ok).toBe(false);
        expect(dfRes.skipped).toBe(true);
        expect(dfRes.stoppedReason).toBe('disk_full');
        expect(dfRes.error).toBe(sqliteFullErr);
        expect(dfRes.chunksCommitted).toBe(1);
        expect(dfRes.processedCount).toBe(2);
        expect(dfRes.tasksEvicted).toBe(2);
        expect(h.diskFullErrors).toEqual([sqliteFullErr]);
        // Chunk 2's item was NOT evicted yet.
        expect(await stores.search.searchTasks('DiskFullThree')).toHaveLength(1);

        // Stateless recovery: subsequent call succeeds once space returns.
        const recovered = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df_3', op: 'delete' },
        ]);
        expect(recovered.ok).toBe(true);
        expect(recovered.skipped).toBe(false);
        expect(recovered.tasksEvicted).toBe(1);
        expect(await stores.search.searchTasks('DiskFullThree')).toEqual([]);

        // 3. Pre-aborted AbortSignal skips cleanly.
        const abortController = new AbortController();
        abortController.abort();
        const abortedRes = await coordinator.reconcileSyncChanges(
          [{ pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_fresh', op: 'delete' }],
          { signal: abortController.signal },
        );
        expect(abortedRes.ok).toBe(false);
        expect(abortedRes.skipped).toBe(true);
        expect(abortedRes.stoppedReason).toBe('aborted');
      } finally {
        await h.cleanup();
      }
    });

    it('cancels queued reconciliation and drains active reconciliation strictly before storage.close() on session teardown', async () => {
      const h = await createStoreCoreTestContext();
      const activeEntered = createDeferred();
      const releaseActive = createDeferred();
      try {
        const drainingCoordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            tasks: async () => {
              h.events.push('reconcile:active:start');
              activeEntered.resolve();
              await releaseActive.promise;
              h.events.push('reconcile:active:end');
              return { evicted: 0 };
            },
          }),
        });

        const activePromise = drainingCoordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_active', op: 'delete' },
        ]);
        await activeEntered.promise;

        const queuedPromise = drainingCoordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_queued', op: 'delete' },
        ]);

        const teardownPromise = h.runSessionTeardown();
        await flushMicrotasks();

        // Queued unstarted call cancelled immediately with 'teardown'; storage.close() waits on active tx.
        const queuedRes = await queuedPromise;
        expect(queuedRes.ok).toBe(false);
        expect(queuedRes.skipped).toBe(true);
        expect(queuedRes.stoppedReason).toBe('teardown');
        expect(h.events).not.toContain('storage:close');

        releaseActive.resolve();
        await activePromise;
        await teardownPromise;

        expect(h.events.indexOf('reconcile:active:end')).toBeLessThan(
          h.events.indexOf('storage:close'),
        );
      } finally {
        releaseActive.resolve();
        await h.cleanup();
      }
    });
  });

  describe('Slice 3: concurrent multi-chunk FTS5 upsert & coordinator serialization race test', () => {
    it('prevents a concurrent multi-chunk FTS5 upsert from resurrecting a row deleted by the coordinator (and never deadlocks)', async () => {
      let coordinatorPromise: ReturnType<
        ReturnType<typeof createSyncReconcileCoordinator>['reconcileSyncChanges']
      > | null = null;
      let triggerCoordinator: (() => void) | null = null;

      const h = await createStoreCoreTestContext({
        onTransactionStart: (txNumber) => {
          // `mail.upsertSearchItems` writes 40 items in 2 chunks of 25 (tx 1 = 0..24, tx 2 = 25..39).
          // As soon as chunk 1 enters SQLite, fire the coordinator delete for `msg_35` (which lives in chunk 2!).
          if (txNumber === 1 && triggerCoordinator) {
            const fire = triggerCoordinator;
            triggerCoordinator = null;
            fire();
          }
        },
      });

      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        await recordRecentOpenedItem(h.cache, {
          pillar: 'mail',
          itemId: 'msg_35',
          title: 'RaceTargetMessage',
        });

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: stores.mail.reconcileSyncChanges,
          }),
        });

        const searchItems = Array.from({ length: 40 }, (_, i) => ({
          messageId: `msg_${i}`,
          threadId: `thr_${i}`,
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: i === 35 ? 'DoomedRaceSubjectToken' : `SurvivingRaceSubject_${i}`,
          date: '2026-12-20T10:00:00Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        }));

        h.sqlite.resetCounts();
        triggerCoordinator = () => {
          coordinatorPromise = coordinator.reconcileSyncChanges([
            {
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_35',
              op: 'delete',
            },
          ]);
        };

        // Run multi-chunk store FTS5 upsert concurrently with coordinator delete tombstone.
        const upsertRes = await stores.mail.upsertSearchItems(searchItems);
        expect(upsertRes.ok).toBe(true);
        expect(upsertRes.writtenCount).toBe(39);
        expect(upsertRes.skippedFencedCount).toBe(1);
        expect(coordinatorPromise).not.toBeNull();
        const reconcileRes = await coordinatorPromise!;

        expect(reconcileRes.ok).toBe(true);
        // Chunk 2 skipped `msg_35` via tombstone fence, so zero rows needed SQLite deletion in reconcile.
        expect(reconcileRes.mailEvicted).toBe(0);
        expect(reconcileRes.recentItemsRemoved).toBe(1);

        // `msg_35` was NEVER resurrected by chunk 2 of the concurrent upsert.
        expect(await stores.search.searchMail('DoomedRaceSubjectToken')).toEqual([]);
        expect(await listRecentOpenedItems(h.cache)).toEqual([]);

        // All 39 surviving rows from both chunk 1 and chunk 2 remain intact.
        expect(await stores.search.searchMail('SurvivingRaceSubject_0')).toHaveLength(1);
        expect(await stores.search.searchMail('SurvivingRaceSubject_39')).toHaveLength(1);
        const totalRows = await h.cache.withDatabase(async (db) => {
          const row = await db.getFirst<{ count: number }>(
            'SELECT COUNT(*) AS count FROM mail_search_items',
          );
          return row?.count ?? 0;
        });
        expect(totalRows).toBe(39);

        // Reverse direction: coordinator holds FTS lane across chunks while another FTS writer queues behind it.
        const gate = createDeferred();
        const externalFtsDone = createDeferred();
        const events: string[] = [];

        const coord2 = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            contacts: async (change) => {
              events.push(`coord:${change.resource_id}`);
              if (change.resource_id === 'cnt_1') {
                await gate.promise;
              }
              return { evicted: 0 };
            },
          }),
        });

        const coordRun = coord2.reconcileSyncChanges([
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_2', op: 'delete' },
        ]);

        await flushMicrotasks();
        const externalFtsRun = serializeCacheFtsWrite(h.cache, async () => {
          events.push('external-fts:ran');
          externalFtsDone.resolve();
        });

        await flushMicrotasks();
        expect(externalFtsDone.isSettled()).toBe(false);

        gate.resolve();
        await Promise.all([coordRun, externalFtsRun]);
        expect(events).toEqual(['coord:cnt_1', 'coord:cnt_2', 'external-fts:ran']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 4: Drive ↔ Notes folder-path subtree eviction, Drive tombstone hook & Spec 15 non-Note lookup seam', () => {
    it('looks up folder path before evicting drive_search_items or notes_offline_text on folder delete and Trash move, cascades recents, preserves LIKE-escaped siblings, and invokes registered Drive tombstone hooks', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_projects',
            parent_id: null,
            kind: 'folder',
            name: '100%_Projects',
            path: '/100%_Projects',
            write_etag: '"fp-1"',
          }),
          makeDriveItem({
            id: 'drv_child_file',
            parent_id: 'fld_projects',
            kind: 'file',
            name: 'Roadmap.pdf',
            path: '/100%_Projects/Roadmap.pdf',
            write_etag: '"df-1"',
          }),
          makeDriveItem({
            id: 'drv_deep_file',
            parent_id: 'fld_nested_sub',
            kind: 'file',
            name: 'DeepSpec.pdf',
            path: '/100%_Projects/Sub/DeepSpec.pdf',
            write_etag: '"df-2"',
          }),
          // Sibling whose path matches unescaped SQL LIKE `100%_Projects/%` if `%`/`_` were not escaped!
          makeDriveItem({
            id: 'drv_like_sibling',
            parent_id: 'fld_sibling',
            kind: 'file',
            name: 'SiblingSafe.pdf',
            path: '/100XXProjects/SiblingSafe.pdf',
            write_etag: '"ds-1"',
          }),
          // Folder to be moved into Trash (`trash_item` upsert)
          makeDriveItem({
            id: 'fld_trash_me',
            parent_id: null,
            kind: 'folder',
            name: 'OldArchive',
            path: '/OldArchive',
            write_etag: '"ft-1"',
          }),
          makeDriveItem({
            id: 'drv_in_trashed',
            parent_id: 'fld_trash_me',
            kind: 'file',
            name: 'TrashedChild.pdf',
            path: '/OldArchive/TrashedChild.pdf',
            write_etag: '"dt-1"',
          }),
        ]);

        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_nested_in_projects',
            title: 'ProjectNoteToken',
            name: 'ProjectNoteToken.md',
            path: '/100%_Projects/Sub/ProjectNoteToken.md',
            parentId: 'fld_nested_sub',
            noteFolderId: 'fld_notes_root',
            content: 'Nested note inside deleted Drive folder.',
            etag: '"np-1"',
          },
          {
            noteId: 'nt_like_sibling',
            title: 'SiblingNoteSafeToken',
            name: 'SiblingNoteSafeToken.md',
            path: '/100XXProjects/SiblingNoteSafeToken.md',
            parentId: 'fld_sibling',
            content: 'Must survive SQL LIKE escaping.',
            etag: '"ns-1"',
          },
          {
            noteId: 'nt_in_trashed',
            title: 'TrashedNoteToken',
            name: 'TrashedNoteToken.md',
            path: '/OldArchive/Deep/TrashedNoteToken.md',
            parentId: 'fld_trash_deep',
            content: 'Evicted when OldArchive moves to Trash.',
            etag: '"nt-1"',
          },
          // Unindexed Drive folder fallback: folder row is absent from drive_search_items,
          // only direct child + deeply nested descendant exist in notes_offline_text.
          {
            noteId: 'nt_unindexed_direct',
            title: 'UnindexedDirectNote',
            name: 'UnindexedDirectNote.md',
            path: '/TeamUnindexed/UnindexedDirectNote.md',
            parentId: 'fld_unindexed',
            content: 'Direct child of unindexed folder.',
            etag: '"nu-1"',
          },
          {
            noteId: 'nt_unindexed_deep',
            title: 'UnindexedDeepNote',
            name: 'UnindexedDeepNote.md',
            path: '/TeamUnindexed/Nested/UnindexedDeepNote.md',
            parentId: 'fld_unindexed_sub',
            content: 'Deep descendant of unindexed folder.',
            etag: '"nu-2"',
          },
        ]);

        for (const rec of [
          { pillar: 'drive' as const, itemId: 'drv_child_file', title: 'Roadmap' },
          { pillar: 'drive' as const, itemId: 'drv_deep_file', title: 'DeepSpec' },
          { pillar: 'drive' as const, itemId: 'drv_like_sibling', title: 'Sibling' },
          { pillar: 'notes' as const, itemId: 'nt_nested_in_projects', title: 'ProjectNote' },
          { pillar: 'notes' as const, itemId: 'nt_like_sibling', title: 'SiblingNote' },
          { pillar: 'drive' as const, itemId: 'drv_in_trashed', title: 'TrashedChild' },
          { pillar: 'notes' as const, itemId: 'nt_in_trashed', title: 'TrashedNote' },
        ]) {
          await recordRecentOpenedItem(h.cache, rec);
        }

        const staticHookCalls: (readonly string[])[] = [];
        const dynamicHookCalls: (readonly string[])[] = [];

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: stores.drive.reconcileSyncChanges,
          }),
          onDriveTombstones: (ids) => {
            staticHookCalls.push(ids);
          },
        });
        const unsubscribe = coordinator.registerDriveTombstoneHook((ids) => {
          dynamicHookCalls.push(ids);
        });

        const res1 = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_projects',
            op: 'delete',
          },
          {
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'fld_trash_me',
            op: 'upsert',
          },
        ]);

        expect(res1).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 2,
          chunksCommitted: 1,
          mailEvicted: 0,
          contactsEvicted: 0,
          calendarEvicted: 0,
          tasksEvicted: 0,
          notesEvicted: 2,
          driveEvicted: 5,
          recentItemsRemoved: 5,
          mailAffectedThreadIds: [],
        });

        // Both static and dynamic Drive tombstone hooks received folder IDs + cached descendant IDs (including nested Note IDs).
        expect(staticHookCalls.flat().sort()).toEqual([
          'drv_child_file',
          'drv_deep_file',
          'drv_in_trashed',
          'fld_projects',
          'fld_trash_me',
          'nt_in_trashed',
          'nt_nested_in_projects',
        ]);
        expect(dynamicHookCalls).toEqual(staticHookCalls);

        // Deleted/trashed subtrees are gone across drive_search_items, notes_offline_text, and recents.
        expect(await stores.search.searchDrive('Roadmap')).toEqual([]);
        expect(await stores.search.searchDrive('DeepSpec')).toEqual([]);
        expect(await stores.search.searchDrive('TrashedChild')).toEqual([]);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_nested_in_projects')).toBeNull();
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_in_trashed')).toBeNull();

        // Sibling with SQL LIKE metacharacter similarity survived completely untouched!
        expect(await stores.search.searchDrive('SiblingSafe')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_like_sibling')).not.toBeNull();
        const remainingRecents = await listRecentOpenedItems(h.cache);
        expect(remainingRecents.map((r) => `${r.pillar}:${r.itemId}`).sort()).toEqual([
          'drive:drv_like_sibling',
          'notes:nt_like_sibling',
        ]);

        // Unsubscribing dynamic hook stops further notifications while unindexed folder fallback still works.
        unsubscribe();
        const prevDynamicLen = dynamicHookCalls.length;
        const res2 = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_unindexed',
            op: 'delete',
          },
        ]);
        expect(res2.ok).toBe(true);
        expect(res2.notesEvicted).toBe(2);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_unindexed_direct')).toBeNull();
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_unindexed_deep')).toBeNull();
        expect(dynamicHookCalls).toHaveLength(prevDynamicLen);
        expect(staticHookCalls.slice(-2).flat().sort()).toEqual([
          'fld_unindexed',
          'nt_unindexed_deep',
          'nt_unindexed_direct',
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it('exposes the narrow Spec 15 lookupKnownNonNoteDriveIds seam returning folders and non-Markdown files only', async () => {
      const h = await createStoreCoreTestContext();
      try {
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'drv_folder',
            kind: 'folder',
            name: 'Photos',
            path: '/Photos',
          }),
          makeDriveItem({
            id: 'drv_pdf',
            kind: 'file',
            name: 'Invoice.pdf',
            path: '/Invoice.pdf',
          }),
          makeDriveItem({
            id: 'drv_md_lower',
            kind: 'file',
            name: 'Meeting.md',
            path: '/Meeting.md',
          }),
          makeDriveItem({
            id: 'drv_md_upper',
            kind: 'file',
            name: 'README.MD',
            path: '/README.MD',
          }),
          makeDriveItem({
            id: 'drv_no_ext',
            kind: 'file',
            name: 'Untitled',
            path: '/Untitled',
          }),
        ]);

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates(),
        });

        expect([...(await coordinator.lookupKnownNonNoteDriveIds([]))]).toEqual([]);

        const nonNotes = await coordinator.lookupKnownNonNoteDriveIds([
          'drv_folder',
          'drv_pdf',
          'drv_md_lower',
          'drv_md_upper',
          'drv_no_ext',
          'drv_unknown_not_indexed',
        ]);
        expect([...nonNotes].sort()).toEqual(['drv_folder', 'drv_pdf']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 5: batch coalescing, reparent-before-delete order & per-App store delegates', () => {
    it('coalesces repeated upserts to avoid false ETag evictions while strictly preserving reparent-before-delete ordering and folder-path lookup before delete', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        // Pure coalescing checks
        const coalesced = coalesceSyncChanges([
          {
            seq: 1,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_promoted',
            parent_id: undefined,
            etag: '"p-2"',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_old_parent',
            op: 'delete',
          },
          {
            seq: 3,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_promoted',
            parent_id: undefined,
            etag: '"p-3"',
            op: 'upsert',
          },
        ]);
        expect(coalesced.map((c) => `${c.resource_id}:${c.op}:${c.etag ?? ''}`)).toEqual([
          'tsk_promoted:upsert:"p-3"',
          'tsk_old_parent:delete:',
        ]);

        // End-to-end SQLite verification:
        // 1. Multiple upserts for `tsk_fresh` with latest matching ETag `"v3"` -> zero false eviction.
        // 2. Promoted subtask `tsk_promoted` upserted before `tsk_old_parent` delete, then upserted again
        //    -> promoted subtask detached before parent delete cascade so its recent item survives!
        // 3. Drive folder `fld_work` upserted with new ETag then deleted in the same batch
        //    -> superseded upsert dropped so folder path `/Work` is still present for nested note cascade!
        // 4. `notes/note_pin` delete-then-upsert preserves final pinned=true state.
        await stores.tasks.upsertCachedTasks([
          makeTaskResource({
            id: 'tsk_fresh',
            task_number: 1,
            column_id: 'col_1',
            title: 'CoalescedFreshTask',
            etag: '"v3"',
          }),
          makeTaskResource({
            id: 'tsk_old_parent',
            task_number: 2,
            column_id: 'col_1',
            title: 'OldParentTask',
            etag: '"op-1"',
            subtasks: [
              makeTaskResource({
                id: 'tsk_promoted',
                task_number: 3,
                parent_id: 'tsk_old_parent',
                column_id: 'col_1',
                title: 'PromotedSubtask',
                etag: '"p-1"',
              }),
            ],
          }),
        ]);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_work',
            kind: 'folder',
            name: 'Work',
            path: '/Work',
            write_etag: '"fw-1"',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_work_deep',
            title: 'WorkDeepNote',
            name: 'WorkDeepNote.md',
            path: '/Work/Nested/WorkDeepNote.md',
            parentId: 'fld_work_sub',
            content: 'Deep note inside Work folder.',
            etag: '"nw-1"',
          },
          {
            noteId: 'nt_pin_seq',
            title: 'PinSeqNote',
            name: 'PinSeqNote.md',
            path: '/PinSeqNote.md',
            pinned: true,
            content: 'Pin sequence note.',
            etag: '"np-1"',
          },
        ]);
        await recordRecentOpenedItem(h.cache, {
          pillar: 'tasks',
          itemId: 'tsk_old_parent',
          title: 'OldParent',
        });
        await recordRecentOpenedItem(h.cache, {
          pillar: 'tasks',
          itemId: 'tsk_promoted',
          title: 'PromotedSubtask',
        });

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: stores.storeDelegates,
        });

        const res = await coordinator.reconcileSyncChanges([
          // Repeated upserts for `tsk_fresh` — only latest `"v3"` should be checked.
          {
            seq: 1,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_fresh',
            etag: '"v1"',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_fresh',
            etag: '"v2"',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_fresh',
            etag: '"v3"',
            op: 'upsert',
          },
          // Reparenting upsert BEFORE parent delete, followed by another upsert of the promoted task.
          {
            seq: 4,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_promoted',
            etag: '"p-2"',
            op: 'upsert',
          },
          {
            seq: 5,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_old_parent',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_promoted',
            etag: '"p-3"',
            op: 'upsert',
          },
          // Drive folder edited (new ETag) then deleted in the same batch.
          {
            seq: 7,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_work',
            etag: '"fw-2"',
            op: 'upsert',
          },
          {
            seq: 8,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_work',
            op: 'delete',
          },
          // Pin unpin -> re-pin preserves order after intervening delete.
          {
            seq: 9,
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_pin_seq',
            op: 'delete',
          },
          {
            seq: 10,
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_pin_seq',
            op: 'upsert',
          },
        ]);

        expect(res.ok).toBe(true);
        // `tsk_fresh` survived with zero false eviction.
        expect(await stores.search.searchTasks('CoalescedFreshTask')).toHaveLength(1);
        // `tsk_promoted`'s recent item survived while `tsk_old_parent` was deleted.
        const recents = await listRecentOpenedItems(h.cache);
        expect(recents.map((r) => `${r.pillar}:${r.itemId}`)).toEqual(['tasks:tsk_promoted']);
        // `nt_work_deep` was evicted because `fld_work`'s path was preserved for subtree lookup.
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_work_deep')).toBeNull();
        // `nt_pin_seq` ended pinned.
        expect((await readNoteFromStore({ cache: h.cache }, 'nt_pin_seq'))?.pinned).toBe(true);
      } finally {
        await h.cleanup();
      }
    });

    it('runs per-App storeDelegates atomically inside tx, deduplicates mailAffectedThreadIds, contains disk-full errors, and propagates non-disk-full errors', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'drv_delegate_del',
            kind: 'file',
            name: 'DelegateDrive.pdf',
            path: '/DelegateDrive.pdf',
          }),
        ]);

        const storeDelegateCalls: string[] = [];

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            tasks: async (change, ctx) => {
              storeDelegateCalls.push(`${change.pillar}:${change.resource_id}:${change.op}`);
              // Verify we are running inside a real SQLite transaction.
              await ctx.tx.run(
                'INSERT OR REPLACE INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                ['tasks:delegate:ran', JSON.stringify(change.resource_id), '2026-12-31T00:00:00Z'],
              );
              return { evicted: 2, recentItemsRemoved: 1 };
            },
            mail: async (change) => {
              storeDelegateCalls.push(`${change.pillar}:${change.resource_id}:${change.op}`);
              return {
                evicted: 1,
                mailAffectedThreadIds: ['thr_shared_1', 'thr_shared_2', 'thr_shared_1'],
              };
            },
            calendar: async (change) => {
              storeDelegateCalls.push(`${change.pillar}:${change.resource_id}:${change.op}`);
              return { evicted: 0 };
            },
            contacts: async (change) => {
              storeDelegateCalls.push(`${change.pillar}:${change.resource_id}:${change.op}`);
              return { evicted: 0 };
            },
            drive: stores.drive.reconcileSyncChanges,
          }),
        });

        const res = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_delegate_1', op: 'delete' },
          { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_1', op: 'delete' },
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_1', op: 'delete' },
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_delegate_del',
            op: 'delete',
          },
        ]);

        expect(res).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 5,
          chunksCommitted: 1,
          mailEvicted: 1,
          contactsEvicted: 0,
          calendarEvicted: 0,
          tasksEvicted: 2,
          notesEvicted: 0,
          driveEvicted: 1,
          recentItemsRemoved: 1,
          mailAffectedThreadIds: ['thr_shared_1', 'thr_shared_2'],
        });

        expect(storeDelegateCalls).toEqual([
          'tasks:tsk_delegate_1:delete',
          'mail:msg_1:delete',
          'calendar:evt_1:delete',
          'contacts:cnt_1:delete',
        ]);
        expect(await h.cache.getValue<string>('tasks:delegate:ran')).toBe('tsk_delegate_1');
        expect(await stores.search.searchDrive('DelegateDrive')).toEqual([]);

        // Disk-full error thrown by a store delegate is contained cleanly;
        // non-disk-full errors propagate so `sync_cursor` does not advance.
        const diskFullErr = Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
        const perRunGuard = createDiskFullGuard();
        const failingCoordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async () => {
              throw diskFullErr;
            },
            calendar: async () => {
              throw new Error('non-disk-full database error');
            },
          }),
        });

        const dfRes = await failingCoordinator.reconcileSyncChanges(
          [{ pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_df', op: 'delete' }],
          { diskFullGuard: perRunGuard },
        );
        expect(dfRes.ok).toBe(false);
        expect(dfRes.skipped).toBe(true);
        expect(dfRes.stoppedReason).toBe('disk_full');
        expect(dfRes.error).toBe(diskFullErr);
        expect(perRunGuard.isDiskFull()).toBe(true);

        await expect(
          failingCoordinator.reconcileSyncChanges([
            { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_boom', op: 'delete' },
          ]),
        ).rejects.toThrow('non-disk-full database error');
      } finally {
        await h.cleanup();
      }
    });

    it('fences discovered descendants at markEpoch (preserving post-fence refetches), skips fencing restored/later-upserted children, and honors tombstoneMark on copied change arrays (M1 & m1)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        // Case A: Move subfolder out of folder A, then move folder A to Trash in one batch.
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_A',
            parent_id: null,
            kind: 'folder',
            name: 'FolderA',
            path: '/FolderA',
            write_etag: '"a-1"',
          }),
          makeDriveItem({
            id: 'fld_sub',
            parent_id: 'fld_A',
            kind: 'folder',
            name: 'Sub',
            path: '/FolderA/Sub',
            write_etag: '"sub-1"',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_moved_desc',
            title: 'MovedDescendantNote',
            name: 'MovedDescendantNote.md',
            path: '/FolderA/Sub/MovedDescendantNote.md',
            parentId: 'fld_sub',
            content: 'Lives inside moved subfolder.',
            etag: '"nd-1"',
          },
        ]);

        const driveHookCalls: (readonly string[])[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: stores.storeDelegates,
          onDriveTombstones: (ids) => {
            driveHookCalls.push(ids);
          },
        });

        const staleToken = h.core.fences.captureFetchToken();
        const moveThenTrashBatch: readonly StoreSyncChange[] = [
          {
            seq: 1,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_sub',
            parent_id: undefined,
            etag: '"sub-2"',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'fld_A',
            op: 'upsert',
          },
        ];

        const markToken = coordinator.markSyncTombstones(moveThenTrashBatch);
        expect(driveHookCalls).toEqual([['fld_A']]);

        // Post-fence refetch triggered right after markSyncTombstones (e.g., via flushRecordedKeys).
        const postFenceToken = h.core.fences.captureFetchToken();
        expect(postFenceToken).toBeGreaterThan(markToken.markEpoch);

        // Pass a COPIED array `[...moveThenTrashBatch]` with `tombstoneMark`!
        const resA = await coordinator.reconcileSyncChanges([...moveThenTrashBatch], {
          tombstoneMark: markToken,
        });
        expect(resA.ok).toBe(true);

        // Discovered descendant `nt_moved_desc` was fenced at `markToken.markEpoch`:
        // pre-fence stale fetch is blocked, while post-fence refetch is NEVER falsely dropped!
        expect(h.core.fences.isIdFenced('notes', 'nt_moved_desc', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'nt_moved_desc', postFenceToken)).toBe(false);
        // `fld_A` was NOT double-notified to the Drive tombstone hook (only newly discovered `nt_moved_desc` was added).
        expect(driveHookCalls).toEqual([['fld_A'], ['nt_moved_desc']]);

        // Also verify `tombstonesAlreadyMarked: true` without `tombstoneMark` does not double-fire Drive hooks.
        const prevCalls = driveHookCalls.length;
        await coordinator.reconcileSyncChanges(
          [{ pillar: 'drive', resource_type: 'item', resource_id: 'fld_already', op: 'delete' }],
          { tombstonesAlreadyMarked: true },
        );
        expect(driveHookCalls).toHaveLength(prevCalls);

        // Case B: Trash folder B then Restore folder B + its children in the SAME batch!
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_B',
            parent_id: null,
            kind: 'folder',
            name: 'FolderB',
            path: '/FolderB',
            write_etag: '"b-1"',
          }),
          makeDriveItem({
            id: 'drv_b_child',
            parent_id: 'fld_B',
            kind: 'file',
            name: 'Restored.pdf',
            path: '/FolderB/Restored.pdf',
            write_etag: '"bc-1"',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_b_child',
            title: 'RestoredNote',
            name: 'RestoredNote.md',
            path: '/FolderB/RestoredNote.md',
            parentId: 'fld_B',
            content: 'Restored in same batch.',
            etag: '"bn-1"',
          },
          {
            noteId: 'nt_b_notes_only',
            title: 'RestoredNotesOnly',
            name: 'RestoredNotesOnly.md',
            path: '/FolderB/RestoredNotesOnly.md',
            parentId: 'fld_B',
            content: 'Restored via notes upsert only.',
            etag: '"bn-only-1"',
          },
        ]);

        const beforeRestoreToken = h.core.fences.captureFetchToken();
        const trashThenRestoreBatch: readonly StoreSyncChange[] = [
          {
            seq: 10,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'fld_B',
            op: 'upsert',
          },
          {
            seq: 11,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_B',
            etag: '"b-2"',
            op: 'upsert',
          },
          {
            seq: 12,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_b_child',
            parent_id: 'fld_B',
            etag: '"bc-2"',
            op: 'upsert',
          },
          {
            seq: 13,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'nt_b_child',
            parent_id: 'fld_B',
            etag: '"bn-2"',
            op: 'upsert',
          },
          {
            seq: 14,
            pillar: 'notes',
            resource_type: 'note',
            resource_id: 'nt_b_child',
            etag: '"bn-2"',
            op: 'upsert',
          },
          {
            seq: 15,
            pillar: 'notes',
            resource_type: 'note',
            resource_id: 'nt_b_notes_only',
            etag: '"bn-only-2"',
            op: 'upsert',
          },
        ];

        const hookLenBeforeRestore = driveHookCalls.length;
        const restoreMark = coordinator.markSyncTombstones(trashThenRestoreBatch);
        const resB = await coordinator.reconcileSyncChanges([...trashThenRestoreBatch], {
          tombstoneMark: restoreMark,
        });
        expect(resB.ok).toBe(true);

        // Neither restored folder nor its Drive-restored children were fenced or sent to Drive tombstone hooks.
        // A notes-only upsert without a matching `drive/item` restore keeps `'notes'` unfenced, while
        // `reconcileDriveSyncChangeInTx` intentionally still fences `'drive'` and notifies Drive tombstones
        // because every Drive restore of a Markdown Note emits a `drive/item` upsert.
        expect(h.core.fences.isIdFenced('drive', 'fld_B', beforeRestoreToken)).toBe(false);
        expect(h.core.fences.isIdFenced('drive', 'drv_b_child', beforeRestoreToken)).toBe(false);
        expect(h.core.fences.isIdFenced('drive', 'nt_b_child', beforeRestoreToken)).toBe(false);
        expect(h.core.fences.isIdFenced('notes', 'nt_b_child', beforeRestoreToken)).toBe(false);
        expect(h.core.fences.isIdFenced('notes', 'nt_b_notes_only', beforeRestoreToken)).toBe(
          false,
        );
        expect(h.core.fences.isIdFenced('drive', 'nt_b_notes_only', beforeRestoreToken)).toBe(true);
        expect(driveHookCalls.slice(hookLenBeforeRestore)).toEqual([['nt_b_notes_only']]);
      } finally {
        await h.cleanup();
      }
    });

    it('re-checks abort signal, rebuild generation, and disk-full guard between Phase 1 chunks (m3)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Signal aborted during chunk 1 prevents chunk 2 from running.
        const abortController = new AbortController();
        const abortCalls: string[] = [];
        const abortCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async (change) => {
              abortCalls.push(change.resource_id);
              abortController.abort();
              return { evicted: 1, mailAffectedThreadIds: ['thr_1'] };
            },
          }),
        });
        const abortRes = await abortCoord.reconcileSyncChanges(
          [
            { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_a', op: 'delete' },
            { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_b', op: 'delete' },
          ],
          { signal: abortController.signal },
        );
        expect(abortRes.ok).toBe(false);
        expect(abortRes.skipped).toBe(true);
        expect(abortRes.stoppedReason).toBe('aborted');
        expect(abortRes.chunksCommitted).toBe(1);
        expect(abortCalls).toEqual(['msg_a']);

        // 2. Cache rebuild triggered between chunk 1 and chunk 2 stops chunk 2 with `stale_generation`.
        const rebuildCalls: string[] = [];
        const rebuildCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            calendar: async (change) => {
              rebuildCalls.push(change.resource_id);
              return { evicted: 1 };
            },
          }),
        });

        const origWithTx = h.cache.withTransaction.bind(h.cache);
        let txSeen = 0;
        const withTxSpy = jest
          .spyOn(h.cache, 'withTransaction')
          .mockImplementation(async (fn, opts) => {
            txSeen += 1;
            const txRes = await origWithTx(fn, opts);
            if (txSeen === 1) {
              await h.cache.rebuild();
            }
            return txRes;
          });

        try {
          const rebuildRes = await rebuildCoord.reconcileSyncChanges([
            { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_r1', op: 'delete' },
            { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_r2', op: 'delete' },
          ]);
          expect(rebuildRes.ok).toBe(false);
          expect(rebuildRes.skipped).toBe(true);
          expect(rebuildRes.stoppedReason).toBe('stale_generation');
          expect(rebuildRes.chunksCommitted).toBe(1);
          expect(rebuildCalls).toEqual(['evt_r1']);
        } finally {
          withTxSpy.mockRestore();
        }

        // 3. Per-run diskFullGuard tripped before or during chunk 1 prevents chunk 2 cleanly.
        const diskFullErr = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        const guard = createDiskFullGuard();
        const dfCalls: string[] = [];
        const dfCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            contacts: async (change) => {
              dfCalls.push(change.resource_id);
              if (change.resource_id === 'cnt_df_1') {
                throw diskFullErr;
              }
              return { evicted: 1 };
            },
          }),
        });
        const dfRes = await dfCoord.reconcileSyncChanges(
          [
            { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_df_1', op: 'delete' },
            { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_df_2', op: 'delete' },
          ],
          { diskFullGuard: guard },
        );
        expect(dfRes.ok).toBe(false);
        expect(dfRes.skipped).toBe(true);
        expect(dfRes.stoppedReason).toBe('disk_full');
        expect(dfRes.error).toBe(diskFullErr);
        expect(guard.isDiskFull()).toBe(true);
        expect(dfCalls).toEqual(['cnt_df_1']);
      } finally {
        await h.cleanup();
      }
    });

    it('notifies Drive tombstone hooks consistently when storeDelegates.drive is registered and preserves trash_item upsert followed by trash_item delete (m4 & m5)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        // m4: Custom storeDelegates.drive — coordinator still notifies direct Drive tombstone ID
        // and deduplicates when the delegate notifies `[resourceId, ...descendants]`.
        const hookCalls: (readonly string[])[] = [];
        let receivedMarkEpoch = 0;

        const driveDelegateCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveTombstones: (ids) => {
            hookCalls.push(ids);
          },
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: async (change, ctx) => {
              receivedMarkEpoch = ctx.markEpoch;
              ctx.notifyDriveTombstones([change.resource_id, 'drv_desc_1']);
              return { driveEvicted: 2, notesEvicted: 1, recentItemsRemoved: 1 };
            },
          }),
        });

        const delegateRes = await driveDelegateCoord.reconcileSyncChanges([
          { pillar: 'drive', resource_type: 'item', resource_id: 'fld_custom', op: 'delete' },
        ]);
        expect(delegateRes.ok).toBe(true);
        expect(delegateRes.driveEvicted).toBe(2);
        expect(delegateRes.notesEvicted).toBe(1);
        expect(receivedMarkEpoch).toBeGreaterThan(0);
        // `fld_custom` notified once by coordinator, `drv_desc_1` notified once by delegate (no duplicate `fld_custom`).
        expect(hookCalls).toEqual([['fld_custom'], ['drv_desc_1']]);

        // m5: `drive/trash_item` upsert followed by `drive/trash_item` delete (purge) in the same batch
        // must NOT cancel the earlier upsert, so the Drive folder and its Notes subtree are still evicted!
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_purged',
            kind: 'folder',
            name: 'Purged',
            path: '/Purged',
            write_etag: '"p-1"',
          }),
          makeDriveItem({
            id: 'drv_purged_file',
            parent_id: 'fld_purged',
            kind: 'file',
            name: 'PurgedDoc.pdf',
            path: '/Purged/PurgedDoc.pdf',
            write_etag: '"pf-1"',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_purged_sub',
            title: 'PurgedNote',
            name: 'PurgedNote.md',
            path: '/Purged/Deep/PurgedNote.md',
            parentId: 'fld_purged_sub',
            content: 'Must be evicted even when trash_item delete follows upsert.',
            etag: '"pn-1"',
          },
        ]);

        const purgeBatch: readonly StoreSyncChange[] = [
          {
            seq: 1,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'fld_purged',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'fld_purged',
            op: 'delete',
          },
        ];
        expect(coalesceSyncChanges(purgeBatch).map((c) => `${c.resource_type}:${c.op}`)).toEqual([
          'trash_item:upsert',
          'trash_item:delete',
        ]);

        const realDriveCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: stores.drive.reconcileSyncChanges,
          }),
        });
        const purgeRes = await realDriveCoord.reconcileSyncChanges(purgeBatch);
        expect(purgeRes.ok).toBe(true);
        expect(purgeRes.driveEvicted).toBe(2);
        expect(purgeRes.notesEvicted).toBe(1);
        expect(await stores.search.searchDrive('PurgedDoc')).toEqual([]);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_purged_sub')).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it('stops cleanly on session teardown and stateless disk-full between chunks while preserving partial mailAffectedThreadIds from committed chunks (#1695 critic fixes)', async () => {
      // 1. Hold chunk 1 open, start session teardown (aborting teardownSignal), and prove
      //    chunk 2 never runs, storage.close() waits strictly until chunk 1 exits, and
      //    partial mailAffectedThreadIds from committed chunk 1 are preserved.
      const h1 = await createStoreCoreTestContext();
      const enteredChunk1 = createDeferred<void>();
      const releaseChunk1 = createDeferred<void>();
      let chunk2CalendarCalled = false;

      try {
        const callerController = new AbortController();
        const coordinator = createSyncReconcileCoordinator({
          cache: h1.core.cache,
          queue: h1.core.queue,
          fences: h1.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async () => {
              h1.events.push('chunk1:mail:entered');
              enteredChunk1.resolve();
              await releaseChunk1.promise;
              h1.events.push('chunk1:mail:exited');
              return { evicted: 1, mailAffectedThreadIds: ['thr_partial_teardown'] };
            },
            calendar: async () => {
              chunk2CalendarCalled = true;
              return { evicted: 1 };
            },
          }),
        });

        const reconcilePromise = coordinator.reconcileSyncChanges(
          [
            {
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_td_1',
              op: 'delete',
            },
            { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_td_1', op: 'delete' },
          ],
          { signal: callerController.signal },
        );

        await enteredChunk1.promise;

        const teardownPromise = h1.runSessionTeardown();
        await flushMicrotasks();
        expect(h1.events).not.toContain('storage:close');

        releaseChunk1.resolve();
        const [reconcileRes] = await Promise.all([reconcilePromise, teardownPromise]);

        expect(callerController.signal.aborted).toBe(false);
        expect(chunk2CalendarCalled).toBe(false);
        expect(reconcileRes.ok).toBe(false);
        expect(reconcileRes.skipped).toBe(true);
        expect(reconcileRes.stoppedReason).toBe('teardown');
        expect(reconcileRes.chunksCommitted).toBe(1);
        expect(reconcileRes.mailAffectedThreadIds).toEqual(['thr_partial_teardown']);

        // Strict ordering: chunk 1 exited strictly BEFORE teardown completed & storage closed.
        const exitIdx = h1.events.indexOf('chunk1:mail:exited');
        const teardownDoneIdx = h1.events.indexOf('teardown:done');
        const closeIdx = h1.events.indexOf('storage:close');
        expect(exitIdx).toBeGreaterThan(-1);
        expect(teardownDoneIdx).toBeGreaterThan(exitIdx);
        expect(closeIdx).toBeGreaterThan(teardownDoneIdx);
      } finally {
        releaseChunk1.resolve();
        await h1.cleanup();
      }

      // 2. Stateless disk-full on chunk 2 preserves partial mailAffectedThreadIds from committed
      //    chunk 1, reports stoppedReason: 'disk_full', stops subsequent chunks, and fires onDiskFull once.
      const h2 = await createStoreCoreTestContext();
      try {
        const diskFullErr = Object.assign(new Error('SQLITE_FULL: disk full'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        let contactsRanAfterDiskFull = false;

        const coordinator = createSyncReconcileCoordinator({
          cache: h2.core.cache,
          queue: h2.core.queue,
          fences: h2.core.fences,
          defaultChunkSize: 1,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async () => ({
              evicted: 1,
              mailAffectedThreadIds: ['thr_partial_diskfull'],
            }),
            calendar: async () => {
              throw diskFullErr;
            },
            contacts: async () => {
              contactsRanAfterDiskFull = true;
              return { evicted: 1 };
            },
          }),
        });

        const res = await coordinator.reconcileSyncChanges([
          { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_df_1', op: 'delete' },
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_df_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_df_1', op: 'delete' },
        ]);

        expect(res.ok).toBe(false);
        expect(res.skipped).toBe(true);
        expect(res.stoppedReason).toBe('disk_full');
        expect(res.error).toBe(diskFullErr);
        expect(res.chunksCommitted).toBe(1);
        expect(res.mailAffectedThreadIds).toEqual(['thr_partial_diskfull']);
        expect(contactsRanAfterDiskFull).toBe(false);
        expect(h2.diskFullErrors).toEqual([diskFullErr]);
      } finally {
        await h2.cleanup();
      }
    });

    it('runs storeDelegates.calendar atomically inside tx and rolls back cleanly on delegate failure (#1717)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const stores = createRealStoresForCore(h.core, h.ctx);
        await stores.calendar.ingestSearchHits(
          [
            {
              eventId: 'evt_delegate_atomic',
              calendarId: 'cal_1',
              summary: 'CalendarDelegateAtomicTarget',
              start: '2026-12-21T10:00:00Z',
            },
          ],
          { fenceToken: stores.calendar.captureFenceToken() },
        );
        await recordRecentOpenedItem(h.cache, {
          pillar: 'calendar',
          itemId: 'evt_delegate_atomic',
          title: 'CalendarDelegateAtomicTarget',
        });

        const calendarDelegateCalls: string[] = [];
        const contactsDelegateCalls: string[] = [];

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            calendar: async (change, ctx) => {
              calendarDelegateCalls.push(`${change.resource_id}:${change.op}`);
              const rec = await ctx.tx.run(
                `DELETE FROM recent_opened_items WHERE pillar = 'calendar' AND item_id = ?`,
                [change.resource_id],
              );
              const del = await ctx.tx.run('DELETE FROM calendar_search_items WHERE event_id = ?', [
                change.resource_id,
              ]);
              await ctx.tx.run(
                'INSERT OR REPLACE INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                [
                  'calendar:delegate:ran',
                  JSON.stringify(change.resource_id),
                  '2026-12-31T00:00:00Z',
                ],
              );
              return { evicted: del.changes, recentItemsRemoved: rec.changes };
            },
            contacts: async (change) => {
              contactsDelegateCalls.push(`${change.resource_id}:${change.op}`);
              return { evicted: 0 };
            },
          }),
        });

        const res = await coordinator.reconcileSyncChanges([
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_delegate_atomic',
            op: 'delete',
          },
          {
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_peer_delegate_runs',
            op: 'delete',
          },
        ]);

        expect(res).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 2,
          chunksCommitted: 1,
          mailEvicted: 0,
          contactsEvicted: 0,
          calendarEvicted: 1,
          tasksEvicted: 0,
          notesEvicted: 0,
          driveEvicted: 0,
          recentItemsRemoved: 1,
          mailAffectedThreadIds: [],
        });

        expect(calendarDelegateCalls).toEqual(['evt_delegate_atomic:delete']);
        expect(contactsDelegateCalls).toEqual(['cnt_peer_delegate_runs:delete']);
        expect(await stores.search.searchCalendar('CalendarDelegateAtomicTarget')).toEqual([]);
        expect(await listRecentOpenedItems(h.cache)).toEqual([]);
        expect(await h.cache.getValue<string>('calendar:delegate:ran')).toBe('evt_delegate_atomic');

        // Rollback proof: if `storeDelegates.calendar` deletes recents/bulk/search rows via
        // `ctx.tx` and then throws, the chunk transaction rolls back so every row remains intact.
        await stores.calendar.ingestSearchHits(
          [
            {
              eventId: 'evt_delegate_rollback',
              calendarId: 'cal_1',
              summary: 'CalendarDelegateRollbackTarget',
              start: '2026-12-22T10:00:00Z',
            },
          ],
          { fenceToken: stores.calendar.captureFenceToken() },
        );
        await h.cache.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO calendar_cached_events (event_id, calendar_id, payload_json, etag, cached_at)
             VALUES (?, ?, ?, ?, ?)`,
            [
              'evt_delegate_rollback',
              'cal_1',
              JSON.stringify({
                id: 'evt_delegate_rollback',
                summary: 'CalendarDelegateRollbackTarget',
              }),
              '"e-rb-1"',
              '2026-12-22T10:00:00Z',
            ],
          );
        });
        await recordRecentOpenedItem(h.cache, {
          pillar: 'calendar',
          itemId: 'evt_delegate_rollback',
          title: 'CalendarDelegateRollbackTarget',
        });

        const rollingBackCoordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            calendar: async (change, ctx) => {
              await ctx.tx.run(
                `DELETE FROM recent_opened_items WHERE pillar = 'calendar' AND item_id = ?`,
                [change.resource_id],
              );
              await ctx.tx.run('DELETE FROM calendar_cached_events WHERE event_id = ?', [
                change.resource_id,
              ]);
              await ctx.tx.run('DELETE FROM calendar_search_items WHERE event_id = ?', [
                change.resource_id,
              ]);
              throw new Error('simulated calendar delegate failure');
            },
          }),
        });

        await expect(
          rollingBackCoordinator.reconcileSyncChanges([
            {
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_delegate_rollback',
              op: 'delete',
            },
          ]),
        ).rejects.toThrow('simulated calendar delegate failure');

        // Every Calendar search, bulk event, and recent row survived the rolled-back transaction.
        expect(
          (await stores.search.searchCalendar('CalendarDelegateRollbackTarget')).map(
            (r) => r.eventId,
          ),
        ).toEqual(['evt_delegate_rollback']);
        const survivingBulk = await h.cache.withDatabase((db) =>
          db.getFirst<{ readonly event_id: string }>(
            'SELECT event_id FROM calendar_cached_events WHERE event_id = ?',
            ['evt_delegate_rollback'],
          ),
        );
        expect(survivingBulk?.event_id).toBe('evt_delegate_rollback');
        expect(
          (await listRecentOpenedItems(h.cache)).map((r) => `${r.pillar}:${r.itemId}`),
        ).toEqual(['calendar:evt_delegate_rollback']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 6: Hardened Drive ↔ Notes eviction, two-table non-Note lookup & post-commit Drive sync hooks (#1737)', () => {
    it('resolves folder paths from drive_cached_items and direct bulk children, unions both Drive tables for affectedDriveIds and recents-before-delete, and preserves LIKE-escaped siblings', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const search = createOfflineSearchStore({ cache: h.cache });
        // 1. Folder exists ONLY in `drive_cached_items` (absent from `drive_search_items`),
        //    with SQL LIKE metacharacters (`%`, `_`, `\`) in its path.
        // 2. Unindexed folder (`fld_bulk_child_parent`) is absent from BOTH Drive tables,
        //    with only a direct child in `drive_cached_items` providing the folder path.
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_bulk_only',
            parent_id: null,
            kind: 'folder',
            name: '100%_Bulk\\Alpha',
            path: '/100%_Bulk\\Alpha',
          }),
          makeDriveItem({
            id: 'drv_bulk_only_child',
            parent_id: 'fld_bulk_only',
            kind: 'file',
            name: 'BulkOnlyChild.pdf',
            path: '/100%_Bulk\\Alpha/BulkOnlyChild.pdf',
          }),
          makeDriveItem({
            id: 'drv_bulk_like_sibling',
            parent_id: 'fld_safe_sibling',
            kind: 'file',
            name: 'LikeSiblingSafe.pdf',
            path: '/100XXBulk\\Alpha/LikeSiblingSafe.pdf',
          }),
          makeDriveItem({
            id: 'drv_direct_bulk_child',
            parent_id: 'fld_bulk_child_parent',
            kind: 'file',
            name: 'DirectBulkChild.pdf',
            path: '/BulkChildOnly/DirectBulkChild.pdf',
          }),
        ]);

        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'drv_search_deep_under_bulk',
            parent_id: 'fld_uncached_sub',
            kind: 'file',
            name: 'DeepUnderBulk.pdf',
            path: '/100%_Bulk\\Alpha/Sub/DeepUnderBulk.pdf',
          }),
          makeDriveItem({
            id: 'drv_search_like_sibling',
            parent_id: 'fld_safe_sibling',
            kind: 'file',
            name: 'SearchLikeSiblingSafe.pdf',
            path: '/100XXBulk\\Alpha/SearchLikeSiblingSafe.pdf',
          }),
          makeDriveItem({
            id: 'drv_search_deep_under_child_parent',
            parent_id: 'fld_uncached_deep_2',
            kind: 'file',
            name: 'DeepUnderChildParent.pdf',
            path: '/BulkChildOnly/Sub/DeepUnderChildParent.pdf',
          }),
        ]);

        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_under_bulk_folder',
            title: 'NoteUnderBulkFolder',
            name: 'NoteUnderBulkFolder.md',
            path: '/100%_Bulk\\Alpha/Sub/NoteUnderBulkFolder.md',
            parentId: 'fld_uncached_sub',
            content: 'Nested under bulk-only folder.',
            etag: '"nb-1"',
          },
          {
            noteId: 'nt_like_sibling_safe',
            title: 'NoteLikeSiblingSafe',
            name: 'NoteLikeSiblingSafe.md',
            path: '/100XXBulk\\Alpha/NoteLikeSiblingSafe.md',
            parentId: 'fld_safe_sibling',
            content: 'Must survive LIKE escaping.',
            etag: '"nb-2"',
          },
          {
            noteId: 'nt_under_bulk_child_parent',
            title: 'NoteUnderBulkChildParent',
            name: 'NoteUnderBulkChildParent.md',
            path: '/BulkChildOnly/Sub/NoteUnderBulkChildParent.md',
            parentId: 'fld_uncached_deep_2',
            content: 'Nested under unindexed folder resolved via direct bulk child.',
            etag: '"nb-3"',
          },
        ]);

        for (const rec of [
          { pillar: 'drive' as const, itemId: 'drv_bulk_only_child', title: 'BulkOnlyChild' },
          {
            pillar: 'drive' as const,
            itemId: 'drv_search_deep_under_bulk',
            title: 'DeepUnderBulk',
          },
          { pillar: 'notes' as const, itemId: 'nt_under_bulk_folder', title: 'NoteUnderBulk' },
          {
            pillar: 'drive' as const,
            itemId: 'drv_bulk_like_sibling',
            title: 'LikeSiblingSafe',
          },
          { pillar: 'drive' as const, itemId: 'drv_direct_bulk_child', title: 'DirectBulkChild' },
          {
            pillar: 'notes' as const,
            itemId: 'nt_under_bulk_child_parent',
            title: 'NoteUnderBulkChildParent',
          },
        ]) {
          await recordRecentOpenedItem(h.cache, rec);
        }

        const sqlLog: string[] = [];
        const evictedBulkOnly = await h.cache.withTransaction((tx) =>
          evictDriveAndNoteSubtreeInTx(
            {
              ...tx,
              run: (sql, params) => {
                sqlLog.push(sql.replace(/\s+/g, ' ').trim());
                return tx.run(sql, params);
              },
            },
            'fld_bulk_only',
          ),
        );

        expect(evictedBulkOnly.folderPath).toBe('/100%_Bulk\\Alpha');
        expect([...evictedBulkOnly.affectedDriveIds].sort()).toEqual([
          'drv_bulk_only_child',
          'drv_search_deep_under_bulk',
          'fld_bulk_only',
        ]);
        expect(evictedBulkOnly.affectedNoteIds).toEqual(['nt_under_bulk_folder']);
        expect(evictedBulkOnly.driveEvicted).toBe(1);
        expect(evictedBulkOnly.notesEvicted).toBe(1);
        expect(evictedBulkOnly.recentItemsRemoved).toBe(3);

        // Verify `recent_opened_items` deletes execute strictly BEFORE search/notes row deletes.
        const lastRecentDeleteIdx = sqlLog.reduce(
          (acc, sql, idx) => (sql.startsWith('DELETE FROM recent_opened_items') ? idx : acc),
          -1,
        );
        const firstRowDeleteIdx = sqlLog.findIndex(
          (sql) =>
            sql.startsWith('DELETE FROM drive_search_items') ||
            sql.startsWith('DELETE FROM notes_offline_text'),
        );
        expect(lastRecentDeleteIdx).toBeGreaterThanOrEqual(0);
        expect(firstRowDeleteIdx).toBeGreaterThan(lastRecentDeleteIdx);

        // LIKE-escaped siblings survived untouched.
        expect(await search.searchDrive('SearchLikeSiblingSafe')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_like_sibling_safe')).not.toBeNull();

        // Direct-child fallback via `drive_cached_items` resolves `/BulkChildOnly` and cascades deep descendants.
        const staleToken = h.core.fences.captureFetchToken();
        const hookCalls: (readonly string[])[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
          onDriveTombstones: (ids) => hookCalls.push(ids),
        });

        const res = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_bulk_child_parent',
            op: 'delete',
          },
        ]);

        expect(res.ok).toBe(true);
        expect(res.driveEvicted).toBe(2);
        expect(res.notesEvicted).toBe(1);
        expect(res.recentItemsRemoved).toBe(2);
        expect(await search.searchDrive('DeepUnderChildParent')).toEqual([]);
        expect(
          await readNoteFromStore({ cache: h.cache }, 'nt_under_bulk_child_parent'),
        ).toBeNull();

        // Bulk-only direct child and search deep descendant are both fenced and sent to tombstone hook.
        expect(h.core.fences.isIdFenced('drive', 'drv_direct_bulk_child', staleToken)).toBe(true);
        expect(
          h.core.fences.isIdFenced('drive', 'drv_search_deep_under_child_parent', staleToken),
        ).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'nt_under_bulk_child_parent', staleToken)).toBe(
          true,
        );
        expect(hookCalls.flat().sort()).toEqual([
          'drv_direct_bulk_child',
          'drv_search_deep_under_child_parent',
          'fld_bulk_child_parent',
          'nt_under_bulk_child_parent',
        ]);

        // Surviving LIKE-sibling recent remained intact.
        expect(
          (await listRecentOpenedItems(h.cache)).map((r) => `${r.pillar}:${r.itemId}`),
        ).toEqual(['drive:drv_bulk_like_sibling']);
      } finally {
        await h.cleanup();
      }
    });

    it('runs multi-level parent_id BFS across both drive_cached_items and drive_search_items when no folder path exists (including cycle safety and bulk-parent precedence)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const search = createOfflineSearchStore({ cache: h.cache });
        // Hierarchy with NO paths (`path = ''`), alternating across bulk and search tables:
        //   fld_bfs_root (deleted, not cached)
        //     ├── fld_bfs_l1 (bulk only)
        //     │     ├── fld_bfs_l2 (search only)
        //     │     │     ├── drv_bfs_l3_bulk (bulk only)
        //     │     │     ├── drv_bfs_l3_search (search only)
        //     │     │     └── nt_bfs_l3 (notes_offline_text)
        //     │     ├── nt_bfs_note_folder (notes_offline_text via note_folder_id = fld_bfs_l1)
        //     │     └── fld_bfs_cycle (bulk, points back to fld_bfs_l1 via fld_bfs_cycle_b)
        //     └── drv_bfs_moved_away (stale search parent_id = fld_bfs_root, bulk parent_id = fld_safe)
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_bfs_l1',
            parent_id: 'fld_bfs_root',
            kind: 'folder',
            name: 'Level1',
            path: '',
          }),
          makeDriveItem({
            id: 'drv_bfs_l3_bulk',
            parent_id: 'fld_bfs_l2',
            kind: 'file',
            name: 'LeafBulk.pdf',
            path: '',
          }),
          makeDriveItem({
            id: 'fld_bfs_cycle',
            parent_id: 'fld_bfs_l1',
            kind: 'folder',
            name: 'CycleA',
            path: '',
          }),
          makeDriveItem({
            id: 'drv_bfs_moved_away',
            parent_id: 'fld_safe_other',
            kind: 'file',
            name: 'MovedAwayBfs.pdf',
            path: '',
          }),
          makeDriveItem({
            id: 'drv_bfs_unrelated',
            parent_id: 'fld_safe_other',
            kind: 'file',
            name: 'UnrelatedBfs.pdf',
            path: '',
          }),
        ]);

        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_bfs_l2',
            parent_id: 'fld_bfs_l1',
            kind: 'folder',
            name: 'Level2',
            path: '',
          }),
          makeDriveItem({
            id: 'drv_bfs_l3_search',
            parent_id: 'fld_bfs_l2',
            kind: 'file',
            name: 'LeafSearchToken.pdf',
            path: '',
          }),
          // Introduce a search-table cycle edge back to `fld_bfs_l1`
          makeDriveItem({
            id: 'fld_bfs_l1',
            parent_id: 'fld_bfs_cycle',
            kind: 'folder',
            name: 'Level1',
            path: '',
          }),
          // Stale search row pointing to deleted root while bulk says it moved to `fld_safe_other`
          makeDriveItem({
            id: 'drv_bfs_moved_away',
            parent_id: 'fld_bfs_root',
            kind: 'file',
            name: 'MovedAwayBfsToken.pdf',
            path: '',
          }),
        ]);

        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_bfs_l3',
            title: 'BfsLeafNote',
            name: 'BfsLeafNote.md',
            path: '',
            parentId: 'fld_bfs_l2',
            content: 'Grandchild note under pathless folder.',
            etag: '"nb-l3"',
          },
          {
            noteId: 'nt_bfs_note_folder',
            title: 'BfsFolderNote',
            name: 'BfsFolderNote.md',
            path: '',
            parentId: null,
            noteFolderId: 'fld_bfs_l1',
            content: 'Note linked by note_folder_id.',
            etag: '"nb-nf"',
          },
        ]);

        for (const rec of [
          { pillar: 'drive' as const, itemId: 'drv_bfs_l3_bulk', title: 'LeafBulk' },
          { pillar: 'drive' as const, itemId: 'drv_bfs_l3_search', title: 'LeafSearch' },
          { pillar: 'notes' as const, itemId: 'nt_bfs_l3', title: 'BfsLeafNote' },
          { pillar: 'drive' as const, itemId: 'drv_bfs_moved_away', title: 'MovedAwayBfs' },
        ]) {
          await recordRecentOpenedItem(h.cache, rec);
        }

        const staleToken = h.core.fences.captureFetchToken();
        const hookCalls: (readonly string[])[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
          onDriveTombstones: (ids) => hookCalls.push(ids),
        });

        const res = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_bfs_root',
            op: 'delete',
          },
        ]);

        expect(res.ok).toBe(true);
        // 3 search rows (`fld_bfs_l2`, `drv_bfs_l3_search`, `fld_bfs_l1`) + 3 bulk rows (`fld_bfs_l1`, `drv_bfs_l3_bulk`, `fld_bfs_cycle`) evicted
        expect(res.driveEvicted).toBe(6);
        expect(res.notesEvicted).toBe(2);
        expect(res.recentItemsRemoved).toBe(3);

        // Multi-level descendants across both tables are evicted, fenced, and notified.
        expect(await search.searchDrive('LeafSearchToken')).toEqual([]);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_bfs_l3')).toBeNull();
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_bfs_note_folder')).toBeNull();
        expect(h.core.fences.isIdFenced('drive', 'drv_bfs_l3_bulk', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('drive', 'drv_bfs_l3_search', staleToken)).toBe(true);
        expect(h.core.fences.isIdFenced('notes', 'nt_bfs_l3', staleToken)).toBe(true);
        expect(hookCalls.flat().sort()).toEqual([
          'drv_bfs_l3_bulk',
          'drv_bfs_l3_search',
          'fld_bfs_cycle',
          'fld_bfs_l1',
          'fld_bfs_l2',
          'fld_bfs_root',
          'nt_bfs_l3',
          'nt_bfs_note_folder',
        ]);

        // Moved-away item (bulk `parent_id = fld_safe_other`) survived untouched!
        expect(await search.searchDrive('MovedAwayBfsToken')).toHaveLength(1);
        expect(h.core.fences.isIdFenced('drive', 'drv_bfs_moved_away', staleToken)).toBe(false);
        expect(
          (await listRecentOpenedItems(h.cache)).map((r) => `${r.pillar}:${r.itemId}`),
        ).toEqual(['drive:drv_bfs_moved_away']);
      } finally {
        await h.cleanup();
      }
    });

    it('excludes path-prefix matches whose known parent_id chain no longer passes through the deleted folder across both cross-batch and same-batch old-parent deletes', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const search = createOfflineSearchStore({ cache: h.cache });
        // --- Cross-batch old-parent delete ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_old',
            parent_id: null,
            kind: 'folder',
            name: 'Old',
            path: '/Old',
          }),
          makeDriveItem({
            id: 'fld_dest',
            parent_id: null,
            kind: 'folder',
            name: 'Dest',
            path: '/Dest',
          }),
          makeDriveItem({
            id: 'drv_moved_to_dest',
            parent_id: 'fld_dest',
            kind: 'file',
            name: 'MovedToDest.pdf',
            path: '/Old/MovedToDest.pdf',
          }),
          makeDriveItem({
            id: 'drv_moved_to_root',
            parent_id: null,
            kind: 'file',
            name: 'MovedToRoot.pdf',
            path: '/Old/MovedToRoot.pdf',
          }),
          makeDriveItem({
            id: 'drv_moved_to_uncached',
            parent_id: 'fld_uncached_dest',
            kind: 'file',
            name: 'MovedToUncached.pdf',
            path: '/Old/MovedToUncached.pdf',
          }),
          makeDriveItem({
            id: 'fld_moved_sub',
            parent_id: 'fld_dest',
            kind: 'folder',
            name: 'Sub',
            path: '/Old/Sub',
          }),
          makeDriveItem({
            id: 'drv_inside_moved_sub',
            parent_id: 'fld_moved_sub',
            kind: 'file',
            name: 'InsideMovedSub.pdf',
            path: '/Old/Sub/InsideMovedSub.pdf',
          }),
          makeDriveItem({
            id: 'drv_still_direct',
            parent_id: 'fld_old',
            kind: 'file',
            name: 'StayDirect.pdf',
            path: '/Old/StayDirect.pdf',
          }),
        ]);

        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_old',
            parent_id: null,
            kind: 'folder',
            name: 'Old',
            path: '/Old',
          }),
          makeDriveItem({
            id: 'drv_inside_moved_sub',
            parent_id: 'fld_moved_sub',
            kind: 'file',
            name: 'InsideMovedSubToken.pdf',
            path: '/Old/Sub/InsideMovedSub.pdf',
          }),
          makeDriveItem({
            id: 'drv_still_direct',
            parent_id: 'fld_old',
            kind: 'file',
            name: 'StayDirectToken.pdf',
            path: '/Old/StayDirect.pdf',
          }),
          makeDriveItem({
            id: 'drv_still_uncached_sub',
            parent_id: 'fld_uncached_real_sub',
            kind: 'file',
            name: 'StayUncachedSubToken.pdf',
            path: '/Old/RealSub/StayUncachedSub.pdf',
          }),
        ]);

        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_inside_moved_sub',
            title: 'NoteInsideMovedSub',
            name: 'NoteInsideMovedSub.md',
            path: '/Old/Sub/NoteInsideMovedSub.md',
            parentId: 'fld_moved_sub',
            // Even with stale `note_folder_id = 'fld_old'`, known `parent_id` chain moved out!
            noteFolderId: 'fld_old',
            content: 'Moved out inside subfolder.',
            etag: '"nm-1"',
          },
          {
            noteId: 'nt_still_uncached_sub',
            title: 'NoteStillUncachedSub',
            name: 'NoteStillUncachedSub.md',
            path: '/Old/RealSub/NoteStillUncachedSub.md',
            parentId: 'fld_uncached_real_sub',
            content: 'Still inside deleted folder under uncached subfolder.',
            etag: '"nm-2"',
          },
        ]);

        for (const rec of [
          { pillar: 'drive' as const, itemId: 'drv_inside_moved_sub', title: 'InsideMovedSub' },
          { pillar: 'notes' as const, itemId: 'nt_inside_moved_sub', title: 'NoteInsideMovedSub' },
          { pillar: 'drive' as const, itemId: 'drv_still_direct', title: 'StayDirect' },
          {
            pillar: 'notes' as const,
            itemId: 'nt_still_uncached_sub',
            title: 'NoteStillUncachedSub',
          },
        ]) {
          await recordRecentOpenedItem(h.cache, rec);
        }

        const staleToken = h.core.fences.captureFetchToken();
        const hookCalls: (readonly string[])[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
          onDriveTombstones: (ids) => hookCalls.push(ids),
        });

        const resCross = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_old',
            op: 'delete',
          },
        ]);

        expect(resCross.ok).toBe(true);
        // 3 search rows (`fld_old`, `drv_still_direct`, `drv_still_uncached_sub`) + 2 bulk rows (`fld_old`, `drv_still_direct`) evicted;
        // `drv_inside_moved_sub` survived!
        expect(resCross.driveEvicted).toBe(5);
        expect(resCross.notesEvicted).toBe(1);
        expect(resCross.recentItemsRemoved).toBe(2);

        expect(await search.searchDrive('InsideMovedSubToken')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_inside_moved_sub')).not.toBeNull();
        expect(await search.searchDrive('StayDirectToken')).toEqual([]);
        expect(await search.searchDrive('StayUncachedSubToken')).toEqual([]);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_still_uncached_sub')).toBeNull();

        expect(hookCalls.flat().sort()).toEqual([
          'drv_still_direct',
          'drv_still_uncached_sub',
          'fld_old',
          'nt_still_uncached_sub',
        ]);
        for (const survivedId of [
          'drv_moved_to_dest',
          'drv_moved_to_root',
          'drv_moved_to_uncached',
          'fld_moved_sub',
          'drv_inside_moved_sub',
        ]) {
          expect(h.core.fences.isIdFenced('drive', survivedId, staleToken)).toBe(false);
        }
        expect(h.core.fences.isIdFenced('notes', 'nt_inside_moved_sub', staleToken)).toBe(false);
        expect(h.core.fences.isIdFenced('notes', 'nt_still_uncached_sub', staleToken)).toBe(true);
        expect(
          (await listRecentOpenedItems(h.cache)).map((r) => `${r.pillar}:${r.itemId}`).sort(),
        ).toEqual(['drive:drv_inside_moved_sub', 'notes:nt_inside_moved_sub']);

        // --- Same-batch move-to-root followed by old-parent delete via Phase 1 delegate ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_batch_old',
            parent_id: null,
            kind: 'folder',
            name: 'BatchOld',
            path: '/BatchOld',
          }),
          makeDriveItem({
            id: 'fld_batch_sub',
            parent_id: 'fld_batch_old',
            kind: 'folder',
            name: 'Sub',
            path: '/BatchOld/Sub',
          }),
          makeDriveItem({
            id: 'drv_batch_grandchild',
            parent_id: 'fld_batch_sub',
            kind: 'file',
            name: 'BatchLive.pdf',
            path: '/BatchOld/Sub/BatchLive.pdf',
          }),
        ]);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_batch_old',
            parent_id: null,
            kind: 'folder',
            name: 'BatchOld',
            path: '/BatchOld',
          }),
          makeDriveItem({
            id: 'fld_batch_sub',
            parent_id: 'fld_batch_old',
            kind: 'folder',
            name: 'Sub',
            path: '/BatchOld/Sub',
          }),
          makeDriveItem({
            id: 'drv_batch_grandchild',
            parent_id: 'fld_batch_sub',
            kind: 'file',
            name: 'BatchLiveToken.pdf',
            path: '/BatchOld/Sub/BatchLive.pdf',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_batch_grandchild',
            title: 'BatchLiveNote',
            name: 'BatchLiveNote.md',
            path: '/BatchOld/Sub/BatchLiveNote.md',
            parentId: 'fld_batch_sub',
            content: 'Moved out in the same sync batch.',
            etag: '"nb-live"',
          },
        ]);
        await recordRecentOpenedItem(h.cache, {
          pillar: 'drive',
          itemId: 'drv_batch_grandchild',
          title: 'BatchLive',
        });

        let delegateAffectedDrive: readonly string[] = [];
        let delegateAffectedNotes: readonly string[] = [];
        const sameBatchCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: async (change, ctx) => {
              if (change.op === 'upsert') {
                const nextParent = (change.parent_id ?? '').trim();
                await ctx.tx.run('UPDATE drive_cached_items SET parent_id = ? WHERE item_id = ?', [
                  nextParent,
                  change.resource_id,
                ]);
                await ctx.tx.run(
                  "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(parent_id, '') <> ?",
                  [change.resource_id, nextParent],
                );
                return;
              }
              if (change.op === 'delete') {
                const evicted = await ctx.evictDriveAndNoteSubtree(ctx.tx, change.resource_id);
                delegateAffectedDrive = evicted.affectedDriveIds;
                delegateAffectedNotes = evicted.affectedNoteIds;
                return {
                  driveEvicted: evicted.driveEvicted,
                  notesEvicted: evicted.notesEvicted,
                  recentItemsRemoved: evicted.recentItemsRemoved,
                };
              }
            },
          }),
        });

        const resSameBatch = await sameBatchCoord.reconcileSyncChanges([
          {
            seq: 1,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_batch_sub',
            parent_id: undefined,
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_batch_old',
            op: 'delete',
          },
        ]);

        expect(resSameBatch.ok).toBe(true);
        expect(delegateAffectedDrive).toEqual(['fld_batch_old']);
        expect(delegateAffectedNotes).toEqual([]);
        expect(await search.searchDrive('BatchLiveToken')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_batch_grandchild')).not.toBeNull();
        expect(
          (await listRecentOpenedItems(h.cache)).some(
            (r) => r.pillar === 'drive' && r.itemId === 'drv_batch_grandchild',
          ),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    });

    it('checks both drive_cached_items and drive_search_items in lookupKnownNonNoteDriveIds with bulk taking precedence on conflict and empty extensions excluded', async () => {
      const h = await createStoreCoreTestContext();
      try {
        await seedDriveBulkItems(h.cache, [
          // Bulk-only rows
          makeDriveItem({
            id: 'bulk_folder',
            kind: 'folder',
            name: 'notes.md',
            path: '/notes.md',
          }),
          makeDriveItem({
            id: 'bulk_pdf',
            kind: 'file',
            name: 'Contract.PDF',
            path: '/Contract.PDF',
          }),
          makeDriveItem({
            id: 'bulk_md',
            kind: 'file',
            name: 'Journal.MD',
            path: '/Journal.MD',
          }),
          makeDriveItem({
            id: 'bulk_no_ext',
            kind: 'file',
            name: 'Makefile',
            path: '/Makefile',
          }),
          makeDriveItem({
            id: 'bulk_dotfile',
            kind: 'file',
            name: '.gitignore',
            path: '/.gitignore',
          }),
          makeDriveItem({
            id: 'bulk_trailing_dot',
            kind: 'file',
            name: 'draft.',
            path: '/draft.',
          }),
          // Conflict rows (bulk takes precedence over stale search rows)
          makeDriveItem({
            id: 'conflict_bulk_md_search_pdf',
            kind: 'file',
            name: 'RenamedToNote.md',
            path: '/RenamedToNote.md',
          }),
          makeDriveItem({
            id: 'conflict_bulk_pdf_search_md',
            kind: 'file',
            name: 'Exported.pdf',
            path: '/Exported.pdf',
          }),
          makeDriveItem({
            id: 'conflict_bulk_empty_ext_search_pdf',
            kind: 'file',
            name: 'Untitled',
            path: '/Untitled',
          }),
          makeDriveItem({
            id: 'conflict_bulk_folder_search_md',
            kind: 'folder',
            name: 'ConvertedFolder',
            path: '/ConvertedFolder',
          }),
        ]);

        await seedDriveSearchItems(h.cache, [
          // Search-only rows
          makeDriveItem({
            id: 'search_folder',
            kind: 'folder',
            name: 'Archive',
            path: '/Archive',
          }),
          makeDriveItem({
            id: 'search_png',
            kind: 'file',
            name: 'Photo.png',
            path: '/Photo.png',
          }),
          makeDriveItem({
            id: 'search_md',
            kind: 'file',
            name: 'Notes.md',
            path: '/Notes.md',
          }),
          makeDriveItem({
            id: 'search_no_ext',
            kind: 'file',
            name: 'README',
            path: '/README',
          }),
          // Stale search rows conflicting with bulk
          makeDriveItem({
            id: 'conflict_bulk_md_search_pdf',
            kind: 'file',
            name: 'Old.pdf',
            path: '/Old.pdf',
          }),
          makeDriveItem({
            id: 'conflict_bulk_pdf_search_md',
            kind: 'file',
            name: 'Old.md',
            path: '/Old.md',
          }),
          makeDriveItem({
            id: 'conflict_bulk_empty_ext_search_pdf',
            kind: 'file',
            name: 'Old.pdf',
            path: '/Old.pdf',
          }),
          makeDriveItem({
            id: 'conflict_bulk_folder_search_md',
            kind: 'file',
            name: 'Old.md',
            path: '/Old.md',
          }),
        ]);

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates(),
        });

        const nonNotes = await coordinator.lookupKnownNonNoteDriveIds([
          'bulk_folder',
          'bulk_pdf',
          'bulk_md',
          'bulk_no_ext',
          'bulk_dotfile',
          'bulk_trailing_dot',
          'search_folder',
          'search_png',
          'search_md',
          'search_no_ext',
          'conflict_bulk_md_search_pdf',
          'conflict_bulk_pdf_search_md',
          'conflict_bulk_empty_ext_search_pdf',
          'conflict_bulk_folder_search_md',
          'unknown_id',
          ' bulk_pdf ',
        ]);

        expect([...nonNotes].sort()).toEqual([
          'bulk_folder',
          'bulk_pdf',
          'conflict_bulk_folder_search_md',
          'conflict_bulk_pdf_search_md',
          'search_folder',
          'search_png',
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it('buffers Phase 1 Drive tombstone-hook notifications per chunk, fires strictly after each chunk commits, and never marks IDs notified on rollback', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Per-chunk post-commit timing: hooks do NOT fire while tx is open,
        //    and DO fire immediately after chunk 0 commits (before chunk 1 starts).
        const events: string[] = [];
        const hookCalls: (readonly string[])[] = [];

        const timingCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveTombstones: (ids) => {
            hookCalls.push(ids);
            events.push(`hook:${ids.join(',')}`);
          },
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: async (change, ctx) => {
              events.push(`tx:enter:${change.resource_id}`);
              ctx.notifyDriveTombstones([change.resource_id, `${change.resource_id}_desc`]);
              events.push(`tx:after_notify:${change.resource_id}`);
              return { driveEvicted: 1 };
            },
          }),
        });

        const timingRes = await timingCoord.reconcileSyncChanges(
          [
            { pillar: 'drive', resource_type: 'item', resource_id: 'fld_c0', op: 'delete' },
            { pillar: 'drive', resource_type: 'item', resource_id: 'fld_c1', op: 'delete' },
          ],
          { chunkSize: 1 },
        );
        expect(timingRes.ok).toBe(true);
        expect(timingRes.chunksCommitted).toBe(2);
        expect(hookCalls.flat()).toEqual(['fld_c0', 'fld_c0_desc', 'fld_c1', 'fld_c1_desc']);
        // Chunk 0 hook fired strictly AFTER chunk 0 tx exited and strictly BEFORE chunk 1 tx entered!
        const c0AfterNotify = events.indexOf('tx:after_notify:fld_c0');
        const c0Hook = events.findIndex((e) => e.startsWith('hook:') && e.includes('fld_c0'));
        const c1Enter = events.indexOf('tx:enter:fld_c1');
        const c1AfterNotify = events.indexOf('tx:after_notify:fld_c1');
        const c1Hook = events.findIndex((e) => e.startsWith('hook:') && e.includes('fld_c1'));
        expect(c0Hook).toBeGreaterThan(c0AfterNotify);
        expect(c1Enter).toBeGreaterThan(c0Hook);
        expect(c1Hook).toBeGreaterThan(c1AfterNotify);

        // 2. Rollback via error thrown inside chunk after `ctx.notifyDriveTombstones`:
        //    hook must NOT fire, and retrying must still notify the IDs cleanly.
        const throwHookCalls: (readonly string[])[] = [];
        let shouldThrowInChunk = true;
        const throwCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveTombstones: (ids) => throwHookCalls.push(ids),
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: async (change, ctx) => {
              if (change.resource_id === 'fld_rb_1') {
                ctx.notifyDriveTombstones(['fld_rb_1', 'drv_rb_desc']);
              } else if (change.resource_id === 'fld_rb_boom' && shouldThrowInChunk) {
                throw new Error('simulated chunk rollback');
              }
              return { driveEvicted: 1 };
            },
          }),
        });

        await expect(
          throwCoord.reconcileSyncChanges(
            [
              { pillar: 'drive', resource_type: 'item', resource_id: 'fld_rb_1', op: 'delete' },
              { pillar: 'drive', resource_type: 'item', resource_id: 'fld_rb_boom', op: 'delete' },
            ],
            { chunkSize: 2 },
          ),
        ).rejects.toThrow('simulated chunk rollback');
        expect(throwHookCalls).toEqual([]);

        // Retry with throw disabled: IDs were never marked notified on rollback, so they fire now!
        shouldThrowInChunk = false;
        const retryThrowRes = await throwCoord.reconcileSyncChanges(
          [
            { pillar: 'drive', resource_type: 'item', resource_id: 'fld_rb_1', op: 'delete' },
            { pillar: 'drive', resource_type: 'item', resource_id: 'fld_rb_boom', op: 'delete' },
          ],
          { chunkSize: 2 },
        );
        expect(retryThrowRes.ok).toBe(true);
        expect(throwHookCalls.flat().sort()).toEqual(['drv_rb_desc', 'fld_rb_1', 'fld_rb_boom']);

        // 3. Rollback on COMMIT failure (SQLITE_FULL thrown after `writeChunk` completes):
        //    hook must NOT fire, and IDs must still notify on subsequent commit!
        const commitFailErr = Object.assign(new Error('SQLITE_FULL: commit failed'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        let failNextCommit = false;
        const baseDriver = createNodeSqliteDriver();
        const commitFailDriver: SqliteDatabaseDriver = {
          async open(filePath: string): Promise<SqliteDatabase> {
            const inner = await baseDriver.open(filePath);
            return {
              path: inner.path,
              exec: (sql) => inner.exec(sql),
              run: (sql, params) => inner.run(sql, params),
              getFirst: (sql, params) => inner.getFirst(sql, params),
              getAll: (sql, params) => inner.getAll(sql, params),
              close: () => inner.close(),
              async transaction(fn) {
                if (failNextCommit) {
                  failNextCommit = false;
                  return inner.transaction(async (tx) => {
                    await fn(tx);
                    throw commitFailErr;
                  });
                }
                return inner.transaction(fn);
              },
            };
          },
          deleteFile: (filePath) => baseDriver.deleteFile(filePath),
          fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
        };

        const { store: commitCache } = await openCacheDatabase({
          dbPath: `${h.tempDir}/commit-rollback-cache.db`,
          driver: commitFailDriver,
        });
        try {
          const commitSearch = createOfflineSearchStore({ cache: commitCache });
          await seedDriveSearchItems(commitCache, [
            makeDriveItem({
              id: 'fld_commit_fail',
              parent_id: null,
              kind: 'folder',
              name: 'CommitFail',
              path: '/CommitFail',
            }),
            makeDriveItem({
              id: 'drv_commit_fail_child',
              parent_id: 'fld_commit_fail',
              kind: 'file',
              name: 'CommitFailChild.pdf',
              path: '/CommitFail/CommitFailChild.pdf',
            }),
          ]);

          const commitCore = createStoreCoreBundle({
            ...h.ctx,
            storage: { cache: commitCache, durable: null },
          });
          const commitHookCalls: (readonly string[])[] = [];
          const commitCoord = createSyncReconcileCoordinator({
            cache: commitCore.cache,
            queue: commitCore.queue,
            fences: commitCore.fences,
            storeDelegates: createStrictSyncReconcileStoreDelegates({
              drive: createDriveSyncReconcileDelegate(),
            }),
            onDriveTombstones: (ids) => commitHookCalls.push(ids),
          });

          // First attempt fails on COMMIT (SQLITE_FULL) -> rolled back, zero hook calls!
          failNextCommit = true;
          const failedCommitRes = await commitCoord.reconcileSyncChanges([
            {
              pillar: 'drive',
              resource_type: 'item',
              resource_id: 'fld_commit_fail',
              op: 'delete',
            },
          ]);
          expect(failedCommitRes.ok).toBe(false);
          expect(failedCommitRes.stoppedReason).toBe('disk_full');
          expect(failedCommitRes.chunksCommitted).toBe(0);
          expect(commitHookCalls).toEqual([]);
          // Rows were rolled back cleanly in SQLite too!
          expect(await commitSearch.searchDrive('CommitFailChild')).toHaveLength(1);

          // Second attempt succeeds -> commits and fires tombstone hooks for folder + child!
          const retryCommitRes = await commitCoord.reconcileSyncChanges([
            {
              pillar: 'drive',
              resource_type: 'item',
              resource_id: 'fld_commit_fail',
              op: 'delete',
            },
          ]);
          expect(retryCommitRes.ok).toBe(true);
          expect(retryCommitRes.chunksCommitted).toBe(1);
          expect(commitHookCalls.flat().sort()).toEqual([
            'drv_commit_fail_child',
            'fld_commit_fail',
          ]);
        } finally {
          await commitCache.close();
        }
      } finally {
        await h.cleanup();
      }
    });

    it('exposes registerDriveLiveUpsertHook and onDriveLiveUpserts firing strictly post-commit so mid-run restores clear active prefetch deletedDuringRun entries', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const deletedDuringRun = new Set<string>();
        const events: string[] = [];
        const staticUpserts: (readonly string[])[] = [];
        const dynamicUpserts: (readonly string[])[] = [];

        const observedTasksChanges: string[] = [];
        let failRollbackChunk = false;

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveTombstones: (ids) => {
            events.push(`tombstone:${ids.join(',')}`);
            for (const id of ids) {
              deletedDuringRun.add(id);
            }
          },
          onDriveLiveUpserts: (ids) => {
            staticUpserts.push(ids);
            events.push(`static_upsert:${ids.join(',')}`);
          },
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: async (change) => {
              events.push(`tx:${change.op}:${change.resource_type}:${change.resource_id}`);
              if (failRollbackChunk && change.resource_id === 'drv_rollback_restore') {
                throw new Error('simulated live-upsert chunk rollback');
              }
            },
            tasks: async (change) => {
              observedTasksChanges.push(change.resource_id);
            },
          }),
        });

        const unsubscribeUpsert = coordinator.registerDriveLiveUpsertHook((ids) => {
          dynamicUpserts.push(ids);
          events.push(`dynamic_upsert:${ids.join(',')}`);
          for (const id of ids) {
            deletedDuringRun.delete(id);
          }
        });

        // Batch 1: delete two items during an active prefetch run.
        const b1 = await coordinator.reconcileSyncChanges([
          { pillar: 'drive', resource_type: 'item', resource_id: 'drv_midrun', op: 'delete' },
          {
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'drv_still_deleted',
            op: 'upsert',
          },
          // Non-live-upsert events must never trigger live-upsert hooks:
          { pillar: 'drive', resource_type: 'storage', resource_id: 'quota', op: 'upsert' },
          { pillar: 'drive', resource_type: 'trash_item', resource_id: 'drv_purged', op: 'delete' },
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'upsert' },
        ]);
        expect(b1.ok).toBe(true);
        expect(observedTasksChanges).toEqual(['tsk_1']);
        expect([...deletedDuringRun].sort()).toEqual(['drv_midrun', 'drv_still_deleted']);
        expect(staticUpserts).toEqual([]);
        expect(dynamicUpserts).toEqual([]);

        // Batch 2: mid-run restore of `drv_midrun` (plus another `drive_item` upsert) fires strictly post-commit!
        events.length = 0;
        const b2 = await coordinator.reconcileSyncChanges(
          [
            { pillar: 'drive', resource_type: 'item', resource_id: 'drv_midrun', op: 'upsert' },
            {
              pillar: 'drive',
              resource_type: 'drive_item',
              resource_id: 'drv_edited',
              op: 'upsert',
            },
          ],
          { chunkSize: 1 },
        );
        expect(b2.ok).toBe(true);
        expect(deletedDuringRun.has('drv_midrun')).toBe(false);
        expect(deletedDuringRun.has('drv_still_deleted')).toBe(true);
        expect(staticUpserts).toEqual([['drv_midrun'], ['drv_edited']]);
        expect(dynamicUpserts).toEqual([['drv_midrun'], ['drv_edited']]);

        // Strict per-chunk post-commit timing: chunk 0 upsert hook fired AFTER chunk 0 tx and BEFORE chunk 1 tx!
        const tx0Idx = events.indexOf('tx:upsert:item:drv_midrun');
        const hook0Idx = events.indexOf('dynamic_upsert:drv_midrun');
        const tx1Idx = events.indexOf('tx:upsert:drive_item:drv_edited');
        const hook1Idx = events.indexOf('dynamic_upsert:drv_edited');
        expect(hook0Idx).toBeGreaterThan(tx0Idx);
        expect(tx1Idx).toBeGreaterThan(hook0Idx);
        expect(hook1Idx).toBeGreaterThan(tx1Idx);

        // Batch 3: same-batch trash -> restore for an item already in `deletedDuringRun` clears it cleanly.
        deletedDuringRun.add('drv_same_batch_restore');
        const b3 = await coordinator.reconcileSyncChanges([
          {
            seq: 1,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'drv_same_batch_restore',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_same_batch_restore',
            op: 'upsert',
          },
        ]);
        expect(b3.ok).toBe(true);
        expect(deletedDuringRun.has('drv_same_batch_restore')).toBe(false);

        // Batch 4: rolled-back chunk MUST NOT fire live-upsert hooks or clear `deletedDuringRun`!
        deletedDuringRun.add('drv_rollback_restore');
        failRollbackChunk = true;
        await expect(
          coordinator.reconcileSyncChanges([
            {
              pillar: 'drive',
              resource_type: 'item',
              resource_id: 'drv_rollback_restore',
              op: 'upsert',
            },
          ]),
        ).rejects.toThrow('simulated live-upsert chunk rollback');
        expect(deletedDuringRun.has('drv_rollback_restore')).toBe(true);
        failRollbackChunk = false;

        // Unsubscribing dynamic hook stops further notifications while static hook still fires.
        unsubscribeUpsert();
        const prevDynamicLen = dynamicUpserts.length;
        const b5 = await coordinator.reconcileSyncChanges([
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_after_unsub',
            op: 'upsert',
          },
        ]);
        expect(b5.ok).toBe(true);
        expect(dynamicUpserts).toHaveLength(prevDynamicLen);
        expect(staticUpserts[staticUpserts.length - 1]).toEqual(['drv_after_unsub']);

        // Real Drive delegate path also fires live-upsert hooks post-commit.
        const realDriveUpserts: (readonly string[])[] = [];
        const realDriveCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
        });
        const unsubRealDrive = realDriveCoord.registerDriveLiveUpsertHook((ids) => {
          realDriveUpserts.push(ids);
        });
        const b6 = await realDriveCoord.reconcileSyncChanges([
          { pillar: 'drive', resource_type: 'item', resource_id: 'drv_real_1', op: 'upsert' },
          {
            pillar: 'drive',
            resource_type: 'drive_item',
            resource_id: 'drv_real_2',
            op: 'upsert',
          },
        ]);
        expect(b6.ok).toBe(true);
        expect(realDriveUpserts).toEqual([['drv_real_1', 'drv_real_2']]);
        unsubRealDrive();
      } finally {
        await h.cleanup();
      }
    });

    it('updates drive_cached_items.parent_id and item_json.parent_id in place on Drive upsert so same-batch and separate-batch moves survive old-parent delete (#1737 critic #1)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const search = createOfflineSearchStore({ cache: h.cache });
        // --- Same-batch move + delete with real Drive delegate ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_bi_old',
            parent_id: null,
            kind: 'folder',
            name: 'BiOld',
            path: '/BiOld',
          }),
          makeDriveItem({
            id: 'fld_bi_dest',
            parent_id: null,
            kind: 'folder',
            name: 'BiDest',
            path: '/BiDest',
          }),
          makeDriveItem({
            id: 'fld_bi_sub',
            parent_id: 'fld_bi_old',
            kind: 'folder',
            name: 'Sub',
            path: '/BiOld/Sub',
          }),
          makeDriveItem({
            id: 'drv_bi_child',
            parent_id: 'fld_bi_sub',
            kind: 'file',
            name: 'Child.pdf',
            path: '/BiOld/Sub/Child.pdf',
          }),
          makeDriveItem({
            id: 'drv_bi_stay',
            parent_id: 'fld_bi_old',
            kind: 'file',
            name: 'Stay.pdf',
            path: '/BiOld/Stay.pdf',
          }),
        ]);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'fld_bi_old',
            parent_id: null,
            kind: 'folder',
            name: 'BiOld',
            path: '/BiOld',
          }),
          makeDriveItem({
            id: 'fld_bi_sub',
            parent_id: 'fld_bi_old',
            kind: 'folder',
            name: 'Sub',
            path: '/BiOld/Sub',
          }),
          makeDriveItem({
            id: 'drv_bi_child',
            parent_id: 'fld_bi_sub',
            kind: 'file',
            name: 'BiMovedChildToken.pdf',
            path: '/BiOld/Sub/Child.pdf',
          }),
          makeDriveItem({
            id: 'drv_bi_stay',
            parent_id: 'fld_bi_old',
            kind: 'file',
            name: 'BiStayToken.pdf',
            path: '/BiOld/Stay.pdf',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_bi_child',
            title: 'BiMovedChildNote',
            name: 'BiMovedChildNote.md',
            path: '/BiOld/Sub/BiMovedChildNote.md',
            parentId: 'fld_bi_sub',
            content: 'Moved with subfolder in Drive delegate.',
            etag: '"nbi-1"',
          },
        ]);
        await recordRecentOpenedItem(h.cache, {
          pillar: 'drive',
          itemId: 'drv_bi_child',
          title: 'Child',
        });

        const hookCalls: (readonly string[])[] = [];
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
          onDriveTombstones: (ids) => hookCalls.push(ids),
        });

        const staleToken = h.core.fences.captureFetchToken();
        const sameBatchRes = await coordinator.reconcileSyncChanges([
          {
            seq: 1,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_bi_sub',
            parent_id: 'fld_bi_dest',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_bi_old',
            op: 'delete',
          },
        ]);

        expect(sameBatchRes.ok).toBe(true);
        // `drive_cached_items.parent_id` and `item_json.parent_id` were updated while preserving `path`.
        const updatedSub = await h.cache.withDatabase((db) =>
          db.getFirst<{ parent_id: string; path: string; item_json: string }>(
            'SELECT parent_id, path, item_json FROM drive_cached_items WHERE item_id = ?',
            ['fld_bi_sub'],
          ),
        );
        expect(updatedSub?.parent_id).toBe('fld_bi_dest');
        expect(updatedSub?.path).toBe('/BiOld/Sub');
        expect(JSON.parse(updatedSub?.item_json ?? '{}')).toMatchObject({
          id: 'fld_bi_sub',
          parent_id: 'fld_bi_dest',
          path: '/BiOld/Sub',
        });

        // Moved subfolder descendants survived; unmoved sibling was evicted.
        expect(await search.searchDrive('BiMovedChildToken')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_bi_child')).not.toBeNull();
        expect(await search.searchDrive('BiStayToken')).toEqual([]);
        expect(h.core.fences.isIdFenced('drive', 'drv_bi_child', staleToken)).toBe(false);
        expect(h.core.fences.isIdFenced('notes', 'nt_bi_child', staleToken)).toBe(false);
        expect(hookCalls.flat().sort()).toEqual(['drv_bi_stay', 'fld_bi_old']);
        expect(
          (await listRecentOpenedItems(h.cache)).some(
            (r) => r.pillar === 'drive' && r.itemId === 'drv_bi_child',
          ),
        ).toBe(true);

        // --- Separate-batch move (both to another folder and to root) + later old-parent delete ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_sep_old',
            parent_id: null,
            kind: 'folder',
            name: 'SepOld',
            path: '/SepOld',
          }),
          makeDriveItem({
            id: 'drv_sep_to_dest',
            parent_id: 'fld_sep_old',
            kind: 'file',
            name: 'SepDest.pdf',
            path: '/SepOld/SepDest.pdf',
          }),
          makeDriveItem({
            id: 'drv_sep_to_root',
            parent_id: 'fld_sep_old',
            kind: 'file',
            name: 'SepRoot.pdf',
            path: '/SepOld/SepRoot.pdf',
          }),
        ]);

        hookCalls.length = 0;
        const sepMoveToken = h.core.fences.captureFetchToken();
        const batchMove = await coordinator.reconcileSyncChanges([
          {
            seq: 10,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_sep_to_dest',
            parent_id: 'fld_bi_dest',
            op: 'upsert',
          },
          {
            seq: 11,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_sep_to_root',
            parent_id: undefined,
            op: 'upsert',
          },
        ]);
        expect(batchMove.ok).toBe(true);

        const sepRootRow = await h.cache.withDatabase((db) =>
          db.getFirst<{ parent_id: string; item_json: string }>(
            'SELECT parent_id, item_json FROM drive_cached_items WHERE item_id = ?',
            ['drv_sep_to_root'],
          ),
        );
        expect(sepRootRow?.parent_id).toBe('');
        const parsedSepRoot = JSON.parse(sepRootRow?.item_json ?? '{}') as Record<string, unknown>;
        expect('parent_id' in parsedSepRoot).toBe(false);
        expect(parsedSepRoot.parent_id).toBeUndefined();

        const batchDelete = await coordinator.reconcileSyncChanges([
          {
            seq: 12,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fld_sep_old',
            op: 'delete',
          },
        ]);
        expect(batchDelete.ok).toBe(true);
        expect(hookCalls.flat()).toEqual(['fld_sep_old']);
        expect(h.core.fences.isIdFenced('drive', 'drv_sep_to_dest', sepMoveToken)).toBe(false);
        expect(h.core.fences.isIdFenced('drive', 'drv_sep_to_root', sepMoveToken)).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('treats bulk Drive root parent_id as authoritative over stale search/Note parent_id, rejects child-derived paths owned by other folders, and evicts parentless Notes under verified deleted folders (#1737 critic #2, #3, #4)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const search = createOfflineSearchStore({ cache: h.cache });
        // --- Critic #2: Bulk root (`parent_id = ''`) takes precedence over stale search/Note parent_id ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'drv_bulk_root_file',
            parent_id: null,
            kind: 'file',
            name: 'BulkRootFile.pdf',
            path: '',
          }),
          makeDriveItem({
            id: 'nt_bulk_root_note',
            parent_id: null,
            kind: 'file',
            name: 'BulkRootNote.md',
            path: '',
          }),
        ]);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'drv_bulk_root_file',
            parent_id: 'fld_root_override_del',
            kind: 'file',
            name: 'BulkRootFileToken.pdf',
            path: '',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_bulk_root_note',
            title: 'BulkRootNote',
            name: 'BulkRootNote.md',
            path: '',
            parentId: 'fld_root_override_del',
            noteFolderId: 'fld_root_override_del',
            content: 'Moved to Drive root in drive_cached_items.',
            etag: '"nbr-1"',
          },
        ]);

        const rootEvict = await h.cache.withTransaction((tx) =>
          evictDriveAndNoteSubtreeInTx(tx, 'fld_root_override_del'),
        );
        expect(rootEvict.affectedDriveIds).toEqual(['fld_root_override_del']);
        expect(rootEvict.affectedNoteIds).toEqual([]);
        expect(await search.searchDrive('BulkRootFileToken')).toHaveLength(1);
        expect(await readNoteFromStore({ cache: h.cache }, 'nt_bulk_root_note')).not.toBeNull();

        // --- Critic #3: Child-derived folder path rejected when owned by another cached folder or sibling directory ---
        await seedDriveBulkItems(h.cache, [
          // Case 3a: `/OwnedOld` belongs to cached folder `fld_owned_old`
          makeDriveItem({
            id: 'fld_owned_old',
            parent_id: null,
            kind: 'folder',
            name: 'OwnedOld',
            path: '/OwnedOld',
          }),
          makeDriveItem({
            id: 'drv_moved_into_uncached',
            parent_id: 'fld_uncached_target',
            kind: 'file',
            name: 'moved.pdf',
            path: '/OwnedOld/moved.pdf',
          }),
          // Case 3b: `/SiblingOwned` has no cached folder row, only a direct sibling under `fld_other_owner`
          makeDriveItem({
            id: 'drv_sibling_owner_proof',
            parent_id: 'fld_other_owner',
            kind: 'file',
            name: 'keep.pdf',
            path: '/SiblingOwned/keep.pdf',
          }),
          makeDriveItem({
            id: 'drv_moved_into_uncached_b',
            parent_id: 'fld_uncached_target_b',
            kind: 'file',
            name: 'movedB.pdf',
            path: '/SiblingOwned/movedB.pdf',
          }),
        ]);
        await seedDriveSearchItems(h.cache, [
          makeDriveItem({
            id: 'drv_live_under_owned_sub',
            parent_id: 'fld_uncached_live_sub',
            kind: 'file',
            name: 'LiveUnderOwnedSubToken.pdf',
            path: '/OwnedOld/Sub/live.pdf',
          }),
          makeDriveItem({
            id: 'drv_live_under_sibling_sub',
            parent_id: 'fld_uncached_live_sub_b',
            kind: 'file',
            name: 'LiveUnderSiblingSubToken.pdf',
            path: '/SiblingOwned/Sub/liveB.pdf',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_live_under_owned_sub',
            title: 'LiveOwnedSubNote',
            name: 'live.md',
            path: '/OwnedOld/Sub/live.md',
            parentId: 'fld_uncached_live_sub',
            content: 'Unrelated live note under /OwnedOld/Sub.',
            etag: '"nl-1"',
          },
        ]);

        const evict3a = await h.cache.withTransaction((tx) =>
          evictDriveAndNoteSubtreeInTx(tx, 'fld_uncached_target'),
        );
        expect(evict3a.folderPath).toBeNull();
        expect([...evict3a.affectedDriveIds].sort()).toEqual([
          'drv_moved_into_uncached',
          'fld_uncached_target',
        ]);
        expect(evict3a.affectedNoteIds).toEqual([]);
        expect(await search.searchDrive('LiveUnderOwnedSubToken')).toHaveLength(1);
        expect(
          await readNoteFromStore({ cache: h.cache }, 'nt_live_under_owned_sub'),
        ).not.toBeNull();

        const evict3b = await h.cache.withTransaction((tx) =>
          evictDriveAndNoteSubtreeInTx(tx, 'fld_uncached_target_b'),
        );
        expect(evict3b.folderPath).toBeNull();
        expect([...evict3b.affectedDriveIds].sort()).toEqual([
          'drv_moved_into_uncached_b',
          'fld_uncached_target_b',
        ]);
        expect(await search.searchDrive('LiveUnderSiblingSubToken')).toHaveLength(1);

        // --- Critic #4: Note with no parent info anywhere under verified deleted folder IS evicted ---
        await seedDriveBulkItems(h.cache, [
          makeDriveItem({
            id: 'fld_verified_notes',
            parent_id: null,
            kind: 'folder',
            name: 'VerifiedNotes',
            path: '/VerifiedNotes',
          }),
        ]);
        await seedNotesOffline(h.cache, [
          {
            noteId: 'nt_parentless_under_verified',
            title: 'ParentlessNote',
            name: 'ParentlessNote.md',
            path: '/VerifiedNotes/ParentlessNote.md',
            parentId: null,
            noteFolderId: null,
            content: 'Note with no parent metadata stored anywhere.',
            etag: '"np-none"',
          },
        ]);
        await recordRecentOpenedItem(h.cache, {
          pillar: 'notes',
          itemId: 'nt_parentless_under_verified',
          title: 'ParentlessNote',
        });

        const evict4 = await h.cache.withTransaction((tx) =>
          evictDriveAndNoteSubtreeInTx(tx, 'fld_verified_notes'),
        );
        expect(evict4.folderPath).toBe('/VerifiedNotes');
        expect(evict4.affectedNoteIds).toEqual(['nt_parentless_under_verified']);
        expect(evict4.notesEvicted).toBe(1);
        expect(evict4.recentItemsRemoved).toBe(1);
        expect(
          await readNoteFromStore({ cache: h.cache }, 'nt_parentless_under_verified'),
        ).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it('skips stale live-upsert hook emission when fenced by a newer overlapping delete and isolates throwing hooks across observers and chunks (#1737 critic #5 & #6)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // --- Critic #5: Overlapping delete batch fences `drv_race` after queued upsert batch's `markEpoch` ---
        const deletedDuringRun = new Set<string>();
        const blockerEntered = createDeferred<void>();
        const releaseBlocker = createDeferred<void>();

        const raceCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveTombstones: (ids) => {
            for (const id of ids) {
              deletedDuringRun.add(id);
            }
          },
          onDriveLiveUpserts: (ids) => {
            for (const id of ids) {
              deletedDuringRun.delete(id);
            }
          },
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            contacts: async () => {
              blockerEntered.resolve();
              await releaseBlocker.promise;
            },
            drive: createDriveSyncReconcileDelegate(),
          }),
        });

        // Hold `SYNC_RECONCILE_LANE_KEY` busy with Batch 0.
        const batch0Promise = raceCoord.reconcileSyncChanges([
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_hold', op: 'delete' },
        ]);
        await blockerEntered.promise;

        // Queue Batch 1 (live upsert for `drv_race` + `drv_unrelated_live`), capturing its earlier `markEpoch`.
        const batch1Promise = raceCoord.reconcileSyncChanges([
          { pillar: 'drive', resource_type: 'item', resource_id: 'drv_race', op: 'upsert' },
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_unrelated_live',
            op: 'upsert',
          },
        ]);
        deletedDuringRun.add('drv_unrelated_live');

        // Before Batch 1 commits, overlapping Batch 2 marks a newer delete for `drv_race`!
        const deleteBatch: readonly StoreSyncChange[] = [
          { pillar: 'drive', resource_type: 'item', resource_id: 'drv_race', op: 'delete' },
        ];
        raceCoord.markSyncTombstones(deleteBatch);
        expect(deletedDuringRun.has('drv_race')).toBe(true);

        releaseBlocker.resolve();
        await Promise.all([batch0Promise, batch1Promise]);

        // Stale Batch 1 MUST NOT clear `drv_race` from `deletedDuringRun`, while unfenced `drv_unrelated_live` WAS cleared!
        expect(deletedDuringRun.has('drv_race')).toBe(true);
        expect(deletedDuringRun.has('drv_unrelated_live')).toBe(false);

        // --- Critic #6: Throwing tombstone and live-upsert hooks are isolated per observer and per chunk ---
        const survivingTombstones: (readonly string[])[] = [];
        const survivingUpserts: (readonly string[])[] = [];

        const isolatedCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            drive: createDriveSyncReconcileDelegate(),
          }),
          onDriveTombstones: () => {
            throw new Error('throwing tombstone observer');
          },
          onDriveLiveUpserts: () => {
            throw new Error('throwing live-upsert observer');
          },
        });
        isolatedCoord.registerDriveTombstoneHook((ids) => survivingTombstones.push(ids));
        isolatedCoord.registerDriveLiveUpsertHook((ids) => survivingUpserts.push(ids));

        const isolatedRes = await isolatedCoord.reconcileSyncChanges(
          [
            { pillar: 'drive', resource_type: 'item', resource_id: 'drv_iso_del_1', op: 'delete' },
            { pillar: 'drive', resource_type: 'item', resource_id: 'drv_iso_up_1', op: 'upsert' },
            { pillar: 'drive', resource_type: 'item', resource_id: 'drv_iso_del_2', op: 'delete' },
          ],
          { chunkSize: 1 },
        );

        expect(isolatedRes.ok).toBe(true);
        expect(isolatedRes.chunksCommitted).toBe(3);
        expect(survivingTombstones).toEqual([['drv_iso_del_1'], ['drv_iso_del_2']]);
        expect(survivingUpserts).toEqual([['drv_iso_up_1']]);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 7: StoreSyncReconcileDelegateContext.onChunkCommitted post-commit hook (#1760)', () => {
    it('executes registered callbacks strictly after each SQLite chunk commits in FIFO order, isolates errors, ignores stale registrations, and never fires on mid-chunk or COMMIT rollback', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Per-chunk post-commit timing, FIFO order across changes/delegates,
        //    no re-firing across chunks, and ignoring post-chunk stale calls.
        const events: string[] = [];
        let capturedChunk0Register: ((cb: () => void) => void) | undefined;

        const timingCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            notes: async (change, ctx) => {
              events.push(`tx:enter:${change.resource_id}`);
              if (change.resource_id === 'nt_c0_a') {
                capturedChunk0Register = ctx.onChunkCommitted;
              }
              ctx.onChunkCommitted(() => {
                events.push(`commit:${change.resource_id}:first`);
              });
              ctx.onChunkCommitted(() => {
                events.push(`commit:${change.resource_id}:second`);
              });
              events.push(`tx:exit:${change.resource_id}`);
            },
            tasks: async (change, ctx) => {
              events.push(`tx:enter:${change.resource_id}`);
              // Calling a stale registrar retained from chunk 0 must NOT fire in chunk 1.
              capturedChunk0Register?.(() => {
                events.push('commit:leaked_from_chunk0');
              });
              ctx.onChunkCommitted(() => {
                events.push(`commit:${change.resource_id}`);
              });
              events.push(`tx:exit:${change.resource_id}`);
            },
          }),
        });

        const timingRes = await timingCoord.reconcileSyncChanges(
          [
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_c0_a', op: 'upsert' },
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_c0_b', op: 'delete' },
            { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_c1', op: 'upsert' },
          ],
          { chunkSize: 2 },
        );
        expect(timingRes.ok).toBe(true);
        expect(timingRes.chunksCommitted).toBe(2);
        expect(events).toEqual([
          'tx:enter:nt_c0_a',
          'tx:exit:nt_c0_a',
          'tx:enter:nt_c0_b',
          'tx:exit:nt_c0_b',
          'commit:nt_c0_a:first',
          'commit:nt_c0_a:second',
          'commit:nt_c0_b:first',
          'commit:nt_c0_b:second',
          'tx:enter:tsk_c1',
          'tx:exit:tsk_c1',
          'commit:tsk_c1',
        ]);

        // 2. Error isolation: a throwing callback never blocks sibling callbacks,
        //    Drive notifications, or subsequent chunks.
        const survivingCallbacks: string[] = [];
        const survivingDriveUpserts: (readonly string[])[] = [];
        const isolatedCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDriveLiveUpserts: (ids) => survivingDriveUpserts.push(ids),
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            notes: async (change, ctx) => {
              ctx.onChunkCommitted(() => {
                throw new Error(`boom:${change.resource_id}`);
              });
              ctx.onChunkCommitted(() => {
                survivingCallbacks.push(`after_throw:${change.resource_id}`);
              });
            },
            drive: createDriveSyncReconcileDelegate(),
          }),
        });

        const isolatedRes = await isolatedCoord.reconcileSyncChanges(
          [
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_iso_1', op: 'upsert' },
            { pillar: 'drive', resource_type: 'item', resource_id: 'drv_iso_live', op: 'upsert' },
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_iso_2', op: 'upsert' },
          ],
          { chunkSize: 2 },
        );
        expect(isolatedRes.ok).toBe(true);
        expect(isolatedRes.chunksCommitted).toBe(2);
        expect(survivingCallbacks).toEqual(['after_throw:nt_iso_1', 'after_throw:nt_iso_2']);
        expect(survivingDriveUpserts).toEqual([['drv_iso_live']]);

        // 3. Rollback via error thrown mid-chunk: registered callbacks never fire;
        //    subsequent clean retry commits and invokes them once.
        const midRollbackCalls: string[] = [];
        let failChunk = true;
        const midRollbackCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            notes: async (change, ctx) => {
              ctx.onChunkCommitted(() => {
                midRollbackCalls.push(change.resource_id);
              });
              if (change.resource_id === 'nt_rb_2' && failChunk) {
                throw new Error('simulated mid-chunk failure');
              }
            },
          }),
        });

        await expect(
          midRollbackCoord.reconcileSyncChanges(
            [
              { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_rb_1', op: 'upsert' },
              { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_rb_2', op: 'upsert' },
            ],
            { chunkSize: 2 },
          ),
        ).rejects.toThrow('simulated mid-chunk failure');
        expect(midRollbackCalls).toEqual([]);

        failChunk = false;
        const retryMidRes = await midRollbackCoord.reconcileSyncChanges(
          [
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_rb_1', op: 'upsert' },
            { pillar: 'notes', resource_type: 'note_pin', resource_id: 'nt_rb_2', op: 'upsert' },
          ],
          { chunkSize: 2 },
        );
        expect(retryMidRes.ok).toBe(true);
        expect(midRollbackCalls).toEqual(['nt_rb_1', 'nt_rb_2']);

        // 4. Rollback on SQLite COMMIT failure (SQLITE_FULL thrown after `writeChunk`
        //    completes): registered callbacks never fire until a real commit succeeds.
        const commitFailErr = Object.assign(new Error('SQLITE_FULL: commit failed'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        let failNextCommit = false;
        const baseDriver = createNodeSqliteDriver();
        const commitFailDriver: SqliteDatabaseDriver = {
          async open(filePath: string): Promise<SqliteDatabase> {
            const inner = await baseDriver.open(filePath);
            return {
              path: inner.path,
              exec: (sql) => inner.exec(sql),
              run: (sql, params) => inner.run(sql, params),
              getFirst: (sql, params) => inner.getFirst(sql, params),
              getAll: (sql, params) => inner.getAll(sql, params),
              close: () => inner.close(),
              async transaction(fn) {
                if (failNextCommit) {
                  failNextCommit = false;
                  return inner.transaction(async (tx) => {
                    await fn(tx);
                    throw commitFailErr;
                  });
                }
                return inner.transaction(fn);
              },
            };
          },
          deleteFile: (filePath) => baseDriver.deleteFile(filePath),
          fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
        };

        const { store: commitCache } = await openCacheDatabase({
          dbPath: `${h.tempDir}/on-chunk-committed-rollback.db`,
          driver: commitFailDriver,
        });
        try {
          await seedNotesOffline(commitCache, [
            {
              noteId: 'nt_commit_rb',
              title: 'CommitRB',
              name: 'CommitRB.md',
              path: '/CommitRB.md',
              content: 'hello',
              etag: '"nc-1"',
            },
          ]);

          const commitCore = createStoreCoreBundle({
            ...h.ctx,
            storage: { cache: commitCache, durable: null },
          });
          const committedEpochs: { readonly noteId: string; readonly epoch: number }[] = [];
          const commitCoord = createSyncReconcileCoordinator({
            cache: commitCore.cache,
            queue: commitCore.queue,
            fences: commitCore.fences,
            storeDelegates: createStrictSyncReconcileStoreDelegates({
              notes: async (change, ctx) => {
                await ctx.tx.run('UPDATE notes_offline_text SET pinned = 1 WHERE note_id = ?', [
                  change.resource_id,
                ]);
                ctx.onChunkCommitted(() => {
                  committedEpochs.push({ noteId: change.resource_id, epoch: ctx.markEpoch });
                });
              },
            }),
          });

          failNextCommit = true;
          const rbRes = await commitCoord.reconcileSyncChanges([
            {
              pillar: 'notes',
              resource_type: 'note_pin',
              resource_id: 'nt_commit_rb',
              op: 'upsert',
            },
          ]);
          expect(rbRes.ok).toBe(false);
          expect(rbRes.stoppedReason).toBe('disk_full');
          expect(rbRes.chunksCommitted).toBe(0);
          expect(committedEpochs).toEqual([]);
          // Verify SQLite rolled back the pin update too.
          const afterRollback = await commitCache.withDatabase((db) =>
            db.getFirst<{ readonly pinned: number }>(
              'SELECT pinned FROM notes_offline_text WHERE note_id = ?',
              ['nt_commit_rb'],
            ),
          );
          expect(afterRollback?.pinned).toBe(0);

          // Retry succeeds: SQLite commits AND callback fires with `markEpoch`.
          const okRes = await commitCoord.reconcileSyncChanges([
            {
              pillar: 'notes',
              resource_type: 'note_pin',
              resource_id: 'nt_commit_rb',
              op: 'upsert',
            },
          ]);
          expect(okRes.ok).toBe(true);
          expect(okRes.chunksCommitted).toBe(1);
          expect(committedEpochs).toHaveLength(1);
          expect(committedEpochs[0]?.noteId).toBe('nt_commit_rb');
          expect(committedEpochs[0]?.epoch).toBeGreaterThan(0);
          const afterCommit = await commitCache.withDatabase((db) =>
            db.getFirst<{ readonly pinned: number }>(
              'SELECT pinned FROM notes_offline_text WHERE note_id = ?',
              ['nt_commit_rb'],
            ),
          );
          expect(afterCommit?.pinned).toBe(1);
        } finally {
          await commitCache.close();
        }
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 8: cross-chunk mailAffectedThreadIds subtraction (#1781)', () => {
    it('subtracts mail_conversation thread IDs deleted in chunk 2 (across the default 25-change chunk boundary) from mailAffectedThreadIds returned in chunk 1', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async (change) => {
              if (change.op === 'delete' && change.resource_id === 'msg_in_doomed') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_doomed'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_in_surviving') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_surviving'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_in_aliases') {
                return {
                  evicted: 1,
                  mailAffectedThreadIds: ['thr_alias_thread', 'thr_alias_empty'],
                };
              }
              if (change.op === 'delete') {
                return { evicted: 1 };
              }
              return { evicted: 0 };
            },
          }),
        });

        const fillerChanges: StoreSyncChange[] = Array.from({ length: 22 }, (_, i) => ({
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: `msg_filler_${i}`,
          op: 'upsert',
        }));

        // 25 changes in chunk 1 (indices 0..24) + 3 conversation deletes in chunk 2 (indices 25..27).
        const batch: readonly StoreSyncChange[] = [
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_in_doomed',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_in_surviving',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_in_aliases',
            op: 'delete',
          },
          ...fillerChanges,
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_doomed',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'thread',
            resource_id: 'thr_alias_thread',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: '',
            resource_id: 'thr_alias_empty',
            op: 'delete',
          },
        ];

        const res = await coordinator.reconcileSyncChanges(batch);
        expect(res.ok).toBe(true);
        expect(res.skipped).toBe(false);
        expect(res.chunksCommitted).toBe(2);
        expect(res.processedCount).toBe(28);
        expect(res.mailAffectedThreadIds).toEqual(['thr_surviving']);
      } finally {
        await h.cleanup();
      }
    });

    it('handles reverse chunk order, preserves restored threads (delete followed by live upsert), and still subtracts deleted threads when chunk 2 stops on disk_full', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 2,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async (change) => {
              if (change.op === 'delete' && change.resource_id === 'msg_rev') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_rev_deleted', 'thr_rev_keep'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_restored') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_restored'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_df') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_df_deleted', 'thr_df_keep'] };
              }
              return { evicted: 0 };
            },
          }),
        });

        // 1. Reverse order (conversation delete in chunk 1, message delete in chunk 2) +
        //    restored thread (delete in chunk 1 followed by live upsert in chunk 2).
        const reverseAndRestore = await coordinator.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_rev_deleted',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_restored',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_rev',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_restored',
            op: 'upsert',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_restored',
            op: 'delete',
          },
        ]);
        expect(reverseAndRestore.ok).toBe(true);
        expect(reverseAndRestore.chunksCommitted).toBe(3);
        expect(reverseAndRestore.mailAffectedThreadIds).toEqual(['thr_rev_keep', 'thr_restored']);

        // 2. Partial batch disk_full on chunk 2: chunk 1 commits `thr_df_deleted` + `thr_df_keep`,
        //    chunk 2 contains `mail_conversation` delete for `thr_df_deleted` and fails with SQLITE_FULL.
        const diskFullErr = Object.assign(new Error('SQLITE_FULL: disk full on chunk 2'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        h.sqlite.resetCounts();
        h.sqlite.failOnTransactionNumber(2, diskFullErr);

        const dfRes = await coordinator.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_df',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_df_filler',
            op: 'upsert',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_df_deleted',
            op: 'delete',
          },
        ]);
        expect(dfRes.ok).toBe(false);
        expect(dfRes.skipped).toBe(true);
        expect(dfRes.stoppedReason).toBe('disk_full');
        expect(dfRes.chunksCommitted).toBe(1);
        expect(dfRes.mailAffectedThreadIds).toEqual(['thr_df_keep']);
      } finally {
        await h.cleanup();
      }
    });

    it('subtracts delegate-reported mailEvictedThreadIds across the 25-change boundary (final message/folder/account eviction) while ignoring rolled-back chunks and preserving restored threads (#1781 critic #1 & #2)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Real server case: msg A delete in chunk 1 leaves thread alive (`mailAffectedThreadIds`),
        //    then msg B delete (or folder/account delete) in chunk 2 empties and evicts the thread
        //    (`mailEvictedThreadIds`) with zero explicit `mail_conversation` deletes in the batch.
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async (change) => {
              if (change.op === 'delete' && change.resource_id === 'msg_a_in_thr_emptied') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_emptied'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_in_thr_folder_evicted') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_folder_evicted'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_in_thr_survives') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_survives'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_b_in_thr_emptied') {
                return { evicted: 1, mailEvictedThreadIds: ['thr_emptied'] };
              }
              if (change.op === 'delete' && change.resource_id === 'fld_evicted') {
                return { evicted: 2, mailEvictedThreadIds: ['thr_folder_evicted'] };
              }
              return { evicted: 0 };
            },
          }),
        });

        const filler: StoreSyncChange[] = Array.from({ length: 22 }, (_, i) => ({
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: `msg_evict_filler_${i}`,
          op: 'upsert',
        }));

        const res = await coordinator.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_a_in_thr_emptied',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_in_thr_folder_evicted',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_in_thr_survives',
            op: 'delete',
          },
          ...filler,
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_b_in_thr_emptied',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_folder',
            resource_id: 'fld_evicted',
            op: 'delete',
          },
        ]);

        expect(res.ok).toBe(true);
        expect(res.chunksCommitted).toBe(2);
        expect(res.mailAffectedThreadIds).toEqual(['thr_survives']);

        // 2. Rolled-back chunk 2 does NOT apply uncommitted `mailEvictedThreadIds`, and a later
        //    live `mail_conversation` upsert preserves a thread evicted earlier in the same batch.
        const smallChunkCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 2,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: async (change) => {
              if (change.op === 'delete' && change.resource_id === 'msg_rb_a') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_rb_uncommitted'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_rb_b') {
                return { evicted: 1, mailEvictedThreadIds: ['thr_rb_uncommitted'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_restored_evict') {
                return { evicted: 1, mailEvictedThreadIds: ['thr_evict_then_restore'] };
              }
              if (change.op === 'delete' && change.resource_id === 'msg_restored_affect') {
                return { evicted: 1, mailAffectedThreadIds: ['thr_evict_then_restore'] };
              }
              return { evicted: 0 };
            },
          }),
        });

        const restoreRes = await smallChunkCoord.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_restored_evict',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_evict_then_restore',
            op: 'upsert',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_restored_affect',
            op: 'delete',
          },
        ]);
        expect(restoreRes.ok).toBe(true);
        expect(restoreRes.mailAffectedThreadIds).toEqual(['thr_evict_then_restore']);

        const diskFullErr = Object.assign(new Error('SQLITE_FULL: chunk 2 rollback'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        h.sqlite.resetCounts();
        h.sqlite.failOnTransactionNumber(2, diskFullErr);

        const rbRes = await smallChunkCoord.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_rb_a',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_rb_filler',
            op: 'upsert',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_rb_b',
            op: 'delete',
          },
        ]);
        expect(rbRes.ok).toBe(false);
        expect(rbRes.stoppedReason).toBe('disk_full');
        expect(rbRes.chunksCommitted).toBe(1);
        expect(rbRes.mailAffectedThreadIds).toEqual(['thr_rb_uncommitted']);

        // 3. Real `stores.mail.reconcileSyncChanges` delegate subtracts deleted conversation IDs
        //    across chunks (both on clean completion and on disk-full early exit).
        const stores = createRealStoresForCore(h.core, h.ctx);
        await stores.mail.upsertSearchItems([
          {
            messageId: 'msg_real_del_1',
            threadId: 'thr_real_deleted',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDeletedOne',
            date: '2026-12-20T10:00:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_del_2',
            threadId: 'thr_real_deleted',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDeletedTwo',
            date: '2026-12-20T10:01:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_keep_1',
            threadId: 'thr_real_keep',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealKeepOne',
            date: '2026-12-20T10:02:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_keep_2',
            threadId: 'thr_real_keep',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealKeepTwo',
            date: '2026-12-20T10:03:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        const realMailCoord = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 2,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            mail: stores.mail.reconcileSyncChanges,
          }),
        });

        const realOk = await realMailCoord.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_real_del_1',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_real_keep_1',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_real_deleted',
            op: 'delete',
          },
        ]);
        expect(realOk.ok).toBe(true);
        expect(realOk.chunksCommitted).toBe(2);
        expect(realOk.mailAffectedThreadIds).toEqual(['thr_real_keep']);

        // Disk-full on chunk 2 with real Mail delegate still subtracts the batch-deleted thread.
        await stores.mail.upsertSearchItems([
          {
            messageId: 'msg_real_df_del_1',
            threadId: 'thr_real_df_deleted',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDfDelOne',
            date: '2026-12-20T10:04:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_df_del_2',
            threadId: 'thr_real_df_deleted',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDfDelTwo',
            date: '2026-12-20T10:05:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_df_keep_1',
            threadId: 'thr_real_df_keep',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDfKeepOne',
            date: '2026-12-20T10:06:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_real_df_keep_2',
            threadId: 'thr_real_df_keep',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'RealDfKeepTwo',
            date: '2026-12-20T10:07:00Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
        ]);

        const realDfErr = Object.assign(new Error('SQLITE_FULL: real mail chunk 2'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        h.sqlite.resetCounts();
        h.sqlite.failOnTransactionNumber(2, realDfErr);

        const realDf = await realMailCoord.reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_real_df_del_1',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_real_df_keep_1',
            op: 'delete',
          },
          {
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_real_df_deleted',
            op: 'delete',
          },
        ]);
        expect(realDf.ok).toBe(false);
        expect(realDf.stoppedReason).toBe('disk_full');
        expect(realDf.chunksCommitted).toBe(1);
        expect(realDf.mailAffectedThreadIds).toEqual(['thr_real_df_keep']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('required all-6 storeDelegates & deleted legacy fallbacks (#1801)', () => {
    it('enforces required storeDelegates and all six per-App delegates at compile time and construction time', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const base = {
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
        };
        const fullDelegates = createStrictSyncReconcileStoreDelegates();

        // Compile-time proofs: omitting `storeDelegates` or omitting any of the six
        // per-App delegates must fail `tsc`.
        const _compileTimeChecks = () => {
          // @ts-expect-error storeDelegates is required
          createSyncReconcileCoordinator({ ...base });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error mail delegate is required
            storeDelegates: {
              calendar: fullDelegates.calendar,
              contacts: fullDelegates.contacts,
              tasks: fullDelegates.tasks,
              drive: fullDelegates.drive,
              notes: fullDelegates.notes,
            },
          });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error calendar delegate is required
            storeDelegates: {
              mail: fullDelegates.mail,
              contacts: fullDelegates.contacts,
              tasks: fullDelegates.tasks,
              drive: fullDelegates.drive,
              notes: fullDelegates.notes,
            },
          });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error contacts delegate is required
            storeDelegates: {
              mail: fullDelegates.mail,
              calendar: fullDelegates.calendar,
              tasks: fullDelegates.tasks,
              drive: fullDelegates.drive,
              notes: fullDelegates.notes,
            },
          });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error tasks delegate is required
            storeDelegates: {
              mail: fullDelegates.mail,
              calendar: fullDelegates.calendar,
              contacts: fullDelegates.contacts,
              drive: fullDelegates.drive,
              notes: fullDelegates.notes,
            },
          });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error drive delegate is required
            storeDelegates: {
              mail: fullDelegates.mail,
              calendar: fullDelegates.calendar,
              contacts: fullDelegates.contacts,
              tasks: fullDelegates.tasks,
              notes: fullDelegates.notes,
            },
          });

          createSyncReconcileCoordinator({
            ...base,
            // @ts-expect-error notes delegate is required
            storeDelegates: {
              mail: fullDelegates.mail,
              calendar: fullDelegates.calendar,
              contacts: fullDelegates.contacts,
              tasks: fullDelegates.tasks,
              drive: fullDelegates.drive,
            },
          });
        };
        expect(typeof _compileTimeChecks).toBe('function');

        // Runtime fail-fast proof if a caller bypasses TypeScript.
        expect(() =>
          createSyncReconcileCoordinator(
            base as unknown as Parameters<typeof createSyncReconcileCoordinator>[0],
          ),
        ).toThrow('createSyncReconcileCoordinator requires a "mail" delegate in storeDelegates');

        for (const omitted of [
          'mail',
          'calendar',
          'contacts',
          'tasks',
          'drive',
          'notes',
        ] as const) {
          const partial = { ...fullDelegates } as Record<string, unknown>;
          delete partial[omitted];
          expect(() =>
            createSyncReconcileCoordinator({
              ...base,
              storeDelegates: partial as unknown as typeof fullDelegates,
            }),
          ).toThrow(
            `createSyncReconcileCoordinator requires a "${omitted}" delegate in storeDelegates`,
          );
        }
      } finally {
        await h.cleanup();
      }
    });
  });
});
