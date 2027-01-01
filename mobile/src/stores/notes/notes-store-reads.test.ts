/** @jest-environment node */
import type { NoteDraft } from '@outpost/notes-editor-core/session';

import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  OFFLINE_NOTE_PREVIEW_CHARS,
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  noteRecoveryDraftKey,
  type NoteFolderList,
  type ScratchpadDocument,
} from '../../notes';
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import { writeCacheValueEnvelopeTx } from '../core/cache-values';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createTombstoneFenceRegistry } from '../core/tombstone-fence';
import {
  readFolderTreeSnapshotFromStore,
  readLastNoteIdFromStore,
  readLastScopeFromStore,
  readNoteForLinkLookupFromStore,
  readNoteFromStore,
  readOfflineSummariesFromStore,
  readRecoveryDraftFromStore,
  readScratchpadFromStore,
  readStorageUsageFromStore,
} from './notes-reads';
import {
  createNotesScratchpadAndDraftOperations,
  createScratchpadOfflineCacheInStore,
  writeScratchpadInStore,
} from './notes-scratchpad-drafts';
import {
  NOTES_DEFAULT_WRITE_LANE,
  evictNotesByFolderTx,
  evictNotesTx,
  evictOfflineNotesToBudgetTx,
  readExistingNoteMetadataByIdsTx,
  readOfflineNoteRowTx,
  readOfflineNotesUsageTx,
  runNotesFtsTransaction,
  setNotesPinnedTx,
  touchNoteOpenedTx,
  upsertNotesOfflineTextTx,
  type NoteOfflineUpsertInput,
} from './notes-sqlite';
import {
  DEFAULT_NOTES_METADATA_WRITE_ORDER_MAX_ENTRIES,
  DEFAULT_NOTES_WRITE_ORDER_MAX_ENTRIES,
  NOTES_FOLDERS_METADATA_KEY,
  NOTES_SCRATCHPAD_METADATA_KEY,
  createNotesWriteOrderTracker,
  filterWriteEligibleNotes,
} from './notes-write-epoch';

function makeNoteInput(
  overrides: Partial<NoteOfflineUpsertInput> & Pick<NoteOfflineUpsertInput, 'noteId'>,
): NoteOfflineUpsertInput {
  return {
    title: overrides.title ?? `Note ${overrides.noteId}`,
    name: overrides.name ?? `${overrides.noteId}.md`,
    path: overrides.path ?? `/Notes/${overrides.noteId}.md`,
    relPath: overrides.relPath ?? `${overrides.noteId}.md`,
    parentId: overrides.parentId ?? 'fld_notes',
    noteFolderId: overrides.noteFolderId ?? 'fld_notes',
    inNoteFolder: overrides.inNoteFolder ?? true,
    pinned: overrides.pinned ?? false,
    tags: overrides.tags ?? [],
    headings: overrides.headings ?? [],
    content: overrides.content ?? `Body for ${overrides.noteId}`,
    etag: overrides.etag ?? `etag_${overrides.noteId}`,
    modifiedAt: overrides.modifiedAt ?? '2026-04-01T12:00:00.000Z',
    lastOpenedMs: overrides.lastOpenedMs ?? 0,
    ...overrides,
  };
}

describe('Notes write-order epoch tracker (ADR-0036)', () => {
  it('tracks bounded per-Note-ID and metadata-key epochs, isolates separate instances, and filters fenced/stale writes', () => {
    expect(DEFAULT_NOTES_WRITE_ORDER_MAX_ENTRIES).toBe(4_096);
    expect(DEFAULT_NOTES_METADATA_WRITE_ORDER_MAX_ENTRIES).toBe(1_024);
    expect(NOTES_FOLDERS_METADATA_KEY).toBe(NOTES_FOLDERS_SNAPSHOT_KEY);
    expect(NOTES_SCRATCHPAD_METADATA_KEY).toBe(SCRATCHPAD_OFFLINE_CACHE_KEY);

    const trackerA = createNotesWriteOrderTracker({ maxEntries: 3, maxMetadataEntries: 2 });
    const trackerB = createNotesWriteOrderTracker({ maxEntries: 3, maxMetadataEntries: 2 });
    const fencesA = createTombstoneFenceRegistry();

    const oldListingToken = fencesA.captureFetchToken(); // 1
    const newerSaveToken = fencesA.captureFetchToken(); // 2
    const newestFetchToken = fencesA.captureFetchToken(); // 3

    // Before commit, neither token is stale.
    expect(trackerA.isStale('nte_1', oldListingToken)).toBe(false);
    expect(trackerA.getCommittedToken('nte_1')).toBeUndefined();

    // Commit newer save for nte_1 on trackerA only.
    trackerA.recordCommitted(['nte_1'], newerSaveToken);
    expect(trackerA.getCommittedToken('nte_1')).toBe(newerSaveToken);
    expect(trackerA.isStale('nte_1', oldListingToken)).toBe(true);
    expect(trackerA.isStale('nte_1', newerSaveToken)).toBe(false);
    expect(trackerA.isStale('nte_1', newestFetchToken)).toBe(false);

    // Never downgrades an already-committed higher token.
    trackerA.recordCommitted(['nte_1'], oldListingToken);
    expect(trackerA.getCommittedToken('nte_1')).toBe(newerSaveToken);

    // Separate store instance (`trackerB`) shares zero state (ADR-0036).
    expect(trackerB.getCommittedToken('nte_1')).toBeUndefined();
    expect(trackerB.isStale('nte_1', oldListingToken)).toBe(false);

    // Bounded LRU cap evicts least-recently-used ID and raises evictedFloorToken.
    trackerA.recordCommitted(['nte_2'], newerSaveToken);
    trackerA.recordCommitted(['nte_3'], newerSaveToken);
    // Refresh nte_1 so nte_2 becomes least recently used.
    trackerA.recordCommitted(['nte_1'], newestFetchToken);
    trackerA.recordCommitted(['nte_4'], newestFetchToken);
    expect(trackerA.size()).toBe(3);
    expect(trackerA.getCommittedToken('nte_2')).toBeUndefined();
    expect(trackerA.getCommittedToken('nte_1')).toBe(newestFetchToken);
    expect(trackerA.getCommittedToken('nte_3')).toBe(newerSaveToken);
    expect(trackerA.getCommittedToken('nte_4')).toBe(newestFetchToken);
    expect(trackerA.isStale('nte_2', oldListingToken)).toBe(true);
    expect(trackerA.isStale('nte_2', newerSaveToken)).toBe(false);
    expect(trackerA.isStale('nte_3', newerSaveToken)).toBe(false);

    const postEvictToken = fencesA.captureFetchToken(); // 4
    trackerA.recordCommitted(['nte_5'], postEvictToken); // evicts nte_3 (token 2)
    trackerA.recordCommitted(['nte_6'], postEvictToken); // evicts nte_1 (token 3) => floor = 3
    expect(trackerA.isStale('nte_2', newerSaveToken)).toBe(true);
    expect(trackerA.isStale('nte_4', newestFetchToken)).toBe(false);
    expect(trackerB.isStale('nte_2', newerSaveToken)).toBe(false);

    // Metadata-key epochs protect both `notes.folders_snapshot` and `notes.scratchpad.document`.
    trackerA.recordMetadataCommitted(NOTES_FOLDERS_SNAPSHOT_KEY, newerSaveToken);
    trackerA.recordMetadataCommitted(SCRATCHPAD_OFFLINE_CACHE_KEY, newerSaveToken);
    expect(trackerA.metadataSize()).toBe(2);
    expect(trackerA.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, oldListingToken)).toBe(true);
    expect(trackerA.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, newerSaveToken)).toBe(false);
    expect(trackerA.isMetadataStale(SCRATCHPAD_OFFLINE_CACHE_KEY, oldListingToken)).toBe(true);
    expect(trackerA.isMetadataStale(SCRATCHPAD_OFFLINE_CACHE_KEY, newestFetchToken)).toBe(false);

    // Never downgrades metadata token.
    trackerA.recordMetadataCommitted(SCRATCHPAD_OFFLINE_CACHE_KEY, oldListingToken);
    expect(trackerA.getMetadataCommittedToken(SCRATCHPAD_OFFLINE_CACHE_KEY)).toBe(newerSaveToken);

    // Metadata LRU eviction raises metadata floor without affecting separate trackerB.
    trackerA.recordMetadataCommitted('notes.extra_meta', newestFetchToken);
    expect(trackerA.metadataSize()).toBe(2);
    expect(trackerA.getMetadataCommittedToken(NOTES_FOLDERS_SNAPSHOT_KEY)).toBeUndefined();
    expect(trackerA.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, oldListingToken)).toBe(true);
    expect(trackerA.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, newerSaveToken)).toBe(false);
    expect(trackerB.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, oldListingToken)).toBe(false);

    // Combined `'notes'` tombstone fence + write-order eligibility filter.
    const batchToken = fencesA.captureFetchToken(); // 5
    fencesA.fenceId('notes', 'nte_fenced'); // 6
    const afterBatchToken = fencesA.captureFetchToken(); // 7
    trackerA.recordCommitted(['nte_stale'], afterBatchToken);

    const eligibility = filterWriteEligibleNotes({
      items: [{ id: 'nte_ok' }, { id: 'nte_fenced' }, { id: 'nte_stale' }, { id: '   ' }],
      writeToken: batchToken,
      fences: fencesA,
      writeOrder: trackerA,
      extractId: (item) => item.id,
    });
    expect(eligibility.kept.map((i) => i.id)).toEqual(['nte_ok']);
    expect(eligibility.fencedDropped.map((i) => i.id)).toEqual(['nte_fenced']);
    expect(eligibility.staleDropped.map((i) => i.id)).toEqual(['nte_stale']);

    // `clear(noteId)` drops only that ID; `clear()` resets all per-ID, metadata, and floors.
    trackerA.clear('nte_stale');
    expect(trackerA.getCommittedToken('nte_stale')).toBeUndefined();
    trackerA.clear();
    expect(trackerA.size()).toBe(0);
    expect(trackerA.metadataSize()).toBe(0);
    expect(trackerA.isStale('nte_2', oldListingToken)).toBe(false);
    expect(trackerA.isMetadataStale(NOTES_FOLDERS_SNAPSHOT_KEY, oldListingToken)).toBe(false);
  });
});

describe('Notes SQLite inline primitives & ADR-0036 LRU eviction', () => {
  let env: StoreCoreTestContext;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('executes inline SQL inside useFtsLane transactions, interleaves safely with serializeCacheFtsWrite, and populates FTS5 triggers', async () => {
    const ftsBlocker = createDeferred<void>();
    const order: string[] = [];

    // Hold the shared FTS lane externally to prove `runNotesFtsTransaction` waits on it
    // without deadlocking or calling flat `search-index` helpers inside the lane.
    const legacyWriter = serializeCacheFtsWrite(env.cache, async () => {
      order.push('legacy:start');
      await ftsBlocker.promise;
      order.push('legacy:end');
    });
    await flushMicrotasks();

    const storeWrite = runNotesFtsTransaction(
      env.core,
      async (tx) => {
        order.push('notes:tx');
        return upsertNotesOfflineTextTx(
          tx,
          [
            makeNoteInput({
              noteId: 'nte_1',
              title: 'Architecture Plan',
              tags: ['#Roadmap/Q2', 'roadmap/q2', '  Design  '],
              headings: [{ level: 1, text: 'Overview' }],
              content: 'Offline SQLite FTS5 indexing body',
              lastOpenedMs: 5_000,
            }),
          ],
          { now: '2026-04-02T10:00:00.000Z' },
        );
      },
      { laneKey: NOTES_DEFAULT_WRITE_LANE },
    );

    await flushMicrotasks();
    expect(order).toEqual(['legacy:start']);

    ftsBlocker.resolve();
    const [, outcome] = await Promise.all([legacyWriter, storeWrite]);
    expect(order).toEqual(['legacy:start', 'legacy:end', 'notes:tx']);
    expect(outcome.ok).toBe(true);

    // Re-upserting with lower lastOpenedMs preserves the higher existing last_opened_ms.
    const second = await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [
        makeNoteInput({
          noteId: 'nte_1',
          title: 'Architecture Plan',
          content: 'Updated body',
          lastOpenedMs: 1_000,
        }),
      ]),
    );
    expect(second.ok).toBe(true);

    const row = await env.cache.withDatabase((db) => readOfflineNoteRowTx(db, 'nte_1'));
    expect(row?.lastOpenedMs).toBe(5_000);
    expect(row?.content).toBe('Updated body');

    // Verify FTS5 trigger indexed the updated body directly via SQLite triggers.
    const ftsRow = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM notes_search_fts WHERE notes_search_fts MATCH 'updated'`,
      ),
    );
    expect(Number(ftsRow?.count ?? 0)).toBe(1);

    // Touch opened monotonically advances last_opened_ms and never regresses it.
    const touchedUp = await runNotesFtsTransaction(env.core, (tx) =>
      touchNoteOpenedTx(tx, 'nte_1', 9_000),
    );
    expect(touchedUp).toEqual({ ok: true, skipped: false, value: true });
    await runNotesFtsTransaction(env.core, (tx) => touchNoteOpenedTx(tx, 'nte_1', 2_000));
    const afterTouch = await env.cache.withDatabase((db) => readOfflineNoteRowTx(db, 'nte_1'));
    expect(afterTouch?.lastOpenedMs).toBe(9_000);

    // Existing metadata lookup returns persisted fields for hydration/replay checks.
    const metaMap = await env.cache.withDatabase((db) =>
      readExistingNoteMetadataByIdsTx(db, ['nte_1', 'nte_missing']),
    );
    expect(metaMap.size).toBe(1);
    expect(metaMap.get('nte_1')).toMatchObject({
      noteId: 'nte_1',
      pinned: false,
      lastOpenedMs: 9_000,
    });
  });

  it('evicts offline notes to budget in exact ADR-0036 order (last_opened_ms ASC, modified_ms ASC, note_id DESC) without fencing or clearing recents', async () => {
    // Seed a recent_opened_items row for nte_unopened_old to prove LRU eviction never touches recents.
    await env.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_unopened_old', 'notes', 'nte_unopened_old', 'Unopened Old', '2026-04-01T00:00:00.000Z')`,
      );
      await upsertNotesOfflineTextTx(tx, [
        // Never opened, oldest modified -> evicted 1st
        makeNoteInput({
          noteId: 'nte_unopened_old',
          content: 'a'.repeat(100),
          modifiedAt: '2026-04-01T08:00:00.000Z',
          lastOpenedMs: 0,
        }),
        // Never opened, same modified timestamp tie-breaker: note_id DESC ('nte_tie_z' evicted before 'nte_tie_a')
        makeNoteInput({
          noteId: 'nte_tie_a',
          content: 'b'.repeat(100),
          modifiedAt: '2026-04-01T09:00:00.000Z',
          lastOpenedMs: 0,
        }),
        makeNoteInput({
          noteId: 'nte_tie_z',
          content: 'c'.repeat(100),
          modifiedAt: '2026-04-01T09:00:00.000Z',
          lastOpenedMs: 0,
        }),
        // Opened earlier -> evicted after all never-opened rows
        makeNoteInput({
          noteId: 'nte_opened_older',
          content: 'd'.repeat(100),
          modifiedAt: '2026-04-01T12:00:00.000Z',
          lastOpenedMs: 1_000,
        }),
        // Opened most recently -> kept!
        makeNoteInput({
          noteId: 'nte_opened_recent',
          content: 'e'.repeat(100),
          modifiedAt: '2026-04-01T07:00:00.000Z',
          lastOpenedMs: 5_000,
        }),
      ]);
    });

    // Cap at 100 bytes -> must evict 4 rows in strict ADR-0036 order, keeping only nte_opened_recent.
    const outcome = await runNotesFtsTransaction(env.core, (tx) =>
      evictOfflineNotesToBudgetTx(tx, 100),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.evictedIds).toEqual([
      'nte_unopened_old',
      'nte_tie_z',
      'nte_tie_a',
      'nte_opened_older',
    ]);
    expect(outcome.value.remainingBytes).toBe(100);

    // LRU eviction never fences evicted IDs and never deletes recent_opened_items.
    expect(env.core.fences.sizeForApp('notes')).toBe(0);
    const recentCount = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM recent_opened_items WHERE pillar = 'notes' AND item_id = 'nte_unopened_old'`,
      ),
    );
    expect(Number(recentCount?.count ?? 0)).toBe(1);

    const usage = await env.cache.withDatabase((db) => readOfflineNotesUsageTx(db, 1_024));
    expect(usage).toEqual({ totalBytes: 100, noteCount: 1, maxBytes: 1_024 });
  });

  it('evicts notes and folder children atomically with recent_opened_items and toggles pinned in place', async () => {
    await runNotesFtsTransaction(env.core, async (tx) => {
      await upsertNotesOfflineTextTx(tx, [
        makeNoteInput({ noteId: 'nte_a', noteFolderId: 'fld_1', pinned: false }),
        makeNoteInput({ noteId: 'nte_b', noteFolderId: 'fld_2', pinned: false }),
        makeNoteInput({ noteId: 'nte_c', noteFolderId: 'fld_2', pinned: true }),
      ]);
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_a', 'notes', 'nte_a', 'A', '2026-04-01T00:00:00.000Z'),
                ('notes:nte_b', 'notes', 'nte_b', 'B', '2026-04-01T00:00:00.000Z'),
                ('drive:nte_a', 'drive', 'nte_a', 'Drive Same ID', '2026-04-01T00:00:00.000Z')`,
      );
    });

    // Pin nte_a in place.
    const pinOutcome = await runNotesFtsTransaction(env.core, (tx) =>
      setNotesPinnedTx(tx, ['nte_a'], true),
    );
    expect(pinOutcome).toEqual({ ok: true, skipped: false, value: 1 });
    expect((await env.cache.withDatabase((db) => readOfflineNoteRowTx(db, 'nte_a')))?.pinned).toBe(
      true,
    );

    // Evict nte_a -> removes notes recent_opened_items (preserving drive pillar row) and notes_offline_text.
    const evictOne = await runNotesFtsTransaction(env.core, (tx) => evictNotesTx(tx, ['nte_a']));
    expect(evictOne).toEqual({
      ok: true,
      skipped: false,
      value: { notesDeleted: 1, recentItemsRemoved: 1 },
    });

    const driveRecent = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM recent_opened_items WHERE pillar = 'drive' AND item_id = 'nte_a'`,
      ),
    );
    expect(Number(driveRecent?.count ?? 0)).toBe(1);

    // Evict with clearRecents: false deletes the note row while preserving recent_opened_items.
    await runNotesFtsTransaction(env.core, async (tx) => {
      await upsertNotesOfflineTextTx(tx, [makeNoteInput({ noteId: 'nte_keep_recent' })]);
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_keep_recent', 'notes', 'nte_keep_recent', 'Keep Recent', '2026-04-01T00:00:00.000Z')`,
      );
    });
    const evictKeepRecent = await runNotesFtsTransaction(env.core, (tx) =>
      evictNotesTx(tx, ['nte_keep_recent'], { clearRecents: false }),
    );
    expect(evictKeepRecent).toEqual({
      ok: true,
      skipped: false,
      value: { notesDeleted: 1, recentItemsRemoved: 0 },
    });
    const keptRecentCount = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM recent_opened_items WHERE pillar = 'notes' AND item_id = 'nte_keep_recent'`,
      ),
    );
    expect(Number(keptRecentCount?.count ?? 0)).toBe(1);

    // Evict by folder fld_2 -> discovers both nte_b and nte_c, clears recents and notes.
    const evictFolder = await runNotesFtsTransaction(env.core, (tx) =>
      evictNotesByFolderTx(tx, 'fld_2'),
    );
    expect(evictFolder.ok).toBe(true);
    if (!evictFolder.ok) return;
    expect([...evictFolder.value.affectedNoteIds].sort()).toEqual(['nte_b', 'nte_c']);
    expect(evictFolder.value.notesDeleted).toBe(2);
    expect(evictFolder.value.recentItemsRemoved).toBe(1);
  });

  it('discards stale pre-rebuild transactions and contains transient disk-full errors without latching the session', async () => {
    const staleGen = env.core.queue.captureGeneration();
    await env.cache.rebuild();

    const staleOutcome = await runNotesFtsTransaction(
      env.core,
      (tx) => upsertNotesOfflineTextTx(tx, [makeNoteInput({ noteId: 'nte_stale_gen' })]),
      { expectedGeneration: staleGen },
    );
    expect(staleOutcome).toEqual({ ok: false, skipped: true, reason: 'stale_generation' });
    expect(await env.cache.withDatabase((db) => readOfflineNoteRowTx(db, 'nte_stale_gen'))).toBeNull();

    // Transient disk-full error skips cleanly and notifies onDiskFull without permanently latching.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const diskFullOutcome = await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [makeNoteInput({ noteId: 'nte_disk_full' })]),
    );
    expect(diskFullOutcome.ok).toBe(false);
    if (!diskFullOutcome.ok) {
      expect(diskFullOutcome.reason).toBe('disk_full');
    }
    expect(env.diskFullErrors).toHaveLength(1);

    // Next write succeeds once disk space returns.
    const recoveredOutcome = await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [makeNoteInput({ noteId: 'nte_recovered' })]),
    );
    expect(recoveredOutcome.ok).toBe(true);
    expect(
      (await env.cache.withDatabase((db) => readOfflineNoteRowTx(db, 'nte_recovered')))?.noteId,
    ).toBe('nte_recovered');
  });
});

function makeNoteDraft(noteId: string, content: string): NoteDraft {
  return {
    base: {
      id: noteId,
      name: `${noteId}.md`,
      title: `Note ${noteId}`,
      path: `/Notes/${noteId}.md`,
      rel_path: `${noteId}.md`,
      parent_id: 'fld_notes',
      note_folder_id: 'fld_notes',
      in_note_folder: true,
      content: 'Base content',
      size_bytes: 12,
      etag: 'etag_base',
      modified_at: '2026-04-01T12:00:00.000Z',
    },
    content,
    conflicted: false,
  };
}

describe('Notes frame-1 local SQLite reads & legacy bare-value fallback', () => {
  let env: StoreCoreTestContext;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('reads offline summaries with 600-char prefix, in_note_folder=1 filter, and pinned/modified/id ordering', async () => {
    const longBody = 'x'.repeat(1_200);
    await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [
        makeNoteInput({
          noteId: 'nte_unpinned_new',
          title: 'Unpinned New',
          pinned: false,
          modifiedAt: '2026-04-03T10:00:00.000Z',
          content: longBody,
          tags: ['alpha', 'beta'],
        }),
        makeNoteInput({
          noteId: 'nte_pinned_old',
          title: 'Pinned Old',
          pinned: true,
          modifiedAt: '2026-04-01T10:00:00.000Z',
          content: 'Short pinned body',
        }),
        makeNoteInput({
          noteId: 'nte_pinned_new',
          title: 'Pinned New',
          pinned: true,
          modifiedAt: '2026-04-02T10:00:00.000Z',
          content: 'Newer pinned body',
        }),
        makeNoteInput({
          noteId: 'nte_outside_folder',
          title: 'Outside Notes Folder',
          inNoteFolder: false,
          pinned: true,
          modifiedAt: '2026-04-05T10:00:00.000Z',
          content: 'Drive markdown outside Notes tree',
        }),
      ]),
    );

    const summaries = await readOfflineSummariesFromStore({ cache: env.cache });
    expect(summaries.map((s) => s.noteId)).toEqual([
      'nte_pinned_new',
      'nte_pinned_old',
      'nte_unpinned_new',
    ]);
    expect(summaries[2]?.contentPrefix).toHaveLength(OFFLINE_NOTE_PREVIEW_CHARS);
    expect(summaries[2]?.contentBytes).toBe(1_200);
    expect(summaries[2]?.tags).toEqual(['alpha', 'beta']);

    const customSummaries = await readOfflineSummariesFromStore(
      { cache: env.cache },
      { previewChars: 24 },
    );
    expect(customSummaries[2]?.contentPrefix).toHaveLength(24);

    // Full readNote still returns the full body, even for in_note_folder=0 rows.
    const fullNote = await readNoteFromStore({ cache: env.cache }, 'nte_unpinned_new');
    expect(fullNote?.content).toHaveLength(1_200);
    const outsideNote = await readNoteFromStore({ cache: env.cache }, 'nte_outside_folder');
    expect(outsideNote?.inNoteFolder).toBe(false);
    expect(await readNoteFromStore({ cache: env.cache }, '  ')).toBeNull();
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_missing')).toBeNull();
  });

  it('resolves exact note_id and case-insensitive wikilink title/name/rel_path lookups with .md normalization and newest-match ordering', async () => {
    await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [
        makeNoteInput({
          noteId: 'nte_old_dup',
          title: 'Project Roadmap',
          name: 'Project Roadmap.md',
          path: '/Notes/Archive/Project Roadmap.md',
          relPath: 'Archive/Project Roadmap.md',
          parentId: 'fld_archive',
          inNoteFolder: true,
          modifiedAt: '2026-04-01T08:00:00.000Z',
        }),
        makeNoteInput({
          noteId: 'nte_new_dup',
          title: 'Project Roadmap',
          name: 'Project Roadmap.md',
          path: '/Notes/Active/Project Roadmap.md',
          relPath: 'Active/Project Roadmap.md',
          parentId: 'fld_active',
          inNoteFolder: true,
          modifiedAt: '2026-04-04T08:00:00.000Z',
        }),
        makeNoteInput({
          noteId: 'nte_drive_md',
          title: 'Scratch Outside',
          name: 'standalone.md',
          path: '/Docs/standalone.md',
          relPath: 'Docs/standalone.md',
          parentId: 'fld_docs',
          inNoteFolder: false,
          modifiedAt: '2026-04-02T08:00:00.000Z',
        }),
      ]),
    );

    // Exact note_id lookup
    const byId = await readNoteForLinkLookupFromStore({ cache: env.cache }, 'nte_old_dup', false);
    expect(byId).toEqual({
      noteId: 'nte_old_dup',
      title: 'Project Roadmap',
      name: 'Project Roadmap.md',
      path: '/Notes/Archive/Project Roadmap.md',
      relPath: 'Archive/Project Roadmap.md',
      parentId: 'fld_archive',
      inNoteFolder: true,
    });
    expect(
      await readNoteForLinkLookupFromStore({ cache: env.cache }, 'Project Roadmap', false),
    ).toBeNull();

    // Wikilink by title (case-insensitive, with or without .md) returns newest match first.
    const byTitle = await readNoteForLinkLookupFromStore(
      { cache: env.cache },
      'project roadmap',
      true,
    );
    expect(byTitle?.noteId).toBe('nte_new_dup');

    const byTitleMd = await readNoteForLinkLookupFromStore(
      { cache: env.cache },
      'PROJECT ROADMAP.MD',
      true,
    );
    expect(byTitleMd?.noteId).toBe('nte_new_dup');

    // Wikilink by rel_path (with leading slash & without .md) targets exact nested copy.
    const byRelPath = await readNoteForLinkLookupFromStore(
      { cache: env.cache },
      '/archive/project roadmap',
      true,
    );
    expect(byRelPath?.noteId).toBe('nte_old_dup');

    // Wikilink by name (without .md) resolves non-note-folder markdown file too.
    const byName = await readNoteForLinkLookupFromStore({ cache: env.cache }, 'STANDALONE', true);
    expect(byName).toMatchObject({
      noteId: 'nte_drive_md',
      inNoteFolder: false,
    });

    // Blank / degenerate keys return null.
    expect(await readNoteForLinkLookupFromStore({ cache: env.cache }, '   ', true)).toBeNull();
    expect(await readNoteForLinkLookupFromStore({ cache: env.cache }, '/.md', true)).toBeNull();
  });

  it('reads storage usage with default 500 MiB and custom maxBytes', async () => {
    expect(await readStorageUsageFromStore({ cache: env.cache })).toEqual({
      totalBytes: 0,
      noteCount: 0,
      maxBytes: DEFAULT_OFFLINE_NOTES_MAX_BYTES,
    });

    await runNotesFtsTransaction(env.core, (tx) =>
      upsertNotesOfflineTextTx(tx, [
        makeNoteInput({ noteId: 'nte_u1', content: 'hello' }),
        makeNoteInput({ noteId: 'nte_u2', content: 'café' }), // 5 UTF-8 bytes
      ]),
    );

    expect(await readStorageUsageFromStore({ cache: env.cache, maxBytes: 4096 })).toEqual({
      totalBytes: 10,
      noteCount: 2,
      maxBytes: 4096,
    });
  });

  it('reads folder tree snapshot, Scratchpad, last scope, last note, and recovery drafts from both envelopes and legacy bare rows', async () => {
    const folderTree: NoteFolderList = {
      items: [
        {
          id: 'fld_notes',
          name: 'Notes',
          path: '/Notes',
        },
      ],
      note_counts: [{ folder_id: 'fld_notes', count: 3 }],
      pinned_count: 1,
    };
    const scratchpadDoc: ScratchpadDocument = {
      content: 'Legacy scratchpad text',
      etag: 'sp_etag_1',
      updated_at: '2026-04-01T12:00:00.000Z',
    };
    const draft = makeNoteDraft('nte_draft_1', 'Unsaved legacy edit');

    // 1. Legacy bare values stored directly in cache_values
    await env.cache.setValue(NOTES_FOLDERS_SNAPSHOT_KEY, folderTree);
    await env.cache.setValue(SCRATCHPAD_OFFLINE_CACHE_KEY, scratchpadDoc);
    await env.cache.setValue(NOTES_LAST_SCOPE_KEY, 'fld_notes');
    await env.cache.setValue(NOTES_LAST_NOTE_KEY, 'nte_42');
    await env.cache.setValue(noteRecoveryDraftKey('nte_draft_1'), draft);

    expect(await readFolderTreeSnapshotFromStore({ cache: env.cache })).toEqual(folderTree);
    expect(await readScratchpadFromStore({ cache: env.cache })).toEqual(scratchpadDoc);
    expect(await readLastScopeFromStore({ cache: env.cache })).toBe('fld_notes');
    expect(await readLastNoteIdFromStore({ cache: env.cache })).toBe('nte_42');
    expect(await readRecoveryDraftFromStore({ cache: env.cache }, 'nte_draft_1')).toEqual(draft);

    // 2. Envelope-wrapped values (`{ data, cachedAt }`)
    const updatedFolders: NoteFolderList = { ...folderTree, pinned_count: 5 };
    const updatedScratchpad: ScratchpadDocument = {
      content: 'Envelope scratchpad text',
      etag: 'sp_etag_2',
      updated_at: '2026-04-02T12:00:00.000Z',
    };
    const updatedDraft = makeNoteDraft('nte_draft_1', 'Envelope draft edit');

    await env.cache.withTransaction(async (tx) => {
      await writeCacheValueEnvelopeTx(tx, NOTES_FOLDERS_SNAPSHOT_KEY, updatedFolders);
      await writeCacheValueEnvelopeTx(tx, SCRATCHPAD_OFFLINE_CACHE_KEY, updatedScratchpad);
      await writeCacheValueEnvelopeTx(tx, NOTES_LAST_SCOPE_KEY, 'pinned');
      await writeCacheValueEnvelopeTx(tx, NOTES_LAST_NOTE_KEY, 'nte_99');
      await writeCacheValueEnvelopeTx(tx, noteRecoveryDraftKey('nte_draft_1'), updatedDraft);
    });

    expect(await readFolderTreeSnapshotFromStore({ cache: env.cache })).toEqual(updatedFolders);
    expect(await readScratchpadFromStore({ cache: env.cache })).toEqual(updatedScratchpad);
    expect(await readLastScopeFromStore({ cache: env.cache })).toBe('pinned');
    expect(await readLastNoteIdFromStore({ cache: env.cache })).toBe('nte_99');
    expect(await readRecoveryDraftFromStore({ cache: env.cache }, 'nte_draft_1')).toEqual(
      updatedDraft,
    );

    // 3. Rejects malformed/corrupt payloads (including Scratchpad missing string `content`).
    await env.cache.setValue(SCRATCHPAD_OFFLINE_CACHE_KEY, { etag: 'no_content' });
    expect(await readScratchpadFromStore({ cache: env.cache })).toBeNull();
    await env.cache.setValue(SCRATCHPAD_OFFLINE_CACHE_KEY, {
      data: { content: 123 },
      cachedAt: '2026-04-02T12:00:00.000Z',
    });
    expect(await readScratchpadFromStore({ cache: env.cache })).toBeNull();
    await env.cache.setValue(NOTES_FOLDERS_SNAPSHOT_KEY, { invalid: true });
    expect(await readFolderTreeSnapshotFromStore({ cache: env.cache })).toBeNull();
    await env.cache.setValue(NOTES_LAST_SCOPE_KEY, '   ');
    expect(await readLastScopeFromStore({ cache: env.cache })).toBeNull();
    await env.cache.setValue(noteRecoveryDraftKey('nte_draft_1'), { content: 'missing base' });
    expect(await readRecoveryDraftFromStore({ cache: env.cache }, 'nte_draft_1')).toBeNull();
  });
});

describe('Notes stateless Scratchpad cache & serialized prefs/recovery drafts', () => {
  let env: StoreCoreTestContext;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('enforces metadata write-order epochs on writeScratchpad and createScratchpadOfflineCache so slow GETs never overwrite newer saves', async () => {
    const writeOrder = createNotesWriteOrderTracker();
    const deps = { core: env.core, writeOrder };
    const spCache = createScratchpadOfflineCacheInStore(deps);

    const slowGetToken = spCache.captureWriteToken();
    const newerDoc: ScratchpadDocument = {
      content: 'Newer committed Scratchpad save',
      etag: 'etag_new',
      updated_at: '2026-04-02T12:00:00.000Z',
    };
    const olderDoc: ScratchpadDocument = {
      content: 'Stale slow GET response',
      etag: 'etag_old',
      updated_at: '2026-04-01T12:00:00.000Z',
    };

    // Newer save commits first and records the metadata epoch.
    const saveRes = await writeScratchpadInStore(deps, newerDoc, {
      now: '2026-04-02T12:00:01.000Z',
    });
    expect(saveRes).toEqual({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: true,
      droppedByStale: false,
    });
    expect(await spCache.read()).toEqual(newerDoc);

    // Slow GET arrives later with its pre-request token -> rejected as stale!
    const staleRes = await writeScratchpadInStore(deps, olderDoc, { writeToken: slowGetToken });
    expect(staleRes).toEqual({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: false,
      droppedByStale: true,
    });
    expect(await spCache.read()).toEqual(newerDoc);

    // Same guard works through `createScratchpadOfflineCache().write(doc, { writeToken })`.
    await spCache.write(olderDoc, { writeToken: slowGetToken });
    expect(await spCache.read()).toEqual(newerDoc);

    // A fresh newer GET/save captured AFTER the commit overwrites cleanly.
    const freshToken = spCache.captureWriteToken();
    const latestDoc: ScratchpadDocument = {
      content: 'Latest synced Scratchpad',
      etag: 'etag_latest',
      updated_at: '2026-04-03T12:00:00.000Z',
    };
    await spCache.write(latestDoc, { writeToken: freshToken });
    expect(await spCache.read()).toEqual(latestDoc);

    // Verify stored row uses `{ data, cachedAt }` envelope format.
    const rawStored = await env.cache.getValue<Record<string, unknown>>(
      SCRATCHPAD_OFFLINE_CACHE_KEY,
    );
    expect(rawStored).toMatchObject({
      data: latestDoc,
      cachedAt: expect.any(String),
    });

    // Concurrent back-to-back lane race: newer save queued right before older slow GET must still win.
    const staleRaceToken = spCache.captureWriteToken();
    const newerRaceToken = spCache.captureWriteToken();
    const raceNewerDoc: ScratchpadDocument = {
      content: 'Concurrent newer save',
      etag: 'etag_race_new',
      updated_at: '2026-04-04T12:00:00.000Z',
    };
    const raceOlderDoc: ScratchpadDocument = {
      content: 'Concurrent stale GET',
      etag: 'etag_race_old',
      updated_at: '2026-04-01T00:00:00.000Z',
    };
    const [raceNewRes, raceOldRes] = await Promise.all([
      writeScratchpadInStore(deps, raceNewerDoc, { writeToken: newerRaceToken }),
      writeScratchpadInStore(deps, raceOlderDoc, { writeToken: staleRaceToken }),
    ]);
    expect(raceNewRes.written).toBe(true);
    expect(raceOldRes.written).toBe(false);
    expect(raceOldRes.droppedByStale).toBe(true);
    expect(await spCache.read()).toEqual(raceNewerDoc);
  });

  it('validates rebuild generation and enforces stateless and per-run disk-full protection on Scratchpad writes', async () => {
    const writeOrder = createNotesWriteOrderTracker();
    const deps = { core: env.core, writeOrder };
    const doc: ScratchpadDocument = {
      content: 'Draft before rebuild',
      etag: 'etag_1',
      updated_at: '2026-04-01T12:00:00.000Z',
    };

    const staleGen = env.core.queue.captureGeneration();
    await env.cache.rebuild();

    const staleWrite = await writeScratchpadInStore(deps, doc, { expectedGeneration: staleGen });
    expect(staleWrite).toEqual({
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      written: false,
      droppedByStale: false,
    });
    expect(await readScratchpadFromStore({ cache: env.cache })).toBeNull();
    // Stale skipped write must not record a metadata epoch.
    expect(writeOrder.getMetadataCommittedToken(SCRATCHPAD_OFFLINE_CACHE_KEY)).toBeUndefined();

    // Stateless disk-full error skips without latching the session.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full'));
    const diskFullRes = await writeScratchpadInStore(deps, doc);
    expect(diskFullRes.ok).toBe(false);
    expect(diskFullRes.skipped).toBe(true);
    expect(diskFullRes.stoppedReason).toBe('disk_full');
    expect(diskFullRes.written).toBe(false);
    expect(env.diskFullErrors).toHaveLength(1);
    expect(writeOrder.getMetadataCommittedToken(SCRATCHPAD_OFFLINE_CACHE_KEY)).toBeUndefined();

    // Per-run DiskFullGuard latches only that run and short-circuits a second write without touching SQLite.
    const perRunGuard = env.core.createDiskFullGuard();
    env.sqlite.failNextTransaction(new Error('ENOSPC: no space left on device'));
    const firstGuardRes = await writeScratchpadInStore(deps, doc, { diskFullGuard: perRunGuard });
    expect(firstGuardRes.stoppedReason).toBe('disk_full');
    expect(perRunGuard.isDiskFull()).toBe(true);

    const txCountBefore = env.sqlite.getTransactionCount();
    const secondGuardRes = await writeScratchpadInStore(deps, doc, { diskFullGuard: perRunGuard });
    expect(secondGuardRes.stoppedReason).toBe('disk_full');
    expect(env.sqlite.getTransactionCount()).toBe(txCountBefore);

    // A fresh stateless write succeeds once space returns.
    const okRes = await writeScratchpadInStore(deps, doc);
    expect(okRes.ok).toBe(true);
    expect(okRes.written).toBe(true);
    expect(await readScratchpadFromStore({ cache: env.cache })).toEqual(doc);

    // Invalid Scratchpad payload reports invalidDocument without overwriting valid cache.
    const invalidRes = await writeScratchpadInStore(
      deps,
      { etag: 'bad' } as unknown as ScratchpadDocument,
    );
    expect(invalidRes).toEqual({
      ok: false,
      skipped: false,
      stoppedReason: null,
      written: false,
      droppedByStale: false,
      invalidDocument: true,
    });
    expect(await readScratchpadFromStore({ cache: env.cache })).toEqual(doc);
  });

  it('serializes writeLastScope, writeLastNoteId, and per-note writeRecoveryDraft/clearRecoveryDraft with clear-after-write ordering and delete-on-clear', async () => {
    const writeOrder = createNotesWriteOrderTracker();
    const ops = createNotesScratchpadAndDraftOperations({ core: env.core, writeOrder });

    // Last scope write -> clear (delete-on-clear) in strict FIFO order.
    const scopeWrite = ops.writeLastScope('fld_work');
    const scopeClear = ops.writeLastScope(null);
    const [scopeWriteRes, scopeClearRes] = await Promise.all([scopeWrite, scopeClear]);
    expect(scopeWriteRes.ok).toBe(true);
    expect(scopeClearRes.ok).toBe(true);
    expect(await ops.readLastScope()).toBeNull();
    const scopeRowCount = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        'SELECT COUNT(*) AS count FROM cache_values WHERE key = ?',
        [NOTES_LAST_SCOPE_KEY],
      ),
    );
    expect(Number(scopeRowCount?.count ?? 0)).toBe(0);

    // Last note write -> clear (delete-on-clear) in strict FIFO order.
    await Promise.all([ops.writeLastNoteId('nte_1'), ops.writeLastNoteId('   ')]);
    expect(await ops.readLastNoteId()).toBeNull();
    await ops.writeLastNoteId('nte_2');
    expect(await ops.readLastNoteId()).toBe('nte_2');

    // Per-note recovery draft: concurrent write followed immediately by clear must delete on SQLite.
    const draft1 = makeNoteDraft('nte_1', 'Unsaved draft v1');
    const draft2 = makeNoteDraft('nte_1', 'Unsaved draft v2');
    const [w1, w2, c1] = await Promise.all([
      ops.writeRecoveryDraft('nte_1', draft1),
      ops.writeRecoveryDraft('nte_1', draft2),
      ops.clearRecoveryDraft('nte_1'),
    ]);
    expect(w1.ok).toBe(true);
    expect(w2.ok).toBe(true);
    expect(c1.ok).toBe(true);
    expect(await ops.readRecoveryDraft('nte_1')).toBeNull();

    const draftRowCount = await env.cache.withDatabase((db) =>
      db.getFirst<{ readonly count: number }>(
        'SELECT COUNT(*) AS count FROM cache_values WHERE key = ?',
        [noteRecoveryDraftKey('nte_1')],
      ),
    );
    expect(Number(draftRowCount?.count ?? 0)).toBe(0);

    // Reverse order: clear then write leaves the newer draft persisted.
    const draft3 = makeNoteDraft('nte_1', 'Unsaved draft v3');
    await Promise.all([
      ops.clearRecoveryDraft('nte_1'),
      ops.writeRecoveryDraft('nte_1', draft3),
    ]);
    expect(await ops.readRecoveryDraft('nte_1')).toEqual(draft3);
  });

  it('preserves recovery draft in-memory fallback on disk-full or teardown skips and discards stale pre-rebuild drafts', async () => {
    const writeOrder = createNotesWriteOrderTracker();
    const ops = createNotesScratchpadAndDraftOperations({ core: env.core, writeOrder });
    const otherSessionOps = createNotesScratchpadAndDraftOperations({
      core: env.core,
      writeOrder: createNotesWriteOrderTracker(),
    });

    const draft1 = makeNoteDraft('nte_df', 'Typing during disk full');

    // 1. Write fails with SQLITE_FULL -> SQLite stays empty, in-memory fallback serves draft1.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const failedWrite = await ops.writeRecoveryDraft('nte_df', draft1);
    expect(failedWrite.ok).toBe(false);
    if (!failedWrite.ok) {
      expect(failedWrite.reason).toBe('disk_full');
    }
    expect(await env.cache.getValue(noteRecoveryDraftKey('nte_df'))).toBeNull();
    expect(await ops.readRecoveryDraft('nte_df')).toEqual(draft1);
    // Separate store instance does not share in-memory fallback state (ADR-0036).
    expect(await otherSessionOps.readRecoveryDraft('nte_df')).toBeNull();

    // 2. Once space returns, commit succeeds and SQLite holds the draft.
    const draft2 = makeNoteDraft('nte_df', 'Committed after space returns');
    expect((await ops.writeRecoveryDraft('nte_df', draft2)).ok).toBe(true);
    expect(await otherSessionOps.readRecoveryDraft('nte_df')).toEqual(draft2);

    // 3. Clear fails with SQLITE_FULL -> SQLite still has stale draft2, but in-memory fallback returns null.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const failedClear = await ops.clearRecoveryDraft('nte_df');
    expect(failedClear.ok).toBe(false);
    if (!failedClear.ok) {
      expect(failedClear.reason).toBe('disk_full');
    }
    expect(await ops.readRecoveryDraft('nte_df')).toBeNull();

    // 4. Stale pre-rebuild write with explicit expectedGeneration is strictly discarded.
    const staleGen = env.core.queue.captureGeneration();
    await env.cache.rebuild();
    const staleDraft = makeNoteDraft('nte_rebuild', 'Stale pre-rebuild typing');
    const staleRes = await ops.writeRecoveryDraft('nte_rebuild', staleDraft, {
      expectedGeneration: staleGen,
    });
    expect(staleRes).toEqual({ ok: false, skipped: true, reason: 'stale_generation' });
    expect(await ops.readRecoveryDraft('nte_rebuild')).toBeNull();

    // 5. Live draft held only in memory (disk-full) survives a subsequent cache rebuild.
    const inMemOnlyDraft = makeNoteDraft('nte_survives_rebuild', 'Do not lose on rebuild');
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full'));
    const skippedBeforeRebuild = await ops.writeRecoveryDraft(
      'nte_survives_rebuild',
      inMemOnlyDraft,
    );
    expect(skippedBeforeRebuild.ok).toBe(false);
    await env.cache.rebuild();
    expect(await ops.readRecoveryDraft('nte_survives_rebuild')).toEqual(inMemOnlyDraft);

    // 6. Live draft write started while cache.rebuild() is in flight retries once on the new
    //    generation and persists into the rebuilt DB instead of being dropped.
    const liveRebuildDraft = makeNoteDraft('nte_inflight_rebuild', 'Typed during cache rebuild');
    const rebuildPromise = env.cache.rebuild();
    const liveWritePromise = ops.writeRecoveryDraft('nte_inflight_rebuild', liveRebuildDraft);
    const [, liveWriteRes] = await Promise.all([rebuildPromise, liveWritePromise]);
    expect(liveWriteRes).toEqual({ ok: true, skipped: false, value: undefined });
    // Separate session reads directly from rebuilt SQLite to prove persistence.
    expect(await otherSessionOps.readRecoveryDraft('nte_inflight_rebuild')).toEqual(
      liveRebuildDraft,
    );

    // 7. Aborted write and unexpected non-disk-full SQLite error both preserve in-memory fallback.
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedDraft = makeNoteDraft('nte_aborted', 'Typed while aborted');
    const abortedRes = await ops.writeRecoveryDraft('nte_aborted', abortedDraft, {
      signal: abortedController.signal,
    });
    expect(abortedRes).toEqual({ ok: false, skipped: true, reason: 'aborted' });
    expect(await ops.readRecoveryDraft('nte_aborted')).toEqual(abortedDraft);

    const ioErrDraft = makeNoteDraft('nte_io_err', 'Typed during transient IO error');
    env.sqlite.failNextTransaction(new Error('SQLITE_IOERR: disk I/O error'));
    await expect(ops.writeRecoveryDraft('nte_io_err', ioErrDraft)).rejects.toThrow('SQLITE_IOERR');
    expect(await ops.readRecoveryDraft('nte_io_err')).toEqual(ioErrDraft);

    // 8. Last scope & last note preserve in-memory fallback on disk-full skip and discard on rebuild.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full'));
    const failedScope = await ops.writeLastScope('pinned');
    expect(failedScope.ok).toBe(false);
    expect(await ops.readLastScope()).toBe('pinned');

    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full'));
    const failedLastNote = await ops.writeLastNoteId('nte_fallback_last');
    expect(failedLastNote.ok).toBe(false);
    expect(await ops.readLastNoteId()).toBe('nte_fallback_last');

    await env.cache.rebuild();
    expect(await ops.readLastScope()).toBeNull();
    expect(await ops.readLastNoteId()).toBeNull();

    // 9. Teardown skip preserves recovery draft in memory without hitting SQLite.
    env.teardownAbortController.abort();
    const tdDraft = makeNoteDraft('nte_td', 'Unsaved during teardown');
    const tdRes = await ops.writeRecoveryDraft('nte_td', tdDraft);
    expect(tdRes).toEqual({ ok: false, skipped: true, reason: 'teardown' });
    expect(await ops.readRecoveryDraft('nte_td')).toEqual(tdDraft);
  });
});
