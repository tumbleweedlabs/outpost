/** @jest-environment node */
import type { components } from '@outpost/api-client';

import type { DriveItem } from '../../drive';
import {
  createSyncReconcileCoordinator,
  type SyncReconcileCoordinator,
} from '../core/reconcile-coordinator';
import {
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createDriveReadThroughStore } from '../drive/drive-store';
import { readNoteForLinkLookupFromStore, readNoteFromStore } from './notes-reads';
import {
  createNotesProjectionOperations,
  type NotesProjectionOperations,
} from './notes-projections-reconcile';
import type { NoteOfflineUpsertInput } from './notes-sqlite';
import { createNotesWriteOrderTracker, type NotesWriteOrderTracker } from './notes-write-epoch';

type NoteDocument = components['schemas']['NoteDocument'];

function makeNoteDocument(
  overrides: Partial<NoteDocument> & Pick<NoteDocument, 'id'>,
): NoteDocument {
  const content = overrides.content ?? `Body for ${overrides.id}`;
  return {
    title: overrides.title ?? `Note ${overrides.id}`,
    name: overrides.name ?? `${overrides.id}.md`,
    path: overrides.path ?? `/Notes/${overrides.id}.md`,
    rel_path: overrides.rel_path ?? `${overrides.id}.md`,
    parent_id: overrides.parent_id ?? 'fld_notes',
    note_folder_id: overrides.note_folder_id ?? 'fld_notes',
    in_note_folder: overrides.in_note_folder ?? true,
    content,
    etag: overrides.etag ?? `etag_${overrides.id}`,
    modified_at: overrides.modified_at ?? '2026-04-01T12:00:00.000Z',
    size_bytes: overrides.size_bytes ?? Buffer.byteLength(content, 'utf8'),
    ...overrides,
  };
}

describe('Notes store local projections: writeNoteDocument & touchNoteOpened', () => {
  let env: StoreCoreTestContext;
  let writeOrder: NotesWriteOrderTracker;
  let ops: NotesProjectionOperations;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
    writeOrder = createNotesWriteOrderTracker();
    ops = createNotesProjectionOperations({
      core: env.core,
      writeOrder,
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('writes NoteDocument preserving existing pinned and MAX(last_opened_ms), deriving Markdown tags, and enforcing maxBytes LRU without fencing evicted notes', async () => {
    const first = await ops.writeNoteDocument(
      makeNoteDocument({
        id: 'nte_1',
        title: 'Trip Plan',
        content: '# Trip\nPack gear #travel #work/plan',
        etag: 'etag_v1',
        modified_at: '2026-04-01T10:00:00.000Z',
      }),
      { pinned: true, openedAtMs: 5_000 },
    );
    expect(first).toEqual({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: true,
      droppedByFence: false,
      droppedByStale: false,
      evictedIds: [],
    });

    const row1 = await readNoteFromStore({ cache: env.cache }, 'nte_1');
    expect(row1).toMatchObject({
      noteId: 'nte_1',
      title: 'Trip Plan',
      pinned: true,
      tags: ['travel', 'work/plan'],
      etag: 'etag_v1',
      lastOpenedMs: 5_000,
    });

    // Updating without explicit `pinned` preserves `pinned: true`, and an older
    // `openedAtMs` never regresses `last_opened_ms`.
    const second = await ops.writeNoteDocument(
      makeNoteDocument({
        id: 'nte_1',
        title: 'Trip Plan Revised',
        content: 'Updated body #packing',
        etag: 'etag_v2',
        modified_at: '2026-04-02T10:00:00.000Z',
      }),
      { openedAtMs: 1_000 },
    );
    expect(second.written).toBe(true);
    const row2 = await readNoteFromStore({ cache: env.cache }, 'nte_1');
    expect(row2).toMatchObject({
      title: 'Trip Plan Revised',
      pinned: true,
      tags: ['packing'],
      etag: 'etag_v2',
      lastOpenedMs: 5_000,
    });

    // Tight maxBytes evicts the never-opened / oldest note without fencing it.
    const neverOpened = await ops.writeNoteDocument(
      makeNoteDocument({
        id: 'nte_old',
        content: '0123456789',
        modified_at: '2026-03-01T00:00:00.000Z',
      }),
      { openedAtMs: 0 },
    );
    expect(neverOpened.written).toBe(true);

    const third = await ops.writeNoteDocument(
      makeNoteDocument({
        id: 'nte_new',
        content: 'abcdefghij',
        modified_at: '2026-04-05T00:00:00.000Z',
      }),
      { openedAtMs: 9_000, maxBytes: 40 },
    );
    expect(third.written).toBe(true);
    expect(third.evictedIds).toContain('nte_old');
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_old')).toBeNull();
    // LRU eviction must NOT tombstone-fence the evicted note.
    const rehydrateToken = env.core.fences.captureFetchToken();
    expect(env.core.fences.isIdFenced('notes', 'nte_old', rehydrateToken)).toBe(false);
  });

  it('checks pre-dispatch fenceToken, records response-time write order on confirmed mutations, supersedes prior fences after commit, and drops stale GET writes', async () => {
    // 1. Delete fences nte_1 at epoch 1; a pre-delete mutation (fenceToken < 1) is dropped.
    const preDeleteToken = env.core.fences.captureFetchToken();
    env.core.fences.fenceId('notes', 'nte_1');

    const droppedByFence = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_1', content: 'stale resurrect' }),
      { fenceToken: preDeleteToken, confirmedMutation: true },
    );
    expect(droppedByFence).toMatchObject({
      ok: true,
      written: false,
      droppedByFence: true,
      droppedByStale: false,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_1')).toBeNull();
    expect(writeOrder.getCommittedToken('nte_1')).toBeUndefined();

    // 2. Post-delete confirmed mutation supersedes the old delete fence strictly after commit
    // and beats a concurrent older batch read started while the mutation was in flight.
    const mutationPreDispatch = env.core.fences.captureFetchToken();
    const concurrentBatchToken = env.core.fences.captureFetchToken();

    // Simulate concurrent batch committing older content first.
    const batchWrite = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_1', content: 'older batch content', etag: 'etag_batch' }),
      { fenceToken: concurrentBatchToken },
    );
    expect(batchWrite.written).toBe(true);

    // Confirmed mutation returns with newer content -> response-time token beats concurrent batch.
    const confirmedWrite = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_1', content: 'confirmed save content', etag: 'etag_saved' }),
      { fenceToken: mutationPreDispatch, confirmedMutation: true },
    );
    expect(confirmedWrite.written).toBe(true);
    expect(env.core.fences.sizeForApp('notes')).toBe(0);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_1'))?.content).toBe(
      'confirmed save content',
    );

    // An older GET write-through (without confirmedMutation) using an earlier token is dropped as stale.
    const staleGetWrite = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_1', content: 'stale get content', etag: 'etag_old' }),
      { fenceToken: concurrentBatchToken },
    );
    expect(staleGetWrite).toMatchObject({
      ok: true,
      written: false,
      droppedByFence: false,
      droppedByStale: true,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_1'))?.content).toBe(
      'confirmed save content',
    );
  });

  it('rejects invalid documents and skips cleanly on stale rebuild generation or disk-full without recording write epochs', async () => {
    const invalid = await ops.writeNoteDocument(
      makeNoteDocument({ id: '   ', content: 'ignored' }),
    );
    expect(invalid).toMatchObject({ ok: false, written: false, invalidDocument: true });

    const staleGen = env.core.queue.captureGeneration();
    await env.cache.rebuild();
    const staleRes = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_stale_gen', content: 'nope' }),
      { expectedGeneration: staleGen },
    );
    expect(staleRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      written: false,
    });
    expect(writeOrder.getCommittedToken('nte_stale_gen')).toBeUndefined();

    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const diskFullRes = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_disk_full', content: 'nope' }),
    );
    expect(diskFullRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'disk_full',
      written: false,
    });
    expect(writeOrder.getCommittedToken('nte_disk_full')).toBeUndefined();
    expect(env.diskFullErrors).toHaveLength(1);
  });

  it('touchNoteOpened advances MAX(last_opened_ms, ?) without blocking content writes and stays fire-and-forget safe', async () => {
    await ops.writeNoteDocument(makeNoteDocument({ id: 'nte_open', content: 'v1' }), {
      openedAtMs: 1_000,
    });

    const batchTokenBeforeTouch = env.core.fences.captureFetchToken();
    expect(await ops.touchNoteOpened('nte_open', 8_000)).toBe(true);
    expect(await ops.touchNoteOpened('nte_open', 3_000)).toBe(true);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_open'))?.lastOpenedMs).toBe(8_000);

    // Missing or empty IDs return false cleanly.
    expect(await ops.touchNoteOpened('nte_missing', 9_000)).toBe(false);
    expect(await ops.touchNoteOpened('   ', 9_000)).toBe(false);

    // touchNoteOpened does NOT bump writeOrder, so an in-flight content fetch still commits
    // while SQLite MAX(last_opened_ms) preserves 8_000.
    const contentRefresh = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_open', content: 'v2' }),
      { fenceToken: batchTokenBeforeTouch },
    );
    expect(contentRefresh.written).toBe(true);
    const after = await readNoteFromStore({ cache: env.cache }, 'nte_open');
    expect(after?.content).toBe('v2');
    expect(after?.lastOpenedMs).toBe(8_000);

    // Disk-full returns false without throwing.
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    expect(await ops.touchNoteOpened('nte_open', 12_000)).toBe(false);
  });

  it('writeNoteDocument supports backgroundCacheWrite fire-and-forget scheduling via StoreWriteQueue', async () => {
    const scheduled = await ops.writeNoteDocument(
      makeNoteDocument({ id: 'nte_bg', content: 'background body #bg' }),
      { backgroundCacheWrite: true },
    );
    expect(scheduled).toMatchObject({
      ok: true,
      scheduled: true,
      written: false,
    });

    await env.core.queue.drain();
    const row = await readNoteFromStore({ cache: env.cache }, 'nte_bg');
    expect(row).toMatchObject({
      noteId: 'nte_bg',
      content: 'background body #bg',
      tags: ['bg'],
    });
  });
});

function makeOfflineNoteInput(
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

describe('Notes store local projections: upsertOfflineNotes, setNotesPinned, evictNotes & recordExternalNoteWrite', () => {
  let env: StoreCoreTestContext;
  let writeOrder: NotesWriteOrderTracker;
  let ops: NotesProjectionOperations;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
    writeOrder = createNotesWriteOrderTracker();
    ops = createNotesProjectionOperations({
      core: env.core,
      writeOrder,
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('upsertOfflineNotes deduplicates last-wins, enforces maxBytes LRU, and supports offline Trash + Undo restore superseding delete fences', async () => {
    const seeded = await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_1', title: 'Draft 1', content: 'first' }),
      makeOfflineNoteInput({
        noteId: 'nte_1',
        title: 'Final 1',
        content: 'second',
        tags: ['undo'],
      }),
      makeOfflineNoteInput({ noteId: 'nte_2', title: 'Keep 2', content: 'keep' }),
    ]);
    expect(seeded).toMatchObject({
      ok: true,
      writtenCount: 2,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    });
    const savedBeforeDelete = await readNoteFromStore({ cache: env.cache }, 'nte_1');
    expect(savedBeforeDelete).not.toBeNull();
    expect(savedBeforeDelete?.title).toBe('Final 1');

    // Capture a pre-delete fetch token, then delete nte_1 (evicts + fences 'notes').
    const preDeleteToken = env.core.fences.captureFetchToken();
    const evictedCount = await ops.evictNotes(['nte_1']);
    expect(evictedCount).toBe(1);
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_1')).toBeNull();
    expect(env.core.fences.isIdFenced('notes', 'nte_1', preDeleteToken)).toBe(true);

    // Stale pre-delete fetch cannot resurrect nte_1.
    const staleResurrect = await ops.upsertOfflineNotes([savedBeforeDelete!], {
      fenceToken: preDeleteToken,
    });
    expect(staleResurrect).toMatchObject({
      ok: true,
      writtenCount: 0,
      fencedDroppedCount: 1,
      droppedByFence: true,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_1')).toBeNull();

    // If Undo restore rolls back on disk-full, the delete fence stays intact.
    const rollbackUndoToken = env.core.fences.captureFetchToken();
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const failedUndo = await ops.upsertOfflineNotes([savedBeforeDelete!], {
      fenceToken: rollbackUndoToken,
    });
    expect(failedUndo).toMatchObject({ ok: false, skipped: true, stoppedReason: 'disk_full' });
    expect(env.core.fences.isIdFenced('notes', 'nte_1', preDeleteToken)).toBe(true);

    // Successful Undo restore with a fresh post-delete token restores the row and supersedes
    // the delete fence strictly after commit.
    const undoToken = env.core.fences.captureFetchToken();
    const restored = await ops.upsertOfflineNotes([savedBeforeDelete!], {
      fenceToken: undoToken,
    });
    expect(restored).toMatchObject({
      ok: true,
      writtenCount: 1,
      fencedDroppedCount: 0,
      droppedByFence: false,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_1'))?.content).toBe('second');
    expect(env.core.fences.sizeForApp('notes')).toBe(0);

    // Stale pre-delete batch still cannot overwrite the restored copy (write-order epoch recorded).
    const postUndoStale = await ops.upsertOfflineNotes(
      [makeOfflineNoteInput({ noteId: 'nte_1', content: 'stale overwrite' })],
      { fenceToken: preDeleteToken },
    );
    expect(postUndoStale).toMatchObject({
      ok: true,
      writtenCount: 0,
      staleDroppedCount: 1,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_1'))?.content).toBe('second');

    // Multi-chunk disk-full commits chunk 1 epochs and leaves rolled-back chunk 2 untracked.
    const nextTx = env.sqlite.getTransactionCount() + 2;
    env.sqlite.failOnTransactionNumber(nextTx, new Error('SQLITE_FULL: chunk 2 failed'));
    const chunkedToken = env.core.fences.captureFetchToken();
    const chunkedRes = await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({ noteId: 'nte_c1', content: 'c1' }),
        makeOfflineNoteInput({ noteId: 'nte_c2', content: 'c2' }),
        makeOfflineNoteInput({ noteId: 'nte_c3', content: 'c3' }),
        makeOfflineNoteInput({ noteId: 'nte_c4', content: 'c4' }),
      ],
      { chunkSize: 2, fenceToken: chunkedToken },
    );
    expect(chunkedRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'disk_full',
      writtenCount: 2,
    });
    expect(writeOrder.getCommittedToken('nte_c1')).toBe(chunkedToken);
    expect(writeOrder.getCommittedToken('nte_c2')).toBe(chunkedToken);
    expect(writeOrder.getCommittedToken('nte_c3')).toBeUndefined();
    expect(writeOrder.getCommittedToken('nte_c4')).toBeUndefined();

    // When maxBytes immediately evicts the just-written row in the same tx,
    // writtenCount reflects retained rows (0) and evictedIds reports the evicted ID.
    const overCap = await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({
          noteId: 'nte_too_big',
          content: '0123456789abcdef',
          contentBytes: 64,
        }),
      ],
      { maxBytes: 16 },
    );
    expect(overCap).toMatchObject({
      ok: true,
      writtenCount: 0,
      evictedIds: expect.arrayContaining(['nte_too_big']),
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_too_big')).toBeNull();
    expect(writeOrder.getCommittedToken('nte_too_big')).toBeUndefined();
  });

  it('setNotesPinned updates pinned in place, records per-ID write epochs so older batches cannot revert, skips fenced IDs, and records no epoch on rollback', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_p1', pinned: false, content: 'p1' }),
      makeOfflineNoteInput({ noteId: 'nte_p2', pinned: false, content: 'p2' }),
    ]);

    const oldBatchToken = env.core.fences.captureFetchToken();
    const pinPreDispatch = env.core.fences.captureFetchToken();

    // Pin nte_p1 while oldBatchToken is in flight.
    const pinnedRes = await ops.setNotesPinned(['nte_p1'], true, {
      fenceToken: pinPreDispatch,
    });
    expect(pinnedRes).toMatchObject({
      ok: true,
      skipped: false,
      updatedCount: 1,
      droppedByFenceCount: 0,
      droppedByStaleCount: 0,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_p1'))?.pinned).toBe(true);

    // Older in-flight batch carrying pinned: false cannot revert nte_p1.
    const staleBatch = await ops.upsertOfflineNotes(
      [makeOfflineNoteInput({ noteId: 'nte_p1', pinned: false, content: 'stale p1' })],
      { fenceToken: oldBatchToken },
    );
    expect(staleBatch).toMatchObject({ ok: true, writtenCount: 0, staleDroppedCount: 1 });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_p1'))?.pinned).toBe(true);

    // Older explicit writeToken passed to setNotesPinned is dropped as stale.
    const stalePin = await ops.setNotesPinned(['nte_p1'], false, {
      fenceToken: oldBatchToken,
      writeToken: oldBatchToken,
    });
    expect(stalePin).toMatchObject({
      ok: true,
      updatedCount: 0,
      droppedByFenceCount: 0,
      droppedByStaleCount: 1,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_p1'))?.pinned).toBe(true);

    // Fenced (deleted) note is skipped without superseding its delete fence.
    const beforeFence = env.core.fences.captureFetchToken();
    env.core.fences.fenceId('notes', 'nte_p2');
    const fencedPin = await ops.setNotesPinned(['nte_p2'], true, { fenceToken: beforeFence });
    expect(fencedPin).toMatchObject({
      ok: true,
      updatedCount: 0,
      droppedByFenceCount: 1,
    });
    expect(env.core.fences.isIdFenced('notes', 'nte_p2', beforeFence)).toBe(true);

    // Rollback (disk-full) records no write epoch.
    const tokenBeforeRollback = writeOrder.getCommittedToken('nte_p1');
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const failedPin = await ops.setNotesPinned(['nte_p1'], false);
    expect(failedPin).toMatchObject({ ok: false, skipped: true, stoppedReason: 'disk_full' });
    expect(writeOrder.getCommittedToken('nte_p1')).toBe(tokenBeforeRollback);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_p1'))?.pinned).toBe(true);
  });

  it('evictNotes atomically removes recent_opened_items (notes pillar only) and notes_offline_text + FTS, respects fence/clearRecents options, and skips fencing on aborted/stale_generation', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_del', title: 'UniqueEvictTitle', content: 'evict body' }),
      makeOfflineNoteInput({ noteId: 'nte_keep_rec', title: 'KeepRecTitle', content: 'keep rec' }),
    ]);
    await env.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_del', 'notes', 'nte_del', 'UniqueEvictTitle', '2026-04-01T12:00:00Z'),
                ('drive:nte_del', 'drive', 'nte_del', 'DriveEntry', '2026-04-01T12:00:00Z'),
                ('notes:nte_keep_rec', 'notes', 'nte_keep_rec', 'KeepRecTitle', '2026-04-01T12:00:00Z')`,
      );
    });

    // Aborted or stale generation returns 0 and does NOT fence.
    const abortedController = new AbortController();
    abortedController.abort();
    expect(await ops.evictNotes(['nte_del'], { signal: abortedController.signal })).toBe(0);
    expect(env.core.fences.sizeForApp('notes')).toBe(0);

    const staleGen = env.core.queue.captureGeneration() - 1;
    expect(await ops.evictNotes(['nte_del'], { expectedGeneration: staleGen })).toBe(0);
    expect(env.core.fences.sizeForApp('notes')).toBe(0);

    // Default eviction removes notes recent_opened_items (keeping drive pillar), removes FTS + row, and fences 'notes'.
    const preEvictToken = env.core.fences.captureFetchToken();
    expect(await ops.evictNotes(['nte_del'])).toBe(1);
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_del')).toBeNull();
    expect(env.core.fences.isIdFenced('notes', 'nte_del', preEvictToken)).toBe(true);

    const remainingRecents = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly pillar: string; readonly item_id: string }>(
        'SELECT pillar, item_id FROM recent_opened_items ORDER BY pillar, item_id',
      ),
    );
    expect(remainingRecents).toEqual([
      { pillar: 'drive', item_id: 'nte_del' },
      { pillar: 'notes', item_id: 'nte_keep_rec' },
    ]);

    const ftsHits = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly rowid: number }>(
        `SELECT rowid FROM notes_search_fts WHERE notes_search_fts MATCH 'UniqueEvictTitle'`,
      ),
    );
    expect(ftsHits).toEqual([]);

    // Non-fenced eviction with clearRecents: false removes notes_offline_text only and leaves fence + recents untouched.
    const beforeNonFenced = env.core.fences.captureFetchToken();
    expect(await ops.evictNotes(['nte_keep_rec'], { fence: false, clearRecents: false })).toBe(1);
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_keep_rec')).toBeNull();
    expect(env.core.fences.isIdFenced('notes', 'nte_keep_rec', beforeNonFenced)).toBe(false);
    const keepRecentRows = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        `SELECT item_id FROM recent_opened_items WHERE pillar = 'notes' AND item_id = 'nte_keep_rec'`,
      ),
    );
    expect(keepRecentRows).toHaveLength(1);
  });

  it('recordExternalNoteWrite prevents a pre-dispatch Notes batch (via stores.drive onNotePathsRewritten) and a mid-rename batch (with a commit-time token) from reverting rewritten paths', async () => {
    const driveStore = createDriveReadThroughStore({
      core: env.core,
      apiClient: env.apiClient,
      backgroundApiClient: env.backgroundApiClient,
      onNotePathsRewritten: (noteIds, writeToken) => {
        ops.recordExternalNoteWrite(noteIds, writeToken);
      },
    });

    const folderBefore: DriveItem = {
      id: 'fld_projects',
      kind: 'folder',
      name: 'Projects',
      path: '/Notes/Projects',
      parent_id: 'fld_notes',
      size_bytes: 0,
      hidden: false,
      starred: false,
      modified_at: '2026-04-01T10:00:00.000Z',
    };
    await driveStore.upsertCachedItems([folderBefore]);

    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({
        noteId: 'nte_proj_1',
        title: 'Spec',
        name: 'Spec.md',
        path: '/Notes/Projects/Spec.md',
        relPath: 'Projects/Spec.md',
        parentId: 'fld_projects',
        noteFolderId: 'fld_notes',
        content: 'spec body',
      }),
    ]);

    // An older Notes hydration batch starts BEFORE the Drive folder rename.
    const committedBeforeRename = writeOrder.getCommittedToken('nte_proj_1');
    const staleNotesBatchToken = env.core.fences.captureFetchToken();

    // Drive replays a folder rename `/Notes/Projects` -> `/Notes/Work` and notifies
    // `onNotePathsRewritten` -> `ops.recordExternalNoteWrite`.
    const driveReplayToken = env.core.fences.captureFetchToken();
    const expectedGen = env.core.queue.captureGeneration();
    const driveRenameRes = await driveStore.projectReplayedItem(
      {
        ...folderBefore,
        name: 'Work',
        path: '/Notes/Work',
        modified_at: '2026-04-02T10:00:00.000Z',
      },
      {
        fenceToken: driveReplayToken,
        expectedGeneration: expectedGen,
      },
    );
    expect(driveRenameRes.ok).toBe(true);
    expect(driveRenameRes.rewrittenNotesCount).toBe(1);
    expect(writeOrder.getPathRewriteCommittedToken('nte_proj_1')).toBe(driveReplayToken);
    expect(writeOrder.getCommittedToken('nte_proj_1')).toBe(committedBeforeRename);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_proj_1'))?.path).toBe(
      '/Notes/Work/Spec.md',
    );

    // The older Notes hydration batch carrying the pre-rename path is dropped as stale!
    const staleBatchRes = await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({
          noteId: 'nte_proj_1',
          title: 'Spec',
          name: 'Spec.md',
          path: '/Notes/Projects/Spec.md',
          relPath: 'Projects/Spec.md',
          parentId: 'fld_projects',
          noteFolderId: 'fld_notes',
          content: 'spec body',
        }),
      ],
      { fenceToken: staleNotesBatchToken },
    );
    expect(staleBatchRes).toMatchObject({ ok: true, writtenCount: 0, staleDroppedCount: 1 });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_proj_1'))?.path).toBe(
      '/Notes/Work/Spec.md',
    );

    // A Notes batch that started mid-rename is also blocked when recordExternalNoteWrite
    // receives a commit-time token minted after the mid-rename batch started.
    const midRenameBatchToken = env.core.fences.captureFetchToken();
    const commitTimeToken = env.core.fences.captureFetchToken();
    ops.recordExternalNoteWrite(['nte_proj_1'], commitTimeToken);
    expect(writeOrder.getPathRewriteCommittedToken('nte_proj_1')).toBe(commitTimeToken);
    expect(writeOrder.getCommittedToken('nte_proj_1')).toBe(committedBeforeRename);
    const midRenameRes = await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({
          noteId: 'nte_proj_1',
          path: '/Notes/Projects/Spec.md',
          relPath: 'Projects/Spec.md',
        }),
      ],
      { fenceToken: midRenameBatchToken },
    );
    expect(midRenameRes).toMatchObject({ ok: true, writtenCount: 0, staleDroppedCount: 1 });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_proj_1'))?.path).toBe(
      '/Notes/Work/Spec.md',
    );
  });
});

describe('Notes store Pending Changes replay projection: projectReplayedNote', () => {
  let env: StoreCoreTestContext;
  let writeOrder: NotesWriteOrderTracker;
  let ops: NotesProjectionOperations;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
    writeOrder = createNotesWriteOrderTracker();
    ops = createNotesProjectionOperations({
      core: env.core,
      writeOrder,
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('projects NOTE_CREATE and NOTE_SAVE with pre-dispatch fence check, response-time write order, post-commit fence superseding, and tag extraction', async () => {
    // 1. Stale replay whose pre-dispatch fenceToken predates a delete fence is dropped.
    const preDeleteToken = env.core.fences.captureFetchToken();
    const gen0 = env.core.queue.captureGeneration();
    env.core.fences.fenceId('notes', 'nte_replay_1');

    const droppedReplay = await ops.projectReplayedNote(
      {
        noteId: 'nte_replay_1',
        content: 'resurrect attempt',
        etag: 'etag_r0',
        raw: {
          id: 'nte_replay_1',
          title: 'Stale',
          name: 'Stale.md',
          path: '/Notes/Stale.md',
          rel_path: 'Stale.md',
          parent_id: 'fld_notes',
          note_folder_id: 'fld_notes',
          in_note_folder: true,
          modified_at: '2026-04-01T10:00:00.000Z',
        },
      },
      { fenceToken: preDeleteToken, expectedGeneration: gen0 },
    );
    expect(droppedReplay).toMatchObject({
      ok: true,
      written: false,
      droppedByFence: true,
      droppedByStale: false,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_replay_1')).toBeNull();
    expect(writeOrder.getCommittedToken('nte_replay_1')).toBeUndefined();

    // 2. NOTE_CREATE dispatched after the old fence beats a concurrent older hydration batch
    // and supersedes the prior delete fence strictly after commit.
    const createPreDispatch = env.core.fences.captureFetchToken();
    const concurrentBatchToken = env.core.fences.captureFetchToken();

    // Concurrent older batch writes older text before NOTE_CREATE commits locally.
    await ops.upsertOfflineNotes(
      [makeOfflineNoteInput({ noteId: 'nte_replay_1', content: 'older concurrent batch' })],
      { fenceToken: concurrentBatchToken },
    );

    const created = await ops.projectReplayedNote(
      {
        noteId: 'nte_replay_1',
        content: 'Created offline #launch',
        etag: 'etag_c1',
        raw: {
          id: 'nte_replay_1',
          title: 'Launch',
          name: 'Launch.md',
          path: '/Notes/Launch.md',
          rel_path: 'Launch.md',
          parent_id: 'fld_notes',
          note_folder_id: 'fld_notes',
          in_note_folder: true,
          modified_at: '2026-04-02T10:00:00.000Z',
        },
      },
      { fenceToken: createPreDispatch, expectedGeneration: gen0 },
    );
    expect(created).toMatchObject({
      ok: true,
      written: true,
      droppedByFence: false,
      droppedByStale: false,
      versionUpdatedFromResponse: true,
    });
    expect(env.core.fences.sizeForApp('notes')).toBe(0);
    const createdRow = await readNoteFromStore({ cache: env.cache }, 'nte_replay_1');
    expect(createdRow).toMatchObject({
      title: 'Launch',
      content: 'Created offline #launch',
      tags: ['launch'],
      etag: 'etag_c1',
      modifiedAt: '2026-04-02T10:00:00.000Z',
    });

    // 3. NOTE_SAVE updates content/etag/modifiedAt while preserving existing pinned & lastOpenedMs.
    await ops.setNotesPinned(['nte_replay_1'], true);
    await ops.touchNoteOpened('nte_replay_1', 7_500);
    const savePreDispatch = env.core.fences.captureFetchToken();
    const saved = await ops.projectReplayedNote(
      {
        noteId: 'nte_replay_1',
        content: 'Saved v2 #launch #v2',
        etag: 'etag_s2',
        raw: {
          id: 'nte_replay_1',
          modified_at: '2026-04-03T11:00:00.000Z',
        },
      },
      { fenceToken: savePreDispatch, expectedGeneration: gen0 },
    );
    expect(saved).toMatchObject({
      ok: true,
      written: true,
      versionUpdatedFromResponse: true,
    });
    const savedRow = await readNoteFromStore({ cache: env.cache }, 'nte_replay_1');
    expect(savedRow).toMatchObject({
      title: 'Launch',
      name: 'Launch.md',
      path: '/Notes/Launch.md',
      pinned: true,
      lastOpenedMs: 7_500,
      content: 'Saved v2 #launch #v2',
      tags: ['launch', 'v2'],
      etag: 'etag_s2',
      modifiedAt: '2026-04-03T11:00:00.000Z',
    });

    // Older concurrent hydration batch started before save cannot overwrite the saved text.
    const lateBatch = await ops.upsertOfflineNotes(
      [makeOfflineNoteInput({ noteId: 'nte_replay_1', content: 'old hydration text' })],
      { fenceToken: concurrentBatchToken },
    );
    expect(lateBatch).toMatchObject({ ok: true, writtenCount: 0, staleDroppedCount: 1 });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_replay_1'))?.content).toBe(
      'Saved v2 #launch #v2',
    );
  });

  it('preserves NOTE_RETITLE updateVersionFromResponse ETag/modifiedAt guard when PATCH omits body', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({
        noteId: 'nte_rt_1',
        title: 'Old Name',
        name: 'Old Name.md',
        path: '/Notes/Old Name.md',
        relPath: 'Old Name.md',
        content: 'Cached older body #alpha',
        etag: 'etag_cached_v1',
        modifiedAt: '2026-04-01T08:00:00.000Z',
      }),
    ]);

    const gen = env.core.queue.captureGeneration();

    // Case A: PATCH omits content AND If-Match does NOT match cached ETag (body may be behind server):
    // Updates title/name/path/relPath, but MUST keep cached etag & modifiedAt untouched!
    const mismatchToken = env.core.fences.captureFetchToken();
    const retitleMismatch = await ops.projectReplayedNote(
      {
        noteId: 'nte_rt_1',
        content: null,
        etag: 'etag_server_v3',
        ifMatchUsed: 'etag_server_v2',
        raw: {
          id: 'nte_rt_1',
          title: 'Renamed One',
          name: 'Renamed One.md',
          path: '/Notes/Renamed One.md',
          rel_path: 'Renamed One.md',
          modified_at: '2026-04-05T15:00:00.000Z',
        },
      },
      { fenceToken: mismatchToken, expectedGeneration: gen },
    );
    expect(retitleMismatch).toMatchObject({
      ok: true,
      written: true,
      versionUpdatedFromResponse: false,
    });
    const afterMismatch = await readNoteFromStore({ cache: env.cache }, 'nte_rt_1');
    expect(afterMismatch).toMatchObject({
      title: 'Renamed One',
      name: 'Renamed One.md',
      path: '/Notes/Renamed One.md',
      relPath: 'Renamed One.md',
      content: 'Cached older body #alpha',
      etag: 'etag_cached_v1',
      modifiedAt: '2026-04-01T08:00:00.000Z',
    });

    // Case B: PATCH omits content AND If-Match MATCHES cached ETag -> safe to advance etag & modifiedAt!
    const matchToken = env.core.fences.captureFetchToken();
    const retitleMatch = await ops.projectReplayedNote(
      {
        noteId: 'nte_rt_1',
        content: null,
        etag: 'etag_server_v4',
        ifMatchUsed: 'etag_cached_v1',
        raw: {
          id: 'nte_rt_1',
          title: 'Renamed Two',
          name: 'Renamed Two.md',
          path: '/Notes/Renamed Two.md',
          rel_path: 'Renamed Two.md',
          modified_at: '2026-04-06T16:00:00.000Z',
        },
      },
      { fenceToken: matchToken, expectedGeneration: gen },
    );
    expect(retitleMatch).toMatchObject({
      ok: true,
      written: true,
      versionUpdatedFromResponse: true,
    });
    const afterMatch = await readNoteFromStore({ cache: env.cache }, 'nte_rt_1');
    expect(afterMatch).toMatchObject({
      title: 'Renamed Two',
      name: 'Renamed Two.md',
      path: '/Notes/Renamed Two.md',
      etag: 'etag_server_v4',
      modifiedAt: '2026-04-06T16:00:00.000Z',
    });

    // Case C: Explicit `updateVersionFromResponse: false` overrides even when content is supplied.
    const explicitFalseToken = env.core.fences.captureFetchToken();
    const retitleExplicitFalse = await ops.projectReplayedNote(
      {
        noteId: 'nte_rt_1',
        content: 'Cached older body #alpha',
        etag: 'etag_should_not_stamp',
        updateVersionFromResponse: false,
        raw: {
          id: 'nte_rt_1',
          title: 'Renamed Three',
          name: 'Renamed Three.md',
          path: '/Notes/Renamed Three.md',
          rel_path: 'Renamed Three.md',
          modified_at: '2026-04-07T17:00:00.000Z',
        },
      },
      { fenceToken: explicitFalseToken, expectedGeneration: gen },
    );
    expect(retitleExplicitFalse).toMatchObject({
      ok: true,
      written: true,
      versionUpdatedFromResponse: false,
    });
    const afterExplicitFalse = await readNoteFromStore({ cache: env.cache }, 'nte_rt_1');
    expect(afterExplicitFalse).toMatchObject({
      title: 'Renamed Three',
      etag: 'etag_server_v4',
      modifiedAt: '2026-04-06T16:00:00.000Z',
    });

    // Case D: PATCH returns authoritative content (or "already has this title" GET snapshot) -> stamps version.
    const withBodyToken = env.core.fences.captureFetchToken();
    const retitleWithBody = await ops.projectReplayedNote(
      {
        noteId: 'nte_rt_1',
        content: 'Fresh body with rewritten [[self]] link #updated',
        etag: 'etag_server_v5',
        raw: {
          id: 'nte_rt_1',
          title: 'Renamed Four',
          name: 'Renamed Four.md',
          path: '/Notes/Renamed Four.md',
          rel_path: 'Renamed Four.md',
          modified_at: '2026-04-08T18:00:00.000Z',
        },
      },
      { fenceToken: withBodyToken, expectedGeneration: gen },
    );
    expect(retitleWithBody).toMatchObject({
      ok: true,
      written: true,
      versionUpdatedFromResponse: true,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_rt_1')).toMatchObject({
      title: 'Renamed Four',
      content: 'Fresh body with rewritten [[self]] link #updated',
      tags: ['updated'],
      etag: 'etag_server_v5',
      modifiedAt: '2026-04-08T18:00:00.000Z',
    });
  });

  it('skips incomplete uncached payloads, respects rebuild generation, and contains disk-full without recording write epochs', async () => {
    const token = env.core.fences.captureFetchToken();
    const gen = env.core.queue.captureGeneration();

    // Uncached note missing title/name/path skips cleanly without error or epoch bump.
    const incomplete = await ops.projectReplayedNote(
      {
        noteId: 'nte_partial',
        content: 'some body',
        etag: 'etag_p',
        raw: { id: 'nte_partial' },
      },
      { fenceToken: token, expectedGeneration: gen },
    );
    expect(incomplete).toMatchObject({
      ok: true,
      written: false,
      skippedIncomplete: true,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_partial')).toBeNull();
    expect(writeOrder.getCommittedToken('nte_partial')).toBeUndefined();

    // Uncached note with omitted content (PATCH without body) also skips cleanly.
    const noBodyUncached = await ops.projectReplayedNote(
      {
        noteId: 'nte_no_body',
        content: null,
        etag: 'etag_nb',
        raw: {
          id: 'nte_no_body',
          title: 'No Body',
          name: 'No Body.md',
          path: '/Notes/No Body.md',
        },
      },
      { fenceToken: token, expectedGeneration: gen },
    );
    expect(noBodyUncached).toMatchObject({
      ok: true,
      written: false,
      skippedIncomplete: true,
    });
    expect(writeOrder.getCommittedToken('nte_no_body')).toBeUndefined();

    // Stale rebuild generation discards write before commit.
    await env.cache.rebuild();
    const staleGenRes = await ops.projectReplayedNote(
      {
        noteId: 'nte_gen',
        content: 'stale gen',
        etag: 'etag_g',
        raw: {
          id: 'nte_gen',
          title: 'Gen',
          name: 'Gen.md',
          path: '/Notes/Gen.md',
        },
      },
      { fenceToken: token, expectedGeneration: gen },
    );
    expect(staleGenRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      written: false,
    });
    expect(writeOrder.getCommittedToken('nte_gen')).toBeUndefined();

    // Disk-full error is contained without throwing, recording epochs, or superseding prior fences.
    const currentGen = env.core.queue.captureGeneration();
    env.core.fences.fenceId('notes', 'nte_df');
    const postFenceToken = env.core.fences.captureFetchToken();
    env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
    const diskFullRes = await ops.projectReplayedNote(
      {
        noteId: 'nte_df',
        content: 'disk full body',
        etag: 'etag_df',
        raw: {
          id: 'nte_df',
          title: 'Disk Full',
          name: 'Disk Full.md',
          path: '/Notes/Disk Full.md',
        },
      },
      { fenceToken: postFenceToken, expectedGeneration: currentGen },
    );
    expect(diskFullRes).toMatchObject({
      ok: false,
      skipped: true,
      stoppedReason: 'disk_full',
      written: false,
    });
    expect(writeOrder.getCommittedToken('nte_df')).toBeUndefined();
    expect(env.core.fences.sizeForApp('notes')).toBe(1);
    expect(env.diskFullErrors).toHaveLength(1);
  });
});

describe('Notes store Phase 1 sync-reconciliation delegate: reconcileSyncChanges', () => {
  let env: StoreCoreTestContext;
  let writeOrder: NotesWriteOrderTracker;
  let ops: NotesProjectionOperations;
  let coordinator: SyncReconcileCoordinator;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
    writeOrder = createNotesWriteOrderTracker();
    ops = createNotesProjectionOperations({
      core: env.core,
      writeOrder,
    });
    coordinator = createSyncReconcileCoordinator({
      cache: env.cache,
      queue: env.core.queue,
      fences: env.core.fences,
      onDiskFull: (err) => env.diskFullErrors.push(err),
      teardownSignal: env.teardownAbortController.signal,
      storeDelegates: createStrictSyncReconcileStoreDelegates({
        notes: ops.reconcileSyncChanges,
      }),
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('toggles note_pin upsert/delete in place without deleting or fencing, records post-commit write epochs via onChunkCommitted so older batches cannot revert, and records no epoch on rollback', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_pin_1', pinned: false, content: 'pin body 1' }),
      makeOfflineNoteInput({ noteId: 'nte_pin_2', pinned: true, content: 'pin body 2' }),
    ]);

    // An older hydration batch starts BEFORE the sync pin arrives.
    const olderBatchToken = env.core.fences.captureFetchToken();

    // 1. note_pin upsert sets pinned=1 without deleting or fencing, and records markEpoch post-commit.
    const pinMark = coordinator.markSyncTombstones([
      {
        seq: 1,
        pillar: 'notes',
        resource_type: 'note_pin',
        resource_id: 'nte_pin_1',
        op: 'upsert',
      },
      {
        seq: 2,
        pillar: 'notes',
        resource_type: 'note_pin',
        resource_id: 'nte_pin_2',
        op: 'delete',
      },
    ]);
    const reconcileRes = await coordinator.reconcileSyncChanges(
      [
        {
          seq: 1,
          pillar: 'notes',
          resource_type: 'note_pin',
          resource_id: 'nte_pin_1',
          op: 'upsert',
        },
        {
          seq: 2,
          pillar: 'notes',
          resource_type: 'note_pin',
          resource_id: 'nte_pin_2',
          op: 'delete',
        },
      ],
      { tombstoneMark: pinMark },
    );
    expect(reconcileRes).toMatchObject({
      ok: true,
      notesEvicted: 0,
      recentItemsRemoved: 0,
    });

    // Rows are preserved in place with updated pinned flags and ZERO fences recorded.
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_pin_1')).toMatchObject({
      noteId: 'nte_pin_1',
      pinned: true,
      content: 'pin body 1',
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_pin_2')).toMatchObject({
      noteId: 'nte_pin_2',
      pinned: false,
      content: 'pin body 2',
    });
    expect(env.core.fences.sizeForApp('notes')).toBe(0);
    expect(writeOrder.getCommittedToken('nte_pin_1')).toBe(pinMark.markEpoch);
    expect(writeOrder.getCommittedToken('nte_pin_2')).toBe(pinMark.markEpoch);

    // An older in-flight batch carrying pre-sync pinned values is dropped as stale!
    const staleBatch = await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({ noteId: 'nte_pin_1', pinned: false, content: 'older batch 1' }),
        makeOfflineNoteInput({ noteId: 'nte_pin_2', pinned: true, content: 'older batch 2' }),
      ],
      { fenceToken: olderBatchToken },
    );
    expect(staleBatch).toMatchObject({
      ok: true,
      writtenCount: 0,
      staleDroppedCount: 2,
    });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_pin_1'))?.pinned).toBe(true);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_pin_2'))?.pinned).toBe(false);

    // A newer post-sync fetch (token > markEpoch) still writes normally.
    const postSyncToken = env.core.fences.captureFetchToken();
    const freshBatch = await ops.upsertOfflineNotes(
      [makeOfflineNoteInput({ noteId: 'nte_pin_1', pinned: true, content: 'fresh v2' })],
      { fenceToken: postSyncToken },
    );
    expect(freshBatch).toMatchObject({ ok: true, writtenCount: 1, staleDroppedCount: 0 });
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_pin_1'))?.content).toBe('fresh v2');

    // 2. Rollback isolation: if the chunk transaction rolls back, NO write epoch is recorded!
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_pin_rb', pinned: false, content: 'rb body' }),
    ]);
    const rbOrderTracker = createNotesWriteOrderTracker();
    const rbOps = createNotesProjectionOperations({
      core: env.core,
      writeOrder: rbOrderTracker,
    });
    const rbCoordinator = createSyncReconcileCoordinator({
      cache: env.cache,
      queue: env.core.queue,
      fences: env.core.fences,
      onDiskFull: (err) => env.diskFullErrors.push(err),
      storeDelegates: createStrictSyncReconcileStoreDelegates({
        notes: rbOps.reconcileSyncChanges,
        tasks: async () => {
          throw new Error('SQLITE_FULL: simulated mid-chunk failure');
        },
      }),
    });
    const rbRes = await rbCoordinator.reconcileSyncChanges([
      {
        seq: 10,
        pillar: 'notes',
        resource_type: 'note_pin',
        resource_id: 'nte_pin_rb',
        op: 'upsert',
      },
      { seq: 11, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_boom', op: 'delete' },
    ]);
    expect(rbRes).toMatchObject({ ok: false, skipped: true, stoppedReason: 'disk_full' });
    expect(rbOrderTracker.getCommittedToken('nte_pin_rb')).toBeUndefined();
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_pin_rb'))?.pinned).toBe(false);
  });

  it('cascades note_folder delete to recent_opened_items before notes_offline_text and fences non-restored children at markEpoch while preserving later live upserts', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({
        noteId: 'nte_f_dead',
        noteFolderId: 'fld_del',
        title: 'FolderChildDead',
        content: 'dead child body',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_f_restored',
        noteFolderId: 'fld_del',
        title: 'FolderChildRestored',
        content: 'restored child body',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_f_other',
        noteFolderId: 'fld_keep',
        title: 'OtherFolderNote',
        content: 'keep body',
      }),
    ]);
    await env.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_f_dead', 'notes', 'nte_f_dead', 'FolderChildDead', '2026-04-01T12:00:00Z'),
                ('drive:nte_f_dead', 'drive', 'nte_f_dead', 'DriveSameId', '2026-04-01T12:00:00Z'),
                ('notes:nte_f_restored', 'notes', 'nte_f_restored', 'FolderChildRestored', '2026-04-01T12:00:00Z'),
                ('notes:nte_f_other', 'notes', 'nte_f_other', 'OtherFolderNote', '2026-04-01T12:00:00Z')`,
      );
    });

    const preDeleteToken = env.core.fences.captureFetchToken();
    const changes = [
      {
        seq: 20,
        pillar: 'notes',
        resource_type: 'note_folder',
        resource_id: 'fld_del',
        op: 'delete',
      },
      // Later live upsert in the same batch restores/moves nte_f_restored!
      {
        seq: 21,
        pillar: 'notes',
        resource_type: 'note_metadata',
        resource_id: 'nte_f_restored',
        op: 'upsert',
      },
    ] as const;

    const mark = coordinator.markSyncTombstones(changes);
    const postFenceToken = env.core.fences.captureFetchToken();
    const res = await coordinator.reconcileSyncChanges(changes, { tombstoneMark: mark });

    expect(res).toMatchObject({
      ok: true,
      notesEvicted: 2,
      recentItemsRemoved: 2,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_f_dead')).toBeNull();
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_f_restored')).toBeNull();
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_f_other')).not.toBeNull();

    // Only notes pillar recents for fld_del children were removed; drive pillar & fld_keep stay intact.
    const recents = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly pillar: string; readonly item_id: string }>(
        'SELECT pillar, item_id FROM recent_opened_items ORDER BY pillar, item_id',
      ),
    );
    expect(recents).toEqual([
      { pillar: 'drive', item_id: 'nte_f_dead' },
      { pillar: 'notes', item_id: 'nte_f_other' },
    ]);

    // Non-restored child is fenced at markEpoch (blocks pre-delete token, allows post-fence refetch).
    expect(env.core.fences.isIdFenced('notes', 'nte_f_dead', preDeleteToken)).toBe(true);
    expect(env.core.fences.isIdFenced('notes', 'nte_f_dead', mark.markEpoch)).toBe(true);
    expect(env.core.fences.isIdFenced('notes', 'nte_f_dead', postFenceToken)).toBe(false);

    // Child with a later live upsert in the same batch is NOT fenced!
    expect(env.core.fences.isIdFenced('notes', 'nte_f_restored', preDeleteToken)).toBe(false);
    expect(env.core.fences.isIdFenced('notes', 'nte_f_restored', mark.markEpoch)).toBe(false);
  });

  it('cascades note and note_metadata deletes to recent_opened_items before notes_offline_text and cleans FTS5', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_d1', title: 'DeleteNoteOne', content: 'body d1' }),
      makeOfflineNoteInput({ noteId: 'nte_d2', title: 'DeleteMetaTwo', content: 'body d2' }),
    ]);
    await env.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
         VALUES ('notes:nte_d1', 'notes', 'nte_d1', 'DeleteNoteOne', '2026-04-01T12:00:00Z'),
                ('notes:nte_d2', 'notes', 'nte_d2', 'DeleteMetaTwo', '2026-04-01T12:00:00Z'),
                ('notes:nte_uncached', 'notes', 'nte_uncached', 'UncachedNote', '2026-04-01T12:00:00Z')`,
      );
    });

    const preDeleteToken = env.core.fences.captureFetchToken();
    const res = await coordinator.reconcileSyncChanges([
      { seq: 30, pillar: 'notes', resource_type: 'note', resource_id: 'nte_d1', op: 'delete' },
      {
        seq: 31,
        pillar: 'notes',
        resource_type: 'note_metadata',
        resource_id: 'nte_d2',
        op: 'delete',
      },
      {
        seq: 32,
        pillar: 'notes',
        resource_type: 'note',
        resource_id: 'nte_uncached',
        op: 'delete',
      },
      // Live upserts are Phase 1 no-ops.
      {
        seq: 33,
        pillar: 'notes',
        resource_type: 'note_metadata',
        resource_id: 'nte_live',
        op: 'upsert',
      },
    ]);

    expect(res).toMatchObject({
      ok: true,
      notesEvicted: 2,
      recentItemsRemoved: 3,
    });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_d1')).toBeNull();
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_d2')).toBeNull();
    expect(env.core.fences.isIdFenced('notes', 'nte_d1', preDeleteToken)).toBe(true);
    expect(env.core.fences.isIdFenced('notes', 'nte_d2', preDeleteToken)).toBe(true);
    expect(env.core.fences.isIdFenced('notes', 'nte_uncached', preDeleteToken)).toBe(true);

    const remainingRecents = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>('SELECT item_id FROM recent_opened_items'),
    );
    expect(remainingRecents).toEqual([]);

    const ftsHits = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly rowid: number }>(
        `SELECT rowid FROM notes_search_fts WHERE notes_search_fts MATCH 'DeleteNoteOne OR DeleteMetaTwo'`,
      ),
    );
    expect(ftsHits).toEqual([]);
  });

  it('skips fencing a deleted note when followed by a later live upsert in the same batch and ignores non-notes changes in the delegate', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({ noteId: 'nte_reborn', title: 'Reborn', content: 'v1' }),
    ]);

    const preBatchToken = env.core.fences.captureFetchToken();
    const res = await coordinator.reconcileSyncChanges([
      { seq: 40, pillar: 'notes', resource_type: 'note', resource_id: 'nte_reborn', op: 'delete' },
      {
        seq: 41,
        pillar: 'notes',
        resource_type: 'note_metadata',
        resource_id: 'nte_reborn',
        op: 'upsert',
      },
    ]);
    expect(res).toMatchObject({ ok: true, notesEvicted: 1 });
    expect(env.core.fences.isIdFenced('notes', 'nte_reborn', preBatchToken)).toBe(false);

    // Direct call with a non-notes pillar is a clean no-op.
    await env.cache.withTransaction(async (tx) => {
      const result = await ops.reconcileSyncChanges(
        { seq: 42, pillar: 'drive', resource_type: 'item', resource_id: 'drv_1', op: 'delete' },
        {
          tx,
          fences: env.core.fences,
          markEpoch: env.core.fences.captureFetchToken(),
          hasLaterLiveUpsert: () => false,
          evictDriveAndNoteSubtree: async () => ({
            driveEvicted: 0,
            notesEvicted: 0,
            recentItemsRemoved: 0,
            folderPath: null,
            affectedDriveIds: [],
            affectedNoteIds: [],
          }),
          notifyDriveTombstones: () => undefined,
          onChunkCommitted: () => undefined,
        },
      );
      expect(result).toBeUndefined();
    });
  });

  it('skips stale sync note_pin, note delete, and note_folder delete when a strictly newer local write or Undo restore already committed after markEpoch', async () => {
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({
        noteId: 'nte_m1',
        pinned: false,
        noteFolderId: 'fld_m1',
        content: 'm1 body',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_m2_single',
        noteFolderId: 'fld_other',
        content: 'single body',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_m2_folder_restored',
        noteFolderId: 'fld_m2',
        content: 'restored in folder',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_m2_folder_stale',
        noteFolderId: 'fld_m2',
        content: 'evictable in folder',
      }),
    ]);

    // 1. M1: Mark an older unpin sync batch, then commit a newer local pin before reconciling.
    const stalePinChanges = [
      { seq: 50, pillar: 'notes', resource_type: 'note_pin', resource_id: 'nte_m1', op: 'delete' },
    ] as const;
    const stalePinMark = coordinator.markSyncTombstones(stalePinChanges);
    await ops.setNotesPinned(['nte_m1'], true);
    const pinRes = await coordinator.reconcileSyncChanges(stalePinChanges, {
      tombstoneMark: stalePinMark,
    });
    expect(pinRes.ok).toBe(true);
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_m1'))?.pinned).toBe(true);

    // 2. M2 (single note + folder delete): Mark an older delete batch, then commit a newer
    // Undo restore via upsertOfflineNotes before reconciling the older delete batch.
    const staleDeleteChanges = [
      {
        seq: 51,
        pillar: 'notes',
        resource_type: 'note',
        resource_id: 'nte_m2_single',
        op: 'delete',
      },
      {
        seq: 52,
        pillar: 'notes',
        resource_type: 'note_folder',
        resource_id: 'fld_m2',
        op: 'delete',
      },
    ] as const;
    const staleDeleteMark = coordinator.markSyncTombstones(staleDeleteChanges);

    const restoreToken = env.core.fences.captureFetchToken();
    await ops.upsertOfflineNotes(
      [
        makeOfflineNoteInput({
          noteId: 'nte_m2_single',
          noteFolderId: 'fld_other',
          content: 'restored single body',
        }),
        makeOfflineNoteInput({
          noteId: 'nte_m2_folder_restored',
          noteFolderId: 'fld_m2',
          content: 'restored folder child body',
        }),
      ],
      { fenceToken: restoreToken },
    );

    const deleteRes = await coordinator.reconcileSyncChanges(staleDeleteChanges, {
      tombstoneMark: staleDeleteMark,
    });
    expect(deleteRes).toMatchObject({ ok: true, notesEvicted: 1 });
    // Restored notes survived the older delete batch; non-restored sibling in fld_m2 was evicted.
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_m2_single'))?.content).toBe(
      'restored single body',
    );
    expect((await readNoteFromStore({ cache: env.cache }, 'nte_m2_folder_restored'))?.content).toBe(
      'restored folder child body',
    );
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_m2_folder_stale')).toBeNull();
    expect(
      env.core.fences.isIdFenced('notes', 'nte_m2_folder_restored', staleDeleteMark.markEpoch),
    ).toBe(false);
    expect(
      env.core.fences.isIdFenced('notes', 'nte_m2_folder_stale', staleDeleteMark.markEpoch),
    ).toBe(true);
  });

  it('clears stale note_folder_id, parent_id, and rel_path in writeNoteDocument and projectReplayedNote when in_note_folder is false', async () => {
    // Seed two notes inside Note Folder `fld_root` with wikilink-matchable rel_paths.
    await ops.upsertOfflineNotes([
      makeOfflineNoteInput({
        noteId: 'nte_moved_doc',
        title: 'Moved via doc',
        name: 'Moved via doc.md',
        path: '/Notes/Projects/Moved via doc.md',
        relPath: 'Projects/Moved via doc.md',
        parentId: 'fld_projects',
        noteFolderId: 'fld_root',
        inNoteFolder: true,
        content: '# Moved via doc',
      }),
      makeOfflineNoteInput({
        noteId: 'nte_moved_replay',
        title: 'Moved via replay',
        name: 'Moved via replay.md',
        path: '/Notes/Projects/Moved via replay.md',
        relPath: 'Projects/Moved via replay.md',
        parentId: 'fld_projects',
        noteFolderId: 'fld_root',
        inNoteFolder: true,
        content: '# Moved via replay',
      }),
    ]);

    expect(
      await readNoteForLinkLookupFromStore({ cache: env.cache }, 'Projects/Moved via doc', true),
    ).toMatchObject({ noteId: 'nte_moved_doc' });
    expect(
      await readNoteForLinkLookupFromStore({ cache: env.cache }, 'Projects/Moved via replay', true),
    ).toMatchObject({ noteId: 'nte_moved_replay' });

    // 1. writeNoteDocument with `in_note_folder: false` and omitted folder fields.
    const writeRes = await ops.writeNoteDocument({
      id: 'nte_moved_doc',
      title: 'Moved via doc',
      name: 'Moved via doc.md',
      path: '/Archive/Moved via doc.md',
      in_note_folder: false,
      content: '# Moved outside note folder',
      etag: 'etag_moved_doc',
      modified_at: '2026-04-06T12:00:00.000Z',
      size_bytes: 27,
    });
    expect(writeRes.written).toBe(true);
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_moved_doc')).toMatchObject({
      noteId: 'nte_moved_doc',
      path: '/Archive/Moved via doc.md',
      inNoteFolder: false,
      relPath: '',
      parentId: null,
      noteFolderId: null,
    });

    // 2. projectReplayedNote with `in_note_folder: false` and omitted folder fields.
    const replayRes = await ops.projectReplayedNote(
      {
        noteId: 'nte_moved_replay',
        raw: {
          title: 'Moved via replay',
          name: 'Moved via replay.md',
          path: '/Archive/Moved via replay.md',
          in_note_folder: false,
          etag: 'etag_moved_replay',
          modified_at: '2026-04-06T12:05:00.000Z',
        },
        content: '# Replayed outside note folder',
      },
      {
        fenceToken: env.core.fences.captureFetchToken(),
        expectedGeneration: env.core.queue.captureGeneration(),
      },
    );
    expect(replayRes.written).toBe(true);
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_moved_replay')).toMatchObject({
      noteId: 'nte_moved_replay',
      path: '/Archive/Moved via replay.md',
      inNoteFolder: false,
      relPath: '',
      parentId: null,
      noteFolderId: null,
    });

    // Old rel_paths must no longer resolve via wikilink lookup.
    expect(
      await readNoteForLinkLookupFromStore({ cache: env.cache }, 'Projects/Moved via doc', true),
    ).toBeNull();
    expect(
      await readNoteForLinkLookupFromStore({ cache: env.cache }, 'Projects/Moved via replay', true),
    ).toBeNull();

    // Subsequent deletion of the old Note Folder must NOT wrongly evict either moved Note.
    const folderDelete = [
      {
        seq: 99,
        pillar: 'notes',
        resource_type: 'note_folder',
        resource_id: 'fld_root',
        op: 'delete',
      },
    ] as const;
    const mark = coordinator.markSyncTombstones(folderDelete);
    const reconcileRes = await coordinator.reconcileSyncChanges(folderDelete, {
      tombstoneMark: mark,
    });
    expect(reconcileRes).toMatchObject({ ok: true, notesEvicted: 0 });
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_moved_doc')).not.toBeNull();
    expect(await readNoteFromStore({ cache: env.cache }, 'nte_moved_replay')).not.toBeNull();
  });
});
