import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  DEFAULT_APP_PREFERENCES,
  type SessionTeardownCallback,
} from '../../src/core/runtime/app-stores';
import {
  CACHE_SCHEMA_VERSION,
  createAutomaticFileCache,
  createDiskFullGuard,
  listRecentOpenedItems,
  openMobileStorage,
  recordRecentOpenedItem,
  type CacheStore,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { createMobileAppStores, type CreateMobileAppStoresOptions } from '../../src/stores';
import {
  connectMobileSseStream,
  createMobileWarmupCoordinator,
  createNotesHydratorInvalidationRegistry,
  runDeltaCatchUp,
  type SyncAuthSession,
} from '../../src/sync';
import {
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

function createLifoCleanup(registerAfter: (fn: () => Promise<void>) => void) {
  const cleanups: (() => void | Promise<void>)[] = [];
  registerAfter(async () => {
    let firstError: unknown;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]!();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  });
  return (fn: () => void | Promise<void>) => {
    cleanups.push(fn);
  };
}

function createTestStoresForSession(
  instanceUrl: string,
  session: TestMobileSession,
  cacheStore: CacheStore,
  options?: {
    readonly getCapabilities?: () => readonly string[];
    readonly storeOptions?: CreateMobileAppStoresOptions;
  },
) {
  const teardownController = new AbortController();
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores(
    {
      scope: { instanceUrl, familyId: session.familyId, userId: session.userId },
      storage: { cache: cacheStore },
      apiClient: session.apiClient,
      backgroundApiClient: session.apiClient,
      getCapabilities: options?.getCapabilities ?? (() => []),
      httpTransport: {
        instanceUrl,
        getAccessToken: async () => session.accessToken,
        fetchImpl: globalThis.fetch,
        protocolRevision: 1,
      },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardowns.add(fn);
        return () => {
          teardowns.delete(fn);
        };
      },
      teardownSignal: teardownController.signal,
    },
    options?.storeOptions,
  );
  return {
    stores,
    dispose: async () => {
      teardownController.abort();
      let firstError: unknown;
      try {
        await stores.notes.waitForIdle();
      } catch (error) {
        firstError ??= error;
      }
      for (const fn of teardowns) {
        try {
          await Promise.resolve(fn());
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
    },
  };
}

function createSignedInAuthSession(
  instanceUrl: string,
  session: TestMobileSession,
): SyncAuthSession {
  return {
    state: {
      status: 'signed_in',
      instanceUrl,
      familyId: session.familyId,
      userId: session.userId,
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => session.accessToken,
    refreshSession: async () => ({
      status: 'ok',
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    signOut: async () => undefined,
  };
}

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly parentId?: string;
    readonly collision?: 'replace' | 'keep_both';
    readonly ifMatch?: string;
  },
): Promise<{ readonly item: components['schemas']['Item']; readonly etag: string }> {
  const params = new URLSearchParams({ name: options.name });
  if (options.parentId) {
    params.set('parent_id', options.parentId);
  }
  if (options.collision) {
    params.set('collision', options.collision);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.accessToken}`,
    'Content-Type': 'application/octet-stream',
    'Idempotency-Key': newIdempotencyKey(),
  };
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/upload?${params.toString()}`, {
    method: 'POST',
    headers,
    body: Buffer.from(options.bytes),
  });
  if (res.status !== 200 && res.status !== 201) {
    assert.fail(`uploadDriveFile(${options.name}) failed (${res.status}): ${await res.text()}`);
  }
  const etag = res.headers.get('etag') ?? '';
  const item = (await res.json()) as components['schemas']['Item'];
  return { item, etag };
}

async function createNote(
  session: TestMobileSession,
  name: string,
  content: string,
): Promise<components['schemas']['NoteDocument']> {
  return requireData(
    await session.apiClient.POST('/api/v1/notes', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { name, content },
    }),
  );
}

/**
 * Triggers IMAP sync on `accountId` and waits event-driven over the live Mail
 * SSE stream until at least `expectedCount` messages exist (zero sleeps).
 */
async function syncAndWaitForMessages(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  expectedCount: number,
): Promise<components['schemas']['MailMessageSummary'][]> {
  const streamAbort = new AbortController();
  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveMessages!: (messages: components['schemas']['MailMessageSummary'][]) => void;
  let rejectMessages!: (error: unknown) => void;
  const donePromise = new Promise<components['schemas']['MailMessageSummary'][]>(
    (resolve, reject) => {
      resolveMessages = resolve;
      rejectMessages = reject;
    },
  );

  const finish = (messages: components['schemas']['MailMessageSummary'][]) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveMessages(messages);
  };

  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectMessages(error);
  };

  const collectMessages = async (): Promise<components['schemas']['MailMessageSummary'][]> => {
    const foldersBody = requireData(
      await session.apiClient.GET('/api/v1/mail/folders', {
        params: { query: { account_id: accountId } },
      }),
    );
    const out: components['schemas']['MailMessageSummary'][] = [];
    for (const folder of foldersBody.items ?? []) {
      const msgBody = requireData(
        await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { account_id: accountId, folder_id: folder.id, limit: 100 } },
        }),
      );
      out.push(...(msgBody.items ?? []));
    }
    return out;
  };

  const checkNow = async () => {
    if (settled) return;
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    try {
      const msgs = await collectMessages();
      if (msgs.length >= expectedCount) {
        finish(msgs);
        return;
      }
    } catch (error) {
      fail(error);
      return;
    } finally {
      checking = false;
    }
    if (recheckQueued && !settled) {
      recheckQueued = false;
      void checkNow();
    }
  };

  const streamDone = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    pillars: ['mail'],
    signal: streamAbort.signal,
    onOpen() {
      void session.apiClient
        .POST('/api/v1/mail/accounts/{id}/sync', {
          params: { path: { id: accountId } },
        })
        .then(() => checkNow())
        .catch(fail);
    },
    onEvent() {
      void checkNow();
    },
  }).catch((error) => {
    if (!settled) {
      fail(error);
    }
  });

  const messages = await donePromise;
  await streamDone;
  return messages;
}

describe('Wave 3 cache.db v5, orphan-free 2 GiB LRU cache, 500 MiB Notes hydrator, and FTS5 over real TLS', () => {
  it('enforces LRU eviction + real If-None-Match 304 + orphan-free 410 rebuild (re-hydrating notes via WarmupCoordinator while preserving durable.db and available-offline/)', async (t) => {
    const addCleanup = createLifoCleanup((fn) => t.after(fn));
    const server = await startTestOutpostServer({ signal: t.signal });
    addCleanup(() => server.stop());

    const session = await server.bootstrapMobileSession({
      email: 'lru410@example.test',
      username: 'lru410',
    });

    // Seed 3 real Drive files (~100 bytes each) and 1 Note on the live server.
    const alphaBytes = new Uint8Array(100).fill(0x41);
    const betaBytes = new Uint8Array(100).fill(0x42);
    const gammaBytes = new Uint8Array(100).fill(0x43);

    const alpha = await uploadDriveFile(server, session, { name: 'alpha.bin', bytes: alphaBytes });
    const beta = await uploadDriveFile(server, session, { name: 'beta.bin', bytes: betaBytes });
    const gamma = await uploadDriveFile(server, session, { name: 'gamma.bin', bytes: gammaBytes });
    assert.ok(alpha.etag.length > 0, 'real server must return strong ETag on Drive upload');

    const seededNote = await createNote(
      session,
      'Resync Note.md',
      '# Resync Note\nHarbor recovery checklist survives 410 rebuild.',
    );

    const storageRoots = await createTempMobileStorageRoots();
    addCleanup(() => storageRoots.cleanup());

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();

    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver,
      filesystem,
    });
    addCleanup(() => storage.close());
    const { stores, dispose: disposeStores } = createTestStoresForSession(
      server.baseUrl,
      session,
      storage.cache,
      { getCapabilities: () => ['notes_batch_content'] },
    );
    addCleanup(() => disposeStores());

    assert.equal(storage.cache.schemaVersion, CACHE_SCHEMA_VERSION);
    assert.equal(CACHE_SCHEMA_VERSION, 6);

    // 1. Prove 2 GiB LRU cache (configured with 240-byte ceiling for test) + real If-None-Match 304!
    let clockMs = 1_766_000_000_000;
    const lru = createAutomaticFileCache({
      cacheStore: storage.cache,
      automaticCacheDir: storage.layout.automaticCacheDir,
      filesystem,
      binaryFiles,
      maxBytes: 240,
      nowMs: () => clockMs,
    });

    const authHeaders = { Authorization: `Bearer ${session.accessToken}` };
    const dlAlpha1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha1.status, 'downloaded');
    assert.equal(dlAlpha1.httpStatus, 200);
    assert.ok(dlAlpha1.entry.contentEtag.length > 0);

    const dlBeta1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${beta.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${beta.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlBeta1.status, 'downloaded');

    // Revalidate alpha against real outpost server -> MUST receive real HTTP 304 Not Modified
    // and touch alpha's LRU recency so beta becomes least-recently-accessed!
    clockMs += 10;
    const dlAlpha304 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha304.status, 'revalidated');
    assert.equal(dlAlpha304.httpStatus, 304);

    // Downloading gamma (100B) pushes total to 300B > 240B -> evicts beta (oldest-accessed), keeps alpha + gamma!
    clockMs += 10;
    const dlGamma1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${gamma.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${gamma.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlGamma1.status, 'downloaded');
    assert.deepEqual(dlGamma1.evictedKeys, [`drive:file:${beta.item.id}`]);
    assert.equal(await filesystem.exists(dlBeta1.entry.absolutePath), false);
    assert.equal(await filesystem.exists(dlAlpha1.entry.absolutePath), true);
    assert.equal(await filesystem.exists(dlGamma1.entry.absolutePath), true);

    // Replace alpha on the server with new bytes -> If-None-Match misses -> downloads updated content + ETag.
    const alphaV2Bytes = new Uint8Array(110).fill(0x5a);
    await uploadDriveFile(server, session, {
      name: 'alpha.bin',
      bytes: alphaV2Bytes,
      collision: 'replace',
      ifMatch: alpha.etag,
    });
    clockMs += 10;
    const dlAlpha2 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha2.status, 'downloaded');
    assert.equal(dlAlpha2.httpStatus, 200);
    assert.notEqual(dlAlpha2.entry.contentEtag, dlAlpha1.entry.contentEtag);
    assert.equal((await lru.readBytes(`drive:file:${alpha.item.id}`))?.byteLength, 110);

    // 2. Seed durable.db pending change + available-offline/ file + untracked orphan in automatic-cache/
    //    + wire WarmupCoordinator onto storage.onCacheRebuild -> stores.notes.hydrateAll(),
    //    then trigger a REAL HTTP 410 sync_cursor_expired rebuild!
    await storage.durable.enqueuePendingChange({
      id: 'chg_wave3_410_keep',
      itemKey: `note:${seededNote.id}`,
      entityType: 'note',
      entityId: seededNote.id,
      action: 'note.save',
      payload: { content: 'unsent local edit survives 410' },
      idempotencyKey: newIdempotencyKey(),
    });
    const offlineFilePath = path.join(storage.layout.availableOfflineDir, 'offline-keep.pdf');
    await binaryFiles.writeBytes(offlineFilePath, new Uint8Array([9, 8, 7, 6]));

    const orphanAutoPath = path.join(storage.layout.automaticCacheDir, 'untracked-orphan.bin');
    await binaryFiles.writeBytes(orphanAutoPath, new Uint8Array(64).fill(3));

    const warmupReasons: string[] = [];
    let noteWasClearedBeforeRebuildRehydrate: boolean | null = null;
    const warmup = createMobileWarmupCoordinator({
      runners: {
        notes: async ({ signal, reason }) => {
          warmupReasons.push(reason);
          if (reason === 'cache_rebuild') {
            noteWasClearedBeforeRebuildRehydrate =
              (await stores.notes.readNote(seededNote.id)) === null;
          }
          const res = await stores.notes.hydrateAll({ signal });
          return {
            ok: !res.aborted && !res.staleGeneration && !res.stoppedOnDiskFull,
            stoppedOnDiskFull: res.stoppedOnDiskFull,
          };
        },
      },
      getActivePillar: () => 'notes',
      readPowerState: async () => ({
        batteryLevel: 1,
        charging: true,
        lowPowerMode: false,
      }),
    });
    const detachRebuild = storage.onCacheRebuild(() => {
      void warmup.handleCacheRebuild();
    });
    addCleanup(async () => {
      detachRebuild();
      warmup.dispose();
      await warmup.waitForIdle();
    });

    await warmup.runSignInHydration();
    assert.ok(await stores.notes.readNote(seededNote.id));

    // Seed sync cursor at current seq, then advance server's pruned_before_seq so server returns real HTTP 410!
    const syncBaseline = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(syncBaseline.latest_seq));
    const prunedHorizon = syncBaseline.latest_seq + 10;

    const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
    try {
      const wsRow = serverDb
        .prepare('SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1')
        .get() as { id: string };
      serverDb
        .prepare(
          `INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq)
           VALUES (?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET pruned_before_seq = excluded.pruned_before_seq`,
        )
        .run(wsRow.id, prunedHorizon);
    } finally {
      serverDb.close();
    }

    const queryClient = new QueryClient();
    addCleanup(() => queryClient.clear());

    const catchUpRes = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      stores,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      onRebuildCache: () => storage.rebuildCache(),
    });
    assert.equal(catchUpRes.status, 'rebuilt');
    assert.equal(catchUpRes.reason, 'cursor_expired');

    // Orphan-free rebuild: automatic-cache/ is completely empty (tracked + orphan files wiped),
    // while durable.db and available-offline/ are 100% untouched!
    assert.equal(await filesystem.exists(dlAlpha2.entry.absolutePath), false);
    assert.equal(await filesystem.exists(orphanAutoPath), false);
    assert.equal(await filesystem.sizeBytes(storage.layout.automaticCacheDir), 0);
    assert.equal(await filesystem.exists(offlineFilePath), true);
    assert.equal(
      (await storage.durable.getPendingChangeById('chg_wave3_410_keep'))?.id,
      'chg_wave3_410_keep',
    );

    // WarmupCoordinator automatically re-hydrated notes_offline_text via stores.notes after the 410 rebuild!
    await warmup.waitForIdle();
    await stores.notes.waitForIdle();
    assert.deepEqual(warmupReasons, ['sign_in', 'cache_rebuild']);
    assert.equal(
      noteWasClearedBeforeRebuildRehydrate,
      true,
      '410 rebuild must clear notes_offline_text before WarmupCoordinator re-hydrates it',
    );
    const rehydratedNote = await stores.notes.readNote(seededNote.id);
    assert.ok(
      rehydratedNote,
      'notes_offline_text must be re-hydrated automatically via WarmupCoordinator after 410 rebuild',
    );
    assert.ok(rehydratedNote.content.includes('Harbor recovery checklist'));
  });

  it('hydrates 500 MiB note store via POST /api/v1/notes/batch with oldest-modified eviction, delta refresh, and single-note capability fallback', async (t) => {
    const addCleanup = createLifoCleanup((fn) => t.after(fn));
    const server = await startTestOutpostServer({ signal: t.signal });
    addCleanup(() => server.stop());

    const session = await server.bootstrapMobileSession({
      email: 'notes-hydrate@example.test',
      username: 'notes_hydrate',
    });

    // Verify real server advertises `notes_batch_content` on both /meta and /me/capabilities.
    const meta = requireData(await session.apiClient.GET('/api/v1/meta'));
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(meta.capabilities?.includes('notes_batch_content'));
    assert.ok(caps.capabilities?.includes('notes_batch_content'));

    // Create 3 notes and derive expected newest->oldest order from the server's
    // live `modified_at` timestamps (matching SQLite tie-breaking: `modified DESC, id ASC`).
    const n1 = await createNote(session, 'Alpha.md', 'A'.repeat(120) + ' compass');
    const n2 = await createNote(session, 'Beta.md', 'B'.repeat(120) + ' anchor');
    const n3 = await createNote(session, 'Gamma.md', 'C'.repeat(120) + ' rudder');

    const listedBefore =
      requireData(
        await session.apiClient.GET('/api/v1/notes', {
          params: { query: { sort: 'modified', limit: 50 } },
        }),
      ).items ?? [];
    assert.equal(listedBefore.length, 3);
    const orderedIdsDesc = [...listedBefore]
      .sort((a, b) => {
        const diff = Date.parse(b.modified_at) - Date.parse(a.modified_at);
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      })
      .map((n) => n.id);
    const oldestId = orderedIdsDesc[2]!;
    const keptTwoIds = orderedIdsDesc.slice(0, 2).sort();

    const storageRoots = await createTempMobileStorageRoots();
    addCleanup(() => storageRoots.cleanup());

    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    addCleanup(() => storage.close());
    const { stores, dispose: disposeStores } = createTestStoresForSession(
      server.baseUrl,
      session,
      storage.cache,
      {
        getCapabilities: () => caps.capabilities ?? [],
        storeOptions: { notes: { maxBytes: 280 } },
      },
    );
    addCleanup(() => disposeStores());

    // 1. Batch hydration with configurable 280-byte ceiling: 2 notes (~256B) fit, 3rd (~384B) evicts oldest!
    const batchRes = await stores.notes.hydrateAll();
    assert.equal(batchRes.mode, 'batch');
    assert.ok(batchRes.totalBytes <= 280);
    assert.equal(batchRes.noteCount, 2);
    assert.deepEqual(
      (await stores.notes.readOfflineSummaries()).map((n) => n.noteId).sort(),
      keptTwoIds,
    );
    assert.equal(await stores.notes.readNote(oldestId), null);

    // 2. Edit the previously-evicted oldest note on the server and catch up via real `/api/v1/sync/changes`!
    const baseline = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(baseline.latest_seq));

    const oldestLive = requireData(
      await session.apiClient.GET('/api/v1/notes/{id}', { params: { path: { id: oldestId } } }),
    );
    await session.apiClient.PUT('/api/v1/notes/{id}', {
      params: { path: { id: oldestId }, header: { 'If-Match': oldestLive.etag } },
      body: { content: 'Z'.repeat(120) + ' spinnaker refreshed' },
    });

    const queryClient = new QueryClient();
    addCleanup(() => queryClient.clear());

    const deltaRes = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      stores,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      invalidationRegistry: createNotesHydratorInvalidationRegistry(stores.notes),
    });
    assert.equal(deltaRes.status, 'caught_up');
    await stores.notes.waitForIdle();

    const refreshedHits = await stores.search.searchNotes('spinnaker');
    assert.deepEqual(
      refreshedHits.map((h) => h.noteId),
      [oldestId],
    );
    assert.ok((await stores.notes.readStorageUsage()).totalBytes <= 280);

    // 3. Capability fallback when `notes_batch_content` is absent: uses bounded single-note GET /api/v1/notes/{id}.
    const fallbackRoots = await createTempMobileStorageRoots();
    addCleanup(() => fallbackRoots.cleanup());
    const fallbackStorage = await openMobileStorage({
      roots: fallbackRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    addCleanup(() => fallbackStorage.close());
    const { stores: fallbackStores, dispose: disposeFallbackStores } = createTestStoresForSession(
      server.baseUrl,
      session,
      fallbackStorage.cache,
      {
        getCapabilities: () => ['mobile_pairing'], // notes_batch_content absent
        storeOptions: { notes: { maxBytes: 1024 * 1024, fallbackConcurrency: 2 } },
      },
    );
    addCleanup(() => disposeFallbackStores());

    const fallbackRes = await fallbackStores.notes.hydrateAll();
    assert.equal(fallbackRes.mode, 'single_fallback');
    assert.equal(fallbackRes.noteCount, 3);
    const expectedKeywordById = new Map<string, string>([
      [n1.id, oldestId === n1.id ? 'spinnaker' : 'compass'],
      [n2.id, oldestId === n2.id ? 'spinnaker' : 'anchor'],
      [n3.id, oldestId === n3.id ? 'spinnaker' : 'rudder'],
    ]);
    for (const [noteId, keyword] of expectedKeywordById.entries()) {
      const hits = await fallbackStores.search.searchNotes(keyword);
      assert.ok(
        hits.some((h) => h.noteId === noteId),
        `expected fallback store hydration to index note ${noteId} with keyword "${keyword}"`,
      );
    }
  });

  it('indexes Mail snippet ("boat") + Notes full text + Drive names/paths/tags in FTS5 and evicts tombstones/moves from real /api/v1/sync/changes', async (t) => {
    const addCleanup = createLifoCleanup((fn) => t.after(fn));
    const server = await startTestOutpostServer({ signal: t.signal, fakeMail: true });
    addCleanup(() => server.stop());

    const session = await server.bootstrapMobileSession({
      email: 'fts5-wave3@example.test',
      username: 'fts5_wave3',
    });

    // 1. Seed a real email whose subject does NOT contain "boat", while the body/snippet DOES contain "boat"!
    const fakeMail = server.fakeMail!;
    await fakeMail.deliverMessage({
      mailbox: 'INBOX',
      from: 'Capt. Elena <elena@harbor.test>',
      subject: 'Saturday morning checklist',
      body: 'Please pack the dry bags and mooring lines for the boat before sunrise.',
      date: '2026-12-20T09:00:00Z',
    });

    const mailAccount = await connectFakeMailAccount(session, fakeMail, {
      name: 'Harbor Mail',
    });
    const syncedMessages = await syncAndWaitForMessages(server, session, mailAccount.id, 1);
    assert.equal(syncedMessages.length, 1);
    assert.ok(
      syncedMessages[0]!.snippet.toLowerCase().includes('boat'),
      `expected server snippet to contain "boat", got: ${syncedMessages[0]!.snippet}`,
    );

    // 2. Seed real Notes (1 pinned note to unpin later, 1 note to trash later) + real Drive folder & files with tags.
    const keepNote = await createNote(
      session,
      'Docking Plan.md',
      '# Docking Plan\n#marina\nInspect cleats and fender lines on slip twelve.',
    );
    await session.apiClient.PUT('/api/v1/notes/{id}/pin', {
      params: { path: { id: keepNote.id } },
      body: { pinned: true },
    });
    const trashNote = await createNote(
      session,
      'Old Charter.md',
      '# Old Charter\nCharter itinerary with zeppelin keyword to be trashed.',
    );

    const projectsFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Maritime' },
      }),
    );
    const archiveFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Archive' },
      }),
    );
    const chartFile = await uploadDriveFile(server, session, {
      name: 'Puget-Sound-Chart.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4 chart'),
      parentId: projectsFolder.id,
    });
    await session.apiClient.PUT('/api/v1/drive/items/{id}/tags', {
      params: { path: { id: chartFile.item.id } },
      body: { tags: ['navigation/charts'] },
    });
    const moveFile = await uploadDriveFile(server, session, {
      name: 'Relocated-Logbook.csv',
      bytes: new TextEncoder().encode('date,miles\n2026-12-20,14\n'),
      parentId: projectsFolder.id,
    });
    const trashDriveFile = await uploadDriveFile(server, session, {
      name: 'Old-Zeppelin-Manifest.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4 old manifest'),
      parentId: projectsFolder.id,
    });

    // Also seed real Tasks (1 surviving, 1 to delete) to verify Tasks + search + sync-reconcile
    // route cleanly through `stores.tasks`, `stores.search`, and `stores.reconcileSyncChanges`.
    const taskCols = requireData(await session.apiClient.GET('/api/v1/tasks/columns')).items ?? [];
    const inboxStage = taskCols.find((c) => c.role === 'inbox') ?? taskCols[0];
    assert.ok(inboxStage, 'expected at least one Tasks stage');
    const keepTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          column_id: inboxStage.id,
          title: 'Inspect bilge pump for harbor departure',
          tags: ['maintenance'],
        },
      }),
    );
    const deleteTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          column_id: inboxStage.id,
          title: 'Decommission zeppelin buoy tracker',
          tags: ['legacy'],
        },
      }),
    );

    const storageRoots = await createTempMobileStorageRoots();
    addCleanup(() => storageRoots.cleanup());
    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    addCleanup(() => storage.close());
    const { stores, dispose: disposeStores } = createTestStoresForSession(
      server.baseUrl,
      session,
      storage.cache,
      { getCapabilities: () => ['notes_batch_content'] },
    );
    addCleanup(() => disposeStores());

    // Hydrate Mail (via stores.mail), Notes (via stores.notes), Drive (via stores.drive), and Tasks (via stores.tasks) into cache.db!
    const mailFoldersRes = await stores.mail.fetchFolders();
    const mailAccountFolders = mailFoldersRes.data.filter((f) => f.account_id === mailAccount.id);
    const mailPageRes = await stores.mail.fetchListPage({
      selection: { kind: 'folder', id: syncedMessages[0]!.folder_id },
      grouping: false,
      limit: 50,
      folders: mailAccountFolders,
    });
    assert.equal(mailPageRes.fromCache, false);
    assert.equal(mailPageRes.cacheWrite.committed, true);
    assert.equal(
      (await stores.mail.readCachedMessage(syncedMessages[0]!.id))?.messageId,
      syncedMessages[0]!.id,
    );
    await stores.notes.hydrateAll();

    await stores.drive.fetchListing({ view: 'folder', folderId: null, limit: 100 });
    await stores.drive.fetchListing({ view: 'folder', folderId: projectsFolder.id, limit: 100 });

    await stores.tasks.fetchStages({ timezone: 'UTC' });
    await stores.tasks.fetchView({ view: 'all', timezone: 'UTC' });

    // Verify stores.drive populated bulk cache alongside FTS5 search.
    assert.equal((await stores.drive.readItem(chartFile.item.id))?.id, chartFile.item.id);
    assert.equal((await stores.drive.readItem(moveFile.item.id))?.parent_id, projectsFolder.id);
    assert.equal((await stores.drive.readItem(trashDriveFile.item.id))?.id, trashDriveFile.item.id);

    // Verify Mail snippet ("boat"), Notes full text + tags, Drive names/paths/tags, and Tasks all match via stores.search!
    const boatMailHits = await stores.search.searchMail('boat');
    assert.deepEqual(
      boatMailHits.map((h) => h.messageId),
      [syncedMessages[0]!.id],
    );

    const noteHits = await stores.search.searchNotes('fender lines');
    assert.deepEqual(
      noteHits.map((h) => h.noteId),
      [keepNote.id],
    );
    assert.equal(noteHits[0]!.pinned, true);

    const driveTagHits = await stores.search.searchDrive('', { tag: 'navigation' });
    assert.deepEqual(
      driveTagHits.map((h) => h.itemId),
      [chartFile.item.id],
    );
    const drivePathHits = await stores.search.searchDrive('Maritime Puget');
    assert.deepEqual(
      drivePathHits.map((h) => h.itemId),
      [chartFile.item.id],
    );

    const taskHitsBefore = await stores.search.searchTasks('bilge pump');
    assert.deepEqual(
      taskHitsBefore.map((h) => h.taskId),
      [keepTask.id],
    );

    const unifiedBefore = await stores.search.searchUnified('zeppelin');
    assert.deepEqual(
      unifiedBefore.notes.map((n) => n.noteId),
      [trashNote.id],
    );
    assert.deepEqual(
      unifiedBefore.drive.map((d) => d.itemId),
      [trashDriveFile.item.id],
    );
    assert.deepEqual(
      unifiedBefore.tasks.map((taskHit) => taskHit.taskId),
      [deleteTask.id],
    );

    // Record recently opened items for the note, Drive file, and task we are about to trash/delete.
    await recordRecentOpenedItem(storage.cache, {
      pillar: 'notes',
      itemId: trashNote.id,
      title: 'Old Charter',
    });
    await recordRecentOpenedItem(storage.cache, {
      pillar: 'drive',
      itemId: trashDriveFile.item.id,
      title: 'Old-Zeppelin-Manifest.pdf',
    });
    await recordRecentOpenedItem(storage.cache, {
      pillar: 'tasks',
      itemId: deleteTask.id,
      title: deleteTask.title,
    });

    // Save current sync cursor before performing live server mutations.
    const beforeMutations = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(beforeMutations.latest_seq));

    // Perform real mutations on the server:
    // (a) Unpin keepNote -> must toggle pinned=false in place WITHOUT deleting keepNote!
    await session.apiClient.PUT('/api/v1/notes/{id}/pin', {
      params: { path: { id: keepNote.id } },
      body: { pinned: false },
    });
    // (b) Move trashNote + trashDriveFile to Trash -> must evict from notes_offline_text,
    //     drive_cached_items, drive_search_items, FTS5, and recent_opened_items atomically!
    const trashRes = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ item_ids: [trashNote.id, trashDriveFile.item.id] }),
    });
    assert.equal(trashRes.status, 204, await trashRes.text());
    // (c) Move moveFile to Archive folder -> must evict stale path row from drive_search_items + drive_search_fts!
    const moveRes = await session.apiClient.POST('/api/v1/drive/items/transfer', {
      body: {
        operation: 'move',
        destination_id: archiveFolder.id,
        item_ids: [moveFile.item.id],
      },
    });
    assert.equal(moveRes.response.status, 200);
    // (d) Delete deleteTask -> must evict from tasks_cached_items + tasks_search_items + recent_opened_items via stores.reconcileSyncChanges!
    const deleteTaskRes = await session.apiClient.DELETE('/api/v1/tasks/{id}', {
      params: {
        path: { id: deleteTask.id },
        header: { 'If-Match': deleteTask.etag },
      },
    });
    assert.equal(deleteTaskRes.response.status, 204);

    // Catch up real `/api/v1/sync/changes` and reconcile via `stores.reconcileSyncChanges`!
    const queryClient = new QueryClient();
    addCleanup(() => queryClient.clear());
    const delta = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      stores,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });
    assert.equal(delta.status, 'caught_up');
    assert.ok(delta.changesApplied > 0);

    // Verify all 4 delta reconciliation outcomes via stores.notes, stores.search, stores.drive & stores.tasks:
    assert.equal((await stores.notes.readNote(keepNote.id))?.pinned, false);
    assert.equal(await stores.notes.readNote(trashNote.id), null);
    assert.deepEqual(await stores.search.searchNotes('zeppelin'), []);
    assert.equal(await stores.drive.readItem(trashDriveFile.item.id), null);
    assert.deepEqual(await stores.search.searchDrive('zeppelin'), []);
    assert.deepEqual(await stores.search.searchDrive('Relocated Logbook'), []);
    assert.equal((await stores.drive.readItem(moveFile.item.id))?.parent_id, archiveFolder.id);
    assert.deepEqual(await stores.search.searchTasks('zeppelin'), []);
    assert.equal(await stores.tasks.readTask(deleteTask.id), null);
    assert.deepEqual(await listRecentOpenedItems(storage.cache), []);
    // Untouched items stay searchable offline and cached in stores.drive and stores.tasks.
    assert.deepEqual(
      (await stores.search.searchDrive('Puget')).map((h) => h.itemId),
      [chartFile.item.id],
    );
    assert.equal((await stores.drive.readItem(chartFile.item.id))?.id, chartFile.item.id);
    assert.deepEqual(
      (await stores.search.searchTasks('bilge pump')).map((h) => h.taskId),
      [keepTask.id],
    );
    assert.equal((await stores.tasks.readTask(keepTask.id))?.id, keepTask.id);
  });
});
