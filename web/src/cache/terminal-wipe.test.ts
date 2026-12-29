import { createOutpostClient } from '@outpost/api-client';
import { hashKey, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUnauthorizedMiddleware,
  registerUnauthorizedHandler,
} from '../api/unauthorized-middleware';
import { endSession, profileQuery } from '../api/queries';
import {
  clearNoteDrafts,
  closeNoteRecoveryHandles,
  noteDraftAccess,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraft,
} from '../notes/note-recovery';
import { createWorkspaceEventDispatcher } from '../realtime/dispatcher';
import {
  createFakeBroadcastHub,
  createFakeLifecycleTargets,
  createFakeLockManager,
  createFakeStreamTransport,
} from '../realtime/test-sync-env';
import {
  bindActiveUserCacheStore,
  registerSessionWipeTrigger,
  triggerRegisteredSessionWipe,
} from './active-store';
import { createConditionalETagMiddleware } from './etag-middleware';
import { createUserCacheStore } from './idb-store';
import { resetCacheRegistryForTesting } from './registry';
import {
  performCacheDisabledWipe,
  performTerminalWipe,
  wipeAllCachedUsersOnColdUnauthorized,
} from './terminal-wipe';
import { createFakeIndexedDB, FakeIDBKeyRange } from './test-idb';
import { runWorkspaceTerminalWipe, type CacheRuntime } from './use-cache-hydration';

const MiB = 1024 * 1024;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeClient(
  customFetch: typeof fetch,
  getStore: () => ReturnType<typeof createUserCacheStore> | null,
  onUnauthorized?: (event: { path: string; status: 401 }) => void,
) {
  class BrowserLikeRequest extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const absolute = rawUrl.startsWith('/') ? `https://outpost.example.test${rawUrl}` : rawUrl;
      super(absolute, init);
    }
  }
  const client = createOutpostClient({
    cache: 'no-store',
    fetch: customFetch,
    Request: BrowserLikeRequest,
  });
  client.use(createUnauthorizedMiddleware({ onUnauthorized }));
  client.use(createConditionalETagMiddleware({ getStore }));
  return client;
}

function stubNoteRecoveryGlobals(idbFactory: IDBFactory, cleanups: Array<() => void>) {
  const prevIDB = globalThis.indexedDB;
  const prevKeyRange = globalThis.IDBKeyRange;
  const prevSessionStorage = globalThis.sessionStorage;
  const sessionMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'indexedDB', { value: idbFactory, configurable: true });
  Object.defineProperty(globalThis, 'IDBKeyRange', { value: FakeIDBKeyRange, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: (k: string) => sessionMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        sessionMap.set(k, v);
      },
      removeItem: (k: string) => {
        sessionMap.delete(k);
      },
    },
    configurable: true,
  });
  cleanups.push(() => {
    closeNoteRecoveryHandles();
    Object.defineProperty(globalThis, 'indexedDB', { value: prevIDB, configurable: true });
    Object.defineProperty(globalThis, 'IDBKeyRange', { value: prevKeyRange, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: prevSessionStorage,
      configurable: true,
    });
  });
  return sessionMap;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe('global 401 response hook & atomic generation-counter cross-tab terminal wipe', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    closeNoteRecoveryHandles();
    resetCacheRegistryForTesting();
    vi.useRealTimers();
  });

  it('fires global 401 hook on session-expired API calls while ignoring auth forms and credential-check 401 codes', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_401',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const observed: string[] = [];
    const unreg = registerUnauthorizedHandler((ev) => observed.push(ev.path));
    cleanups.push(unreg, () => store.close());

    const responses = new Map<string, () => Response>([
      [
        '/api/v1/auth/login',
        () =>
          new Response(JSON.stringify({ code: 'invalid_credentials' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      [
        '/api/v1/auth/step-up',
        () =>
          new Response(JSON.stringify({ code: 'invalid_credentials' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      [
        '/api/v1/me/security/password',
        () =>
          new Response(JSON.stringify({ code: 'invalid_credentials' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      [
        '/api/v1/me/security/totp/confirm',
        () =>
          new Response(JSON.stringify({ code: 'invalid_mfa_code' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      [
        '/api/v1/public/shares/tok_abc',
        () =>
          new Response(JSON.stringify({ code: 'share_locked' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      [
        '/api/v1/mail/vips',
        () =>
          new Response(JSON.stringify({ code: 'unauthenticated' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ],
      ['/api/v1/me', () => new Response(null, { status: 401 })],
    ]);

    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      const path = new URL(req.url).pathname;
      return (
        responses.get(path)?.() ??
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      );
    });

    const client = makeClient(customFetch as unknown as typeof fetch, () => store);

    await client.POST('/api/v1/auth/login', { body: { identifier: 'a', password: 'wrong' } });
    await client.POST('/api/v1/auth/step-up', { body: { password: 'wrong' } });
    await client.POST('/api/v1/me/security/password', {
      body: { current_password: 'wrong', new_password: 'newpassword123' },
    });
    await client.POST('/api/v1/me/security/totp/confirm', { body: { code: '000000' } });
    await client.GET('/api/v1/public/shares/{token}', { params: { path: { token: 'tok_abc' } } });
    expect(observed).toEqual([]);

    await client.GET('/api/v1/mail/vips');
    await client.GET('/api/v1/me');
    expect(observed).toEqual(['/api/v1/mail/vips', '/api/v1/me']);

    responses.set(
      '/api/v1/auth/step-up',
      () =>
        new Response(JSON.stringify({ code: 'unauthenticated' }), {
          status: 401,
          headers: { 'Content-Type': 'application/problem+json' },
        }),
    );
    await client.POST('/api/v1/auth/step-up', { body: { password: 'any' } });
    expect(observed).toEqual(['/api/v1/mail/vips', '/api/v1/me', '/api/v1/auth/step-up']);
  });

  it('atomically wipes read-through IDB + outpost-note-recovery across tabs on global 401 and blocks sibling write resurrection (including reopen, hydration, and post-terminal non-terminal wipes)', async () => {
    const idb = createFakeIndexedDB();
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub({ async: true });
    stubNoteRecoveryGlobals(idb.factory, cleanups);

    const userID = 'usr_wipe_401';
    const storeA = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const storeB = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
    );

    await storeA.putRecord({
      app: 'mail',
      entityType: 'conversation',
      id: 'c1',
      tier: 'core_metadata',
      data: { subject: 'Secret' },
    });
    await storeA.putSnapshot({
      queryHash: hashKey(['mail', userID, 'folders']),
      queryKey: ['mail', userID, 'folders'],
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox' }],
      dataUpdatedAt: 100,
    });
    await storeA.putETag({
      requestKey: '/api/v1/mail/vips',
      etag: 'W/"seq-1"',
      bodyText: '{"items":[]}',
    });
    const draftAccessB = await noteDraftAccess(userID, 'note_1');
    const draftPayload: NoteDraft = {
      base: { id: 'note_1', title: 'Secret', content: 'old', etag: 'e1' } as NoteDraft['base'],
      content: 'Secret unsaved draft',
      conflicted: false,
    };
    await writeNoteDraft(draftAccessB, draftPayload);
    expect((await readNoteDraft(draftAccessB))?.content).toBe('Secret unsaved draft');

    await storeB.open();

    const qcA = new QueryClient();
    const qcB = new QueryClient();
    qcA.setQueryData(profileQuery.queryKey, { id: userID } as never);
    qcB.setQueryData(profileQuery.queryKey, { id: userID } as never);
    qcB.setQueryData(['mail', userID, 'folders'], [{ id: 'inbox' }]);

    const streamA = createFakeStreamTransport();
    const streamB = createFakeStreamTransport();
    const wipeADone = deferred<void>();
    const wipeBDone = deferred<void>();
    const endedB = vi.fn();

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: streamA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => storeA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: streamB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => storeB,
      onSessionEnded: ({ reason, fromSiblingTab, remoteGeneration }) => {
        endedB(reason, fromSiblingTab);
        void performTerminalWipe({
          userID,
          tabID: 'tab-B',
          reason,
          fromSiblingTab,
          remoteGeneration,
          store: storeB,
          closeNoteRecovery: closeNoteRecoveryHandles,
          onLocalCleanup: () => dispB.stop(),
          onEndSession: () => endSession(qcB, userID),
          createBroadcastChannel: hub.createChannel,
        }).then(() => wipeBDone.resolve());
      },
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    dispA.start();
    dispB.start();
    await flushMicrotasks();

    const clientA = makeClient(
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 'unauthenticated' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ) as unknown as typeof fetch,
      () => storeA,
      () => {
        void performTerminalWipe({
          userID,
          tabID: 'tab-A',
          reason: 'http_401',
          store: storeA,
          clearNoteDrafts,
          closeNoteRecovery: closeNoteRecoveryHandles,
          onLocalCleanup: () => dispA.stop(),
          onEndSession: () => endSession(qcA, userID),
          createBroadcastChannel: hub.createChannel,
        }).then(() => wipeADone.resolve());
      },
    );

    await clientA.GET('/api/v1/mail/vips');
    await Promise.all([wipeADone.promise, wipeBDone.promise]);

    expect(qcA.getQueryData(profileQuery.queryKey)).toBeNull();
    expect(qcB.getQueryData(profileQuery.queryKey)).toBeNull();
    expect(qcB.getQueryData(['mail', userID, 'folders'])).toBeUndefined();
    expect(endedB).toHaveBeenCalledWith('http_401', true);
    expect(idb.getRawStoreEntries(storeA.dbName, 'records')?.size).toBe(0);
    expect(idb.getRawStoreEntries(storeA.dbName, 'snapshots')?.size).toBe(0);
    expect(idb.getRawStoreEntries(storeA.dbName, 'etags')?.size).toBe(0);
    expect(await readNoteDraft(draftAccessB)).toBeUndefined();

    // Blocker 1: Sibling tab reopens or hydrates after terminal wipe commits BEFORE broadcast arrives -> locks out & refuses writes!
    const storeR1 = createUserCacheStore({ userID: 'usr_reopen_race', indexedDB: idb.factory });
    const storeR2 = createUserCacheStore({ userID: 'usr_reopen_race', indexedDB: idb.factory });
    const storeR3 = createUserCacheStore({ userID: 'usr_reopen_race', indexedDB: idb.factory });
    cleanups.push(
      () => storeR1.close(),
      () => storeR2.close(),
      () => storeR3.close(),
    );
    await storeR1.putRecord({
      app: 'notes',
      entityType: 'note',
      id: 'n1',
      tier: 'core_metadata',
      data: 'hi',
    });
    await storeR2.open();
    await storeR3.open();
    const detectedReopen = vi.fn();
    const detectedHydrate = vi.fn();
    storeR2.subscribeTerminalWipe(detectedReopen);
    storeR3.subscribeTerminalWipe(detectedHydrate);

    // Close storeR2 (simulating versionchange or freeze) and terminally wipe storeR1 (no broadcast sent!).
    storeR2.close();
    await storeR1.wipe({ terminal: true });

    // Reopening storeR2 detects terminal_wipe_generation > baselineTerminalGen -> locks out permanently!
    await storeR2.open();
    expect(storeR2.isDisabled()).toBe(true);
    expect(detectedReopen).toHaveBeenCalledTimes(1);
    expect(
      await storeR2.putRecord({
        app: 'notes',
        entityType: 'note',
        id: 'zombie_reopen',
        tier: 'core_metadata',
        data: 'no',
      }),
    ).toBe(false);

    // Hydrating storeR3 ALSO detects terminal_wipe_generation > baselineTerminalGen -> locks out permanently!
    const bundle = await storeR3.readAppHydrationBundle('notes');
    expect(bundle.snapshots).toEqual([]);
    expect(storeR3.isDisabled()).toBe(true);
    expect(detectedHydrate).toHaveBeenCalledTimes(1);
    expect(
      await storeR3.putRecord({
        app: 'notes',
        entityType: 'note',
        id: 'zombie_hydrate',
        tier: 'core_metadata',
        data: 'no',
      }),
    ).toBe(false);
    expect(idb.getRawStoreEntries(storeR1.dbName, 'records')?.size).toBe(0);

    // Important 5: Terminal wipe (gen 0->1) followed by non-terminal wipe (gen 1->2) STILL locks out stale tab at gen 0!
    const storeT1 = createUserCacheStore({
      userID: 'usr_term_then_nonterm',
      indexedDB: idb.factory,
    });
    const storeT2 = createUserCacheStore({
      userID: 'usr_term_then_nonterm',
      indexedDB: idb.factory,
    });
    cleanups.push(
      () => storeT1.close(),
      () => storeT2.close(),
    );
    await storeT1.putRecord({
      app: 'notes',
      entityType: 'note',
      id: 'n1',
      tier: 'core_metadata',
      data: 'v1',
    });
    await storeT2.open();
    const staleGenT2 = storeT2.getGeneration();
    await storeT1.wipe({ terminal: true }); // gen 1, term 1
    await storeT1.wipe({ terminal: false }); // gen 2, term 1 -> term (1) > expectedGen (0)!
    expect(
      await storeT2.putRecord(
        { app: 'notes', entityType: 'note', id: 'z', tier: 'core_metadata', data: 'x' },
        staleGenT2,
      ),
    ).toBe(false);
    expect(storeT2.isDisabled()).toBe(true);
    expect(
      await storeT2.putRecord({
        app: 'notes',
        entityType: 'note',
        id: 'z2',
        tier: 'core_metadata',
        data: 'x',
      }),
    ).toBe(false);

    // Stale note-recovery write using pre-wipe DraftAccess ALSO aborts and resurrects nothing!
    await expect(writeNoteDraft(draftAccessB, draftPayload)).rejects.toBeDefined();
    expect(await readNoteDraft(draftAccessB)).toBeUndefined();

    // Brand-new login (fresh UserCacheStore) opens at bumped generation and writes cleanly!
    const storeRelogin = createUserCacheStore({
      userID: 'usr_reopen_race',
      indexedDB: idb.factory,
    });
    cleanups.push(() => storeRelogin.close());
    expect(
      await storeRelogin.putRecord({
        app: 'notes',
        entityType: 'note',
        id: 'fresh',
        tier: 'core_metadata',
        data: 'ok',
      }),
    ).toBe(true);
    expect((await storeRelogin.getRecord('notes', 'note', 'fresh'))?.data).toBe('ok');
  });

  it('triggers cross-tab atomic terminal wipe on SSE auth.expired and auth.revoked events', async () => {
    for (const sseEvent of ['auth.expired', 'auth.revoked'] as const) {
      const idb = createFakeIndexedDB();
      const locks = createFakeLockManager();
      const hub = createFakeBroadcastHub({ async: true });
      const userID = `usr_${sseEvent.replace('.', '_')}`;

      const storeA = createUserCacheStore({ userID, indexedDB: idb.factory });
      const storeB = createUserCacheStore({ userID, indexedDB: idb.factory });
      cleanups.push(
        () => storeA.close(),
        () => storeB.close(),
      );
      await storeA.putRecord({
        app: 'mail',
        entityType: 'thread',
        id: 't1',
        tier: 'core_metadata',
        data: { subject: 'x' },
      });
      await storeB.open();

      const qcA = new QueryClient();
      const qcB = new QueryClient();
      qcA.setQueryData(profileQuery.queryKey, { id: userID } as never);
      qcB.setQueryData(profileQuery.queryKey, { id: userID } as never);

      const streamA = createFakeStreamTransport();
      const streamB = createFakeStreamTransport();
      const reasons: Array<{ tab: string; reason: string; sibling: boolean }> = [];
      const doneA = deferred<void>();
      const doneB = deferred<void>();

      const dispA = createWorkspaceEventDispatcher({
        userID,
        tabID: 'tab-A',
        queryClient: qcA,
        connect: streamA.connect,
        locks: locks.manager,
        createBroadcastChannel: hub.createChannel,
        windowTarget: null,
        documentTarget: null,
        getCacheStore: () => storeA,
        onSessionEnded: ({ reason, fromSiblingTab, remoteGeneration }) => {
          reasons.push({ tab: 'A', reason, sibling: fromSiblingTab });
          void performTerminalWipe({
            userID,
            tabID: 'tab-A',
            reason,
            fromSiblingTab,
            remoteGeneration,
            store: storeA,
            onEndSession: () => endSession(qcA, userID),
            createBroadcastChannel: hub.createChannel,
          }).then(() => doneA.resolve());
        },
      });
      const dispB = createWorkspaceEventDispatcher({
        userID,
        tabID: 'tab-B',
        queryClient: qcB,
        connect: streamB.connect,
        locks: locks.manager,
        createBroadcastChannel: hub.createChannel,
        windowTarget: null,
        documentTarget: null,
        getCacheStore: () => storeB,
        onSessionEnded: ({ reason, fromSiblingTab, remoteGeneration }) => {
          reasons.push({ tab: 'B', reason, sibling: fromSiblingTab });
          void performTerminalWipe({
            userID,
            tabID: 'tab-B',
            reason,
            fromSiblingTab,
            remoteGeneration,
            store: storeB,
            onEndSession: () => endSession(qcB, userID),
            createBroadcastChannel: hub.createChannel,
          }).then(() => doneB.resolve());
        },
      });
      cleanups.push(
        () => dispA.stop(),
        () => dispB.stop(),
      );

      dispA.start();
      dispB.start();
      await flushMicrotasks();

      streamA.handles[0]!.open();
      streamA.handles[0]!.emit(sseEvent, { reason: 'revoked' });
      await Promise.all([doneA.promise, doneB.promise]);

      expect(reasons).toEqual([
        { tab: 'A', reason: sseEvent, sibling: false },
        { tab: 'B', reason: sseEvent, sibling: true },
      ]);
      expect(qcA.getQueryData(profileQuery.queryKey)).toBeNull();
      expect(qcB.getQueryData(profileQuery.queryKey)).toBeNull();
      expect(idb.getRawStoreEntries(storeA.dbName, 'records')?.size).toBe(0);
      expect(storeB.isDisabled()).toBe(true);
    }
  });

  it('completes atomic wipe BEFORE OIDC logout form-POST without self-terminating its own live dispatcher (Important 3)', async () => {
    const idb = createFakeIndexedDB();
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const userID = 'usr_oidc_logout';
    const storeA = createUserCacheStore({ userID, indexedDB: idb.factory });
    const storeB = createUserCacheStore({ userID, indexedDB: idb.factory });
    bindActiveUserCacheStore(storeA);
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
    );

    await storeA.putRecord({
      app: 'drive',
      entityType: 'item',
      id: 'd1',
      tier: 'core_metadata',
      data: { name: 'Tax.pdf' },
    });
    await storeB.open();

    const qcA = new QueryClient();
    const qcB = new QueryClient();
    const streamA = createFakeStreamTransport();
    const streamB = createFakeStreamTransport();
    const endedA = vi.fn();
    const endedB = vi.fn();

    // Production path: Tab A uses default local tab ID (NO explicit tabID!) while sibling Tab B has its own tab ID.
    const dispA = createWorkspaceEventDispatcher({
      userID,
      queryClient: qcA,
      connect: streamA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => storeA,
      onSessionEnded: endedA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'sibling-tab-B',
      queryClient: qcB,
      connect: streamB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => storeB,
      onSessionEnded: endedB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    dispA.start();
    dispB.start();
    await flushMicrotasks();
    streamA.handles[0]!.open();

    const steps: string[] = [];
    const clearDraftsSpy = vi.fn(async () => {
      steps.push('drafts-wiped');
    });
    const submitForm = vi.fn(() => {
      expect(idb.getRawStoreEntries(storeA.dbName, 'records')?.size).toBe(0);
      expect(storeA.isDisabled()).toBe(true);
      // Tab A's own SSE dispatcher MUST stay alive for HTTP 204 logout (did not react to its own broadcast!).
      expect(endedA).not.toHaveBeenCalled();
      // Sibling Tab B ALREADY received the terminal wipe broadcast!
      expect(endedB).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'sign_out', fromSiblingTab: true }),
      );
      steps.push('oidc-form-submitted');
    });

    // Omit tabID here too -> shares LOCAL_TAB_ID with dispA!
    await performTerminalWipe({
      userID,
      reason: 'sign_out',
      store: storeA,
      clearNoteDrafts: clearDraftsSpy,
      createBroadcastChannel: hub.createChannel,
    });
    steps.push('wipe-resolved');
    submitForm();

    expect(steps).toEqual(['drafts-wiped', 'wipe-resolved', 'oidc-form-submitted']);
    expect(submitForm).toHaveBeenCalledOnce();
  });

  it('distinguishes bfcache terminal wipe, prior-login historical generation, live cache-disabled wipe, and manual clear (#1395, Important 4)', async () => {
    const idb = createFakeIndexedDB();
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const userID = 'usr_bfcache_wipe';

    // Pre-seed a historical terminal wipe from an earlier sign-out (terminal_wipe_generation = 1).
    const historicalStore = createUserCacheStore({ userID, indexedDB: idb.factory });
    await historicalStore.wipe({ terminal: true });
    historicalStore.close();

    // Fresh sign-in: Tab A freezes BEFORE storeA has ever opened IDB -> resume must NOT falsely sign out!
    const storeA = createUserCacheStore({ userID, indexedDB: idb.factory });
    const storeB = createUserCacheStore({ userID, indexedDB: idb.factory });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
    );

    const lifeA = createFakeLifecycleTargets();
    const qcA = new QueryClient();
    const streamA = createFakeStreamTransport();
    const endedA = vi.fn();
    const cacheWipesA: Array<{ gen: number; disableCache: boolean }> = [];

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: streamA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
      onSessionEnded: (info) => endedA(info),
      onCacheDisabledWipe: (gen, disableCache) => cacheWipesA.push({ gen, disableCache }),
    });
    cleanups.push(() => dispA.stop());

    dispA.start();
    await flushMicrotasks();
    streamA.handles[0]!.open();

    // Freeze & resume BEFORE storeA opened -> no false sign-out from historical terminal_wipe_generation=1!
    lifeA.fireFreeze();
    lifeA.fireResume();
    await flushMicrotasks();
    expect(endedA).not.toHaveBeenCalled();
    expect(dispA.isLeader()).toBe(true);

    // Open both stores and populate a record.
    await storeA.putRecord({
      app: 'contacts',
      entityType: 'contact',
      id: 'k1',
      tier: 'core_metadata',
      data: { name: 'Ada' },
    });
    await storeB.open();

    // 1. Manual "Clear browser cache" (disableCache: false) clears IDB without disabling caching or signing out!
    await performCacheDisabledWipe({
      userID,
      tabID: 'tab-B',
      store: storeB,
      disableCache: false,
      createBroadcastChannel: hub.createChannel,
    });
    await flushMicrotasks();
    expect(idb.getRawStoreEntries(storeA.dbName, 'records')?.size).toBe(0);
    expect(storeA.isDisabled()).toBe(false);
    expect(storeB.isDisabled()).toBe(false);
    expect(cacheWipesA).toContainEqual({ gen: expect.any(Number), disableCache: false });
    expect(endedA).not.toHaveBeenCalled();

    // 2. Live cache-disabled wipe (disableCache: true) disables Tab A without ending session!
    await performCacheDisabledWipe({
      userID,
      tabID: 'tab-B',
      store: storeB,
      disableCache: true,
      createBroadcastChannel: hub.createChannel,
    });
    await flushMicrotasks();
    expect(storeA.isDisabled()).toBe(true);
    expect(cacheWipesA).toContainEqual({ gen: expect.any(Number), disableCache: true });
    expect(endedA).not.toHaveBeenCalled();
    expect(dispA.isLeader()).toBe(true);

    // 3. Re-enable cache, freeze Tab A (misses BroadcastChannel), then Tab B runs TERMINAL wipe -> Tab A wakes & ends session!
    storeA.setDisabled(false);
    await storeA.open();
    lifeA.firePageHide(true);
    await flushMicrotasks();

    await performTerminalWipe({
      userID,
      tabID: 'tab-B',
      reason: 'sign_out',
      store: storeB,
      createBroadcastChannel: hub.createChannel,
    });

    const endedDone = deferred<void>();
    endedA.mockImplementationOnce(() => endedDone.resolve());
    lifeA.firePageShow(true);
    await endedDone.promise;

    expect(endedA).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'bfcache_terminal_wipe', fromSiblingTab: true }),
    );
  });

  it('wipes leftover caches on cold-load 401 (Important 8), routes registered Settings sign-out (Important 7), falls back cleanly when runtime chunk fails (Important 10), and reclaims note-recovery lock after resume (Important 11)', async () => {
    const idb = createFakeIndexedDB();
    const hub = createFakeBroadcastHub();
    stubNoteRecoveryGlobals(idb.factory, cleanups);

    // 1. Cold-load 401 discovers leftover outpost-cache-v1-* databases and wipes both IDB + outpost-note-recovery!
    const coldUser = 'usr_cold_401';
    const coldStore = createUserCacheStore({ userID: coldUser, indexedDB: idb.factory });
    await coldStore.putRecord({
      app: 'mail',
      entityType: 'msg',
      id: 'm1',
      tier: 'core_metadata',
      data: { subject: 'Old' },
    });
    const coldAccess = await noteDraftAccess(coldUser, 'n_cold');
    await writeNoteDraft(coldAccess, {
      base: { id: 'n_cold', title: 'Old', content: '', etag: 'e' } as NoteDraft['base'],
      content: 'Leftover draft',
      conflicted: false,
    });
    coldStore.close();

    const wipedUsers = await wipeAllCachedUsersOnColdUnauthorized({
      indexedDB: idb.factory,
      listDatabaseNames: async () => idb.listDatabases(),
      wipePersistentStore: async (uid) => {
        const s = createUserCacheStore({ userID: uid, indexedDB: idb.factory });
        const g = await s.wipe({ terminal: true });
        s.close();
        return g;
      },
      createBroadcastChannel: hub.createChannel,
    });
    expect(wipedUsers).toEqual([coldUser]);
    expect(idb.getRawStoreEntries(coldStore.dbName, 'records')?.size).toBe(0);
    expect(await readNoteDraft(coldAccess)).toBeUndefined();

    // 2. Settings -> Security current-device sign-out routes through registered session wipe trigger (Important 7).
    const wipeSpy = vi.fn(async () => {});
    const unregTrigger = registerSessionWipeTrigger('usr_sec', wipeSpy);
    cleanups.push(unregTrigger);
    expect(await triggerRegisteredSessionWipe('usr_sec', 'sign_out')).toBe(true);
    expect(wipeSpy).toHaveBeenCalledWith('sign_out');
    unregTrigger();
    expect(await triggerRegisteredSessionWipe('usr_sec', 'sign_out')).toBe(false);

    // 3. runWorkspaceTerminalWipe falls back cleanly when dynamic runtime chunk rejects or hangs (Important 10).
    vi.useFakeTimers();
    const localCleanup = vi.fn();
    const endSessionSpy = vi.fn();
    const broadcasts: unknown[] = [];
    const peerCh = hub.createChannel('outpost:auth')!;
    peerCh.onmessage = (ev) => broadcasts.push(ev.data);
    cleanups.push(() => peerCh.close());

    const hungWipeP = runWorkspaceTerminalWipe({
      userID: 'usr_chunk_fail',
      tabID: 'tab-chunk',
      reason: 'sign_out',
      timeoutMs: 100,
      onLocalCleanup: localCleanup,
      onEndSession: endSessionSpy,
      createBroadcastChannel: hub.createChannel,
      loadRuntime: () => new Promise<CacheRuntime>(() => {}),
    });
    expect(localCleanup).toHaveBeenCalledTimes(1); // Ran synchronously!
    await vi.advanceTimersByTimeAsync(100);
    const hungRes = await hungWipeP;
    expect(hungRes.timedOut).toBe(true);
    expect(endSessionSpy).toHaveBeenCalledTimes(1);
    expect(broadcasts).toContainEqual(
      expect.objectContaining({ type: 'auth.terminal_wipe', userID: 'usr_chunk_fail' }),
    );
    vi.useRealTimers();

    // 4. Note-recovery re-claims tab lock in writeNoteDraft after closeNoteRecoveryHandles() (Important 11).
    closeNoteRecoveryHandles();
    const locks = createFakeLockManager();
    const prevNavLocks = navigator.locks;
    Object.defineProperty(navigator, 'locks', { value: locks.manager, configurable: true });
    cleanups.push(() =>
      Object.defineProperty(navigator, 'locks', { value: prevNavLocks, configurable: true }),
    );

    const access = await noteDraftAccess('usr_resume_draft', 'note_resume');
    const originalTabID = access.key[2]!;
    expect(locks.isHeld(`outpost:note-draft-tab:${originalTabID}`)).toBe(true);

    // Freeze / pagehide releases the note-recovery tab lock!
    closeNoteRecoveryHandles();
    await flushMicrotasks();
    expect(locks.isHeld(`outpost:note-draft-tab:${originalTabID}`)).toBe(false);

    // Simulate a duplicated tab claiming the old tab ID while we were frozen.
    let releaseDupLock!: () => void;
    void locks.manager.request(
      `outpost:note-draft-tab:${originalTabID}`,
      { mode: 'exclusive' },
      () =>
        new Promise<void>((r) => {
          releaseDupLock = r;
        }),
    );
    cleanups.push(() => releaseDupLock?.());
    await flushMicrotasks();

    // Resumed editor writes draft -> re-claims a fresh non-colliding lock & key without overwriting duplicated tab!
    await writeNoteDraft(access, {
      base: { id: 'note_resume', title: 'Resume', content: '', etag: 'e' } as NoteDraft['base'],
      content: 'After resume',
      conflicted: false,
    });
    expect(access.key[2]).not.toBe(originalTabID);
    expect(locks.isHeld(`outpost:note-draft-tab:${access.key[2]}`)).toBe(true);
    expect((await readNoteDraft(access))?.content).toBe('After resume');
  });
});
