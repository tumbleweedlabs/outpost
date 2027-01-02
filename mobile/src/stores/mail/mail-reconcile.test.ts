/** @jest-environment node */
import { mailHtmlCacheKey, type CachedSafeMailHtmlDocument } from '../../mail/domain';
import {
  createSyncReconcileCoordinator,
  type SyncReconcileCoordinator,
} from '../core/reconcile-coordinator';
import {
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES } from '../core/tombstone-fence';
import type { StoreSyncChange } from '../core/types';
import { createMailSyncReconcileDelegate } from './mail-reconcile';
import { createMailSearchIndexer, type MailSearchIndexer } from './mail-search-index';
import { createMailSqliteWriter, type MailSqliteWriter } from './mail-sqlite';
import { createMailWriteEpochTracker, type MailWriteEpochTracker } from './mail-write-epoch';

function makeSafeHtml(
  messageId: string,
  html = `<p>Safe body ${messageId}</p>`,
): CachedSafeMailHtmlDocument {
  return {
    messageId,
    html,
    remoteImagesLoaded: false,
    securityPolicy: { mode: 'blocked' },
  };
}

function makeSqliteFullError(): Error {
  return Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
}

interface MailReconcileFixture {
  readonly harness: StoreCoreTestContext;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writer: MailSqliteWriter;
  readonly searchIndexer: MailSearchIndexer;
  readonly coordinator: SyncReconcileCoordinator;
}

async function createMailReconcileFixture(options?: {
  readonly userId?: string;
  readonly defaultChunkSize?: number;
  readonly writeEpochOptions?: Parameters<typeof createMailWriteEpochTracker>[0];
}): Promise<MailReconcileFixture> {
  const userId = options?.userId ?? 'usr_alice';
  const harness = await createStoreCoreTestContext({
    scope: { userId },
  });
  const writeEpoch = createMailWriteEpochTracker(options?.writeEpochOptions);
  const sqliteCtx = {
    core: harness.core,
    userId,
    writeEpoch,
  };
  const writer = createMailSqliteWriter(sqliteCtx);
  const searchIndexer = createMailSearchIndexer(sqliteCtx);
  const mailDelegate = createMailSyncReconcileDelegate({
    userId,
    writeEpoch,
  });
  const coordinator = createSyncReconcileCoordinator({
    cache: harness.cache,
    queue: harness.core.queue,
    fences: harness.core.fences,
    defaultChunkSize: options?.defaultChunkSize,
    storeDelegates: createStrictSyncReconcileStoreDelegates({
      mail: mailDelegate,
    }),
  });

  return { harness, writeEpoch, writer, searchIndexer, coordinator };
}

async function insertRecentItem(
  harness: StoreCoreTestContext,
  pillar: string,
  itemId: string,
  title = itemId,
): Promise<void> {
  await harness.cache.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
       VALUES (?, ?, ?, ?, ?)`,
      [`${pillar}:${itemId}`, pillar, itemId, title, '2026-12-20T10:00:00.000Z'],
    );
  });
}

describe('stores.mail Phase 1 sync reconciliation delegate (#1785)', () => {
  const activeHarnesses: StoreCoreTestContext[] = [];

  async function setup(
    options?: Parameters<typeof createMailReconcileFixture>[0],
  ): Promise<MailReconcileFixture> {
    const fixture = await createMailReconcileFixture(options);
    activeHarnesses.push(fixture.harness);
    return fixture;
  }

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop();
      if (h) {
        await h.cleanup();
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 1. `mail_message` delete — partly cached threads, patching & eviction
  // ---------------------------------------------------------------------------

  it('preserves partly cached multi-message detail threads on single-message delete, patches detail/folders/views, and returns mailAffectedThreadIds', async () => {
    const { harness, writeEpoch, writer, searchIndexer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_partly',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_sent'],
        subject: 'Partly cached thread',
        latestAt: '2026-12-20T10:05:00.000Z',
        summary: {
          id: 'thr_partly',
          account_id: 'acc_1',
          message_count: 2,
          latest_message_id: 'msg_del',
        },
        detail: {
          id: 'thr_partly',
          account_id: 'acc_1',
          message_count: 2,
          views: ['vip', 'notifications'],
          messages: [
            { id: 'msg_del', folder_id: 'fld_inbox', subject: 'Deleted reply' },
            { id: 'msg_uncached', folder_id: 'fld_sent', subject: 'Uncached original' },
          ],
        },
      },
    ]);
    // Only `msg_del` is bulk-cached (`msg_uncached` lives only in `detail.messages`).
    await writer.upsertMessages([
      {
        messageId: 'msg_del',
        threadId: 'thr_partly',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:05:00.000Z',
        viewIds: ['vip'],
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_del',
        threadId: 'thr_partly',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Deleted reply',
        snippet: 'unique_deleted_token',
        date: '2026-12-20T10:05:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_del'), makeSafeHtml('msg_del'));
    await harness.cache.setValue(mailHtmlCacheKey('default', 'msg_del'), makeSafeHtml('msg_del'));
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_uncached'),
      makeSafeHtml('msg_uncached'),
    );
    await insertRecentItem(harness, 'mail', 'msg_del');
    await insertRecentItem(harness, 'mail', 'thr_partly');
    // Same ID under a different pillar must NOT be deleted.
    await insertRecentItem(harness, 'drive', 'msg_del');

    const preDeleteToken = harness.core.fences.captureFetchToken();

    const result = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_del',
        op: 'delete',
      },
    ]);

    expect(result).toMatchObject({
      ok: true,
      skipped: false,
      stoppedReason: null,
      recentItemsRemoved: 1,
      mailAffectedThreadIds: ['thr_partly'],
    });
    expect(result.mailEvicted).toBeGreaterThanOrEqual(2);

    // Message rows, view join rows, FTS5 rows, recents, and exact legacy HTML keys are gone.
    const msgRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_del'],
      ),
    );
    const msgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string }>(
        'SELECT view_id FROM mail_cached_message_views WHERE message_id = ?',
        ['msg_del'],
      ),
    );
    const searchRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_search_items WHERE message_id = ?',
        ['msg_del'],
      ),
    );
    const ftsRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly snippet: string }>(
        `SELECT snippet FROM mail_search_fts WHERE mail_search_fts MATCH 'unique_deleted_token'`,
      ),
    );
    expect(msgRow).toBeNull();
    expect(msgViews).toEqual([]);
    expect(searchRow).toBeNull();
    expect(ftsRow).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_del'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_del'))).toBeNull();
    // Surviving message's legacy HTML stays untouched.
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_uncached'))).toEqual(
      makeSafeHtml('msg_uncached'),
    );

    const recents = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly pillar: string; readonly item_id: string }>(
        'SELECT pillar, item_id FROM recent_opened_items ORDER BY pillar ASC, item_id ASC',
      ),
    );
    expect(recents).toEqual([
      { pillar: 'drive', item_id: 'msg_del' },
      { pillar: 'mail', item_id: 'thr_partly' },
    ]);

    // Parent conversation survived, patched `detail.messages`, stripped stale `detail.views`,
    // promoted `primary_folder_id` & `folder_ids_json`, and updated folder join rows!
    const convRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly summary_json: string | null;
        readonly detail_json: string | null;
      }>(
        `SELECT primary_folder_id, folder_ids_json, summary_json, detail_json
         FROM mail_cached_conversations
         WHERE thread_id = ?`,
        ['thr_partly'],
      ),
    );
    expect(convRow).not.toBeNull();
    expect(convRow?.primary_folder_id).toBe('fld_sent');
    expect(JSON.parse(convRow?.folder_ids_json ?? '[]')).toEqual(['fld_sent']);
    expect(JSON.parse(convRow?.summary_json ?? '{}')).toMatchObject({ message_count: 1 });
    const patchedDetail = JSON.parse(convRow?.detail_json ?? '{}') as Record<string, unknown>;
    expect(patchedDetail.views).toBeUndefined();
    expect(patchedDetail.message_count).toBe(1);
    expect(patchedDetail.messages).toEqual([
      { id: 'msg_uncached', folder_id: 'fld_sent', subject: 'Uncached original' },
    ]);

    const folderLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ?',
        ['thr_partly'],
      ),
    );
    expect(folderLinks).toEqual([{ folder_id: 'fld_sent' }]);

    // Write epochs recorded post-commit block stale pre-delete conversation/message/HTML writes.
    expect(writeEpoch.isMessageStale('msg_del', preDeleteToken)).toBe(true);
    expect(writeEpoch.isSafeHtmlStale('msg_del', preDeleteToken)).toBe(true);
    expect(writeEpoch.isThreadStale('thr_partly', preDeleteToken)).toBe(true);

    const staleConvWrite = await writer.upsertConversations(
      [
        {
          threadId: 'thr_partly',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox', 'fld_sent'],
          detail: {
            id: 'thr_partly',
            messages: [
              { id: 'msg_del', folder_id: 'fld_inbox' },
              { id: 'msg_uncached', folder_id: 'fld_sent' },
            ],
          },
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(staleConvWrite).toMatchObject({ ok: true, writtenCount: 0, skippedStaleCount: 1 });

    // A fresh post-delete refetch (`writeToken > markEpoch`) succeeds cleanly.
    const freshToken = harness.core.fences.captureFetchToken();
    const freshConvWrite = await writer.upsertConversations(
      [
        {
          threadId: 'thr_partly',
          accountId: 'acc_1',
          primaryFolderId: 'fld_sent',
          folderIds: ['fld_sent'],
          detail: {
            id: 'thr_partly',
            messages: [{ id: 'msg_uncached', folder_id: 'fld_sent' }],
          },
        },
      ],
      { writeToken: freshToken },
    );
    expect(freshConvWrite).toMatchObject({ ok: true, writtenCount: 1 });
  });

  it('preserves summary-only threads with message_count > 1 on single delete and deletes them once count reaches <= 0', async () => {
    const { harness, writer, searchIndexer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_summary_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        subject: 'Summary only multi-message thread',
        latestAt: '2026-12-20T10:10:00.000Z',
        viewIds: ['vip'],
        summary: {
          id: 'thr_summary_only',
          account_id: 'acc_1',
          message_count: 2,
          latest_message_id: 'msg_sum_2',
        },
      },
    ]);
    // Only msg_sum_2 has a cached message row; msg_sum_1 is only in `mail_search_items`.
    await writer.upsertMessages([
      {
        messageId: 'msg_sum_2',
        threadId: 'thr_summary_only',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:10:00.000Z',
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_sum_1',
        threadId: 'thr_summary_only',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'First message',
        snippet: 'first',
        date: '2026-12-20T10:00:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await insertRecentItem(harness, 'mail', 'thr_summary_only');

    // First delete leaves remaining cached messages at 0, but summary message_count 2 - 1 = 1 > 0 -> survives!
    const firstRes = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_sum_2',
        op: 'delete',
      },
    ]);
    expect(firstRes).toMatchObject({
      ok: true,
      mailAffectedThreadIds: ['thr_summary_only'],
    });

    const surviving = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly summary_json: string | null }>(
        'SELECT summary_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_summary_only'],
      ),
    );
    expect(surviving).not.toBeNull();
    expect(JSON.parse(surviving?.summary_json ?? '{}')).toMatchObject({ message_count: 1 });

    // Second delete resolves `thr_summary_only` via `mail_search_items`, sees 1 - 1 = 0 <= 0 -> deletes conversation!
    const secondRes = await coordinator.reconcileSyncChanges([
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_sum_1',
        op: 'delete',
      },
    ]);
    expect(secondRes).toMatchObject({
      ok: true,
      mailAffectedThreadIds: [],
      recentItemsRemoved: 1,
    });

    const deletedConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_summary_only'],
      ),
    );
    const remainingFolderLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ?',
        ['thr_summary_only'],
      ),
    );
    const remainingViewLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string }>(
        'SELECT view_id FROM mail_cached_conversation_views WHERE thread_id = ?',
        ['thr_summary_only'],
      ),
    );
    expect(deletedConv).toBeNull();
    expect(remainingFolderLinks).toEqual([]);
    expect(remainingViewLinks).toEqual([]);
  });

  it('keeps conversation alive when detail.messages empties if another mail_cached_messages row still exists', async () => {
    const { harness, writer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_stale_detail',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        detail: {
          id: 'thr_stale_detail',
          messages: [{ id: 'msg_d1', folder_id: 'fld_inbox' }],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_d1',
        threadId: 'thr_stale_detail',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_d2',
        threadId: 'thr_stale_detail',
        accountId: 'acc_1',
        folderId: 'fld_archive',
        dateIso: '2026-12-20T10:05:00.000Z',
      },
    ]);

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_d1',
        op: 'delete',
      },
    ]);
    expect(res).toMatchObject({
      ok: true,
      mailAffectedThreadIds: ['thr_stale_detail'],
    });

    const conv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly primary_folder_id: string; readonly folder_ids_json: string }>(
        'SELECT primary_folder_id, folder_ids_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_stale_detail'],
      ),
    );
    expect(conv).not.toBeNull();
    expect(conv?.primary_folder_id).toBe('fld_archive');
    expect(JSON.parse(conv?.folder_ids_json ?? '[]')).toEqual(['fld_archive']);
  });

  it('resolves thread via mail_search_items and deletes exact legacy mail:html:* keys when no mail_cached_messages row exists', async () => {
    const { harness, writer, searchIndexer, coordinator } = await setup();

    // Thread with single message in detail.messages, NO `mail_cached_messages` row, only `mail_search_items` + legacy HTML.
    await writer.upsertConversations([
      {
        threadId: 'thr_search_fallback',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        detail: {
          id: 'thr_search_fallback',
          messages: [{ id: 'msg_no_bulk', folder_id: 'fld_inbox' }],
        },
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_no_bulk',
        threadId: 'thr_search_fallback',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Only indexed',
        snippet: 'search only body',
        date: '2026-12-20T10:00:00.000Z',
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_no_bulk'),
      makeSafeHtml('msg_no_bulk'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_no_bulk'),
      makeSafeHtml('msg_no_bulk'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_orphan_html'),
      makeSafeHtml('msg_orphan_html'),
    );
    await insertRecentItem(harness, 'mail', 'msg_no_bulk');
    await insertRecentItem(harness, 'mail', 'thr_search_fallback');

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_no_bulk',
        op: 'delete',
      },
      // Also delete a message with NEITHER bulk NOR search row — still removes exact legacy HTML key!
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_orphan_html',
        op: 'delete',
      },
    ]);

    expect(res).toMatchObject({
      ok: true,
      mailAffectedThreadIds: [],
      recentItemsRemoved: 2,
    });

    const conv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_search_fallback'],
      ),
    );
    const searchRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_search_items WHERE message_id = ?',
        ['msg_no_bulk'],
      ),
    );
    expect(conv).toBeNull();
    expect(searchRow).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_no_bulk'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_no_bulk'))).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_orphan_html')),
    ).toBeNull();
  });

  it('does not decrement or delete a conversation that was already refreshed by a newer post-markEpoch fetch', async () => {
    const { harness, writer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_fresh_race',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        summary: { id: 'thr_fresh_race', message_count: 2 },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_old_deleted',
        threadId: 'thr_fresh_race',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);

    const changes: readonly StoreSyncChange[] = [
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_old_deleted',
        op: 'delete',
      },
    ];
    const tombstoneMark = coordinator.markSyncTombstones(changes);

    // Active screen refetches `thr_fresh_race` AFTER `markSyncTombstones` and commits fresh `message_count: 1`.
    const postMarkToken = harness.core.fences.captureFetchToken();
    await writer.upsertConversations(
      [
        {
          threadId: 'thr_fresh_race',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          summary: { id: 'thr_fresh_race', message_count: 1, latest_message_id: 'msg_survivor' },
        },
      ],
      { writeToken: postMarkToken },
    );

    const res = await coordinator.reconcileSyncChanges(changes, { tombstoneMark });
    expect(res.ok).toBe(true);
    expect(res.mailAffectedThreadIds).toEqual([]);

    // Deleted message row was removed, while the freshly-refetched conversation survived untouched!
    const deletedMsg = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_old_deleted'],
      ),
    );
    const freshConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly summary_json: string | null }>(
        'SELECT summary_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_fresh_race'],
      ),
    );
    expect(deletedMsg).toBeNull();
    expect(JSON.parse(freshConv?.summary_json ?? '{}')).toEqual({
      id: 'thr_fresh_race',
      message_count: 1,
      latest_message_id: 'msg_survivor',
    });
  });

  // ---------------------------------------------------------------------------
  // 2. `mail_message` upsert with `parentId` (move)
  // ---------------------------------------------------------------------------

  it('evicts old-folder mail_search_items on mail_message upsert with parentId while preserving empty-folder_id Unified/Mail View rows and same-folder rows', async () => {
    const { harness, searchIndexer, coordinator } = await setup();

    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_moved',
        threadId: 'thr_m1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Moved message',
        snippet: 'moved_snippet_token',
        date: '2026-12-20T10:00:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_unified_view',
        threadId: 'thr_m2',
        accountId: 'acc_1',
        folderId: '',
        subject: 'Unified view row',
        snippet: 'unified_view_token',
        date: '2026-12-20T10:01:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_same_folder',
        threadId: 'thr_m3',
        accountId: 'acc_1',
        folderId: 'fld_archive',
        subject: 'Already in archive',
        snippet: 'archive_token',
        date: '2026-12-20T10:02:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await insertRecentItem(harness, 'mail', 'msg_moved');

    const preMoveToken = harness.core.fences.captureFetchToken();

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_moved',
        parent_id: 'fld_archive',
        op: 'upsert',
      },
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_unified_view',
        parent_id: 'fld_archive',
        op: 'upsert',
      },
      {
        seq: 3,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_same_folder',
        parent_id: 'fld_archive',
        op: 'upsert',
      },
    ]);

    expect(res).toMatchObject({
      ok: true,
      mailEvicted: 1,
      recentItemsRemoved: 0,
    });

    const rows = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string; readonly folder_id: string }>(
        'SELECT message_id, folder_id FROM mail_search_items ORDER BY message_id ASC',
      ),
    );
    expect(rows).toEqual([
      { message_id: 'msg_same_folder', folder_id: 'fld_archive' },
      { message_id: 'msg_unified_view', folder_id: '' },
    ]);

    // Recent item for moved message is untouched and message is NOT fenced.
    const recent = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly item_id: string }>(
        `SELECT item_id FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
        ['msg_moved'],
      ),
    );
    expect(recent?.item_id).toBe('msg_moved');
    expect(harness.core.fences.isIdFenced('mail', 'msg_moved', preMoveToken)).toBe(false);

    // Stale pre-move search write cannot re-insert old-folder row, while post-move write succeeds!
    const staleSearchWrite = await searchIndexer.upsertSearchItems(
      [
        {
          messageId: 'msg_moved',
          threadId: 'thr_m1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Stale old folder',
          snippet: 'stale',
          date: '2026-12-20T10:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: preMoveToken },
    );
    expect(staleSearchWrite).toMatchObject({ ok: true, writtenCount: 0, skippedStaleCount: 1 });

    const postMoveToken = harness.core.fences.captureFetchToken();
    const freshSearchWrite = await searchIndexer.upsertSearchItems(
      [
        {
          messageId: 'msg_moved',
          threadId: 'thr_m1',
          accountId: 'acc_1',
          folderId: 'fld_archive',
          subject: 'Moved message',
          snippet: 'archived',
          date: '2026-12-20T10:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: postMoveToken },
    );
    expect(freshSearchWrite).toMatchObject({ ok: true, writtenCount: 1 });
  });

  // ---------------------------------------------------------------------------
  // 3. `mail_conversation`, `mail_folder`, and `mail_account` deletes
  // ---------------------------------------------------------------------------

  it('cascades mail_conversation delete across recents, FTS5, bulk/view/folder tables, and exact legacy HTML keys from all 3 sources while fencing only threadId', async () => {
    const { harness, writeEpoch, writer, searchIndexer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_conv_del',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_sent'],
        viewIds: ['vip'],
        summary: {
          id: 'thr_conv_del',
          latest_message_id: 'msg_from_summary',
        },
        detail: {
          id: 'thr_conv_del',
          messages: [
            { id: 'msg_from_bulk', folder_id: 'fld_inbox' },
            { id: 'msg_from_detail', folder_id: 'fld_sent' },
          ],
        },
      },
      {
        threadId: 'thr_keep',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_from_bulk',
        threadId: 'thr_conv_del',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
        viewIds: ['vip'],
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_from_search',
        threadId: 'thr_conv_del',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Search only in deleted conv',
        snippet: 'conv_del_fts_token',
        date: '2026-12-20T10:01:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);

    for (const id of ['msg_from_bulk', 'msg_from_search', 'msg_from_detail', 'msg_from_summary']) {
      await harness.cache.setValue(mailHtmlCacheKey('usr_alice', id), makeSafeHtml(id));
      await harness.cache.setValue(mailHtmlCacheKey('default', id), makeSafeHtml(id));
    }
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_unrelated'),
      makeSafeHtml('msg_unrelated'),
    );
    await insertRecentItem(harness, 'mail', 'thr_conv_del');
    await insertRecentItem(harness, 'mail', 'msg_from_bulk');
    await insertRecentItem(harness, 'mail', 'msg_from_search');
    await insertRecentItem(harness, 'mail', 'thr_keep');

    const preDeleteToken = harness.core.fences.captureFetchToken();

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_conversation',
        resource_id: 'thr_conv_del',
        op: 'delete',
      },
    ]);

    expect(res).toMatchObject({
      ok: true,
      recentItemsRemoved: 3,
      mailAffectedThreadIds: [],
    });

    // Only `thr_conv_del` is fenced (NOT its individual messages)!
    expect(harness.core.fences.sizeForApp('mail')).toBe(1);
    expect(harness.core.fences.isIdFenced('mail', 'thr_conv_del', preDeleteToken)).toBe(true);
    expect(harness.core.fences.isIdFenced('mail', 'msg_from_bulk', preDeleteToken)).toBe(false);

    // Every legacy HTML key across bulk, search, detail, and summary was deleted.
    for (const id of ['msg_from_bulk', 'msg_from_search', 'msg_from_detail', 'msg_from_summary']) {
      expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', id))).toBeNull();
      expect(await harness.cache.getValue(mailHtmlCacheKey('default', id))).toBeNull();
    }
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_unrelated'))).toEqual(
      makeSafeHtml('msg_unrelated'),
    );

    // Bulk, view, folder, FTS5, and recents all cascaded cleanly while `thr_keep` survives.
    const counts = await harness.cache.withDatabase(async (db) => ({
      convs: (
        await db.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversations',
        )
      ).map((r) => r.thread_id),
      msgs: (
        await db.getAll<{ readonly message_id: string }>(
          'SELECT message_id FROM mail_cached_messages',
        )
      ).map((r) => r.message_id),
      search: (
        await db.getAll<{ readonly message_id: string }>('SELECT message_id FROM mail_search_items')
      ).map((r) => r.message_id),
      convFolders: (
        await db.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversation_folders',
        )
      ).map((r) => r.thread_id),
      convViews: (
        await db.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversation_views',
        )
      ).map((r) => r.thread_id),
      msgViews: (
        await db.getAll<{ readonly message_id: string }>(
          'SELECT message_id FROM mail_cached_message_views',
        )
      ).map((r) => r.message_id),
      recents: (
        await db.getAll<{ readonly item_id: string }>(
          `SELECT item_id FROM recent_opened_items WHERE pillar = 'mail'`,
        )
      ).map((r) => r.item_id),
    }));
    expect(counts).toEqual({
      convs: ['thr_keep'],
      msgs: [],
      search: [],
      convFolders: ['thr_keep'],
      convViews: [],
      msgViews: [],
      recents: ['thr_keep'],
    });

    // Post-commit write epochs block stale pre-delete safe-HTML saves even without threadId!
    expect(writeEpoch.isThreadStale('thr_conv_del', preDeleteToken)).toBe(true);
    expect(writeEpoch.isSafeHtmlStale('msg_from_detail', preDeleteToken)).toBe(true);
    const staleHtmlSave = await writer.saveSafeHtml(
      'msg_from_detail',
      makeSafeHtml('msg_from_detail'),
      { writeToken: preDeleteToken },
    );
    expect(staleHtmlSave).toMatchObject({ ok: true, saved: false, rejectedReason: 'stale_epoch' });
  });

  it('keeps multi-folder threads alive on mail_folder delete (promoting primary_folder_id & patching detail), evicts single-folder threads + HTML, and fences only folderId without overflowing the 2,048-entry fence table', async () => {
    const { harness, writeEpoch, writer, searchIndexer, coordinator } = await setup({
      writeEpochOptions: { maxMessageEntries: 4, maxSafeHtmlEntries: 4, maxThreadEntries: 4 },
    });

    await writer.upsertConversations([
      {
        threadId: 'thr_single_fld',
        accountId: 'acc_1',
        primaryFolderId: 'fld_deleted',
        folderIds: ['fld_deleted'],
        viewIds: ['newsletters'],
        detail: {
          id: 'thr_single_fld',
          messages: [
            { id: 'msg_single_bulk', folder_id: 'fld_deleted' },
            { id: 'msg_single_detail_only', folder_id: 'fld_deleted' },
          ],
        },
      },
      {
        threadId: 'thr_multi_fld',
        accountId: 'acc_1',
        primaryFolderId: 'fld_deleted',
        folderIds: ['fld_deleted', 'fld_keep'],
        viewIds: ['vip'],
        summary: { id: 'thr_multi_fld', message_count: 2 },
        detail: {
          id: 'thr_multi_fld',
          views: ['vip'],
          message_count: 2,
          messages: [
            { id: 'msg_multi_del', folder_id: 'fld_deleted' },
            { id: 'msg_multi_keep', folder_id: 'fld_keep' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_single_bulk',
        threadId: 'thr_single_fld',
        accountId: 'acc_1',
        folderId: 'fld_deleted',
        dateIso: '2026-12-20T10:00:00.000Z',
        viewIds: ['newsletters'],
      },
      {
        messageId: 'msg_multi_del',
        threadId: 'thr_multi_fld',
        accountId: 'acc_1',
        folderId: 'fld_deleted',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_multi_keep',
        threadId: 'thr_multi_fld',
        accountId: 'acc_1',
        folderId: 'fld_keep',
        dateIso: '2026-12-20T10:02:00.000Z',
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_single_search_only',
        threadId: 'thr_single_fld',
        accountId: 'acc_1',
        folderId: 'fld_deleted',
        subject: 'Search only in deleted folder',
        snippet: 'fld_del_token',
        date: '2026-12-20T09:59:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_multi_del',
        threadId: 'thr_multi_fld',
        accountId: 'acc_1',
        folderId: 'fld_deleted',
        subject: 'Multi del',
        snippet: 'multi_del',
        date: '2026-12-20T10:01:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_multi_keep',
        threadId: 'thr_multi_fld',
        accountId: 'acc_1',
        folderId: 'fld_keep',
        subject: 'Multi keep',
        snippet: 'multi_keep',
        date: '2026-12-20T10:02:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);

    // Seed 2,100 extra messages in `fld_deleted` (> 2,048 fence cap) directly via SQL for speed.
    await harness.cache.withTransaction(async (tx) => {
      for (let i = 0; i < DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES + 52; i += 1) {
        await tx.run(
          `INSERT INTO mail_cached_messages (
            message_id, thread_id, account_id, folder_id, date_iso, date_ms,
            is_read, is_flagged, cached_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`,
          [
            `msg_bulk_fld_${i}`,
            'thr_single_fld',
            'acc_1',
            'fld_deleted',
            '2026-12-19T10:00:00.000Z',
            Date.parse('2026-12-19T10:00:00.000Z'),
            '2026-12-20T10:00:00.000Z',
          ],
        );
      }
    });

    for (const id of [
      'msg_single_bulk',
      'msg_single_detail_only',
      'msg_single_search_only',
      'msg_multi_del',
      'msg_multi_keep',
    ]) {
      await harness.cache.setValue(mailHtmlCacheKey('usr_alice', id), makeSafeHtml(id));
    }
    await insertRecentItem(harness, 'mail', 'thr_single_fld');
    await insertRecentItem(harness, 'mail', 'msg_multi_del');
    await insertRecentItem(harness, 'mail', 'thr_multi_fld');
    await insertRecentItem(harness, 'mail', 'msg_multi_keep');

    writeEpoch.clear();

    // Pre-existing unrelated fence MUST survive a >2,048-message folder delete!
    const preUnrelatedFenceToken = harness.core.fences.captureFetchToken();
    harness.core.fences.fenceId('mail', 'msg_unrelated_fenced');
    const preDeleteToken = harness.core.fences.captureFetchToken();

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_folder',
        resource_id: 'fld_deleted',
        op: 'delete',
      },
    ]);
    expect(res.ok).toBe(true);

    // Fence table has ONLY 2 entries (`msg_unrelated_fenced` + `fld_deleted`) — zero overflow!
    expect(harness.core.fences.sizeForApp('mail')).toBe(2);
    expect(
      harness.core.fences.isIdFenced('mail', 'msg_unrelated_fenced', preUnrelatedFenceToken),
    ).toBe(true);
    expect(harness.core.fences.isIdFenced('mail', 'fld_deleted', preDeleteToken)).toBe(true);

    // Write-epoch table recorded ONLY the folder epoch — zero per-message/thread LRU overflow!
    expect(writeEpoch.sizes()).toEqual({
      messages: 0,
      safeHtml: 0,
      threads: 0,
      folders: 1,
      accounts: 0,
      metadata: 0,
    });

    // Single-folder thread evicted; multi-folder thread survived with `primary_folder_id` promoted to `fld_keep`!
    const singleConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_single_fld'],
      ),
    );
    expect(singleConv).toBeNull();

    const multiConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly summary_json: string | null;
        readonly detail_json: string | null;
      }>(
        `SELECT primary_folder_id, folder_ids_json, summary_json, detail_json
         FROM mail_cached_conversations
         WHERE thread_id = ?`,
        ['thr_multi_fld'],
      ),
    );
    expect(multiConv).not.toBeNull();
    expect(multiConv?.primary_folder_id).toBe('fld_keep');
    expect(JSON.parse(multiConv?.folder_ids_json ?? '[]')).toEqual(['fld_keep']);
    expect(JSON.parse(multiConv?.summary_json ?? '{}')).toMatchObject({ message_count: 1 });
    const patchedMultiDetail = JSON.parse(multiConv?.detail_json ?? '{}') as Record<
      string,
      unknown
    >;
    expect(patchedMultiDetail.views).toBeUndefined();
    expect(patchedMultiDetail.messages).toEqual([{ id: 'msg_multi_keep', folder_id: 'fld_keep' }]);

    // Legacy HTML cleaned for deleted folder messages (including detail-only and search-only),
    // preserved for `msg_multi_keep` in `fld_keep`.
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_single_bulk')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_single_detail_only')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_single_search_only')),
    ).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_multi_del'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_multi_keep'))).toEqual(
      makeSafeHtml('msg_multi_keep'),
    );

    // Remaining messages, search rows, and recents belong strictly to `fld_keep`.
    const remainingMsgs = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>('SELECT message_id FROM mail_cached_messages'),
    );
    const remainingSearch = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>('SELECT message_id FROM mail_search_items'),
    );
    const remainingRecents = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        `SELECT item_id FROM recent_opened_items WHERE pillar = 'mail' ORDER BY item_id ASC`,
      ),
    );
    expect(remainingMsgs.map((r) => r.message_id)).toEqual(['msg_multi_keep']);
    expect(remainingSearch.map((r) => r.message_id)).toEqual(['msg_multi_keep']);
    expect(remainingRecents.map((r) => r.item_id)).toEqual(['msg_multi_keep', 'thr_multi_fld']);

    // Stale pre-delete write into `fld_deleted` is blocked, while stale-token write into `fld_keep` succeeds!
    const blockedDeletedFolderWrite = await writer.upsertMessages(
      [
        {
          messageId: 'msg_resurrect_attempt',
          threadId: 'thr_res',
          accountId: 'acc_1',
          folderId: 'fld_deleted',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(blockedDeletedFolderWrite).toMatchObject({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 1,
    });

    const allowedOtherFolderWrite = await writer.upsertMessages(
      [
        {
          messageId: 'msg_other_folder_ok',
          threadId: 'thr_keep_new',
          accountId: 'acc_1',
          folderId: 'fld_keep',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(allowedOtherFolderWrite).toMatchObject({ ok: true, writtenCount: 1 });
  });

  it('cascades mail_account delete across all tables + legacy HTML keys and fences only accountId without overflowing the 2,048-entry fence table', async () => {
    const { harness, writeEpoch, writer, searchIndexer, coordinator } = await setup({
      writeEpochOptions: { maxMessageEntries: 4, maxSafeHtmlEntries: 4, maxThreadEntries: 4 },
    });

    await writer.upsertConversations([
      {
        threadId: 'thr_acc_del',
        accountId: 'acc_deleted',
        primaryFolderId: 'fld_a1',
        folderIds: ['fld_a1'],
        viewIds: ['vip'],
        summary: { id: 'thr_acc_del', latest_message_id: 'msg_acc_summary_only' },
        detail: {
          id: 'thr_acc_del',
          messages: [
            { id: 'msg_acc_bulk', folder_id: 'fld_a1' },
            { id: 'msg_acc_detail_only', folder_id: 'fld_a1' },
          ],
        },
      },
      {
        threadId: 'thr_acc_keep',
        accountId: 'acc_keep',
        primaryFolderId: 'fld_b1',
        folderIds: ['fld_b1'],
        viewIds: ['vip'],
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_acc_bulk',
        threadId: 'thr_acc_del',
        accountId: 'acc_deleted',
        folderId: 'fld_a1',
        dateIso: '2026-12-20T10:00:00.000Z',
        viewIds: ['vip'],
      },
      {
        messageId: 'msg_acc_keep',
        threadId: 'thr_acc_keep',
        accountId: 'acc_keep',
        folderId: 'fld_b1',
        dateIso: '2026-12-20T10:00:00.000Z',
        viewIds: ['vip'],
      },
    ]);
    await searchIndexer.upsertSearchItems([
      {
        messageId: 'msg_acc_search_only',
        threadId: 'thr_acc_del',
        accountId: 'acc_deleted',
        folderId: 'fld_a1',
        subject: 'Account search only',
        snippet: 'acc_del_token',
        date: '2026-12-20T10:01:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_acc_keep',
        threadId: 'thr_acc_keep',
        accountId: 'acc_keep',
        folderId: 'fld_b1',
        subject: 'Keep account message',
        snippet: 'acc_keep_token',
        date: '2026-12-20T10:01:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);

    // Seed >2,048 messages in `acc_deleted`.
    await harness.cache.withTransaction(async (tx) => {
      for (let i = 0; i < DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES + 52; i += 1) {
        await tx.run(
          `INSERT INTO mail_cached_messages (
            message_id, thread_id, account_id, folder_id, date_iso, date_ms,
            is_read, is_flagged, cached_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`,
          [
            `msg_huge_acc_${i}`,
            `thr_huge_acc_${i % 20}`,
            'acc_deleted',
            'fld_a1',
            '2026-12-19T10:00:00.000Z',
            Date.parse('2026-12-19T10:00:00.000Z'),
            '2026-12-20T10:00:00.000Z',
          ],
        );
      }
    });

    for (const id of [
      'msg_acc_bulk',
      'msg_acc_search_only',
      'msg_acc_detail_only',
      'msg_acc_summary_only',
      'msg_acc_keep',
    ]) {
      await harness.cache.setValue(mailHtmlCacheKey('usr_alice', id), makeSafeHtml(id));
    }
    await insertRecentItem(harness, 'mail', 'thr_acc_del');
    await insertRecentItem(harness, 'mail', 'msg_acc_search_only');
    await insertRecentItem(harness, 'mail', 'thr_acc_keep');

    writeEpoch.clear();

    const preExistingFenceToken = harness.core.fences.captureFetchToken();
    harness.core.fences.fenceId('mail', 'msg_existing_fence');
    const preDeleteToken = harness.core.fences.captureFetchToken();

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_account',
        resource_id: 'acc_deleted',
        op: 'delete',
      },
    ]);
    expect(res.ok).toBe(true);
    expect(res.recentItemsRemoved).toBe(2);

    // Fence table has ONLY 2 entries (`msg_existing_fence` + `acc_deleted`) — zero overflow!
    expect(harness.core.fences.sizeForApp('mail')).toBe(2);
    expect(
      harness.core.fences.isIdFenced('mail', 'msg_existing_fence', preExistingFenceToken),
    ).toBe(true);
    expect(harness.core.fences.isIdFenced('mail', 'acc_deleted', preDeleteToken)).toBe(true);

    // Write-epoch table recorded ONLY the account epoch!
    expect(writeEpoch.sizes()).toEqual({
      messages: 0,
      safeHtml: 0,
      threads: 0,
      folders: 0,
      accounts: 1,
      metadata: 0,
    });

    // All `acc_deleted` legacy HTML removed; `acc_keep` HTML untouched.
    for (const id of [
      'msg_acc_bulk',
      'msg_acc_search_only',
      'msg_acc_detail_only',
      'msg_acc_summary_only',
    ]) {
      expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', id))).toBeNull();
    }
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_acc_keep'))).toEqual(
      makeSafeHtml('msg_acc_keep'),
    );

    // Only `acc_keep` remains across all tables.
    const remaining = await harness.cache.withDatabase(async (db) => ({
      convs: (
        await db.getAll<{ readonly thread_id: string }>(
          'SELECT thread_id FROM mail_cached_conversations',
        )
      ).map((r) => r.thread_id),
      msgs: (
        await db.getAll<{ readonly message_id: string }>(
          'SELECT message_id FROM mail_cached_messages',
        )
      ).map((r) => r.message_id),
      search: (
        await db.getAll<{ readonly message_id: string }>('SELECT message_id FROM mail_search_items')
      ).map((r) => r.message_id),
      recents: (
        await db.getAll<{ readonly item_id: string }>(
          `SELECT item_id FROM recent_opened_items WHERE pillar = 'mail'`,
        )
      ).map((r) => r.item_id),
    }));
    expect(remaining).toEqual({
      convs: ['thr_acc_keep'],
      msgs: ['msg_acc_keep'],
      search: ['msg_acc_keep'],
      recents: ['thr_acc_keep'],
    });

    // In-flight write for `acc_keep` succeeds while stale write for `acc_deleted` is blocked!
    const keepWrite = await writer.upsertMessages(
      [
        {
          messageId: 'msg_acc_keep_new',
          threadId: 'thr_acc_keep',
          accountId: 'acc_keep',
          folderId: 'fld_b1',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(keepWrite).toMatchObject({ ok: true, writtenCount: 1 });

    const delWrite = await writer.upsertMessages(
      [
        {
          messageId: 'msg_acc_del_stale',
          threadId: 'thr_acc_del_stale',
          accountId: 'acc_deleted',
          folderId: 'fld_a1',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(delWrite).toMatchObject({ ok: true, writtenCount: 0, skippedFencedCount: 1 });
  });

  // ---------------------------------------------------------------------------
  // 4. End-to-end cross-chunk subtraction & rollback safety (`SQLITE_FULL`)
  // ---------------------------------------------------------------------------

  it('subtracts cross-chunk evicted threads (final message, folder, account, conversation, and message-only folder evictions) from mailAffectedThreadIds while preserving surviving threads', async () => {
    const { writer, coordinator } = await setup({ defaultChunkSize: 3 });

    await writer.upsertConversations([
      {
        threadId: 'thr_final_msg',
        accountId: 'acc_1',
        primaryFolderId: 'fld_1',
        folderIds: ['fld_1'],
        detail: {
          id: 'thr_final_msg',
          messages: [
            { id: 'msg_fm_1', folder_id: 'fld_1' },
            { id: 'msg_fm_2', folder_id: 'fld_1' },
          ],
        },
      },
      {
        threadId: 'thr_folder_evict',
        accountId: 'acc_1',
        primaryFolderId: 'fld_evict',
        folderIds: ['fld_evict'],
        detail: {
          id: 'thr_folder_evict',
          messages: [
            { id: 'msg_fe_1', folder_id: 'fld_evict' },
            { id: 'msg_fe_2', folder_id: 'fld_evict' },
          ],
        },
      },
      {
        threadId: 'thr_acc_evict',
        accountId: 'acc_evict',
        primaryFolderId: 'fld_ae',
        folderIds: ['fld_ae'],
        detail: {
          id: 'thr_acc_evict',
          messages: [
            { id: 'msg_ae_1', folder_id: 'fld_ae' },
            { id: 'msg_ae_2', folder_id: 'fld_ae' },
          ],
        },
      },
      {
        threadId: 'thr_conv_evict',
        accountId: 'acc_1',
        primaryFolderId: 'fld_1',
        folderIds: ['fld_1'],
        detail: {
          id: 'thr_conv_evict',
          messages: [
            { id: 'msg_ce_1', folder_id: 'fld_1' },
            { id: 'msg_ce_2', folder_id: 'fld_1' },
          ],
        },
      },
      {
        threadId: 'thr_survives',
        accountId: 'acc_1',
        primaryFolderId: 'fld_1',
        folderIds: ['fld_1'],
        detail: {
          id: 'thr_survives',
          messages: [
            { id: 'msg_sv_1', folder_id: 'fld_1' },
            { id: 'msg_sv_2', folder_id: 'fld_1' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_fm_1',
        threadId: 'thr_final_msg',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_fm_2',
        threadId: 'thr_final_msg',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_fe_1',
        threadId: 'thr_folder_evict',
        accountId: 'acc_1',
        folderId: 'fld_evict',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_fe_2',
        threadId: 'thr_folder_evict',
        accountId: 'acc_1',
        folderId: 'fld_evict',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_ae_1',
        threadId: 'thr_acc_evict',
        accountId: 'acc_evict',
        folderId: 'fld_ae',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_ae_2',
        threadId: 'thr_acc_evict',
        accountId: 'acc_evict',
        folderId: 'fld_ae',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_ce_1',
        threadId: 'thr_conv_evict',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_ce_2',
        threadId: 'thr_conv_evict',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_sv_1',
        threadId: 'thr_survives',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_sv_2',
        threadId: 'thr_survives',
        accountId: 'acc_1',
        folderId: 'fld_1',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      // Message-only thread (no `mail_cached_conversations` row) evicted via folder delete in later chunk.
      {
        messageId: 'msg_mo_1',
        threadId: 'thr_msg_only_fld',
        accountId: 'acc_1',
        folderId: 'fld_evict',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_mo_2',
        threadId: 'thr_msg_only_fld',
        accountId: 'acc_1',
        folderId: 'fld_evict',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
    ]);

    // Chunks of size 3:
    // Chunk 1 (seq 1-3): first message deletes for thr_final_msg, thr_folder_evict, thr_acc_evict
    // Chunk 2 (seq 4-6): first message deletes for thr_conv_evict, thr_survives, thr_msg_only_fld
    // Chunk 3 (seq 7-9): final msg delete for thr_final_msg, folder delete for fld_evict, account delete for acc_evict
    // Chunk 4 (seq 10): conversation delete for thr_conv_evict
    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_fm_1',
        op: 'delete',
      },
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_fe_1',
        op: 'delete',
      },
      {
        seq: 3,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_ae_1',
        op: 'delete',
      },
      {
        seq: 4,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_ce_1',
        op: 'delete',
      },
      {
        seq: 5,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_sv_1',
        op: 'delete',
      },
      {
        seq: 6,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_mo_1',
        op: 'delete',
      },
      {
        seq: 7,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_fm_2',
        op: 'delete',
      },
      {
        seq: 8,
        pillar: 'mail',
        resource_type: 'mail_folder',
        resource_id: 'fld_evict',
        op: 'delete',
      },
      {
        seq: 9,
        pillar: 'mail',
        resource_type: 'mail_account',
        resource_id: 'acc_evict',
        op: 'delete',
      },
      {
        seq: 10,
        pillar: 'mail',
        resource_type: 'mail_conversation',
        resource_id: 'thr_conv_evict',
        op: 'delete',
      },
    ]);

    expect(res).toMatchObject({
      ok: true,
      chunksCommitted: 4,
      mailAffectedThreadIds: ['thr_survives'],
    });
  });

  it('does not record onChunkCommitted write epochs or subtract mailEvictedThreadIds when a chunk rolls back with SQLITE_FULL', async () => {
    const { harness, writeEpoch, writer, coordinator } = await setup({ defaultChunkSize: 1 });

    await writer.upsertConversations([
      {
        threadId: 'thr_rb',
        accountId: 'acc_rb',
        primaryFolderId: 'fld_rb',
        folderIds: ['fld_rb'],
        detail: {
          id: 'thr_rb',
          messages: [
            { id: 'msg_rb_1', folder_id: 'fld_rb' },
            { id: 'msg_rb_2', folder_id: 'fld_rb' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_rb_1',
        threadId: 'thr_rb',
        accountId: 'acc_rb',
        folderId: 'fld_rb',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_rb_2',
        threadId: 'thr_rb',
        accountId: 'acc_rb',
        folderId: 'fld_rb',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
    ]);
    writeEpoch.clear();

    // Fail chunk 2's SQLite transaction with SQLITE_FULL so chunk 1 commits and chunk 2 rolls back.
    const nextTx = harness.sqlite.getTransactionCount() + 2;
    harness.sqlite.failOnTransactionNumber(nextTx, makeSqliteFullError());

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_rb_1',
        op: 'delete',
      },
      { seq: 2, pillar: 'mail', resource_type: 'mail_folder', resource_id: 'fld_rb', op: 'delete' },
    ]);

    expect(res).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'disk_full',
      chunksCommitted: 1,
      // Chunk 1's affected thread survives because chunk 2's folder eviction did NOT commit!
      mailAffectedThreadIds: ['thr_rb'],
    });
    expect(writeEpoch.getMessageCommittedToken('msg_rb_1')).toBeGreaterThan(0);
    expect(writeEpoch.getThreadCommittedToken('thr_rb')).toBeGreaterThan(0);
    // Chunk 2's folder epoch was NEVER recorded!
    expect(writeEpoch.getFolderCommittedToken('fld_rb')).toBeUndefined();

    // Now test a MID-CHUNK rollback where change 1 inside a 2-change chunk executes SQLite deletes
    // and registers `onChunkCommitted`, and change 2 inside the SAME transaction throws `SQLITE_FULL`,
    // rolling back change 1's SQLite deletes AND ensuring `onChunkCommitted` never runs!
    const realMailDelegate = createMailSyncReconcileDelegate({
      userId: 'usr_alice',
      writeEpoch,
    });
    const throwingSecondChangeCoordinator = createSyncReconcileCoordinator({
      cache: harness.cache,
      queue: harness.core.queue,
      fences: harness.core.fences,
      defaultChunkSize: 2,
      storeDelegates: createStrictSyncReconcileStoreDelegates({
        mail: async (change, ctx) => {
          if (change.resource_id === 'acc_mid_rb') {
            throw makeSqliteFullError();
          }
          return realMailDelegate(change, ctx);
        },
      }),
    });

    await writer.upsertConversations([
      {
        threadId: 'thr_mid_rb',
        accountId: 'acc_mid_rb',
        primaryFolderId: 'fld_mid_rb',
        folderIds: ['fld_mid_rb'],
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_mid_rb',
        threadId: 'thr_mid_rb',
        accountId: 'acc_mid_rb',
        folderId: 'fld_mid_rb',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);
    writeEpoch.clear();

    const midTxRes = await throwingSecondChangeCoordinator.reconcileSyncChanges([
      {
        seq: 3,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_mid_rb',
        op: 'delete',
      },
      {
        seq: 4,
        pillar: 'mail',
        resource_type: 'mail_account',
        resource_id: 'acc_mid_rb',
        op: 'delete',
      },
    ]);
    expect(midTxRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'disk_full',
      chunksCommitted: 0,
      mailAffectedThreadIds: [],
    });
    // Mid-chunk rollback prevented `onChunkCommitted` from firing for change 1,
    // AND rolled back change 1's SQLite deletes!
    expect(writeEpoch.getMessageCommittedToken('msg_mid_rb')).toBeUndefined();
    expect(writeEpoch.getThreadCommittedToken('thr_mid_rb')).toBeUndefined();
    expect(writeEpoch.getAccountCommittedToken('acc_mid_rb')).toBeUndefined();
    const stillPresentMsg = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_mid_rb'],
      ),
    );
    const stillPresentConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_mid_rb'],
      ),
    );
    expect(stillPresentMsg?.message_id).toBe('msg_mid_rb');
    expect(stillPresentConv?.thread_id).toBe('thr_mid_rb');
  });

  // ---------------------------------------------------------------------------
  // 5. Shorthand/prefix resource types, delete-then-restore, and malformed JSON
  // ---------------------------------------------------------------------------

  it('supports shorthand and ID-prefix resource types and handles malformed detail/summary JSON safely', async () => {
    const { harness, coordinator } = await setup();

    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO mail_cached_conversations (
          thread_id, account_id, primary_folder_id, folder_ids_json,
          subject, latest_at, latest_at_ms, is_read, is_flagged,
          summary_json, detail_json, cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        [
          'thr_malformed',
          'acc_1',
          'fld_1',
          '["fld_1"]',
          'Malformed',
          '2026-12-20T10:00:00.000Z',
          Date.parse('2026-12-20T10:00:00.000Z'),
          '{not-valid-json',
          '{also-not-valid',
          '2026-12-20T10:00:00.000Z',
        ],
      );
      await tx.run(
        `INSERT INTO mail_cached_messages (
          message_id, thread_id, account_id, folder_id,
          date_iso, date_ms, is_read, is_flagged, cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        [
          'msg_malformed',
          'thr_malformed',
          'acc_1',
          'fld_1',
          '2026-12-20T10:00:00.000Z',
          Date.parse('2026-12-20T10:00:00.000Z'),
          '2026-12-20T10:00:00.000Z',
        ],
      );
    });

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: '',
        resource_id: 'msg_malformed',
        op: 'delete',
      },
      // Unknown resource type is a safe no-op.
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_signature',
        resource_id: 'sig_1',
        op: 'delete',
      },
    ]);
    expect(res.ok).toBe(true);
    expect(res.mailAffectedThreadIds).toEqual([]);

    const conv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_malformed'],
      ),
    );
    expect(conv).toBeNull();
  });

  it('does not fence a conversation deleted then restored later in the same batch', async () => {
    const { harness, writer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_restore',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
      },
    ]);

    const preToken = harness.core.fences.captureFetchToken();
    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_conversation',
        resource_id: 'thr_restore',
        op: 'delete',
      },
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_conversation',
        resource_id: 'thr_restore',
        op: 'upsert',
      },
    ]);

    expect(res.ok).toBe(true);
    expect(harness.core.fences.isIdFenced('mail', 'thr_restore', preToken)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 6. Critic-review regressions (M1, M2, M3, M5, L2)
  // ---------------------------------------------------------------------------

  it('preserves a thread moved to Archive via list upsert instead of reverting folder links from stale detail.messages (critic M1) and decrements summary.message_count accurately (critic L2)', async () => {
    const { harness, writer, coordinator } = await setup();

    // Initial detail had messages in `fld_inbox` with summary `message_count: 5` (3 messages in detail).
    await writer.upsertConversations([
      {
        threadId: 'thr_moved_archive',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        summary: { id: 'thr_moved_archive', message_count: 5 },
        detail: {
          id: 'thr_moved_archive',
          message_count: 5,
          messages: [
            { id: 'msg_arch_1', folder_id: 'fld_inbox' },
            { id: 'msg_arch_2', folder_id: 'fld_inbox' },
            { id: 'msg_arch_3', folder_id: 'fld_inbox' },
          ],
        },
      },
    ]);
    // Newer list write moved the conversation to `fld_archive` with `mergeFolderIds: false`,
    // preserving the older `detail_json` that still says `fld_inbox`.
    await writer.upsertConversations([
      {
        threadId: 'thr_moved_archive',
        accountId: 'acc_1',
        primaryFolderId: 'fld_archive',
        folderIds: ['fld_archive'],
        mergeFolderIds: false,
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_arch_1',
        threadId: 'thr_moved_archive',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_arch_1',
        op: 'delete',
      },
    ]);
    expect(res).toMatchObject({ ok: true, mailAffectedThreadIds: ['thr_moved_archive'] });

    const conv = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly summary_json: string | null;
        readonly detail_json: string | null;
      }>(
        `SELECT primary_folder_id, folder_ids_json, summary_json, detail_json
         FROM mail_cached_conversations
         WHERE thread_id = ?`,
        ['thr_moved_archive'],
      ),
    );
    expect(conv?.primary_folder_id).toBe('fld_archive');
    expect(JSON.parse(conv?.folder_ids_json ?? '[]')).toEqual(['fld_archive']);
    // Summary count dropped from 5 to 4 (NOT down to 2)!
    expect(JSON.parse(conv?.summary_json ?? '{}')).toMatchObject({ message_count: 4 });
    const detail = JSON.parse(conv?.detail_json ?? '{}') as {
      readonly message_count?: number;
      readonly messages?: readonly { readonly id: string }[];
    };
    expect(detail.message_count).toBe(4);
    expect(detail.messages?.map((m) => m.id)).toEqual(['msg_arch_2', 'msg_arch_3']);

    const folderLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ?',
        ['thr_moved_archive'],
      ),
    );
    expect(folderLinks).toEqual([{ folder_id: 'fld_archive' }]);
  });

  it('strips deleted message from stale detail_json and emits mailAffectedThreadIds even after a newer summary-only list upsert advanced the thread epoch (critic M2)', async () => {
    const { harness, writer, coordinator } = await setup();

    await writer.upsertConversations([
      {
        threadId: 'thr_list_race',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        summary: { id: 'thr_list_race', message_count: 2 },
        detail: {
          id: 'thr_list_race',
          views: ['vip'],
          messages: [
            { id: 'msg_lr_del', folder_id: 'fld_inbox' },
            { id: 'msg_lr_keep', folder_id: 'fld_inbox' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_lr_del',
        threadId: 'thr_list_race',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);

    const changes: readonly StoreSyncChange[] = [
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_lr_del',
        op: 'delete',
      },
    ];
    const tombstoneMark = coordinator.markSyncTombstones(changes);

    // Newer summary-only list upsert commits after `markSyncTombstones`, updating summary_json
    // to `message_count: 1` and advancing thread epoch while retaining the old `detail_json`.
    const postMarkToken = harness.core.fences.captureFetchToken();
    await writer.upsertConversations(
      [
        {
          threadId: 'thr_list_race',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          summary: { id: 'thr_list_race', message_count: 1, latest_message_id: 'msg_lr_keep' },
        },
      ],
      { writeToken: postMarkToken },
    );

    const res = await coordinator.reconcileSyncChanges(changes, { tombstoneMark });
    expect(res).toMatchObject({
      ok: true,
      mailAffectedThreadIds: ['thr_list_race'],
    });

    const conv = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly summary_json: string | null; readonly detail_json: string | null }>(
        'SELECT summary_json, detail_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_list_race'],
      ),
    );
    expect(conv).not.toBeNull();
    // Fresh summary_json from the newer list write stays intact (NOT decremented to 0!).
    expect(JSON.parse(conv?.summary_json ?? '{}')).toEqual({
      id: 'thr_list_race',
      message_count: 1,
      latest_message_id: 'msg_lr_keep',
    });
    // Stale detail_json had `msg_lr_del` stripped and stale `views` removed!
    const detail = JSON.parse(conv?.detail_json ?? '{}') as Record<string, unknown>;
    expect(detail.views).toBeUndefined();
    expect(detail.messages).toEqual([{ id: 'msg_lr_keep', folder_id: 'fld_inbox' }]);
  });

  it('records thread write epoch on mail_message delete even when no mail_cached_conversations row exists yet so older in-flight conversation fetches cannot resurrect the deleted message (critic M3)', async () => {
    const { harness, writer, coordinator } = await setup();

    // Seed message rows ONLY (no `mail_cached_conversations` row).
    await writer.upsertMessages([
      {
        messageId: 'msg_no_conv_1',
        threadId: 'thr_no_conv',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_no_conv_2',
        threadId: 'thr_no_conv',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
    ]);

    const preDeleteToken = harness.core.fences.captureFetchToken();

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_no_conv_1',
        op: 'delete',
      },
    ]);
    expect(res).toMatchObject({ ok: true, mailAffectedThreadIds: ['thr_no_conv'] });

    // An older in-flight conversation fetch (`preDeleteToken`) MUST be rejected by thread write epoch!
    const staleConvWrite = await writer.upsertConversations(
      [
        {
          threadId: 'thr_no_conv',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          detail: {
            id: 'thr_no_conv',
            messages: [
              { id: 'msg_no_conv_1', folder_id: 'fld_inbox' },
              { id: 'msg_no_conv_2', folder_id: 'fld_inbox' },
            ],
          },
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(staleConvWrite).toMatchObject({ ok: true, writtenCount: 0, skippedStaleCount: 1 });
  });

  it('keeps a thread with surviving cached messages in another folder out of mailEvictedThreadIds and returns it in mailAffectedThreadIds when its only linked folder is deleted (critic M5)', async () => {
    const { harness, writer, coordinator } = await setup({ defaultChunkSize: 1 });

    // Conversation is linked ONLY to `fld_f`, yet has cached messages in both `fld_f` and `fld_g`.
    await writer.upsertConversations([
      {
        threadId: 'thr_cross_fg',
        accountId: 'acc_1',
        primaryFolderId: 'fld_f',
        folderIds: ['fld_f'],
        detail: {
          id: 'thr_cross_fg',
          messages: [
            { id: 'msg_f1', folder_id: 'fld_f' },
            { id: 'msg_f2', folder_id: 'fld_f' },
            { id: 'msg_g1', folder_id: 'fld_g' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_f1',
        threadId: 'thr_cross_fg',
        accountId: 'acc_1',
        folderId: 'fld_f',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_f2',
        threadId: 'thr_cross_fg',
        accountId: 'acc_1',
        folderId: 'fld_f',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_g1',
        threadId: 'thr_cross_fg',
        accountId: 'acc_1',
        folderId: 'fld_g',
        dateIso: '2026-12-20T10:02:00.000Z',
      },
    ]);

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_f1',
        op: 'delete',
      },
      { seq: 2, pillar: 'mail', resource_type: 'mail_folder', resource_id: 'fld_f', op: 'delete' },
    ]);

    expect(res).toMatchObject({
      ok: true,
      chunksCommitted: 2,
      // `msg_g1` survived in `fld_g`, so `thr_cross_fg` MUST NOT be subtracted from `mailAffectedThreadIds`!
      mailAffectedThreadIds: ['thr_cross_fg'],
    });

    const survivingMsg = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_g1'],
      ),
    );
    expect(survivingMsg?.message_id).toBe('msg_g1');
  });

  it('prunes deleted message folder links on list-only (no detail.messages) threads and strips stale detail.views when deleted message is absent from detail.messages (Spec A1)', async () => {
    const { harness, writer, coordinator } = await setup();

    // 1. List-only multi-folder thread (`detail_json = null`): deleting msg_lo_inbox should prune
    //    `fld_inbox` from folder_ids_json, primary_folder_id, and mail_cached_conversation_folders.
    await writer.upsertConversations([
      {
        threadId: 'thr_list_only_multi',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_sent'],
        subject: 'List-only multi-folder thread',
        latestAt: '2026-12-20T10:10:00.000Z',
        summary: {
          id: 'thr_list_only_multi',
          account_id: 'acc_1',
          message_count: 2,
          latest_message_id: 'msg_lo_inbox',
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_lo_inbox',
        threadId: 'thr_list_only_multi',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:10:00.000Z',
      },
      {
        messageId: 'msg_lo_sent',
        threadId: 'thr_list_only_multi',
        accountId: 'acc_1',
        folderId: 'fld_sent',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);

    // 2. Detail-present thread where deleted message ID is NOT in `detail.messages` (e.g. a newer
    //    reply cached in `mail_cached_messages` after `detail_json` was written): still strip stale
    //    `detail.views` and prune its unused folder link.
    await writer.upsertConversations([
      {
        threadId: 'thr_detail_missing_id',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_archive'],
        subject: 'Stale detail missing deleted message ID',
        latestAt: '2026-12-20T10:15:00.000Z',
        detail: {
          id: 'thr_detail_missing_id',
          account_id: 'acc_1',
          views: ['vip', 'notifications'],
          messages: [{ id: 'msg_dm_old', folder_id: 'fld_archive' }],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_dm_new_del',
        threadId: 'thr_detail_missing_id',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:15:00.000Z',
      },
    ]);

    const res = await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_lo_inbox',
        op: 'delete',
      },
      {
        seq: 2,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_dm_new_del',
        op: 'delete',
      },
    ]);

    expect(res.ok).toBe(true);
    expect(res.mailAffectedThreadIds).toEqual(
      expect.arrayContaining(['thr_list_only_multi', 'thr_detail_missing_id']),
    );

    const listOnlyConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly summary_json: string | null;
      }>(
        'SELECT primary_folder_id, folder_ids_json, summary_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_list_only_multi'],
      ),
    );
    expect(listOnlyConv?.primary_folder_id).toBe('fld_sent');
    expect(JSON.parse(listOnlyConv?.folder_ids_json ?? '[]')).toEqual(['fld_sent']);
    expect(JSON.parse(listOnlyConv?.summary_json ?? '{}')).toMatchObject({ message_count: 1 });
    const listOnlyLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ?',
        ['thr_list_only_multi'],
      ),
    );
    expect(listOnlyLinks).toEqual([{ folder_id: 'fld_sent' }]);

    const detailMissingConv = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly detail_json: string | null;
      }>(
        'SELECT primary_folder_id, folder_ids_json, detail_json FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_detail_missing_id'],
      ),
    );
    expect(detailMissingConv?.primary_folder_id).toBe('fld_archive');
    expect(JSON.parse(detailMissingConv?.folder_ids_json ?? '[]')).toEqual(['fld_archive']);
    const parsedDetailMissing = JSON.parse(detailMissingConv?.detail_json ?? '{}') as Record<
      string,
      unknown
    >;
    expect(parsedDetailMissing.views).toBeUndefined();
    expect(parsedDetailMissing.messages).toEqual([{ id: 'msg_dm_old', folder_id: 'fld_archive' }]);
  });
});
