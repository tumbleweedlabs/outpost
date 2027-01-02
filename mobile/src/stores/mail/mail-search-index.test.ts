/** @jest-environment node */
import {
  DEFAULT_MAIL_SEARCH_RETENTION_CAP,
  type MailSearchItemInput,
} from '../../mail/domain';
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore, type OfflineSearchStore } from '../search';
import {
  createMailSearchIndexer,
  type MailSearchIndexer,
} from './mail-search-index';
import { createMailSqliteWriter, type MailSqliteWriter } from './mail-sqlite';
import { createMailWriteEpochTracker, type MailWriteEpochTracker } from './mail-write-epoch';

function makeSqliteFullError(): Error {
  return Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
}

interface MailSearchFixture {
  readonly harness: StoreCoreTestContext;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly writer: MailSqliteWriter;
  readonly indexer: MailSearchIndexer;
  readonly search: OfflineSearchStore;
}

async function createMailSearchFixture(userId = 'usr_alice'): Promise<MailSearchFixture> {
  const harness = await createStoreCoreTestContext({
    scope: { userId },
  });
  const writeEpoch = createMailWriteEpochTracker();
  const ctx = { core: harness.core, userId, writeEpoch };
  const writer = createMailSqliteWriter(ctx);
  const indexer = createMailSearchIndexer(ctx);
  const search = createOfflineSearchStore({ cache: harness.cache });
  return { harness, writeEpoch, writer, indexer, search };
}

describe('stores.mail FTS5 search indexing (mail-search-index, #1783)', () => {
  const activeHarnesses: StoreCoreTestContext[] = [];

  async function setup(userId = 'usr_alice'): Promise<MailSearchFixture> {
    const fixture = await createMailSearchFixture(userId);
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
  // 1. Diacritic folding, snippet indexing & reindex updates
  // ---------------------------------------------------------------------------

  it('indexes Mail metadata with diacritic folding, snippet FTS5 indexing, and clean reindex updates', async () => {
    const { indexer, search } = await setup();

    const res = await indexer.upsertSearchItems([
      {
        messageId: 'msg_cafe',
        threadId: 'thr_cafe',
        accountId: 'acc_work',
        folderId: 'fld_inbox',
        subject: 'Café résumé review — Q4',
        senderName: 'Renée Müller',
        senderAddress: 'renee.muller@studio-nord.example',
        snippet: 'Remember to bring life jackets for the kayak on Saturday.',
        date: '2026-12-20T12:00:00.000Z',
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
        date: '2026-12-19T09:30:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);

    expect(res).toEqual({
      ok: true,
      writtenCount: 2,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 1,
      stoppedReason: null,
    });

    // Diacritic-folded ASCII query matches accented subject and sender name.
    const cafeHits = await search.searchMail('cafe resume');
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

    const senderHits = await search.searchMail('renee muller');
    expect(senderHits.map((h) => h.messageId)).toEqual(['msg_cafe']);

    // Word appearing ONLY in `snippet` (not subject or sender) matches FTS5.
    const snippetHits = await search.searchMail('kayak');
    expect(snippetHits.map((h) => h.messageId)).toEqual(['msg_cafe']);

    // Updating `snippet` and `subject` reindexes FTS5 tokens cleanly via triggers.
    const updateRes = await indexer.upsertSearchItems([
      {
        messageId: 'msg_cafe',
        threadId: 'thr_cafe',
        accountId: 'acc_work',
        folderId: 'fld_inbox',
        subject: 'Updated agenda',
        senderName: 'Renée Müller',
        senderAddress: 'renee.muller@studio-nord.example',
        snippet: 'Switched plans to mountain hiking trail.',
        date: '2026-12-20T12:00:00.000Z',
        isRead: true,
        isStarred: false,
        hasAttachments: true,
      },
    ]);
    expect(updateRes.ok).toBe(true);
    expect(await search.searchMail('kayak')).toEqual([]);
    expect(await search.searchMail('cafe')).toEqual([]);
    expect((await search.searchMail('hiking')).map((h) => h.messageId)).toEqual(['msg_cafe']);
    expect((await search.searchMail('agenda')).map((h) => h.messageId)).toEqual(['msg_cafe']);

    // L1: Updating a row with missing/unparseable date preserves existing `date_iso` and `date_ms`.
    await indexer.upsertSearchItems([
      {
        messageId: 'msg_cafe',
        threadId: 'thr_cafe',
        accountId: 'acc_work',
        folderId: 'fld_inbox',
        subject: 'Updated agenda again',
        senderName: 'Renée Müller',
        senderAddress: 'renee.muller@studio-nord.example',
        snippet: 'Switched plans to mountain hiking trail.',
        date: '',
        isRead: true,
        isStarred: false,
        hasAttachments: true,
      },
    ]);
    const preservedDate = await search.searchMail('Updated agenda again');
    expect(preservedDate[0]?.date).toBe('2026-12-20T12:00:00.000Z');
  });

  // ---------------------------------------------------------------------------
  // 2. Empty `folder_id` preservation for Unified / Mail View rows
  // ---------------------------------------------------------------------------

  it('preserves empty folder_id for Unified/Mail View conversation rows without downgrading known folders', async () => {
    const { harness, indexer, search } = await setup();

    // 2A. Conversation summary from Unified View / Mail View (`folderId: ''` / omitted).
    await indexer.upsertSearchFromConversations([
      {
        id: 'thr_unified',
        latest_message_id: 'msg_unified',
        account_id: 'acc_1',
        subject: 'Unified view digest',
        participants: [{ name: 'Sam', address: 'sam@example.test' }],
        snippet: 'Unread summary',
        latest_at: '2026-12-20T10:00:00.000Z',
        sort_at: '2026-12-20T10:00:00.000Z',
        is_read: false,
        is_flagged: true,
        has_attachments: true,
      },
    ]);

    const hits = await search.searchMail('digest');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      messageId: 'msg_unified',
      threadId: 'thr_unified',
      accountId: 'acc_1',
      folderId: '',
      senderName: 'Sam',
      senderAddress: 'sam@example.test',
      isRead: false,
      isStarred: true,
      hasAttachments: true,
    });

    // Filter-only offline search returns empty-`folder_id` rows cleanly.
    const filterHits = await search.searchMail('', {
      unreadOnly: true,
      starredOnly: true,
      hasAttachmentsOnly: true,
    });
    expect(filterHits.map((h) => h.messageId)).toEqual(['msg_unified']);

    // 2B. Message upsert upgrades empty `folder_id` to a known folder.
    await indexer.upsertSearchFromMessages([
      {
        id: 'msg_unified',
        thread_id: 'thr_unified',
        account_id: 'acc_1',
        folder_id: 'fld_inbox',
        subject: 'Unified view digest',
        from: { name: 'Sam', address: 'sam@example.test' },
        snippet: 'Unread summary',
        received_at: '2026-12-20T10:00:00.000Z',
        is_read: false,
        is_flagged: true,
        has_attachments: true,
      },
    ]);
    const upgradedRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_search_items WHERE message_id = ?',
        ['msg_unified'],
      ),
    );
    expect(upgradedRow?.folder_id).toBe('fld_inbox');

    // 2C. Subsequent Unified/Mail View update (`folderId: ''`) does NOT downgrade `'fld_inbox'` back to `''`.
    await indexer.upsertSearchFromConversations(
      [
        {
          id: 'thr_unified',
          latest_message_id: 'msg_unified',
          account_id: 'acc_1',
          subject: 'Unified view digest refreshed',
          from: { name: 'Sam', address: 'sam@example.test' },
          snippet: 'Updated snippet',
          latest_at: '2026-12-20T10:05:00.000Z',
          is_read: true,
          is_flagged: true,
          has_attachments: true,
        },
      ],
      { folderId: '' },
    );
    const preservedRow = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly folder_id: string; readonly snippet: string }>(
        'SELECT folder_id, snippet FROM mail_search_items WHERE message_id = ?',
        ['msg_unified'],
      ),
    );
    expect(preservedRow).toEqual({
      folder_id: 'fld_inbox',
      snippet: 'Updated snippet',
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Retention cap (tie-breaking + default 5,000-row cap) & never fencing evicted IDs
  // ---------------------------------------------------------------------------

  it('enforces retention cap ordering (date_ms DESC, indexed_at DESC, message_id ASC) and enforces default 5,000-row cap without fencing evicted IDs', async () => {
    const { harness, indexer, search } = await setup();

    // 3A. Deterministic tie-breaking with small cap = 2.
    await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_b',
          threadId: 'thr_b',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Tiebreak beta',
          date: '2026-12-20T10:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_a',
          threadId: 'thr_a',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Tiebreak alpha',
          date: '2026-12-20T10:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_c',
          threadId: 'thr_c',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Tiebreak gamma',
          date: '2026-12-20T10:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { maxMailItems: 2, now: '2026-12-20T12:00:00.000Z' },
    );
    // Same date_ms & indexed_at -> message_id ASC keeps `msg_a` and `msg_b`, evicts `msg_c`.
    const tieHits = await search.searchMail('tiebreak');
    expect(tieHits.map((h) => h.messageId).sort()).toEqual(['msg_a', 'msg_b']);

    // Clear table and test the real DEFAULT_MAIL_SEARCH_RETENTION_CAP (5,000 rows).
    await harness.cache.withTransaction(async (tx) => {
      await tx.run('DELETE FROM mail_search_items');
    });

    expect(DEFAULT_MAIL_SEARCH_RETENTION_CAP).toBe(5_000);
    const totalToInsert = DEFAULT_MAIL_SEARCH_RETENTION_CAP + 20;
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    const bulkItems: MailSearchItemInput[] = [];
    for (let i = 0; i < totalToInsert; i += 1) {
      const padded = String(i).padStart(5, '0');
      bulkItems.push({
        messageId: `msg_${padded}`,
        threadId: `thr_${padded}`,
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: i === 0 ? 'Oldestcapvictim sentinel' : `Bulk mail ${padded}`,
        snippet: `Body ${padded}`,
        date: new Date(baseMs + i * 60_000).toISOString(),
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      });
    }

    // Use a larger chunkSize here so the 5,020-row Node SQLite test stays fast while still chunked.
    const bulkRes = await indexer.upsertSearchItems(bulkItems, {
      chunkSize: 500,
      now: '2026-12-20T12:00:00.000Z',
    });

    expect(bulkRes.ok).toBe(true);
    expect(bulkRes.writtenCount).toBe(totalToInsert);
    expect(bulkRes.evictedByCapCount).toBe(20);
    expect(bulkRes.chunksCommitted).toBe(Math.ceil(totalToInsert / 500));

    const remainingCount = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>('SELECT COUNT(*) AS count FROM mail_search_items'),
    );
    expect(Number(remainingCount?.count)).toBe(DEFAULT_MAIL_SEARCH_RETENTION_CAP);

    // Oldest 20 rows (msg_00000 .. msg_00019) evicted from both table and FTS5.
    expect(await search.searchMail('Oldestcapvictim')).toEqual([]);

    // Retention cap eviction MUST NEVER fence evicted IDs.
    expect(harness.core.fences.sizeForApp('mail')).toBe(0);

    // A cap-evicted ID can be re-indexed on demand immediately afterward.
    const reindexRes = await indexer.upsertSearchItems([
      {
        messageId: 'msg_00000',
        threadId: 'thr_00000',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Oldestcapvictim reloaded',
        snippet: 'Loaded on demand',
        date: new Date(baseMs + (totalToInsert + 10) * 60_000).toISOString(),
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    expect(reindexRes.ok).toBe(true);
    expect(reindexRes.writtenCount).toBe(1);
    expect((await search.searchMail('Oldestcapvictim')).map((h) => h.messageId)).toEqual([
      'msg_00000',
    ]);
  });

  // ---------------------------------------------------------------------------
  // 4. useFtsLane serialization, rebuild generation, parent-aware fences,
  //    write-order epochs, and disk-full containment
  // ---------------------------------------------------------------------------

  it('serializes on the shared FTS5 lane (useFtsLane: true) and skips stale rebuild generations', async () => {
    const { harness, indexer, search } = await setup();

    // 4A. Hold `serializeCacheFtsWrite` to prove `upsertSearchItems` waits on `useFtsLane: true`.
    const ftsGate = createDeferred<void>();
    const ftsEntered = createDeferred<void>();
    const order: string[] = [];

    const externalFts = serializeCacheFtsWrite(harness.cache, async () => {
      order.push('external_fts_start');
      ftsEntered.resolve();
      await ftsGate.promise;
      order.push('external_fts_end');
    });

    await ftsEntered.promise;

    const indexPromise = indexer
      .upsertSearchItems([
        {
          messageId: 'msg_lane',
          threadId: 'thr_lane',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Queued behind FTS lane',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ])
      .then((res) => {
        order.push('mail_search_done');
        return res;
      });

    await flushMicrotasks();
    expect(order).toEqual(['external_fts_start']);

    ftsGate.resolve();
    const [, indexRes] = await Promise.all([externalFts, indexPromise]);
    expect(indexRes.ok).toBe(true);
    expect(order).toEqual(['external_fts_start', 'external_fts_end', 'mail_search_done']);
    expect((await search.searchMail('Queued behind FTS')).map((h) => h.messageId)).toEqual([
      'msg_lane',
    ]);

    // 4B. Pre-rebuild `expectedGeneration` skips search writes after `cache.rebuild()`.
    const preGen = harness.core.queue.captureGeneration();
    await harness.cache.rebuild();

    const staleRes = await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_pre_rebuild',
          threadId: 'thr_pre',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Should never commit',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { expectedGeneration: preGen },
    );
    expect(staleRes).toMatchObject({
      ok: false,
      writtenCount: 0,
      chunksCommitted: 0,
      stoppedReason: 'stale_generation',
    });
    expect(await search.searchMail('Should never commit')).toEqual([]);
  });

  it('enforces parent-aware mail tombstone fences and write-order epochs without blocking message detail writes', async () => {
    const { harness, writer, indexer, search } = await setup();

    // 4C. Parent-aware `'mail'` tombstone fences (message, thread, folder, account).
    const fetchToken = harness.core.fences.captureFetchToken();
    harness.core.fences.fenceId('mail', 'msg_fenced');
    harness.core.fences.fenceId('mail', 'thr_fenced');
    harness.core.fences.fenceId('mail', 'fld_fenced');
    harness.core.fences.fenceId('mail', 'acc_fenced');

    const fencedRes = await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_fenced',
          threadId: 'thr_ok',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Fenced message',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_fenced_thread',
          threadId: 'thr_fenced',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Fenced thread',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_fenced_folder',
          threadId: 'thr_ok',
          accountId: 'acc_ok',
          folderId: 'fld_fenced',
          subject: 'Fenced folder',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_fenced_account',
          threadId: 'thr_ok',
          accountId: 'acc_fenced',
          folderId: '',
          subject: 'Fenced account folderless',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_alive',
          threadId: 'thr_ok',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Surviving unfenced mail',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: fetchToken },
    );

    expect(fencedRes).toMatchObject({
      ok: true,
      writtenCount: 1,
      skippedFencedCount: 4,
      skippedStaleCount: 0,
    });
    expect((await search.searchMail('Surviving')).map((h) => h.messageId)).toEqual(['msg_alive']);
    expect(await search.searchMail('Fenced')).toEqual([]);

    // 4D. Write-order epochs: older search write cannot overwrite newer search write,
    //     AND a conversation search write does NOT block a concurrent message detail upsert.
    const detailFetchToken = harness.core.fences.captureFetchToken();
    const listFetchToken = harness.core.fences.captureFetchToken();

    await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_race',
          threadId: 'thr_race',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Newer list subject',
          snippet: 'Newer snippet',
          date: '2026-12-20T11:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: listFetchToken },
    );

    // Slower older search write is skipped as stale.
    const staleSearchRes = await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_race',
          threadId: 'thr_race',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Older stale subject',
          snippet: 'Older snippet',
          date: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: detailFetchToken },
    );
    expect(staleSearchRes).toMatchObject({
      ok: true,
      writtenCount: 0,
      skippedStaleCount: 1,
    });
    expect((await search.searchMail('Newer')).map((h) => h.messageId)).toEqual(['msg_race']);
    expect(await search.searchMail('Older')).toEqual([]);

    // Concurrent `upsertMessages` with `detailFetchToken` still writes `detail_json` cleanly!
    const detailWriteRes = await writer.upsertMessages(
      [
        {
          messageId: 'msg_race',
          threadId: 'thr_race',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          dateIso: '2026-12-20T10:00:00.000Z',
          detail: { id: 'msg_race', body_text: 'Full body loaded' },
        },
      ],
      { writeToken: detailFetchToken },
    );
    expect(detailWriteRes).toMatchObject({
      ok: true,
      writtenCount: 1,
      skippedStaleCount: 0,
    });

    // M1 reverse ordering 1: A newer conversation list commit (T2) must NOT drop search indexing
    // for an earlier message fetch (T1) in the same thread.
    const msgFetchT1 = harness.core.fences.captureFetchToken();
    const convListT2 = harness.core.fences.captureFetchToken();

    await writer.upsertConversations(
      [
        {
          threadId: 'thr_m1',
          accountId: 'acc_ok',
          primaryFolderId: 'fld_ok',
          folderIds: ['fld_ok'],
          subject: 'M1 thread',
          latestAt: '2026-12-20T12:00:00.000Z',
        },
      ],
      { writeToken: convListT2 },
    );

    const earlierMsgSearchRes = await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_m1_older_in_thread',
          threadId: 'thr_m1',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Older reply searchable',
          date: '2026-12-20T11:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: msgFetchT1 },
    );
    expect(earlierMsgSearchRes).toMatchObject({
      ok: true,
      writtenCount: 1,
      skippedStaleCount: 0,
    });
    expect((await search.searchMail('Older reply searchable')).map((h) => h.messageId)).toEqual([
      'msg_m1_older_in_thread',
    ]);

    // M1 reverse ordering 2: A newer bulk message detail commit (T2, without indexing search)
    // must NOT drop an earlier list's search row (T1) for that message.
    const listT1 = harness.core.fences.captureFetchToken();
    const detailT2 = harness.core.fences.captureFetchToken();

    await writer.upsertMessages(
      [
        {
          messageId: 'msg_m1_detail_first',
          threadId: 'thr_m1_b',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          dateIso: '2026-12-20T12:00:00.000Z',
          detail: { id: 'msg_m1_detail_first', body_text: 'Detail committed first' },
        },
      ],
      { writeToken: detailT2 },
    );

    const listSearchAfterDetail = await indexer.upsertSearchItems(
      [
        {
          messageId: 'msg_m1_detail_first',
          threadId: 'thr_m1_b',
          accountId: 'acc_ok',
          folderId: 'fld_ok',
          subject: 'Indexed after detail commit',
          date: '2026-12-20T12:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ],
      { writeToken: listT1 },
    );
    expect(listSearchAfterDetail).toMatchObject({
      ok: true,
      writtenCount: 1,
      skippedStaleCount: 0,
    });
    expect(
      (await search.searchMail('Indexed after detail commit')).map((h) => h.messageId),
    ).toEqual(['msg_m1_detail_first']);
  });

  it('contains SQLITE_FULL errors in stateless and per-run DiskFullGuard chunked FTS5 writes', async () => {
    const { harness, indexer, search } = await setup();

    // 1. Stateless disk-full error notifies `onDiskFull` and recovers on next write.
    const statelessErr = makeSqliteFullError();
    harness.sqlite.failNextTransaction(statelessErr);
    const statelessRes = await indexer.upsertSearchItems([
      {
        messageId: 'msg_df_1',
        threadId: 'thr_df_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Disk full transient',
        date: '2026-12-20T10:00:00.000Z',
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    expect(statelessRes).toMatchObject({
      ok: false,
      writtenCount: 0,
      chunksCommitted: 0,
      stoppedReason: 'disk_full',
      error: statelessErr,
    });
    expect(harness.diskFullErrors).toContain(statelessErr);

    // Subsequent write succeeds cleanly.
    const recoveredRes = await indexer.upsertSearchItems([
      {
        messageId: 'msg_df_1',
        threadId: 'thr_df_1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Recovered after full disk',
        date: '2026-12-20T10:00:00.000Z',
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    expect(recoveredRes.ok).toBe(true);
    expect((await search.searchMail('Recovered')).map((h) => h.messageId)).toEqual(['msg_df_1']);

    // 2. Per-run `DiskFullGuard` stops mid-chunk (chunk 1 commits, chunk 2 halts).
    const guard = createDiskFullGuard();
    const chunk2TxNum = harness.sqlite.getTransactionCount() + 2;
    const perRunErr = makeSqliteFullError();
    harness.sqlite.failOnTransactionNumber(chunk2TxNum, perRunErr);

    const chunkedItems: MailSearchItemInput[] = [
      {
        messageId: 'msg_c1',
        threadId: 'thr_c1',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Chunk one survives',
        date: '2026-12-20T11:00:00.000Z',
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
      {
        messageId: 'msg_c2',
        threadId: 'thr_c2',
        accountId: 'acc_1',
        folderId: 'fld_inbox',
        subject: 'Chunk two stopped',
        date: '2026-12-20T11:01:00.000Z',
        isRead: false,
        isStarred: false,
        hasAttachments: false,
      },
    ];

    const chunkedRes = await indexer.upsertSearchItems(chunkedItems, {
      chunkSize: 1,
      maxMailItems: 1,
      diskFullGuard: guard,
    });
    expect(chunkedRes).toMatchObject({
      ok: false,
      writtenCount: 1,
      chunksCommitted: 1,
      evictedByCapCount: 1, // L2: retention cap ran on chunk 1 even though chunk 2 halted on disk_full!
      stoppedReason: 'disk_full',
      error: perRunErr,
    });
    expect(guard.isDiskFull()).toBe(true);
    expect((await search.searchMail('Chunk one survives')).map((h) => h.messageId)).toEqual([
      'msg_c1',
    ]);
    expect(await search.searchMail('Chunk two stopped')).toEqual([]);
    // L2: Verify table count did not exceed `maxMailItems: 1` after mid-run stop.
    const countAfterStop = await harness.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>('SELECT COUNT(*) AS count FROM mail_search_items'),
    );
    expect(Number(countAfterStop?.count)).toBe(1);

    // L3: Empty batches still report `disk_full` when `diskFullGuard` has already tripped.
    expect(await indexer.upsertSearchItems([], { diskFullGuard: guard })).toMatchObject({
      ok: false,
      writtenCount: 0,
      stoppedReason: 'disk_full',
      error: perRunErr,
    });
    expect(
      await indexer.upsertSearchFromConversations([], { folderId: '', diskFullGuard: guard }),
    ).toMatchObject({
      ok: false,
      writtenCount: 0,
      stoppedReason: 'disk_full',
      error: perRunErr,
    });
    expect(await indexer.upsertSearchFromMessages([], { diskFullGuard: guard })).toMatchObject({
      ok: false,
      writtenCount: 0,
      stoppedReason: 'disk_full',
      error: perRunErr,
    });
  });
});
