/** @jest-environment node */
import {
  MAIL_CACHED_ACCOUNTS_KEY,
  mailHtmlCacheKey,
  type CachedSafeMailHtmlDocument,
} from '../../mail/domain';
import { createDiskFullGuard } from '../../storage/disk-full';
import { createStoreCoreTestContext, type StoreCoreTestContext } from '../core/test-harness';
import {
  buildLegacyMailHtmlKeys,
  buildLegacyMailHtmlKeysForMessages,
  createMailSqliteWriter,
  type MailSqliteWriter,
} from './mail-sqlite';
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

interface MailTestFixture {
  readonly harness: StoreCoreTestContext;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writer: MailSqliteWriter;
}

async function createMailFixture(userId = 'usr_alice'): Promise<MailTestFixture> {
  const harness = await createStoreCoreTestContext({
    scope: { userId },
  });
  const writeEpoch = createMailWriteEpochTracker();
  const writer = createMailSqliteWriter({
    core: harness.core,
    userId,
    writeEpoch,
  });
  return { harness, writeEpoch, writer };
}

describe('stores.mail SQLite write/reconcile/evict/prune & exact-key ADR-0034 safe-HTML lifecycle (#1782)', () => {
  const activeHarnesses: StoreCoreTestContext[] = [];

  async function setup(userId = 'usr_alice'): Promise<MailTestFixture> {
    const fixture = await createMailFixture(userId);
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
  // 1. ADR-0034 Safe-HTML Guard & Exact-Key Legacy Lifecycle
  // ---------------------------------------------------------------------------

  it('enforces ADR-0034 safe-HTML guard unconditionally across saveSafeHtml and upsertMessages', async () => {
    const { harness, writer } = await setup('usr_alice');

    const validDoc = makeSafeHtml('msg_1', '<p>Clean offline HTML</p>');
    await writer.upsertMessages([
      {
        messageId: 'msg_1',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
        safeHtml: validDoc,
      },
      {
        messageId: 'msg_2',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
    ]);

    const unsafeCases: readonly { readonly name: string; readonly doc: unknown }[] = [
      {
        name: 'load_remote=true',
        doc: {
          messageId: 'msg_2',
          html: '<p>Remote</p>',
          remoteImagesLoaded: true,
          securityPolicy: { mode: 'blocked' },
        },
      },
      {
        name: 'proxy securityPolicy mode',
        doc: {
          messageId: 'msg_2',
          html: '<p>Proxy mode</p>',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'proxy' },
        },
      },
      {
        name: 'direct securityPolicy mode',
        doc: {
          messageId: 'msg_2',
          html: '<p>Direct mode</p>',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'direct' },
        },
      },
      {
        name: 'forged /api/v1/mail/remote-image URL',
        doc: {
          messageId: 'msg_2',
          html: '<img src="/api/v1/mail/remote-image?u=123&sig=abc" />',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        },
      },
      {
        name: 'forged /api/v1/mail/image-proxy URL',
        doc: {
          messageId: 'msg_2',
          html: '<img src="https://outpost.example.test/api/v1/mail/image-proxy?sig=expiring" />',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        },
      },
    ];

    for (const testCase of unsafeCases) {
      const saveRes = await writer.saveSafeHtml('msg_2', testCase.doc);
      expect(saveRes).toMatchObject({
        ok: true,
        saved: false,
        rejectedReason: 'invalid_document',
      });
    }

    // Explicit `loadRemoteRequested: true` rejects even a blocked-shaped doc.
    expect(
      await writer.saveSafeHtml('msg_2', makeSafeHtml('msg_2'), { loadRemoteRequested: true }),
    ).toMatchObject({
      ok: true,
      saved: false,
      rejectedReason: 'load_remote_requested',
    });

    // Mismatched `doc.messageId` is rejected.
    expect(await writer.saveSafeHtml('msg_2', makeSafeHtml('msg_other'))).toMatchObject({
      ok: true,
      saved: false,
      rejectedReason: 'message_id_mismatch',
    });

    // Unsafe or mismatched `safeHtml` passed to `upsertMessages` is dropped WITHOUT
    // overwriting existing valid `safe_html_json`.
    await writer.upsertMessages([
      {
        messageId: 'msg_1',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        safeHtml: {
          messageId: 'msg_1',
          html: '<img src="/api/v1/mail/remote-image?sig=forged" />',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        } as unknown as CachedSafeMailHtmlDocument,
      },
      {
        messageId: 'msg_1',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        safeHtml: makeSafeHtml('msg_wrong'),
      },
      {
        messageId: 'msg_2',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        safeHtml: {
          messageId: 'msg_2',
          html: '<p>Remote</p>',
          remoteImagesLoaded: true,
          securityPolicy: { mode: 'proxy' },
        } as unknown as CachedSafeMailHtmlDocument,
      },
    ]);

    const rows = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string; readonly safe_html_json: string | null }>(
        'SELECT message_id, safe_html_json FROM mail_cached_messages ORDER BY message_id ASC',
      ),
    );
    expect(rows).toEqual([
      { message_id: 'msg_1', safe_html_json: JSON.stringify(validDoc) },
      { message_id: 'msg_2', safe_html_json: null },
    ]);
  });

  it('derives deduplicated exact legacy keys, migrates legacy HTML on upsertMessages, and clears both indexed & legacy keys on safeHtml: null', async () => {
    expect(buildLegacyMailHtmlKeys('usr_alice', 'msg_1')).toEqual([
      'mail:html:usr_alice:msg_1',
      'mail:html:default:msg_1',
    ]);
    expect(buildLegacyMailHtmlKeys('default', 'msg_1')).toEqual(['mail:html:default:msg_1']);
    expect(buildLegacyMailHtmlKeys('', 'msg_1')).toEqual(['mail:html:default:msg_1']);
    expect(buildLegacyMailHtmlKeysForMessages('default', ['msg_1', 'msg_1', 'msg_2'])).toEqual([
      'mail:html:default:msg_1',
      'mail:html:default:msg_2',
    ]);

    const { harness, writer } = await setup('usr_alice');

    // 1. saveSafeHtml before indexed row exists -> writes exact legacy key `mail:html:usr_alice:msg_1`.
    // Also seed a stale `'default'` key to verify it is cleaned atomically.
    const defaultDoc1 = makeSafeHtml('msg_1', '<p>Stale default copy</p>');
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_1'),
      defaultDoc1,
      '2026-12-19T00:00:00.000Z',
    );
    const userDoc1 = makeSafeHtml('msg_1', '<p>User-scoped offline copy</p>');
    const legacySave = await writer.saveSafeHtml('msg_1', userDoc1, {
      now: '2026-12-20T00:00:00.000Z',
    });
    expect(legacySave).toMatchObject({ ok: true, saved: true, location: 'legacy' });
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_1'))).toEqual(userDoc1);
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_1'))).toBeNull();

    // 2. Also seed a `'default'`-only legacy copy for `msg_2` AND an unsafe legacy copy for `msg_3`.
    const defaultDoc2 = makeSafeHtml('msg_2', '<p>Legacy default copy</p>');
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_2'),
      defaultDoc2,
      '2026-12-20T00:00:00.000Z',
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_3'),
      {
        messageId: 'msg_3',
        html: '<img src="/api/v1/mail/image-proxy?sig=bad" />',
        remoteImagesLoaded: false,
        securityPolicy: { mode: 'blocked' },
      },
      '2026-12-20T00:00:00.000Z',
    );

    // 3. `upsertMessages` with `safeHtml === undefined` auto-migrates valid legacy copies
    // into `mail_cached_messages.safe_html_json` and removes legacy keys atomically.
    const upsertRes = await writer.upsertMessages([
      {
        messageId: 'msg_1',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
      {
        messageId: 'msg_2',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:01:00.000Z',
      },
      {
        messageId: 'msg_3',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: '2026-12-20T10:02:00.000Z',
      },
    ]);
    expect(upsertRes.ok).toBe(true);
    expect(upsertRes.migratedLegacyHtmlCount).toBe(2);

    const migratedRows = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string; readonly safe_html_json: string | null }>(
        'SELECT message_id, safe_html_json FROM mail_cached_messages ORDER BY message_id ASC',
      ),
    );
    expect(migratedRows).toEqual([
      { message_id: 'msg_1', safe_html_json: JSON.stringify(userDoc1) },
      { message_id: 'msg_2', safe_html_json: JSON.stringify(defaultDoc2) },
      { message_id: 'msg_3', safe_html_json: null },
    ]);
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_1'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_2'))).toBeNull();

    // 4. `saveSafeHtml` on an existing indexed row updates `safe_html_json` and cleans legacy keys.
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_1'), userDoc1);
    await harness.cache.setValue(mailHtmlCacheKey('default', 'msg_1'), defaultDoc1);
    const updatedDoc1 = makeSafeHtml('msg_1', '<p>Fresh indexed HTML</p>');
    const indexedSave = await writer.saveSafeHtml('msg_1', updatedDoc1);
    expect(indexedSave).toMatchObject({ ok: true, saved: true, location: 'indexed' });
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_1'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_1'))).toBeNull();

    // 5. Explicit `safeHtml: null` clears BOTH `safe_html_json` and both legacy keys in one tx.
    await harness.cache.setValue(mailHtmlCacheKey('usr_alice', 'msg_1'), updatedDoc1);
    await harness.cache.setValue(mailHtmlCacheKey('default', 'msg_1'), defaultDoc1);
    const clearRes = await writer.upsertMessages([
      {
        messageId: 'msg_1',
        threadId: 'thr_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        safeHtml: null,
      },
    ]);
    expect(clearRes.ok).toBe(true);
    expect(clearRes.clearedLegacyHtmlCount).toBe(2);
    const clearedRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly safe_html_json: string | null }>(
        'SELECT safe_html_json FROM mail_cached_messages WHERE message_id = ?',
        ['msg_1'],
      ),
    );
    expect(clearedRow?.safe_html_json).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_1'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_1'))).toBeNull();
  });

  it('cleans orphaned legacy mail:html:* keys across all delete/eviction paths even with zero mail_cached_messages rows', async () => {
    const { harness, writer } = await setup('usr_alice');

    // Seed legacy keys without any `mail_cached_messages` rows for several scenarios:
    // A. Direct message eviction (`evictMessages`)
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_orphan_direct'),
      makeSafeHtml('msg_orphan_direct'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_orphan_direct'),
      makeSafeHtml('msg_orphan_direct'),
    );

    const msgEvict = await writer.evictMessages(['msg_orphan_direct']);
    expect(msgEvict.ok).toBe(true);
    expect(msgEvict.deletedMessages).toBe(0);
    expect(msgEvict.deletedLegacyHtmlKeys).toBe(2);
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_orphan_direct')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_orphan_direct')),
    ).toBeNull();

    // B. Thread eviction (`evictByThread`) collecting from `mail_search_items` AND `detail.messages` (no bulk message rows)
    await writer.upsertConversations([
      {
        threadId: 'thr_orphan',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: {
          id: 'thr_orphan',
          messages: [{ id: 'msg_from_detail_obj' }, 'msg_from_detail_str'],
        },
        summary: { id: 'thr_orphan', latest_message_id: 'msg_from_summary' },
      },
    ]);
    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id, thread_id, account_id, folder_id, subject, date_iso, date_ms, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'msg_from_search',
          'thr_orphan',
          'acc_1',
          'fld_inbox',
          'Search only',
          '2026-12-20T10:00:00.000Z',
          Date.parse('2026-12-20T10:00:00.000Z'),
          '2026-12-20T10:00:00.000Z',
        ],
      );
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES (?, 'mail', ?, 'Recent thread', ?)`,
        ['mail:thr_orphan', 'thr_orphan', '2026-12-20T10:00:00.000Z'],
      );
    });
    for (const id of [
      'msg_from_detail_obj',
      'msg_from_detail_str',
      'msg_from_summary',
      'msg_from_search',
    ]) {
      await harness.cache.setValue(mailHtmlCacheKey('usr_alice', id), makeSafeHtml(id));
    }

    const threadEvict = await writer.evictByThread('thr_orphan');
    expect(threadEvict.ok).toBe(true);
    expect(threadEvict.deletedConversations).toBe(1);
    expect(threadEvict.searchDeleted).toBe(1);
    expect(threadEvict.recentItemsRemoved).toBe(1);
    expect(threadEvict.deletedLegacyHtmlKeys).toBe(4);
    for (const id of [
      'msg_from_detail_obj',
      'msg_from_detail_str',
      'msg_from_summary',
      'msg_from_search',
    ]) {
      expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', id))).toBeNull();
    }

    // C. `evictConversations` collects from `detail.messages` & `mail_search_items`
    await writer.upsertConversations([
      {
        threadId: 'thr_conv_only',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: { id: 'thr_conv_only', messages: [{ id: 'msg_conv_detail' }] },
      },
    ]);
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_conv_detail'),
      makeSafeHtml('msg_conv_detail'),
    );
    const convEvict = await writer.evictConversations(['thr_conv_only']);
    expect(convEvict.ok).toBe(true);
    expect(convEvict.deletedConversations).toBe(1);
    expect(convEvict.deletedLegacyHtmlKeys).toBe(1);
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_conv_detail')),
    ).toBeNull();

    // D. `evictByAccount` collects across all three sources and fences only accountId
    await writer.upsertConversations([
      {
        threadId: 'thr_acc_1',
        accountId: 'acc_wipe',
        primaryFolderId: 'fld_wipe',
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: { id: 'thr_acc_1', messages: [{ id: 'msg_acc_detail' }] },
      },
    ]);
    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id, thread_id, account_id, folder_id, subject, date_iso, date_ms, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'msg_acc_search',
          'thr_acc_1',
          'acc_wipe',
          'fld_wipe',
          'Account search',
          '2026-12-20T10:00:00.000Z',
          Date.parse('2026-12-20T10:00:00.000Z'),
          '2026-12-20T10:00:00.000Z',
        ],
      );
    });
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_acc_detail'),
      makeSafeHtml('msg_acc_detail'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_acc_search'),
      makeSafeHtml('msg_acc_search'),
    );

    const accEvict = await writer.evictByAccount('acc_wipe', { fence: true });
    expect(accEvict.ok).toBe(true);
    expect(accEvict.deletedConversations).toBe(1);
    expect(accEvict.searchDeleted).toBe(1);
    expect(accEvict.deletedLegacyHtmlKeys).toBe(2);
    // Only the account ID was fenced (no per-message fence explosion).
    expect(harness.core.fences.sizeForApp('mail')).toBe(1);
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_acc_detail')),
    ).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_acc_search'))).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 2. Multi-Folder Conversation Survival & Racing Deletes
  // ---------------------------------------------------------------------------

  it('strips only the fenced folder, promotes primaryFolderId, keeps unfenced folders, and preserves folderless Mail View rows during a racing folder delete', async () => {
    const { harness, writer } = await setup('usr_alice');

    // Seed an existing conversation in fld_deleted + fld_inbox for mergeFolderIds test.
    await writer.upsertConversations([
      {
        threadId: 'thr_existing_merge',
        accountId: 'acc_1',
        primaryFolderId: 'fld_deleted',
        folderIds: ['fld_deleted', 'fld_inbox'],
        subject: 'Existing merged thread',
        latestAt: '2026-12-20T10:00:00.000Z',
      },
    ]);

    // Capture pre-delete fetch token, then delete & fence `fld_deleted`.
    const racingToken = harness.core.fences.captureFetchToken();
    const folderEvict = await writer.evictByFolder('fld_deleted', { fence: true });
    expect(folderEvict.ok).toBe(true);
    expect(folderEvict.survivingConversations).toBe(1);
    expect(harness.core.fences.sizeForApp('mail')).toBe(1); // Only `fld_deleted` fenced!

    // Now the racing pre-delete upsert lands with 4 cases:
    const upsertRes = await writer.upsertConversations(
      [
        // 1. Multi-folder thread whose primaryFolderId was `fld_deleted` -> strip `fld_deleted`, promote `fld_work`.
        {
          threadId: 'thr_race_multi',
          accountId: 'acc_1',
          primaryFolderId: 'fld_deleted',
          folderIds: ['fld_deleted', 'fld_work', 'fld_archive'],
          subject: 'Multi-folder survives',
          latestAt: '2026-12-20T11:00:00.000Z',
        },
        // 2. Single-folder thread solely in `fld_deleted` -> zero unfenced folders remain -> SKIPPED.
        {
          threadId: 'thr_race_single_deleted',
          accountId: 'acc_1',
          primaryFolderId: 'fld_deleted',
          folderIds: ['fld_deleted'],
          subject: 'Should not resurrect',
          latestAt: '2026-12-20T11:05:00.000Z',
        },
        // 3. Existing thread with mergeFolderIds carrying `fld_deleted` -> keeps `fld_inbox`, drops `fld_deleted`.
        {
          threadId: 'thr_existing_merge',
          accountId: 'acc_1',
          primaryFolderId: 'fld_deleted',
          folderIds: ['fld_deleted', 'fld_archive'],
          mergeFolderIds: true,
          subject: 'Updated subject',
          latestAt: '2026-12-20T11:10:00.000Z',
        },
        // 4. Folderless Mail View row (`primaryFolderId = ''`, `folderIds = []`) -> ALWAYS KEPT.
        {
          threadId: 'thr_race_folderless_view',
          accountId: 'acc_1',
          primaryFolderId: '',
          folderIds: [],
          viewIds: ['vip'],
          subject: 'VIP folderless row',
          latestAt: '2026-12-20T11:15:00.000Z',
        },
      ],
      { writeToken: racingToken },
    );

    expect(upsertRes.ok).toBe(true);
    expect(upsertRes.writtenCount).toBe(3);
    expect(upsertRes.skippedFencedCount).toBe(1);

    const convs = await harness.cache.withDatabase((db) =>
      db.getAll<{
        readonly thread_id: string;
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
      }>(
        `SELECT thread_id, primary_folder_id, folder_ids_json
         FROM mail_cached_conversations
         ORDER BY thread_id ASC`,
      ),
    );
    expect(convs).toEqual([
      {
        thread_id: 'thr_existing_merge',
        primary_folder_id: 'fld_inbox',
        folder_ids_json: JSON.stringify(['fld_inbox', 'fld_archive']),
      },
      {
        thread_id: 'thr_race_folderless_view',
        primary_folder_id: '',
        folder_ids_json: '[]',
      },
      {
        thread_id: 'thr_race_multi',
        primary_folder_id: 'fld_work',
        folder_ids_json: JSON.stringify(['fld_work', 'fld_archive']),
      },
    ]);

    // Verify join table contains ZERO links to `fld_deleted`.
    const deletedFolderLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?',
        ['fld_deleted'],
      ),
    );
    expect(deletedFolderLinks).toEqual([]);

    // Racing message upsert & saveSafeHtml in `fld_deleted` are blocked by parent-aware fence.
    const msgRace = await writer.upsertMessages(
      [
        {
          messageId: 'msg_in_deleted_folder',
          threadId: 'thr_race_multi',
          accountId: 'acc_1',
          folderId: 'fld_deleted',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: racingToken },
    );
    expect(msgRace.writtenCount).toBe(0);
    expect(msgRace.skippedFencedCount).toBe(1);

    const htmlRace = await writer.saveSafeHtml(
      'msg_in_deleted_folder',
      makeSafeHtml('msg_in_deleted_folder'),
      {
        writeToken: racingToken,
        folderId: 'fld_deleted',
        threadId: 'thr_race_multi',
        accountId: 'acc_1',
      },
    );
    expect(htmlRace).toMatchObject({ ok: true, saved: false, rejectedReason: 'fenced' });
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_in_deleted_folder')),
    ).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 3. Partial-Update Preservation, Views, Reconcile Boundaries & Multi-Folder Evict
  // ---------------------------------------------------------------------------

  it('preserves partial updates, extracts viewIds by priority, and syncs folder/view join-table timestamps', async () => {
    const { harness, writer } = await setup('usr_alice');

    await writer.upsertConversations([
      {
        threadId: 'thr_1',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        subject: 'Original subject',
        latestAt: '2026-12-20T10:00:00.000Z',
        isRead: false,
        isFlagged: true,
        summary: { id: 'thr_1', views: ['vip', 'newsletters'] },
      },
    ]);

    // Partial update adding detail (with detail.views overriding summary.views),
    // preserving primaryFolderId, folderIds, subject, latestAt, isRead, isFlagged, summary_json.
    await writer.upsertConversations([
      {
        threadId: 'thr_1',
        accountId: 'acc_1',
        detail: { id: 'thr_1', views: ['purchases'], messages: [{ id: 'msg_1' }] },
      },
    ]);

    const convRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
        readonly subject: string;
        readonly latest_at_ms: number;
        readonly is_read: number;
        readonly is_flagged: number;
        readonly summary_json: string | null;
        readonly detail_json: string | null;
      }>('SELECT * FROM mail_cached_conversations WHERE thread_id = ?', ['thr_1']),
    );
    expect(convRow).toMatchObject({
      primary_folder_id: 'fld_inbox',
      folder_ids_json: '["fld_inbox"]',
      subject: 'Original subject',
      latest_at_ms: Date.parse('2026-12-20T10:00:00.000Z'),
      is_read: 0,
      is_flagged: 1,
    });
    expect(JSON.parse(convRow!.summary_json!)).toEqual({
      id: 'thr_1',
      views: ['vip', 'newsletters'],
    });
    expect(JSON.parse(convRow!.detail_json!)).toEqual({
      id: 'thr_1',
      views: ['purchases'],
      messages: [{ id: 'msg_1' }],
    });

    // `detail.views` replaced `summary.views` -> only `'purchases'` in join table.
    const viewsAfterDetail = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string; readonly latest_at_ms: number }>(
        'SELECT view_id, latest_at_ms FROM mail_cached_conversation_views WHERE thread_id = ? ORDER BY view_id ASC',
        ['thr_1'],
      ),
    );
    expect(viewsAfterDetail).toEqual([
      { view_id: 'purchases', latest_at_ms: Date.parse('2026-12-20T10:00:00.000Z') },
    ]);

    // `mergeViewIds: true` merges explicit `viewIds` with existing views; newer `latestAt` syncs join tables.
    const newerIso = '2026-12-21T12:00:00.000Z';
    const newerMs = Date.parse(newerIso);
    await writer.upsertConversations([
      {
        threadId: 'thr_1',
        accountId: 'acc_1',
        latestAt: newerIso,
        viewIds: ['vip'],
        mergeViewIds: true,
      },
    ]);
    const mergedViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string; readonly latest_at_ms: number }>(
        'SELECT view_id, latest_at_ms FROM mail_cached_conversation_views WHERE thread_id = ? ORDER BY view_id ASC',
        ['thr_1'],
      ),
    );
    expect(mergedViews).toEqual([
      { view_id: 'purchases', latest_at_ms: newerMs },
      { view_id: 'vip', latest_at_ms: newerMs },
    ]);
    const folderJoinAfterUpdate = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly latest_at_ms: number }>(
        'SELECT latest_at_ms FROM mail_cached_conversation_folders WHERE thread_id = ? AND folder_id = ?',
        ['thr_1', 'fld_inbox'],
      ),
    );
    expect(folderJoinAfterUpdate?.latest_at_ms).toBe(newerMs);

    // Explicit `viewIds: []` with `mergeViewIds: false` clears all view links authoritatively.
    await writer.upsertConversations([
      {
        threadId: 'thr_1',
        accountId: 'acc_1',
        viewIds: [],
        mergeViewIds: false,
      },
    ]);
    const clearedViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string }>(
        'SELECT view_id FROM mail_cached_conversation_views WHERE thread_id = ?',
        ['thr_1'],
      ),
    );
    expect(clearedViews).toEqual([]);
  });

  it('enforces inclusive (>=) reconcileFolderLinks (never deleting conversation rows) vs strict (>) view-link reconciliation', async () => {
    const { harness, writer } = await setup('usr_alice');

    const t1 = Date.parse('2026-12-10T00:00:00.000Z');
    const t2 = Date.parse('2026-12-15T00:00:00.000Z'); // exact boundary
    const t3 = Date.parse('2026-12-20T00:00:00.000Z');

    await writer.upsertConversations([
      {
        threadId: 'thr_older',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        latestAtMs: t1,
        viewIds: ['vip'],
      },
      {
        threadId: 'thr_exact_boundary',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        latestAtMs: t2,
        viewIds: ['vip'],
      },
      {
        threadId: 'thr_newer_multi',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_archive'],
        latestAtMs: t3,
        viewIds: ['vip'],
      },
    ]);

    // `reconcileFolderLinks` uses inclusive `>=`: removes `thr_exact_boundary` AND `thr_newer_multi`
    // from `fld_inbox`, preserves `thr_older`, NEVER deletes `mail_cached_conversations` itself.
    const folderRec = await writer.reconcileFolderLinks('fld_inbox', [], { minLatestAtMs: t2 });
    expect(folderRec).toMatchObject({
      ok: true,
      removedLinks: 2,
      skippedFenced: false,
      skippedStale: false,
    });

    const inboxLinks = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ? ORDER BY thread_id ASC',
        ['fld_inbox'],
      ),
    );
    expect(inboxLinks.map((r) => r.thread_id)).toEqual(['thr_older']);

    // `thr_exact_boundary` row still exists with `primary_folder_id = ''` and `folder_ids_json = '[]'`,
    // and `thr_newer_multi` promoted `primary_folder_id` to `fld_archive`.
    const convRows = await harness.cache.withDatabase((db) =>
      db.getAll<{
        readonly thread_id: string;
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
      }>(
        'SELECT thread_id, primary_folder_id, folder_ids_json FROM mail_cached_conversations ORDER BY thread_id ASC',
      ),
    );
    expect(convRows).toEqual([
      { thread_id: 'thr_exact_boundary', primary_folder_id: '', folder_ids_json: '[]' },
      {
        thread_id: 'thr_newer_multi',
        primary_folder_id: 'fld_archive',
        folder_ids_json: '["fld_archive"]',
      },
      { thread_id: 'thr_older', primary_folder_id: 'fld_inbox', folder_ids_json: '["fld_inbox"]' },
    ]);

    // `reconcileConversationViewLinks` uses strict `>`: keeps `thr_exact_boundary` (=== t2) and `thr_older` (< t2),
    // removes ONLY `thr_newer_multi` (> t2).
    const convViewRec = await writer.reconcileConversationViewLinks('vip', [], {
      minLatestAtMs: t2,
    });
    expect(convViewRec).toMatchObject({ ok: true, removedLinks: 1 });
    const remainingConvViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_views WHERE view_id = ? ORDER BY thread_id ASC',
        ['vip'],
      ),
    );
    expect(remainingConvViews.map((r) => r.thread_id)).toEqual(['thr_exact_boundary', 'thr_older']);

    // `reconcileMessageViewLinks` also uses strict `>`: keeps `msg_exact` (=== t2) and `msg_older` (< t2),
    // removes ONLY `msg_newer` (> t2).
    await writer.upsertMessages([
      {
        messageId: 'msg_older',
        threadId: 'thr_older',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: t1,
        viewIds: ['vip'],
      },
      {
        messageId: 'msg_exact',
        threadId: 'thr_exact_boundary',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: t2,
        viewIds: ['vip'],
      },
      {
        messageId: 'msg_newer',
        threadId: 'thr_newer_multi',
        accountId: 'acc_1',
        folderId: 'fld_archive',
        dateMs: t3,
        viewIds: ['vip'],
      },
    ]);
    const msgViewRec = await writer.reconcileMessageViewLinks('vip', [], { minDateMs: t2 });
    expect(msgViewRec).toMatchObject({ ok: true, removedLinks: 1 });
    const remainingMsgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_message_views WHERE view_id = ? ORDER BY message_id ASC',
        ['vip'],
      ),
    );
    expect(remainingMsgViews.map((r) => r.message_id)).toEqual(['msg_exact', 'msg_older']);
  });

  it('keeps multi-folder conversations alive on evictByFolder while deleting single-folder ones and folder-scoped messages/HTML', async () => {
    const { harness, writer } = await setup('usr_alice');

    await writer.upsertConversations([
      {
        threadId: 'thr_single',
        accountId: 'acc_1',
        primaryFolderId: 'fld_target',
        folderIds: ['fld_target'],
        latestAt: '2026-12-20T10:00:00.000Z',
        viewIds: ['vip'],
        detail: {
          id: 'thr_single',
          messages: [{ id: 'msg_single_orphan', folder_id: 'fld_target' }],
        },
      },
      {
        threadId: 'thr_multi',
        accountId: 'acc_1',
        primaryFolderId: 'fld_target',
        folderIds: ['fld_target', 'fld_keep'],
        latestAt: '2026-12-20T11:00:00.000Z',
        viewIds: ['vip'],
        detail: {
          id: 'thr_multi',
          messages: [
            { id: 'msg_multi_target_orphan', folder_id: 'fld_target' },
            { id: 'msg_multi_keep_orphan', folder_id: 'fld_keep' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_target_indexed',
        threadId: 'thr_multi',
        accountId: 'acc_1',
        folderId: 'fld_target',
        dateIso: '2026-12-20T10:30:00.000Z',
        viewIds: ['vip'],
      },
      {
        messageId: 'msg_keep_indexed',
        threadId: 'thr_multi',
        accountId: 'acc_1',
        folderId: 'fld_keep',
        dateIso: '2026-12-20T11:00:00.000Z',
        viewIds: ['vip'],
      },
    ]);
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_single_orphan'),
      makeSafeHtml('msg_single_orphan'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_multi_target_orphan'),
      makeSafeHtml('msg_multi_target_orphan'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_multi_keep_orphan'),
      makeSafeHtml('msg_multi_keep_orphan'),
    );

    const res = await writer.evictByFolder('fld_target');
    expect(res).toMatchObject({
      ok: true,
      deletedConversations: 1,
      survivingConversations: 1,
      deletedMessages: 1,
      deletedLegacyHtmlKeys: 2,
      deletedThreadIds: ['thr_single'],
      survivingThreadIds: ['thr_multi'],
    });

    const convs = await harness.cache.withDatabase((db) =>
      db.getAll<{
        readonly thread_id: string;
        readonly primary_folder_id: string;
        readonly folder_ids_json: string;
      }>('SELECT thread_id, primary_folder_id, folder_ids_json FROM mail_cached_conversations'),
    );
    expect(convs).toEqual([
      { thread_id: 'thr_multi', primary_folder_id: 'fld_keep', folder_ids_json: '["fld_keep"]' },
    ]);

    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_single_orphan')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_multi_target_orphan')),
    ).toBeNull();
    // Surviving folder's orphan legacy HTML is untouched!
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_multi_keep_orphan')),
    ).toEqual(makeSafeHtml('msg_multi_keep_orphan'));
  });

  // ---------------------------------------------------------------------------
  // 4. Retention Pruning (`pruneBefore`), Zero-Timestamp Preservation, No Fencing & Full-Prune Orphan Sweep
  // ---------------------------------------------------------------------------

  it('prunes strictly (> 0 AND < cutoff), preserves 0-timestamp rows, never fences pruned IDs, and sweeps orphan legacy HTML via cache_values.updated_at', async () => {
    const { harness, writer } = await setup('usr_alice');

    const cutoffMs = Date.parse('2026-06-01T00:00:00.000Z');
    const oldMs = Date.parse('2026-01-01T00:00:00.000Z');
    const recentMs = Date.parse('2026-10-01T00:00:00.000Z');

    await writer.upsertConversations([
      {
        threadId: 'thr_zero_ts',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAtMs: 0,
        viewIds: ['vip'],
      },
      {
        threadId: 'thr_old',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAtMs: oldMs,
        viewIds: ['vip'],
        detail: { id: 'thr_old', messages: [{ id: 'msg_old_detail_only' }] },
      },
      {
        threadId: 'thr_exact_cutoff',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAtMs: cutoffMs,
      },
      {
        threadId: 'thr_recent',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        latestAtMs: recentMs,
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_zero_ts',
        threadId: 'thr_zero_ts',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: 0,
      },
      {
        messageId: 'msg_old',
        threadId: 'thr_old',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: oldMs,
        viewIds: ['vip'],
      },
      {
        messageId: 'msg_exact_cutoff',
        threadId: 'thr_exact_cutoff',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: cutoffMs,
      },
      {
        messageId: 'msg_recent',
        threadId: 'thr_recent',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateMs: recentMs,
      },
    ]);

    // Seed legacy cache_values rows for `full`-prune orphan sweep testing:
    // 1. Pruned conversation's detail-only message legacy key (removed by exact-key cleanup)
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_old_detail_only'),
      makeSafeHtml('msg_old_detail_only'),
      '2026-10-01T00:00:00.000Z',
    );
    // 2. Unlinked orphan older than cutoff -> SWEPT by updated_at
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_unlinked_old_orphan'),
      makeSafeHtml('msg_unlinked_old_orphan'),
      '2026-02-01T00:00:00.000Z',
    );
    // 3. Unlinked `'default'` orphan older than cutoff -> SWEPT by updated_at
    await harness.cache.setValue(
      mailHtmlCacheKey('default', 'msg_default_old_orphan'),
      makeSafeHtml('msg_default_old_orphan'),
      '2026-03-01T00:00:00.000Z',
    );
    // 4. Unlinked orphan NEWER than cutoff -> PRESERVED
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_unlinked_recent_orphan'),
      makeSafeHtml('msg_unlinked_recent_orphan'),
      '2026-09-01T00:00:00.000Z',
    );
    // 5. Legacy key older than cutoff whose message STILL exists in `mail_cached_messages` -> PRESERVED
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_recent'),
      makeSafeHtml('msg_recent'),
      '2026-01-15T00:00:00.000Z',
    );
    // 6. Unrelated `mail:cached:*` metadata key older than cutoff -> PRESERVED
    await harness.cache.setValue(
      MAIL_CACHED_ACCOUNTS_KEY,
      { data: [], cachedAt: '2026-01-01T00:00:00.000Z' },
      '2026-01-01T00:00:00.000Z',
    );

    const prePruneToken = harness.core.fences.captureFetchToken();
    const pruned = await writer.pruneBefore('acc_1', cutoffMs, {
      sweepOrphanLegacyHtml: true,
      sweepOrphanLegacyHtmlCutoffMs: cutoffMs,
    });
    expect(pruned).toEqual({
      ok: true,
      deletedMessages: 1,
      deletedConversations: 1,
      deletedLegacyHtmlKeys: 1,
      sweptOrphanLegacyHtmlKeys: 2,
      stoppedReason: null,
    });

    // Zero-timestamp and >= cutoff rows are preserved!
    const remainingConvs = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversations ORDER BY thread_id ASC',
      ),
    );
    expect(remainingConvs.map((r) => r.thread_id)).toEqual([
      'thr_exact_cutoff',
      'thr_recent',
      'thr_zero_ts',
    ]);
    const remainingMsgs = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages ORDER BY message_id ASC',
      ),
    );
    expect(remainingMsgs.map((r) => r.message_id)).toEqual([
      'msg_exact_cutoff',
      'msg_recent',
      'msg_zero_ts',
    ]);

    // View join-table rows for pruned conversations/messages cascade cleanly without orphans.
    const remainingConvViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_views ORDER BY thread_id ASC',
      ),
    );
    expect(remainingConvViews.map((r) => r.thread_id)).toEqual(['thr_zero_ts']);
    const remainingMsgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_message_views ORDER BY message_id ASC',
      ),
    );
    expect(remainingMsgViews).toEqual([]);

    // Orphan legacy HTML sweep assertions:
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_old_detail_only')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_unlinked_old_orphan')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('default', 'msg_default_old_orphan')),
    ).toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_unlinked_recent_orphan')),
    ).not.toBeNull();
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_recent')),
    ).not.toBeNull();
    expect(await harness.cache.getValue(MAIL_CACHED_ACCOUNTS_KEY)).not.toBeNull();

    // Pruned IDs were NEVER fenced (and never blocked by writeEpoch), so older mail
    // reloads cleanly on demand even with a pre-prune token!
    expect(harness.core.fences.sizeForApp('mail')).toBe(0);
    const reload = await writer.upsertConversations(
      [
        {
          threadId: 'thr_old',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          latestAtMs: oldMs,
          subject: 'Reloaded on demand',
        },
      ],
      { writeToken: prePruneToken },
    );
    expect(reload).toMatchObject({
      ok: true,
      writtenCount: 1,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Rebuild-Generation Discard, Write-Order Races & DiskFullGuard Mid-Chunk Stop + Recovery
  // ---------------------------------------------------------------------------

  it('discards writes across rebuild generation changes without committing or polluting write epochs', async () => {
    const { harness, writeEpoch, writer } = await setup('usr_alice');

    const staleGen = harness.core.queue.captureGeneration();
    await harness.cache.rebuild();
    expect(harness.core.queue.captureGeneration()).toBeGreaterThan(staleGen);

    const token = harness.core.fences.captureFetchToken();
    const convRes = await writer.upsertConversations(
      [
        {
          threadId: 'thr_stale_gen',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          latestAt: '2026-12-20T10:00:00.000Z',
        },
      ],
      { expectedGeneration: staleGen, writeToken: token },
    );
    expect(convRes).toMatchObject({
      ok: false,
      writtenCount: 0,
      stoppedReason: 'stale_generation',
    });

    const msgRes = await writer.upsertMessages(
      [
        {
          messageId: 'msg_stale_gen',
          threadId: 'thr_stale_gen',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
        },
      ],
      { expectedGeneration: staleGen, writeToken: token },
    );
    expect(msgRes).toMatchObject({ ok: false, writtenCount: 0, stoppedReason: 'stale_generation' });

    const htmlRes = await writer.saveSafeHtml('msg_stale_gen', makeSafeHtml('msg_stale_gen'), {
      expectedGeneration: staleGen,
      writeToken: token,
    });
    expect(htmlRes).toMatchObject({ ok: false, saved: false, stoppedReason: 'stale_generation' });

    // Zero rows committed and zero epochs recorded!
    expect(writeEpoch.sizes()).toEqual({
      messages: 0,
      safeHtml: 0,
      threads: 0,
      folders: 0,
      accounts: 0,
      metadata: 0,
    });
    const convCount = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        'SELECT COUNT(*) AS count FROM mail_cached_conversations',
      ),
    );
    expect(convCount?.count).toBe(0);
  });

  it('prevents out-of-order stale writes from overwriting newer committed state while allowing parallel detail + safeHtml fetches', async () => {
    const { harness, writer } = await setup('usr_alice');

    // Parallel fetchMessageDetail (T1) and fetchMessageHtml (T2) succeed regardless of order:
    const tDetailFirst = harness.core.fences.captureFetchToken();
    const tHtmlSecond = harness.core.fences.captureFetchToken();

    // HTML finishes first (writes legacy key), then detail finishes (inserts row + migrates legacy key).
    expect(
      await writer.saveSafeHtml('msg_parallel_a', makeSafeHtml('msg_parallel_a', '<p>A</p>'), {
        writeToken: tHtmlSecond,
      }),
    ).toMatchObject({ ok: true, saved: true, location: 'legacy' });
    expect(
      await writer.upsertMessages(
        [
          {
            messageId: 'msg_parallel_a',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            detail: { id: 'msg_parallel_a', body_text: 'A' },
          },
        ],
        { writeToken: tDetailFirst },
      ),
    ).toMatchObject({ ok: true, writtenCount: 1, migratedLegacyHtmlCount: 1 });

    // Reverse order: HTML starts first (T3), detail starts second (T4) and commits first, then HTML commits.
    const tHtmlFirst = harness.core.fences.captureFetchToken();
    const tDetailSecond = harness.core.fences.captureFetchToken();

    expect(
      await writer.upsertMessages(
        [
          {
            messageId: 'msg_parallel_b',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            detail: { id: 'msg_parallel_b', body_text: 'B' },
          },
        ],
        { writeToken: tDetailSecond },
      ),
    ).toMatchObject({ ok: true, writtenCount: 1 });
    expect(
      await writer.saveSafeHtml('msg_parallel_b', makeSafeHtml('msg_parallel_b', '<p>B</p>'), {
        writeToken: tHtmlFirst,
      }),
    ).toMatchObject({ ok: true, saved: true, location: 'indexed' });

    // Stale older saveSafeHtml MUST NOT overwrite newer saveSafeHtml or explicit safeHtml: null.
    const tOlderHtml = harness.core.fences.captureFetchToken();
    const tNewerHtml = harness.core.fences.captureFetchToken();
    expect(
      await writer.saveSafeHtml(
        'msg_parallel_b',
        makeSafeHtml('msg_parallel_b', '<p>Newer B</p>'),
        {
          writeToken: tNewerHtml,
        },
      ),
    ).toMatchObject({ ok: true, saved: true, location: 'indexed' });
    expect(
      await writer.saveSafeHtml(
        'msg_parallel_b',
        makeSafeHtml('msg_parallel_b', '<p>Stale B</p>'),
        {
          writeToken: tOlderHtml,
        },
      ),
    ).toMatchObject({ ok: true, saved: false, rejectedReason: 'stale_epoch' });

    const rowB = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly safe_html_json: string | null }>(
        'SELECT safe_html_json FROM mail_cached_messages WHERE message_id = ?',
        ['msg_parallel_b'],
      ),
    );
    expect(JSON.parse(rowB!.safe_html_json!).html).toBe('<p>Newer B</p>');

    // Stale older conversation upsert MUST NOT overwrite a newer committed conversation update.
    const tOlderConv = harness.core.fences.captureFetchToken();
    const tNewerConv = harness.core.fences.captureFetchToken();
    await writer.upsertConversations(
      [{ threadId: 'thr_order', accountId: 'acc_1', subject: 'Newer subject', isRead: true }],
      { writeToken: tNewerConv },
    );
    const staleConvRes = await writer.upsertConversations(
      [{ threadId: 'thr_order', accountId: 'acc_1', subject: 'Stale subject', isRead: false }],
      { writeToken: tOlderConv },
    );
    expect(staleConvRes).toMatchObject({ ok: true, writtenCount: 0, skippedStaleCount: 1 });
    const convRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly subject: string; readonly is_read: number }>(
        'SELECT subject, is_read FROM mail_cached_conversations WHERE thread_id = ?',
        ['thr_order'],
      ),
    );
    expect(convRow).toEqual({ subject: 'Newer subject', is_read: 1 });
  });

  it('halts chunked writes mid-batch on per-run DiskFullGuard SQLITE_FULL and recovers cleanly after reset (and never latches stateless writes)', async () => {
    const { harness, writeEpoch, writer } = await setup('usr_alice');

    const onRunDiskFull = jest.fn();
    const guard = createDiskFullGuard({ onDiskFull: onRunDiskFull });

    const txBefore = harness.sqlite.getTransactionCount();
    // Chunk 1 commits on txBefore + 1; Chunk 2 hits SQLITE_FULL on txBefore + 2.
    harness.sqlite.failOnTransactionNumber(txBefore + 2, makeSqliteFullError());

    const items = Array.from({ length: 6 }, (_, i) => ({
      threadId: `thr_df_${i}`,
      accountId: 'acc_1',
      primaryFolderId: 'fld_inbox',
      latestAt: `2026-12-2${i}T10:00:00.000Z`,
    }));

    const firstAttempt = await writer.upsertConversations(items, {
      chunkSize: 2,
      diskFullGuard: guard,
    });
    expect(firstAttempt).toMatchObject({
      ok: false,
      writtenCount: 2,
      chunksCommitted: 1,
      stoppedReason: 'disk_full',
    });
    expect(guard.isDiskFull()).toBe(true);
    expect(onRunDiskFull).toHaveBeenCalledTimes(1);
    // Only chunk 1's 2 threads recorded write epochs (rolled-back chunk 2 did not!).
    expect(writeEpoch.sizes().threads).toBe(2);

    // Subsequent calls with the tripped guard short-circuit without touching SQLite.
    const txAfterTrip = harness.sqlite.getTransactionCount();
    const shortCircuited = await writer.upsertConversations(items.slice(2), {
      chunkSize: 2,
      diskFullGuard: guard,
    });
    expect(shortCircuited).toMatchObject({
      ok: false,
      writtenCount: 0,
      chunksCommitted: 0,
      stoppedReason: 'disk_full',
    });
    expect(harness.sqlite.getTransactionCount()).toBe(txAfterTrip);

    // Stateless writes (no per-run guard) still work cleanly and never latch the session!
    harness.sqlite.failNextTransaction(makeSqliteFullError());
    const statelessFail = await writer.saveSafeHtml('msg_stateless', makeSafeHtml('msg_stateless'));
    expect(statelessFail).toMatchObject({ ok: false, saved: false, stoppedReason: 'disk_full' });
    expect(harness.diskFullErrors.length).toBeGreaterThanOrEqual(1);

    const statelessRecover = await writer.saveSafeHtml(
      'msg_stateless',
      makeSafeHtml('msg_stateless'),
    );
    expect(statelessRecover).toMatchObject({ ok: true, saved: true, location: 'legacy' });

    // Resetting the per-run guard allows the remaining chunks to commit cleanly.
    guard.reset();
    const resumed = await writer.upsertConversations(items.slice(2), {
      chunkSize: 2,
      diskFullGuard: guard,
    });
    expect(resumed).toMatchObject({
      ok: true,
      writtenCount: 4,
      chunksCommitted: 2,
      stoppedReason: null,
    });
    const totalCount = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        'SELECT COUNT(*) AS count FROM mail_cached_conversations',
      ),
    );
    expect(totalCount?.count).toBe(6);
  });

  // ---------------------------------------------------------------------------
  // 6. Critic-review edge-case regressions (Findings 1–9)
  // ---------------------------------------------------------------------------

  it('prevents an older list reconcile from stripping links added by a newer notification-tap upsert', async () => {
    const { harness, writer } = await setup('usr_alice');

    const olderListToken = harness.core.fences.captureFetchToken();
    const newerTapToken = harness.core.fences.captureFetchToken();

    // Seed an older thread/message that SHOULD be pruned by the older list reconcile.
    const tBase = Date.parse('2026-12-20T10:00:00.000Z');
    await writer.upsertConversations(
      [
        {
          threadId: 'thr_stale_link',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          latestAtMs: tBase + 1_000,
          viewIds: ['vip'],
        },
      ],
      { writeToken: olderListToken },
    );
    await writer.upsertMessages(
      [
        {
          messageId: 'msg_stale_link',
          threadId: 'thr_stale_link',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateMs: tBase + 1_000,
          viewIds: ['vip'],
        },
      ],
      { writeToken: olderListToken },
    );

    // Meanwhile, a newer notification-tap write commits a brand-new thread/message into Inbox + vip.
    await writer.upsertConversations(
      [
        {
          threadId: 'thr_new_tap',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          latestAtMs: tBase + 2_000,
          viewIds: ['vip'],
        },
      ],
      { writeToken: newerTapToken },
    );
    await writer.upsertMessages(
      [
        {
          messageId: 'msg_new_tap',
          threadId: 'thr_new_tap',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateMs: tBase + 2_000,
          viewIds: ['vip'],
        },
      ],
      { writeToken: newerTapToken },
    );

    // Older list response (token 1) did not know about `thr_new_tap` / `msg_new_tap`.
    // Reconciling must remove ONLY the stale links while preserving the newer tap's links!
    expect(
      await writer.reconcileFolderLinks('fld_inbox', [], {
        minLatestAtMs: tBase,
        writeToken: olderListToken,
      }),
    ).toMatchObject({ ok: true, removedLinks: 1 });
    expect(
      await writer.reconcileConversationViewLinks('vip', [], {
        minLatestAtMs: tBase,
        writeToken: olderListToken,
      }),
    ).toMatchObject({ ok: true, removedLinks: 1 });
    expect(
      await writer.reconcileMessageViewLinks('vip', [], {
        minDateMs: tBase,
        writeToken: olderListToken,
      }),
    ).toMatchObject({ ok: true, removedLinks: 1 });

    const remainingInbox = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?',
        ['fld_inbox'],
      ),
    );
    const remainingConvViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly thread_id: string }>(
        'SELECT thread_id FROM mail_cached_conversation_views WHERE view_id = ?',
        ['vip'],
      ),
    );
    const remainingMsgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_message_views WHERE view_id = ?',
        ['vip'],
      ),
    );
    expect(remainingInbox.map((r) => r.thread_id)).toEqual(['thr_new_tap']);
    expect(remainingConvViews.map((r) => r.thread_id)).toEqual(['thr_new_tap']);
    expect(remainingMsgViews.map((r) => r.message_id)).toEqual(['msg_new_tap']);
  });

  it('does not let saveSafeHtml supersede a message tombstone fence and resurrect a deleted message', async () => {
    const { harness, writer } = await setup('usr_alice');

    const preDeleteToken = harness.core.fences.captureFetchToken();
    harness.core.fences.fenceId('mail', 'msg_deleted');
    const postDeleteToken = harness.core.fences.captureFetchToken();

    // A newer safe-HTML save succeeds without clearing the tombstone fence.
    expect(
      await writer.saveSafeHtml('msg_deleted', makeSafeHtml('msg_deleted'), {
        writeToken: postDeleteToken,
      }),
    ).toMatchObject({ ok: true, saved: true, location: 'legacy' });

    // The older pre-delete message upsert MUST STILL be rejected by the fence!
    const staleUpsert = await writer.upsertMessages(
      [
        {
          messageId: 'msg_deleted',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
        },
      ],
      { writeToken: preDeleteToken },
    );
    expect(staleUpsert).toMatchObject({ ok: true, writtenCount: 0, skippedFencedCount: 1 });
    const row = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_deleted'],
      ),
    );
    expect(row).toBeNull();
  });

  it('preserves messages, search rows, and legacy HTML in other folders during evictByFolder even when the thread had only one folder link', async () => {
    const { harness, writer } = await setup('usr_alice');

    await writer.upsertConversations([
      {
        threadId: 'thr_mixed_msgs',
        accountId: 'acc_1',
        primaryFolderId: 'fld_target',
        folderIds: ['fld_target'],
        latestAt: '2026-12-20T10:00:00.000Z',
        detail: {
          id: 'thr_mixed_msgs',
          messages: [
            { id: 'msg_in_target', folder_id: 'fld_target' },
            { id: 'msg_in_keep', folder_id: 'fld_keep' },
          ],
        },
      },
    ]);
    await writer.upsertMessages([
      {
        messageId: 'msg_in_target',
        threadId: 'thr_mixed_msgs',
        accountId: 'acc_1',
        folderId: 'fld_target',
        dateIso: '2026-12-20T09:00:00.000Z',
      },
      {
        messageId: 'msg_in_keep',
        threadId: 'thr_mixed_msgs',
        accountId: 'acc_1',
        folderId: 'fld_keep',
        dateIso: '2026-12-20T10:00:00.000Z',
      },
    ]);
    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id, thread_id, account_id, folder_id, subject, date_iso, date_ms, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'msg_in_target',
          'thr_mixed_msgs',
          'acc_1',
          'fld_target',
          'Target msg',
          '2026-12-20T09:00:00.000Z',
          Date.parse('2026-12-20T09:00:00.000Z'),
          '2026-12-20T09:00:00.000Z',
          'msg_in_keep',
          'thr_mixed_msgs',
          'acc_1',
          'fld_keep',
          'Keep msg',
          '2026-12-20T10:00:00.000Z',
          Date.parse('2026-12-20T10:00:00.000Z'),
          '2026-12-20T10:00:00.000Z',
        ],
      );
    });
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_in_target'),
      makeSafeHtml('msg_in_target'),
    );
    await harness.cache.setValue(
      mailHtmlCacheKey('usr_alice', 'msg_in_keep'),
      makeSafeHtml('msg_in_keep'),
    );

    const res = await writer.evictByFolder('fld_target');
    expect(res.ok).toBe(true);
    expect(res.deletedConversations).toBe(1);
    expect(res.deletedMessages).toBe(1);
    expect(res.searchDeleted).toBe(1);

    // `msg_in_keep` keeps its bulk row, search row, and legacy HTML intact!
    const keptMsg = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_cached_messages WHERE message_id = ?',
        ['msg_in_keep'],
      ),
    );
    const keptSearch = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly message_id: string }>(
        'SELECT message_id FROM mail_search_items WHERE message_id = ?',
        ['msg_in_keep'],
      ),
    );
    expect(keptMsg?.message_id).toBe('msg_in_keep');
    expect(keptSearch?.message_id).toBe('msg_in_keep');
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_in_target'))).toBeNull();
    expect(await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_in_keep'))).toEqual(
      makeSafeHtml('msg_in_keep'),
    );
  });

  it('does not overflow per-message/thread LRU caps on large account or folder eviction and cleans message-only thread recents', async () => {
    const harness = await createStoreCoreTestContext({ scope: { userId: 'usr_alice' } });
    activeHarnesses.push(harness);
    // Small per-message/thread caps prove eviction does not expand into per-message epochs.
    const writeEpoch = createMailWriteEpochTracker({
      maxMessageEntries: 2,
      maxSafeHtmlEntries: 2,
      maxThreadEntries: 2,
    });
    const writer = createMailSqliteWriter({
      core: harness.core,
      userId: 'usr_alice',
      writeEpoch,
    });

    // Seed 5 messages in `acc_big` (exceeding cap 2) with NO conversation row, plus a recent item for one thread.
    await writer.upsertMessages(
      Array.from({ length: 5 }, (_, i) => ({
        messageId: `msg_big_${i}`,
        threadId: `thr_msg_only_${i}`,
        accountId: 'acc_big',
        folderId: 'fld_big',
        dateIso: `2026-12-20T10:0${i}:00.000Z`,
      })),
    );
    await harness.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('mail:thr_msg_only_0', 'mail', 'thr_msg_only_0', 'Message-only thread', '2026-12-20T10:00:00.000Z')`,
      );
    });
    writeEpoch.clear();

    // Another account's fetch starts BEFORE `acc_big` is evicted.
    const otherAccountToken = harness.core.fences.captureFetchToken();
    const accEvict = await writer.evictByAccount('acc_big');
    expect(accEvict).toMatchObject({
      ok: true,
      deletedMessages: 5,
      recentItemsRemoved: 1,
    });
    // Only account epoch recorded — zero per-message/thread overflow!
    expect(writeEpoch.sizes()).toEqual({
      messages: 0,
      safeHtml: 0,
      threads: 0,
      folders: 0,
      accounts: 1,
      metadata: 0,
    });

    // In-flight upsert for `acc_other` started before `acc_big` eviction succeeds cleanly!
    const otherAccountRes = await writer.upsertMessages(
      [
        {
          messageId: 'msg_other_acc',
          threadId: 'thr_other_acc',
          accountId: 'acc_other',
          folderId: 'fld_other',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: otherAccountToken },
    );
    expect(otherAccountRes).toMatchObject({ ok: true, writtenCount: 1, skippedStaleCount: 0 });

    // Stale upsert for evicted `acc_big` IS blocked by the account epoch!
    const staleBigRes = await writer.upsertMessages(
      [
        {
          messageId: 'msg_big_stale',
          threadId: 'thr_big_stale',
          accountId: 'acc_big',
          folderId: 'fld_big',
          dateIso: '2026-12-20T11:00:00.000Z',
        },
      ],
      { writeToken: otherAccountToken },
    );
    expect(staleBigRes).toMatchObject({ ok: true, writtenCount: 0, skippedStaleCount: 1 });
  });

  it('blocks stale saveSafeHtml after evictConversations and preserves partial upsertMessages fields + mergeViewIds timestamps', async () => {
    const { harness, writer } = await setup('usr_alice');

    // 1. evictConversations records safe-HTML epochs for collected detail messages so
    // an older saveSafeHtml without threadId cannot recreate an orphan legacy key.
    await writer.upsertConversations([
      {
        threadId: 'thr_evict_html',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        detail: { id: 'thr_evict_html', messages: [{ id: 'msg_orphan_race' }] },
      },
    ]);
    const preEvictToken = harness.core.fences.captureFetchToken();
    await writer.evictConversations(['thr_evict_html']);
    const staleHtmlAfterConvEvict = await writer.saveSafeHtml(
      'msg_orphan_race',
      makeSafeHtml('msg_orphan_race'),
      { writeToken: preEvictToken },
    );
    expect(staleHtmlAfterConvEvict).toMatchObject({
      ok: true,
      saved: false,
      rejectedReason: 'stale_epoch',
    });
    expect(
      await harness.cache.getValue(mailHtmlCacheKey('usr_alice', 'msg_orphan_race')),
    ).toBeNull();

    // 2. Partial-update preservation on `upsertMessages` + `mergeViewIds: true` timestamp sync.
    const tOldIso = '2026-12-20T10:00:00.000Z';
    const tOldMs = Date.parse(tOldIso);
    const tNewIso = '2026-12-21T15:00:00.000Z';
    const tNewMs = Date.parse(tNewIso);
    const initialHtml = makeSafeHtml('msg_partial', '<p>Initial safe HTML</p>');

    await writer.upsertMessages([
      {
        messageId: 'msg_partial',
        threadId: 'thr_p',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: tOldIso,
        isRead: true,
        isFlagged: true,
        summary: { id: 'msg_partial', snippet: 'Keep summary' },
        detail: { id: 'msg_partial', body_text: 'Keep detail' },
        safeHtml: initialHtml,
        viewIds: ['purchases'],
      },
    ]);

    // Partial update omitting dateIso, isRead, isFlagged, summary, detail, safeHtml preserves all of them!
    await writer.upsertMessages([
      {
        messageId: 'msg_partial',
        threadId: 'thr_p',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
      },
    ]);

    const preserved = await harness.cache.withDatabase((db) =>
      db.getFirst<{
        readonly date_iso: string;
        readonly date_ms: number;
        readonly is_read: number;
        readonly is_flagged: number;
        readonly summary_json: string | null;
        readonly detail_json: string | null;
        readonly safe_html_json: string | null;
      }>('SELECT * FROM mail_cached_messages WHERE message_id = ?', ['msg_partial']),
    );
    expect(preserved).toMatchObject({
      date_iso: tOldIso,
      date_ms: tOldMs,
      is_read: 1,
      is_flagged: 1,
      summary_json: JSON.stringify({ id: 'msg_partial', snippet: 'Keep summary' }),
      detail_json: JSON.stringify({ id: 'msg_partial', body_text: 'Keep detail' }),
      safe_html_json: JSON.stringify(initialHtml),
    });

    // `mergeViewIds: true` with newer date syncs `date_ms` across ALL existing message views.
    await writer.upsertMessages([
      {
        messageId: 'msg_partial',
        threadId: 'thr_p',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        dateIso: tNewIso,
        viewIds: ['vip'],
        mergeViewIds: true,
      },
    ]);
    const msgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string; readonly date_ms: number }>(
        'SELECT view_id, date_ms FROM mail_cached_message_views WHERE message_id = ? ORDER BY view_id ASC',
        ['msg_partial'],
      ),
    );
    expect(msgViews).toEqual([
      { view_id: 'purchases', date_ms: tNewMs },
      { view_id: 'vip', date_ms: tNewMs },
    ]);

    // Authoritative empty `viewIds: []` clears all message view links.
    await writer.upsertMessages([
      {
        messageId: 'msg_partial',
        threadId: 'thr_p',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        viewIds: [],
        mergeViewIds: false,
      },
    ]);
    const clearedMsgViews = await harness.cache.withDatabase((db) =>
      db.getAll<{ readonly view_id: string }>(
        'SELECT view_id FROM mail_cached_message_views WHERE message_id = ?',
        ['msg_partial'],
      ),
    );
    expect(clearedMsgViews).toEqual([]);
  });
});
