import { hashKey, QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { getQuerySeq } from '../api/query-seq';
import { createUserCacheStore } from '../cache/idb-store';
import { hydrateActiveApp, hydrateRemainingAppsInBackground } from '../cache/query-persistence';
import { createFakeIndexedDB } from '../cache/test-idb';
import type { CapabilitiesData, PreferencesData } from '../cache/warmup-types';
import { createWorkspaceSessionHost, getWorkspaceSessionHostBridge } from './host';
import type { DispatcherRuntimeModule, SessionRuntimeModule, WarmupRuntimeModule } from './ports';
import {
  useIsSyncLeader,
  useNoteRefresh,
  useSyncRole,
  useWorkspaceSession,
  WorkspaceSessionProvider,
} from './react';
import { createSessionRuntimeModule } from './runtime';
import {
  createFakeBrowserPlatform,
  createFakeMultiHostEnv,
  deferred,
  flushMicrotasks,
} from './test-helpers';

const MiB = 1024 * 1024;

describe('Suite 2: Cold-reload hydration gate, two-stage lazy loading, chunk retry, and StrictMode', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    vi.useRealTimers();
  });

  it('hydrates only active-App core_metadata in Stage 1 via session/runtime, runs Stage 2a dispatcher in parallel, hydrates remaining Apps on idle, and defers Stage 2b warm-up until rAF or hidden-tab visibilitychange (I9)', async () => {
    vi.useFakeTimers();
    const idb = createFakeIndexedDB();
    const userID = 'usr_warm_i9';

    // Seed warm IndexedDB cache as from a prior session.
    const writer = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const mailFoldersKey = ['mail', userID, 'folders'] as const;
    const mailHtmlKey = ['mail', userID, 'message-html', 'msg_1', 'blocked'] as const;
    const prefsKey = ['settings', 'preferences', userID] as const;
    const notesListKey = ['notes', userID, 'list', { view: 'all' }] as const;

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

    // Capture rAF and idle callbacks deterministically so we can prove exact staging order.
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const idleCallbacks = new Map<number, IdleRequestCallback>();
    let cbID = 0;

    const basePlatform = createFakeBrowserPlatform({ idb });
    const platform = {
      ...basePlatform.port,
      requestAnimationFrame(cb: FrameRequestCallback) {
        const id = ++cbID;
        rafCallbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id: number) {
        rafCallbacks.delete(id);
      },
      requestIdleCallback(cb: IdleRequestCallback) {
        const id = ++cbID;
        idleCallbacks.set(id, cb);
        return id;
      },
      cancelIdleCallback(id: number) {
        idleCallbacks.delete(id);
      },
    };

    // Hold Stage 2a dispatcher behind a gate to prove Stage 1 hydration does NOT wait for it.
    const dispatcherGate = deferred<DispatcherRuntimeModule>();
    const warmupStarts = vi.fn();
    let dispatcherLoads = 0;
    let warmupLoads = 0;

    const runtimeModule = createSessionRuntimeModule({
      loadDispatcher: () => {
        dispatcherLoads += 1;
        return dispatcherGate.promise;
      },
      loadWarmup: async () => {
        warmupLoads += 1;
        return {
          createWarmupScheduler: () => ({
            start: warmupStarts,
            stop: vi.fn(),
            notifyNavigation: vi.fn(),
            enqueue: vi.fn(),
            getStats: () => ({
              running: true,
              activeApp: 'mail',
              pendingCount: 0,
              inFlightTasks: 0,
              inFlightRequests: 0,
              completedCount: 0,
              skippedBodyCount: 0,
            }),
            whenIdle: async () => {},
          }),
        };
      },
    });

    const host = createWorkspaceSessionHost({
      platform,
      runtimeEngine: { loadRuntime: async () => runtimeModule },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(
      () => host.resetForTesting(),
      () => queryClient.clear(),
    );

    const session = host.openSession({
      userID,
      initialActiveApp: 'mail',
      transport: { queryClient, createWarmupTasks: () => [] },
    });

    expect(session.getSnapshot().hydrationReady).toBe(false);
    const putsBeforeHydrate = idb.putCount;

    session.start();
    await flushMicrotasks(40);

    // Stage 1 hydrated active App + shared core_metadata immediately WITHOUT waiting on Stage 2a dispatcher!
    expect(dispatcherLoads).toBe(1);
    expect(session.getSnapshot().hydrationReady).toBe(true);
    expect(queryClient.getQueryData(mailFoldersKey)).toEqual([{ id: 'inbox', name: 'Inbox' }]);
    expect(queryClient.getQueryState(mailFoldersKey)?.dataUpdatedAt).toBe(123_456);
    expect(getQuerySeq(queryClient, hashKey(mailFoldersKey))).toBe(88n);
    expect(queryClient.getQueryData(prefsKey)).toEqual({ theme: 'calm' });

    // Heavy Mail HTML body and inactive Notes App stay deferred on disk (I9).
    expect(queryClient.getQueryData(mailHtmlKey)).toBeUndefined();
    expect(queryClient.getQueryData(notesListKey)).toBeUndefined();
    const activeStore = getWorkspaceSessionHostBridge(host).getActiveStore()!;
    expect((await activeStore.getSnapshot(hashKey(mailHtmlKey)))?.data).toEqual({
      id: 'msg_1',
      html: '<p>heavy</p>',
    });

    // Hydration must NOT echo redundant writes back into IndexedDB.
    await activeStore.flush();
    expect(idb.putCount).toBe(putsBeforeHydrate);

    // Stage 2b warm-up is deferred until frame 1 rAF fires; idle background hydration is queued.
    expect(warmupLoads).toBe(0);
    expect(rafCallbacks.size).toBe(1);
    expect(idleCallbacks.size).toBe(1);

    // Fire idle callback -> background hydration warms inactive Notes App.
    for (const cb of [...idleCallbacks.values()]) {
      cb({ didTimeout: false, timeRemaining: () => 50 });
    }
    idleCallbacks.clear();
    await flushMicrotasks(120);
    expect(queryClient.getQueryData(notesListKey)).toEqual({ pages: [{ items: [{ id: 'n1' }] }] });
    expect(warmupLoads).toBe(0);

    // Fire frame 1 rAF -> Stage 2b warm-up loads and starts!
    for (const cb of [...rafCallbacks.values()]) cb(16);
    rafCallbacks.clear();
    await flushMicrotasks(20);
    expect(warmupLoads).toBe(1);
    expect(warmupStarts).toHaveBeenCalledTimes(1);

    // Hidden-tab visibilitychange fallback: if tab becomes hidden before rAF fires, Stage 2b boots via timer!
    const rafHidden = new Map<number, FrameRequestCallback>();
    const hiddenBase = createFakeBrowserPlatform({ idb, initialHidden: false });
    const hiddenPlatform = {
      ...hiddenBase.port,
      requestAnimationFrame(cb: FrameRequestCallback) {
        const id = ++cbID;
        rafHidden.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id: number) {
        rafHidden.delete(id);
      },
    };
    let hiddenWarmupLoads = 0;
    const hiddenHost = createWorkspaceSessionHost({
      platform: hiddenPlatform,
      runtimeEngine: {
        loadRuntime: async () =>
          createSessionRuntimeModule({
            loadDispatcher: () => dispatcherGate.promise,
            loadWarmup: async () => {
              hiddenWarmupLoads += 1;
              return {
                createWarmupScheduler: () => ({
                  start: vi.fn(),
                  stop: vi.fn(),
                  notifyNavigation: vi.fn(),
                  enqueue: vi.fn(),
                  getStats: () => ({
                    running: true,
                    activeApp: 'mail',
                    pendingCount: 0,
                    inFlightTasks: 0,
                    inFlightRequests: 0,
                    completedCount: 0,
                    skippedBodyCount: 0,
                  }),
                  whenIdle: async () => {},
                }),
              };
            },
          }),
      },
    });
    const hiddenQC = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(
      () => hiddenHost.resetForTesting(),
      () => hiddenQC.clear(),
    );
    const hiddenSession = hiddenHost.openSession({
      userID: 'usr_hidden_raf',
      initialActiveApp: 'mail',
      transport: { queryClient: hiddenQC, createWarmupTasks: () => [] },
    });
    hiddenSession.start();
    await flushMicrotasks(40);
    expect(hiddenSession.getSnapshot().hydrationReady).toBe(true);
    expect(hiddenWarmupLoads).toBe(0);
    expect(rafHidden.size).toBe(1);

    // Tab becomes hidden before rAF fires -> visibilitychange cancels rAF and boots warm-up via timer.
    hiddenBase.fireVisibilityChange(true);
    expect(rafHidden.size).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(20);
    expect(hiddenWarmupLoads).toBe(1);

    // Default RuntimeEnginePort (`() => import('./runtime')`) wires Stage 1 + Stage 2a + Stage 2b cleanly.
    const defaultEnv = createFakeMultiHostEnv();
    cleanups.push(() => defaultEnv.cleanup());
    const defaultTab = defaultEnv.createTab();
    const defaultHost = createWorkspaceSessionHost({ platform: defaultTab.platform.port });
    cleanups.push(() => defaultHost.resetForTesting());
    const defaultSession = defaultHost.openSession({
      userID: 'usr_default_runtime',
      initialActiveApp: 'mail',
      transport: defaultTab.transport,
    });
    defaultSession.start();
    await flushMicrotasks(60);
    expect(defaultSession.getSnapshot().hydrationReady).toBe(true);
    expect(defaultTab.stream.handles).toHaveLength(1);
    defaultTab.stream.handles[0]!.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(40);
    expect(defaultSession.getConnectionStatus()).toBe('connected');
    expect(defaultSession.isLeader()).toBe(true);
  });

  it('falls through immediately without waiting 150 ms on empty IDB, disabled cache, RAM-only empty store, or unavailable IndexedDB', async () => {
    vi.useFakeTimers();

    // 1. Empty IndexedDB settles in microtasks and clears the 150 ms gate timer immediately.
    const emptyIdb = createFakeIndexedDB();
    const emptyStore = createUserCacheStore({
      userID: 'usr_empty_direct',
      indexedDB: emptyIdb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => emptyStore.close());
    const directRes = await hydrateActiveApp({
      store: emptyStore,
      queryClient: new QueryClient(),
      app: 'mail',
      timeoutMs: 150,
    });
    expect(directRes.timedOut).toBe(false);
    expect(directRes.hydratedCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const tabEmpty = env.createTab();
    const sessionEmpty = tabEmpty.openSession({
      userID: 'usr_empty_idb',
      initialActiveApp: 'mail',
    });
    sessionEmpty.start();
    await flushMicrotasks(40);
    expect(sessionEmpty.getSnapshot().hydrationReady).toBe(true);

    // 2. Shared Device / disabled cache is synchronously ready without starting a 150 ms gate.
    const tabDisabled = env.createTab();
    const sessionDisabled = tabDisabled.openSession({
      userID: 'usr_disabled_cache',
      initialActiveApp: 'mail',
      isSharedDevice: true,
    });
    expect(sessionDisabled.getSnapshot().hydrationReady).toBe(true);

    // 3. IndexedDB unavailable (`indexedDB: null`) is synchronously ready.
    const noIdbPlatform = createFakeBrowserPlatform({ idb: null });
    const hostNoIdb = createWorkspaceSessionHost({
      platform: noIdbPlatform.port,
      runtimeEngine: tabEmpty.runtime.port,
    });
    cleanups.push(() => hostNoIdb.resetForTesting());
    const sessionNoIdb = hostNoIdb.openSession({
      userID: 'usr_no_idb',
      initialActiveApp: 'mail',
      transport: { queryClient: new QueryClient() },
    });
    expect(sessionNoIdb.getSnapshot().hydrationReady).toBe(true);

    // 4. Empty RAM-only store is synchronously ready.
    const tabRam = env.createTab();
    const ramStore = createUserCacheStore({
      userID: 'usr_ram_only',
      indexedDB: null,
    });
    cleanups.push(() => ramStore.close());
    getWorkspaceSessionHostBridge(tabRam.host).bindActiveStore(ramStore);
    const sessionRam = tabRam.openSession({
      userID: 'usr_ram_only',
      initialActiveApp: 'mail',
    });
    expect(sessionRam.getSnapshot().hydrationReady).toBe(true);
  });

  it('falls through at exactly 150 ms on slow runtime load or slow IndexedDB open and never overwrites fresher live data (N2)', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    // 1. Slow runtime chunk load releases hydration gate at exactly 150 ms (not 149 ms).
    const runtimeGate = deferred<SessionRuntimeModule>();
    const tabSlowRuntime = env.createTab({
      loadRuntime: () => runtimeGate.promise,
    });
    const sessionSlowRt = tabSlowRuntime.openSession({
      userID: 'usr_slow_rt',
      initialActiveApp: 'mail',
    });
    sessionSlowRt.start();
    await vi.advanceTimersByTimeAsync(149);
    expect(sessionSlowRt.getSnapshot().hydrationReady).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessionSlowRt.getSnapshot().hydrationReady).toBe(true);

    // 2. Slow IndexedDB open releases gate at exactly 150 ms and never overwrites fresher live data.
    const userID = 'usr_slow_idb';
    const foldersKey = ['mail', userID, 'folders'] as const;
    const preSeed = createUserCacheStore({
      userID,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await preSeed.putSnapshot({
      queryHash: hashKey(foldersKey),
      queryKey: foldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'stale-disk-folder' }],
      dataUpdatedAt: 1000,
    });
    preSeed.close();

    const openGate = deferred<void>();
    env.idb.openGate = openGate.promise;
    const readDone = deferred<void>();
    let readsFinished = 0;
    env.idb.onReadComplete = () => {
      readsFinished += 1;
      if (readsFinished >= 2) readDone.resolve();
    };

    const tabSlowIdb = env.createTab();
    const sessionSlowIdb = tabSlowIdb.openSession({
      userID,
      initialActiveApp: 'mail',
    });
    sessionSlowIdb.start();

    await vi.advanceTimersByTimeAsync(149);
    expect(sessionSlowIdb.getSnapshot().hydrationReady).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(sessionSlowIdb.getSnapshot().hydrationReady).toBe(true);

    // Live network response arrives after the 150 ms fall-through.
    tabSlowIdb.queryClient.setQueryData(foldersKey, [{ id: 'fresh-live-folder' }]);

    // Release slow IDB open and deterministically wait for the late read to complete.
    env.idb.openGate = null;
    openGate.resolve();
    await readDone.promise;
    await flushMicrotasks(20);

    expect(tabSlowIdb.queryClient.getQueryData(foldersKey)).toEqual([{ id: 'fresh-live-folder' }]);
  });

  it('discards stale hydration snapshots if a wipe occurs while hydration is in flight (I3)', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_hydrate_wipe';
    const foldersKey = ['mail', userID, 'folders'] as const;

    const writer = createUserCacheStore({
      userID,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await writer.putSnapshot({
      queryHash: hashKey(foldersKey),
      queryKey: foldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'wiped-folder' }],
      dataUpdatedAt: 1000,
    });
    writer.close();

    const tab = env.createTab();
    const readBarrier = deferred<void>();
    // Pre-open the store so openDatabase meta read finishes, then block the hydration bundle read.
    const store = createUserCacheStore({
      userID,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await store.open();
    getWorkspaceSessionHostBridge(tab.host).bindActiveStore(store);

    env.idb.readGate = readBarrier.promise;
    const session = tab.openSession({
      userID,
      initialActiveApp: 'mail',
      hydrationTimeoutMs: 500,
    });
    session.start();
    await flushMicrotasks(20);

    const wipeP = session.clearDeviceCache({ disableCache: false });
    env.idb.readGate = null;
    readBarrier.resolve();

    await wipeP;
    await flushMicrotasks(30);

    expect(tab.queryClient.getQueryData(foldersKey)).toBeUndefined();
  });

  it('drains store.flush() and checks syncSeq during background hydration so delta-deleted inactive-App snapshots are never resurrected', async () => {
    const idb = createFakeIndexedDB();
    const userID = 'usr_bg_seq_guard';
    const calendarsKey = ['calendar', userID, 'calendars'] as const;

    const seedStore = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await seedStore.putSnapshot({
      queryHash: hashKey(calendarsKey),
      queryKey: calendarsKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: [{ id: 'cal_1', read_only: false }],
      dataUpdatedAt: 1_700_000_000_000,
      seq: 10n,
    });
    await seedStore.setSyncSeq(10n);
    await seedStore.flush();
    seedStore.close();

    // Case 1: Un-flushed surgical deleteSnapshot + setSyncSeq(11n) queued right before background hydration.
    const reloadedStore = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => reloadedStore.close());
    await reloadedStore.open();
    const qc1 = new QueryClient();

    void reloadedStore.deleteSnapshot(hashKey(calendarsKey));
    void reloadedStore.setSyncSeq(11n);

    const hydrated1 = await hydrateRemainingAppsInBackground({
      store: reloadedStore,
      queryClient: qc1,
      excludeApp: 'mail',
    });
    expect(hydrated1).toBe(0);
    expect(qc1.getQueryData(calendarsKey)).toBeUndefined();

    // Case 2: Re-seed seq=10n, pause IDB read while background hydration is in flight, and advance syncSeq=12n
    // before store.flush() completes -> syncSeq > bundle.syncSeq guard skips stale bundle!
    await reloadedStore.putSnapshot({
      queryHash: hashKey(calendarsKey),
      queryKey: calendarsKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: [{ id: 'cal_stale', read_only: false }],
      dataUpdatedAt: 1_700_000_000_000,
      seq: 10n,
    });
    await reloadedStore.setSyncSeq(10n);
    await reloadedStore.flush();

    const store2 = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => store2.close());
    await store2.open();
    const qc2 = new QueryClient();

    // Concurrent delta catch-up advances syncSeq right after readAppHydrationBundle returns
    // (before hydrateRemainingAppsInBackground drains store.flush() and compares syncSeq).
    let injectedSeqAdvance = false;
    const origFlush = store2.flush;
    const wrappedStore: typeof store2 = {
      ...store2,
      flush() {
        if (!injectedSeqAdvance) {
          injectedSeqAdvance = true;
          void store2.setSyncSeq(12n);
        }
        return origFlush();
      },
    };
    const hydrated2 = await hydrateRemainingAppsInBackground({
      store: wrappedStore,
      queryClient: qc2,
      excludeApp: 'mail',
    });
    await store2.flush();
    expect(hydrated2).toBe(0);
    expect(qc2.getQueryData(calendarsKey)).toBeUndefined();
  });

  it('persists eligible App queries (including Blobs & Mail HTML tiers) and ignores transient, search, other-user, session, and GC removals', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_persist_rules';
    const tab = env.createTab();
    const session = tab.openSession({ userID, initialActiveApp: 'mail' });
    session.start();
    await flushMicrotasks(40);
    tab.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks(20);
    expect(session.isLeader()).toBe(true);

    const store = getWorkspaceSessionHostBridge(tab.host).getActiveStore()!;

    const htmlKey = ['mail', userID, 'message-html', 'msg_1', 'blocked'] as const;
    tab.queryClient.setQueryData(htmlKey, { id: 'msg_1', html: '<p>Hi</p>' });

    const thumbKey = ['drive', 'thumbnail', userID, 'drv_1', false, '2026-12-24', 123] as const;
    const thumbBlob = new Blob(['img-bytes'], { type: 'image/webp' });
    tab.queryClient.setQueryData(thumbKey, thumbBlob);

    const retryThumbKey = [
      'drive',
      'thumbnail',
      userID,
      'drv_2',
      false,
      '2026-12-24',
      456,
    ] as const;
    tab.queryClient.setQueryData(retryThumbKey, { retryAfter: 2 });

    const searchKey = ['mail', userID, 'search', 'invoice'] as const;
    tab.queryClient.setQueryData(searchKey, { items: [] });

    const otherUserKey = ['mail', 'usr_other', 'folders'] as const;
    tab.queryClient.setQueryData(otherUserKey, [{ id: 'other' }]);

    const sessionKey = ['session', 'profile'] as const;
    tab.queryClient.setQueryData(sessionKey, { id: userID });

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

    // QueryClient GC removal does not delete the persisted IDB snapshot.
    tab.queryClient.removeQueries({ queryKey: htmlKey });
    await store.flush();
    expect(await store.getSnapshot(hashKey(htmlKey))).toBeDefined();
  });

  it('releases the 150 ms gate immediately on outer runtime chunk failure, retries with 1 s -> 30 s exponential backoff, and heals immediately on online', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    let failRuntime = true;
    const tab = env.createTab();
    tab.runtime.setLoadRuntime(() =>
      failRuntime
        ? Promise.reject(new Error('Outer runtime chunk failed'))
        : Promise.resolve(tab.runtime.module),
    );

    const session = tab.openSession({
      userID: 'usr_outer_retry',
      initialActiveApp: 'mail',
    });
    expect(session.getSnapshot().hydrationReady).toBe(false);

    session.start();
    await flushMicrotasks(20);

    // Immediate gate release (did not wait 150 ms!) and status becomes 'reconnecting'.
    expect(tab.runtime.loadRuntimeCalls).toBe(1);
    expect(session.getSnapshot().hydrationReady).toBe(true);
    expect(session.getConnectionStatus()).toBe('reconnecting');

    // Verify exact exponential backoff: 1 s -> 2 s -> 4 s -> 8 s -> 16 s -> 30 s -> 30 s.
    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i]!;
      const callsBefore = tab.runtime.loadRuntimeCalls;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(tab.runtime.loadRuntimeCalls).toBe(callsBefore);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks(20);
      expect(tab.runtime.loadRuntimeCalls).toBe(callsBefore + 1);
      expect(session.getConnectionStatus()).toBe('reconnecting');
    }

    // Browser comes back online mid-backoff -> immediate retry without waiting 30 s!
    failRuntime = false;
    const callsBeforeOnline = tab.runtime.loadRuntimeCalls;
    tab.platform.fireOnline();
    await flushMicrotasks(40);

    expect(tab.runtime.loadRuntimeCalls).toBe(callsBeforeOnline + 1);
    expect(tab.stream.handles).toHaveLength(1);
    tab.stream.handles[0]!.open({ latestSeq: 10n });
    await flushMicrotasks(20);
    expect(session.getConnectionStatus()).toBe('connected');
    expect(session.isLeader()).toBe(true);
  });

  it('releases the 150 ms gate immediately on inner dispatcher chunk failure, retries with 1 s -> 30 s backoff, and heals immediately on online (migrated delta-sync.test.ts:1622)', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    // Part A: Direct migrated regression — 1 failure sets 'reconnecting', releases slow hydration gate immediately,
    // retries at exactly 1000 ms, calls start(), and connects.
    const openGate = deferred<void>();
    env.idb.openGate = openGate.promise;
    const tabA = env.createTab();
    let dispatcherAttemptA = 0;
    const realStart = vi.fn();
    tabA.runtime.setLoadDispatcher(async () => {
      dispatcherAttemptA += 1;
      if (dispatcherAttemptA === 1) throw new Error('Network chunk load error');
      return {
        createWorkspaceEventDispatcher: () => ({
          userID: 'usr_disp_retry_a',
          getStatus: () => 'connected' as const,
          subscribeStatus: () => () => {},
          getRole: () => 'leader' as const,
          isLeader: () => true,
          subscribeRole: () => () => {},
          broadcastCachePatch: () => {},
          subscribeCachePatch: () => () => {},
          broadcastCacheDisabledWipe: () => {},
          subscribeCacheDisabledWipe: () => () => {},
          subscribeNoteRefresh: () => () => {},
          start: realStart,
          stop: () => {},
        }),
      };
    });

    const sessionA = tabA.openSession({
      userID: 'usr_disp_retry_a',
      initialActiveApp: 'mail',
    });
    expect(sessionA.getSnapshot().hydrationReady).toBe(false);
    sessionA.start();
    await flushMicrotasks(20);

    // Even though IDB open is still blocked, inner dispatcher failure released the 150 ms gate immediately!
    expect(dispatcherAttemptA).toBe(1);
    expect(sessionA.getSnapshot().hydrationReady).toBe(true);
    expect(sessionA.getConnectionStatus()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(999);
    expect(dispatcherAttemptA).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks(20);

    expect(dispatcherAttemptA).toBe(2);
    expect(realStart).toHaveBeenCalledTimes(1);
    expect(sessionA.getConnectionStatus()).toBe('connected');

    env.idb.openGate = null;
    openGate.resolve();

    // Part B: Exponential backoff 1 s -> 30 s cap + immediate 'online' recovery on real dispatcher.
    const tabB = env.createTab();
    let failDispatcherB = true;
    let dispatcherCallsB = 0;
    tabB.runtime.setLoadDispatcher(async () => {
      dispatcherCallsB += 1;
      if (failDispatcherB) throw new Error('Dispatcher chunk offline');
      return import('../realtime/dispatcher');
    });

    const sessionB = tabB.openSession({
      userID: 'usr_disp_retry_b',
      initialActiveApp: 'mail',
    });
    sessionB.start();
    await flushMicrotasks(20);
    expect(dispatcherCallsB).toBe(1);
    expect(sessionB.getConnectionStatus()).toBe('reconnecting');

    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const before = dispatcherCallsB;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(dispatcherCallsB).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks(20);
      expect(dispatcherCallsB).toBe(before + 1);
    }

    failDispatcherB = false;
    const beforeOnline = dispatcherCallsB;
    tabB.platform.fireOnline();
    await flushMicrotasks(40);
    expect(dispatcherCallsB).toBe(beforeOnline + 1);
    expect(tabB.stream.handles).toHaveLength(1);
    tabB.stream.handles[0]!.open({ latestSeq: 5n });
    await flushMicrotasks(20);
    expect(sessionB.getConnectionStatus()).toBe('connected');
  });

  it('treats Stage 2b cache/warmup chunk failure as non-fatal and recovers on next navigation or online event', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    // Case 1: Recovery on next navigation.
    const tabNav = env.createTab();
    let failWarmupNav = true;
    const navWarmupStart = vi.fn();
    const navWarmupNotify = vi.fn();
    tabNav.runtime.setLoadWarmup(async (): Promise<WarmupRuntimeModule> => {
      if (failWarmupNav) throw new Error('Warmup chunk load error');
      return {
        createWarmupScheduler: () => ({
          start: navWarmupStart,
          stop: vi.fn(),
          notifyNavigation: navWarmupNotify,
          enqueue: vi.fn(),
          getStats: () => ({
            running: true,
            activeApp: 'calendar',
            pendingCount: 0,
            inFlightTasks: 0,
            inFlightRequests: 0,
            completedCount: 0,
            skippedBodyCount: 0,
          }),
          whenIdle: async () => {},
        }),
      };
    });

    const sessionNav = tabNav.openSession({
      userID: 'usr_warmup_nav',
      initialActiveApp: 'mail',
    });
    sessionNav.start();
    await flushMicrotasks(40);
    tabNav.stream.handles[0]!.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(20);

    // Warmup failed non-fatally: hydration and live SSE remain completely healthy.
    expect(tabNav.runtime.loadWarmupCalls).toBe(1);
    expect(navWarmupStart).toHaveBeenCalledTimes(0);
    expect(sessionNav.getSnapshot().hydrationReady).toBe(true);
    expect(sessionNav.getConnectionStatus()).toBe('connected');
    expect(sessionNav.isLeader()).toBe(true);

    // Next navigation retries Stage 2b warm-up and starts it cleanly!
    failWarmupNav = false;
    sessionNav.notifyNavigation('calendar', '/calendar');
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(20);
    expect(tabNav.runtime.loadWarmupCalls).toBe(2);
    expect(navWarmupStart).toHaveBeenCalledTimes(1);

    // Subsequent navigation forwards to the live warm-up scheduler.
    sessionNav.notifyNavigation('tasks', '/tasks');
    expect(navWarmupNotify).toHaveBeenCalledWith('tasks');

    // Case 2: Recovery on browser 'online' event.
    const tabOnline = env.createTab();
    let failWarmupOnline = true;
    const onlineWarmupStart = vi.fn();
    tabOnline.runtime.setLoadWarmup(async (): Promise<WarmupRuntimeModule> => {
      if (failWarmupOnline) throw new Error('Warmup offline');
      return {
        createWarmupScheduler: () => ({
          start: onlineWarmupStart,
          stop: vi.fn(),
          notifyNavigation: vi.fn(),
          enqueue: vi.fn(),
          getStats: () => ({
            running: true,
            activeApp: 'mail',
            pendingCount: 0,
            inFlightTasks: 0,
            inFlightRequests: 0,
            completedCount: 0,
            skippedBodyCount: 0,
          }),
          whenIdle: async () => {},
        }),
      };
    });

    const sessionOnline = tabOnline.openSession({
      userID: 'usr_warmup_online',
      initialActiveApp: 'mail',
    });
    sessionOnline.start();
    await flushMicrotasks(40);
    tabOnline.stream.handles[0]!.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(20);
    expect(tabOnline.runtime.loadWarmupCalls).toBe(1);
    expect(onlineWarmupStart).toHaveBeenCalledTimes(0);

    failWarmupOnline = false;
    tabOnline.platform.fireOnline();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks(20);
    expect(tabOnline.runtime.loadWarmupCalls).toBe(2);
    expect(onlineWarmupStart).toHaveBeenCalledTimes(1);
  });

  it('survives React 19 StrictMode mount -> unmount -> remount reversibly and exposes thin React hooks with safe provider defaults', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_strictmode';
    const foldersKey = ['mail', userID, 'folders'] as const;

    // Seed warm cache so mount 1 must wait on hydration.
    const seed = createUserCacheStore({
      userID,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await seed.putSnapshot({
      queryHash: hashKey(foldersKey),
      queryKey: foldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox' }],
      dataUpdatedAt: 50_000,
    });
    seed.close();

    // Pause IDB open during mount 1 so StrictMode unmount aborts an unsettled hydration.
    const openGate = deferred<void>();
    env.idb.openGate = openGate.promise;

    const tab = env.createTab();
    const session = tab.openSession({
      userID,
      initialActiveApp: 'mail',
    });

    const snapshots: Array<ReturnType<typeof session.getSnapshot>> = [];
    const unsubSnap = session.subscribe(() => snapshots.push(session.getSnapshot()));
    const noteRefreshes: boolean[] = [];
    const unsubNote = session.subscribeNoteRefresh('note_strict', (reconnect) => {
      noteRefreshes.push(reconnect);
    });
    cleanups.push(unsubSnap, unsubNote);

    // Mount 1 -> Unmount before hydration settles.
    session.start();
    await flushMicrotasks(15);
    expect(session.getSnapshot().hydrationReady).toBe(false);

    session.stop();
    await flushMicrotasks(15);

    // Unmount aborted unsettled hydration without prematurely marking hydrationReady.
    expect(session.getSnapshot().hydrationReady).toBe(false);
    expect(env.locks.totalHeldCount()).toBe(0);

    // Remount (start again) after releasing openGate -> restarts hydration, re-acquires leader lock,
    // keeps external subscribers & noteRefreshListeners intact!
    env.idb.openGate = null;
    openGate.resolve();

    session.start();
    await flushMicrotasks(40);
    expect(session.getSnapshot().hydrationReady).toBe(true);
    expect(tab.queryClient.getQueryData(foldersKey)).toEqual([{ id: 'inbox' }]);
    expect(session.isLeader()).toBe(true);
    expect(snapshots.length).toBeGreaterThan(0);

    const activeHandle = tab.stream.handles[tab.stream.handles.length - 1]!;
    activeHandle.open({ latestSeq: 20n });
    await flushMicrotasks(10);
    expect(session.getConnectionStatus()).toBe('connected');

    // Surviving noteRefreshListener still receives live SSE item.changed for 'note_strict'.
    activeHandle.emit(
      'item.changed',
      { pillar: 'notes', resource_type: 'note', resource_id: 'note_strict', op: 'upsert' },
      '21',
    );
    await flushMicrotasks(10);
    expect(noteRefreshes.length).toBeGreaterThanOrEqual(1);

    // Second StrictMode cycle AFTER leader election: stop() suspends & releases lock; remount re-elects cleanly!
    session.stop();
    await flushMicrotasks(10);
    expect(session.getRole()).toBe('suspended');
    expect(session.isLeader()).toBe(false);
    expect(env.locks.totalHeldCount()).toBe(0);

    session.start();
    await flushMicrotasks(40);
    expect(session.isLeader()).toBe(true);
    expect(session.getRole()).toBe('leader');

    // Shared Device Session lockout must survive stop() -> start() intact!
    const sharedTab = env.createTab();
    const sharedSession = sharedTab.openSession({
      userID: 'usr_strict_shared',
      isSharedDevice: true,
    });
    expect(sharedSession.isStorageAllowed()).toBe(false);
    sharedSession.start();
    await flushMicrotasks(20);
    sharedSession.stop();
    sharedSession.start();
    await flushMicrotasks(20);
    expect(sharedSession.isStorageAllowed()).toBe(false);

    // Thin React adapter contract: defaults outside provider + live values inside provider.
    function Probe() {
      const ctxSession = useWorkspaceSession();
      const isLeader = useIsSyncLeader();
      const role = useSyncRole();
      useNoteRefresh('note_strict', () => {});
      return createElement(
        'div',
        null,
        `${ctxSession ? ctxSession.userID : 'none'}|${String(isLeader)}|${role}`,
      );
    }

    expect(renderToStaticMarkup(createElement(Probe))).toBe('<div>none|true|leader</div>');
    expect(
      renderToStaticMarkup(
        createElement(WorkspaceSessionProvider, { value: session }, createElement(Probe)),
      ),
    ).toBe(`<div>${userID}|true|leader</div>`);

    // After stop(), provider reflects suspended / non-leader state.
    session.stop();
    expect(
      renderToStaticMarkup(
        createElement(WorkspaceSessionProvider, { value: session }, createElement(Probe)),
      ),
    ).toBe(`<div>${userID}|false|suspended</div>`);
  });

  it('still background-hydrates the newly navigated App when the user switches Apps mid-hydration', async () => {
    const idb = createFakeIndexedDB();
    const userID = 'usr_mid_hydration_nav';
    const mailFoldersKey = ['mail', userID, 'folders'] as const;
    const calendarsKey = ['calendar', userID, 'calendars'] as const;

    const seed = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await seed.putSnapshot({
      queryHash: hashKey(mailFoldersKey),
      queryKey: mailFoldersKey,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox' }],
      dataUpdatedAt: 10_000,
    });
    await seed.putSnapshot({
      queryHash: hashKey(calendarsKey),
      queryKey: calendarsKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: [{ id: 'cal_work' }],
      dataUpdatedAt: 10_000,
    });
    await seed.flush();
    seed.close();

    const idleCallbacks: IdleRequestCallback[] = [];
    const basePlatform = createFakeBrowserPlatform({ idb });
    const platform = {
      ...basePlatform.port,
      requestIdleCallback(cb: IdleRequestCallback) {
        idleCallbacks.push(cb);
        return idleCallbacks.length;
      },
      cancelIdleCallback() {},
    };

    const readGate = deferred<void>();
    idb.readGate = readGate.promise;

    const host = createWorkspaceSessionHost({
      platform,
      runtimeEngine: {
        loadRuntime: async () =>
          createSessionRuntimeModule({
            loadDispatcher: () => deferred<DispatcherRuntimeModule>().promise,
            loadWarmup: () => deferred<WarmupRuntimeModule>().promise,
          }),
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(
      () => host.resetForTesting(),
      () => queryClient.clear(),
    );

    const session = host.openSession({
      userID,
      initialActiveApp: 'mail',
      transport: { queryClient, createWarmupTasks: () => [] },
    });
    session.start();
    await flushMicrotasks(20);

    // User switches from Mail to Calendar while Mail's active-App hydration is still in flight!
    session.notifyNavigation('calendar', '/calendar');

    idb.readGate = null;
    readGate.resolve();
    await flushMicrotasks(40);

    expect(queryClient.getQueryData(mailFoldersKey)).toEqual([{ id: 'inbox' }]);
    expect(idleCallbacks.length).toBeGreaterThan(0);

    for (const cb of idleCallbacks) cb({ didTimeout: false, timeRemaining: () => 50 });
    await flushMicrotasks(120);

    // Calendar was NOT excluded from background hydration even though activeApp changed mid-await!
    expect(queryClient.getQueryData(calendarsKey)).toEqual([{ id: 'cal_work' }]);
  });

  it('flushes queries fetched before dispatcher leader election once the tab becomes leader', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_pre_leader_flush';
    const foldersKey = ['mail', userID, 'folders'] as const;

    const dispatcherGate = deferred<DispatcherRuntimeModule>();
    const tab = env.createTab({
      loadDispatcher: () => dispatcherGate.promise,
    });
    const session = tab.openSession({
      userID,
      initialActiveApp: 'mail',
    });
    session.start();
    await flushMicrotasks(30);

    // Before dispatcher chunk arrives, tab is still a follower so persistence drops live writes.
    expect(session.isLeader()).toBe(false);
    tab.queryClient.setQueryData(foldersKey, [{ id: 'inbox', unread_count: 3 }]);
    const store = getWorkspaceSessionHostBridge(tab.host).getActiveStore()!;
    await store.flush();
    expect(await store.getSnapshot(hashKey(foldersKey))).toBeUndefined();

    // Dispatcher chunk arrives and elects this tab as leader -> pre-leader query is flushed to IDB!
    dispatcherGate.resolve(await import('../realtime/dispatcher'));
    await flushMicrotasks(60);
    expect(session.isLeader()).toBe(true);
    await store.flush();
    expect((await store.getSnapshot(hashKey(foldersKey)))?.data).toEqual([
      { id: 'inbox', unread_count: 3 },
    ]);
  });

  it('waits for in-flight capabilities and preferences on cold load before running any warm-up tasks', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_cold_warmup_boot_meta';

    const capsGate = deferred<CapabilitiesData>();
    const prefsGate = deferred<PreferencesData>();
    const requestedPaths: string[] = [];
    const getSpy = vi.spyOn(apiClient, 'GET').mockImplementation((async (path: string) => {
      requestedPaths.push(path);
      return {
        data: { items: [] },
        response: new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      };
    }) as typeof apiClient.GET);
    cleanups.push(() => getSpy.mockRestore());

    const tab = env.createTab();
    const capsQuery = tab.queryClient.fetchQuery({
      queryKey: ['capabilities', userID],
      queryFn: () => capsGate.promise,
    });
    const prefsQuery = tab.queryClient.fetchQuery({
      queryKey: ['settings', 'preferences', userID],
      queryFn: () => prefsGate.promise,
    });

    // Open session WITHOUT createWarmupTasks so host.ts invokes the real
    // createWarmupScheduler with its getCapabilities/getPreferences getters.
    const session = tab.host.openSession({
      userID,
      initialActiveApp: 'mail',
      transport: {
        queryClient: tab.queryClient,
        connectEvents: tab.stream.connect,
        fetchSyncChanges: async () => ({ items: [], latestSeq: 1n, hasMore: false }),
      },
    });
    session.start();
    await flushMicrotasks(40);
    tab.stream.handles[0]!.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks(40);

    // Warm-up must not dispatch any App prefetch while capabilities/preferences are still pending.
    expect(requestedPaths).toEqual([]);

    // Resolve with Mail/Calendar/Contacts/Drive disabled and only Tasks enabled.
    const resolvedCaps = {
      features: {
        mail: false,
        calendar: false,
        contacts: false,
        drive: false,
        tasks: true,
        notes: false,
      },
      capabilities: [],
    } as unknown as CapabilitiesData;
    const resolvedPrefs = {
      calendar_timezone: 'UTC',
    } as unknown as PreferencesData;
    capsGate.resolve(resolvedCaps);
    prefsGate.resolve(resolvedPrefs);
    await Promise.all([capsQuery, prefsQuery]);

    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks(40);

    // Disabled Apps received zero requests, while enabled Tasks warmed after boot meta settled.
    expect(requestedPaths.some((p) => p.startsWith('/api/v1/mail'))).toBe(false);
    expect(requestedPaths.some((p) => p.startsWith('/api/v1/calendar'))).toBe(false);
    expect(requestedPaths.some((p) => p.startsWith('/api/v1/contacts'))).toBe(false);
    expect(requestedPaths.some((p) => p.startsWith('/api/v1/drive'))).toBe(false);
    expect(requestedPaths.some((p) => p.startsWith('/api/v1/tasks'))).toBe(true);
  });

  it('runs memory-only background warm-up on Shared Device and cache-disabled sessions with zero IndexedDB opens or disk writes (C-1)', async () => {
    vi.useFakeTimers();

    // Case 1: Shared Device Session warms other Apps into TanStack Query memory with 0 IDB opens and 0 localStorage writes,
    // and recovers from a Stage 2b warm-up chunk load failure on notifyNavigation while storage remains disabled.
    {
      const env = createFakeMultiHostEnv();
      cleanups.push(() => env.cleanup());

      const userID = 'usr_shared_memory_warmup';
      const calendarsKey = ['calendar', userID, 'calendars'] as const;
      const openSpy = vi.spyOn(env.idb.factory, 'open');
      const setItemSpy = vi.spyOn(env.storage, 'setItem');

      const tab = env.createTab();
      let failWarmupLoad = true;
      tab.runtime.setLoadWarmup(async () => {
        if (failWarmupLoad) throw new Error('Warmup chunk temporarily unavailable');
        return import('../cache/warmup');
      });

      const session = tab.openSession({
        userID,
        initialActiveApp: 'mail',
        isSharedDevice: true,
        transport: {
          createWarmupTasks: () => [
            {
              id: 'calendar:calendars',
              app: 'calendar',
              kind: 'metadata',
              order: 0,
              async run(ctx) {
                ctx.commitQueryData('calendar', calendarsKey, [{ id: 'cal_mem', name: 'Work' }]);
                await ctx
                  .getStore()
                  ?.putRecord({
                    app: 'calendar',
                    entityType: 'calendar',
                    id: 'cal_mem',
                    tier: 'core_metadata',
                    data: { name: 'Work' },
                  })
                  .catch(() => undefined);
              },
            },
          ],
        },
      });

      expect(session.isStorageAllowed()).toBe(false);
      session.start();
      await flushMicrotasks(40);
      tab.stream.handles[0]!.open({ latestSeq: 5n });
      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks(40);

      // Initial warm-up load failed non-fatally while storage is disabled.
      expect(tab.runtime.loadWarmupCalls).toBe(1);
      expect(tab.queryClient.getQueryData(calendarsKey)).toBeUndefined();

      // Next navigation retries Stage 2b warm-up even though storageAllowed is false.
      failWarmupLoad = false;
      session.notifyNavigation('notes', '/notes');
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks(60);

      expect(tab.runtime.loadWarmupCalls).toBe(2);
      expect(tab.queryClient.getQueryData(calendarsKey)).toEqual([{ id: 'cal_mem', name: 'Work' }]);
      expect(openSpy).not.toHaveBeenCalled();
      expect(env.idb.listDatabases()).toEqual([]);
      expect(setItemSpy).not.toHaveBeenCalled();
    }

    // Case 2: Cache-disabled personal session also warms into memory with 0 IDB opens and restarts cleanly on re-enable.
    {
      const env = createFakeMultiHostEnv();
      cleanups.push(() => env.cleanup());

      const userID = 'usr_disabled_memory_warmup';
      const tasksKey = ['tasks', userID, 'lists'] as const;
      const openSpy = vi.spyOn(env.idb.factory, 'open');
      const setItemSpy = vi.spyOn(env.storage, 'setItem');

      const tab = env.createTab();
      const session = tab.openSession({
        userID,
        initialActiveApp: 'mail',
        transport: {
          createWarmupTasks: () => [
            {
              id: 'tasks:lists',
              app: 'tasks',
              kind: 'metadata',
              order: 0,
              async run(ctx) {
                ctx.commitQueryData('tasks', tasksKey, [{ id: 'list_1', title: 'Inbox' }]);
              },
            },
          ],
        },
      });
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: { features: { browser_cache: true } } as unknown as CapabilitiesData,
        capsUpdatedAt: 100,
        preferences: {
          browser_cache_enabled: false,
          browser_cache_effective: false,
        } as PreferencesData,
        prefsUpdatedAt: 100,
      });
      expect(session.isStorageAllowed()).toBe(false);

      session.start();
      await flushMicrotasks(40);
      tab.stream.handles[0]!.open({ latestSeq: 2n });
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks(60);

      expect(tab.queryClient.getQueryData(tasksKey)).toEqual([{ id: 'list_1', title: 'Inbox' }]);
      expect(openSpy).not.toHaveBeenCalled();
      expect(env.idb.listDatabases()).toEqual([]);
      expect(setItemSpy).not.toHaveBeenCalled();

      // Re-enabling caching restarts warm-up cleanly.
      const startsBefore = tab.runtime.warmupStartCount;
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: { features: { browser_cache: true } } as unknown as CapabilitiesData,
        capsUpdatedAt: 100,
        preferences: {
          browser_cache_enabled: true,
          browser_cache_effective: true,
        } as PreferencesData,
        prefsUpdatedAt: 200,
      });
      await flushMicrotasks(40);
      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks(40);
      expect(tab.runtime.warmupStartCount).toBeGreaterThan(startsBefore);
    }
  });

  it('detaches prior query persistence before re-attaching on bootRuntime retry and isolates runtime vs dispatcher online listeners', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_retry_isolation';
    const tab = env.createTab();

    let attachCalls = 0;
    let detachCalls = 0;
    let hydrateAttempts = 0;
    let runtimeLoadAttempt = 0;
    let failDispatcher = true;
    let dispatcherAttempts = 0;

    tab.runtime.setLoadDispatcher(async () => {
      dispatcherAttempts += 1;
      if (failDispatcher) throw new Error('Dispatcher chunk failed');
      return import('../realtime/dispatcher');
    });

    const wrappedRuntime: SessionRuntimeModule = {
      ...tab.runtime.module,
      attachQueryPersistence(qc, store, opts) {
        attachCalls += 1;
        const innerDetach = tab.runtime.module.attachQueryPersistence(qc, store, opts);
        return () => {
          detachCalls += 1;
          innerDetach();
        };
      },
      async hydrateActiveApp(opts) {
        hydrateAttempts += 1;
        if (hydrateAttempts === 1) {
          // Wait a tick so bootDispatcher() fails first and arms dispatcherOnlineUnsub
          // BEFORE hydrateActiveApp rejects and arms runtimeOnlineUnsub!
          await Promise.resolve();
          throw new Error('Transient hydration failure');
        }
        return tab.runtime.module.hydrateActiveApp(opts);
      },
    };
    tab.runtime.setLoadRuntime(async () => {
      runtimeLoadAttempt += 1;
      // Fail attempt 2 so only dispatcherOnlineUnsub (not bootRuntime's retry) can recover the dispatcher.
      if (runtimeLoadAttempt === 2) throw new Error('Runtime chunk still unavailable');
      return wrappedRuntime;
    });

    const session = tab.openSession({
      userID,
      initialActiveApp: 'mail',
    });
    session.start();
    await flushMicrotasks(40);

    // Attempt 1 attached persistence once, bootDispatcher failed (arming dispatcher online listener),
    // and hydrateActiveApp rejected (arming runtime online listener without cancelling dispatcher's!).
    expect(attachCalls).toBe(1);
    expect(detachCalls).toBe(0);
    expect(dispatcherAttempts).toBe(1);
    expect(hydrateAttempts).toBe(1);
    expect(session.getConnectionStatus()).toBe('reconnecting');

    // Coming back online must trigger BOTH independent retry paths immediately:
    // dispatcher recovers directly via dispatcherOnlineUnsub even while runtime retry attempt 2 fails!
    failDispatcher = false;
    tab.platform.fireOnline();
    await flushMicrotasks(60);

    expect(runtimeLoadAttempt).toBe(2);
    expect(dispatcherAttempts).toBe(2);
    expect(tab.stream.handles).toHaveLength(1);

    tab.stream.handles[0]!.open({ latestSeq: 10n });
    await flushMicrotasks(30);
    expect(session.getConnectionStatus()).toBe('connected');
    expect(session.isLeader()).toBe(true);

    // Next runtime retry (attempt 3) succeeds and detaches the prior persistence subscription before re-attaching.
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks(60);

    expect(runtimeLoadAttempt).toBe(3);
    expect(attachCalls).toBe(2);
    expect(detachCalls).toBe(1);
    expect(dispatcherAttempts).toBe(2);
    expect(tab.stream.handles).toHaveLength(1);

    // Stopping the session cleanly detaches the sole remaining persistence subscription.
    session.stop();
    expect(detachCalls).toBe(2);
  });
});
