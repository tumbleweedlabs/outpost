/** @jest-environment node */
import {
  CACHE_MAIL_CURSOR_PREFIX,
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY,
  mailHtmlCacheKey,
  type CachedSafeMailHtmlDocument,
  type MailAccountResource,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '../../mail/domain';
import { createDiskFullGuard } from '../../storage/disk-full';
import type { SqliteBindValue } from '../../storage/types';
import { createStoreCoreTestContext, type StoreCoreTestContext } from '../core/test-harness';
import {
  buildListCachedMailConversationsQuery,
  buildListCachedMailMessagesQuery,
  createMailReader,
  type MailReader,
} from './mail-reads';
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

function makeAccount(id: string, includeInAllInboxes = true): MailAccountResource {
  return {
    id,
    email: `${id}@example.test`,
    display_name: `Account ${id}`,
    provider: 'imap',
    include_in_all_inboxes: includeInAllInboxes,
  } as unknown as MailAccountResource;
}

function makeFolder(
  id: string,
  accountId: string,
  role: string,
  displayName = role,
): MailFolderResource {
  return {
    id,
    account_id: accountId,
    role,
    display_name: displayName,
    selectable: true,
    unread_count: 0,
    total_count: 0,
  } as unknown as MailFolderResource;
}

function makeConvSummary(
  id: string,
  accountId: string,
  latestAt: string,
  overrides?: Partial<MailConversationSummary>,
): MailConversationSummary {
  return {
    id,
    latest_message_id: `msg_${id}`,
    account_id: accountId,
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Sender', address: 'sender@example.test' },
    participants: [{ name: 'Sender', address: 'sender@example.test' }],
    latest_at: latestAt,
    sort_at: latestAt,
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    has_attachments: false,
    message_count: 1,
    unread_count: 1,
    ...overrides,
  } as unknown as MailConversationSummary;
}

function makeMessageSummary(
  id: string,
  threadId: string,
  accountId: string,
  folderId: string,
  receivedAt: string,
  overrides?: Partial<MailMessageSummary>,
): MailMessageSummary {
  return {
    id,
    thread_id: threadId,
    account_id: accountId,
    folder_id: folderId,
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Sender', address: 'sender@example.test' },
    received_at: receivedAt,
    sort_at: receivedAt,
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    has_attachments: false,
    ...overrides,
  } as unknown as MailMessageSummary;
}

function makeMessageDetail(
  id: string,
  threadId: string,
  accountId: string,
  folderId: string,
  receivedAt: string,
  overrides?: Partial<MailMessageDetail>,
): MailMessageDetail {
  return {
    id,
    thread_id: threadId,
    account_id: accountId,
    folder_id: folderId,
    etag: `etag_${id}`,
    uid: 42,
    subject: `Detail subject ${id}`,
    snippet: `Detail snippet ${id}`,
    from: { name: 'Alice', address: 'alice@example.test' },
    to: [{ name: 'Bob', address: 'bob@example.test' }],
    received_at: receivedAt,
    size_bytes: 1200,
    is_read: true,
    is_flagged: false,
    is_pinned: false,
    is_answered: false,
    is_draft: false,
    is_sent: false,
    has_attachments: false,
    has_html: true,
    body_text: `Plain body ${id}`,
    ...overrides,
  } as unknown as MailMessageDetail;
}

interface MailReadFixture {
  readonly harness: StoreCoreTestContext;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writer: MailSqliteWriter;
  readonly reader: MailReader;
}

async function createMailReadFixture(userId = 'usr_alice'): Promise<MailReadFixture> {
  const harness = await createStoreCoreTestContext({
    scope: { userId },
  });
  const writeEpoch = createMailWriteEpochTracker();
  const ctx = { core: harness.core, userId, writeEpoch };
  const writer = createMailSqliteWriter(ctx);
  const reader = createMailReader(ctx);
  return { harness, writeEpoch, writer, reader };
}

describe('stores.mail frame-1 local readers & 10 mail:cached:* metadata helpers (#1783)', () => {
  const activeHarnesses: StoreCoreTestContext[] = [];

  async function setup(userId = 'usr_alice'): Promise<MailReadFixture> {
    const fixture = await createMailReadFixture(userId);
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
  // 1. All 10 `mail:cached:*` metadata readers & writers (envelope + legacy JSON)
  // ---------------------------------------------------------------------------

  it('writes wrapped { data, cachedAt } envelopes and reads both envelopes and legacy unboxed JSON for all 10 metadata keys', async () => {
    const { harness, reader } = await setup();

    const accounts = [makeAccount('acc_1', true)];
    const folders = [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')];
    const views = [{ id: 'vip', name: 'VIP', kind: 'builtin' }] as unknown as MailViewResource[];
    const followUpCounts = {
      overdue: 2,
      due_today: 1,
      upcoming: 3,
    } as unknown as MailFollowUpCounts;
    const snoozeCounts = { snoozed: 4 } as unknown as MailSnoozeCounts;
    const vips = {
      items: [{ id: 'vip_1', email: 'boss@example.test' }],
    } as unknown as MailVIPListResponse;
    const followUps = {
      items: [{ id: 'mfu_1', message_id: 'msg_1' }],
    } as unknown as MailFollowUpListResponse;
    const draftsView = {
      items: [{ id: 'drf_1', subject: 'Draft 1' }],
      has_more: false,
    } as unknown as MailDraftsViewPage;
    const scheduled = {
      items: [{ id: 'sch_1', subject: 'Scheduled 1' }],
      has_more: false,
    } as unknown as MailScheduledPage;
    const outbox = [{ id: 'out_1', status: 'queued' }] as unknown as MailOutboxResource[];

    // 1A. Seed all 10 keys as legacy unboxed JSON directly in `cache_values`.
    const legacySeeds: readonly {
      readonly key: string;
      readonly value: unknown;
      readonly read: () => Promise<unknown>;
    }[] = [
      { key: MAIL_CACHED_ACCOUNTS_KEY, value: accounts, read: () => reader.readAccounts() },
      { key: MAIL_CACHED_FOLDERS_KEY, value: folders, read: () => reader.readFolders() },
      { key: MAIL_CACHED_VIEWS_KEY, value: views, read: () => reader.readViews() },
      {
        key: MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
        value: followUpCounts,
        read: () => reader.readFollowUpCounts(),
      },
      {
        key: MAIL_CACHED_SNOOZE_COUNTS_KEY,
        value: snoozeCounts,
        read: () => reader.readSnoozeCounts(),
      },
      { key: MAIL_CACHED_VIPS_KEY, value: vips, read: () => reader.readVips() },
      { key: MAIL_CACHED_FOLLOW_UPS_KEY, value: followUps, read: () => reader.readFollowUps() },
      { key: MAIL_CACHED_DRAFTS_VIEW_KEY, value: draftsView, read: () => reader.readDraftsView() },
      { key: MAIL_CACHED_SCHEDULED_KEY, value: scheduled, read: () => reader.readScheduled() },
      { key: MAIL_CACHED_OUTBOX_KEY, value: outbox, read: () => reader.readOutbox() },
    ];

    for (const seed of legacySeeds) {
      await harness.cache.setValue(seed.key, seed.value, '2026-12-19T00:00:00.000Z');
      expect(await seed.read()).toEqual(seed.value);
    }

    // 1B. Overwrite all 10 keys using `stores.mail` writers -> verify wrapped `{ data, cachedAt }` envelopes.
    const now = '2026-12-20T12:00:00.000Z';
    const writeResults = await Promise.all([
      reader.writeAccounts(accounts, { now }),
      reader.writeFolders(folders, { now }),
      reader.writeViews(views, { now }),
      reader.writeFollowUpCounts(followUpCounts, { now }),
      reader.writeSnoozeCounts(snoozeCounts, { now }),
      reader.writeVips(vips, { now }),
      reader.writeFollowUps(followUps, { now }),
      reader.writeDraftsView(draftsView, { now }),
      reader.writeScheduled(scheduled, { now }),
      reader.writeOutbox(outbox, { now }),
    ]);

    for (const res of writeResults) {
      expect(res).toEqual({ ok: true, written: true, skippedStale: false, stoppedReason: null });
    }

    for (const seed of legacySeeds) {
      const raw = await harness.cache.getValue<Record<string, unknown>>(seed.key);
      expect(raw).toEqual({ data: seed.value, cachedAt: now });
      expect(await seed.read()).toEqual(seed.value);
    }

    // 1C. Corrupt / wrong-shape values return `null` cleanly.
    await harness.cache.setValue(MAIL_CACHED_ACCOUNTS_KEY, { notAnArray: true });
    await harness.cache.setValue(MAIL_CACHED_FOLLOW_UP_COUNTS_KEY, ['not-an-object']);
    await harness.cache.setValue(MAIL_CACHED_VIPS_KEY, { data: 'corrupt', cachedAt: now });
    expect(await reader.readAccounts()).toBeNull();
    expect(await reader.readFollowUpCounts()).toBeNull();
    expect(await reader.readVips()).toBeNull();
  });

  it('protects metadata writers with write-order epochs, rebuild-generation checks, and disk-full guards', async () => {
    const { harness, reader } = await setup();

    // 1. Write-order epoch: newer token commits and blocks slower older token.
    const tokenOld = harness.core.fences.captureFetchToken();
    const tokenNew = harness.core.fences.captureFetchToken();
    const olderAccounts = [makeAccount('acc_old')];
    const newerAccounts = [makeAccount('acc_new')];

    expect(await reader.writeAccounts(newerAccounts, { writeToken: tokenNew })).toEqual({
      ok: true,
      written: true,
      skippedStale: false,
      stoppedReason: null,
    });
    expect(await reader.writeAccounts(olderAccounts, { writeToken: tokenOld })).toEqual({
      ok: true,
      written: false,
      skippedStale: true,
      stoppedReason: null,
    });
    expect(await reader.readAccounts()).toEqual(newerAccounts);

    // 2. Rebuild-generation guard discards pre-rebuild metadata writes without poisoning epochs.
    const preRebuildGen = harness.core.queue.captureGeneration();
    const preRebuildToken = harness.core.fences.captureFetchToken();
    await harness.cache.rebuild();

    const staleGenRes = await reader.writeFolders([makeFolder('fld_stale', 'acc_1', 'inbox')], {
      expectedGeneration: preRebuildGen,
      writeToken: preRebuildToken,
    });
    expect(staleGenRes).toEqual({
      ok: false,
      written: false,
      skippedStale: false,
      stoppedReason: 'stale_generation',
    });
    expect(await reader.readFolders()).toBeNull();

    // 3. Stateless disk-full guard notifies `onDiskFull` without latching subsequent session writes.
    const fullError = makeSqliteFullError();
    harness.sqlite.failNextTransaction(fullError);
    const statelessFullRes = await reader.writeViews([
      { id: 'vip', name: 'VIP' } as unknown as MailViewResource,
    ]);
    expect(statelessFullRes).toMatchObject({
      ok: false,
      written: false,
      skippedStale: false,
      stoppedReason: 'disk_full',
      error: fullError,
    });
    expect(harness.diskFullErrors).toContain(fullError);

    // Next write succeeds cleanly (session not latched).
    const recoveredViews = [{ id: 'vip', name: 'VIP' } as unknown as MailViewResource];
    expect(await reader.writeViews(recoveredViews)).toEqual({
      ok: true,
      written: true,
      skippedStale: false,
      stoppedReason: null,
    });
    expect(await reader.readViews()).toEqual(recoveredViews);

    // 4. Per-run `DiskFullGuard` latches for that run and skips subsequent metadata writes.
    const guard = createDiskFullGuard();
    const perRunErr = makeSqliteFullError();
    harness.sqlite.failNextTransaction(perRunErr);
    const firstGuarded = await reader.writeOutbox([], { diskFullGuard: guard });
    expect(firstGuarded).toMatchObject({
      ok: false,
      written: false,
      stoppedReason: 'disk_full',
      error: perRunErr,
    });
    expect(guard.isDiskFull()).toBe(true);

    const secondGuarded = await reader.writeOutbox([], { diskFullGuard: guard });
    expect(secondGuarded).toMatchObject({
      ok: false,
      written: false,
      stoppedReason: 'disk_full',
    });
  });

  // ---------------------------------------------------------------------------
  // 2. EXPLAIN QUERY PLAN assertions on production SQL queries
  // ---------------------------------------------------------------------------

  it('asserts EXPLAIN QUERY PLAN uses idx_mail_cached_conv_views_lookup and idx_mail_cached_msg_views_lookup for Mail View queries', async () => {
    const { harness } = await setup();

    const explainPlan = async (
      sql: string,
      params: readonly SqliteBindValue[],
    ): Promise<string> => {
      const rows = await harness.cache.withDatabase((db) =>
        db.getAll<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, [...params]),
      );
      return rows.map((r) => r.detail).join('\n');
    };

    const convViewQuery = buildListCachedMailConversationsQuery({
      viewId: 'vip',
      limit: 50,
    });
    expect(await explainPlan(convViewQuery.sql, convViewQuery.params)).toContain(
      'idx_mail_cached_conv_views_lookup',
    );

    const convViewExcludeQuery = buildListCachedMailConversationsQuery({
      viewId: 'vip',
      excludeFolderIds: ['fld_trash', 'fld_spam'],
      limit: 50,
      listProjectionOnly: true,
    });
    expect(await explainPlan(convViewExcludeQuery.sql, convViewExcludeQuery.params)).toContain(
      'idx_mail_cached_conv_views_lookup',
    );

    const msgViewQuery = buildListCachedMailMessagesQuery({
      viewId: 'vip',
      order: 'desc',
      limit: 50,
    });
    expect(await explainPlan(msgViewQuery.sql, msgViewQuery.params)).toContain(
      'idx_mail_cached_msg_views_lookup',
    );

    const msgViewExcludeQuery = buildListCachedMailMessagesQuery({
      viewId: 'vip',
      excludeFolderIds: ['fld_trash', 'fld_spam'],
      order: 'desc',
      limit: 50,
    });
    expect(await explainPlan(msgViewExcludeQuery.sql, msgViewExcludeQuery.params)).toContain(
      'idx_mail_cached_msg_views_lookup',
    );

    const folderConvQuery = buildListCachedMailConversationsQuery({
      folderId: 'fld_inbox',
      limit: 50,
    });
    expect(await explainPlan(folderConvQuery.sql, folderConvQuery.params)).toContain(
      'idx_mail_cached_conv_folders_lookup',
    );

    const threadMsgQuery = buildListCachedMailMessagesQuery({
      threadId: 'thr_1',
      order: 'asc',
      limit: 200,
    });
    expect(await explainPlan(threadMsgQuery.sql, threadMsgQuery.params)).toContain(
      'idx_mail_cached_messages_thread',
    );
  });

  // ---------------------------------------------------------------------------
  // 3. readListPage (all 4 grouped/flat standard & Mail View plans)
  // ---------------------------------------------------------------------------

  it('reads grouped & flat standard pages with cache:<offset> cursors, pinnedFirst sorting, multi-folder OR, isFlagged, and excludeFolderIds', async () => {
    const { writer, reader } = await setup();

    const accounts = [
      makeAccount('acc_1', true),
      makeAccount('acc_2', true),
      makeAccount('acc_excluded', false),
    ];
    const folders = [
      makeFolder('fld_inbox_1', 'acc_1', 'inbox'),
      makeFolder('fld_inbox_2', 'acc_2', 'inbox'),
      makeFolder('fld_inbox_excl', 'acc_excluded', 'inbox'),
      makeFolder('fld_archive_1', 'acc_1', 'archive'),
      makeFolder('fld_trash_1', 'acc_1', 'trash'),
      makeFolder('fld_spam_1', 'acc_1', 'spam'),
    ];

    // Seed conversations across folders, pinned, flagged, multi-folder, and excluded trash/spam.
    await writer.upsertConversations([
      {
        threadId: 'thr_1',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox_1',
        folderIds: ['fld_inbox_1'],
        latestAt: '2026-12-20T10:00:00.000Z',
        isRead: false,
        isFlagged: false,
        summary: makeConvSummary('thr_1', 'acc_1', '2026-12-20T10:00:00.000Z'),
      },
      {
        threadId: 'thr_2_pinned',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox_1',
        folderIds: ['fld_inbox_1'],
        latestAt: '2026-12-19T10:00:00.000Z',
        isRead: true,
        isFlagged: true,
        summary: makeConvSummary('thr_2_pinned', 'acc_1', '2026-12-19T10:00:00.000Z', {
          is_pinned: true,
          is_flagged: true,
          is_read: true,
        }),
      },
      {
        threadId: 'thr_3_acc2',
        accountId: 'acc_2',
        primaryFolderId: 'fld_inbox_2',
        folderIds: ['fld_inbox_2'],
        latestAt: '2026-12-20T11:00:00.000Z',
        isRead: false,
        isFlagged: true,
        summary: makeConvSummary('thr_3_acc2', 'acc_2', '2026-12-20T11:00:00.000Z', {
          is_flagged: true,
        }),
      },
      {
        threadId: 'thr_excluded_acc',
        accountId: 'acc_excluded',
        primaryFolderId: 'fld_inbox_excl',
        folderIds: ['fld_inbox_excl'],
        latestAt: '2026-12-20T12:00:00.000Z',
        summary: makeConvSummary('thr_excluded_acc', 'acc_excluded', '2026-12-20T12:00:00.000Z'),
      },
      {
        threadId: 'thr_trash_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_trash_1',
        folderIds: ['fld_trash_1'],
        latestAt: '2026-12-20T09:00:00.000Z',
        isFlagged: true,
        summary: makeConvSummary('thr_trash_only', 'acc_1', '2026-12-20T09:00:00.000Z', {
          is_flagged: true,
        }),
      },
      {
        // Multi-folder thread whose primary folder is Trash but also has an Archive copy:
        // must survive `excludeFolderIds: ['fld_trash_1', 'fld_spam_1']`.
        threadId: 'thr_multi_trash_archive',
        accountId: 'acc_1',
        primaryFolderId: 'fld_trash_1',
        folderIds: ['fld_trash_1', 'fld_archive_1'],
        latestAt: '2026-12-18T10:00:00.000Z',
        isFlagged: true,
        summary: makeConvSummary('thr_multi_trash_archive', 'acc_1', '2026-12-18T10:00:00.000Z', {
          is_flagged: true,
        }),
      },
    ]);

    // 3A. Grouped All Inboxes: multi-folder OR (acc_1 + acc_2, excluding acc_excluded), pinnedFirst on default sort.
    const allInboxesDefault = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      sort: 'default',
      accounts,
      folders,
    });
    expect(allInboxesDefault.items.map((i) => i.id)).toEqual([
      'thr_2_pinned',
      'thr_3_acc2',
      'thr_1',
    ]);
    expect(allInboxesDefault.hasMore).toBe(false);
    expect(allInboxesDefault.nextCursor).toBeNull();

    // `sort: 'newest'` disables pinnedFirst sorting.
    const allInboxesNewest = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      sort: 'newest',
      accounts,
      folders,
    });
    expect(allInboxesNewest.items.map((i) => i.id)).toEqual([
      'thr_3_acc2',
      'thr_1',
      'thr_2_pinned',
    ]);

    // 3B. `cache:<offset>` pagination & live server cursor fallback via `loadedItemCount`.
    const page1 = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      sort: 'newest',
      limit: 2,
      accounts,
      folders,
    });
    expect(page1.items.map((i) => i.id)).toEqual(['thr_3_acc2', 'thr_1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(`${CACHE_MAIL_CURSOR_PREFIX}2`);

    const page2 = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      sort: 'newest',
      cursor: page1.nextCursor ?? undefined,
      limit: 2,
      accounts,
      folders,
    });
    expect(page2.items.map((i) => i.id)).toEqual(['thr_2_pinned']);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    // Transitioning offline with a non-`cache:` server cursor uses `loadedItemCount`.
    const offlineAfterServerCursor = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      sort: 'newest',
      cursor: 'srv_opaque_token_xyz',
      loadedItemCount: 2,
      limit: 2,
      accounts,
      folders,
    });
    expect(offlineAfterServerCursor.items.map((i) => i.id)).toEqual(['thr_2_pinned']);

    // 3C. Unified Flagged: `isFlagged: true` + excludes Trash-only while keeping multi-folder Trash+Archive.
    const flagged = await reader.readListPage({
      selection: { kind: 'unified', id: 'flagged' },
      grouping: true,
      accounts,
      folders,
    });
    expect(flagged.items.map((i) => i.id)).toEqual([
      'thr_3_acc2',
      'thr_2_pinned',
      'thr_multi_trash_archive',
    ]);

    // 3D. Unified views return empty before folders have loaded.
    const beforeFoldersLoaded = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_inboxes' },
      grouping: true,
      accounts,
      folders: [],
    });
    expect(beforeFoldersLoaded).toEqual({
      items: [],
      nextCursor: null,
      hasMore: false,
      totalCount: 0,
    });

    // 3E. Flat mode folder list with `pinnedFirst` for Inbox and pagination.
    await writer.upsertMessages([
      {
        messageId: 'msg_a',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox_1',
        dateIso: '2026-12-20T10:00:00.000Z',
        summary: makeMessageSummary(
          'msg_a',
          'thr_1',
          'acc_1',
          'fld_inbox_1',
          '2026-12-20T10:00:00.000Z',
        ),
      },
      {
        messageId: 'msg_b_pinned',
        threadId: 'thr_2_pinned',
        accountId: 'acc_1',
        folderId: 'fld_inbox_1',
        dateIso: '2026-12-19T10:00:00.000Z',
        summary: makeMessageSummary(
          'msg_b_pinned',
          'thr_2_pinned',
          'acc_1',
          'fld_inbox_1',
          '2026-12-19T10:00:00.000Z',
          { is_pinned: true },
        ),
      },
    ]);

    const flatInboxDefault = await reader.readListPage({
      selection: { kind: 'folder', id: 'fld_inbox_1' },
      grouping: false,
      sort: 'default',
      folders,
    });
    expect(flatInboxDefault.items.map((i) => i.id)).toEqual(['msg_b_pinned', 'msg_a']);
    expect(flatInboxDefault.items[0]?.mode).toBe('flat');

    const flatInboxNewest = await reader.readListPage({
      selection: { kind: 'folder', id: 'fld_inbox_1' },
      grouping: false,
      sort: 'newest',
      folders,
    });
    expect(flatInboxNewest.items.map((i) => i.id)).toEqual(['msg_a', 'msg_b_pinned']);

    // 3F. Flat mode Unified Flagged: `isFlagged: true` excludes unflagged Inbox messages
    // and `excludeFolderIds` excludes flagged Trash/Spam messages.
    await writer.upsertMessages([
      {
        messageId: 'msg_c_flagged',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_archive_1',
        dateIso: '2026-12-20T12:00:00.000Z',
        isFlagged: true,
        summary: makeMessageSummary(
          'msg_c_flagged',
          'thr_1',
          'acc_1',
          'fld_archive_1',
          '2026-12-20T12:00:00.000Z',
          { is_flagged: true },
        ),
      },
      {
        messageId: 'msg_d_trashed_flagged',
        threadId: 'thr_trash_only',
        accountId: 'acc_1',
        folderId: 'fld_trash_1',
        dateIso: '2026-12-20T13:00:00.000Z',
        isFlagged: true,
        summary: makeMessageSummary(
          'msg_d_trashed_flagged',
          'thr_trash_only',
          'acc_1',
          'fld_trash_1',
          '2026-12-20T13:00:00.000Z',
          { is_flagged: true },
        ),
      },
    ]);

    const flatFlagged = await reader.readListPage({
      selection: { kind: 'unified', id: 'flagged' },
      grouping: false,
      accounts,
      folders,
    });
    expect(flatFlagged.items.map((i) => i.id)).toEqual(['msg_c_flagged']);
    expect(flatFlagged.items[0]?.mode).toBe('flat');
  });

  it('reads grouped & flat Mail View pages, preserves folderless view rows under excludeFolderIds, and works before folders load', async () => {
    const { writer, reader } = await setup();

    const folders = [
      makeFolder('fld_inbox', 'acc_1', 'inbox'),
      makeFolder('fld_trash', 'acc_1', 'trash'),
      makeFolder('fld_spam', 'acc_1', 'spam'),
    ];

    await writer.upsertConversations([
      {
        // Folderless Mail View row (`primary_folder_id = ''`, `folder_ids = []`):
        // MUST be preserved under `excludeFolderIds: ['fld_trash', 'fld_spam']`.
        threadId: 'thr_vip_folderless',
        accountId: 'acc_1',
        viewIds: ['vip'],
        latestAt: '2026-12-20T12:00:00.000Z',
        summary: makeConvSummary('thr_vip_folderless', 'acc_1', '2026-12-20T12:00:00.000Z'),
      },
      {
        threadId: 'thr_vip_inbox',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        viewIds: ['vip'],
        latestAt: '2026-12-20T11:00:00.000Z',
        summary: makeConvSummary('thr_vip_inbox', 'acc_1', '2026-12-20T11:00:00.000Z'),
      },
      {
        // Only in Trash -> excluded when `folders` includes Trash.
        threadId: 'thr_vip_trash_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_trash',
        folderIds: ['fld_trash'],
        viewIds: ['vip'],
        latestAt: '2026-12-20T13:00:00.000Z',
        summary: makeConvSummary('thr_vip_trash_only', 'acc_1', '2026-12-20T13:00:00.000Z'),
      },
      {
        // Multi-folder Trash + Inbox -> preserved.
        threadId: 'thr_vip_trash_and_inbox',
        accountId: 'acc_1',
        primaryFolderId: 'fld_trash',
        folderIds: ['fld_trash', 'fld_inbox'],
        viewIds: ['vip'],
        latestAt: '2026-12-20T10:00:00.000Z',
        summary: makeConvSummary('thr_vip_trash_and_inbox', 'acc_1', '2026-12-20T10:00:00.000Z'),
      },
      {
        // M2 edge case 1: empty `primary_folder_id = ''` with ONLY a Trash link -> MUST be excluded!
        threadId: 'thr_vip_empty_primary_trash_link',
        accountId: 'acc_1',
        primaryFolderId: '',
        folderIds: ['fld_trash'],
        viewIds: ['vip'],
        latestAt: '2026-12-20T14:00:00.000Z',
        summary: makeConvSummary(
          'thr_vip_empty_primary_trash_link',
          'acc_1',
          '2026-12-20T14:00:00.000Z',
        ),
      },
      {
        // M2 edge case 2: outdated `primary_folder_id = 'fld_inbox'` later replaced by `folderIds: ['fld_trash']`.
        threadId: 'thr_vip_stale_inbox_primary_trash_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        viewIds: ['vip'],
        latestAt: '2026-12-20T15:00:00.000Z',
        summary: makeConvSummary(
          'thr_vip_stale_inbox_primary_trash_only',
          'acc_1',
          '2026-12-20T15:00:00.000Z',
        ),
      },
    ]);

    // Replace links with Trash-only without sending `primaryFolderId` (leaving `primary_folder_id = 'fld_inbox'`).
    await writer.upsertConversations([
      {
        threadId: 'thr_vip_stale_inbox_primary_trash_only',
        accountId: 'acc_1',
        folderIds: ['fld_trash'],
        mergeFolderIds: false,
        viewIds: ['vip'],
      },
    ]);

    const groupedVip = await reader.readListPage({
      selection: { kind: 'mail_view', id: 'vip' },
      grouping: true,
      folders,
    });
    expect(groupedVip.items.map((i) => i.id)).toEqual([
      'thr_vip_folderless',
      'thr_vip_inbox',
      'thr_vip_trash_and_inbox',
    ]);

    // All Mail (`excludeFolderIds: ['fld_trash', 'fld_spam']`) also excludes both M2 leak shapes.
    const allMail = await reader.readListPage({
      selection: { kind: 'unified', id: 'all_mail' },
      grouping: true,
      folders,
    });
    expect(allMail.items.map((i) => i.id)).toEqual([
      'thr_vip_folderless',
      'thr_vip_inbox',
      'thr_vip_trash_and_inbox',
    ]);

    // L4: `excludeFolderIds` combined with `folderId` / `folderIds` filters out excluded folders cleanly.
    const singleFolderExcluded = await reader.listCachedConversations({
      folderId: 'fld_trash',
      excludeFolderIds: ['fld_trash'],
    });
    expect(singleFolderExcluded).toEqual([]);

    const multiFolderWithExclude = await reader.listCachedConversations({
      folderIds: ['fld_inbox', 'fld_trash'],
      excludeFolderIds: ['fld_trash'],
    });
    expect(multiFolderWithExclude.map((c) => c.threadId)).toEqual([
      'thr_vip_inbox',
      'thr_vip_trash_and_inbox',
    ]);

    // Mail View still renders even when `folders` have not loaded yet.
    const groupedVipNoFolders = await reader.readListPage({
      selection: { kind: 'mail_view', id: 'vip' },
      grouping: true,
    });
    expect(groupedVipNoFolders.items.map((i) => i.id)).toEqual([
      'thr_vip_stale_inbox_primary_trash_only',
      'thr_vip_empty_primary_trash_link',
      'thr_vip_trash_only',
      'thr_vip_folderless',
      'thr_vip_inbox',
      'thr_vip_trash_and_inbox',
    ]);

    // Flat Mail View messages with excludeFolderIds.
    await writer.upsertMessages([
      {
        messageId: 'msg_vip_inbox',
        threadId: 'thr_vip_inbox',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T11:00:00.000Z',
        viewIds: ['vip'],
        summary: makeMessageSummary(
          'msg_vip_inbox',
          'thr_vip_inbox',
          'acc_1',
          'fld_inbox',
          '2026-12-20T11:00:00.000Z',
        ),
      },
      {
        messageId: 'msg_vip_spam',
        threadId: 'thr_vip_spam',
        accountId: 'acc_1',
        folderId: 'fld_spam',
        dateIso: '2026-12-20T12:00:00.000Z',
        viewIds: ['vip'],
        summary: makeMessageSummary(
          'msg_vip_spam',
          'thr_vip_spam',
          'acc_1',
          'fld_spam',
          '2026-12-20T12:00:00.000Z',
        ),
      },
    ]);

    const flatVip = await reader.readListPage({
      selection: { kind: 'mail_view', id: 'vip' },
      grouping: false,
      folders,
    });
    expect(flatVip.items.map((i) => i.id)).toEqual(['msg_vip_inbox']);
  });

  // ---------------------------------------------------------------------------
  // 4. readConversation (direct detail + message-synthesis fallback),
  //    readMessageDetail, and readMessagesByThread
  // ---------------------------------------------------------------------------

  it('reads cached conversation detail directly and synthesizes conversation fallback from mail_cached_messages', async () => {
    const { writer, reader } = await setup();

    // 4A. Direct cached `detail_json` is returned verbatim.
    const fullDetail = {
      id: 'thr_full',
      account_id: 'acc_1',
      subject: 'Full thread subject',
      drafts: [],
      messages: [
        {
          id: 'msg_full_1',
          thread_id: 'thr_full',
          account_id: 'acc_1',
          folder_id: 'fld_inbox',
          etag: 'e1',
          uid: 1,
          subject: 'Full thread subject',
          snippet: 'Hello full',
          received_at: '2026-12-20T10:00:00.000Z',
          sort_at: '2026-12-20T10:00:00.000Z',
          size_bytes: 500,
          is_read: true,
          is_flagged: false,
          is_pinned: false,
          is_answered: false,
          is_draft: false,
          is_sent: false,
          has_attachments: false,
          has_html: true,
          copy_ids: ['msg_full_1'],
        },
      ],
    } as unknown as MailConversation;

    await writer.upsertConversations([
      {
        threadId: 'thr_full',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        subject: 'Full thread subject',
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: fullDetail,
      },
    ]);
    expect(await reader.readConversation('thr_full')).toEqual(fullDetail);

    // 4B. Summary-only conversation + cached messages -> synthesizes MailConversation.
    await writer.upsertConversations([
      {
        threadId: 'thr_synth',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        subject: 'Synthesized subject',
        latestAt: '2026-12-20T11:00:00.000Z',
        summary: makeConvSummary('thr_synth', 'acc_1', '2026-12-20T11:00:00.000Z', {
          subject: 'Synthesized subject',
        }),
      },
    ]);

    const detailMsg2 = makeMessageDetail(
      'msg_s2',
      'thr_synth',
      'acc_1',
      'fld_inbox',
      '2026-12-20T11:00:00.000Z',
      { is_flagged: true, has_attachments: true },
    );

    await writer.upsertMessages([
      {
        messageId: 'msg_s1',
        threadId: 'thr_synth',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T09:00:00.000Z',
        isRead: true,
        summary: makeMessageSummary(
          'msg_s1',
          'thr_synth',
          'acc_1',
          'fld_inbox',
          '2026-12-20T09:00:00.000Z',
          { is_read: true, snippet: 'First message' },
        ),
        safeHtml: makeSafeHtml('msg_s1'),
      },
      {
        messageId: 'msg_s2',
        threadId: 'thr_synth',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T11:00:00.000Z',
        isRead: true,
        isFlagged: true,
        detail: detailMsg2,
      },
    ]);

    const synthesized = await reader.readConversation('thr_synth');
    expect(synthesized).not.toBeNull();
    expect(synthesized?.id).toBe('thr_synth');
    expect(synthesized?.account_id).toBe('acc_1');
    expect(synthesized?.subject).toBe('Synthesized subject');
    expect(synthesized?.drafts).toEqual([]);
    // Messages are synthesized newest-first (`order: 'desc'`).
    expect(synthesized?.messages?.map((m: MailConversationMessage) => m.id)).toEqual([
      'msg_s2',
      'msg_s1',
    ]);
    expect(synthesized?.messages?.[0]).toMatchObject({
      id: 'msg_s2',
      is_flagged: true,
      has_attachments: true,
      has_html: true,
      uid: 42,
      copy_ids: ['msg_s2'],
    });
    expect(synthesized?.messages?.[1]).toMatchObject({
      id: 'msg_s1',
      has_html: true, // Derived from cached `safeHtml` when `base.has_html` is omitted.
      snippet: 'First message',
    });

    // 4C. Pure message-only thread (no row in `mail_cached_conversations`) also synthesizes.
    await writer.upsertMessages([
      {
        messageId: 'msg_orphan_thread',
        threadId: 'thr_messages_only',
        accountId: 'acc_2',
        folderId: 'fld_inbox_2',
        dateIso: '2026-12-20T12:00:00.000Z',
        summary: makeMessageSummary(
          'msg_orphan_thread',
          'thr_messages_only',
          'acc_2',
          'fld_inbox_2',
          '2026-12-20T12:00:00.000Z',
          { subject: 'From flat list' },
        ),
      },
    ]);
    const pureSynth = await reader.readConversation('thr_messages_only');
    expect(pureSynth?.account_id).toBe('acc_2');
    expect(pureSynth?.subject).toBe('From flat list');
    expect(pureSynth?.messages?.map((m) => m.id)).toEqual(['msg_orphan_thread']);

    // 4D. Summary-only conversation with zero cached messages returns `null`.
    await writer.upsertConversations([
      {
        threadId: 'thr_summary_empty',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAt: '2026-12-20T08:00:00.000Z',
        summary: makeConvSummary('thr_summary_empty', 'acc_1', '2026-12-20T08:00:00.000Z'),
      },
    ]);
    expect(await reader.readConversation('thr_summary_empty')).toBeNull();
    expect(await reader.readConversation('   ')).toBeNull();

    // 4E. `readMessageDetail` and `readMessagesByThread`.
    expect(await reader.readMessageDetail('msg_s2')).toEqual(detailMsg2);
    expect(await reader.readMessageDetail('msg_s1')).toBeNull(); // summary-only, no detail
    expect(await reader.readMessageDetail('')).toBeNull();

    const byThreadAsc = await reader.readMessagesByThread('thr_synth');
    expect(byThreadAsc.map((m) => m.messageId)).toEqual(['msg_s1', 'msg_s2']);

    const byThreadDesc = await reader.readMessagesByThread('thr_synth', { order: 'desc' });
    expect(byThreadDesc.map((m) => m.messageId)).toEqual(['msg_s2', 'msg_s1']);
    expect(await reader.readMessagesByThread('  ')).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 5. readSafeHtml (indexed primary + exact-key legacy fallback + ADR-0034)
  // ---------------------------------------------------------------------------

  it('reads safe HTML from indexed mail_cached_messages first, then exact legacy mail:html:<userId|default>:<messageId> fallback with ADR-0034 re-validation', async () => {
    const { harness, writer, reader } = await setup('usr_alice');

    // 5A. Indexed primary wins over legacy `cache_values` key.
    const indexedDoc = makeSafeHtml('msg_both', '<p>Indexed primary HTML</p>');
    const legacyDoc = makeSafeHtml('msg_both', '<p>Stale legacy HTML</p>');
    await writer.upsertMessages([
      {
        messageId: 'msg_both',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
        safeHtml: indexedDoc,
      },
    ]);
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_both'), legacyDoc);
    expect(await reader.readSafeHtml('msg_both')).toEqual(indexedDoc);

    // 5B. Falls back to user-scoped legacy key first, then `'default'` legacy key.
    const userLegacyDoc = makeSafeHtml('msg_legacy_user', '<p>User legacy HTML</p>');
    const defaultLegacyDoc = makeSafeHtml('msg_legacy_user', '<p>Default legacy HTML</p>');
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_legacy_user'), userLegacyDoc);
    await harness.cache.setValue(mailHtmlCacheKey('default', 'msg_legacy_user'), defaultLegacyDoc);
    expect(await reader.readSafeHtml('msg_legacy_user')).toEqual(userLegacyDoc);

    const onlyDefaultDoc = makeSafeHtml('msg_legacy_default', '<p>Default only HTML</p>');
    await harness.cache.setValue(mailHtmlCacheKey('default', 'msg_legacy_default'), onlyDefaultDoc);
    expect(await reader.readSafeHtml('msg_legacy_default')).toEqual(onlyDefaultDoc);

    // Also supports envelope-wrapped legacy `cache_values` entries.
    const wrappedLegacyDoc = makeSafeHtml('msg_legacy_wrapped', '<p>Wrapped legacy</p>');
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_legacy_wrapped'), {
      data: wrappedLegacyDoc,
      cachedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(await reader.readSafeHtml('msg_legacy_wrapped')).toEqual(wrappedLegacyDoc);

    // 5C. ADR-0034 re-validation rejects unsafe or mismatched HTML on BOTH indexed and legacy rows.
    const unsafeIndexedCases: readonly { readonly id: string; readonly raw: unknown }[] = [
      {
        id: 'msg_unsafe_remote',
        raw: {
          messageId: 'msg_unsafe_remote',
          html: '<p>Remote</p>',
          remoteImagesLoaded: true,
          securityPolicy: { mode: 'blocked' },
        },
      },
      {
        id: 'msg_unsafe_proxy_url',
        raw: {
          messageId: 'msg_unsafe_proxy_url',
          html: '<img src="/api/v1/mail/remote-image?sig=secret" />',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        },
      },
      {
        id: 'msg_unsafe_mode',
        raw: {
          messageId: 'msg_unsafe_mode',
          html: '<p>Proxy</p>',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'proxy' },
        },
      },
      {
        id: 'msg_unsafe_mismatch',
        raw: makeSafeHtml('msg_different_id'),
      },
    ];

    for (const c of unsafeIndexedCases) {
      // Inject directly into SQLite (bypassing writer guard) to verify read-time ADR-0034 defense.
      await harness.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO mail_cached_messages (
            message_id, thread_id, account_id, folder_id, date_iso, date_ms,
            is_read, is_flagged, safe_html_json, cached_at
          ) VALUES (?, 'thr_unsafe', 'acc_1', 'fld_inbox', '', 0, 0, 0, ?, '2026-12-20T00:00:00.000Z')`,
          [c.id, JSON.stringify(c.raw)],
        );
      });
      await harness.cache.setValue(mailHtmlCacheKey('usr_alice', c.id), c.raw);
      expect(await reader.readSafeHtml(c.id)).toBeNull();
    }

    // Corrupt indexed `safe_html_json` falls back cleanly to a valid legacy copy.
    const validFallback = makeSafeHtml('msg_corrupt_indexed', '<p>Valid legacy fallback</p>');
    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO mail_cached_messages (
          message_id, thread_id, account_id, folder_id, date_iso, date_ms,
          is_read, is_flagged, safe_html_json, cached_at
        ) VALUES ('msg_corrupt_indexed', 'thr_1', 'acc_1', 'fld_inbox', '', 0, 0, 0, ?, '2026-12-20T00:00:00.000Z')`,
        [
          JSON.stringify({
            messageId: 'msg_corrupt_indexed',
            html: '<p>bad</p>',
            remoteImagesLoaded: true,
          }),
        ],
      );
    });
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_corrupt_indexed'),
      validFallback,
    );
    expect(await reader.readSafeHtml('msg_corrupt_indexed')).toEqual(validFallback);

    expect(await reader.readSafeHtml('')).toBeNull();
    expect(await reader.readSafeHtml('msg_missing')).toBeNull();
  });

  it('uses lightweight list projections in readListPage (L5) while preserving detail fallback when summary is null', async () => {
    const { writer, reader } = await setup();

    const folders = [makeFolder('fld_inbox', 'acc_1', 'inbox')];
    const convQuery = buildListCachedMailConversationsQuery({
      folderIds: ['fld_inbox', 'fld_other'],
      listProjectionOnly: true,
    });
    expect(convQuery.sql).not.toContain('SELECT DISTINCT');
    expect(convQuery.sql).toContain(
      'CASE WHEN c.summary_json IS NULL THEN c.detail_json ELSE NULL END',
    );

    const msgQuery = buildListCachedMailMessagesQuery({
      folderId: 'fld_inbox',
      listProjectionOnly: true,
    });
    expect(msgQuery.sql).toContain('NULL AS safe_html_json');

    // Detail-only conversation (no summary) and detail-only message (no summary) still normalize properly in `readListPage`.
    await writer.upsertConversations([
      {
        threadId: 'thr_detail_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        subject: 'Detail only thread',
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: {
          id: 'thr_detail_only',
          account_id: 'acc_1',
          subject: 'Detail only thread',
          drafts: [],
          messages: [
            {
              id: 'msg_detail_only',
              thread_id: 'thr_detail_only',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Detail only thread',
              snippet: 'From detail fallback',
              received_at: '2026-12-20T10:00:00.000Z',
              sort_at: '2026-12-20T10:00:00.000Z',
              is_read: false,
              is_flagged: false,
              is_pinned: true,
              has_attachments: false,
            },
          ],
        },
      },
    ]);

    await writer.upsertMessages([
      {
        messageId: 'msg_detail_only',
        threadId: 'thr_detail_only',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
        detail: makeMessageDetail(
          'msg_detail_only',
          'thr_detail_only',
          'acc_1',
          'fld_inbox',
          '2026-12-20T10:00:00.000Z',
          { snippet: 'Message detail fallback' },
        ),
        safeHtml: makeSafeHtml('msg_detail_only'),
      },
    ]);

    const grouped = await reader.readListPage({
      selection: { kind: 'folder', id: 'fld_inbox' },
      grouping: true,
      folders,
    });
    expect(grouped.items[0]).toMatchObject({
      id: 'thr_detail_only',
      snippet: 'From detail fallback',
      isPinned: true,
    });

    const flat = await reader.readListPage({
      selection: { kind: 'folder', id: 'fld_inbox' },
      grouping: false,
      folders,
    });
    expect(flat.items[0]).toMatchObject({
      id: 'msg_detail_only',
      snippet: 'Message detail fallback',
    });
  });
});
