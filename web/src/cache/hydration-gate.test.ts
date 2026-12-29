import { hashKey, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getQuerySeq } from '../api/query-seq';
import { bindActiveUserCacheStore } from './active-store';
import { createUserCacheStore } from './idb-store';
import {
  attachQueryPersistence,
  hydrateActiveApp,
  hydrateRemainingAppsInBackground,
} from './query-persistence';
import { resetCacheRegistryForTesting } from './registry';
import { createFakeIndexedDB } from './test-idb';
import {
  resetHydratedUsersForTesting,
  startWorkspaceCacheHydration,
  wipeUserCacheBounded,
  type CacheRuntime,
} from './use-cache-hydration';

const MiB = 1024 * 1024;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('150 ms cold-reload hydration gate & query persistence', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetHydratedUsersForTesting();
    resetCacheRegistryForTesting();
  });

  it('hydrates only core_metadata for active App and shared queries at the 150 ms gate, keeping heavy bodies on disk until demanded (I9)', async () => {
    const idb = createFakeIndexedDB();
    const writer = createUserCacheStore({
      userID: 'usr_warm',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const mailFoldersKey = ['mail', 'usr_warm', 'folders'] as const;
    const mailHtmlKey = ['mail', 'usr_warm', 'message-html', 'msg_1', 'blocked'] as const;
    const prefsKey = ['settings', 'preferences', 'usr_warm'] as const;
    const notesListKey = ['notes', 'usr_warm', 'list', { view: 'all' }] as const;

    await writer.putSnapshot({
      queryHash: hashKey(mailFoldersKey),
      queryKey: mailFoldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox', name: 'Inbox' }],
      dataUpdatedAt: 123_456,
      seq: 88n,
    });
    await writer.putSnapshot({
      queryHash: hashKey(mailHtmlKey),
      queryKey: mailHtmlKey,
      app: 'mail',
      tier: 'mail_html',
      data: { id: 'msg_1', html: '<p>heavy</p>' },
      dataUpdatedAt: 123_400,
    });
    await writer.putSnapshot({
      queryHash: hashKey(prefsKey),
      queryKey: prefsKey,
      app: 'shared',
      tier: 'core_metadata',
      data: { theme: 'calm' },
      dataUpdatedAt: 123_000,
    });
    await writer.putSnapshot({
      queryHash: hashKey(notesListKey),
      queryKey: notesListKey,
      app: 'notes',
      tier: 'core_metadata',
      data: { pages: [{ items: [{ id: 'n1' }] }] },
      dataUpdatedAt: 122_000,
    });
    await writer.putETag({
      requestKey: '/api/v1/mail/conversations?view=all_inboxes',
      etag: 'W/"warm-mail"',
      bodyText: '{"items":[]}',
    });
    await writer.setSyncSeq(88n);
    writer.close();

    // Simulate cold reload: brand-new store & brand-new QueryClient.
    const reloadedStore = createUserCacheStore({
      userID: 'usr_warm',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const queryClient = new QueryClient();
    const detach = attachQueryPersistence(queryClient, reloadedStore);
    const putsBeforeHydrate = idb.putCount;

    const result = await hydrateActiveApp({
      store: reloadedStore,
      queryClient,
      app: 'mail',
      timeoutMs: 150,
    });

    expect(result.timedOut).toBe(false);
    expect(result.hydratedCount).toBe(2); // mail folders + shared preferences (NOT mail_html!)
    expect(result.syncSeq).toBe(88n);
    expect(queryClient.getQueryData(mailFoldersKey)).toEqual([{ id: 'inbox', name: 'Inbox' }]);
    expect(queryClient.getQueryState(mailFoldersKey)?.dataUpdatedAt).toBe(123_456);
    expect(getQuerySeq(queryClient, hashKey(mailFoldersKey))).toBe(88n);
    expect(queryClient.getQueryData(prefsKey)).toEqual({ theme: 'calm' });
    // Heavy Mail HTML body stays on disk until demanded (I9) and inactive App (`notes`) stays deferred.
    expect(queryClient.getQueryData(mailHtmlKey)).toBeUndefined();
    expect(queryClient.getQueryData(notesListKey)).toBeUndefined();
    expect((await reloadedStore.getSnapshot(hashKey(mailHtmlKey)))?.data).toEqual({
      id: 'msg_1',
      html: '<p>heavy</p>',
    });
    // Hydration must NOT echo redundant writes back into IndexedDB.
    await reloadedStore.flush();
    expect(idb.putCount).toBe(putsBeforeHydrate);

    // Background hydration warms remaining inactive Apps' core metadata without blocking.
    const bgCount = await hydrateRemainingAppsInBackground({
      store: reloadedStore,
      queryClient,
      excludeApp: 'mail',
    });
    expect(bgCount).toBe(1);
    expect(queryClient.getQueryData(notesListKey)).toEqual({ pages: [{ items: [{ id: 'n1' }] }] });
    detach();
  });

  it('falls through immediately when IndexedDB is empty without waiting 150 ms', async () => {
    vi.useFakeTimers();
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_empty',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const queryClient = new QueryClient();

    const result = await hydrateActiveApp({
      store,
      queryClient,
      app: 'mail',
      timeoutMs: 150,
    });

    expect(result.timedOut).toBe(false);
    expect(result.hydratedCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls through at 150 ms when IndexedDB is slower than 150 ms and never overwrites fresher live data (N2)', async () => {
    vi.useFakeTimers();
    const idb = createFakeIndexedDB();
    const preSeed = createUserCacheStore({
      userID: 'usr_slow',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const foldersKey = ['mail', 'usr_slow', 'folders'] as const;
    await preSeed.putSnapshot({
      queryHash: hashKey(foldersKey),
      queryKey: foldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'stale-disk-folder' }],
      dataUpdatedAt: 1000,
    });
    preSeed.close();

    const gate = deferred<void>();
    idb.openGate = gate.promise;

    const readDone = deferred<void>();
    let readsFinished = 0;
    idb.onReadComplete = () => {
      readsFinished += 1;
      // 1st readonly tx is openDatabase's meta read; 2nd is readAppHydrationBundle.
      if (readsFinished >= 2) readDone.resolve();
    };

    const slowStore = createUserCacheStore({
      userID: 'usr_slow',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const queryClient = new QueryClient();

    let settledResult: Awaited<ReturnType<typeof hydrateActiveApp>> | null = null;
    const promise = hydrateActiveApp({
      store: slowStore,
      queryClient,
      app: 'mail',
      timeoutMs: 150,
    }).then((res) => {
      settledResult = res;
      return res;
    });

    await vi.advanceTimersByTimeAsync(149);
    expect(settledResult).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.hydratedCount).toBe(0);

    // Live network response arrives after the 150 ms fall-through.
    queryClient.setQueryData(foldersKey, [{ id: 'fresh-live-folder' }]);

    // Release slow IDB open and deterministically await the late hydration read!
    idb.openGate = null;
    gate.resolve();
    await readDone.promise;
    await Promise.resolve();

    expect(queryClient.getQueryData(foldersKey)).toEqual([{ id: 'fresh-live-folder' }]);
  });

  it('discards stale hydration snapshots if a wipe occurs while hydration is in flight (I3)', async () => {
    const idb = createFakeIndexedDB();
    const writer = createUserCacheStore({
      userID: 'usr_hydrate_wipe',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const foldersKey = ['mail', 'usr_hydrate_wipe', 'folders'] as const;
    await writer.putSnapshot({
      queryHash: hashKey(foldersKey),
      queryKey: foldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'wiped-folder' }],
      dataUpdatedAt: 1000,
    });
    writer.close();

    const store = createUserCacheStore({
      userID: 'usr_hydrate_wipe',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await store.open();

    const readBarrier = deferred<void>();
    idb.readGate = readBarrier.promise;
    const queryClient = new QueryClient();

    const hydrateP = hydrateActiveApp({ store, queryClient, app: 'mail', timeoutMs: 500 });
    const wipeP = store.wipe();
    idb.readGate = null;
    readBarrier.resolve();

    const res = await hydrateP;
    await wipeP;
    expect(res.hydratedCount).toBe(0);
    expect(queryClient.getQueryData(foldersKey)).toBeUndefined();
  });

  it('gates first paint in startWorkspaceCacheHydration (including lazy runtime load) within 150 ms and bounds sign-out wipe on stalled IDB (I7, N3)', async () => {
    vi.useFakeTimers();
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_lifecycle',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    bindActiveUserCacheStore(store);

    // 1. Slow runtime/IDB load must still release the gate at exactly 150 ms.
    const runtimeGate = deferred<CacheRuntime>();
    const queryClient = new QueryClient();
    const controller = new AbortController();
    let becameReady = false;
    const stop = startWorkspaceCacheHydration({
      userID: 'usr_lifecycle',
      activeApp: 'mail',
      queryClient,
      timeoutMs: 150,
      signal: controller.signal,
      onReady: () => {
        becameReady = true;
      },
      loadRuntime: () => runtimeGate.promise,
    });

    // Inject fake global indexedDB presence only? Because store is bound in `'idb'` mode,
    // check behavior when IDB is unavailable vs stalled open:
    // Actually `isHydrationInstantReady` checks `hasIndexedDB()` — let's stub globalThis.indexedDB
    // cleanly to exercise the real non-instant gate!
    stop();
    controller.abort();
    resetHydratedUsersForTesting();

    const prevIDB = globalThis.indexedDB;
    Object.defineProperty(globalThis, 'indexedDB', { value: idb.factory, configurable: true });
    try {
      becameReady = false;
      const ctrl2 = new AbortController();
      const stop2 = startWorkspaceCacheHydration({
        userID: 'usr_lifecycle',
        activeApp: 'mail',
        queryClient,
        timeoutMs: 150,
        signal: ctrl2.signal,
        onReady: () => {
          becameReady = true;
        },
        loadRuntime: () => runtimeGate.promise,
      });

      await vi.advanceTimersByTimeAsync(149);
      expect(becameReady).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(becameReady).toBe(true);
      stop2();
      ctrl2.abort();

      // 2. Sign-out wipe must not hang when IndexedDB open is stalled (I7).
      const stalledIdb = createFakeIndexedDB();
      stalledIdb.openGate = deferred<void>().promise;
      const stalledStore = createUserCacheStore({
        userID: 'usr_signout_hang',
        indexedDB: stalledIdb.factory,
      });
      bindActiveUserCacheStore(stalledStore);

      let wipeFinished = false;
      const signOutWipe = wipeUserCacheBounded('usr_signout_hang', 500).then(() => {
        wipeFinished = true;
      });
      await vi.advanceTimersByTimeAsync(499);
      expect(wipeFinished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await signOutWipe;
      expect(wipeFinished).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', { value: prevIDB, configurable: true });
    }
  });

  it('persists eligible App queries (including Blobs & Mail HTML tiers) and ignores transient/GC/other-user queries', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_persist',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const queryClient = new QueryClient();
    const detach = attachQueryPersistence(queryClient, store);

    const htmlKey = ['mail', 'usr_persist', 'message-html', 'msg_1', 'blocked'] as const;
    queryClient.setQueryData(htmlKey, { id: 'msg_1', html: '<p>Hi</p>' });

    const thumbKey = [
      'drive',
      'thumbnail',
      'usr_persist',
      'drv_1',
      false,
      '2026-12-24',
      123,
    ] as const;
    const thumbBlob = new Blob(['img-bytes'], { type: 'image/webp' });
    queryClient.setQueryData(thumbKey, thumbBlob);

    const retryThumbKey = [
      'drive',
      'thumbnail',
      'usr_persist',
      'drv_2',
      false,
      '2026-12-24',
      456,
    ] as const;
    queryClient.setQueryData(retryThumbKey, { retryAfter: 2 });

    const searchKey = ['mail', 'usr_persist', 'search', 'invoice'] as const;
    queryClient.setQueryData(searchKey, { items: [] });
    const otherUserKey = ['mail', 'usr_other', 'folders'] as const;
    queryClient.setQueryData(otherUserKey, [{ id: 'other' }]);
    const sessionKey = ['session', 'profile'] as const;
    queryClient.setQueryData(sessionKey, { id: 'usr_persist' });

    await store.flush();

    const htmlSnap = await store.getSnapshot(hashKey(htmlKey));
    expect(htmlSnap?.tier).toBe('mail_html');
    expect(htmlSnap?.app).toBe('mail');

    const thumbSnap = await store.getSnapshot(hashKey(thumbKey));
    expect(thumbSnap?.tier).toBe('drive_thumbnail');
    expect(thumbSnap?.data).toBeInstanceOf(Blob);

    expect(await store.getSnapshot(hashKey(retryThumbKey))).toBeUndefined();
    expect(await store.getSnapshot(hashKey(searchKey))).toBeUndefined();
    expect(await store.getSnapshot(hashKey(otherUserKey))).toBeUndefined();
    expect(await store.getSnapshot(hashKey(sessionKey))).toBeUndefined();

    queryClient.removeQueries({ queryKey: htmlKey });
    await store.flush();
    expect(await store.getSnapshot(hashKey(htmlKey))).toBeDefined();

    detach();
  });

  it('does not resurrect stale inactive-App snapshots deleted by concurrent delta catch-up during background hydration', async () => {
    const idb = createFakeIndexedDB();
    const seedStore = createUserCacheStore({
      userID: 'usr_cal_race',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const calendarsKey = ['calendar', 'usr_cal_race', 'calendars'] as const;
    await seedStore.putSnapshot({
      queryHash: hashKey(calendarsKey),
      queryKey: calendarsKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: [{ id: 'cal_1', read_only: false }],
      dataUpdatedAt: Date.now() - 10_000,
      seq: 10n,
    });
    await seedStore.setSyncSeq(10n);
    await seedStore.flush();
    seedStore.close();

    const reloadedStore = createUserCacheStore({
      userID: 'usr_cal_race',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await reloadedStore.open();
    const queryClient = new QueryClient();

    // Queue a surgical catch-up delete + syncSeq advance (without awaiting flush yet),
    // then immediately kick off background hydration. readAppHydrationBundle must drain
    // writeQueue so the deleted pre-catch-up snapshot is never hydrated into QueryClient.
    void reloadedStore.deleteSnapshot(hashKey(calendarsKey));
    void reloadedStore.setSyncSeq(11n);

    const hydrated = await hydrateRemainingAppsInBackground({
      store: reloadedStore,
      queryClient,
      excludeApp: 'mail',
    });

    expect(hydrated).toBe(0);
    expect(queryClient.getQueryData(calendarsKey)).toBeUndefined();
    reloadedStore.close();
  });
});
