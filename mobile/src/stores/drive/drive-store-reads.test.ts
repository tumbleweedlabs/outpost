/** @jest-environment node */
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import type { DriveItem, DriveTag } from '../../drive';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createTombstoneFenceRegistry } from '../core/tombstone-fence';
import {
  clearCachedDriveFolderListedTx,
  clearCachedDriveTreeCompleteTx,
  clearDriveFolderTreeDirtyTx,
  deleteCachedDriveFolderLayoutTx,
  deleteDriveBfsCheckpointTx,
  DRIVE_BFS_CHECKPOINT_KEY,
  DRIVE_CACHED_TAGS_KEY,
  DRIVE_CACHED_TREE_META_KEY,
  DRIVE_DEFAULT_WRITE_LANE,
  driveCachedFolderLayoutKey,
  driveCachedFolderListedKey,
  driveCachedViewKey,
  evictDriveSubtreeInTx,
  isCachedDriveFolderListed,
  isDriveFolderTreeDirty,
  markCachedDriveFolderListedTx,
  markDriveFolderTreeDirtyTx,
  readCachedDriveFolderLayout,
  readCachedDriveTags,
  readCachedDriveTreeMeta,
  readCachedDriveViewSnapshot,
  readDriveBfsCheckpoint,
  reconcileDriveBulkTreeTx,
  runDriveFtsTransaction,
  upsertDriveBulkAndSearchItemsTx,
  upsertDriveBulkItemsTx,
  upsertDriveSearchItemsTx,
  writeCachedDriveFolderLayoutTx,
  writeCachedDriveTagsTx,
  writeCachedDriveTreeMetaTx,
  writeCachedDriveViewSnapshotTx,
  writeDriveBfsCheckpointTx,
} from './drive-sqlite';
import {
  isDriveFolderListedFromStore,
  lookupKnownNonNoteDriveIdsFromStore,
  readDriveFolderChildrenFromStore,
  readDriveFolderLayoutFromStore,
  readDriveItemFromStore,
  readDriveItemsByIdsFromStore,
  readDriveListingFromStore,
  readDriveParentIdFromStore,
  readDriveParentMapFromStore,
  readDriveTaggedFromStore,
  readDriveTagsFromStore,
  readDriveTreeMetaFromStore,
} from './drive-reads';
import { createDriveWriteOrderTracker, filterWriteEligibleDriveItems } from './drive-write-epoch';

function makeDriveItem(
  overrides: Partial<DriveItem> & Pick<DriveItem, 'id' | 'name' | 'path'>,
): DriveItem {
  return {
    kind: 'file',
    hidden: false,
    starred: false,
    size_bytes: 128,
    modified_at: '2026-04-01T12:00:00.000Z',
    ...overrides,
  };
}

describe('Drive write-order epoch tracker (ADR-0036)', () => {
  it('blocks stale older-token writes after a newer token commits while isolating separate instances', () => {
    const trackerA = createDriveWriteOrderTracker({ maxEntries: 3 });
    const trackerB = createDriveWriteOrderTracker({ maxEntries: 3 });
    const fencesA = createTombstoneFenceRegistry();

    const oldListingToken = fencesA.captureFetchToken(); // 1
    const newerReplayToken = fencesA.captureFetchToken(); // 2
    const newestFetchToken = fencesA.captureFetchToken(); // 3

    // Before commit, neither token is stale.
    expect(trackerA.isStale('drv_1', oldListingToken)).toBe(false);

    // Commit newer replay for drv_1 on trackerA only.
    trackerA.recordCommitted(['drv_1'], newerReplayToken);
    expect(trackerA.getCommittedToken('drv_1')).toBe(newerReplayToken);
    expect(trackerA.isStale('drv_1', oldListingToken)).toBe(true);
    expect(trackerA.isStale('drv_1', newerReplayToken)).toBe(false);
    expect(trackerA.isStale('drv_1', newestFetchToken)).toBe(false);

    // Never downgrades an already-committed higher token.
    trackerA.recordCommitted(['drv_1'], oldListingToken);
    expect(trackerA.getCommittedToken('drv_1')).toBe(newerReplayToken);

    // Separate store instance (`trackerB`) has zero shared state (ADR-0036).
    expect(trackerB.getCommittedToken('drv_1')).toBeUndefined();
    expect(trackerB.isStale('drv_1', oldListingToken)).toBe(false);

    // Bounded LRU cap evicts the oldest entry and raises `evictedFloorToken` so
    // strictly older tokens stay rejected as stale even after the specific ID is evicted,
    // while same-token chunks (`writeToken === evictedFloorToken`) and tracked IDs remain eligible.
    trackerA.recordCommitted(['drv_2'], newerReplayToken);
    trackerA.recordCommitted(['drv_3'], newerReplayToken);
    // Refresh drv_1 so drv_2 becomes least recently used.
    trackerA.recordCommitted(['drv_1'], newestFetchToken);
    trackerA.recordCommitted(['drv_4'], newestFetchToken);
    expect(trackerA.size()).toBe(3);
    expect(trackerA.getCommittedToken('drv_2')).toBeUndefined();
    expect(trackerA.getCommittedToken('drv_1')).toBe(newestFetchToken);
    expect(trackerA.getCommittedToken('drv_3')).toBe(newerReplayToken);
    expect(trackerA.getCommittedToken('drv_4')).toBe(newestFetchToken);
    expect(trackerA.isStale('drv_2', oldListingToken)).toBe(true);
    expect(trackerA.isStale('drv_2', newerReplayToken)).toBe(false);
    expect(trackerA.isStale('drv_3', newerReplayToken)).toBe(false);
    expect(trackerA.isStale('drv_2', newestFetchToken)).toBe(false);
    // Once a `newestFetchToken` entry is evicted, `evictedFloorToken` advances to `newestFetchToken`
    // so `newerReplayToken` is strictly `< evictedFloorToken` (stale for evicted IDs), while a
    // still-tracked ID at `newestFetchToken` remains eligible (never falls through to evictedFloorToken).
    const postEvictToken = fencesA.captureFetchToken();
    trackerA.recordCommitted(['drv_5'], postEvictToken); // evicts drv_3 (token 2)
    trackerA.recordCommitted(['drv_6'], postEvictToken); // evicts drv_1 (token 3) => evictedFloorToken = 3
    expect(trackerA.isStale('drv_2', newerReplayToken)).toBe(true);
    expect(trackerA.isStale('drv_4', newestFetchToken)).toBe(false);
    // Separate trackerB is unaffected by trackerA's evictedFloorToken.
    expect(trackerB.isStale('drv_2', newerReplayToken)).toBe(false);

    // Metadata LRU eviction follows the exact same strict `<` rule.
    const metaTracker = createDriveWriteOrderTracker({ maxMetadataEntries: 2 });
    metaTracker.recordMetadataCommitted('meta_a', newerReplayToken);
    metaTracker.recordMetadataCommitted('meta_b', newerReplayToken);
    metaTracker.recordMetadataCommitted('meta_c', newestFetchToken); // evicts meta_a (token 2)
    expect(metaTracker.isMetadataStale('meta_a', oldListingToken)).toBe(true);
    expect(metaTracker.isMetadataStale('meta_a', newerReplayToken)).toBe(false);
    expect(metaTracker.isMetadataStale('meta_b', newerReplayToken)).toBe(false);
    metaTracker.recordMetadataCommitted('meta_d', postEvictToken); // evicts meta_b (token 2)
    metaTracker.recordMetadataCommitted('meta_e', postEvictToken); // evicts meta_c (token 3) => floor 3
    expect(metaTracker.isMetadataStale('meta_a', newerReplayToken)).toBe(true);
    expect(metaTracker.isMetadataStale('meta_d', postEvictToken)).toBe(false);

    // Combined fence + write-order eligibility filter drops both fenced and stale items.
    const batchToken = fencesA.captureFetchToken(); // 4
    fencesA.fenceId('drive', 'drv_fenced'); // 5
    const afterBatchToken = fencesA.captureFetchToken(); // 6
    trackerA.recordCommitted(['drv_stale'], afterBatchToken);

    const eligibility = filterWriteEligibleDriveItems({
      items: [{ id: 'drv_ok' }, { id: 'drv_fenced' }, { id: 'drv_stale' }],
      writeToken: batchToken,
      fences: fencesA,
      writeOrder: trackerA,
      extractId: (item) => item.id,
    });
    expect(eligibility.kept.map((i) => i.id)).toEqual(['drv_ok']);
    expect(eligibility.fencedDropped.map((i) => i.id)).toEqual(['drv_fenced']);
    expect(eligibility.staleDropped.map((i) => i.id)).toEqual(['drv_stale']);
  });
});

describe('Drive SQLite inline primitives & cache_values backward compatibility', () => {
  let env: StoreCoreTestContext;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('executes bulk, FTS5, subtree eviction, snapshot pruning, and metadata ops inline inside useFtsLane transactions', async () => {
    const workFolder = makeDriveItem({
      id: 'f_work',
      kind: 'folder',
      name: 'Work',
      path: '/Work',
      size_bytes: 0,
    });
    const workspaceFolder = makeDriveItem({
      id: 'f_workspace',
      kind: 'folder',
      name: 'Workspace',
      path: '/Workspace',
      size_bytes: 0,
    });
    const childNote = makeDriveItem({
      id: 'n_child',
      kind: 'file',
      parent_id: 'f_work',
      name: 'plan.md',
      path: '/Work/plan.md',
      tags: ['#Roadmap/Q2'],
    });
    const movedFile = makeDriveItem({
      id: 'd_moved',
      kind: 'file',
      parent_id: 'f_workspace',
      name: 'moved.pdf',
      // Stale path still carries `/Work/` prefix even though parent moved to `f_workspace`.
      path: '/Work/moved.pdf',
    });
    const siblingFile = makeDriveItem({
      id: 'd_sibling',
      kind: 'file',
      parent_id: 'f_workspace',
      name: 'sibling.txt',
      path: '/Workspace/sibling.txt',
    });
    const snapshotOnlyChild = makeDriveItem({
      id: 'd_snap_only',
      kind: 'file',
      parent_id: 'f_work',
      name: 'ephemeral.pdf',
      path: '/Work/ephemeral.pdf',
    });

    const writeOutcome = await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkAndSearchItemsTx(
        tx,
        [workFolder, workspaceFolder, childNote, movedFile, siblingFile],
        { now: '2026-04-02T10:00:00.000Z' },
      );
      await markCachedDriveFolderListedTx(tx, 'f_work', '2026-04-02T10:00:00.000Z');
      await writeCachedDriveFolderLayoutTx(tx, 'f_work', 'grid', '2026-04-02T10:00:00.000Z');
      await writeCachedDriveTreeMetaTx(
        tx,
        {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-02T10:00:00.000Z',
          itemCount: 5,
        },
        '2026-04-02T10:00:00.000Z',
      );
      await writeDriveBfsCheckpointTx(
        tx,
        {
          remainingQueue: ['f_work'],
          visited: ['root'],
          observedIds: ['f_work', 'n_child'],
          page1Seq: '42',
          startedAtIso: '2026-04-02T10:00:00.000Z',
        },
        '2026-04-02T10:00:00.000Z',
      );
      await markDriveFolderTreeDirtyTx(tx, '2026-04-02T10:00:00.000Z');
      await writeCachedDriveViewSnapshotTx(
        tx,
        'recent',
        false,
        {
          items: [childNote, movedFile, siblingFile, snapshotOnlyChild],
          hasMore: false,
        },
        '2026-04-02T10:00:00.000Z',
      );
      // Seed notes_offline_text and recent_opened_items for cascade verification.
      await tx.run(
        `INSERT INTO notes_offline_text (
          note_id, title, name, path, rel_path, parent_id, note_folder_id,
          in_note_folder, pinned, tags_json, tags_text, headings_json,
          content, content_bytes, etag, modified_at, modified_ms, last_opened_ms, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'n_child',
          'Plan',
          'plan.md',
          '/Work/plan.md',
          'Work/plan.md',
          'f_work',
          null,
          1,
          0,
          '[]',
          '',
          '[]',
          'body',
          4,
          'e1',
          '2026-04-02T10:00:00.000Z',
          1000,
          0,
          '2026-04-02T10:00:00.000Z',
        ],
      );
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
         VALUES ('drive:n_child', 'drive', 'n_child', 'plan.md', '/Work', '/drive/n_child', NULL, '2026-04-02T10:00:00.000Z'),
                ('notes:n_child', 'notes', 'n_child', 'Plan', '/Work', '/notes/n_child', NULL, '2026-04-02T10:00:00.000Z'),
                ('drive:d_sibling', 'drive', 'd_sibling', 'sibling.txt', '/Workspace', '/drive/d_sibling', NULL, '2026-04-02T10:00:00.000Z')`,
      );
    });
    expect(writeOutcome.ok).toBe(true);

    // Verify FTS5 triggers indexed the upserted item cleanly.
    const ftsRows = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        `SELECT d.item_id
         FROM drive_search_fts
         JOIN drive_search_items d ON d.fts_rowid = drive_search_fts.rowid
         WHERE drive_search_fts MATCH 'roadmap'`,
      ),
    );
    expect(ftsRows.map((r) => r.item_id)).toEqual(['n_child']);

    expect(await isCachedDriveFolderListed(env.cache, 'f_work')).toBe(true);
    expect(await readCachedDriveFolderLayout(env.cache, 'f_work')).toBe('grid');
    expect(await isDriveFolderTreeDirty(env.cache)).toBe(true);
    expect(await readDriveBfsCheckpoint(env.cache)).toEqual({
      remainingQueue: ['f_work'],
      visited: ['root'],
      observedIds: ['f_work', 'n_child'],
      page1Seq: '42',
      startedAtIso: '2026-04-02T10:00:00.000Z',
    });

    // Evict f_work subtree atomically inside a useFtsLane transaction.
    const evictOutcome = await runDriveFtsTransaction(env.core, (tx) =>
      evictDriveSubtreeInTx(tx, ['f_work'], { now: '2026-04-02T11:00:00.000Z' }),
    );
    expect(evictOutcome.ok).toBe(true);
    if (!evictOutcome.ok) {
      return;
    }
    expect(new Set(evictOutcome.value.affectedDriveIds)).toEqual(new Set(['f_work', 'n_child']));
    expect(evictOutcome.value.affectedNoteIds).toEqual(['n_child']);
    expect(evictOutcome.value.recentItemsRemoved).toBe(2);

    // Bulk & search tables lost f_work + n_child, but KEPT movedFile + workspaceFolder + siblingFile!
    const remainingBulk = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        'SELECT item_id FROM drive_cached_items ORDER BY item_id',
      ),
    );
    expect(remainingBulk.map((r) => r.item_id)).toEqual(['d_moved', 'd_sibling', 'f_workspace']);

    const remainingNotes = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly note_id: string }>('SELECT note_id FROM notes_offline_text'),
    );
    expect(remainingNotes).toEqual([]);

    // Folder-listed marker for evicted folder cleared.
    expect(await isCachedDriveFolderListed(env.cache, 'f_work')).toBe(false);

    // Recent snapshot pruned n_child and snapshotOnlyChild, but KEPT movedFile & siblingFile.
    const recentAfter = await readCachedDriveViewSnapshot(env.cache, 'recent', false);
    expect(recentAfter?.items.map((i) => i.id)).toEqual(['d_moved', 'd_sibling']);

    // Verify metadata clearing helpers & tree sweep cutoff.
    await runDriveFtsTransaction(env.core, async (tx) => {
      await clearCachedDriveTreeCompleteTx(tx, '2026-04-02T12:00:00.000Z');
      await deleteDriveBfsCheckpointTx(tx);
      await clearDriveFolderTreeDirtyTx(tx);
      await deleteCachedDriveFolderLayoutTx(tx, 'f_work');
      await markCachedDriveFolderListedTx(tx, null, '2026-04-02T12:00:00.000Z');
      await clearCachedDriveFolderListedTx(tx, null);

      // Write one newer row after cutoff, then sweep with cutoff.
      await upsertDriveBulkAndSearchItemsTx(
        tx,
        [makeDriveItem({ id: 'd_newer', name: 'newer.txt', path: '/newer.txt' })],
        { now: '2026-04-02T12:30:00.000Z' },
      );
      const sweep = await reconcileDriveBulkTreeTx(tx, ['f_workspace'], {
        onlyAtOrBeforeCachedAt: '2026-04-02T10:30:00.000Z',
      });
      expect(new Set(sweep.deletedIds)).toEqual(new Set(['d_moved', 'd_sibling']));
    });

    expect((await readCachedDriveTreeMeta(env.cache))?.complete).toBe(false);
    expect(await readDriveBfsCheckpoint(env.cache)).toBeNull();
    expect(await isDriveFolderTreeDirty(env.cache)).toBe(false);
    expect(await readCachedDriveFolderLayout(env.cache, 'f_work')).toBeUndefined();
    expect(await isCachedDriveFolderListed(env.cache, null)).toBe(false);

    // d_newer survived the sweep because cached_at > cutoff.
    const postSweepIds = await env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        'SELECT item_id FROM drive_cached_items ORDER BY item_id',
      ),
    );
    expect(postSweepIds.map((r) => r.item_id)).toEqual(['d_newer', 'f_workspace']);
  });

  it('reads legacy bare-array and legacy-object cache_values plus showHidden: true -> false fallback', async () => {
    const visibleItem = makeDriveItem({
      id: 'd_vis',
      name: 'readme.md',
      path: '/readme.md',
      hidden: false,
    });
    const hiddenItem = makeDriveItem({ id: 'd_hid', name: '.env', path: '/.env', hidden: true });
    const tag: DriveTag = { path: 'work', count: 3 };

    // 1. Legacy bare-array Recent snapshot stored ONLY under `showHidden: true`.
    await env.cache.setValue(driveCachedViewKey('recent', true), [visibleItem, hiddenItem]);
    const fallbackRecent = await readCachedDriveViewSnapshot(env.cache, 'recent', false);
    expect(fallbackRecent).toEqual({ items: [visibleItem], hasMore: false });
    const fullRecent = await readCachedDriveViewSnapshot(env.cache, 'recent', true);
    expect(fullRecent).toEqual({ items: [visibleItem, hiddenItem], hasMore: false });

    // 2. Legacy wrapped-object Starred snapshot with `hasMore: true` under `showHidden: true`.
    await env.cache.setValue(driveCachedViewKey('starred', true), {
      items: [visibleItem, hiddenItem],
      hasMore: true,
      cachedAt: '2026-04-01T00:00:00.000Z',
    });
    const fallbackStarred = await readCachedDriveViewSnapshot(env.cache, 'starred', false);
    expect(fallbackStarred).toEqual({ items: [visibleItem], hasMore: true });

    // 3. Legacy bare-array tags, legacy tree-meta, legacy folder-layout, legacy folder-listed, legacy BFS checkpoint.
    await env.cache.setValue(DRIVE_CACHED_TAGS_KEY, [tag]);
    expect(await readCachedDriveTags(env.cache)).toEqual([tag]);
    await env.cache.setValue(DRIVE_CACHED_TAGS_KEY, {
      items: [tag],
      cachedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(await readCachedDriveTags(env.cache)).toEqual([tag]);

    await env.cache.setValue(DRIVE_CACHED_TREE_META_KEY, {
      complete: true,
      strategy: 'bfs',
      syncedAt: '2026-04-01T00:00:00.000Z',
      itemCount: 12,
    });
    expect(await readCachedDriveTreeMeta(env.cache)).toEqual({
      complete: true,
      strategy: 'bfs',
      syncedAt: '2026-04-01T00:00:00.000Z',
      itemCount: 12,
    });

    await env.cache.setValue(driveCachedFolderLayoutKey('f_1'), {
      layout: 'list',
      cachedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(await readCachedDriveFolderLayout(env.cache, 'f_1')).toBe('list');

    await env.cache.setValue(driveCachedFolderListedKey('f_1'), {
      listedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(await isCachedDriveFolderListed(env.cache, 'f_1')).toBe(true);

    await env.cache.setValue(DRIVE_BFS_CHECKPOINT_KEY, {
      remainingQueue: [null, 'f_2'],
      visited: [],
      observedIds: ['f_1'],
      page1Seq: null,
      startedAtIso: '2026-04-01T00:00:00.000Z',
    });
    expect(await readDriveBfsCheckpoint(env.cache)).toEqual({
      remainingQueue: [null, 'f_2'],
      visited: [],
      observedIds: ['f_1'],
      page1Seq: null,
      startedAtIso: '2026-04-01T00:00:00.000Z',
    });

    // Also verify envelope-written tags read back identically.
    await runDriveFtsTransaction(env.core, (tx) =>
      writeCachedDriveTagsTx(tx, [tag], '2026-04-02T00:00:00.000Z'),
    );
    expect(await readCachedDriveTags(env.cache)).toEqual([tag]);
  });

  it('serializes runDriveFtsTransaction with serializeCacheFtsWrite without deadlocking and prunes legacy hidden snapshots without creating visible ones', async () => {
    const gate = createDeferred<void>();
    const order: string[] = [];

    const legacyHolder = serializeCacheFtsWrite(env.cache, async () => {
      order.push('legacy:start');
      await gate.promise;
      order.push('legacy:end');
    });
    await flushMicrotasks();

    const fWork = makeDriveItem({
      id: 'f_w',
      kind: 'folder',
      name: 'W',
      path: '/W',
      size_bytes: 0,
    });
    const dInW = makeDriveItem({
      id: 'd_in_w',
      parent_id: 'f_w',
      name: 'a.md',
      path: '/W/a.md',
      hidden: true,
    });
    const dKeep = makeDriveItem({ id: 'd_keep', name: 'k.md', path: '/k.md', hidden: true });

    // Seed legacy bare-array snapshot ONLY under `:hidden` (never `:visible`).
    await env.cache.setValue(driveCachedViewKey('starred', true), [dInW, dKeep]);

    const storeTxPromise = runDriveFtsTransaction(env.core, async (tx) => {
      order.push('store:tx');
      await upsertDriveBulkAndSearchItemsTx(tx, [fWork, dInW, dKeep]);
      return evictDriveSubtreeInTx(tx, ['f_w']);
    });
    await flushMicrotasks();

    // Store transaction must wait behind the active legacy FTS lane holder.
    expect(order).toEqual(['legacy:start']);

    gate.resolve();
    const [, outcome] = await Promise.all([legacyHolder, storeTxPromise]);
    expect(order).toEqual(['legacy:start', 'legacy:end', 'store:tx']);
    expect(outcome.ok).toBe(true);

    // `:hidden` snapshot was pruned; `:visible` key was NOT materialized.
    const hiddenSnap = await readCachedDriveViewSnapshot(env.cache, 'starred', true);
    expect(hiddenSnap?.items.map((i) => i.id)).toEqual(['d_keep']);
    const rawVisible = await env.cache.getValue(driveCachedViewKey('starred', false));
    expect(rawVisible).toBeNull();
  });

  it('clears folder-listed markers for swept folders while preserving uncached directly-listed markers, and keeps default laneKey when undefined is passed', async () => {
    const fSwept = makeDriveItem({
      id: 'f_swept',
      kind: 'folder',
      name: 'Swept',
      path: '/Swept',
      size_bytes: 0,
    });
    const fKeep = makeDriveItem({
      id: 'f_keep',
      kind: 'folder',
      name: 'Keep',
      path: '/Keep',
      size_bytes: 0,
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [fSwept, fKeep], { now: '2026-04-01T00:00:00.000Z' });
      await markCachedDriveFolderListedTx(tx, 'f_swept', '2026-04-01T00:00:00.000Z');
      // Directly-listed folder whose own row isn't in `drive_cached_items` yet.
      await markCachedDriveFolderListedTx(tx, 'f_listed_only', '2026-04-01T00:00:00.000Z');
    });

    await runDriveFtsTransaction(env.core, (tx) => reconcileDriveBulkTreeTx(tx, ['f_keep']));

    expect(await isCachedDriveFolderListed(env.cache, 'f_swept')).toBe(false);
    expect(await isCachedDriveFolderListed(env.cache, 'f_listed_only')).toBe(true);

    // Verify `{ laneKey: undefined }` still serializes on `DRIVE_DEFAULT_WRITE_LANE`.
    const laneGate = createDeferred<void>();
    const laneOrder: string[] = [];
    const holder = env.core.queue.enqueue(DRIVE_DEFAULT_WRITE_LANE, async () => {
      laneOrder.push('holder:start');
      await laneGate.promise;
      laneOrder.push('holder:end');
    });
    await flushMicrotasks();

    const txWithUndefinedLane = runDriveFtsTransaction(
      env.core,
      async () => {
        laneOrder.push('undefined-lane:tx');
      },
      { laneKey: undefined },
    );
    await flushMicrotasks();
    expect(laneOrder).toEqual(['holder:start']);

    laneGate.resolve();
    await Promise.all([holder, txWithUndefinedLane]);
    expect(laneOrder).toEqual(['holder:start', 'holder:end', 'undefined-lane:tx']);
  });
});

describe('Drive store frame-1 local SQLite reads', () => {
  let env: StoreCoreTestContext;

  beforeEach(async () => {
    env = await createStoreCoreTestContext();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('readItem and readItemsByIds prefer bulk drive_cached_items over drive_search_items and preserve order', async () => {
    const bulkRich = makeDriveItem({
      id: 'd_both',
      name: 'spec.pdf',
      path: '/spec.pdf',
      mime_type: 'application/pdf',
      write_etag: 'etag-rich-1',
      explicit_tags: ['architecture'],
      tags: ['architecture'],
      size_bytes: 2048,
    });
    const staleSearch = makeDriveItem({
      id: 'd_both',
      name: 'spec-old.pdf',
      path: '/spec-old.pdf',
      size_bytes: 100,
    });
    const searchOnly = makeDriveItem({
      id: 'd_search_only',
      parent_id: 'f_1',
      name: 'notes.md',
      path: '/Work/notes.md',
      mime_type: 'text/markdown',
      tags: ['work/q2'],
      starred: true,
      size_bytes: 512,
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [bulkRich]);
      await upsertDriveSearchItemsTx(tx, [staleSearch, searchOnly]);
    });

    expect(await readDriveItemFromStore(env.core, 'd_both')).toEqual(bulkRich);
    expect(await readDriveItemFromStore(env.core, 'd_search_only')).toEqual({
      id: 'd_search_only',
      kind: 'file',
      parent_id: 'f_1',
      name: 'notes.md',
      path: '/Work/notes.md',
      mime_type: 'text/markdown',
      hidden: false,
      starred: true,
      size_bytes: 512,
      modified_at: '2026-04-01T12:00:00.000Z',
      tags: ['work/q2'],
    });
    expect(await readDriveItemFromStore(env.core, 'd_missing')).toBeNull();
    expect(await readDriveItemFromStore(env.core, '   ')).toBeNull();

    // Order preserved, missing omitted, duplicates collapsed, bulk takes precedence.
    const batch = await readDriveItemsByIdsFromStore(env.core, [
      'd_search_only',
      'd_missing',
      'd_both',
      'd_search_only',
    ]);
    expect(batch.map((i) => i.id)).toEqual(['d_search_only', 'd_both']);
    expect(batch[1]?.write_etag).toBe('etag-rich-1');
    expect(batch[1]?.explicit_tags).toEqual(['architecture']);
  });

  it('readParentMap and readParentId normalize root parents ("" vs null) with bulk precedence', async () => {
    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        // Root in bulk (`parent_id` stored as `''`), even though search still has stale parent.
        makeDriveItem({ id: 'd_moved_to_root', name: 'root.txt', path: '/root.txt' }),
        // Nested in bulk overriding stale search parent.
        makeDriveItem({
          id: 'd_nested',
          parent_id: 'f_new',
          name: 'nested.txt',
          path: '/New/nested.txt',
        }),
      ]);
      await upsertDriveSearchItemsTx(tx, [
        makeDriveItem({
          id: 'd_moved_to_root',
          parent_id: 'f_old',
          name: 'root.txt',
          path: '/Old/root.txt',
        }),
        makeDriveItem({
          id: 'd_nested',
          parent_id: 'f_old',
          name: 'nested.txt',
          path: '/Old/nested.txt',
        }),
        // Search-only root (`parent_id` stored as SQL NULL).
        makeDriveItem({ id: 'd_search_root', name: 'sroot.txt', path: '/sroot.txt' }),
        // Search-only nested.
        makeDriveItem({
          id: 'd_search_child',
          parent_id: 'f_search',
          name: 'schild.txt',
          path: '/Search/schild.txt',
        }),
      ]);
    });

    const parentMap = await readDriveParentMapFromStore(env.core);
    expect(parentMap.get('d_moved_to_root')).toBeNull();
    expect(parentMap.get('d_nested')).toBe('f_new');
    expect(parentMap.get('d_search_root')).toBeNull();
    expect(parentMap.get('d_search_child')).toBe('f_search');
    expect(parentMap.get('d_unknown')).toBeUndefined();

    // `readParentId` matches `readParentMap().get(id)` for every case.
    for (const id of [
      'd_moved_to_root',
      'd_nested',
      'd_search_root',
      'd_search_child',
      'd_unknown',
    ]) {
      expect(await readDriveParentIdFromStore(env.core, id)).toBe(parentMap.get(id));
    }
  });

  it('lookupKnownNonNoteDriveIds checks both tables with bulk precedence and treats empty extension as unknown', async () => {
    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        makeDriveItem({
          id: 'b_folder',
          kind: 'folder',
          name: 'Docs',
          path: '/Docs',
          size_bytes: 0,
        }),
        makeDriveItem({ id: 'b_pdf', name: 'report.pdf', path: '/report.pdf' }),
        makeDriveItem({ id: 'b_md', name: 'Guide.MD', path: '/Guide.MD' }),
        makeDriveItem({ id: 'b_noext', name: 'Makefile', path: '/Makefile' }),
        makeDriveItem({ id: 'b_dotfile', name: '.gitignore', path: '/.gitignore', hidden: true }),
        // Conflict: bulk says .md, search says .pdf -> bulk wins (NOT non-Note).
        makeDriveItem({ id: 'c_bulk_md', name: 'converted.md', path: '/converted.md' }),
        // Conflict: bulk says empty extension, search says .pdf -> bulk wins (unknown, NOT non-Note).
        makeDriveItem({ id: 'c_bulk_noext', name: 'README', path: '/README' }),
        // Conflict: bulk says folder, search says .md -> bulk wins (non-Note).
        makeDriveItem({
          id: 'c_bulk_folder',
          kind: 'folder',
          name: 'notes.md',
          path: '/notes.md',
          size_bytes: 0,
        }),
      ]);
      await upsertDriveSearchItemsTx(tx, [
        makeDriveItem({
          id: 's_folder',
          kind: 'folder',
          name: 'Photos',
          path: '/Photos',
          size_bytes: 0,
        }),
        makeDriveItem({ id: 's_png', name: 'pic.png', path: '/pic.png' }),
        makeDriveItem({ id: 's_md', name: 'memo.md', path: '/memo.md' }),
        makeDriveItem({ id: 's_noext', name: 'LICENSE', path: '/LICENSE' }),
        makeDriveItem({ id: 'c_bulk_md', name: 'converted.pdf', path: '/converted.pdf' }),
        makeDriveItem({ id: 'c_bulk_noext', name: 'README.pdf', path: '/README.pdf' }),
        makeDriveItem({ id: 'c_bulk_folder', kind: 'file', name: 'notes.md', path: '/notes.md' }),
      ]);
    });

    const nonNotes = await lookupKnownNonNoteDriveIdsFromStore(env.core, [
      'b_folder',
      'b_pdf',
      'b_md',
      'b_noext',
      'b_dotfile',
      'c_bulk_md',
      'c_bulk_noext',
      'c_bulk_folder',
      's_folder',
      's_png',
      's_md',
      's_noext',
      'unknown_id',
    ]);

    expect([...nonNotes].sort()).toEqual([
      'b_folder',
      'b_pdf',
      'c_bulk_folder',
      's_folder',
      's_png',
    ]);
  });

  it('readListing handles folder breadcrumbs, folder_layout, derived stats pre- vs post-complete, and empty disambiguation', async () => {
    const fParent = makeDriveItem({
      id: 'f_parent',
      kind: 'folder',
      name: 'Projects',
      path: '/Projects',
      size_bytes: 0,
      // Server-provided count before full tree is complete.
      item_count: 10,
      has_subfolders: true,
      modified_at: '2026-03-01T00:00:00.000Z',
    });
    const fEmpty = makeDriveItem({
      id: 'f_empty',
      kind: 'folder',
      parent_id: 'f_parent',
      name: 'EmptySub',
      path: '/Projects/EmptySub',
      size_bytes: 0,
    });
    const fNoServerCount = makeDriveItem({
      id: 'f_recursive',
      kind: 'folder',
      name: 'Recursive',
      path: '/Recursive',
      size_bytes: 0,
      modified_at: '2026-02-01T00:00:00.000Z',
    });
    const recChild = makeDriveItem({
      id: 'd_rec_child',
      parent_id: 'f_recursive',
      name: 'a.txt',
      path: '/Recursive/a.txt',
      modified_at: '2026-04-05T08:00:00.000Z',
    });
    const recHiddenChild = makeDriveItem({
      id: 'd_rec_hidden',
      parent_id: 'f_recursive',
      name: '.secret',
      path: '/Recursive/.secret',
      hidden: true,
      modified_at: '2026-04-06T08:00:00.000Z',
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [fParent, fEmpty, fNoServerCount, recChild, recHiddenChild]);
      await writeCachedDriveFolderLayoutTx(tx, 'f_empty', 'grid');
    });

    // Pre-complete: fParent preserves server-provided `item_count: 10`; fNoServerCount derives count (1 visible).
    const preCompleteRoot = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(preCompleteRoot.hasCachedData).toBe(true);
    const parentRowPre = preCompleteRoot.listing.items?.find((i) => i.id === 'f_parent');
    const recRowPre = preCompleteRoot.listing.items?.find((i) => i.id === 'f_recursive');
    expect(parentRowPre?.item_count).toBe(10);
    expect(recRowPre?.item_count).toBe(1);
    expect(recRowPre?.modified_at).toBe('2026-04-05T08:00:00.000Z');

    // Pre-complete unlisted empty folder -> hasCachedData: false (no false "empty folder").
    const preEmpty = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_empty',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(preEmpty.hasCachedData).toBe(false);
    expect(preEmpty.listing.breadcrumbs).toEqual([
      { id: 'f_parent', name: 'Projects', hidden: false },
      { id: 'f_empty', name: 'EmptySub', hidden: false },
    ]);
    expect(preEmpty.listing.folder_layout).toBe('grid');

    // Mark complete tree: now fParent derives actual count (1), fEmpty is hasCachedData: true,
    // AND missing folder STILL returns hasCachedData: false!
    await runDriveFtsTransaction(env.core, (tx) =>
      writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-06T09:00:00.000Z',
        itemCount: 5,
      }),
    );

    const postCompleteRootHidden = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: true,
    });
    const parentRowPost = postCompleteRootHidden.listing.items?.find((i) => i.id === 'f_parent');
    const recRowPostHidden = postCompleteRootHidden.listing.items?.find(
      (i) => i.id === 'f_recursive',
    );
    expect(parentRowPost?.item_count).toBe(1);
    expect(parentRowPost?.has_subfolders).toBe(true);
    expect(recRowPostHidden?.item_count).toBe(2);
    expect(recRowPostHidden?.modified_at).toBe('2026-04-06T08:00:00.000Z');

    const postEmpty = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_empty',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(postEmpty.hasCachedData).toBe(true);
    expect(postEmpty.listing.items).toEqual([]);

    const missingFolder = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_does_not_exist',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(missingFolder.hasCachedData).toBe(false);

    // Direct metadata read helpers agree.
    expect((await readDriveTreeMetaFromStore(env.core))?.complete).toBe(true);
    expect(await readDriveFolderLayoutFromStore(env.core, 'f_empty')).toBe('grid');
    expect(await isDriveFolderListedFromStore(env.core, 'f_empty')).toBe(false);
  });

  it('readListing supports indexed SQLite name/size sort, in-memory type/modified sort, cache:<offset> pagination, and includeSearchFallback', async () => {
    const fOlder = makeDriveItem({
      id: 'f_older',
      kind: 'folder',
      name: 'Alpha',
      path: '/Alpha',
      size_bytes: 0,
      modified_at: '2026-01-01T00:00:00.000Z',
    });
    const fNewerViaChild = makeDriveItem({
      id: 'f_newer',
      kind: 'folder',
      name: 'Beta',
      path: '/Beta',
      size_bytes: 0,
      modified_at: '2026-01-01T00:00:00.000Z',
    });
    const childUpdatingBeta = makeDriveItem({
      id: 'd_beta_child',
      parent_id: 'f_newer',
      name: 'fresh.txt',
      path: '/Beta/fresh.txt',
      modified_at: '2026-04-10T00:00:00.000Z',
    });
    const fZip = makeDriveItem({
      id: 'd_zip',
      name: 'archive.zip',
      path: '/archive.zip',
      mime_type: 'application/octet-stream',
      size_bytes: 500,
      modified_at: '2026-04-02T00:00:00.000Z',
    });
    const fCsv = makeDriveItem({
      id: 'd_csv',
      name: 'budget.csv',
      path: '/budget.csv',
      mime_type: 'text/plain',
      size_bytes: 50,
      modified_at: '2026-04-03T00:00:00.000Z',
    });
    const fSearchOnly = makeDriveItem({
      id: 'd_search_extra',
      name: 'camera.jpg',
      path: '/camera.jpg',
      size_bytes: 250,
      modified_at: '2026-04-04T00:00:00.000Z',
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [fOlder, fNewerViaChild, childUpdatingBeta, fZip, fCsv]);
      await upsertDriveSearchItemsTx(tx, [
        // Duplicate of d_zip with stale size to prove bulk wins on fallback merge.
        makeDriveItem({ id: 'd_zip', name: 'archive.zip', path: '/archive.zip', size_bytes: 1 }),
        fSearchOnly,
      ]);
      await writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 5,
      });
    });

    // 1. Indexed SQLite `size` desc (folders first, then 500 > 50) + `cache:<offset>` pagination.
    const page1 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'size',
      order: 'desc',
      showHidden: false,
      limit: 3,
    });
    expect(page1.listing.items?.map((i) => i.id)).toEqual(['f_older', 'f_newer', 'd_zip']);
    expect(page1.listing.has_more).toBe(true);
    expect(page1.listing.next_cursor).toBe('cache:3');

    const page2 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'size',
      order: 'desc',
      showHidden: false,
      cursor: page1.listing.next_cursor,
      limit: 3,
    });
    expect(page2.listing.items?.map((i) => i.id)).toEqual(['d_csv']);
    expect(page2.listing.has_more).toBe(false);
    expect(page2.listing.next_cursor).toBeNull();

    // 2. In-memory `type` asc sorts by extension (`csv` before `zip`, ignoring `mime_type` order).
    const byType = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'type',
      order: 'asc',
      showHidden: false,
    });
    expect(byType.listing.items?.map((i) => i.id)).toEqual([
      'f_older',
      'f_newer',
      'd_csv',
      'd_zip',
    ]);

    // 3. In-memory `modified` desc sorts `f_newer` ahead of `f_older` using derived child timestamp!
    const byMod = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'modified',
      order: 'desc',
      showHidden: false,
    });
    expect(byMod.listing.items?.map((i) => i.id)).toEqual(['f_newer', 'f_older', 'd_csv', 'd_zip']);

    // 4. `includeSearchFallback: true` merges bulk + search, bulk wins on collision, and paginates past >100 items cleanly.
    const merged = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      includeSearchFallback: true,
    });
    expect(merged.listing.items?.map((i) => i.id)).toEqual([
      'f_older',
      'f_newer',
      'd_zip',
      'd_csv',
      'd_search_extra',
    ]);
    expect(merged.listing.items?.find((i) => i.id === 'd_zip')?.size_bytes).toBe(500);

    // Seed 105 search-only items in a subfolder to verify pagination past 100 items never repeats page 1.
    const manyItems = Array.from({ length: 105 }, (_, idx) =>
      makeDriveItem({
        id: `d_many_${String(idx).padStart(3, '0')}`,
        parent_id: 'f_older',
        name: `file-${String(idx).padStart(3, '0')}.txt`,
        path: `/Alpha/file-${String(idx).padStart(3, '0')}.txt`,
      }),
    );
    await runDriveFtsTransaction(env.core, (tx) => upsertDriveSearchItemsTx(tx, manyItems));
    const p1 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_older',
      sort: 'name',
      order: 'asc',
      showHidden: false,
      limit: 100,
      includeSearchFallback: true,
    });
    expect(p1.listing.items?.length).toBe(100);
    expect(p1.listing.has_more).toBe(true);
    expect(p1.listing.next_cursor).toBe('cache:100');

    const p2 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_older',
      sort: 'name',
      order: 'asc',
      showHidden: false,
      cursor: p1.listing.next_cursor,
      limit: 100,
      includeSearchFallback: true,
    });
    expect(p2.listing.items?.map((i) => i.id)).toEqual([
      'd_many_100',
      'd_many_101',
      'd_many_102',
      'd_many_103',
      'd_many_104',
    ]);
    expect(p2.listing.has_more).toBe(false);
    expect(p2.listing.next_cursor).toBeNull();
  });

  it('readListing handles Recent/Starred snapshots and Starred truncated-snapshot complete-tree fallback', async () => {
    const s1 = makeDriveItem({ id: 's_1', name: 'A.pdf', path: '/A.pdf', starred: true });
    const s2 = makeDriveItem({ id: 's_2', name: 'B.pdf', path: '/B.pdf', starred: true });
    const s3 = makeDriveItem({ id: 's_3', name: 'C.pdf', path: '/C.pdf', starred: true });
    const hiddenStar = makeDriveItem({
      id: 's_hidden',
      name: '.secret.pdf',
      path: '/.secret.pdf',
      starred: true,
      hidden: true,
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [s1, s2, s3, hiddenStar]);
      // Truncated Starred snapshot (`hasMore: true`) containing only s1.
      await writeCachedDriveViewSnapshotTx(tx, 'starred', false, {
        items: [s1],
        hasMore: true,
      });
    });

    // Before tree is complete, readListing uses the dedicated snapshot.
    const preComplete = await readDriveListingFromStore(env.core, {
      view: 'starred',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(preComplete.hasCachedData).toBe(true);
    expect(preComplete.listing.items?.map((i) => i.id)).toEqual(['s_1']);

    // Once tree is complete, truncated Starred snapshot falls back to `drive_cached_items`!
    await runDriveFtsTransaction(env.core, (tx) =>
      writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 4,
      }),
    );

    const postComplete = await readDriveListingFromStore(env.core, {
      view: 'starred',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(postComplete.hasCachedData).toBe(true);
    expect(postComplete.listing.items?.map((i) => i.id)).toEqual(['s_1', 's_2', 's_3']);

    // Recent with no dedicated snapshot falls back to `drive_cached_items` files sorted by modified_ms DESC.
    const recentFallback = await readDriveListingFromStore(env.core, {
      view: 'recent',
      folderId: null,
      sort: 'modified',
      order: 'desc',
      showHidden: false,
    });
    expect(recentFallback.hasCachedData).toBe(true);
    expect(recentFallback.listing.items?.map((i) => i.id)).toEqual(['s_1', 's_2', 's_3']);
  });

  it('readFolderChildren returns hasCachedData: false for missing parent even when tree is complete, and supports search fallback', async () => {
    const fRoot = makeDriveItem({
      id: 'f_root_child',
      kind: 'folder',
      name: 'Docs',
      path: '/Docs',
      size_bytes: 0,
    });
    const dFile = makeDriveItem({
      id: 'd_root_file',
      kind: 'file',
      name: 'ignore.txt',
      path: '/ignore.txt',
    });
    const fSearchFolder = makeDriveItem({
      id: 'f_search_sub',
      kind: 'folder',
      parent_id: 'f_root_child',
      name: 'SearchSub',
      path: '/Docs/SearchSub',
      size_bytes: 0,
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [fRoot, dFile]);
      await upsertDriveSearchItemsTx(tx, [fSearchFolder]);
      await writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 2,
      });
    });

    // Root returns folders only (excludes d_root_file).
    const rootFolders = await readDriveFolderChildrenFromStore(env.core, {
      parentId: null,
      showHidden: false,
    });
    expect(rootFolders.hasCachedData).toBe(true);
    expect(rootFolders.items.map((i) => i.id)).toEqual(['f_root_child']);

    // Existing empty folder in complete tree -> hasCachedData: true.
    const existingEmpty = await readDriveFolderChildrenFromStore(env.core, {
      parentId: 'f_root_child',
      showHidden: false,
    });
    expect(existingEmpty.hasCachedData).toBe(true);
    expect(existingEmpty.items).toEqual([]);

    // Missing parent in complete tree -> MUST return hasCachedData: false!
    const missingParent = await readDriveFolderChildrenFromStore(env.core, {
      parentId: 'f_missing_parent',
      showHidden: false,
    });
    expect(missingParent.hasCachedData).toBe(false);
    expect(missingParent.items).toEqual([]);

    // With `includeSearchFallback: true`, merges search-only folder under `f_root_child`.
    const withFallback = await readDriveFolderChildrenFromStore(env.core, {
      parentId: 'f_root_child',
      showHidden: false,
      includeSearchFallback: true,
    });
    expect(withFallback.hasCachedData).toBe(true);
    expect(withFallback.items.map((i) => i.id)).toEqual(['f_search_sub']);
  });

  it('readTagged handles ASCII pre-filter, non-ASCII fallback, nested #tag/..., bulk+search merge, and pagination', async () => {
    const bulkExact = makeDriveItem({
      id: 't_exact',
      name: 'alpha.md',
      path: '/alpha.md',
      write_etag: 'rich-etag',
      tags: ['Work'],
    });
    const bulkNested = makeDriveItem({
      id: 't_nested',
      name: 'beta.pdf',
      path: '/beta.pdf',
      explicit_tags: ['work/q4/budget'],
    });
    const bulkFalsePrefix = makeDriveItem({
      id: 't_workshop',
      name: 'workshop.md',
      path: '/workshop.md',
      tags: ['workshop'],
    });
    const bulkHidden = makeDriveItem({
      id: 't_hidden',
      name: '.secret.md',
      path: '/.secret.md',
      hidden: true,
      tags: ['work'],
    });
    const bulkUnicode = makeDriveItem({
      id: 't_cafe_bulk',
      name: 'menu.md',
      path: '/menu.md',
      tags: ['CAFÉ/LATTE'],
    });
    const searchOnly = makeDriveItem({
      id: 't_search_work',
      name: 'gamma.txt',
      path: '/gamma.txt',
      tags: ['#work/notes'],
    });
    const searchUnicode = makeDriveItem({
      id: 't_cafe_search',
      name: 'roast.txt',
      path: '/roast.txt',
      tags: ['CAFÉ'],
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        bulkExact,
        bulkNested,
        bulkFalsePrefix,
        bulkHidden,
        bulkUnicode,
      ]);
      await upsertDriveSearchItemsTx(tx, [
        // Stale duplicate of t_exact to verify bulk wins.
        makeDriveItem({ id: 't_exact', name: 'stale.md', path: '/stale.md', tags: ['work'] }),
        searchOnly,
        searchUnicode,
      ]);
      await writeCachedDriveTagsTx(tx, [
        { path: 'work', count: 3 },
        { path: 'café', count: 2 },
      ]);
    });

    expect(await readDriveTagsFromStore(env.core)).toEqual([
      { path: 'work', count: 3 },
      { path: 'café', count: 2 },
    ]);

    // ASCII tag `#Work` matches exact + nested across bulk & search, skips `workshop` and hidden.
    const workPage1 = await readDriveTaggedFromStore(env.core, {
      tag: '#Work',
      showHidden: false,
      sort: 'name',
      order: 'asc',
      limit: 2,
    });
    expect(workPage1.hasCachedData).toBe(true);
    expect(workPage1.items.map((i) => i.id)).toEqual(['t_exact', 't_nested']);
    expect(workPage1.items[0]?.write_etag).toBe('rich-etag');
    expect(workPage1.has_more).toBe(true);
    expect(workPage1.next_cursor).toBe('cache:2');

    const workPage2 = await readDriveTaggedFromStore(env.core, {
      tag: '#Work',
      showHidden: false,
      sort: 'name',
      order: 'asc',
      cursor: workPage1.next_cursor,
      limit: 2,
    });
    expect(workPage2.items.map((i) => i.id)).toEqual(['t_search_work']);
    expect(workPage2.has_more).toBe(false);
    expect(workPage2.next_cursor).toBeNull();

    // Non-ASCII tag `café` matches uppercase `CAFÉ` and nested `CAFÉ/LATTE` across both tables!
    const unicodeRes = await readDriveTaggedFromStore(env.core, {
      tag: 'café',
      showHidden: false,
      sort: 'name',
      order: 'asc',
    });
    expect(unicodeRes.hasCachedData).toBe(true);
    expect(unicodeRes.items.map((i) => i.id)).toEqual(['t_cafe_bulk', 't_cafe_search']);

    // Empty tag returns empty with hasCachedData: false.
    const emptyTag = await readDriveTaggedFromStore(env.core, {
      tag: '  #  ',
      showHidden: false,
      sort: 'name',
      order: 'asc',
    });
    expect(emptyTag).toEqual({
      items: [],
      next_cursor: null,
      has_more: false,
      hasCachedData: false,
    });
  });

  it('handles broken/cyclic breadcrumb chains, server-cursor loadedItemCount fallback, and non-default Recent sorting', async () => {
    const fOrphan = makeDriveItem({
      id: 'f_orphan',
      kind: 'folder',
      parent_id: 'f_missing_ancestor',
      name: 'Orphan',
      path: '/Missing/Orphan',
      size_bytes: 0,
    });
    const fCycleA = makeDriveItem({
      id: 'f_cycle_a',
      kind: 'folder',
      parent_id: 'f_cycle_b',
      name: 'CycleA',
      path: '/CycleA',
      size_bytes: 0,
    });
    const fCycleB = makeDriveItem({
      id: 'f_cycle_b',
      kind: 'folder',
      parent_id: 'f_cycle_a',
      name: 'CycleB',
      path: '/CycleB',
      size_bytes: 0,
    });
    const d1 = makeDriveItem({
      id: 'd_1',
      name: 'z.txt',
      path: '/z.txt',
      modified_at: '2026-04-03T00:00:00.000Z',
    });
    const d2 = makeDriveItem({
      id: 'd_2',
      name: 'a.txt',
      path: '/a.txt',
      modified_at: '2026-04-02T00:00:00.000Z',
    });
    const d3 = makeDriveItem({
      id: 'd_3',
      name: 'm.txt',
      path: '/m.txt',
      modified_at: '2026-04-01T00:00:00.000Z',
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [fOrphan, fCycleA, fCycleB, d1, d2, d3]);
      await writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 6,
      });
    });

    // Broken ancestor chain returns empty breadcrumbs while still matching `readFolderChildren`'s
    // folder-row existence check (`hasCachedData: true`); file IDs return `breadcrumbs: []` and
    // `hasCachedData: false`; cyclic parent links return empty breadcrumbs without hanging.
    const orphanRes = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_orphan',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(orphanRes.listing.breadcrumbs).toEqual([]);
    expect(orphanRes.hasCachedData).toBe(true);

    const fileAsFolderRes = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'd_1',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(fileAsFolderRes.listing.breadcrumbs).toEqual([]);
    expect(fileAsFolderRes.hasCachedData).toBe(false);

    const cycleRes = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_cycle_a',
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    expect(cycleRes.listing.breadcrumbs).toEqual([]);
    expect(cycleRes.listing.items?.map((i) => i.id)).toEqual(['f_cycle_b']);

    // Server cursor + `loadedItemCount` transitions cleanly to local SQLite offset.
    const offlinePage2 = await readDriveListingFromStore(env.core, {
      view: 'recent',
      folderId: null,
      sort: 'modified',
      order: 'desc',
      showHidden: false,
      cursor: 'srv_opaque_token_xyz',
      loadedItemCount: 2,
      limit: 2,
    });
    expect(offlinePage2.listing.items?.map((i) => i.id)).toEqual(['d_3']);
    expect(offlinePage2.listing.has_more).toBe(false);

    // Non-default sort on Recent without snapshot sorts across all files before paginating.
    const recentByName = await readDriveListingFromStore(env.core, {
      view: 'recent',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      limit: 2,
    });
    expect(recentByName.listing.items?.map((i) => i.id)).toEqual(['d_2', 'd_3']);
    expect(recentByName.listing.next_cursor).toBe('cache:2');
  });

  it('does not zero-fill search-only folder stats pre-complete unless listed or bulk children exist', async () => {
    const fUnvisited = makeDriveItem({
      id: 'f_s_unvisited',
      kind: 'folder',
      name: 'Unvisited',
      path: '/Unvisited',
      size_bytes: 0,
      tags: ['ops'],
    });
    const fListed = makeDriveItem({
      id: 'f_s_listed',
      kind: 'folder',
      name: 'ListedEmpty',
      path: '/ListedEmpty',
      size_bytes: 0,
      tags: ['ops'],
    });
    const fWithBulkChild = makeDriveItem({
      id: 'f_s_has_child',
      kind: 'folder',
      name: 'HasChild',
      path: '/HasChild',
      size_bytes: 0,
      tags: ['ops'],
    });
    const bulkChild = makeDriveItem({
      id: 'd_bulk_child',
      parent_id: 'f_s_has_child',
      name: 'doc.txt',
      path: '/HasChild/doc.txt',
    });

    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveSearchItemsTx(tx, [fUnvisited, fListed, fWithBulkChild]);
      await upsertDriveBulkItemsTx(tx, [bulkChild]);
      await markCachedDriveFolderListedTx(tx, 'f_s_listed');
    });

    const listing = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      includeSearchFallback: true,
    });
    const byId = new Map((listing.listing.items ?? []).map((i) => [i.id, i]));
    expect(byId.get('f_s_unvisited')?.item_count).toBeUndefined();
    expect(byId.get('f_s_unvisited')?.has_subfolders).toBeUndefined();
    expect(byId.get('f_s_listed')?.item_count).toBe(0);
    expect(byId.get('f_s_listed')?.has_subfolders).toBe(false);
    expect(byId.get('f_s_has_child')?.item_count).toBe(1);
    expect(byId.get('f_s_has_child')?.has_subfolders).toBe(false);

    const children = await readDriveFolderChildrenFromStore(env.core, {
      parentId: null,
      showHidden: false,
      includeSearchFallback: true,
    });
    const childById = new Map(children.items.map((i) => [i.id, i]));
    expect(childById.get('f_s_unvisited')?.item_count).toBeUndefined();
    expect(childById.get('f_s_listed')?.item_count).toBe(0);
    expect(childById.get('f_s_has_child')?.item_count).toBe(1);

    const tagged = await readDriveTaggedFromStore(env.core, {
      tag: 'ops',
      showHidden: false,
      sort: 'name',
      order: 'asc',
    });
    const taggedById = new Map(tagged.items.map((i) => [i.id, i]));
    expect(taggedById.get('f_s_unvisited')?.item_count).toBeUndefined();
    expect(taggedById.get('f_s_listed')?.item_count).toBe(0);
    expect(taggedById.get('f_s_has_child')?.item_count).toBe(1);

    // Once treeMeta.complete === true, even unvisited search-only folders get derived 0 counts.
    await runDriveFtsTransaction(env.core, (tx) =>
      writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 1,
      }),
    );
    const completeListing = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      includeSearchFallback: true,
    });
    expect(completeListing.listing.items?.find((i) => i.id === 'f_s_unvisited')?.item_count).toBe(
      0,
    );
  });

  it('excludes stale drive_search_items rows when drive_cached_items has a moved, hidden, or untagged row', async () => {
    await runDriveFtsTransaction(env.core, async (tx) => {
      // Authoritative bulk state:
      // - `f_moved_folder` moved from `f_src` to `f_dest`
      // - `d_moved_file` moved from `f_src` to `f_dest`
      // - `d_now_hidden` became hidden in `f_src`
      // - `d_untagged` lost tag `work`
      await upsertDriveBulkItemsTx(tx, [
        makeDriveItem({ id: 'f_src', kind: 'folder', name: 'Src', path: '/Src', size_bytes: 0 }),
        makeDriveItem({ id: 'f_dest', kind: 'folder', name: 'Dest', path: '/Dest', size_bytes: 0 }),
        makeDriveItem({
          id: 'f_moved_folder',
          kind: 'folder',
          parent_id: 'f_dest',
          name: 'MovedSub',
          path: '/Dest/MovedSub',
          size_bytes: 0,
        }),
        makeDriveItem({
          id: 'd_moved_file',
          parent_id: 'f_dest',
          name: 'moved.txt',
          path: '/Dest/moved.txt',
        }),
        makeDriveItem({
          id: 'd_now_hidden',
          parent_id: 'f_src',
          name: '.secret.txt',
          path: '/Src/.secret.txt',
          hidden: true,
          tags: ['work'],
        }),
        makeDriveItem({
          id: 'd_untagged',
          parent_id: 'f_src',
          name: 'clean.txt',
          path: '/Src/clean.txt',
          tags: [],
        }),
      ]);
      // Stale search-index rows still carry old parent, old hidden=false, and old `work` tag.
      await upsertDriveSearchItemsTx(tx, [
        makeDriveItem({
          id: 'f_moved_folder',
          kind: 'folder',
          parent_id: 'f_src',
          name: 'MovedSub',
          path: '/Src/MovedSub',
          size_bytes: 0,
        }),
        makeDriveItem({
          id: 'd_moved_file',
          parent_id: 'f_src',
          name: 'moved.txt',
          path: '/Src/moved.txt',
        }),
        makeDriveItem({
          id: 'd_now_hidden',
          parent_id: 'f_src',
          name: 'visible.txt',
          path: '/Src/visible.txt',
          hidden: false,
          tags: ['work'],
        }),
        makeDriveItem({
          id: 'd_untagged',
          parent_id: 'f_src',
          name: 'clean.txt',
          path: '/Src/clean.txt',
          tags: ['work'],
        }),
      ]);
    });

    const srcListing = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: 'f_src',
      sort: 'name',
      order: 'asc',
      showHidden: false,
      includeSearchFallback: true,
    });
    // Only `d_untagged` belongs visibly in `f_src`; moved & hidden rows must NOT leak from search!
    expect(srcListing.listing.items?.map((i) => i.id)).toEqual(['d_untagged']);

    const srcFolders = await readDriveFolderChildrenFromStore(env.core, {
      parentId: 'f_src',
      showHidden: false,
      includeSearchFallback: true,
    });
    expect(srcFolders.items).toEqual([]);

    const workTagged = await readDriveTaggedFromStore(env.core, {
      tag: 'work',
      showHidden: false,
      sort: 'name',
      order: 'asc',
    });
    // Neither `d_now_hidden` (hidden in bulk) nor `d_untagged` (untagged in bulk) may leak!
    expect(workTagged.items).toEqual([]);
  });

  it('preserves has_more pagination without overlap when a page contains a corrupt item_json row', async () => {
    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        makeDriveItem({
          id: 'd_a',
          name: 'a.txt',
          path: '/a.txt',
          starred: true,
          modified_at: '2026-04-03T00:00:00.000Z',
        }),
        makeDriveItem({
          id: 'd_b',
          name: 'b.txt',
          path: '/b.txt',
          starred: true,
          modified_at: '2026-04-02T00:00:00.000Z',
        }),
        makeDriveItem({
          id: 'd_c',
          name: 'c.txt',
          path: '/c.txt',
          starred: true,
          modified_at: '2026-04-01T00:00:00.000Z',
        }),
      ]);
      await tx.run("UPDATE drive_cached_items SET item_json = '{corrupt' WHERE item_id = 'd_a'");
    });

    // Folder indexed pagination (`name` asc, limit 2): page 1 sees corrupt d_a + d_b, has_more = true.
    const folderP1 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      limit: 2,
    });
    expect(folderP1.listing.items?.map((i) => i.id)).toEqual(['d_b']);
    expect(folderP1.listing.has_more).toBe(true);
    expect(folderP1.listing.next_cursor).toBe('cache:2');

    const folderP2 = await readDriveListingFromStore(env.core, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
      cursor: folderP1.listing.next_cursor,
      limit: 2,
    });
    expect(folderP2.listing.items?.map((i) => i.id)).toEqual(['d_c']);
    expect(folderP2.listing.has_more).toBe(false);

    // Recent indexed pagination (`modified` desc, limit 2): same non-truncation guarantee.
    const recentP1 = await readDriveListingFromStore(env.core, {
      view: 'recent',
      folderId: null,
      sort: 'modified',
      order: 'desc',
      showHidden: false,
      limit: 2,
    });
    expect(recentP1.listing.items?.map((i) => i.id)).toEqual(['d_b']);
    expect(recentP1.listing.has_more).toBe(true);
    expect(recentP1.listing.next_cursor).toBe('cache:2');
  });

  it('returns hasCachedData: false instead of claiming an empty cached folder/view when the primary SQLite read throws', async () => {
    await runDriveFtsTransaction(env.core, async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        makeDriveItem({ id: 'f_ok', kind: 'folder', name: 'Ok', path: '/Ok', size_bytes: 0 }),
      ]);
      await writeCachedDriveTreeMetaTx(tx, {
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-10T00:00:00.000Z',
        itemCount: 1,
      });
      await markCachedDriveFolderListedTx(tx, 'f_ok');
    });

    // Proxy CacheStore where `getValue` (metadata/treeMeta) succeeds, but `withDatabase` throws.
    const failingCache = new Proxy(env.cache, {
      get(target, prop, receiver) {
        if (prop === 'withDatabase') {
          return async () => {
            throw new Error('SQLITE_CORRUPT: simulated read failure');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const folderRes = await readDriveListingFromStore(
      { cache: failingCache },
      { view: 'folder', folderId: 'f_ok', sort: 'name', order: 'asc', showHidden: false },
    );
    expect(folderRes.hasCachedData).toBe(false);

    const recentRes = await readDriveListingFromStore(
      { cache: failingCache },
      { view: 'recent', folderId: null, sort: 'modified', order: 'desc', showHidden: false },
    );
    expect(recentRes.hasCachedData).toBe(false);

    const starredRes = await readDriveListingFromStore(
      { cache: failingCache },
      { view: 'starred', folderId: null, sort: 'name', order: 'asc', showHidden: false },
    );
    expect(starredRes.hasCachedData).toBe(false);

    const childrenRes = await readDriveFolderChildrenFromStore(
      { cache: failingCache },
      { parentId: 'f_ok', showHidden: false },
    );
    expect(childrenRes.hasCachedData).toBe(false);

    const taggedRes = await readDriveTaggedFromStore(
      { cache: failingCache },
      { tag: 'work', showHidden: false, sort: 'name', order: 'asc' },
    );
    expect(taggedRes.hasCachedData).toBe(false);
  });
});
