import { hashKey } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUserCacheStore } from '../cache/idb-store';
import { FakeIDBKeyRange } from '../cache/test-idb';
import {
  closeNoteRecoveryHandles,
  noteDraftAccess,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraft,
} from '../notes/note-recovery';
import {
  AUTH_BROADCAST_CHANNEL,
  getWorkspaceSessionHostBridge,
  NOTE_RECOVERY_DB_NAME,
  syncBroadcastChannelName,
  workspaceSessionHost,
} from './host';
import {
  bindProductionSessionForTest,
  createFakeMultiHostEnv,
  createHostApiClient,
  createMemoryStorage,
  deferred,
  flushMicrotasks,
} from './test-helpers';

const MiB = 1024 * 1024;

function installFakeIDBKeyRange(cleanups: Array<() => void>) {
  const prev = globalThis.IDBKeyRange;
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    value: FakeIDBKeyRange,
    configurable: true,
  });
  cleanups.push(() => {
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      value: prev,
      configurable: true,
    });
  });
}

async function seedNoteRecoveryDraft(
  idbFactory: IDBFactory,
  userID: string,
  tabID: string,
  noteID: string,
  content: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = idbFactory.open(NOTE_RECOVERY_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('drafts')) {
        db.createObjectStore('drafts').createIndex('expiresAt', 'expiresAt');
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('drafts', 'readwrite');
      tx.objectStore('drafts').put(
        {
          base: { id: noteID, title: 'Draft', content: '', etag: 'e1' },
          content,
          conflicted: false,
          expiresAt: Date.now() + 60_000,
        },
        ['draft', userID, tabID, noteID],
      );
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

async function readNoteRecoveryLogoutGen(
  idbFactory: IDBFactory,
  userID: string,
): Promise<number | undefined> {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = idbFactory.open(NOTE_RECOVERY_DB_NAME, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('drafts', 'readonly');
      const getReq = tx.objectStore('drafts').get(['logout', userID]);
      getReq.onsuccess = () => {
        const val = getReq.result as number | undefined;
        tx.oncomplete = () => {
          db.close();
          resolve(val);
        };
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

describe('Suite 4: Unified HTTP middleware, terminal wipe, and cold-401 sweeps', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    vi.useRealTimers();
  });

  it('observes server Date on non-GET and 401 responses, captures pre-open X-Outpost-Latest-Seq, handles weak ETag/304, and filters 401 paths/codes', async () => {
    const env = createFakeMultiHostEnv({ initialNowMs: Date.parse('2026-12-30T10:00:00.000Z') });
    cleanups.push(() => env.cleanup());

    const tab = env.createTab();
    const userID = 'usr_http_mw';
    const onEndSession = vi.fn();
    const session = tab.openSession({ userID, onEndSession });
    const bridge = getWorkspaceSessionHostBridge(tab.host);

    // 1. Server Date observed on POST (non-GET) BEFORE GET-only return!
    const postClient = createHostApiClient(
      tab.host,
      vi.fn(
        async () =>
          new Response('{}', {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              Date: 'Wed, 30 Dec 2026 10:00:15 GMT',
            },
          }),
      ) as unknown as typeof fetch,
    );
    await postClient.POST('/api/v1/auth/shared-session/activity');
    expect(tab.host.getServerClockOffsetMs()).toBe(15_000);

    // 2. X-Outpost-Latest-Seq captured on GET via active session userID BEFORE IDB opens!
    expect(bridge.getActiveStore()).toBeNull();
    const seqClient = createHostApiClient(
      tab.host,
      vi.fn(
        async () =>
          new Response('{"items":[]}', {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Outpost-Latest-Seq': '42',
            },
          }),
      ) as unknown as typeof fetch,
    );
    await seqClient.GET('/api/v1/mail/vips');
    expect(bridge.consumePreOpenApiSeq(userID)).toBe(42n);

    // 3. Weak ETag / 304 conditional caching on leader!
    session.start();
    await flushMicrotasks();
    tab.stream.handles[0]!.open({ latestSeq: 50n });
    await flushMicrotasks();
    expect(session.isLeader()).toBe(true);

    const seenIfNoneMatch: Array<string | null> = [];
    let callNum = 0;
    const etagClient = createHostApiClient(
      tab.host,
      vi.fn(async (input: RequestInfo | URL) => {
        const req = input as Request;
        seenIfNoneMatch.push(req.headers.get('If-None-Match'));
        callNum += 1;
        if (callNum === 1) {
          return new Response(JSON.stringify({ items: [{ email: 'vip@example.test' }] }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              ETag: 'W/"vips-1"',
            },
          });
        }
        return new Response(null, {
          status: 304,
          headers: { ETag: 'W/"vips-1"' },
        });
      }) as unknown as typeof fetch,
    );

    const first = await etagClient.GET('/api/v1/mail/vips');
    expect(first.response.status).toBe(200);
    await flushMicrotasks();
    const second = await etagClient.GET('/api/v1/mail/vips');
    expect(seenIfNoneMatch).toEqual([null, 'W/"vips-1"']);
    expect(second.response.status).toBe(200);
    expect(second.data).toEqual({ items: [{ email: 'vip@example.test' }] });

    // 4. 401 middleware ignores excluded auth/public/meta paths AND non-terminal credential 401 codes,
    //    while STILL observing Date header on 401 and terminating on real 401s (including step-up unauthenticated).
    const responses = new Map<string, () => Response>([
      [
        '/api/v1/auth/login',
        () =>
          new Response(JSON.stringify({ code: 'invalid_credentials' }), {
            status: 401,
            headers: {
              'Content-Type': 'application/problem+json',
              Date: 'Wed, 30 Dec 2026 10:00:45 GMT',
            },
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
    ]);

    const authClient = createHostApiClient(
      tab.host,
      vi.fn(async (input: RequestInfo | URL) => {
        const req = input as Request;
        const path = new URL(req.url).pathname;
        return (
          responses.get(path)?.() ??
          new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        );
      }) as unknown as typeof fetch,
    );

    await authClient.POST('/api/v1/auth/login', { body: { identifier: 'a', password: 'wrong' } });
    // Date header was observed even on a 401 response!
    expect(tab.host.getServerClockOffsetMs()).toBe(45_000);
    await authClient.POST('/api/v1/auth/step-up', { body: { password: 'wrong' } });
    await authClient.POST('/api/v1/me/security/password', {
      body: { current_password: 'wrong', new_password: 'newpassword123' },
    });
    await authClient.POST('/api/v1/me/security/totp/confirm', { body: { code: '000000' } });
    await authClient.GET('/api/v1/public/shares/{token}', {
      params: { path: { token: 'tok_abc' } },
    });
    await flushMicrotasks();
    expect(onEndSession).not.toHaveBeenCalled();

    // Real 401 on /api/v1/auth/step-up with code: 'unauthenticated' MUST terminate!
    responses.set(
      '/api/v1/auth/step-up',
      () =>
        new Response(JSON.stringify({ code: 'unauthenticated' }), {
          status: 401,
          headers: { 'Content-Type': 'application/problem+json' },
        }),
    );
    await authClient.POST('/api/v1/auth/step-up', { body: { password: 'any' } });
    await flushMicrotasks();
    expect(onEndSession).toHaveBeenCalledTimes(1);

    // Authenticated empty-body 401 on /api/v1/me also terminates.
    const onEndMe = vi.fn();
    tab.openSession({ userID: 'usr_me_401', onEndSession: onEndMe });
    const meClient = createHostApiClient(
      tab.host,
      vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
    );
    await meClient.GET('/api/v1/me');
    await flushMicrotasks();
    expect(onEndMe).toHaveBeenCalledTimes(1);
  });

  it('atomically wipes read-through IDB + outpost-note-recovery across tabs on HTTP 401 and blocks sibling write resurrection', async () => {
    installFakeIDBKeyRange(cleanups);
    const env = createFakeMultiHostEnv({ asyncBroadcast: true });
    cleanups.push(() => env.cleanup());

    const userID = 'usr_wipe_401';
    const tabA = env.createTab();
    const tabB = env.createTab();

    const endedA = deferred<void>();
    const endedB = deferred<void>();
    const endSpyA = vi.fn(() => {
      tabA.queryClient.clear();
      endedA.resolve();
    });
    const endSpyB = vi.fn(() => {
      tabB.queryClient.clear();
      endedB.resolve();
    });

    const sessionA = tabA.openSession({ userID, onEndSession: endSpyA });
    const sessionB = tabB.openSession({ userID, onEndSession: endSpyB });
    sessionA.start();
    await flushMicrotasks();
    sessionB.start();
    await flushMicrotasks();
    tabA.stream.handles[0]!.open({ latestSeq: 10n });
    await flushMicrotasks();

    const storeA = getWorkspaceSessionHostBridge(tabA.host).getActiveStore()!;
    const storeB = getWorkspaceSessionHostBridge(tabB.host).getActiveStore()!;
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
    await storeB.open();
    const prevIDB = globalThis.indexedDB;
    const prevSessionStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'indexedDB', { value: env.idb.factory, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
    });
    cleanups.push(() => {
      closeNoteRecoveryHandles();
      Object.defineProperty(globalThis, 'indexedDB', { value: prevIDB, configurable: true });
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: prevSessionStorage,
        configurable: true,
      });
    });
    const draftAccessB = await noteDraftAccess(userID, 'note_1');
    const draftPayload: NoteDraft = {
      base: { id: 'note_1', title: 'Secret', content: 'old', etag: 'e1' } as NoteDraft['base'],
      content: 'Secret unsaved draft',
      conflicted: false,
    };
    await writeNoteDraft(draftAccessB, draftPayload);
    expect((await readNoteDraft(draftAccessB))?.content).toBe('Secret unsaved draft');

    tabA.queryClient.setQueryData(['mail', userID, 'folders'], [{ id: 'inbox' }]);
    tabB.queryClient.setQueryData(['mail', userID, 'folders'], [{ id: 'inbox' }]);

    const clientA = createHostApiClient(
      tabA.host,
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 'unauthenticated' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ) as unknown as typeof fetch,
    );

    await clientA.GET('/api/v1/mail/vips');
    await Promise.all([endedA.promise, endedB.promise]);

    expect(endSpyA).toHaveBeenCalledTimes(1);
    expect(endSpyB).toHaveBeenCalledTimes(1);
    expect(tabA.queryClient.getQueryData(['mail', userID, 'folders'])).toBeUndefined();
    expect(tabB.queryClient.getQueryData(['mail', userID, 'folders'])).toBeUndefined();
    expect(env.idb.getRawStoreEntries(storeA.dbName, 'records')?.size).toBe(0);
    expect(env.idb.getRawStoreEntries(storeA.dbName, 'snapshots')?.size).toBe(0);
    expect(env.idb.getRawStoreEntries(storeA.dbName, 'etags')?.size).toBe(0);
    expect(await readNoteRecoveryLogoutGen(env.idb.factory, userID)).toBe(1);
    expect(await readNoteDraft(draftAccessB)).toBeUndefined();
    // Stale note-recovery write using pre-wipe DraftAccess aborts and resurrects nothing.
    await expect(writeNoteDraft(draftAccessB, draftPayload)).rejects.toBeDefined();
    expect(await readNoteDraft(draftAccessB)).toBeUndefined();

    // Anti-resurrection without BroadcastChannel: reopen, hydration, post-terminal non-terminal wipe, and fresh re-login.
    const storeR1 = createUserCacheStore({
      userID: 'usr_reopen_race',
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const storeR2 = createUserCacheStore({
      userID: 'usr_reopen_race',
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const storeR3 = createUserCacheStore({
      userID: 'usr_reopen_race',
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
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

    storeR2.close();
    await storeR1.wipe({ terminal: true });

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

    // Terminal wipe (gen 0->1, term 1) followed by non-terminal wipe (gen 1->2, term 1) STILL locks out stale tab at gen 0.
    const storeT1 = createUserCacheStore({
      userID: 'usr_term_nonterm',
      indexedDB: env.idb.factory,
    });
    const storeT2 = createUserCacheStore({
      userID: 'usr_term_nonterm',
      indexedDB: env.idb.factory,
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
    await storeT1.wipe({ terminal: true });
    await storeT1.wipe({ terminal: false });
    expect(
      await storeT2.putRecord(
        { app: 'notes', entityType: 'note', id: 'z', tier: 'core_metadata', data: 'x' },
        staleGenT2,
      ),
    ).toBe(false);
    expect(storeT2.isDisabled()).toBe(true);

    // Fresh re-login store opens cleanly at bumped generation.
    const storeRelogin = createUserCacheStore({
      userID: 'usr_reopen_race',
      indexedDB: env.idb.factory,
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

  it('triggers cross-tab atomic terminal wipe on SSE auth.expired and auth.revoked', async () => {
    for (const sseEvent of ['auth.expired', 'auth.revoked'] as const) {
      const env = createFakeMultiHostEnv({ asyncBroadcast: true });
      try {
        const userID = `usr_${sseEvent.replace('.', '_')}`;
        const tabA = env.createTab();
        const tabB = env.createTab();
        const doneA = deferred<void>();
        const doneB = deferred<void>();
        const endA = vi.fn(() => {
          tabA.queryClient.clear();
          doneA.resolve();
        });
        const endB = vi.fn(() => {
          tabB.queryClient.clear();
          doneB.resolve();
        });

        const sessionA = tabA.openSession({ userID, onEndSession: endA });
        const sessionB = tabB.openSession({ userID, onEndSession: endB });
        sessionA.start();
        await flushMicrotasks();
        sessionB.start();
        await flushMicrotasks();
        tabA.stream.handles[0]!.open({ latestSeq: 1n });
        await flushMicrotasks();

        const storeB = getWorkspaceSessionHostBridge(tabB.host).getActiveStore()!;
        await sessionA.cache.putRecords([
          {
            app: 'mail',
            entityType: 'thread',
            id: 't1',
            tier: 'core_metadata',
            data: { subject: 'x' },
          },
        ]);
        await storeB.open();
        tabA.queryClient.setQueryData(['mail', userID, 'list'], ['item']);
        tabB.queryClient.setQueryData(['mail', userID, 'list'], ['item']);

        tabA.stream.handles[0]!.emit(sseEvent, { reason: 'revoked' });
        await Promise.all([doneA.promise, doneB.promise]);

        expect(endA).toHaveBeenCalledTimes(1);
        expect(endB).toHaveBeenCalledTimes(1);
        expect(tabA.queryClient.getQueryData(['mail', userID, 'list'])).toBeUndefined();
        expect(tabB.queryClient.getQueryData(['mail', userID, 'list'])).toBeUndefined();
        expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(0);
        expect(storeB.isDisabled()).toBe(true);
      } finally {
        env.cleanup();
      }
    }
  });

  it('coalesces concurrent terminal wipes per host by userID even if rotateTabID() runs mid-wipe', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_coalesce_rotate';
    const tab = env.createTab({ initialTabID: 'tab-initial' });
    const onLocalCleanup = vi.fn();
    const onEndSession = vi.fn();
    const authBroadcasts: unknown[] = [];
    const peerCh = env.hub.createChannel(AUTH_BROADCAST_CHANNEL)!;
    peerCh.onmessage = (ev) => authBroadcasts.push(ev.data);
    cleanups.push(() => peerCh.close());

    const session = tab.openSession({ userID, onLocalCleanup, onEndSession });
    session.start();
    await flushMicrotasks();
    tab.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks();

    // Pause IDB write gate so the first terminal wipe stays in flight while tabID rotates.
    const gate = deferred<void>();
    env.idb.writeGate = gate.promise;

    const p1 = session.terminate('sign_out');
    tab.host.rotateTabID('tab-rotated-mid-wipe');
    const p2 = session.terminate('http_401');
    const p3 = tab.host.terminateUser(userID, 'auth.expired');

    expect(p1).toBe(p2);
    expect(onLocalCleanup).toHaveBeenCalledTimes(1);

    env.idb.writeGate = null;
    gate.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r3).toBe(true);
    expect(onLocalCleanup).toHaveBeenCalledTimes(1);
    expect(onEndSession).toHaveBeenCalledTimes(1);
    expect(authBroadcasts).toEqual([
      expect.objectContaining({
        type: 'auth.terminal_wipe',
        tabID: 'tab-rotated-mid-wipe',
        userID,
        reason: 'sign_out',
      }),
    ]);
  });

  it('completes OIDC pre-form-POST wipe without self-terminating its own live dispatcher even after bfcache rotateTabID()', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_oidc_rotate';
    const tabA = env.createTab({ initialTabID: 'tab-A-initial' });
    const tabB = env.createTab({ initialTabID: 'tab-B' });

    const endedA = vi.fn();
    const endedB = vi.fn();
    const steps: string[] = [];
    tabA.host.registerStorageParticipant({
      async clearPersistent() {
        steps.push('drafts-wiped');
      },
    });

    const sessionA = tabA.openSession({ userID, onEndSession: endedA });
    const sessionB = tabB.openSession({ userID, onEndSession: endedB });
    sessionA.start();
    await flushMicrotasks();
    sessionB.start();
    await flushMicrotasks();
    tabA.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks();

    await sessionA.cache.putRecords([
      {
        app: 'drive',
        entityType: 'item',
        id: 'd1',
        tier: 'core_metadata',
        data: { name: 'Tax.pdf' },
      },
    ]);
    await getWorkspaceSessionHostBridge(tabB.host).getActiveStore()!.open();

    // Simulate bfcache wake rotating Tab A's tabID before OIDC sign-out!
    tabA.platform.firePageHide(true);
    await flushMicrotasks();
    tabA.host.rotateTabID('tab-A-after-bfcache');
    tabA.platform.firePageShow(true);
    await flushMicrotasks();

    await sessionA.terminate('sign_out', { skipEndSession: true, keepSyncRunning: true });
    steps.push('wipe-resolved');
    await flushMicrotasks();

    // Before OIDC form-POST submits: IDB wiped, sibling B terminated, Tab A did NOT self-terminate!
    expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(0);
    expect(endedA).not.toHaveBeenCalled();
    expect(endedB).toHaveBeenCalledTimes(1);
    expect(sessionA.getConnectionStatus()).not.toBe('closed');
    steps.push('oidc-form-submitted');

    expect(steps).toEqual(['drafts-wiped', 'wipe-resolved', 'oidc-form-submitted']);
  });

  it('distinguishes historical terminal_wipe_generation on fresh login from live bfcache terminal wipe', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_bfcache_hist';
    // Pre-seed historical terminal_wipe_generation = 1 from an earlier login.
    const histStore = createUserCacheStore({ userID, indexedDB: env.idb.factory });
    await histStore.wipe({ terminal: true });
    histStore.close();

    const tabA = env.createTab();
    const tabB = env.createTab();
    const endedA = vi.fn();
    const sessionA = tabA.openSession({ userID, onEndSession: endedA });
    sessionA.start();
    await flushMicrotasks();
    tabA.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks();

    // Freeze & resume BEFORE storeA opened IDB -> must NOT falsely sign out!
    tabA.platform.fireFreeze();
    tabA.platform.fireResume();
    await flushMicrotasks();
    expect(endedA).not.toHaveBeenCalled();
    expect(sessionA.isLeader()).toBe(true);

    // Open storeA with a record, then freeze Tab A while Tab B runs terminal wipe.
    await sessionA.cache.putRecords([
      {
        app: 'contacts',
        entityType: 'contact',
        id: 'k1',
        tier: 'core_metadata',
        data: { name: 'Ada' },
      },
    ]);
    tabA.platform.firePageHide(true);
    await flushMicrotasks();

    const sessionB = tabB.openSession({ userID });
    await sessionB.terminate('sign_out');
    await flushMicrotasks();

    const wakeEnded = deferred<void>();
    endedA.mockImplementationOnce(() => wakeEnded.resolve());
    tabA.platform.firePageShow(true);
    await wakeEnded.promise;

    expect(endedA).toHaveBeenCalledTimes(1);
  });

  it('bounds terminal wipe to 500 ms and runs full hung-chunk fallback broadcasting on both channels with dynamic getTabID()', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_hung_chunk';
    const tab = env.createTab({
      initialTabID: 'tab-before-rotate',
      wipeTimeoutMs: 500,
      loadRuntime: () => new Promise(() => {}),
    });

    const localCleanup = vi.fn();
    const endSessionSpy = vi.fn();
    const closeHandlesSpy = vi.fn();
    const clearMemorySpy = vi.fn();
    const clearPersistentSpy = vi.fn();
    tab.host.registerStorageParticipant({
      closeHandles: closeHandlesSpy,
      clearMemory: clearMemorySpy,
      clearPersistent: clearPersistentSpy,
    });

    const openStore = createUserCacheStore({ userID, indexedDB: env.idb.factory });
    await openStore.putRecord({
      app: 'mail',
      entityType: 'msg',
      id: 'm1',
      tier: 'core_metadata',
      data: { subject: 'Hung' },
    });
    getWorkspaceSessionHostBridge(tab.host).bindActiveStore(openStore);
    cleanups.push(() => openStore.close());

    const syncBroadcasts: unknown[] = [];
    const authBroadcasts: unknown[] = [];
    const syncPeer = env.hub.createChannel(syncBroadcastChannelName(userID))!;
    const authPeer = env.hub.createChannel(AUTH_BROADCAST_CHANNEL)!;
    syncPeer.onmessage = (ev) => syncBroadcasts.push(ev.data);
    authPeer.onmessage = (ev) => authBroadcasts.push(ev.data);
    cleanups.push(
      () => syncPeer.close(),
      () => authPeer.close(),
    );

    const session = tab.openSession({
      userID,
      onLocalCleanup: localCleanup,
      onEndSession: endSessionSpy,
    });

    // Rotate tabID before wipe to prove fallback uses dynamic getTabID().
    tab.host.rotateTabID('tab-hung-rotated');
    let settled = false;
    const wipeP = session.terminate('sign_out').then((res) => {
      settled = true;
      return res;
    });

    // Local cleanup & memory clear run SYNCHRONOUSLY before timeout.
    expect(localCleanup).toHaveBeenCalledTimes(1);
    expect(clearMemorySpy).toHaveBeenCalledWith(userID, {
      includeSharedKeys: false,
      clearMemoryDrafts: true,
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const res = await wipeP;
    expect(settled).toBe(true);
    expect(res).toEqual({ timedOut: true });
    expect(clearPersistentSpy).toHaveBeenCalledWith(userID, { skipIfAbsent: false });
    expect(closeHandlesSpy).toHaveBeenCalledTimes(1);
    expect(endSessionSpy).toHaveBeenCalledTimes(1);
    expect(openStore.isDisabled()).toBe(true);
    expect(env.idb.getRawStoreEntries(openStore.dbName, 'records')?.size).toBe(0);

    const expectedBroadcast = {
      type: 'auth.terminal_wipe',
      tabID: 'tab-hung-rotated',
      userID,
      reason: 'sign_out',
    };
    expect(syncBroadcasts).toEqual([expectedBroadcast]);
    expect(authBroadcasts).toEqual([expectedBroadcast]);

    // Sibling-triggered hung-chunk fallback marks open store terminally wiped and does not re-broadcast.
    const sibStore = createUserCacheStore({ userID: 'usr_sib_hung', indexedDB: env.idb.factory });
    await sibStore.open();
    getWorkspaceSessionHostBridge(tab.host).bindActiveStore(sibStore);
    cleanups.push(() => sibStore.close());
    const sibEnd = vi.fn();
    const sibSession = tab.openSession({ userID: 'usr_sib_hung', onEndSession: sibEnd });
    const sibWipeP = sibSession.terminate('sibling_wipe', {
      fromSiblingTab: true,
      remoteGeneration: 7,
      timeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(await sibWipeP).toEqual({ timedOut: true });
    expect(sibStore.isDisabled()).toBe(true);
    expect(sibEnd).toHaveBeenCalledTimes(1);

    // Stalled IndexedDB open during sign-out wipe also bounds strictly to 500 ms (499 -> false, +1 -> true).
    const stalledEnv = createFakeMultiHostEnv();
    cleanups.push(() => stalledEnv.cleanup());
    stalledEnv.idb.openGate = deferred<void>().promise;
    const stalledTab = stalledEnv.createTab({ wipeTimeoutMs: 500 });
    const stalledStore = createUserCacheStore({
      userID: 'usr_stalled_idb_wipe',
      indexedDB: stalledEnv.idb.factory,
    });
    getWorkspaceSessionHostBridge(stalledTab.host).bindActiveStore(stalledStore);
    cleanups.push(() => stalledStore.close());
    const stalledSession = stalledTab.openSession({ userID: 'usr_stalled_idb_wipe' });
    let stalledDone = false;
    const stalledWipeP = stalledSession.terminate('sign_out').then((r) => {
      stalledDone = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(stalledDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await stalledWipeP).toEqual({ generation: undefined, timedOut: true });
    expect(stalledDone).toBe(true);
  });

  it('pre-checks indexedDB.databases() on cold 401 (skipping runtime when clean or unavailable) and sweeps leftover outpost-note-recovery in one tx even with zero outpost-cache-v1-* DBs', async () => {
    installFakeIDBKeyRange(cleanups);

    // 1. Clean browser (no Outpost DBs): cold 401 skips loading session/runtime completely!
    {
      const env = createFakeMultiHostEnv();
      try {
        const tab = env.createTab({
          listDatabaseNames: async () => ['some-unrelated-db'],
        });
        expect(await tab.host.wipeOnColdUnauthorized()).toEqual([]);
        expect(tab.runtime.loadRuntimeCalls).toBe(0);

        // Cold 401 via HTTP middleware also skips runtime when clean.
        const client = createHostApiClient(
          tab.host,
          vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
        );
        await client.GET('/api/v1/me');
        await flushMicrotasks();
        expect(tab.runtime.loadRuntimeCalls).toBe(0);
      } finally {
        env.cleanup();
      }
    }

    // 2. indexedDB.databases() unavailable (listDatabaseNames returns null): returns [] with 0 runtime loads!
    {
      const env = createFakeMultiHostEnv();
      try {
        const tab = env.createTab({
          listDatabaseNames: async () => null,
        });
        expect(await tab.host.wipeOnColdUnauthorized()).toEqual([]);
        expect(tab.runtime.loadRuntimeCalls).toBe(0);
      } finally {
        env.cleanup();
      }
    }

    // 3. Leftover outpost-note-recovery ONLY (zero outpost-cache-v1-* DBs):
    //    sweeps all users in a single readwrite tx, bumps per-user logout gen, deletes drafts, never calls deleteDatabase!
    {
      const env = createFakeMultiHostEnv();
      try {
        await seedNoteRecoveryDraft(env.idb.factory, 'usr_notes_1', 'tab1', 'n1', 'Draft 1');
        await seedNoteRecoveryDraft(env.idb.factory, 'usr_notes_2', 'tab2', 'n2', 'Draft 2');
        expect(env.idb.listDatabases()).toEqual([NOTE_RECOVERY_DB_NAME]);

        const deleteDbSpy = vi.spyOn(env.idb.factory, 'deleteDatabase');
        const origOpen = env.idb.factory.open.bind(env.idb.factory);
        let readwriteTxCount = 0;
        vi.spyOn(env.idb.factory, 'open').mockImplementation((name, version) => {
          const req = origOpen(name, version);
          let currentHandler = req.onsuccess;
          const wrapDb = (db: IDBDatabase) => {
            const origTx = db.transaction.bind(db);
            db.transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
              if (name === NOTE_RECOVERY_DB_NAME && mode === 'readwrite') {
                readwriteTxCount += 1;
              }
              return origTx(storeNames, mode);
            }) as IDBDatabase['transaction'];
          };
          Object.defineProperty(req, 'onsuccess', {
            configurable: true,
            get: () => currentHandler,
            set: (fn: typeof req.onsuccess) => {
              currentHandler = fn
                ? function (this: IDBRequest<IDBDatabase>, ev: Event) {
                    if (req.result) wrapDb(req.result);
                    return fn.call(this, ev);
                  }
                : null;
            },
          });
          return req;
        });

        env.storage.setItem('outpost.notes.last.usr_notes_1', '{"note":"n1"}');
        env.storage.setItem('outpost.notes.last.usr_notes_2', '{"note":"n2"}');

        const authMsgs: unknown[] = [];
        const sync1Msgs: unknown[] = [];
        const authCh = env.hub.createChannel(AUTH_BROADCAST_CHANNEL)!;
        const sync1Ch = env.hub.createChannel(syncBroadcastChannelName('usr_notes_1'))!;
        authCh.onmessage = (ev) => authMsgs.push(ev.data);
        sync1Ch.onmessage = (ev) => sync1Msgs.push(ev.data);

        const tab = env.createTab({ initialTabID: 'tab-cold' });
        const wiped = await tab.host.wipeOnColdUnauthorized();

        authCh.close();
        sync1Ch.close();

        expect(wiped.sort()).toEqual(['usr_notes_1', 'usr_notes_2']);
        expect(tab.runtime.loadRuntimeCalls).toBe(1);
        expect(readwriteTxCount).toBe(1);
        expect(deleteDbSpy).not.toHaveBeenCalled();
        expect(env.idb.listDatabases()).toEqual([NOTE_RECOVERY_DB_NAME]);
        expect(
          env.idb
            .getRawStoreEntries(NOTE_RECOVERY_DB_NAME, 'drafts')
            ?.has(JSON.stringify(['draft', 'usr_notes_1', 'tab1', 'n1'])),
        ).toBe(false);
        expect(
          env.idb
            .getRawStoreEntries(NOTE_RECOVERY_DB_NAME, 'drafts')
            ?.has(JSON.stringify(['draft', 'usr_notes_2', 'tab2', 'n2'])),
        ).toBe(false);
        expect(await readNoteRecoveryLogoutGen(env.idb.factory, 'usr_notes_1')).toBe(1);
        expect(await readNoteRecoveryLogoutGen(env.idb.factory, 'usr_notes_2')).toBe(1);
        expect(env.storage.getItem('outpost.notes.last.usr_notes_1')).toBeNull();
        expect(env.storage.getItem('outpost.notes.last.usr_notes_2')).toBeNull();
        expect(sync1Msgs).toContainEqual(
          expect.objectContaining({
            type: 'auth.terminal_wipe',
            tabID: 'tab-cold',
            userID: 'usr_notes_1',
            reason: 'http_401',
          }),
        );
        expect(authMsgs).toContainEqual(
          expect.objectContaining({
            type: 'auth.terminal_wipe',
            userID: 'usr_notes_2',
            reason: 'http_401',
          }),
        );
      } finally {
        env.cleanup();
      }
    }

    // 4. Leftover outpost-cache-v1-* + outpost-note-recovery: wipes both!
    {
      const env = createFakeMultiHostEnv();
      try {
        const coldUser = 'usr_cold_both';
        const coldStore = createUserCacheStore({ userID: coldUser, indexedDB: env.idb.factory });
        await coldStore.putRecord({
          app: 'mail',
          entityType: 'msg',
          id: 'm1',
          tier: 'core_metadata',
          data: { subject: 'Old' },
        });
        coldStore.close();
        await seedNoteRecoveryDraft(env.idb.factory, coldUser, 'tab1', 'n_cold', 'Leftover');

        const tab = env.createTab();
        const wiped = await tab.host.wipeOnColdUnauthorized();
        expect(wiped).toEqual([coldUser]);
        expect(env.idb.getRawStoreEntries(coldStore.dbName, 'records')?.size).toBe(0);
        expect(await readNoteRecoveryLogoutGen(env.idb.factory, coldUser)).toBe(1);
      } finally {
        env.cleanup();
      }
    }
  });

  it('returns true/false from host.terminateUser and supports bindProductionSessionForTest for leaf optimistic suites', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const tab = env.createTab();
    expect(await tab.host.terminateUser('usr_missing', 'sign_out')).toBe(false);

    const onEnd = vi.fn();
    const session = tab.openSession({ userID: 'usr_present', onEndSession: onEnd });
    expect(await tab.host.terminateUser('usr_present', 'sign_out')).toBe(true);
    expect(onEnd).toHaveBeenCalledTimes(1);

    session.dispose();
    expect(await tab.host.terminateUser('usr_present', 'sign_out')).toBe(false);

    // Verify production-host test helper for leaf optimistic tests (#1678).
    const bound = bindProductionSessionForTest({ userID: 'usr_leaf_opt' });
    try {
      expect(workspaceSessionHost.getSession('usr_leaf_opt')).toBe(bound.session);
      expect(bound.session.isLeader()).toBe(true);
      await bound.session.cache.putRecords([
        {
          app: 'tasks',
          entityType: 'task',
          id: 't1',
          tier: 'core_metadata',
          data: { title: 'Leader write' },
        },
      ]);
      expect(await bound.store.listRecords('tasks', 'task')).toHaveLength(1);

      bound.setRole('follower');
      expect(bound.session.isLeader()).toBe(false);
      await bound.session.cache.putRecords([
        {
          app: 'tasks',
          entityType: 'task',
          id: 't2',
          tier: 'core_metadata',
          data: { title: 'Follower blocked' },
        },
      ]);
      expect(await bound.store.listRecords('tasks', 'task')).toHaveLength(1);
    } finally {
      bound.cleanup();
    }
    expect(workspaceSessionHost.getSession('usr_leaf_opt')).toBeNull();
  });

  it('completes cold-401 sweep when runtime chunk loads slower than 500 ms and unsubscribes pre-dispatcher note refresh listeners cleanly', async () => {
    vi.useFakeTimers();

    // 1. Slow runtime chunk (> 500 ms) on cold 401 still completes the leftover-cache wipe.
    {
      const env = createFakeMultiHostEnv();
      try {
        const coldUser = 'usr_slow_cold_401';
        const coldStore = createUserCacheStore({ userID: coldUser, indexedDB: env.idb.factory });
        await coldStore.putRecord({
          app: 'mail',
          entityType: 'msg',
          id: 'm_slow',
          tier: 'core_metadata',
          data: { subject: 'Sensitive' },
        });
        coldStore.close();

        const tab = env.createTab({
          wipeTimeoutMs: 500,
          loadRuntime: () =>
            new Promise((resolve) => {
              setTimeout(() => resolve(tab.runtime.module), 800);
            }),
        });

        const sweepP = tab.host.wipeOnColdUnauthorized();
        await vi.advanceTimersByTimeAsync(800);
        const wiped = await sweepP;

        expect(wiped).toEqual([coldUser]);
        expect(env.idb.getRawStoreEntries(coldStore.dbName, 'records')?.size).toBe(0);
      } finally {
        env.cleanup();
      }
    }

    // 2. subscribeNoteRefresh called before dispatcher loads unsubscribes cleanly after dispatcher attaches.
    {
      const env = createFakeMultiHostEnv();
      try {
        const dispGate = deferred<{
          createWorkspaceEventDispatcher: (typeof import('../realtime/dispatcher'))['createWorkspaceEventDispatcher'];
        }>();
        const tab = env.createTab({
          loadDispatcher: () => dispGate.promise,
        });
        const session = tab.openSession({ userID: 'usr_note_unsub' });
        session.start();
        await flushMicrotasks();

        const onRefresh = vi.fn();
        const unsub = session.subscribeNoteRefresh('note_123', onRefresh);

        const { createWorkspaceEventDispatcher } = await import('../realtime/dispatcher');
        dispGate.resolve({ createWorkspaceEventDispatcher });
        await flushMicrotasks();
        tab.stream.handles[0]!.open({ latestSeq: 1n });
        await flushMicrotasks();

        // Unsubscribe AFTER dispatcher has loaded and attached the forwarded listener.
        unsub();
        onRefresh.mockClear();

        tab.stream.handles[0]!.emit(
          'item.changed',
          { pillar: 'notes', resource_type: 'note', resource_id: 'note_123', op: 'upsert', seq: 2 },
          '2',
        );
        await flushMicrotasks();

        expect(onRefresh).not.toHaveBeenCalled();
      } finally {
        env.cleanup();
      }
    }
  });

  it('blocks new store creation and binding in bootRuntime while an OIDC keepSyncRunning terminal wipe is in flight or completed (C-4)', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_oidc_boot_race';
    const openSpy = vi.spyOn(env.idb.factory, 'open');
    const runtimeGate = deferred<Awaited<ReturnType<typeof tab.runtime.port.loadRuntime>>>();
    const tab = env.createTab({
      loadRuntime: () => runtimeGate.promise,
    });

    const createStoreSpy = vi.fn(tab.runtime.module.createUserCacheStore);
    const attachPersistenceSpy = vi.fn(tab.runtime.module.attachQueryPersistence);
    const wrappedRuntime = {
      ...tab.runtime.module,
      createUserCacheStore: createStoreSpy,
      attachQueryPersistence: attachPersistenceSpy,
    };

    const session = tab.openSession({
      userID,
      initialActiveApp: 'mail',
    });

    // Start bootRuntime (waiting on runtimeGate), then begin OIDC sign-out with keepSyncRunning: true.
    session.start();
    await flushMicrotasks();

    const wipeP = session.terminate('sign_out', {
      skipEndSession: true,
      keepSyncRunning: true,
    });

    // Resolve loadRuntime while the terminal wipe is still in flight.
    runtimeGate.resolve(wrappedRuntime);
    await wipeP;
    await flushMicrotasks(40);

    // bootRuntime must NOT open or bind a new store or attach persistence during or after terminal wipe.
    expect(createStoreSpy).not.toHaveBeenCalled();
    expect(attachPersistenceSpy).not.toHaveBeenCalled();
    expect(getWorkspaceSessionHostBridge(tab.host).getActiveStore()).toBeNull();
    // wipeUserCacheStore may open IDB once during wipe, or 0 times if skipped; verify zero store creation/binding.
    expect(openSpy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size ?? 0).toBe(0);
  });

  it('does not persist weak ETags before leader election completes or on follower tabs', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const userID = 'usr_etag_pre_leader';
    const dispGate = deferred<{
      createWorkspaceEventDispatcher: (typeof import('../realtime/dispatcher'))['createWorkspaceEventDispatcher'];
    }>();

    // Tab 1 opens and starts runtime while Stage 2a dispatcher is still pending.
    const tab1 = env.createTab({
      loadDispatcher: () => dispGate.promise,
    });
    const session1 = tab1.openSession({ userID, initialActiveApp: 'calendar' });
    session1.start();
    await flushMicrotasks(40);

    expect(session1.isLeader()).toBe(false);
    const store1 = getWorkspaceSessionHostBridge(tab1.host).getActiveStore();
    expect(store1).not.toBeNull();

    const seenIfNoneMatch: Array<string | null> = [];
    const client1 = createHostApiClient(
      tab1.host,
      vi.fn(async (input: RequestInfo | URL) => {
        const req = input as Request;
        seenIfNoneMatch.push(req.headers.get('If-None-Match'));
        if (req.headers.get('If-None-Match') === 'W/"cal-1"') {
          return new Response(null, { status: 304, headers: { ETag: 'W/"cal-1"' } });
        }
        return new Response(JSON.stringify({ items: [{ id: 'cal_primary' }] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ETag: 'W/"cal-1"',
          },
        });
      }) as unknown as typeof fetch,
    );

    // Pre-election GET must NOT persist the weak ETag while session.isLeader() is false.
    await client1.GET('/api/v1/calendars');
    await store1!.flush();
    expect(await store1!.getETag('/api/v1/calendars')).toBeUndefined();

    // Resolve dispatcher on tab 1 -> tab 1 elects leader -> weak ETag persists and serves 304.
    dispGate.resolve(await import('../realtime/dispatcher'));
    await flushMicrotasks(40);
    expect(session1.isLeader()).toBe(true);

    await client1.GET('/api/v1/calendars');
    await store1!.flush();
    expect((await store1!.getETag('/api/v1/calendars'))?.etag).toBe('W/"cal-1"');

    const conditionalRes = await client1.GET('/api/v1/calendars');
    expect(conditionalRes.response.status).toBe(200);
    expect(conditionalRes.data).toEqual({ items: [{ id: 'cal_primary' }] });
    expect(seenIfNoneMatch).toEqual([null, null, 'W/"cal-1"']);

    // Tab 2 joins as a follower (tab 1 holds the lock) -> follower must NOT write new weak ETags.
    const tab2 = env.createTab();
    const session2 = tab2.openSession({ userID, initialActiveApp: 'calendar' });
    session2.start();
    await flushMicrotasks(40);
    expect(session2.isLeader()).toBe(false);
    const store2 = getWorkspaceSessionHostBridge(tab2.host).getActiveStore();
    expect(store2).not.toBeNull();

    const client2 = createHostApiClient(
      tab2.host,
      vi.fn(async () => {
        return new Response(JSON.stringify({ items: [{ email: 'vip@example.test' }] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ETag: 'W/"vips-follower"',
          },
        });
      }) as unknown as typeof fetch,
    );

    await client2.GET('/api/v1/mail/vips');
    await store2!.flush();
    expect(await store2!.getETag('/api/v1/mail/vips')).toBeUndefined();
  });
});
