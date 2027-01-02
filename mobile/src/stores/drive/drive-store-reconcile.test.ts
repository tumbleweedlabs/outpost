/** @jest-environment node */
import type { DriveItem } from '../../drive';
import { openCacheDatabase } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import { createStoreCoreBundle, type FenceToken } from '../core';
import { createSyncReconcileCoordinator } from '../core/reconcile-coordinator';
import type { StoreSyncChange } from '../core/types';
import {
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  type StoreCoreTestContext,
} from '../core/test-harness';
import {
  createDriveProjectionOperations,
  createDriveReadThroughStore,
  createDriveSyncReconcileDelegate,
  createDriveWriteOrderTracker,
  isCompleteDriveItem,
  isDriveFolderListedFromStore,
  isDriveFoldersOnlyListedFromStore,
  isDriveFolderTreeDirty,
  readCachedDriveViewSnapshot,
  readDriveFolderLayoutFromStore,
  readDriveItemFromStore,
  readDriveTreeMetaFromStore,
  runDriveFtsTransaction,
  upsertDriveBulkAndSearchItemsTx,
  upsertDriveBulkItemsTx,
  upsertDriveSearchItemsTx,
  writeCachedDriveTreeMetaTx,
  writeCachedDriveViewSnapshotTx,
  type DriveProjectionOperations,
  type DriveWriteOrderTracker,
} from './index';

function makeDriveItem(
  overrides: Partial<DriveItem> & Pick<DriveItem, 'id' | 'name' | 'path'>,
): DriveItem {
  return {
    kind: 'file',
    hidden: false,
    starred: false,
    size_bytes: 256,
    modified_at: '2026-04-12T10:00:00.000Z',
    ...overrides,
  };
}

interface SeedNoteRow {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath?: string;
  readonly parentId?: string | null;
  readonly noteFolderId?: string | null;
  readonly content?: string;
  readonly etag?: string;
}

async function seedNoteRow(ctx: StoreCoreTestContext, note: SeedNoteRow): Promise<void> {
  await ctx.cache.withTransaction(async (tx) => {
    const content = note.content ?? `Body of ${note.title}`;
    const relPath = note.relPath ?? note.path.replace(/^\/+/u, '');
    await tx.run(
      `INSERT INTO notes_offline_text (
        note_id, title, name, path, rel_path, parent_id, note_folder_id,
        in_note_folder, pinned, tags_json, tags_text, headings_json,
        content, content_bytes, etag, modified_at, modified_ms, last_opened_ms, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, '[]', '', '[]', ?, ?, ?, '2026-04-12T10:00:00.000Z', 1775988000000, 0, '2026-04-12T10:00:00.000Z')
      ON CONFLICT(note_id) DO UPDATE SET
        title = excluded.title,
        name = excluded.name,
        path = excluded.path,
        rel_path = excluded.rel_path,
        parent_id = excluded.parent_id,
        note_folder_id = excluded.note_folder_id,
        content = excluded.content,
        etag = excluded.etag`,
      [
        note.noteId,
        note.title,
        note.name,
        note.path,
        relPath,
        note.parentId ?? null,
        note.noteFolderId ?? null,
        content,
        Buffer.byteLength(content, 'utf8'),
        note.etag ?? '"nt-1"',
      ],
    );
  });
}

async function seedRecentOpened(
  ctx: StoreCoreTestContext,
  entries: readonly {
    readonly pillar: 'drive' | 'notes';
    readonly itemId: string;
    readonly title: string;
  }[],
): Promise<void> {
  await ctx.cache.withTransaction(async (tx) => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      await tx.run(
        `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, opened_at)
         VALUES (?, ?, ?, ?, '', ?)`,
        [
          `${entry.pillar}:${entry.itemId}`,
          entry.pillar,
          entry.itemId,
          entry.title,
          `2026-04-12T10:00:0${i}.000Z`,
        ],
      );
    }
  });
}

async function readRecentIds(
  ctx: StoreCoreTestContext,
  pillar: 'drive' | 'notes',
): Promise<string[]> {
  return ctx.cache.withDatabase(async (db) => {
    const rows = await db.getAll<{ readonly item_id: string }>(
      'SELECT item_id FROM recent_opened_items WHERE pillar = ? ORDER BY item_id ASC',
      [pillar],
    );
    return rows.map((r) => r.item_id);
  });
}

async function readBulkRow(
  ctx: StoreCoreTestContext,
  itemId: string,
): Promise<{
  readonly item_id: string;
  readonly parent_id: string;
  readonly path: string;
  readonly item_json: string;
} | null> {
  return ctx.cache.withDatabase((db) =>
    db.getFirst<{
      readonly item_id: string;
      readonly parent_id: string;
      readonly path: string;
      readonly item_json: string;
    }>('SELECT item_id, parent_id, path, item_json FROM drive_cached_items WHERE item_id = ?', [
      itemId,
    ]),
  );
}

async function readSearchRow(
  ctx: StoreCoreTestContext,
  itemId: string,
): Promise<{
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly path: string;
  readonly etag: string | null;
} | null> {
  return ctx.cache.withDatabase((db) =>
    db.getFirst<{
      readonly item_id: string;
      readonly parent_id: string | null;
      readonly path: string;
      readonly etag: string | null;
    }>('SELECT item_id, parent_id, path, etag FROM drive_search_items WHERE item_id = ?', [itemId]),
  );
}

async function readNoteRow(
  ctx: StoreCoreTestContext,
  noteId: string,
): Promise<{
  readonly note_id: string;
  readonly parent_id: string | null;
  readonly path: string;
  readonly rel_path: string;
} | null> {
  return ctx.cache.withDatabase((db) =>
    db.getFirst<{
      readonly note_id: string;
      readonly parent_id: string | null;
      readonly path: string;
      readonly rel_path: string;
    }>('SELECT note_id, parent_id, path, rel_path FROM notes_offline_text WHERE note_id = ?', [
      noteId,
    ]),
  );
}

async function searchDriveFtsItemIds(ctx: StoreCoreTestContext, query: string): Promise<string[]> {
  return ctx.cache.withDatabase(async (db) => {
    const rows = await db.getAll<{ readonly item_id: string }>(
      `SELECT d.item_id
       FROM drive_search_fts f
       JOIN drive_search_items d ON d.fts_rowid = f.rowid
       WHERE drive_search_fts MATCH ?
       ORDER BY d.item_id ASC`,
      [query],
    );
    return rows.map((r) => r.item_id);
  });
}

async function searchNotesFtsNoteIds(ctx: StoreCoreTestContext, query: string): Promise<string[]> {
  return ctx.cache.withDatabase(async (db) => {
    const rows = await db.getAll<{ readonly note_id: string }>(
      `SELECT n.note_id
       FROM notes_search_fts f
       JOIN notes_offline_text n ON n.fts_rowid = f.rowid
       WHERE notes_search_fts MATCH ?
       ORDER BY n.note_id ASC`,
      [query],
    );
    return rows.map((r) => r.note_id);
  });
}

interface DriveReconcileHarness {
  readonly env: StoreCoreTestContext;
  readonly writeOrder: DriveWriteOrderTracker;
  readonly ops: DriveProjectionOperations;
  readonly backgroundErrors: unknown[];
  readonly tombstoneNotifications: (readonly string[])[];
}

async function createDriveReconcileHarness(options?: {
  readonly writeOrderMaxEntries?: number;
  readonly writeOrderMaxMetadataEntries?: number;
}): Promise<DriveReconcileHarness> {
  const backgroundErrors: unknown[] = [];
  const tombstoneNotifications: (readonly string[])[] = [];
  const env = await createStoreCoreTestContext({
    coreBundleOptions: {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  });
  const writeOrder = createDriveWriteOrderTracker(
    options?.writeOrderMaxEntries !== undefined ||
      options?.writeOrderMaxMetadataEntries !== undefined
      ? {
          ...(options.writeOrderMaxEntries !== undefined
            ? { maxEntries: options.writeOrderMaxEntries }
            : {}),
          ...(options.writeOrderMaxMetadataEntries !== undefined
            ? { maxMetadataEntries: options.writeOrderMaxMetadataEntries }
            : {}),
        }
      : undefined,
  );
  const ops = createDriveProjectionOperations({
    core: env.core,
    writeOrder,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
    onDriveTombstones: (ids) => {
      tombstoneNotifications.push([...ids]);
    },
  });

  return { env, writeOrder, ops, backgroundErrors, tombstoneNotifications };
}

describe('Drive store projections, folder path-prefix rewrite, evictSubtree & Phase 1 sync reconciliation (#1740)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly writeOrderMaxEntries?: number;
    readonly writeOrderMaxMetadataEntries?: number;
  }): Promise<DriveReconcileHarness> {
    const h = await createDriveReconcileHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. upsertCachedItems
  // ---------------------------------------------------------------------------

  describe('upsertCachedItems', () => {
    it('atomically upserts bulk + FTS5 items, dedupes last-wins, chunks writes, enforces fences + write-order + generation, and supersedes fences post-commit', async () => {
      const h = await setup();

      const oldToken = h.env.core.fences.captureFetchToken();
      const fencedId = 'drv_fenced';
      const fencedParent = 'fld_fenced_parent';
      h.env.core.fences.fenceIds('drive', [fencedId, fencedParent]);

      const newerToken = h.env.core.fences.captureFetchToken();
      const itemA = makeDriveItem({
        id: 'drv_a',
        name: 'AlphaReport.pdf',
        path: '/AlphaReport.pdf',
        write_etag: '"a-v2"',
        starred: true,
        tags: ['finance'],
      });
      // Commit a newer write for drv_stale_target so an older upsert cannot overwrite it.
      const firstRes = await h.ops.upsertCachedItems(
        [
          makeDriveItem({
            id: 'drv_stale_target',
            name: 'Fresh.txt',
            path: '/Fresh.txt',
            write_etag: '"fresh"',
          }),
        ],
        { fenceToken: newerToken },
      );
      expect(firstRes).toMatchObject({ ok: true, writtenCount: 1 });
      expect(h.writeOrder.getCommittedToken('drv_stale_target')).toBe(newerToken);

      // Older token: fenced item, item under fenced parent, and stale write-order item are all dropped,
      // while unfenced fresh items commit and dedupe last-wins.
      const resOld = await h.ops.upsertCachedItems(
        [
          makeDriveItem({ id: fencedId, name: 'Dead.txt', path: '/Dead.txt' }),
          makeDriveItem({
            id: 'drv_under_fenced',
            parent_id: fencedParent,
            name: 'Orphan.txt',
            path: '/DeadFolder/Orphan.txt',
          }),
          makeDriveItem({
            id: 'drv_stale_target',
            name: 'StaleOverwrite.txt',
            path: '/StaleOverwrite.txt',
            write_etag: '"stale"',
          }),
          makeDriveItem({ id: 'drv_dup', name: 'OldDup.txt', path: '/OldDup.txt' }),
          makeDriveItem({ id: 'drv_dup', name: 'NewDup.txt', path: '/NewDup.txt' }),
        ],
        { fenceToken: oldToken, chunkSize: 2 },
      );
      expect(resOld).toMatchObject({
        ok: true,
        skipped: false,
        writtenCount: 1,
        fencedDroppedCount: 2,
        staleDroppedCount: 1,
        droppedByFence: true,
      });

      expect(await readDriveItemFromStore(h.env.core, fencedId)).toBeNull();
      expect(await readDriveItemFromStore(h.env.core, 'drv_under_fenced')).toBeNull();
      expect((await readDriveItemFromStore(h.env.core, 'drv_stale_target'))?.name).toBe(
        'Fresh.txt',
      );
      expect((await readDriveItemFromStore(h.env.core, 'drv_dup'))?.name).toBe('NewDup.txt');
      expect(await searchDriveFtsItemIds(h.env, 'NewDup')).toEqual(['drv_dup']);

      // Fences on fencedId must remain intact since oldToken did not supersede it.
      expect(h.env.core.fences.isIdFenced('drive', fencedId, oldToken)).toBe(true);

      // Post-fence token supersedes the fence on fencedId strictly after commit.
      const postFenceToken = h.env.core.fences.captureFetchToken();
      const restored = makeDriveItem({
        id: fencedId,
        name: 'Restored.txt',
        path: '/Restored.txt',
      });
      const resPost = await h.ops.upsertCachedItems([restored, itemA], {
        fenceToken: postFenceToken,
        chunkSize: 1,
      });
      expect(resPost).toMatchObject({ ok: true, writtenCount: 2, droppedByFence: false });
      expect(h.env.core.fences.isIdFenced('drive', fencedId, oldToken)).toBe(false);
      expect(await searchDriveFtsItemIds(h.env, 'AlphaReport')).toEqual(['drv_a']);

      // Stale rebuild generation is rejected cleanly without writing.
      const staleGen = h.env.core.queue.captureGeneration();
      await h.env.cache.rebuild();
      const staleRes = await h.ops.upsertCachedItems(
        [makeDriveItem({ id: 'drv_after_rebuild', name: 'Ghost.txt', path: '/Ghost.txt' })],
        { expectedGeneration: staleGen },
      );
      expect(staleRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'stale_generation',
        writtenCount: 0,
      });
      expect(await readDriveItemFromStore(h.env.core, 'drv_after_rebuild')).toBeNull();
    });

    it('contains transient disk-full errors and recovers cleanly on subsequent writes', async () => {
      const h = await setup();
      const diskFullErr = new Error('SQLITE_FULL: database or disk is full');
      h.env.sqlite.failNextTransaction(diskFullErr);

      const guard = createDiskFullGuard({ onDiskFull: (e) => h.env.diskFullErrors.push(e) });
      const failed = await h.ops.upsertCachedItems(
        [makeDriveItem({ id: 'drv_df', name: 'Fail.txt', path: '/Fail.txt' })],
        { diskFullGuard: guard },
      );
      expect(failed).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'disk_full',
        writtenCount: 0,
      });
      expect(guard.isDiskFull()).toBe(true);

      // Fresh write (without tripped per-run guard) succeeds once disk space returns.
      const recovered = await h.ops.upsertCachedItems([
        makeDriveItem({ id: 'drv_ok', name: 'Recovered.txt', path: '/Recovered.txt' }),
      ]);
      expect(recovered).toMatchObject({ ok: true, writtenCount: 1 });
      expect((await readDriveItemFromStore(h.env.core, 'drv_ok'))?.name).toBe('Recovered.txt');
    });

    it('commits all chunks of a single upsertCachedItems batch exceeding writeOrderMaxEntries while still rejecting strictly older write tokens', async () => {
      const h = await setup({ writeOrderMaxEntries: 10 });

      const olderToken = h.env.core.fences.captureFetchToken();
      const batchToken = h.env.core.fences.captureFetchToken();

      const items = Array.from({ length: 60 }, (_, idx) => {
        const padded = String(idx).padStart(2, '0');
        return makeDriveItem({
          id: `drv_bulk_${padded}`,
          name: `Bulk${padded}.txt`,
          path: `/Bulk${padded}.txt`,
        });
      });

      const batchRes = await h.ops.upsertCachedItems(items, {
        fenceToken: batchToken,
        chunkSize: 25,
      });
      expect(batchRes).toMatchObject({
        ok: true,
        skipped: false,
        writtenCount: 60,
        fencedDroppedCount: 0,
        staleDroppedCount: 0,
        droppedByFence: false,
      });

      // Confirm LRU eviction actually happened (`size === 10`), raising `evictedFloorToken` to `batchToken`.
      expect(h.writeOrder.size()).toBe(10);
      expect(h.writeOrder.getCommittedToken('drv_bulk_00')).toBeUndefined();
      expect(h.writeOrder.getCommittedToken('drv_bulk_59')).toBe(batchToken);
      // Tracked item with `committed === batchToken` must not falsely fail against `evictedFloorToken === batchToken`.
      expect(h.writeOrder.isStale('drv_bulk_59', batchToken)).toBe(false);

      // Every single item across all 3 chunks (0..24, 25..49, 50..59) committed to SQLite.
      const totalRows = await h.env.cache.withDatabase(async (db) => {
        const row = await db.getFirst<{ readonly cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM drive_cached_items',
        );
        return Number(row?.cnt ?? 0);
      });
      expect(totalRows).toBe(60);
      expect((await readDriveItemFromStore(h.env.core, 'drv_bulk_00'))?.name).toBe('Bulk00.txt');
      expect((await readDriveItemFromStore(h.env.core, 'drv_bulk_25'))?.name).toBe('Bulk25.txt');
      expect((await readDriveItemFromStore(h.env.core, 'drv_bulk_59'))?.name).toBe('Bulk59.txt');

      // A strictly older write token (`olderToken < batchToken`) MUST still be rejected as stale
      // for evicted IDs, still-tracked IDs, and untracked IDs alike.
      const staleRes = await h.ops.upsertCachedItems(
        [
          makeDriveItem({ id: 'drv_bulk_00', name: 'Stale00.txt', path: '/Stale00.txt' }),
          makeDriveItem({ id: 'drv_bulk_59', name: 'Stale59.txt', path: '/Stale59.txt' }),
          makeDriveItem({ id: 'drv_never_seen', name: 'StaleNew.txt', path: '/StaleNew.txt' }),
        ],
        { fenceToken: olderToken },
      );
      expect(staleRes).toMatchObject({
        ok: true,
        skipped: false,
        writtenCount: 0,
        staleDroppedCount: 3,
      });
      expect((await readDriveItemFromStore(h.env.core, 'drv_bulk_00'))?.name).toBe('Bulk00.txt');
      expect((await readDriveItemFromStore(h.env.core, 'drv_bulk_59'))?.name).toBe('Bulk59.txt');
      expect(await readDriveItemFromStore(h.env.core, 'drv_never_seen')).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. markTreeIncomplete, markFolderListed, writeFolderLayout
  // ---------------------------------------------------------------------------

  describe('markTreeIncomplete, markFolderListed & writeFolderLayout', () => {
    it('markTreeIncomplete clears treeMeta.complete and optional folder-listed markers while preserving unrelated folders', async () => {
      const h = await setup();
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 12,
        });
      });
      await h.ops.markFolderListed(null);
      await h.ops.markFolderListed('fld_a');
      await h.ops.markFolderListed('fld_a', { foldersOnly: true });
      await h.ops.markFolderListed('fld_keep');

      const res = await h.ops.markTreeIncomplete({
        clearFolderListedIds: [null, 'fld_a'],
      });
      expect(res).toMatchObject({ ok: true, written: true });

      const meta = await readDriveTreeMetaFromStore(h.env.core);
      expect(meta?.complete).toBe(false);
      expect(meta?.itemCount).toBe(12);
      expect(await isDriveFolderListedFromStore(h.env.core, null)).toBe(false);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_a')).toBe(false);
      expect(await isDriveFoldersOnlyListedFromStore(h.env.core, 'fld_a')).toBe(false);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_keep')).toBe(true);
    });

    it('markFolderListed marks folder-listed & folders-listed markers and skips fenced folders', async () => {
      const h = await setup();
      const preFenceToken = h.env.core.fences.captureFetchToken();
      h.env.core.fences.fenceId('drive', 'fld_deleted');

      const fencedRes = await h.ops.markFolderListed('fld_deleted', { fenceToken: preFenceToken });
      expect(fencedRes).toMatchObject({ ok: true, written: false, droppedByFence: true });
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_deleted')).toBe(false);

      const okRes = await h.ops.markFolderListed('fld_live', { foldersOnly: true });
      expect(okRes).toMatchObject({ ok: true, written: true, droppedByFence: false });
      expect(await isDriveFoldersOnlyListedFromStore(h.env.core, 'fld_live')).toBe(true);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_live')).toBe(false);
    });

    it('writeFolderLayout persists list/grid, resets on default/null, respects metadata write-order epoch, and skips fenced folders', async () => {
      const h = await setup();

      const olderToken = h.env.core.fences.captureFetchToken();
      const newerToken = h.env.core.fences.captureFetchToken();

      // Newer write commits `'grid'`.
      const w1 = await h.ops.writeFolderLayout('fld_1', 'grid', { fenceToken: newerToken });
      expect(w1).toMatchObject({ ok: true, written: true, droppedByStale: false });
      expect(await readDriveFolderLayoutFromStore(h.env.core, 'fld_1')).toBe('grid');

      // Older token attempting to overwrite `'grid'` with `'list'` is dropped by metadata write-order epoch!
      const wStale = await h.ops.writeFolderLayout('fld_1', 'list', { fenceToken: olderToken });
      expect(wStale).toMatchObject({ ok: true, written: false, droppedByStale: true });
      expect(await readDriveFolderLayoutFromStore(h.env.core, 'fld_1')).toBe('grid');

      // Newer token resets layout to `'default'` (deletes key).
      const resetToken = h.env.core.fences.captureFetchToken();
      const wReset = await h.ops.writeFolderLayout('fld_1', 'default', { fenceToken: resetToken });
      expect(wReset).toMatchObject({ ok: true, written: true });
      expect(await readDriveFolderLayoutFromStore(h.env.core, 'fld_1')).toBeUndefined();

      // Fenced folder is skipped.
      const preFence = h.env.core.fences.captureFetchToken();
      h.env.core.fences.fenceId('drive', 'fld_fenced');
      const wFenced = await h.ops.writeFolderLayout('fld_fenced', 'list', {
        fenceToken: preFence,
      });
      expect(wFenced).toMatchObject({ ok: true, written: false, droppedByFence: true });
      expect(await readDriveFolderLayoutFromStore(h.env.core, 'fld_fenced')).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // 3. evictSubtree (multi-ID including local_drv_* + serverId)
  // ---------------------------------------------------------------------------

  describe('evictSubtree', () => {
    it('atomically evicts local_drv_* + serverId and descendants across bulk, FTS5, Notes, recents, folder-listed, and snapshots, fences both drive and notes, and notifies observer strictly post-commit', async () => {
      const h = await setup();

      const localItem = makeDriveItem({
        id: 'local_drv_staged_1',
        name: 'StagedDraft.pdf',
        path: '/StagedDraft.pdf',
      });
      const folder = makeDriveItem({
        id: 'fld_trash',
        kind: 'folder',
        name: 'TrashTarget',
        path: '/TrashTarget',
        size_bytes: 0,
      });
      const childFile = makeDriveItem({
        id: 'drv_child_1',
        parent_id: 'fld_trash',
        name: 'ChildDoc.pdf',
        path: '/TrashTarget/ChildDoc.pdf',
        starred: true,
      });
      const nestedNoteItem = makeDriveItem({
        id: 'nt_nested_1',
        parent_id: 'fld_trash',
        name: 'NestedNote.md',
        path: '/TrashTarget/NestedNote.md',
      });
      const survivor = makeDriveItem({
        id: 'drv_survivor',
        name: 'KeepMe.pdf',
        path: '/KeepMe.pdf',
        starred: true,
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          localItem,
          folder,
          childFile,
          nestedNoteItem,
          survivor,
        ]);
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [localItem, childFile, survivor],
          hasMore: false,
        });
        await writeCachedDriveViewSnapshotTx(tx, 'starred', true, {
          items: [childFile, survivor],
          hasMore: false,
        });
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_nested_1',
        title: 'NestedNote',
        name: 'NestedNote.md',
        path: '/TrashTarget/NestedNote.md',
        parentId: 'fld_trash',
      });
      await seedRecentOpened(h.env, [
        { pillar: 'drive', itemId: 'local_drv_staged_1', title: 'StagedDraft' },
        { pillar: 'drive', itemId: 'drv_child_1', title: 'ChildDoc' },
        { pillar: 'notes', itemId: 'nt_nested_1', title: 'NestedNote' },
        { pillar: 'drive', itemId: 'drv_survivor', title: 'KeepMe' },
      ]);
      await h.ops.markFolderListed('fld_trash');
      await h.ops.markFolderListed('fld_trash', { foldersOnly: true });

      const preEvictToken = h.env.core.fences.captureFetchToken();

      const res = await h.ops.evictSubtree(['local_drv_staged_1', 'fld_trash']);
      expect(res.ok).toBe(true);
      expect(res.bulkDeleted).toBe(4);
      expect(res.searchDeleted).toBe(4);
      expect(res.notesDeleted).toBe(1);
      expect(res.recentItemsRemoved).toBe(3);
      expect(res.snapshotsUpdated).toBe(2);

      // All evicted rows are gone across every table.
      expect(await readBulkRow(h.env, 'local_drv_staged_1')).toBeNull();
      expect(await readBulkRow(h.env, 'fld_trash')).toBeNull();
      expect(await readBulkRow(h.env, 'drv_child_1')).toBeNull();
      expect(await readBulkRow(h.env, 'nt_nested_1')).toBeNull();
      expect(await readSearchRow(h.env, 'local_drv_staged_1')).toBeNull();
      expect(await readSearchRow(h.env, 'drv_child_1')).toBeNull();
      expect(await readNoteRow(h.env, 'nt_nested_1')).toBeNull();
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_trash')).toBe(false);
      expect(await isDriveFoldersOnlyListedFromStore(h.env.core, 'fld_trash')).toBe(false);
      expect(await readRecentIds(h.env, 'drive')).toEqual(['drv_survivor']);
      expect(await readRecentIds(h.env, 'notes')).toEqual([]);

      // Snapshots pruned evicted rows while preserving survivor.
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'recent', false))?.items.map((i) => i.id),
      ).toEqual(['drv_survivor']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'starred', true))?.items.map((i) => i.id),
      ).toEqual(['drv_survivor']);

      // BOTH `'drive'` and `'notes'` are fenced for every target AND discovered descendant.
      for (const id of ['local_drv_staged_1', 'fld_trash', 'drv_child_1', 'nt_nested_1']) {
        expect(h.env.core.fences.isIdFenced('drive', id, preEvictToken)).toBe(true);
        expect(h.env.core.fences.isIdFenced('notes', id, preEvictToken)).toBe(true);
      }
      expect(h.env.core.fences.isIdFenced('drive', 'drv_survivor', preEvictToken)).toBe(false);

      // Post-commit observer notified once with all affected IDs.
      expect(h.tombstoneNotifications).toHaveLength(1);
      expect(new Set(h.tombstoneNotifications[0])).toEqual(
        new Set(['local_drv_staged_1', 'fld_trash', 'drv_child_1', 'nt_nested_1']),
      );
    });

    it('never notifies onDriveTombstones when transaction fails or generation is stale', async () => {
      const h = await setup();
      await h.ops.upsertCachedItems([
        makeDriveItem({ id: 'drv_x', name: 'X.txt', path: '/X.txt' }),
      ]);

      // Stale generation skips without fencing or notifying.
      const staleGen = h.env.core.queue.captureGeneration();
      await h.env.cache.rebuild();
      const staleRes = await h.ops.evictSubtree(['drv_x'], { expectedGeneration: staleGen });
      expect(staleRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'stale_generation',
      });
      expect(h.tombstoneNotifications).toHaveLength(0);

      // SQLite failure rolls back and does NOT notify observer.
      await h.ops.upsertCachedItems([
        makeDriveItem({ id: 'drv_y', name: 'Y.txt', path: '/Y.txt' }),
      ]);
      h.env.sqlite.failNextTransaction(new Error('SQLITE_ERROR: simulated rollback'));
      const errRes = await h.ops.evictSubtree(['drv_y']);
      expect(errRes.ok).toBe(false);
      expect(h.tombstoneNotifications).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. projectReplayedItem + atomic folder path-prefix rewrite
  // ---------------------------------------------------------------------------

  describe('projectReplayedItem & atomic folder path-prefix rewrite', () => {
    it('rejects partial or camelCase payloads without writing to SQLite and clears treeMeta.complete', async () => {
      const h = await setup();
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 3,
        });
      });

      const partialCamelCase = {
        id: 'fld_adopted',
        name: 'Adopted',
        parentId: 'fld_parent',
        sizeBytes: 0,
      };
      expect(isCompleteDriveItem(partialCamelCase)).toBe(false);
      expect(isCompleteDriveItem({ id: 'drv_only_id' })).toBe(false);
      expect(
        isCompleteDriveItem({
          id: 'drv_root_slash',
          kind: 'folder',
          name: 'Bad',
          path: '/',
          hidden: false,
          starred: false,
          size_bytes: 0,
        }),
      ).toBe(false);

      const res = await h.ops.projectReplayedItem(partialCamelCase as unknown as DriveItem, {
        fenceToken: h.env.core.fences.captureFetchToken(),
        expectedGeneration: h.env.core.queue.captureGeneration(),
      });
      expect(res).toMatchObject({
        ok: false,
        invalidItem: true,
        writtenCount: 0,
        fallbackApplied: true,
      });
      expect(await readBulkRow(h.env, 'fld_adopted')).toBeNull();
      expect(await readSearchRow(h.env, 'fld_adopted')).toBeNull();
      expect((await readDriveTreeMetaFromStore(h.env.core))?.complete).toBe(false);
    });

    it('projects a complete replayed item, records write-order epoch blocking older listings, and supersedes fence strictly post-commit', async () => {
      const h = await setup();

      const oldListingToken = h.env.core.fences.captureFetchToken();
      h.env.core.fences.fenceId('drive', 'drv_replayed');
      const replayToken = h.env.core.fences.captureFetchToken();
      const gen = h.env.core.queue.captureGeneration();

      const replayed = makeDriveItem({
        id: 'drv_replayed',
        name: 'ReplayedNew.md',
        path: '/ReplayedNew.md',
        write_etag: '"r-v2"',
        starred: true,
        explicit_tags: ['launch'],
      });
      const proj = await h.ops.projectReplayedItem(replayed, {
        fenceToken: replayToken,
        expectedGeneration: gen,
      });
      expect(proj).toMatchObject({ ok: true, writtenCount: 1, droppedByFence: false });
      expect(h.writeOrder.getCommittedToken('drv_replayed')).toBe(replayToken);
      // Fence was superseded after commit.
      expect(h.env.core.fences.isIdFenced('drive', 'drv_replayed', oldListingToken)).toBe(false);

      // An older listing write captured before replay cannot overwrite the newer replayed item!
      const staleUpsert = await h.ops.upsertCachedItems(
        [
          makeDriveItem({
            id: 'drv_replayed',
            name: 'OlderListingName.md',
            path: '/OlderListingName.md',
            write_etag: '"r-v1"',
          }),
        ],
        { fenceToken: oldListingToken },
      );
      expect(staleUpsert).toMatchObject({ ok: true, writtenCount: 0, staleDroppedCount: 1 });
      expect((await readDriveItemFromStore(h.env.core, 'drv_replayed'))?.name).toBe(
        'ReplayedNew.md',
      );
    });

    it('atomically rewrites folder path prefixes across bulk (path + item_json.path), search (FTS5), and Notes (path + FTS5) while preserving LIKE/case siblings and moved-away rows', async () => {
      const h = await setup();

      const folder = makeDriveItem({
        id: 'fld_alpha',
        kind: 'folder',
        name: '100%_Alpha',
        path: '/Projects/100%_Alpha',
        size_bytes: 0,
      });
      const subFolder = makeDriveItem({
        id: 'fld_sub',
        parent_id: 'fld_alpha',
        kind: 'folder',
        name: 'Specs',
        path: '/Projects/100%_Alpha/Specs',
        size_bytes: 0,
      });
      const directFile = makeDriveItem({
        id: 'drv_direct',
        parent_id: 'fld_alpha',
        name: 'Budget.xlsx',
        path: '/Projects/100%_Alpha/Budget.xlsx',
        write_etag: '"b-1"',
        starred: true,
      });
      const deepFile = makeDriveItem({
        id: 'drv_deep',
        parent_id: 'fld_sub',
        name: 'Design.pdf',
        path: '/Projects/100%_Alpha/Specs/Design.pdf',
      });
      // Unrelated LIKE wildcard collision & prefix collision & case-variant siblings:
      const likeSibling = makeDriveItem({
        id: 'drv_like_sib',
        parent_id: 'fld_like_sib',
        name: 'SafeLike.pdf',
        path: '/Projects/100XXAlpha/SafeLike.pdf',
      });
      const prefixSibling = makeDriveItem({
        id: 'drv_prefix_sib',
        parent_id: 'fld_prefix_sib',
        name: 'SafePrefix.pdf',
        path: '/Projects/100%_Alpha2/SafePrefix.pdf',
      });
      const caseSibling = makeDriveItem({
        id: 'drv_case_sib',
        parent_id: 'fld_case_sib',
        name: 'SafeCase.pdf',
        path: '/Projects/100%_alpha/SafeCase.pdf',
      });
      // Moved-away rows with stale paths under old folder:
      const otherFolder = makeDriveItem({
        id: 'fld_other',
        kind: 'folder',
        name: 'Other',
        path: '/Other',
        size_bytes: 0,
      });
      const movedAwayFile = makeDriveItem({
        id: 'drv_moved_away',
        parent_id: 'fld_other',
        name: 'Escaped.pdf',
        path: '/Projects/100%_Alpha/Escaped.pdf',
      });
      const movedAwaySub = makeDriveItem({
        id: 'fld_moved_sub',
        parent_id: 'fld_other',
        kind: 'folder',
        name: 'MovedSub',
        path: '/Projects/100%_Alpha/MovedSub',
        size_bytes: 0,
      });
      const movedAwayGrandchild = makeDriveItem({
        id: 'drv_moved_grandchild',
        parent_id: 'fld_moved_sub',
        name: 'Grandchild.txt',
        path: '/Projects/100%_Alpha/MovedSub/Grandchild.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          folder,
          subFolder,
          directFile,
          deepFile,
          likeSibling,
          prefixSibling,
          caseSibling,
          otherFolder,
          movedAwayFile,
          movedAwaySub,
          movedAwayGrandchild,
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 11,
        });
      });

      // Notes inside moved folder (both leading-slash & relative path), deep uncached-parent note,
      // LIKE sibling note, and moved-away note with stale path:
      await seedNoteRow(h.env, {
        noteId: 'nt_in_sub',
        title: 'SpecNote',
        name: 'SpecNote.md',
        path: '/Projects/100%_Alpha/Specs/SpecNote.md',
        parentId: 'fld_sub',
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_rel_path',
        title: 'RelativeNote',
        name: 'RelativeNote.md',
        path: 'Projects/100%_Alpha/RelativeNote.md',
        parentId: 'fld_alpha',
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_like_sib',
        title: 'LikeSibNote',
        name: 'LikeSibNote.md',
        path: '/Projects/100XXAlpha/LikeSibNote.md',
        parentId: 'fld_like_sib',
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_moved_away',
        title: 'MovedAwayNote',
        name: 'MovedAwayNote.md',
        path: '/Projects/100%_Alpha/MovedAwayNote.md',
        parentId: 'fld_other',
      });
      await h.ops.markFolderListed('fld_alpha');
      await h.ops.markFolderListed('fld_sub');

      // Replay folder move + rename: `/Projects/100%_Alpha` -> `/Archive/Zephyr`
      const movedFolder = makeDriveItem({
        id: 'fld_alpha',
        parent_id: 'fld_archive',
        kind: 'folder',
        name: 'Zephyr',
        path: '/Archive/Zephyr',
        size_bytes: 0,
      });

      const res = await h.ops.projectReplayedItem(movedFolder, {
        fenceToken: h.env.core.fences.captureFetchToken(),
        expectedGeneration: h.env.core.queue.captureGeneration(),
      });

      expect(res).toMatchObject({
        ok: true,
        writtenCount: 1,
        pathPrefixRewritten: true,
        rewrittenBulkCount: 3, // fld_sub, drv_direct, drv_deep
        rewrittenSearchCount: 3,
        rewrittenNotesCount: 2, // nt_in_sub, nt_rel_path
        fallbackApplied: false,
      });

      // Bulk `path` column AND `item_json.path` both updated while preserving rich metadata.
      const subBulk = await readBulkRow(h.env, 'fld_sub');
      expect(subBulk?.path).toBe('/Archive/Zephyr/Specs');
      expect((JSON.parse(subBulk!.item_json) as DriveItem).path).toBe('/Archive/Zephyr/Specs');

      const directBulk = await readBulkRow(h.env, 'drv_direct');
      expect(directBulk?.path).toBe('/Archive/Zephyr/Budget.xlsx');
      const directParsed = JSON.parse(directBulk!.item_json) as DriveItem;
      expect(directParsed.path).toBe('/Archive/Zephyr/Budget.xlsx');
      expect(directParsed.write_etag).toBe('"b-1"');
      expect(directParsed.starred).toBe(true);

      const deepBulk = await readBulkRow(h.env, 'drv_deep');
      expect(deepBulk?.path).toBe('/Archive/Zephyr/Specs/Design.pdf');
      expect((JSON.parse(deepBulk!.item_json) as DriveItem).path).toBe(
        '/Archive/Zephyr/Specs/Design.pdf',
      );

      // Search `path` updated AND FTS5 trigger updated index to match new path token `Zephyr`!
      expect((await readSearchRow(h.env, 'drv_deep'))?.path).toBe(
        '/Archive/Zephyr/Specs/Design.pdf',
      );
      expect(await searchDriveFtsItemIds(h.env, 'Zephyr')).toEqual([
        'drv_deep',
        'drv_direct',
        'fld_alpha',
        'fld_sub',
      ]);

      // Notes `path` updated (preserving leading-slash style) AND Notes FTS5 searchable at `Zephyr`!
      expect((await readNoteRow(h.env, 'nt_in_sub'))?.path).toBe(
        '/Archive/Zephyr/Specs/SpecNote.md',
      );
      expect((await readNoteRow(h.env, 'nt_rel_path'))?.path).toBe(
        'Archive/Zephyr/RelativeNote.md',
      );
      expect(await searchNotesFtsNoteIds(h.env, 'Zephyr')).toEqual(['nt_in_sub', 'nt_rel_path']);

      // Unrelated LIKE/prefix/case siblings AND moved-away rows are completely untouched!
      expect((await readBulkRow(h.env, 'drv_like_sib'))?.path).toBe(
        '/Projects/100XXAlpha/SafeLike.pdf',
      );
      expect((await readBulkRow(h.env, 'drv_prefix_sib'))?.path).toBe(
        '/Projects/100%_Alpha2/SafePrefix.pdf',
      );
      expect((await readBulkRow(h.env, 'drv_case_sib'))?.path).toBe(
        '/Projects/100%_alpha/SafeCase.pdf',
      );
      expect((await readBulkRow(h.env, 'drv_moved_away'))?.path).toBe(
        '/Projects/100%_Alpha/Escaped.pdf',
      );
      expect((await readBulkRow(h.env, 'fld_moved_sub'))?.path).toBe(
        '/Projects/100%_Alpha/MovedSub',
      );
      expect((await readBulkRow(h.env, 'drv_moved_grandchild'))?.path).toBe(
        '/Projects/100%_Alpha/MovedSub/Grandchild.txt',
      );
      expect((await readNoteRow(h.env, 'nt_like_sib'))?.path).toBe(
        '/Projects/100XXAlpha/LikeSibNote.md',
      );
      expect((await readNoteRow(h.env, 'nt_moved_away'))?.path).toBe(
        '/Projects/100%_Alpha/MovedAwayNote.md',
      );

      // `treeMeta.complete` and `folder-listed` markers remain valid!
      expect((await readDriveTreeMetaFromStore(h.env.core))?.complete).toBe(true);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_alpha')).toBe(true);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_sub')).toBe(true);
    });

    it('falls back to clearing treeMeta.complete and affected folder-listed markers when old path is unknown or descendant item_json is corrupt or SQLite rewrite fails', async () => {
      // Case A: Cached folder row has empty/unresolvable old path
      const h1 = await setup();
      await runDriveFtsTransaction(h1.env.core, async (tx) => {
        await upsertDriveBulkItemsTx(tx, [
          makeDriveItem({
            id: 'fld_unknown',
            parent_id: 'fld_old_parent',
            kind: 'folder',
            name: 'Mystery',
            path: '',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'fld_child_sub',
            parent_id: 'fld_unknown',
            kind: 'folder',
            name: 'Sub',
            path: '/Stale/Sub',
            size_bytes: 0,
          }),
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 2,
        });
      });
      await h1.ops.markFolderListed('fld_unknown');
      await h1.ops.markFolderListed('fld_unknown', { foldersOnly: true });
      await h1.ops.markFolderListed('fld_old_parent');
      await h1.ops.markFolderListed('fld_new_parent');
      await h1.ops.markFolderListed('fld_child_sub');
      await h1.ops.markFolderListed('fld_unrelated');

      const resA = await h1.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_unknown',
          parent_id: 'fld_new_parent',
          kind: 'folder',
          name: 'RenamedMystery',
          path: '/NewParent/RenamedMystery',
          size_bytes: 0,
        }),
        {
          fenceToken: h1.env.core.fences.captureFetchToken(),
          expectedGeneration: h1.env.core.queue.captureGeneration(),
        },
      );
      expect(resA).toMatchObject({
        ok: true,
        writtenCount: 1,
        pathPrefixRewritten: false,
        fallbackApplied: true,
      });
      expect((await readDriveTreeMetaFromStore(h1.env.core))?.complete).toBe(false);
      expect(await isDriveFolderTreeDirty(h1.env.cache)).toBe(true);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_unknown')).toBe(false);
      expect(await isDriveFoldersOnlyListedFromStore(h1.env.core, 'fld_unknown')).toBe(false);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_old_parent')).toBe(false);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_new_parent')).toBe(false);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_child_sub')).toBe(false);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_unrelated')).toBe(true);

      // Case B: Corrupt descendant `item_json` prevents partial rewrite and clears treeMeta.complete + markers
      const h2 = await setup();
      await runDriveFtsTransaction(h2.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'fld_corrupt',
            kind: 'folder',
            name: 'Before',
            path: '/Before',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_good_child',
            parent_id: 'fld_corrupt',
            name: 'Good.txt',
            path: '/Before/Good.txt',
          }),
          makeDriveItem({
            id: 'drv_bad_child',
            parent_id: 'fld_corrupt',
            name: 'Bad.txt',
            path: '/Before/Bad.txt',
          }),
        ]);
        await tx.run("UPDATE drive_cached_items SET item_json = '{not-json' WHERE item_id = ?", [
          'drv_bad_child',
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 3,
        });
      });
      await h2.ops.markFolderListed('fld_corrupt');

      const resB = await h2.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_corrupt',
          kind: 'folder',
          name: 'After',
          path: '/After',
          size_bytes: 0,
        }),
        {
          fenceToken: h2.env.core.fences.captureFetchToken(),
          expectedGeneration: h2.env.core.queue.captureGeneration(),
        },
      );
      expect(resB).toMatchObject({
        ok: true,
        pathPrefixRewritten: false,
        fallbackApplied: true,
      });
      // Zero partial rewrites occurred on the good child.
      expect((await readBulkRow(h2.env, 'drv_good_child'))?.path).toBe('/Before/Good.txt');
      expect((await readDriveTreeMetaFromStore(h2.env.core))?.complete).toBe(false);
      expect(await isDriveFolderListedFromStore(h2.env.core, 'fld_corrupt')).toBe(false);

      // Case C: SQLite error during projection rolls back and triggers best-effort fallback clearing treeMeta.complete
      const h3 = await setup();
      await runDriveFtsTransaction(h3.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'fld_fail',
            kind: 'folder',
            name: 'FailSrc',
            path: '/FailSrc',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_fail_child',
            parent_id: 'fld_fail',
            name: 'Child.txt',
            path: '/FailSrc/Child.txt',
          }),
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 2,
        });
      });
      await h3.ops.markFolderListed('fld_fail');

      h3.env.sqlite.failNextTransaction(new Error('SQLITE_ERROR: transient failure'));
      const resC = await h3.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_fail',
          kind: 'folder',
          name: 'FailDst',
          path: '/FailDst',
          size_bytes: 0,
        }),
        {
          fenceToken: h3.env.core.fences.captureFetchToken(),
          expectedGeneration: h3.env.core.queue.captureGeneration(),
        },
      );
      expect(resC).toMatchObject({
        ok: false,
        pathPrefixRewritten: false,
        fallbackApplied: true,
      });
      expect((await readBulkRow(h3.env, 'drv_fail_child'))?.path).toBe('/FailSrc/Child.txt');
      expect((await readDriveTreeMetaFromStore(h3.env.core))?.complete).toBe(false);
      expect(await isDriveFolderListedFromStore(h3.env.core, 'fld_fail')).toBe(false);

      // Case D: Uncached folder row with direct cached child at old path outside `newPath` triggers fallback,
      // while brand-new folder create with zero children keeps `treeMeta.complete === true`.
      const h4 = await setup();
      await runDriveFtsTransaction(h4.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'drv_orphan_child',
            parent_id: 'fld_uncached_moved',
            name: 'Orphan.pdf',
            path: '/LegacyName/Orphan.pdf',
          }),
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 1,
        });
      });
      await h4.ops.markFolderListed('fld_uncached_moved');

      // Brand-new folder create keeps treeMeta.complete intact.
      const resNew = await h4.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_brand_new',
          kind: 'folder',
          name: 'BrandNew',
          path: '/BrandNew',
          size_bytes: 0,
        }),
        {
          fenceToken: h4.env.core.fences.captureFetchToken(),
          expectedGeneration: h4.env.core.queue.captureGeneration(),
        },
      );
      expect(resNew).toMatchObject({ ok: true, writtenCount: 1, fallbackApplied: false });
      expect((await readDriveTreeMetaFromStore(h4.env.core))?.complete).toBe(true);

      // Uncached folder whose cached child lives at `/LegacyName/Orphan.pdf` triggers fallback.
      const resUncached = await h4.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_uncached_moved',
          kind: 'folder',
          name: 'NewName',
          path: '/NewName',
          size_bytes: 0,
        }),
        {
          fenceToken: h4.env.core.fences.captureFetchToken(),
          expectedGeneration: h4.env.core.queue.captureGeneration(),
        },
      );
      expect(resUncached).toMatchObject({
        ok: true,
        writtenCount: 1,
        pathPrefixRewritten: false,
        fallbackApplied: true,
      });
      expect((await readDriveTreeMetaFromStore(h4.env.core))?.complete).toBe(false);
      expect(await isDriveFolderListedFromStore(h4.env.core, 'fld_uncached_moved')).toBe(false);
    });

    it('resolves oldPath from drive_search_items when folder was search-only, and skips rewriting when folder is fenced or generation is stale', async () => {
      const h = await setup();
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveSearchItemsTx(tx, [
          makeDriveItem({
            id: 'fld_search_only',
            kind: 'folder',
            name: 'SearchOld',
            path: '/SearchOld',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_search_child',
            parent_id: 'fld_search_only',
            name: 'Item.pdf',
            path: '/SearchOld/Item.pdf',
          }),
        ]);
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_search_child',
        title: 'SearchNote',
        name: 'SearchNote.md',
        path: '/SearchOld/SearchNote.md',
        parentId: 'fld_search_only',
      });

      // Fenced folder must be dropped without rewriting descendants.
      const preFence = h.env.core.fences.captureFetchToken();
      h.env.core.fences.fenceId('drive', 'fld_search_only');
      const fencedRes = await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_search_only',
          kind: 'folder',
          name: 'ShouldNotApply',
          path: '/ShouldNotApply',
          size_bytes: 0,
        }),
        {
          fenceToken: preFence,
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      expect(fencedRes).toMatchObject({
        ok: true,
        writtenCount: 0,
        fencedDroppedCount: 1,
        droppedByFence: true,
        pathPrefixRewritten: false,
      });
      expect((await readSearchRow(h.env, 'drv_search_child'))?.path).toBe('/SearchOld/Item.pdf');

      // Post-fence token succeeds and rewrites search + Notes descendants.
      const postFence = h.env.core.fences.captureFetchToken();
      const okRes = await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_search_only',
          kind: 'folder',
          name: 'SearchNew',
          path: '/SearchNew',
          size_bytes: 0,
        }),
        {
          fenceToken: postFence,
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      expect(okRes).toMatchObject({
        ok: true,
        writtenCount: 1,
        pathPrefixRewritten: true,
        rewrittenSearchCount: 1,
        rewrittenNotesCount: 1,
      });
      expect((await readSearchRow(h.env, 'drv_search_child'))?.path).toBe('/SearchNew/Item.pdf');
      expect((await readNoteRow(h.env, 'nt_search_child'))?.path).toBe('/SearchNew/SearchNote.md');
      expect(await searchDriveFtsItemIds(h.env, 'SearchNew')).toEqual([
        'drv_search_child',
        'fld_search_only',
      ]);
      expect(await searchNotesFtsNoteIds(h.env, 'SearchNew')).toEqual(['nt_search_child']);

      // Stale rebuild generation skips cleanly.
      const staleGen = h.env.core.queue.captureGeneration();
      await h.env.cache.rebuild();
      const staleRes = await h.ops.projectReplayedItem(
        makeDriveItem({ id: 'drv_stale_proj', name: 'Stale.txt', path: '/Stale.txt' }),
        {
          fenceToken: h.env.core.fences.captureFetchToken(),
          expectedGeneration: staleGen,
        },
      );
      expect(staleRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'stale_generation',
        writtenCount: 0,
        fallbackApplied: false,
      });
    });

    it('runs incomplete-tree fallback when a folder is stale-dropped or already cached at newPath while direct cached children still have stale paths', async () => {
      // Case 1: Folder was stale-dropped (NOT fenced) because a newer fetch wrote only the folder row at `/NewRace`.
      const h1 = await setup();
      await runDriveFtsTransaction(h1.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'fld_race',
            kind: 'folder',
            name: 'OldRace',
            path: '/OldRace',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_race_child',
            parent_id: 'fld_race',
            name: 'Child.pdf',
            path: '/OldRace/Child.pdf',
          }),
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 2,
        });
      });
      await seedNoteRow(h1.env, {
        noteId: 'nt_race_child',
        title: 'RaceNote',
        name: 'RaceNote.md',
        path: '/OldRace/RaceNote.md',
        parentId: 'fld_race',
      });
      await h1.ops.markFolderListed('fld_race');

      const replayToken = h1.env.core.fences.captureFetchToken();
      const newerFetchToken = h1.env.core.fences.captureFetchToken();
      // Simulate newer `fetchItem` writing ONLY the folder row at `/NewRace`.
      await h1.ops.upsertCachedItems(
        [
          makeDriveItem({
            id: 'fld_race',
            kind: 'folder',
            name: 'NewRace',
            path: '/NewRace',
            size_bytes: 0,
          }),
        ],
        { fenceToken: newerFetchToken },
      );

      const staleRes = await h1.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_race',
          kind: 'folder',
          name: 'NewRace',
          path: '/NewRace',
          size_bytes: 0,
        }),
        {
          fenceToken: replayToken,
          expectedGeneration: h1.env.core.queue.captureGeneration(),
        },
      );
      expect(staleRes).toMatchObject({
        ok: true,
        writtenCount: 0,
        staleDroppedCount: 1,
        fencedDroppedCount: 0,
        fallbackApplied: true,
      });
      expect((await readDriveTreeMetaFromStore(h1.env.core))?.complete).toBe(false);
      expect(await isDriveFolderTreeDirty(h1.env.cache)).toBe(true);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_race')).toBe(false);

      // Case 2: Folder row is already cached at `newPath` (`oldPath === newPath`) while a direct child sits outside `newPath`.
      const h2 = await setup();
      await runDriveFtsTransaction(h2.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'fld_same_path',
            kind: 'folder',
            name: 'Renamed',
            path: '/Renamed',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_stale_child',
            parent_id: 'fld_same_path',
            name: 'Stale.pdf',
            path: '/OldBefore/Stale.pdf',
          }),
          makeDriveItem({
            id: 'fld_clean',
            kind: 'folder',
            name: 'Clean',
            path: '/Clean',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_clean_child',
            parent_id: 'fld_clean',
            name: 'Clean.pdf',
            path: '/Clean/Clean.pdf',
          }),
        ]);
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 4,
        });
      });
      await h2.ops.markFolderListed('fld_same_path');
      await h2.ops.markFolderListed('fld_clean');

      // Negative control: folder whose children are already under `/Clean` preserves `treeMeta.complete = true`.
      const cleanRes = await h2.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_clean',
          kind: 'folder',
          name: 'Clean',
          path: '/Clean',
          starred: true,
          size_bytes: 0,
        }),
        {
          fenceToken: h2.env.core.fences.captureFetchToken(),
          expectedGeneration: h2.env.core.queue.captureGeneration(),
        },
      );
      expect(cleanRes).toMatchObject({ ok: true, writtenCount: 1, fallbackApplied: false });
      expect((await readDriveTreeMetaFromStore(h2.env.core))?.complete).toBe(true);
      expect(await isDriveFolderListedFromStore(h2.env.core, 'fld_clean')).toBe(true);

      // Folder at `/Renamed` whose child still has `/OldBefore/Stale.pdf` triggers incomplete-tree fallback.
      const sameRes = await h2.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_same_path',
          kind: 'folder',
          name: 'Renamed',
          path: '/Renamed',
          size_bytes: 0,
        }),
        {
          fenceToken: h2.env.core.fences.captureFetchToken(),
          expectedGeneration: h2.env.core.queue.captureGeneration(),
        },
      );
      expect(sameRes).toMatchObject({ ok: true, writtenCount: 1, fallbackApplied: true });
      expect((await readDriveTreeMetaFromStore(h2.env.core))?.complete).toBe(false);
      expect(await isDriveFolderTreeDirty(h2.env.cache)).toBe(true);
      expect(await isDriveFolderListedFromStore(h2.env.core, 'fld_same_path')).toBe(false);
    });

    it('records rewritten descendant IDs in writeOrder so an older pre-rename listing page cannot clobber rewritten descendant paths', async () => {
      const h = await setup();
      const oldFolder = makeDriveItem({
        id: 'fld_dir',
        kind: 'folder',
        name: 'OldDir',
        path: '/OldDir',
        size_bytes: 0,
      });
      const oldChild = makeDriveItem({
        id: 'drv_doc',
        parent_id: 'fld_dir',
        name: 'Doc.pdf',
        path: '/OldDir/Doc.pdf',
      });
      const oldSub = makeDriveItem({
        id: 'fld_dir_sub',
        parent_id: 'fld_dir',
        kind: 'folder',
        name: 'Sub',
        path: '/OldDir/Sub',
        size_bytes: 0,
      });
      const oldDeep = makeDriveItem({
        id: 'drv_deep',
        parent_id: 'fld_dir_sub',
        name: 'Deep.pdf',
        path: '/OldDir/Sub/Deep.pdf',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [oldFolder, oldChild, oldSub, oldDeep]);
      });

      // Capture older in-flight listing token BEFORE the rename replay.
      const preRenameListingToken = h.env.core.fences.captureFetchToken();
      const replayToken = h.env.core.fences.captureFetchToken();

      const proj = await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_dir',
          kind: 'folder',
          name: 'NewDir',
          path: '/NewDir',
          size_bytes: 0,
        }),
        {
          fenceToken: replayToken,
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      expect(proj).toMatchObject({
        ok: true,
        pathPrefixRewritten: true,
        rewrittenBulkCount: 3,
      });
      expect(h.writeOrder.getCommittedToken('drv_doc')).toBe(replayToken);
      expect(h.writeOrder.getCommittedToken('fld_dir_sub')).toBe(replayToken);
      expect(h.writeOrder.getCommittedToken('drv_deep')).toBe(replayToken);

      // Older pre-rename listing page lands AFTER the rewrite: stale descendants are dropped!
      const staleListingWrite = await h.ops.upsertCachedItems([oldChild, oldDeep], {
        fenceToken: preRenameListingToken,
      });
      expect(staleListingWrite).toMatchObject({
        ok: true,
        writtenCount: 0,
        staleDroppedCount: 2,
      });

      const docBulk = await readBulkRow(h.env, 'drv_doc');
      expect(docBulk?.path).toBe('/NewDir/Doc.pdf');
      expect((JSON.parse(docBulk!.item_json) as DriveItem).path).toBe('/NewDir/Doc.pdf');
      expect((await readSearchRow(h.env, 'drv_doc'))?.path).toBe('/NewDir/Doc.pdf');
      expect((await readBulkRow(h.env, 'drv_deep'))?.path).toBe('/NewDir/Sub/Deep.pdf');
    });

    it('updates notes_offline_text.rel_path accurately for subfolder renames inside a Note Folder while preserving rel_path when the owning Note Folder itself renames or subfolder moves out', async () => {
      const h = await setup();
      const notesRoot = makeDriveItem({
        id: 'fld_notes',
        kind: 'folder',
        name: 'Notes',
        path: '/Notes',
        size_bytes: 0,
      });
      const workSub = makeDriveItem({
        id: 'fld_notes_work',
        parent_id: 'fld_notes',
        kind: 'folder',
        name: 'Work',
        path: '/Notes/Work',
        size_bytes: 0,
      });
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [notesRoot, workSub]);
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_plan',
        title: 'Plan',
        name: 'Plan.md',
        path: '/Notes/Work/Plan.md',
        relPath: 'Work/Plan.md',
        parentId: 'fld_notes_work',
        noteFolderId: 'fld_notes',
      });

      // 1. Subfolder INSIDE owning Note Folder renamed: `/Notes/Work` -> `/Notes/Projects`
      //    Both `path` and `rel_path` update!
      await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_notes_work',
          parent_id: 'fld_notes',
          kind: 'folder',
          name: 'Projects',
          path: '/Notes/Projects',
          size_bytes: 0,
        }),
        {
          fenceToken: h.env.core.fences.captureFetchToken(),
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      const afterSubRename = await readNoteRow(h.env, 'nt_plan');
      expect(afterSubRename?.path).toBe('/Notes/Projects/Plan.md');
      expect(afterSubRename?.rel_path).toBe('Projects/Plan.md');

      // 2. Owning Note Folder ITSELF renamed: `/Notes` -> `/Journal`
      //    `path` updates to `/Journal/Projects/Plan.md`, while `rel_path` stays `Projects/Plan.md`!
      await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_notes',
          kind: 'folder',
          name: 'Journal',
          path: '/Journal',
          size_bytes: 0,
        }),
        {
          fenceToken: h.env.core.fences.captureFetchToken(),
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      const afterRootRename = await readNoteRow(h.env, 'nt_plan');
      expect(afterRootRename?.path).toBe('/Journal/Projects/Plan.md');
      expect(afterRootRename?.rel_path).toBe('Projects/Plan.md');

      // 3. Subfolder moved OUT of Note Folder: `/Journal/Projects` -> `/Archive/Projects`
      //    `path` updates to `/Archive/Projects/Plan.md`, while `rel_path` is left untouched for server sync.
      await h.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_notes_work',
          parent_id: 'fld_archive',
          kind: 'folder',
          name: 'Projects',
          path: '/Archive/Projects',
          size_bytes: 0,
        }),
        {
          fenceToken: h.env.core.fences.captureFetchToken(),
          expectedGeneration: h.env.core.queue.captureGeneration(),
        },
      );
      const afterMoveOut = await readNoteRow(h.env, 'nt_plan');
      expect(afterMoveOut?.path).toBe('/Archive/Projects/Plan.md');
      expect(afterMoveOut?.rel_path).toBe('Projects/Plan.md');
    });

    it('attempts best-effort markTreeIncomplete on disk_full skip while leaving new generation untouched on stale_generation', async () => {
      // Subcase A: Transient disk-full (stateless guard) -> best-effort fallback clears treeMeta.complete.
      const h1 = await setup();
      await runDriveFtsTransaction(h1.env.core, async (tx) => {
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 5,
        });
      });
      await h1.ops.markFolderListed('fld_df_proj');

      h1.env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const transientRes = await h1.ops.projectReplayedItem(
        makeDriveItem({
          id: 'fld_df_proj',
          kind: 'folder',
          name: 'DiskFullFolder',
          path: '/DiskFullFolder',
          size_bytes: 0,
        }),
        {
          fenceToken: h1.env.core.fences.captureFetchToken(),
          expectedGeneration: h1.env.core.queue.captureGeneration(),
        },
      );
      expect(transientRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'disk_full',
        fallbackApplied: true,
      });
      expect((await readDriveTreeMetaFromStore(h1.env.core))?.complete).toBe(false);
      expect(await isDriveFolderListedFromStore(h1.env.core, 'fld_df_proj')).toBe(false);

      // Subcase B: Tripped per-run `diskFullGuard` -> fallback respects guard and reports `fallbackApplied: false`.
      const h2 = await setup();
      await runDriveFtsTransaction(h2.env.core, async (tx) => {
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 5,
        });
      });
      const guard = createDiskFullGuard({ onDiskFull: (e) => h2.env.diskFullErrors.push(e) });
      h2.env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const latchedRes = await h2.ops.projectReplayedItem(
        makeDriveItem({ id: 'drv_df_latched', name: 'Latched.txt', path: '/Latched.txt' }),
        {
          fenceToken: h2.env.core.fences.captureFetchToken(),
          expectedGeneration: h2.env.core.queue.captureGeneration(),
          diskFullGuard: guard,
        },
      );
      expect(latchedRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'disk_full',
        fallbackApplied: false,
      });
      expect(guard.isDiskFull()).toBe(true);
      expect((await readDriveTreeMetaFromStore(h2.env.core))?.complete).toBe(true);

      // Subcase C: `stale_generation` must NEVER clear the new generation's `treeMeta.complete`.
      const h3 = await setup();
      const oldGen = h3.env.core.queue.captureGeneration();
      await h3.env.cache.rebuild();
      await runDriveFtsTransaction(h3.env.core, async (tx) => {
        await writeCachedDriveTreeMetaTx(tx, {
          complete: true,
          strategy: 'recursive',
          syncedAt: '2026-04-12T10:00:00.000Z',
          itemCount: 9,
        });
      });
      const staleGenRes = await h3.ops.projectReplayedItem(
        makeDriveItem({ id: 'drv_old_gen', name: 'OldGen.txt', path: '/OldGen.txt' }),
        {
          fenceToken: h3.env.core.fences.captureFetchToken(),
          expectedGeneration: oldGen,
        },
      );
      expect(staleGenRes).toMatchObject({
        ok: false,
        skipped: true,
        stoppedReason: 'stale_generation',
        fallbackApplied: false,
      });
      expect((await readDriveTreeMetaFromStore(h3.env.core))?.complete).toBe(true);
    });

    it('invokes DriveReadThroughStoreDeps.onNotePathsRewritten strictly after commit with rewritten Note IDs and write token, isolates errors, and never fires when zero Note rows change or on rollback (#1760)', async () => {
      const h = await setup();

      // Custom driver observing exact commit completion and injecting COMMIT-time rollbacks.
      const events: string[] = [];
      let failNextCommitError: Error | null = null;
      const baseDriver = createNodeSqliteDriver();
      const observedDriver: SqliteDatabaseDriver = {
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
              const errToThrow = failNextCommitError;
              failNextCommitError = null;
              const result = await inner.transaction(async (tx) => {
                const value = await fn(tx);
                if (errToThrow) {
                  events.push('tx:rollback_on_commit');
                  throw errToThrow;
                }
                return value;
              });
              events.push('tx:committed');
              return result;
            },
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const { store: observedCache } = await openCacheDatabase({
        dbPath: `${h.env.tempDir}/note-paths-rewritten.db`,
        driver: observedDriver,
      });
      try {
        const observedCore = createStoreCoreBundle({
          ...h.env.ctx,
          storage: { cache: observedCache, durable: null },
        });
        const observedEnv = { ...h.env, cache: observedCache, core: observedCore };

        const hookCalls: {
          readonly noteIds: readonly string[];
          readonly writeToken: FenceToken;
        }[] = [];
        let shouldThrowInHook = false;

        const driveStore = createDriveReadThroughStore({
          core: observedCore,
          apiClient: h.env.apiClient,
          backgroundApiClient: h.env.backgroundApiClient,
          onNotePathsRewritten: (noteIds, writeToken) => {
            events.push(`hook:${[...noteIds].sort().join(',')}:${writeToken}`);
            hookCalls.push({ noteIds, writeToken });
            if (shouldThrowInHook) {
              throw new Error('simulated note path hook error');
            }
          },
        });

        await runDriveFtsTransaction(observedCore, async (tx) => {
          await upsertDriveBulkAndSearchItemsTx(tx, [
            makeDriveItem({
              id: 'fld_notes_root',
              kind: 'folder',
              name: 'NotesRoot',
              path: '/NotesRoot',
              size_bytes: 0,
            }),
            makeDriveItem({
              id: 'fld_notes_sub',
              parent_id: 'fld_notes_root',
              kind: 'folder',
              name: 'Work',
              path: '/NotesRoot/Work',
              size_bytes: 0,
            }),
            makeDriveItem({
              id: 'drv_spec_pdf',
              parent_id: 'fld_notes_sub',
              name: 'Spec.pdf',
              path: '/NotesRoot/Work/Spec.pdf',
            }),
            makeDriveItem({
              id: 'fld_other',
              kind: 'folder',
              name: 'Other',
              path: '/Other',
              size_bytes: 0,
            }),
            makeDriveItem({
              id: 'fld_assets_only',
              kind: 'folder',
              name: 'Assets',
              path: '/Assets',
              size_bytes: 0,
            }),
            makeDriveItem({
              id: 'drv_asset_img',
              parent_id: 'fld_assets_only',
              name: 'Logo.png',
              path: '/Assets/Logo.png',
            }),
          ]);
          await writeCachedDriveTreeMetaTx(tx, {
            complete: true,
            strategy: 'recursive',
            syncedAt: '2026-04-12T10:00:00.000Z',
            itemCount: 6,
          });
        });

        await seedNoteRow(observedEnv, {
          noteId: 'nt_sub_a',
          title: 'SubA',
          name: 'SubA.md',
          path: '/NotesRoot/Work/SubA.md',
          relPath: 'Work/SubA.md',
          parentId: 'fld_notes_sub',
          noteFolderId: 'fld_notes_root',
        });
        await seedNoteRow(observedEnv, {
          noteId: 'nt_direct_b',
          title: 'DirectB',
          name: 'DirectB.md',
          path: '/NotesRoot/DirectB.md',
          relPath: 'DirectB.md',
          parentId: 'fld_notes_root',
          noteFolderId: 'fld_notes_root',
        });
        await seedNoteRow(observedEnv, {
          noteId: 'nt_unrelated',
          title: 'Unrelated',
          name: 'Unrelated.md',
          path: '/Other/Unrelated.md',
          relPath: 'Unrelated.md',
          parentId: 'fld_other',
          noteFolderId: 'fld_other',
        });
        // Moved-away note with stale path prefix whose `parent_id` points to `fld_other`.
        await seedNoteRow(observedEnv, {
          noteId: 'nt_moved_away',
          title: 'MovedAway',
          name: 'MovedAway.md',
          path: '/NotesRoot/MovedAway.md',
          relPath: 'MovedAway.md',
          parentId: 'fld_other',
          noteFolderId: 'fld_other',
        });

        // 1. Rollback on COMMIT failure (SQLITE_FULL) -> zero hook invocations & paths stay intact.
        events.length = 0;
        failNextCommitError = Object.assign(new Error('SQLITE_FULL: commit failed'), {
          code: 'SQLITE_FULL',
          errcode: 13,
        });
        const rbFullRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_notes_root',
            kind: 'folder',
            name: 'Journal',
            path: '/Journal',
            size_bytes: 0,
          }),
          {
            fenceToken: driveStore.captureFenceToken(),
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(rbFullRes).toMatchObject({
          ok: false,
          skipped: true,
          stoppedReason: 'disk_full',
          pathPrefixRewritten: false,
          rewrittenNotesCount: 0,
        });
        expect(hookCalls).toEqual([]);
        expect((await readNoteRow(observedEnv, 'nt_sub_a'))?.path).toBe('/NotesRoot/Work/SubA.md');
        expect((await readNoteRow(observedEnv, 'nt_direct_b'))?.path).toBe('/NotesRoot/DirectB.md');

        // 2. Rollback on non-disk-full SQLite COMMIT error -> zero hook invocations & paths stay intact.
        events.length = 0;
        failNextCommitError = new Error('SQLITE_BUSY: database is locked');
        const rbBusyRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_notes_root',
            kind: 'folder',
            name: 'Journal',
            path: '/Journal',
            size_bytes: 0,
          }),
          {
            fenceToken: driveStore.captureFenceToken(),
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(rbBusyRes).toMatchObject({
          ok: false,
          skipped: false,
          pathPrefixRewritten: false,
          rewrittenNotesCount: 0,
        });
        expect(hookCalls).toEqual([]);
        expect((await readNoteRow(observedEnv, 'nt_sub_a'))?.path).toBe('/NotesRoot/Work/SubA.md');

        // 3. Successful commit -> hook fires strictly AFTER SQLite commits with exact rewritten Note IDs + writeToken.
        events.length = 0;
        const renameToken = driveStore.captureFenceToken();
        const commitRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_notes_root',
            kind: 'folder',
            name: 'Journal',
            path: '/Journal',
            size_bytes: 0,
          }),
          {
            fenceToken: renameToken,
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(commitRes).toMatchObject({
          ok: true,
          pathPrefixRewritten: true,
          rewrittenNotesCount: 2,
          fallbackApplied: false,
        });
        expect(hookCalls).toHaveLength(1);
        expect([...hookCalls[0]!.noteIds].sort()).toEqual(['nt_direct_b', 'nt_sub_a']);
        expect(hookCalls[0]!.writeToken).toBe(renameToken);
        // Strictly post-commit: `tx:committed` precedes the hook call.
        expect(events).toEqual(['tx:committed', `hook:nt_direct_b,nt_sub_a:${renameToken}`]);
        expect((await readNoteRow(observedEnv, 'nt_sub_a'))?.path).toBe('/Journal/Work/SubA.md');
        expect((await readNoteRow(observedEnv, 'nt_direct_b'))?.path).toBe('/Journal/DirectB.md');
        expect((await readNoteRow(observedEnv, 'nt_moved_away'))?.path).toBe(
          '/NotesRoot/MovedAway.md',
        );

        // 4. Zero Note rows changed:
        //    (a) folder rename containing only non-Note Drive files -> never fires
        const assetsRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_assets_only',
            kind: 'folder',
            name: 'Media',
            path: '/Media',
            size_bytes: 0,
          }),
          {
            fenceToken: driveStore.captureFenceToken(),
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(assetsRes).toMatchObject({
          ok: true,
          pathPrefixRewritten: true,
          rewrittenBulkCount: 1,
          rewrittenNotesCount: 0,
        });
        expect(hookCalls).toHaveLength(1);

        //    (b) same-path folder metadata update -> never fires
        const samePathRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_notes_root',
            kind: 'folder',
            name: 'Journal',
            path: '/Journal',
            starred: true,
            size_bytes: 0,
          }),
          {
            fenceToken: driveStore.captureFenceToken(),
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(samePathRes).toMatchObject({ ok: true, pathPrefixRewritten: false });
        expect(hookCalls).toHaveLength(1);

        //    (c) file replay -> never fires
        const fileRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'drv_spec_pdf',
            parent_id: 'fld_notes_sub',
            name: 'SpecV2.pdf',
            path: '/Journal/Work/SpecV2.pdf',
          }),
          {
            fenceToken: driveStore.captureFenceToken(),
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(fileRes).toMatchObject({ ok: true, pathPrefixRewritten: false });
        expect(hookCalls).toHaveLength(1);

        // 5. Observer error isolation: a throwing `onNotePathsRewritten` never corrupts
        //    the committed rewrite result or triggers fallback clearing `treeMeta.complete`.
        await runDriveFtsTransaction(observedCore, async (tx) => {
          await writeCachedDriveTreeMetaTx(tx, {
            complete: true,
            strategy: 'recursive',
            syncedAt: '2026-04-12T10:00:00.000Z',
            itemCount: 6,
          });
        });
        shouldThrowInHook = true;
        const throwToken = driveStore.captureFenceToken();
        const throwRes = await driveStore.projectReplayedItem(
          makeDriveItem({
            id: 'fld_notes_sub',
            parent_id: 'fld_notes_root',
            kind: 'folder',
            name: 'Projects',
            path: '/Journal/Projects',
            size_bytes: 0,
          }),
          {
            fenceToken: throwToken,
            expectedGeneration: driveStore.captureGeneration(),
          },
        );
        expect(throwRes).toMatchObject({
          ok: true,
          pathPrefixRewritten: true,
          rewrittenNotesCount: 1,
          fallbackApplied: false,
        });
        expect(hookCalls).toHaveLength(2);
        expect(hookCalls[1]).toEqual({ noteIds: ['nt_sub_a'], writeToken: throwToken });
        expect((await readNoteRow(observedEnv, 'nt_sub_a'))?.path).toBe(
          '/Journal/Projects/SubA.md',
        );
        expect((await readDriveTreeMetaFromStore(observedCore))?.complete).toBe(true);
      } finally {
        await observedCache.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Phase 1 Sync Reconciliation Delegate (Full Operation Matrix)
  // ---------------------------------------------------------------------------

  describe('createDriveSyncReconcileDelegate (Phase 1 operation matrix)', () => {
    function createCoordinatorForTest(h: DriveReconcileHarness) {
      const tombstones: (readonly string[])[] = [];
      const liveUpserts: (readonly string[])[] = [];
      const coordinator = createSyncReconcileCoordinator({
        cache: h.env.cache,
        queue: h.env.core.queue,
        fences: h.env.core.fences,
        onDiskFull: (err) => h.env.diskFullErrors.push(err),
        teardownSignal: h.env.teardownAbortController.signal,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          drive: createDriveSyncReconcileDelegate(),
        }),
        onDriveTombstones: (ids) => {
          tombstones.push([...ids]);
        },
        onDriveLiveUpserts: (ids) => {
          liveUpserts.push([...ids]);
        },
      });
      return { coordinator, tombstones, liveUpserts };
    }

    it('reconciles delete on item/drive_item and upsert on trash_item atomically across bulk, FTS5, Notes, recents, folder-listed, snapshots, dual fences, and post-commit hook', async () => {
      const h = await setup();
      const { coordinator, tombstones } = createCoordinatorForTest(h);

      const delFolder = makeDriveItem({
        id: 'fld_del',
        kind: 'folder',
        name: '100%_Work',
        path: '/100%_Work',
        size_bytes: 0,
      });
      const delChild = makeDriveItem({
        id: 'drv_del_child',
        parent_id: 'fld_del',
        name: 'Plan.pdf',
        path: '/100%_Work/Plan.pdf',
        starred: true,
      });
      const delNoteItem = makeDriveItem({
        id: 'nt_del_nested',
        parent_id: 'fld_del',
        name: 'Notes.md',
        path: '/100%_Work/Notes.md',
      });
      const likeSib = makeDriveItem({
        id: 'drv_like_safe',
        parent_id: 'fld_safe',
        name: 'Safe.pdf',
        path: '/100XXWork/Safe.pdf',
        starred: true,
      });
      const trashedFolder = makeDriveItem({
        id: 'fld_trashed',
        kind: 'folder',
        name: 'OldBox',
        path: '/OldBox',
        size_bytes: 0,
      });
      const trashedChild = makeDriveItem({
        id: 'drv_trashed_child',
        parent_id: 'fld_trashed',
        name: 'Invoice.pdf',
        path: '/OldBox/Invoice.pdf',
      });
      // Multi-level parent_id BFS with NO path on folder or children:
      const noPathRoot = makeDriveItem({
        id: 'fld_nopath',
        kind: 'folder',
        name: 'NoPath',
        path: '',
        size_bytes: 0,
      });
      const noPathSub = makeDriveItem({
        id: 'fld_nopath_sub',
        parent_id: 'fld_nopath',
        kind: 'folder',
        name: 'Sub',
        path: '',
        size_bytes: 0,
      });
      const noPathLeaf = makeDriveItem({
        id: 'drv_nopath_leaf',
        parent_id: 'fld_nopath_sub',
        name: 'Leaf.txt',
        path: '',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          delFolder,
          delChild,
          delNoteItem,
          likeSib,
          trashedFolder,
          trashedChild,
          noPathRoot,
          noPathSub,
          noPathLeaf,
        ]);
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [delChild, trashedChild, likeSib],
          hasMore: false,
        });
        await writeCachedDriveViewSnapshotTx(tx, 'starred', false, {
          items: [delChild, likeSib],
          hasMore: false,
        });
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_del_nested',
        title: 'Notes',
        name: 'Notes.md',
        path: '/100%_Work/Notes.md',
        parentId: 'fld_del',
      });
      await seedRecentOpened(h.env, [
        { pillar: 'drive', itemId: 'drv_del_child', title: 'Plan' },
        { pillar: 'notes', itemId: 'nt_del_nested', title: 'Notes' },
        { pillar: 'drive', itemId: 'drv_trashed_child', title: 'Invoice' },
        { pillar: 'drive', itemId: 'drv_like_safe', title: 'Safe' },
      ]);
      await h.ops.markFolderListed('fld_del');
      await h.ops.markFolderListed('fld_trashed');

      const preToken = h.env.core.fences.captureFetchToken();

      const changes: StoreSyncChange[] = [
        { pillar: 'drive', resource_type: 'item', op: 'delete', resource_id: 'fld_del' },
        { pillar: 'drive', resource_type: 'trash_item', op: 'upsert', resource_id: 'fld_trashed' },
        { pillar: 'drive', resource_type: 'drive_item', op: 'delete', resource_id: 'fld_nopath' },
      ];

      const res = await coordinator.reconcileSyncChanges(changes);
      expect(res.ok).toBe(true);
      expect(res.notesEvicted).toBe(1);
      expect(res.recentItemsRemoved).toBe(3);

      // Deleted/trashed items + descendants gone from bulk, FTS5, Notes, recents, folder-listed, and snapshots.
      for (const goneId of [
        'fld_del',
        'drv_del_child',
        'nt_del_nested',
        'fld_trashed',
        'drv_trashed_child',
        'fld_nopath',
        'fld_nopath_sub',
        'drv_nopath_leaf',
      ]) {
        expect(await readBulkRow(h.env, goneId)).toBeNull();
        expect(await readSearchRow(h.env, goneId)).toBeNull();
        expect(h.env.core.fences.isIdFenced('drive', goneId, preToken)).toBe(true);
        expect(h.env.core.fences.isIdFenced('notes', goneId, preToken)).toBe(true);
      }
      expect(await readNoteRow(h.env, 'nt_del_nested')).toBeNull();
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_del')).toBe(false);
      expect(await isDriveFolderListedFromStore(h.env.core, 'fld_trashed')).toBe(false);
      expect(await readRecentIds(h.env, 'drive')).toEqual(['drv_like_safe']);
      expect(await readRecentIds(h.env, 'notes')).toEqual([]);

      // LIKE-escaped sibling survives everywhere.
      expect(await readBulkRow(h.env, 'drv_like_safe')).not.toBeNull();
      expect(await readSearchRow(h.env, 'drv_like_safe')).not.toBeNull();
      expect(h.env.core.fences.isIdFenced('drive', 'drv_like_safe', preToken)).toBe(false);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'recent', false))?.items.map((i) => i.id),
      ).toEqual(['drv_like_safe']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'starred', false))?.items.map((i) => i.id),
      ).toEqual(['drv_like_safe']);

      // Tombstone hook notified post-commit with deleted roots + descendants (never LIKE sibling).
      const notifiedAll = new Set(tombstones.flat());
      expect(notifiedAll.has('fld_del')).toBe(true);
      expect(notifiedAll.has('drv_del_child')).toBe(true);
      expect(notifiedAll.has('nt_del_nested')).toBe(true);
      expect(notifiedAll.has('fld_trashed')).toBe(true);
      expect(notifiedAll.has('drv_trashed_child')).toBe(true);
      expect(notifiedAll.has('drv_nopath_leaf')).toBe(true);
      expect(notifiedAll.has('drv_like_safe')).toBe(false);
    });

    it('handles move upserts (parent_id mismatch), same-parent etag mismatch, folder-tree-dirty, live-upsert hook, and storage/trash_item-delete no-ops', async () => {
      const h = await setup();
      const { coordinator, tombstones, liveUpserts } = createCoordinatorForTest(h);

      const movedFile = makeDriveItem({
        id: 'drv_file_move',
        parent_id: 'fld_a',
        name: 'MoveMe.md',
        path: '/A/MoveMe.md',
        write_etag: '"fm-1"',
      });
      const movedFolder = makeDriveItem({
        id: 'fld_move',
        parent_id: 'fld_a',
        kind: 'folder',
        name: 'SubMove',
        path: '/A/SubMove',
        size_bytes: 0,
      });
      const editedFile = makeDriveItem({
        id: 'drv_file_edit',
        parent_id: 'fld_a',
        name: 'EditMe.txt',
        path: '/A/EditMe.txt',
        write_etag: '"fe-1"',
      });
      const unchangedFile = makeDriveItem({
        id: 'drv_file_same',
        parent_id: 'fld_a',
        name: 'Same.txt',
        path: '/A/Same.txt',
        write_etag: '"fs-1"',
      });
      const renamedFolder = makeDriveItem({
        id: 'fld_rename',
        parent_id: 'fld_a',
        kind: 'folder',
        name: 'BeforeRename',
        path: '/A/BeforeRename',
        size_bytes: 0,
        write_etag: '"fr-1"',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          movedFile,
          movedFolder,
          editedFile,
          unchangedFile,
          renamedFolder,
        ]);
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [movedFile, editedFile],
          hasMore: false,
        });
      });
      await seedNoteRow(h.env, {
        noteId: 'drv_file_move',
        title: 'MoveMe',
        name: 'MoveMe.md',
        path: '/A/MoveMe.md',
        parentId: 'fld_a',
      });
      await seedNoteRow(h.env, {
        noteId: 'drv_file_edit',
        title: 'EditMe',
        name: 'EditMe.txt',
        path: '/A/EditMe.txt',
        parentId: 'fld_a',
      });
      await seedRecentOpened(h.env, [
        { pillar: 'drive', itemId: 'drv_file_move', title: 'MoveMe' },
        { pillar: 'notes', itemId: 'drv_file_move', title: 'MoveMe' },
        { pillar: 'drive', itemId: 'drv_file_edit', title: 'EditMe' },
      ]);

      // 1. File move + file edit + unchanged file + storage/trash_item-delete no-ops:
      //    must NOT set `folder-tree-dirty` because no folder changed!
      const res1 = await coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_file_move',
          parent_id: 'fld_b',
          etag: '"fm-1"',
        },
        {
          pillar: 'drive',
          resource_type: 'drive_item',
          op: 'upsert',
          resource_id: 'drv_file_edit',
          parent_id: 'fld_a',
          etag: '"fe-2"',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_file_same',
          parent_id: 'fld_a',
          etag: '"fs-1"',
        },
        { pillar: 'drive', resource_type: 'storage', op: 'upsert', resource_id: 'quota_1' },
        {
          pillar: 'drive',
          resource_type: 'trash_item',
          op: 'delete',
          resource_id: 'drv_file_same',
        },
      ]);
      expect(res1.ok).toBe(true);
      expect(await isDriveFolderTreeDirty(h.env.cache)).toBe(false);

      // Moved file: bulk `parent_id` & `item_json.parent_id` updated, `path` preserved; FTS5 & Notes evicted; recents & snapshots untouched.
      const movedBulk = await readBulkRow(h.env, 'drv_file_move');
      expect(movedBulk?.parent_id).toBe('fld_b');
      expect(movedBulk?.path).toBe('/A/MoveMe.md');
      expect((JSON.parse(movedBulk!.item_json) as DriveItem).parent_id).toBe('fld_b');
      expect((JSON.parse(movedBulk!.item_json) as DriveItem).path).toBe('/A/MoveMe.md');
      expect(await readSearchRow(h.env, 'drv_file_move')).toBeNull();
      expect(await readNoteRow(h.env, 'drv_file_move')).toBeNull();
      expect(await readRecentIds(h.env, 'drive')).toEqual(['drv_file_edit', 'drv_file_move']);
      expect(await readRecentIds(h.env, 'notes')).toEqual(['drv_file_move']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'recent', false))?.items.map((i) => i.id),
      ).toEqual(['drv_file_move', 'drv_file_edit']);

      // Same-parent ETag mismatch on file: bulk preserved, FTS5 evicted, Notes preserved.
      expect(await readBulkRow(h.env, 'drv_file_edit')).not.toBeNull();
      expect(await readSearchRow(h.env, 'drv_file_edit')).toBeNull();
      expect(await readNoteRow(h.env, 'drv_file_edit')).not.toBeNull();

      // Same-parent matching ETag & `trash_item` `delete` no-op: completely preserved.
      expect(await readBulkRow(h.env, 'drv_file_same')).not.toBeNull();
      expect(await readSearchRow(h.env, 'drv_file_same')).not.toBeNull();
      expect(tombstones).toHaveLength(0);
      expect(liveUpserts.flat()).toEqual(['drv_file_move', 'drv_file_edit', 'drv_file_same']);

      // 2. Folder move to Workspace root (`parent_id` omitted) updates `parent_id = ''`, removes `item_json.parent_id`,
      //    preserves `path`, and sets `drive:cached:folder-tree-dirty`.
      await coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'fld_move',
          etag: '"fm-2"',
        },
      ]);
      const movedFolderBulk = await readBulkRow(h.env, 'fld_move');
      expect(movedFolderBulk?.parent_id).toBe('');
      expect(movedFolderBulk?.path).toBe('/A/SubMove');
      expect((JSON.parse(movedFolderBulk!.item_json) as DriveItem).parent_id).toBeUndefined();
      expect(await isDriveFolderTreeDirty(h.env.cache)).toBe(true);

      // 3. Same-parent ETag mismatch on cached folder ALSO sets `drive:cached:folder-tree-dirty` while preserving bulk row.
      const h2 = await setup();
      const c2 = createCoordinatorForTest(h2);
      await runDriveFtsTransaction(h2.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [renamedFolder]);
      });
      await c2.coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'fld_rename',
          parent_id: 'fld_a',
          etag: '"fr-2"',
        },
      ]);
      expect((await readBulkRow(h2.env, 'fld_rename'))?.path).toBe('/A/BeforeRename');
      expect(await readSearchRow(h2.env, 'fld_rename')).toBeNull();
      expect(await isDriveFolderTreeDirty(h2.env.cache)).toBe(true);
      expect(c2.liveUpserts.flat()).toEqual(['fld_rename']);
    });

    it('same-batch move-then-old-parent-delete protects live moved files, Notes, subfolders, grandchildren, and root moves from eviction and fencing', async () => {
      const h = await setup();
      const { coordinator, tombstones, liveUpserts } = createCoordinatorForTest(h);

      const fldOld = makeDriveItem({
        id: 'fld_old',
        kind: 'folder',
        name: 'OldParent',
        path: '/OldParent',
        size_bytes: 0,
      });
      const fldDest = makeDriveItem({
        id: 'fld_dest',
        kind: 'folder',
        name: 'Destination',
        path: '/Destination',
        size_bytes: 0,
      });
      const movedFile = makeDriveItem({
        id: 'drv_moved_file',
        parent_id: 'fld_old',
        name: 'MovedFile.pdf',
        path: '/OldParent/MovedFile.pdf',
        starred: true,
      });
      const movedToRootFile = makeDriveItem({
        id: 'drv_moved_root',
        parent_id: 'fld_old',
        name: 'PromotedToRoot.pdf',
        path: '/OldParent/PromotedToRoot.pdf',
      });
      const movedSub = makeDriveItem({
        id: 'fld_moved_sub',
        parent_id: 'fld_old',
        kind: 'folder',
        name: 'SavedSub',
        path: '/OldParent/SavedSub',
        size_bytes: 0,
      });
      const subGrandchild = makeDriveItem({
        id: 'drv_sub_grandchild',
        parent_id: 'fld_moved_sub',
        name: 'Grandchild.txt',
        path: '/OldParent/SavedSub/Grandchild.txt',
        starred: true,
      });
      const subGrandchildNote = makeDriveItem({
        id: 'nt_sub_grandchild',
        parent_id: 'fld_moved_sub',
        name: 'SubNote.md',
        path: '/OldParent/SavedSub/SubNote.md',
      });
      const doomedFile = makeDriveItem({
        id: 'drv_doomed',
        parent_id: 'fld_old',
        name: 'Doomed.txt',
        path: '/OldParent/Doomed.txt',
        starred: true,
      });
      const doomedNote = makeDriveItem({
        id: 'nt_doomed',
        parent_id: 'fld_old',
        name: 'DoomedNote.md',
        path: '/OldParent/DoomedNote.md',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          fldOld,
          fldDest,
          movedFile,
          movedToRootFile,
          movedSub,
          subGrandchild,
          subGrandchildNote,
          doomedFile,
          doomedNote,
        ]);
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [movedFile, subGrandchild, doomedFile],
          hasMore: false,
        });
        await writeCachedDriveViewSnapshotTx(tx, 'starred', false, {
          items: [movedFile, subGrandchild, doomedFile],
          hasMore: false,
        });
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_sub_grandchild',
        title: 'SubNote',
        name: 'SubNote.md',
        path: '/OldParent/SavedSub/SubNote.md',
        parentId: 'fld_moved_sub',
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_doomed',
        title: 'DoomedNote',
        name: 'DoomedNote.md',
        path: '/OldParent/DoomedNote.md',
        parentId: 'fld_old',
      });
      await seedRecentOpened(h.env, [
        { pillar: 'drive', itemId: 'drv_moved_file', title: 'MovedFile' },
        { pillar: 'drive', itemId: 'drv_moved_root', title: 'PromotedToRoot' },
        { pillar: 'drive', itemId: 'drv_sub_grandchild', title: 'Grandchild' },
        { pillar: 'notes', itemId: 'nt_sub_grandchild', title: 'SubNote' },
        { pillar: 'drive', itemId: 'drv_doomed', title: 'Doomed' },
        { pillar: 'notes', itemId: 'nt_doomed', title: 'DoomedNote' },
      ]);

      const preToken = h.env.core.fences.captureFetchToken();

      const res = await coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_moved_file',
          parent_id: 'fld_dest',
          etag: '"m2"',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_moved_root',
          etag: '"r2"',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'fld_moved_sub',
          parent_id: 'fld_dest',
          etag: '"s2"',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'delete',
          resource_id: 'fld_old',
        },
      ]);
      expect(res.ok).toBe(true);

      // Every live moved item AND moved folder's descendants survive in bulk, recents, snapshots, and are NEVER fenced!
      for (const survivorId of [
        'drv_moved_file',
        'drv_moved_root',
        'fld_moved_sub',
        'drv_sub_grandchild',
        'nt_sub_grandchild',
      ]) {
        expect(await readBulkRow(h.env, survivorId)).not.toBeNull();
        expect(h.env.core.fences.isIdFenced('drive', survivorId, preToken)).toBe(false);
        expect(h.env.core.fences.isIdFenced('notes', survivorId, preToken)).toBe(false);
      }
      expect(await readNoteRow(h.env, 'nt_sub_grandchild')).not.toBeNull();
      expect(await readSearchRow(h.env, 'drv_sub_grandchild')).not.toBeNull();
      expect(await readRecentIds(h.env, 'drive')).toEqual([
        'drv_moved_file',
        'drv_moved_root',
        'drv_sub_grandchild',
      ]);
      expect(await readRecentIds(h.env, 'notes')).toEqual(['nt_sub_grandchild']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'recent', false))?.items.map((i) => i.id),
      ).toEqual(['drv_moved_file', 'drv_sub_grandchild']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'starred', false))?.items.map((i) => i.id),
      ).toEqual(['drv_moved_file', 'drv_sub_grandchild']);

      // Stay-behind doomed items ARE evicted and fenced.
      for (const doomedId of ['fld_old', 'drv_doomed', 'nt_doomed']) {
        expect(await readBulkRow(h.env, doomedId)).toBeNull();
        expect(await readSearchRow(h.env, doomedId)).toBeNull();
        expect(h.env.core.fences.isIdFenced('drive', doomedId, preToken)).toBe(true);
        expect(h.env.core.fences.isIdFenced('notes', doomedId, preToken)).toBe(true);
      }
      expect(await readNoteRow(h.env, 'nt_doomed')).toBeNull();

      // Hooks reported ONLY doomed IDs as tombstones and moved IDs as live upserts.
      const tombstoneSet = new Set(tombstones.flat());
      expect(tombstoneSet).toEqual(new Set(['fld_old', 'drv_doomed', 'nt_doomed']));
      expect(new Set(liveUpserts.flat())).toEqual(
        new Set(['drv_moved_file', 'drv_moved_root', 'fld_moved_sub']),
      );
    });

    it('separate-batch move-then-old-parent-delete protects live moved files, folders, grandchildren, and Notes across batches', async () => {
      const h = await setup();
      const { coordinator, tombstones } = createCoordinatorForTest(h);

      const fldOld = makeDriveItem({
        id: 'fld_old_sep',
        kind: 'folder',
        name: 'OldSep',
        path: '/OldSep',
        size_bytes: 0,
      });
      const fldDest = makeDriveItem({
        id: 'fld_dest_sep',
        kind: 'folder',
        name: 'DestSep',
        path: '/DestSep',
        size_bytes: 0,
      });
      const movedFile = makeDriveItem({
        id: 'drv_sep_file',
        parent_id: 'fld_old_sep',
        name: 'SepFile.pdf',
        path: '/OldSep/SepFile.pdf',
      });
      const movedSub = makeDriveItem({
        id: 'fld_sep_sub',
        parent_id: 'fld_old_sep',
        kind: 'folder',
        name: 'SepSub',
        path: '/OldSep/SepSub',
        size_bytes: 0,
      });
      const subChild = makeDriveItem({
        id: 'drv_sep_grandchild',
        parent_id: 'fld_sep_sub',
        name: 'SepGrandchild.pdf',
        path: '/OldSep/SepSub/SepGrandchild.pdf',
      });
      const doomedChild = makeDriveItem({
        id: 'drv_sep_doomed',
        parent_id: 'fld_old_sep',
        name: 'SepDoomed.pdf',
        path: '/OldSep/SepDoomed.pdf',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          fldOld,
          fldDest,
          movedFile,
          movedSub,
          subChild,
          doomedChild,
        ]);
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [movedFile, subChild, doomedChild],
          hasMore: false,
        });
      });
      await seedNoteRow(h.env, {
        noteId: 'nt_sep_grandchild',
        title: 'SepNote',
        name: 'SepNote.md',
        path: '/OldSep/SepSub/SepNote.md',
        parentId: 'fld_sep_sub',
      });
      await seedRecentOpened(h.env, [
        { pillar: 'drive', itemId: 'drv_sep_file', title: 'SepFile' },
        { pillar: 'drive', itemId: 'drv_sep_grandchild', title: 'SepGrandchild' },
        { pillar: 'notes', itemId: 'nt_sep_grandchild', title: 'SepNote' },
        { pillar: 'drive', itemId: 'drv_sep_doomed', title: 'SepDoomed' },
      ]);

      // Batch 1: move file and subfolder out of `fld_old_sep` (notice stale paths remain `/OldSep/...`).
      const batch1 = await coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_sep_file',
          parent_id: 'fld_dest_sep',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'fld_sep_sub',
          parent_id: 'fld_dest_sep',
        },
      ]);
      expect(batch1.ok).toBe(true);
      expect((await readBulkRow(h.env, 'drv_sep_file'))?.path).toBe('/OldSep/SepFile.pdf');
      expect((await readBulkRow(h.env, 'fld_sep_sub'))?.path).toBe('/OldSep/SepSub');

      // Batch 2: trash `fld_old_sep` in a separate sync batch!
      const preBatch2Token = h.env.core.fences.captureFetchToken();
      const batch2 = await coordinator.reconcileSyncChanges([
        {
          pillar: 'drive',
          resource_type: 'trash_item',
          op: 'upsert',
          resource_id: 'fld_old_sep',
        },
      ]);
      expect(batch2.ok).toBe(true);

      // Moved file, moved subfolder, grandchild file, and grandchild Note all survive & are NOT fenced!
      for (const id of ['drv_sep_file', 'fld_sep_sub', 'drv_sep_grandchild']) {
        expect(await readBulkRow(h.env, id)).not.toBeNull();
        expect(h.env.core.fences.isIdFenced('drive', id, preBatch2Token)).toBe(false);
        expect(h.env.core.fences.isIdFenced('notes', id, preBatch2Token)).toBe(false);
      }
      expect(await readSearchRow(h.env, 'drv_sep_grandchild')).not.toBeNull();
      expect(await readNoteRow(h.env, 'nt_sep_grandchild')).not.toBeNull();
      expect(h.env.core.fences.isIdFenced('notes', 'nt_sep_grandchild', preBatch2Token)).toBe(
        false,
      );
      expect(await readRecentIds(h.env, 'drive')).toEqual(['drv_sep_file', 'drv_sep_grandchild']);
      expect(await readRecentIds(h.env, 'notes')).toEqual(['nt_sep_grandchild']);
      expect(
        (await readCachedDriveViewSnapshot(h.env.cache, 'recent', false))?.items.map((i) => i.id),
      ).toEqual(['drv_sep_file', 'drv_sep_grandchild']);

      // Old parent and stay-behind child ARE evicted, fenced, and reported to tombstone hook.
      expect(await readBulkRow(h.env, 'fld_old_sep')).toBeNull();
      expect(await readBulkRow(h.env, 'drv_sep_doomed')).toBeNull();
      expect(h.env.core.fences.isIdFenced('drive', 'drv_sep_doomed', preBatch2Token)).toBe(true);
      expect(new Set(tombstones.flat())).toEqual(new Set(['fld_old_sep', 'drv_sep_doomed']));
    });

    it('never notifies tombstone or live-upsert hooks when a Phase 1 chunk rolls back', async () => {
      const h = await setup();
      const { coordinator, tombstones, liveUpserts } = createCoordinatorForTest(h);

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveSearchItemsTx(tx, [
          makeDriveItem({ id: 'drv_rb_1', name: 'RB1.txt', path: '/RB1.txt' }),
          makeDriveItem({ id: 'drv_rb_2', name: 'RB2.txt', path: '/RB2.txt' }),
        ]);
      });

      h.env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full during chunk'));
      const res = await coordinator.reconcileSyncChanges([
        { pillar: 'drive', resource_type: 'item', op: 'delete', resource_id: 'drv_rb_1' },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_rb_2',
          etag: '"e2"',
        },
      ]);
      expect(res.ok).toBe(false);
      expect(res.stoppedReason).toBe('disk_full');
      expect(tombstones).toHaveLength(0);
      expect(liveUpserts).toHaveLength(0);
      expect(await readSearchRow(h.env, 'drv_rb_1')).not.toBeNull();
    });

    it('respects hasLaterLiveUpsert on same-batch delete-then-restore and preserves trash_item upsert eviction when followed by trash_item delete', async () => {
      const h = await setup();
      const { coordinator, tombstones, liveUpserts } = createCoordinatorForTest(h);

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          makeDriveItem({
            id: 'drv_restored',
            name: 'Restored.md',
            path: '/Restored.md',
          }),
          makeDriveItem({
            id: 'fld_purge_trash',
            kind: 'folder',
            name: 'PurgedTrash',
            path: '/PurgedTrash',
            size_bytes: 0,
          }),
          makeDriveItem({
            id: 'drv_purged_child',
            parent_id: 'fld_purge_trash',
            name: 'PurgedChild.pdf',
            path: '/PurgedTrash/PurgedChild.pdf',
          }),
        ]);
      });

      const preToken = h.env.core.fences.captureFetchToken();
      const res = await coordinator.reconcileSyncChanges([
        { pillar: 'drive', resource_type: 'item', op: 'delete', resource_id: 'drv_restored' },
        {
          pillar: 'drive',
          resource_type: 'item',
          op: 'upsert',
          resource_id: 'drv_restored',
          etag: '"r2"',
        },
        {
          pillar: 'drive',
          resource_type: 'trash_item',
          op: 'upsert',
          resource_id: 'fld_purge_trash',
        },
        {
          pillar: 'drive',
          resource_type: 'trash_item',
          op: 'delete',
          resource_id: 'fld_purge_trash',
        },
      ]);
      expect(res.ok).toBe(true);

      // Restored item was NOT fenced and WAS notified as live upsert (not tombstone).
      expect(h.env.core.fences.isIdFenced('drive', 'drv_restored', preToken)).toBe(false);
      expect(h.env.core.fences.isIdFenced('notes', 'drv_restored', preToken)).toBe(false);
      expect(liveUpserts.flat()).toContain('drv_restored');
      expect(tombstones.flat()).not.toContain('drv_restored');

      // Trashed-then-purged folder and child WERE evicted, fenced, and notified.
      expect(await readBulkRow(h.env, 'fld_purge_trash')).toBeNull();
      expect(await readBulkRow(h.env, 'drv_purged_child')).toBeNull();
      expect(h.env.core.fences.isIdFenced('drive', 'drv_purged_child', preToken)).toBe(true);
      expect(tombstones.flat()).toEqual(
        expect.arrayContaining(['fld_purge_trash', 'drv_purged_child']),
      );
    });
  });
});
