/** @jest-environment node */
import { openCacheDatabase, serializeCacheFtsWrite } from '../../storage/cache-db';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import {
  evictDriveSearchItems,
  getOfflineNoteText,
  searchCalendarOffline,
  searchContactsOffline,
  searchDriveOffline,
  searchMailOffline,
  searchNotesOffline,
  searchTasksOffline,
  upsertCalendarSearchItems,
  upsertContactSearchItems,
  upsertDriveSearchItems,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  upsertTaskSearchItems,
} from '../../storage/search-index';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import {
  coalesceSyncChanges,
  createDiskFullGuard,
  createStoreCoreBundle,
  createSyncReconcileCoordinator,
  type LegacySyncChangeItem,
  type StoreSyncChange,
} from './index';
import { createDeferred, createStoreCoreTestContext, flushMicrotasks } from './test-harness';

describe('mobile/src/stores/core — SyncReconcileCoordinator (#1690)', () => {
  describe('Slice 1: synchronous markSyncTombstones & atomic-per-resource recents-before-delete', () => {
    it('fences delete/trash tombstones synchronously across all 6 Apps, excludes Stage deletes and note_pin unpins, and does not bump fence epoch on subsequent reconcileSyncChanges of the same batch', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDiskFull: h.core.onDiskFull,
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
        expect(marked).toBe(7);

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

      try {
        await upsertMailSearchItems(cache, [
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
        await upsertContactSearchItems(cache, [
          {
            contactId: 'cnt_del',
            addressBookId: 'ab_1',
            displayName: 'ContactDeleteToken',
          },
          {
            contactId: 'cnt_group',
            addressBookId: 'ab_1',
            groupIds: ['grp_doomed', 'grp_keep'],
            displayName: 'ContactGroupToken',
          },
        ]);
        await upsertCalendarSearchItems(cache, [
          {
            eventId: 'evt_del',
            calendarId: 'cal_1',
            summary: 'EventDeleteToken',
            start: '2026-12-21T10:00:00Z',
            etag: '"e-1"',
          },
          {
            eventId: 'evt_keep_restored',
            calendarId: 'cal_1',
            summary: 'EventRestoredToken',
            start: '2026-12-21T11:00:00Z',
            etag: '"e-2"',
          },
        ]);
        await upsertTaskSearchItems(cache, [
          {
            taskId: 'tsk_parent',
            columnId: 'col_keep',
            title: 'TaskParentDeleteToken',
            etag: '"t-1"',
          },
          {
            taskId: 'tsk_child',
            parentId: 'tsk_parent',
            columnId: 'col_keep',
            title: 'TaskChildCascadeToken',
            etag: '"t-2"',
          },
          {
            taskId: 'tsk_in_deleted_stage',
            columnId: 'col_doomed',
            title: 'TaskStageDeleteToken',
            etag: '"t-3"',
          },
        ]);
        await upsertNotesOfflineText(cache, [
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
        await upsertDriveSearchItems(cache, [
          {
            itemId: 'drv_to_root',
            parentId: 'fld_sub',
            kind: 'file',
            name: 'DriveMoveRootToken.pdf',
            path: '/Sub/DriveMoveRootToken.pdf',
            etag: '"d-1"',
          },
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

        const recCore = createStoreCoreBundle({
          ...h.ctx,
          storage: { cache, durable: null },
        });
        const coordinator = createSyncReconcileCoordinator({
          cache: recCore.cache,
          queue: recCore.queue,
          fences: recCore.fences,
          onDiskFull: recCore.onDiskFull,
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
          contactsEvicted: 1,
          calendarEvicted: 1,
          tasksEvicted: 3,
          notesEvicted: 1,
          driveEvicted: 1,
          recentItemsRemoved: 7,
          mailAffectedThreadIds: [],
        });

        // Verify SQL ordering: every DELETE FROM recent_opened_items ran STRICTLY BEFORE its table delete.
        const pairs: readonly [string, string][] = [
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?",
            'DELETE FROM mail_search_items WHERE message_id = ?',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id IN (SELECT message_id FROM mail_search_items WHERE folder_id = ?)",
            'DELETE FROM mail_search_items WHERE folder_id = ?',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'contacts' AND item_id = ?",
            'DELETE FROM contacts_search_items WHERE contact_id = ?',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'calendar' AND item_id = ?",
            'DELETE FROM calendar_search_items WHERE event_id = ?',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'tasks'",
            'DELETE FROM tasks_search_items WHERE task_id = ? OR parent_id = ?',
          ],
          [
            "DELETE FROM recent_opened_items WHERE pillar = 'notes' AND item_id = ?",
            'DELETE FROM notes_offline_text WHERE note_id = ?',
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
        expect(await searchMailOffline(cache, 'MailDeleteToken')).toEqual([]);
        expect(await searchMailOffline(cache, 'MailFolderDeleteToken')).toEqual([]);
        expect(await searchMailOffline(cache, 'MailMoveToken')).toEqual([]);
        expect(await searchMailOffline(cache, 'MailUnifiedViewToken')).toHaveLength(1);

        expect(await searchContactsOffline(cache, 'ContactDeleteToken')).toEqual([]);
        const groupContact = await searchContactsOffline(cache, 'ContactGroupToken');
        expect(groupContact).toHaveLength(1);
        expect(groupContact[0]?.groupIds).toEqual(['grp_keep']);

        expect(await searchCalendarOffline(cache, 'EventDeleteToken')).toEqual([]);
        expect(await searchCalendarOffline(cache, 'EventRestoredToken')).toHaveLength(1);

        expect(await searchTasksOffline(cache, 'TaskParentDeleteToken')).toEqual([]);
        expect(await searchTasksOffline(cache, 'TaskChildCascadeToken')).toEqual([]);
        expect(await searchTasksOffline(cache, 'TaskStageDeleteToken')).toEqual([]);

        const unpinnedNote = await getOfflineNoteText(cache, 'nt_pin_toggle');
        expect(unpinnedNote).not.toBeNull();
        expect(unpinnedNote?.pinned).toBe(false);
        expect(await searchNotesOffline(cache, 'NoteDeleteToken')).toEqual([]);

        expect(await searchDriveOffline(cache, 'DriveMoveRootToken')).toEqual([]);
      } finally {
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
        await upsertTaskSearchItems(
          h.cache,
          Array.from({ length: 5 }, (_, i) => ({
            taskId: `tsk_chunk_${i}`,
            columnId: 'col_1',
            title: `ChunkTask_${i}`,
            etag: `"v-${i}"`,
          })),
        );

        h.sqlite.resetCounts();
        order.length = 0;
        readScheduled = false;
        foregroundReadPromise = null;

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDiskFull: h.core.onDiskFull,
          defaultChunkSize: 2,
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
        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDiskFull: h.core.onDiskFull,
          defaultChunkSize: 2,
        });

        // 1. Stale generation captured before cache.rebuild().
        const staleGen = h.core.queue.captureGeneration();
        await h.cache.rebuild();
        await upsertTaskSearchItems(h.cache, [
          { taskId: 'tsk_fresh', columnId: 'col_1', title: 'FreshTaskSurvives', etag: '"f-1"' },
        ]);
        const staleRes = await coordinator.reconcileSyncChanges(
          [{ pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_fresh', op: 'delete' }],
          { expectedGeneration: staleGen },
        );
        expect(staleRes.ok).toBe(false);
        expect(staleRes.skipped).toBe(true);
        expect(staleRes.stoppedReason).toBe('stale_generation');
        expect(staleRes.chunksCommitted).toBe(0);
        expect(await searchTasksOffline(h.cache, 'FreshTaskSurvives')).toHaveLength(1);

        // 2. Disk-full on chunk 2: chunk 1 commits, chunk 2 fails cleanly, stateless recovery works after.
        await upsertTaskSearchItems(h.cache, [
          { taskId: 'tsk_df_1', columnId: 'col_1', title: 'DiskFullOne', etag: '"1"' },
          { taskId: 'tsk_df_2', columnId: 'col_1', title: 'DiskFullTwo', etag: '"2"' },
          { taskId: 'tsk_df_3', columnId: 'col_1', title: 'DiskFullThree', etag: '"3"' },
        ]);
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
        expect(await searchTasksOffline(h.cache, 'DiskFullThree')).toHaveLength(1);

        // Stateless recovery: subsequent call succeeds once space returns.
        const recovered = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df_3', op: 'delete' },
        ]);
        expect(recovered.ok).toBe(true);
        expect(recovered.skipped).toBe(false);
        expect(recovered.tasksEvicted).toBe(1);
        expect(await searchTasksOffline(h.cache, 'DiskFullThree')).toEqual([]);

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
          storeDelegates: {
            tasks: async () => {
              h.events.push('reconcile:active:start');
              activeEntered.resolve();
              await releaseActive.promise;
              h.events.push('reconcile:active:end');
              return { evicted: 0 };
            },
          },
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

  describe('Slice 3: legacy multi-chunk FTS5 concurrency race test', () => {
    it('prevents a concurrent legacy multi-chunk FTS5 upsert from resurrecting a row deleted by the coordinator (and never deadlocks)', async () => {
      let coordinatorPromise: ReturnType<
        ReturnType<typeof createSyncReconcileCoordinator>['reconcileSyncChanges']
      > | null = null;
      let triggerCoordinator: (() => void) | null = null;

      const h = await createStoreCoreTestContext({
        onTransactionStart: (txNumber) => {
          // Legacy `upsertMailSearchItems` writes 40 items in 2 chunks of 25 (tx 1 = 0..24, tx 2 = 25..39).
          // As soon as chunk 1 enters SQLite, fire the coordinator delete for `msg_35` (which lives in chunk 2!).
          if (txNumber === 1 && triggerCoordinator) {
            const fire = triggerCoordinator;
            triggerCoordinator = null;
            fire();
          }
        },
      });

      try {
        await recordRecentOpenedItem(h.cache, {
          pillar: 'mail',
          itemId: 'msg_35',
          title: 'RaceTargetMessage',
        });

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDiskFull: h.core.onDiskFull,
        });

        const legacyItems = Array.from({ length: 40 }, (_, i) => ({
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

        // Run legacy multi-chunk FTS5 upsert concurrently with coordinator delete tombstone.
        await upsertMailSearchItems(h.cache, legacyItems);
        expect(coordinatorPromise).not.toBeNull();
        const reconcileRes = await coordinatorPromise!;

        expect(reconcileRes.ok).toBe(true);
        expect(reconcileRes.mailEvicted).toBe(1);
        expect(reconcileRes.recentItemsRemoved).toBe(1);

        // `msg_35` was NEVER resurrected by chunk 2 of the legacy upsert.
        expect(await searchMailOffline(h.cache, 'DoomedRaceSubjectToken')).toEqual([]);
        expect(await listRecentOpenedItems(h.cache)).toEqual([]);

        // All 39 surviving rows from both chunk 1 and chunk 2 remain intact.
        expect(await searchMailOffline(h.cache, 'SurvivingRaceSubject_0')).toHaveLength(1);
        expect(await searchMailOffline(h.cache, 'SurvivingRaceSubject_39')).toHaveLength(1);
        const totalRows = await h.cache.withDatabase(async (db) => {
          const row = await db.getFirst<{ count: number }>(
            'SELECT COUNT(*) AS count FROM mail_search_items',
          );
          return row?.count ?? 0;
        });
        expect(totalRows).toBe(39);

        // Reverse direction: coordinator holds FTS lane across chunks while a legacy writer queues behind it.
        const gate = createDeferred();
        const legacyDone = createDeferred();
        const events: string[] = [];

        const coord2 = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          defaultChunkSize: 1,
          storeDelegates: {
            contacts: async (change) => {
              events.push(`coord:${change.resource_id}`);
              if (change.resource_id === 'cnt_1') {
                await gate.promise;
              }
              return { evicted: 0 };
            },
          },
        });

        const coordRun = coord2.reconcileSyncChanges([
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_2', op: 'delete' },
        ]);

        await flushMicrotasks();
        const legacyRun = serializeCacheFtsWrite(h.cache, async () => {
          events.push('legacy:ran');
          legacyDone.resolve();
        });

        await flushMicrotasks();
        expect(legacyDone.isSettled()).toBe(false);

        gate.resolve();
        await Promise.all([coordRun, legacyRun]);
        expect(events).toEqual(['coord:cnt_1', 'coord:cnt_2', 'legacy:ran']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Slice 4: Drive ↔ Notes folder-path subtree eviction, Drive tombstone hook & Spec 15 non-Note lookup seam', () => {
    it('looks up folder path before evicting drive_search_items or notes_offline_text on folder delete and Trash move, cascades recents, preserves LIKE-escaped siblings, and invokes registered Drive tombstone hooks', async () => {
      const h = await createStoreCoreTestContext();
      try {
        await upsertDriveSearchItems(h.cache, [
          {
            itemId: 'fld_projects',
            parentId: null,
            kind: 'folder',
            name: '100%_Projects',
            path: '/100%_Projects',
            etag: '"fp-1"',
          },
          {
            itemId: 'drv_child_file',
            parentId: 'fld_projects',
            kind: 'file',
            name: 'Roadmap.pdf',
            path: '/100%_Projects/Roadmap.pdf',
            extension: 'pdf',
            etag: '"df-1"',
          },
          {
            itemId: 'drv_deep_file',
            parentId: 'fld_nested_sub',
            kind: 'file',
            name: 'DeepSpec.pdf',
            path: '/100%_Projects/Sub/DeepSpec.pdf',
            extension: 'pdf',
            etag: '"df-2"',
          },
          // Sibling whose path matches unescaped SQL LIKE `100%_Projects/%` if `%`/`_` were not escaped!
          {
            itemId: 'drv_like_sibling',
            parentId: 'fld_sibling',
            kind: 'file',
            name: 'SiblingSafe.pdf',
            path: '/100XXProjects/SiblingSafe.pdf',
            extension: 'pdf',
            etag: '"ds-1"',
          },
          // Folder to be moved into Trash (`trash_item` upsert)
          {
            itemId: 'fld_trash_me',
            parentId: null,
            kind: 'folder',
            name: 'OldArchive',
            path: '/OldArchive',
            etag: '"ft-1"',
          },
          {
            itemId: 'drv_in_trashed',
            parentId: 'fld_trash_me',
            kind: 'file',
            name: 'TrashedChild.pdf',
            path: '/OldArchive/TrashedChild.pdf',
            extension: 'pdf',
            etag: '"dt-1"',
          },
        ]);

        await upsertNotesOfflineText(h.cache, [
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

        // Both static and dynamic Drive tombstone hooks received folder IDs + cached descendant IDs.
        expect(staticHookCalls.flat().sort()).toEqual([
          'drv_child_file',
          'drv_deep_file',
          'drv_in_trashed',
          'fld_projects',
          'fld_trash_me',
        ]);
        expect(dynamicHookCalls).toEqual(staticHookCalls);

        // Deleted/trashed subtrees are gone across drive_search_items, notes_offline_text, and recents.
        expect(await searchDriveOffline(h.cache, 'Roadmap')).toEqual([]);
        expect(await searchDriveOffline(h.cache, 'DeepSpec')).toEqual([]);
        expect(await searchDriveOffline(h.cache, 'TrashedChild')).toEqual([]);
        expect(await getOfflineNoteText(h.cache, 'nt_nested_in_projects')).toBeNull();
        expect(await getOfflineNoteText(h.cache, 'nt_in_trashed')).toBeNull();

        // Sibling with SQL LIKE metacharacter similarity survived completely untouched!
        expect(await searchDriveOffline(h.cache, 'SiblingSafe')).toHaveLength(1);
        expect(await getOfflineNoteText(h.cache, 'nt_like_sibling')).not.toBeNull();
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
        expect(await getOfflineNoteText(h.cache, 'nt_unindexed_direct')).toBeNull();
        expect(await getOfflineNoteText(h.cache, 'nt_unindexed_deep')).toBeNull();
        expect(dynamicHookCalls).toHaveLength(prevDynamicLen);
        expect(staticHookCalls[staticHookCalls.length - 1]).toEqual(['fld_unindexed']);
      } finally {
        await h.cleanup();
      }
    });

    it('exposes the narrow Spec 15 lookupKnownNonNoteDriveIds seam returning folders and non-Markdown files only', async () => {
      const h = await createStoreCoreTestContext();
      try {
        await upsertDriveSearchItems(h.cache, [
          {
            itemId: 'drv_folder',
            kind: 'folder',
            name: 'Photos',
            path: '/Photos',
          },
          {
            itemId: 'drv_pdf',
            kind: 'file',
            name: 'Invoice.pdf',
            path: '/Invoice.pdf',
            extension: 'pdf',
          },
          {
            itemId: 'drv_md_lower',
            kind: 'file',
            name: 'Meeting.md',
            path: '/Meeting.md',
            extension: 'md',
          },
          {
            itemId: 'drv_md_upper',
            kind: 'file',
            name: 'README.MD',
            path: '/README.MD',
            extension: 'MD',
          },
          {
            itemId: 'drv_no_ext',
            kind: 'file',
            name: 'Untitled',
            path: '/Untitled',
            extension: '',
          },
        ]);

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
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

  describe('Slice 5: batch coalescing, reparent-before-delete order, per-App store delegates & legacy bulk delegates', () => {
    it('coalesces repeated upserts to avoid false ETag evictions while strictly preserving reparent-before-delete ordering and folder-path lookup before delete', async () => {
      const h = await createStoreCoreTestContext();
      try {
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
        await upsertTaskSearchItems(h.cache, [
          {
            taskId: 'tsk_fresh',
            columnId: 'col_1',
            title: 'CoalescedFreshTask',
            etag: '"v3"',
          },
          {
            taskId: 'tsk_old_parent',
            columnId: 'col_1',
            title: 'OldParentTask',
            etag: '"op-1"',
          },
          {
            taskId: 'tsk_promoted',
            parentId: 'tsk_old_parent',
            columnId: 'col_1',
            title: 'PromotedSubtask',
            etag: '"p-1"',
          },
        ]);
        await upsertDriveSearchItems(h.cache, [
          {
            itemId: 'fld_work',
            kind: 'folder',
            name: 'Work',
            path: '/Work',
            etag: '"fw-1"',
          },
        ]);
        await upsertNotesOfflineText(h.cache, [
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
        expect(await searchTasksOffline(h.cache, 'CoalescedFreshTask')).toHaveLength(1);
        // `tsk_promoted`'s recent item survived while `tsk_old_parent` was deleted.
        const recents = await listRecentOpenedItems(h.cache);
        expect(recents.map((r) => `${r.pillar}:${r.itemId}`)).toEqual(['tasks:tsk_promoted']);
        // `nt_work_deep` was evicted because `fld_work`'s path was preserved for subtree lookup.
        expect(await getOfflineNoteText(h.cache, 'nt_work_deep')).toBeNull();
        // `nt_pin_seq` ended pinned.
        expect((await getOfflineNoteText(h.cache, 'nt_pin_seq'))?.pinned).toBe(true);
      } finally {
        await h.cleanup();
      }
    });

    it('runs pre-wired per-App storeDelegates atomically inside tx and runs injected legacy bulk delegates cleanly (returning mailAffectedThreadIds without FTS-lane deadlock)', async () => {
      const h = await createStoreCoreTestContext();
      try {
        await upsertDriveSearchItems(h.cache, [
          {
            itemId: 'drv_legacy_del',
            kind: 'file',
            name: 'LegacyDrive.pdf',
            path: '/LegacyDrive.pdf',
          },
        ]);

        const storeDelegateCalls: string[] = [];
        const legacyCalls: {
          readonly pillar: string;
          readonly changes: readonly LegacySyncChangeItem[];
        }[] = [];

        const coordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          onDiskFull: h.core.onDiskFull,
          storeDelegates: {
            tasks: async (change, ctx) => {
              storeDelegateCalls.push(`${change.resource_id}:${change.op}`);
              // Verify we are running inside a real SQLite transaction.
              await ctx.tx.run(
                'INSERT OR REPLACE INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                ['tasks:delegate:ran', JSON.stringify(change.resource_id), '2026-12-31T00:00:00Z'],
              );
              return { evicted: 2, recentItemsRemoved: 1 };
            },
          },
          legacyBulkReconcilers: {
            // Must be skipped automatically because `storeDelegates.tasks` is registered!
            tasks: async (_cache, changes) => {
              legacyCalls.push({ pillar: 'tasks', changes });
            },
            mail: async (_cache, changes) => {
              legacyCalls.push({ pillar: 'mail', changes });
              return { affectedThreadIds: ['thr_shared_1', 'thr_shared_2', 'thr_shared_1'] };
            },
            calendar: async (_cache, changes) => {
              legacyCalls.push({ pillar: 'calendar', changes });
            },
            contacts: async (_cache, changes) => {
              legacyCalls.push({ pillar: 'contacts', changes });
            },
            // Simulates real `reconcileDriveBulkCacheForSyncChanges`, which internally calls
            // `evictDriveSearchItems` (acquiring `serializeCacheFtsWrite`) — must NOT deadlock!
            drive: async (cache, changes) => {
              legacyCalls.push({ pillar: 'drive', changes });
              await evictDriveSearchItems(
                cache,
                changes.map((c) => c.resource_id),
              );
            },
          },
        });

        const res = await coordinator.reconcileSyncChanges([
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_delegate_1', op: 'delete' },
          { pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_1', op: 'delete' },
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_1', op: 'delete' },
          { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_1', op: 'delete' },
          {
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_legacy_del',
            op: 'delete',
          },
        ]);

        expect(res).toEqual({
          ok: true,
          skipped: false,
          stoppedReason: null,
          processedCount: 5,
          chunksCommitted: 1,
          mailEvicted: 0,
          contactsEvicted: 0,
          calendarEvicted: 0,
          tasksEvicted: 2,
          notesEvicted: 0,
          driveEvicted: 1,
          recentItemsRemoved: 1,
          mailAffectedThreadIds: ['thr_shared_1', 'thr_shared_2'],
        });

        expect(storeDelegateCalls).toEqual(['tsk_delegate_1:delete']);
        // Legacy tasks reconciler was skipped because `storeDelegates.tasks` took ownership.
        expect(legacyCalls.map((c) => c.pillar)).toEqual(['mail', 'calendar', 'contacts', 'drive']);
        // Every legacy change has numeric `seq` defaulted to 0 when omitted.
        expect(legacyCalls[0]?.changes[0]?.seq).toBe(0);

        // Disk-full error thrown by a legacy bulk delegate is contained cleanly;
        // non-disk-full errors propagate so `sync_cursor` does not advance.
        const diskFullErr = Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
        const perRunGuard = createDiskFullGuard();
        const failingCoordinator = createSyncReconcileCoordinator({
          cache: h.core.cache,
          queue: h.core.queue,
          fences: h.core.fences,
          legacyBulkReconcilers: {
            mail: async () => {
              throw diskFullErr;
            },
            calendar: async () => {
              throw new Error('non-disk-full database error');
            },
          },
        });

        const dfLegacyRes = await failingCoordinator.reconcileSyncChanges(
          [{ pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_df', op: 'delete' }],
          { diskFullGuard: perRunGuard },
        );
        expect(dfLegacyRes.ok).toBe(false);
        expect(dfLegacyRes.skipped).toBe(true);
        expect(dfLegacyRes.stoppedReason).toBe('disk_full');
        expect(dfLegacyRes.error).toBe(diskFullErr);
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
  });
});
