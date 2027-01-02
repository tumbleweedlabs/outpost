import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, getQuerySeq, recordQuerySeqValue } from '@outpost/api-client';
import { QueryClient, hashKey } from '@tanstack/react-query';

import { createStoreCoreBundle, createSyncReconcileCoordinator } from '../stores/core';
import { createStrictSyncReconcileStoreDelegates } from '../stores/core/test-harness';
import { createDriveReadThroughStore } from '../stores/drive';
import { createMailReadThroughStore } from '../stores/mail';
import { createNotesReadThroughStore } from '../stores/notes';
import {
  CACHE_SCHEMA_VERSION,
  DEFAULT_FTS_WRITE_CHUNK_SIZE,
  openCacheDatabase,
  serializeCacheFtsWrite,
  type CacheStore,
} from './cache-db';
import { createDiskFullGuard } from './disk-full';
import { createNodeSqliteDriver, createNodeStorageFilesystem } from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';
import {
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  persistQueryToCache,
} from './query-persistence';
import { openMobileStorage } from './storage';
import type { SqliteDatabase, SqliteDatabaseDriver } from './types';

function createCacheDbTestStores(cache: CacheStore) {
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
  });
  const teardowns: (() => void | Promise<void>)[] = [];
  const core = createStoreCoreBundle({
    storage: { cache, durable: null },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    registerSessionTeardown: (fn) => {
      teardowns.push(fn);
      return () => {
        const idx = teardowns.indexOf(fn);
        if (idx >= 0) {
          teardowns.splice(idx, 1);
        }
      };
    },
  });
  const notesStore = createNotesReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  const mailStore = createMailReadThroughStore({
    core,
    userId: 'usr_cache_db_test',
    apiClient,
    backgroundApiClient: apiClient,
  });
  const driveStore = createDriveReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  const coordinator = createSyncReconcileCoordinator({
    cache: core.cache,
    queue: core.queue,
    fences: core.fences,
    storeDelegates: createStrictSyncReconcileStoreDelegates({
      mail: mailStore.reconcileSyncChanges,
      drive: driveStore.reconcileSyncChanges,
      notes: notesStore.reconcileSyncChanges,
    }),
  });
  return {
    core,
    notesStore,
    mailStore,
    driveStore,
    coordinator,
    dispose: async () => {
      try {
        for (const fn of [...teardowns]) {
          await Promise.resolve(fn());
        }
      } finally {
        await core.queue.drain();
      }
    },
  };
}

describe('Cache SQLite database and TanStack Query persistence (ADR-0036)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-cache-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists query snapshots, sync cursor, and cached values across restarts', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const first = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(first.rebuilt).toBe(false);
    expect(first.store.schemaVersion).toBe(CACHE_SCHEMA_VERSION);

    try {
      await first.store.setSyncCursor(42n, '2026-12-18T10:00:00.000Z');
      await first.store.setValue('appearance', { palette: 'forest', mode: 'dark' });
      await first.store.saveQuerySnapshot({
        queryHash: hashKey(['me', 'profile']),
        queryKey: ['me', 'profile'],
        data: { id: 'usr_1', email: 'maya@example.test' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: '"v1"',
        latestSeq: '42',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await first.store.close();
    }

    const reopened = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(reopened.rebuilt).toBe(false);
    try {
      expect(await reopened.store.getSyncCursor()).toEqual({
        lastSeq: '42',
        updatedAt: '2026-12-18T10:00:00.000Z',
      });
      expect(await reopened.store.getValue('appearance')).toEqual({
        palette: 'forest',
        mode: 'dark',
      });
      const snapshot = await reopened.store.getQuerySnapshot(hashKey(['me', 'profile']));
      expect(snapshot).toEqual({
        queryHash: hashKey(['me', 'profile']),
        queryKey: ['me', 'profile'],
        data: { id: 'usr_1', email: 'maya@example.test' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: '"v1"',
        latestSeq: '42',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await reopened.store.close();
    }
  });

  it('rebuilds ONLY the cache DB when cache schema version changes and leaves sibling durable DB untouched', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const durablePath = path.join(tempDir, 'durable.db');

    // Create a sibling durable DB with sentinel data to prove it is never touched.
    const durableRaw = await driver.open(durablePath);
    try {
      await durableRaw.exec(
        'PRAGMA journal_mode = WAL; CREATE TABLE sentinel (id TEXT PRIMARY KEY);',
      );
      await durableRaw.run('INSERT INTO sentinel (id) VALUES (?)', ['must-survive']);
    } finally {
      await durableRaw.close();
    }

    const v1 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 1,
    });
    try {
      await v1.store.setSyncCursor('101');
      await v1.store.saveQuerySnapshot({
        queryHash: hashKey(['me', 'preferences']),
        queryKey: ['me', 'preferences'],
        data: { palette: 'ocean' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: null,
        latestSeq: '101',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await v1.store.close();
    }

    const v2 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 2,
    });
    expect(v2.rebuilt).toBe(true);
    expect(v2.previousSchemaVersion).toBe(1);
    expect(v2.store.schemaVersion).toBe(2);
    try {
      expect(await v2.store.getSyncCursor()).toBeNull();
      expect(await v2.store.listQuerySnapshots()).toEqual([]);

      // Fresh writes succeed on the rebuilt v2 cache DB.
      await v2.store.setSyncCursor('205');
      expect((await v2.store.getSyncCursor())?.lastSeq).toBe('205');
    } finally {
      await v2.store.close();
    }

    // Rebuilding from v2 -> v3 -> v4 -> v5 -> v6 (CACHE_SCHEMA_VERSION) clears cache cleanly while preserving durable DB.
    const v3 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 3,
    });
    expect(v3.rebuilt).toBe(true);
    expect(v3.previousSchemaVersion).toBe(2);
    expect(v3.store.schemaVersion).toBe(3);
    try {
      expect(await v3.store.getSyncCursor()).toBeNull();
      expect(await v3.store.listQuerySnapshots()).toEqual([]);
      await v3.store.setSyncCursor('305');
      expect((await v3.store.getSyncCursor())?.lastSeq).toBe('305');
    } finally {
      await v3.store.close();
    }

    const v4 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 4,
    });
    expect(v4.rebuilt).toBe(true);
    expect(v4.previousSchemaVersion).toBe(3);
    expect(v4.store.schemaVersion).toBe(4);
    try {
      expect(await v4.store.getSyncCursor()).toBeNull();
      expect(await v4.store.listQuerySnapshots()).toEqual([]);
      await v4.store.setSyncCursor('405');
      expect((await v4.store.getSyncCursor())?.lastSeq).toBe('405');
    } finally {
      await v4.store.close();
    }

    const v5 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 5,
    });
    expect(v5.rebuilt).toBe(true);
    expect(v5.previousSchemaVersion).toBe(4);
    expect(v5.store.schemaVersion).toBe(5);
    try {
      expect(await v5.store.getSyncCursor()).toBeNull();
      expect(await v5.store.listQuerySnapshots()).toEqual([]);
      await v5.store.setSyncCursor('505');
      expect((await v5.store.getSyncCursor())?.lastSeq).toBe('505');
    } finally {
      await v5.store.close();
    }

    const v6 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
    });
    expect(v6.rebuilt).toBe(true);
    expect(v6.previousSchemaVersion).toBe(5);
    expect(v6.store.schemaVersion).toBe(6);
    try {
      expect(await v6.store.getSyncCursor()).toBeNull();
      expect(await v6.store.listQuerySnapshots()).toEqual([]);
      await v6.store.setSyncCursor('605');
      expect((await v6.store.getSyncCursor())?.lastSeq).toBe('605');
    } finally {
      await v6.store.close();
    }

    // Sibling durable DB is completely intact.
    const durableCheck = await driver.open(durablePath);
    try {
      const row = await durableCheck.getFirst<{ id: string }>('SELECT id FROM sentinel');
      expect(row).toEqual({ id: 'must-survive' });
    } finally {
      await durableCheck.close();
    }
  });

  it('rebuilds cleanly on explicit rebuild() and on corrupt cache file bytes', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const opened = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      await opened.store.setSyncCursor('88');
      await opened.store.rebuild();
      expect(await opened.store.getSyncCursor()).toBeNull();

      await opened.store.setSyncCursor('89');
      expect((await opened.store.getSyncCursor())?.lastSeq).toBe('89');
    } finally {
      await opened.store.close();
    }

    // Overwrite cache.db with non-SQLite garbage and verify self-healing rebuild.
    await writeFile(cachePath, 'this is not a valid sqlite database file');
    const recovered = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(recovered.rebuilt).toBe(true);
    try {
      expect(await recovered.store.getSyncCursor()).toBeNull();
      await recovered.store.setSyncCursor('90');
      expect((await recovered.store.getSyncCursor())?.lastSeq).toBe('90');
    } finally {
      await recovered.store.close();
    }
  });

  it('persists TanStack Query cache snapshots and hydrates a fresh QueryClient immediately before network fetch', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      const client1 = new QueryClient();
      const persistence = attachQueryCachePersistence(client1, store);

      const profileKey = ['me', 'profile'] as const;
      const prefsKey = ['me', 'preferences'] as const;

      recordQuerySeqValue(client1, profileKey, 17n);
      client1.setQueryData(
        profileKey,
        { id: 'usr_maya', display_name: 'Maya Lin' },
        { updatedAt: 1_766_060_000_000 },
      );
      await persistQueryToCache(client1, store, profileKey, { etag: '"etag-profile"' });

      recordQuerySeqValue(client1, prefsKey, 18n);
      client1.setQueryData(
        prefsKey,
        { palette: 'terracotta', mode: 'system' },
        { updatedAt: 1_766_060_001_000 },
      );

      await persistence.flush();
      await persistence.dispose();
      client1.clear();

      // Simulate cold startup with a brand-new QueryClient and no network calls.
      const client2 = new QueryClient();
      const hydrated = await hydrateQueryClientFromCache(client2, store);
      expect(hydrated).toEqual({ hydratedCount: 2, skippedCount: 0 });

      expect(client2.getQueryData(profileKey)).toEqual({
        id: 'usr_maya',
        display_name: 'Maya Lin',
      });
      expect(client2.getQueryState(profileKey)?.dataUpdatedAt).toBe(1_766_060_000_000);
      expect(getQuerySeq(client2, hashKey(profileKey))).toBe(17n);

      expect(client2.getQueryData(prefsKey)).toEqual({
        palette: 'terracotta',
        mode: 'system',
      });
      expect(getQuerySeq(client2, hashKey(prefsKey))).toBe(18n);
      client2.clear();
    } finally {
      await store.close();
    }
  });

  it('round-trips Map and Set query snapshots across cold restart', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'map-set-cache.db');

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      const client1 = new QueryClient();
      const persistence = attachQueryCachePersistence(client1, store, {
        shouldPersistQuery: () => true,
      });

      const customMapKey = ['custom', 'entry-map'] as const;
      const tagsKey = ['custom', 'tag-set'] as const;
      const entryMap = new Map([
        [
          'email:ada@example.com',
          {
            source: 'contact',
            address: 'ada@example.com',
            photo_url: '/api/v1/contacts/cnt_1/photo?v=2',
            contact_id: 'cnt_1',
          },
        ],
      ]);
      const tagSet = new Set(['work', 'urgent']);

      client1.setQueryData(customMapKey, entryMap, { updatedAt: 1_766_060_002_000 });
      client1.setQueryData(tagsKey, tagSet, { updatedAt: 1_766_060_003_000 });

      await persistence.flush();
      await persistence.dispose();
      client1.clear();

      // Cold restart hydration into a brand-new QueryClient
      const client2 = new QueryClient();
      const hydrated = await hydrateQueryClientFromCache(client2, store, {
        shouldHydrateQueryKey: () => true,
      });
      expect(hydrated).toEqual({ hydratedCount: 2, skippedCount: 0 });

      const restoredMap = client2.getQueryData<Map<string, unknown>>(customMapKey);
      expect(restoredMap).toBeInstanceOf(Map);
      expect(restoredMap?.get('email:ada@example.com')).toEqual({
        source: 'contact',
        address: 'ada@example.com',
        photo_url: '/api/v1/contacts/cnt_1/photo?v=2',
        contact_id: 'cnt_1',
      });

      const restoredSet = client2.getQueryData<Set<string>>(tagsKey);
      expect(restoredSet).toBeInstanceOf(Set);
      expect(Array.from(restoredSet ?? [])).toEqual(['work', 'urgent']);
      client2.clear();
    } finally {
      await store.close();
    }
  });

  it("hydrates photo lookups as plain records: keeps records, converts an older build's Map, drops unreadable data", async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'photo-cache.db'),
      driver,
    });
    try {
      const writer = new QueryClient();
      const persistence = attachQueryCachePersistence(writer, store, {
        shouldPersistQuery: () => true,
      });
      const entry = {
        source: 'contact',
        address: 'ada@example.com',
        photo_url: '/api/v1/contacts/cnt_1/photo',
      };
      const recordKey = ['mail', 'sender-photos', 'ada'] as const;
      const legacyMapKey = ['calendar', 'attendee-photos', 'ada'] as const;
      const brokenKey = ['unified-search', 'sender-photos', 'ada'] as const;
      writer.setQueryData(recordKey, { 'email:ada@example.com': entry });
      writer.setQueryData(legacyMapKey, new Map([['email:ada@example.com', entry]]));
      writer.setQueryData(brokenKey, ['not', 'a', 'record']);
      await persistence.flush();
      await persistence.dispose();

      const reader = new QueryClient();
      const hydrated = await hydrateQueryClientFromCache(reader, store, {
        shouldHydrateQueryKey: () => true,
      });
      expect(hydrated).toEqual({ hydratedCount: 2, skippedCount: 1 });
      expect(reader.getQueryData(recordKey)).toEqual({ 'email:ada@example.com': entry });
      const converted = reader.getQueryData(legacyMapKey);
      expect(converted).not.toBeInstanceOf(Map);
      expect(converted).toEqual({ 'email:ada@example.com': entry });
      expect(reader.getQueryData(brokenKey)).toBeUndefined();
      // The unreadable snapshot is gone, so the next start does not trip on it again.
      expect((await store.listQuerySnapshots()).map((row) => row.queryKey)).not.toContainEqual([
        ...brokenKey,
      ]);
      writer.clear();
      reader.clear();
    } finally {
      await store.close();
    }
  });

  it('never persists empty {} or empty Map photo lookup snapshots and drops legacy empty photo snapshots on hydration', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'empty-photo-cache.db'),
      driver,
    });
    const writer = new QueryClient();
    const reader = new QueryClient();
    const persistence = attachQueryCachePersistence(writer, store);
    try {
      const mailEmptyObjKey = ['mail', 'sender-photos', 'maya@example.com|msg_1'] as const;
      const searchEmptyMapKey = ['unified-search', 'sender-photos', 'maya@example.com|'] as const;
      const calEmptyObjKey = ['calendar', 'attendee-photos', 'maya@example.com'] as const;
      const nonEmptyKey = ['mail', 'sender-photos', 'ada@example.com|msg_2'] as const;
      const adaEntry = {
        source: 'contact',
        email: 'ada@example.com',
        photo_url: '/api/v1/contacts/cnt_ada/photo?v=1',
        contact_id: 'cnt_ada',
      };

      writer.setQueryData(mailEmptyObjKey, {});
      writer.setQueryData(searchEmptyMapKey, new Map());
      writer.setQueryData(calEmptyObjKey, {});
      writer.setQueryData(nonEmptyKey, { 'email:ada@example.com': adaEntry });
      await persistence.flush();

      // persistQueryToCache and persistAll must also skip empty photo lookups.
      expect(await persistQueryToCache(writer, store, mailEmptyObjKey)).toBe(false);
      expect(await persistence.persistAll()).toBe(1);

      const persistedKeys = (await store.listQuerySnapshots()).map((row) => row.queryKey);
      expect(persistedKeys).toEqual([[...nonEmptyKey]]);

      // Transitioning a previously persisted photo lookup to {} removes the stale snapshot instead of saving {}.
      writer.setQueryData(nonEmptyKey, {});
      await persistence.flush();
      expect(await store.listQuerySnapshots()).toEqual([]);

      await persistence.dispose();

      // Simulate legacy cache.db rows containing empty {} / empty Map photo snapshots from an older build.
      await store.saveQuerySnapshots([
        {
          queryHash: hashKey(mailEmptyObjKey),
          queryKey: mailEmptyObjKey,
          data: {},
          dataUpdatedAt: 1_766_060_010_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-20T00:00:00.000Z',
        },
        {
          queryHash: hashKey(searchEmptyMapKey),
          queryKey: searchEmptyMapKey,
          data: new Map(),
          dataUpdatedAt: 1_766_060_011_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-20T00:00:00.000Z',
        },
      ]);

      const hydrated = await hydrateQueryClientFromCache(reader, store);
      expect(hydrated).toEqual({ hydratedCount: 0, skippedCount: 2 });
      expect(reader.getQueryData(mailEmptyObjKey)).toBeUndefined();
      expect(reader.getQueryData(searchEmptyMapKey)).toBeUndefined();
      expect(await store.listQuerySnapshots()).toEqual([]);

      // Cold-start hydration of a non-empty photo snapshot -> later photo removal ({}) must delete
      // the stale row from cache.db even though the new persistence handle never wrote it itself.
      await store.saveQuerySnapshot({
        queryHash: hashKey(nonEmptyKey),
        queryKey: nonEmptyKey,
        data: { 'email:ada@example.com': adaEntry },
        dataUpdatedAt: 1_766_060_020_000,
        etag: null,
        latestSeq: null,
        persistedAt: '2026-12-20T00:01:00.000Z',
      });
      const coldClient = new QueryClient();
      const coldPersistence = attachQueryCachePersistence(coldClient, store);
      try {
        await hydrateQueryClientFromCache(coldClient, store);
        expect(coldClient.getQueryData(nonEmptyKey)).toEqual({
          'email:ada@example.com': adaEntry,
        });

        coldClient.setQueryData(nonEmptyKey, {});
        await coldPersistence.flush();
        expect(await store.listQuerySnapshots()).toEqual([]);
      } finally {
        await coldPersistence.dispose();
        coldClient.clear();
      }
    } finally {
      await persistence.dispose().catch(() => undefined);
      writer.clear();
      reader.clear();
      await store.close();
    }
  });

  it('propagates non-corruption errors (e.g. SQLITE_BUSY) on open without deleting cache.db', async () => {
    const cachePath = path.join(tempDir, 'busy-cache.db');
    let deleted = false;
    const busyDriver = {
      open: jest.fn(async () => {
        throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      }),
      deleteFile: jest.fn(async () => {
        deleted = true;
      }),
      fileSizeBytes: jest.fn(async () => 0),
    };

    await expect(openCacheDatabase({ dbPath: cachePath, driver: busyDriver })).rejects.toThrow(
      'SQLITE_BUSY',
    );
    expect(deleted).toBe(false);
  });

  it('deduplicates redundant TanStack Query cache events so unchanged snapshots are written once', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'dedup-cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      const saveSpy = jest.spyOn(store, 'saveQuerySnapshot');
      const client = new QueryClient();
      const persistence = attachQueryCachePersistence(client, store, {
        shouldPersistQuery: () => true,
      });
      const key = ['me', 'dedup'] as const;

      client.setQueryData(key, { name: 'Maya' }, { updatedAt: 1_766_080_000_000 });
      // Setting identical updatedAt again and invalidating/updating observer state
      // should not trigger redundant disk writes.
      client.setQueryData(key, { name: 'Maya' }, { updatedAt: 1_766_080_000_000 });
      await client.invalidateQueries({ queryKey: key, refetchType: 'none' });

      await persistence.flush();
      expect(saveSpy).toHaveBeenCalledTimes(1);

      // A newer updatedAt DOES write the updated snapshot.
      client.setQueryData(key, { name: 'Maya Lin' }, { updatedAt: 1_766_080_001_000 });
      await persistence.flush();
      expect(saveSpy).toHaveBeenCalledTimes(2);

      await persistence.dispose();
      client.clear();
    } finally {
      await store.close();
    }
  });

  it('serializes burst FTS5 writes strictly one-at-a-time and lets foreground reads jump ahead between bounded chunks', async () => {
    const baseDriver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'serialized-fts-cache.db');

    let activeTx = 0;
    let peakActiveTx = 0;
    let txCount = 0;
    let pauseFirstTx = false;
    let resolveFirstTxStarted!: () => void;
    const firstTxStarted = new Promise<void>((resolve) => {
      resolveFirstTxStarted = resolve;
    });
    let releaseFirstTx!: () => void;
    const firstTxGate = new Promise<void>((resolve) => {
      releaseFirstTx = resolve;
    });

    const instrumentedDriver: SqliteDatabaseDriver = {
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
            txCount += 1;
            activeTx += 1;
            peakActiveTx = Math.max(peakActiveTx, activeTx);
            try {
              return await inner.transaction(async (tx) => {
                if (pauseFirstTx) {
                  pauseFirstTx = false;
                  resolveFirstTxStarted();
                  await firstTxGate;
                }
                return fn(tx);
              });
            } finally {
              activeTx -= 1;
            }
          },
        };
      },
      deleteFile: (filePath) => baseDriver.deleteFile(filePath),
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver: instrumentedDriver });
    const { notesStore, mailStore, driveStore, coordinator, dispose } =
      createCacheDbTestStores(store);
    try {
      await store.setValue('ui.selected', { noteId: 'note_0' });
      const initialTxCount = txCount;

      // Prepare 60 notes (> DEFAULT_FTS_WRITE_CHUNK_SIZE=25 so chunking kicks in).
      expect(DEFAULT_FTS_WRITE_CHUNK_SIZE).toBe(25);
      const bulkNotes = Array.from({ length: 60 }, (_, idx) => ({
        noteId: `note_${idx}`,
        title: `Note ${idx}`,
        name: `note-${idx}.md`,
        path: `Notes/note-${idx}.md`,
        relPath: `note-${idx}.md`,
        parentId: 'fld_notes',
        noteFolderId: 'fld_notes',
        inNoteFolder: true,
        pinned: false,
        tags: ['sync'],
        headings: [],
        content: `Body for note ${idx} with searchable alpha token`,
        etag: `"e-${idx}"`,
        modifiedAt: `2026-12-20T00:${String(idx).padStart(2, '0')}:00.000Z`,
      }));

      const order: string[] = [];
      pauseFirstTx = true;

      // Fire a burst of concurrent FTS5 writes across Notes, Mail, Drive, and sync reconciliation.
      const notesWrite = notesStore
        .upsertOfflineNotes(bulkNotes, { priority: 'background' })
        .then(() => {
          order.push('notes-write-done');
        });
      const mailWrite = mailStore
        .upsertSearchItems(
          [
            {
              messageId: 'msg_1',
              threadId: 'thr_1',
              accountId: 'acc_1',
              folderId: 'INBOX',
              subject: 'Catch-up burst',
              senderName: 'Maya',
              senderAddress: 'maya@example.test',
              snippet: 'Hello world',
              date: '2026-12-20T01:00:00.000Z',
              isRead: false,
              isStarred: false,
              hasAttachments: false,
            },
          ],
          { priority: 'background' },
        )
        .then(() => {
          order.push('mail-write-done');
        });
      const driveWrite = driveStore
        .upsertCachedItems(
          [
            {
              id: 'drv_1',
              kind: 'file',
              name: 'report.pdf',
              path: 'report.pdf',
              mime_type: 'application/pdf',
              size_bytes: 100,
              starred: false,
              hidden: false,
              tags: [],
              modified_at: '2026-12-20T01:00:00.000Z',
            },
          ],
          { priority: 'background' },
        )
        .then(() => {
          order.push('drive-write-done');
        });
      const reconcileWrite = coordinator
        .reconcileSyncChanges([
          {
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_missing',
            op: 'delete',
          },
        ])
        .then(() => {
          order.push('reconcile-done');
        });

      // Wait until chunk 1 of the Notes FTS5 write holds the transaction.
      await firstTxStarted;

      // Now issue a foreground UI read while all 4 FTS5 write bursts are in flight / queued.
      const fgRead = store.getValue<{ noteId: string }>('ui.selected').then((val) => {
        order.push('fg-read-done');
        return val;
      });

      // Release chunk 1 -> foreground read MUST execute BEFORE the remaining FTS5 writes finish!
      releaseFirstTx();
      const readVal = await fgRead;
      expect(readVal).toEqual({ noteId: 'note_0' });

      await Promise.all([notesWrite, mailWrite, driveWrite, reconcileWrite]);

      // Max concurrent SQLite transactions was strictly 1 (serialized).
      expect(peakActiveTx).toBe(1);
      // Bulk 60-note upsert split into >= 3 chunks (25 + 25 + 10) plus mail + drive + reconcile.
      expect(txCount - initialTxCount).toBeGreaterThanOrEqual(6);
      // Foreground read completed BEFORE the trailing FTS5 write bursts finished.
      expect(order.indexOf('fg-read-done')).toBeLessThan(order.indexOf('notes-write-done'));
      expect(order.indexOf('fg-read-done')).toBeLessThan(order.indexOf('mail-write-done'));
      expect(order.indexOf('fg-read-done')).toBeLessThan(order.indexOf('drive-write-done'));

      // Verify all 60 notes were committed cleanly.
      const lastNote = await notesStore.readNote('note_59');
      expect(lastNote?.title).toBe('Note 59');

      // Direct serializeCacheFtsWrite helper also enforces strict FIFO serialization.
      const seq: string[] = [];
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      const a = serializeCacheFtsWrite(store, async () => {
        seq.push('a:start');
        await gateA;
        seq.push('a:end');
      });
      const b = serializeCacheFtsWrite(store, async () => {
        seq.push('b:start');
        seq.push('b:end');
      });
      await Promise.resolve();
      expect(seq).toEqual(['a:start']);
      releaseA();
      await Promise.all([a, b]);
      expect(seq).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    } finally {
      await dispose();
      await store.close();
    }
  });

  it('coalesces burst QueryClient updates into a single batched saveQuerySnapshots write', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'coalesce-cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    const client = new QueryClient();
    const persistence = attachQueryCachePersistence(client, store, {
      shouldPersistQuery: () => true,
    });
    try {
      const batchSpy = jest.spyOn(store, 'saveQuerySnapshots');

      for (let i = 0; i < 5; i += 1) {
        client.setQueryData(['burst', i], { idx: i }, { updatedAt: 1_766_090_000_000 + i });
      }

      await persistence.flush();
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(5);
    } finally {
      await persistence.dispose();
      client.clear();
      await store.close();
    }
  });

  it('enforces rebuild() and close() as strict lifecycle barriers that later normal operations cannot overtake', async () => {
    const baseDriver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'barrier-cache.db');

    let pauseFirstWrite = false;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const driver: SqliteDatabaseDriver = {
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
            return inner.transaction(async (tx) => {
              if (pauseFirstWrite) {
                pauseFirstWrite = false;
                resolveFirstStarted();
                await firstGate;
              }
              return fn(tx);
            });
          },
        };
      },
      deleteFile: (filePath) => baseDriver.deleteFile(filePath),
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      await store.setValue('k', 'before');
      const order: string[] = [];

      pauseFirstWrite = true;
      const inFlight = store.withTransaction(async () => {
        order.push('in-flight');
      });
      await firstStarted;

      // Queue rebuild(), THEN a normal write that MUST run AFTER rebuild() completes!
      const rebuildPromise = store.rebuild().then(() => {
        order.push('rebuild');
      });
      const postRebuildWrite = store.setValue('k', 'after-rebuild').then(() => {
        order.push('post-rebuild-write');
      });

      releaseFirst();
      await Promise.all([inFlight, rebuildPromise, postRebuildWrite]);

      expect(order).toEqual(['in-flight', 'rebuild', 'post-rebuild-write']);
      // The post-rebuild write survived on the rebuilt database instead of being wiped by rebuild().
      expect(await store.getValue('k')).toBe('after-rebuild');

      // Queue close(), THEN a normal read that MUST NOT overtake close()!
      const closePromise = store.close();
      const postCloseRead = store.getValue('k');
      await closePromise;
      await expect(postCloseRead).rejects.toThrow(/Cache database is closed/i);
    } finally {
      await store.close();
    }
  });

  it('serializes evictNotes with chunked upsertOfflineNotes so a trashed note is never resurrected by a later chunk', async () => {
    const baseDriver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'evict-order-cache.db');

    let pauseFirstTx = false;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const driver: SqliteDatabaseDriver = {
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
            return inner.transaction(async (tx) => {
              if (pauseFirstTx) {
                pauseFirstTx = false;
                resolveFirstStarted();
                await firstGate;
              }
              return fn(tx);
            });
          },
        };
      },
      deleteFile: (filePath) => baseDriver.deleteFile(filePath),
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const { notesStore, dispose } = createCacheDbTestStores(store);
    try {
      // 40 notes => chunk 1 writes notes 0..24, chunk 2 writes notes 25..39 (including note_35).
      const bulkNotes = Array.from({ length: 40 }, (_, idx) => ({
        noteId: `note_${idx}`,
        title: `Note ${idx}`,
        name: `note-${idx}.md`,
        path: `Notes/note-${idx}.md`,
        relPath: `note-${idx}.md`,
        parentId: 'fld_notes',
        noteFolderId: 'fld_notes',
        inNoteFolder: true,
        pinned: false,
        tags: [],
        headings: [],
        content: `Body ${idx}`,
        etag: `"e-${idx}"`,
        modifiedAt: '2026-12-20T00:00:00.000Z',
      }));

      pauseFirstTx = true;
      const bulkWrite = notesStore.upsertOfflineNotes(bulkNotes, { priority: 'background' });
      await firstStarted;

      // User trashes note_35 (which is in chunk 2!) while chunk 1 is still in progress.
      // Disable tombstone fencing here so this test strictly proves FTS-lane FIFO serialization
      // prevents chunk 2 from resurrecting note_35 (rather than relying on the fence alone).
      const evictPromise = notesStore.evictNotes(['note_35'], { fence: false });
      releaseFirst();

      await Promise.all([bulkWrite, evictPromise]);

      // note_35 MUST stay evicted — chunk 2 must NOT resurrect it after evictNotes ran!
      expect(await notesStore.readNote('note_35')).toBeNull();
      expect((await notesStore.readNote('note_34'))?.title).toBe('Note 34');
    } finally {
      await dispose();
      await store.close();
    }
  });

  it('tracks monotonic rebuild generation atomically inside rebuild() lifecycle barrier before reopen and onRebuild listeners', async () => {
    expect(CACHE_SCHEMA_VERSION).toBe(6);

    const baseDriver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'rebuild-gen-cache.db');

    let pauseFirstTx = false;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const events: string[] = [];
    let storeRef: Awaited<ReturnType<typeof openCacheDatabase>>['store'] | null = null;
    let openCount = 0;
    let failNextDeleteFile = false;

    const driver: SqliteDatabaseDriver = {
      async open(filePath: string): Promise<SqliteDatabase> {
        openCount += 1;
        if (storeRef) {
          events.push(`driver.open:${storeRef.getRebuildGeneration()}`);
        }
        const inner = await baseDriver.open(filePath);
        return {
          path: inner.path,
          exec: (sql) => inner.exec(sql),
          run: (sql, params) => inner.run(sql, params),
          getFirst: (sql, params) => inner.getFirst(sql, params),
          getAll: (sql, params) => inner.getAll(sql, params),
          close: () => inner.close(),
          async transaction(fn) {
            return inner.transaction(async (tx) => {
              if (pauseFirstTx) {
                pauseFirstTx = false;
                resolveFirstStarted();
                await firstGate;
              }
              return fn(tx);
            });
          },
        };
      },
      async deleteFile(filePath: string): Promise<void> {
        if (storeRef) {
          events.push(`driver.deleteFile:${storeRef.getRebuildGeneration()}`);
        }
        if (failNextDeleteFile) {
          failNextDeleteFile = false;
          throw new Error('simulated deleteFile EACCES');
        }
        await baseDriver.deleteFile(filePath);
      },
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      onBeforeRebuildReopen: async () => {
        if (storeRef) {
          events.push(`onBeforeRebuildReopen:${storeRef.getRebuildGeneration()}`);
        }
      },
    });
    storeRef = store;

    try {
      expect(openCount).toBe(1);
      expect(store.getRebuildGeneration()).toBe(0);

      const unsubscribe = store.onRebuild(() => {
        events.push(`onRebuild:${store.getRebuildGeneration()}`);
      });

      pauseFirstTx = true;
      const inFlight = store.withTransaction(async () => {
        events.push(`in-flight:${store.getRebuildGeneration()}`);
      });
      await firstStarted;

      // Capture generation before rebuild and queue a background write that rebuild() will overtake.
      const capturedGeneration = store.getRebuildGeneration();
      expect(capturedGeneration).toBe(0);

      let bgSeenGeneration = -1;
      const overtakenBgWrite = store.withTransaction(
        async () => {
          bgSeenGeneration = store.getRebuildGeneration();
          events.push(`bg-after-overtake:${bgSeenGeneration}`);
        },
        { priority: 'background' },
      );

      const rebuild1 = store.rebuild();

      // While in-flight operation still holds the queue, rebuild() has not entered its barrier yet.
      expect(store.getRebuildGeneration()).toBe(0);

      releaseFirst();
      await Promise.all([inFlight, rebuild1, overtakenBgWrite]);

      expect(store.getRebuildGeneration()).toBe(1);
      expect(bgSeenGeneration).toBe(1);
      expect(bgSeenGeneration).not.toBe(capturedGeneration);
      expect(events.slice(0, 4)).toEqual([
        'in-flight:0',
        'driver.deleteFile:0',
        'onBeforeRebuildReopen:1',
        'driver.open:1',
      ]);
      expect(events.slice(4)).toEqual(
        expect.arrayContaining(['onRebuild:1', 'bg-after-overtake:1']),
      );
      expect(events).toHaveLength(6);

      // A failed deleteFile does not increment rebuildGeneration.
      failNextDeleteFile = true;
      await expect(store.rebuild()).rejects.toThrow('simulated deleteFile EACCES');
      expect(store.getRebuildGeneration()).toBe(1);

      // Subsequent rebuild succeeds and increments monotonically again.
      await store.rebuild();
      expect(store.getRebuildGeneration()).toBe(2);

      unsubscribe();
    } finally {
      await store.close();
    }
  });

  it('bumps CACHE_SCHEMA_VERSION to 6 and triggers clean cache-only rebuild from v5 without touching durable.db or available-offline/', async () => {
    expect(CACHE_SCHEMA_VERSION).toBe(6);

    const roots: StorageRootPaths = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const v5 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
      cacheSchemaVersion: 5,
    });
    const offlineSentinelPath = path.join(v5.layout.availableOfflineDir, 'keep-me.bin');
    try {
      await v5.durable.enqueuePendingChange({
        id: 'chg_durable_v5_survives',
        itemKey: 'mail:draft_1',
        entityType: 'mail_draft',
        entityId: 'draft_1',
        action: 'mail.send',
        payload: { subject: 'Must survive cache v5->v6 rebuild' },
        idempotencyKey: 'idem-v5-v6',
      });
      await v5.cache.setSyncCursor('55');
      await mkdir(v5.layout.availableOfflineDir, { recursive: true });
      await writeFile(offlineSentinelPath, 'available-offline-payload');
    } finally {
      await v5.close();
    }

    const v6 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
    });
    try {
      expect(v6.cacheRebuiltOnOpen).toBe(true);
      expect(v6.previousCacheSchemaVersion).toBe(5);
      expect(v6.cache.schemaVersion).toBe(6);
      expect(await v6.cache.getSyncCursor()).toBeNull();
      expect((await v6.durable.getPendingChangeById('chg_durable_v5_survives'))?.id).toBe(
        'chg_durable_v5_survives',
      );
      expect(await filesystem.exists(offlineSentinelPath)).toBe(true);
      expect(await readFile(offlineSentinelPath, 'utf8')).toBe('available-offline-payload');

      const tables = await v6.cache.withDatabase(async (db) => {
        const rows = await db.getAll<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
        );
        return rows.map((row) => row.name);
      });
      expect(tables).toEqual(
        expect.arrayContaining([
          'mail_search_items',
          'mail_search_fts',
          'notes_offline_text',
          'notes_search_fts',
          'drive_search_items',
          'drive_search_fts',
          'automatic_cache_entries',
          'contacts_search_items',
          'contacts_search_fts',
          'calendar_search_items',
          'calendar_search_fts',
          'tasks_search_items',
          'tasks_search_fts',
          'recent_searches',
          'recent_opened_items',
          'mail_cached_conversations',
          'mail_cached_conversation_folders',
          'mail_cached_conversation_views',
          'mail_cached_messages',
          'mail_cached_message_views',
          'calendar_cached_occurrences',
          'calendar_cached_events',
          'contacts_cached_items',
          'tasks_cached_items',
          'tasks_cached_view_order',
          'drive_cached_items',
        ]),
      );

      // Verify `last_opened_ms` column exists on `notes_offline_text`, persists across
      // re-upserts, and governs LRU eviction (never-opened oldest-modified first, then
      // least-recently-opened first).
      const { notesStore, dispose } = createCacheDbTestStores(v6.cache);
      try {
        await notesStore.upsertOfflineNotes([
          {
            noteId: 'nte_old_opened',
            title: 'Old Opened',
            name: 'old-opened.md',
            path: 'Notes/old-opened.md',
            content: 'a'.repeat(100),
            modifiedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            noteId: 'nte_mid_never',
            title: 'Mid Never',
            name: 'mid-never.md',
            path: 'Notes/mid-never.md',
            content: 'b'.repeat(100),
            modifiedAt: '2026-06-01T00:00:00.000Z',
          },
          {
            noteId: 'nte_new_opened_earlier',
            title: 'New Opened Earlier',
            name: 'new-opened-earlier.md',
            path: 'Notes/new-opened-earlier.md',
            content: 'c'.repeat(100),
            modifiedAt: '2026-12-01T00:00:00.000Z',
          },
        ]);

        expect(await notesStore.touchNoteOpened('nte_old_opened', 2_000)).toBe(true);
        expect(await notesStore.touchNoteOpened('nte_new_opened_earlier', 1_000)).toBe(true);
        expect(await notesStore.touchNoteOpened('nte_missing', 3_000)).toBe(false);

        // Re-upserting without lastOpenedMs preserves existing last_opened_ms.
        const updatedOldOpened = {
          noteId: 'nte_old_opened',
          title: 'Old Opened Updated',
          name: 'old-opened.md',
          path: 'Notes/old-opened.md',
          content: 'a'.repeat(100),
          modifiedAt: '2026-01-02T00:00:00.000Z',
        };
        await notesStore.upsertOfflineNotes([updatedOldOpened]);
        expect((await notesStore.readNote('nte_old_opened'))?.lastOpenedMs).toBe(2_000);

        // Evicting to 100 bytes drops never-opened first (`nte_mid_never`), then least-recently-opened
        // (`nte_new_opened_earlier`), protecting the most recently opened note (`nte_old_opened`).
        const evicted = await notesStore.upsertOfflineNotes([updatedOldOpened], { maxBytes: 100 });
        expect(evicted.evictedIds).toEqual(['nte_mid_never', 'nte_new_opened_earlier']);
        expect(await notesStore.readNote('nte_old_opened')).not.toBeNull();
      } finally {
        await dispose();
      }
    } finally {
      await v6.close();
    }
  });

  it('rebuilds cache.db if a required FTS5 table is missing on open', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    for (const table of [
      'mail_search_fts',
      'calendar_search_fts',
      'tasks_search_fts',
      'drive_search_fts',
    ] as const) {
      const first = await openCacheDatabase({ dbPath: cachePath, driver });
      try {
        await first.store.setSyncCursor('12');
        await first.store.withDatabase(async (db) => {
          await db.exec(`DROP TABLE ${table}`);
        });
      } finally {
        await first.store.close();
      }

      const reopened = await openCacheDatabase({ dbPath: cachePath, driver });
      try {
        expect(reopened.rebuilt).toBe(true);
        expect(await reopened.store.getSyncCursor()).toBeNull();
        const hasTable = await reopened.store.withDatabase(async (db) => {
          const row = await db.getFirst<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
            [table],
          );
          return row?.name ?? null;
        });
        expect(hasTable).toBe(table);
      } finally {
        await reopened.store.close();
      }
    }
  });
});
