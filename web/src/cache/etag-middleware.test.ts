import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOutpostClient } from '@outpost/api-client';
import { LATEST_SEQ_HEADER } from '../api/query-seq';
import { createWorkspaceSessionHost, getWorkspaceSessionHostBridge } from '../session/host';
import { createFakeBrowserPlatform } from '../session/test-helpers';
import {
  createConditionalETagMiddleware,
  type ConditionalETagMiddlewareOptions,
} from './etag-middleware';
import { createUserCacheStore } from './idb-store';
import { createFakeIndexedDB } from './test-idb';

const MiB = 1024 * 1024;

class BrowserLikeRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const absolute = rawUrl.startsWith('/') ? `https://outpost.example.test${rawUrl}` : rawUrl;
    super(absolute, init);
  }
}

function makeClient(
  customFetch: typeof fetch,
  getStore: () => ReturnType<typeof createUserCacheStore> | null,
  options?: Omit<ConditionalETagMiddlewareOptions, 'getStore'>,
) {
  const client = createOutpostClient({
    cache: 'no-store',
    fetch: customFetch,
    Request: BrowserLikeRequest,
  });
  client.use(createConditionalETagMiddleware({ getStore, ...options }));
  return client;
}

describe('createConditionalETagMiddleware', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores weak ETags and short-circuits 304 Not Modified without advancing global sync_seq or using browser HTTP disk cache (AC3, I1)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_etag',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const seenRequests: Request[] = [];
    const payload = { items: [{ id: 'thr_1', subject: 'Hello' }], has_more: false };

    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      seenRequests.push(req);
      if (req.headers.get('If-None-Match') === 'W/"seq-42"') {
        return new Response(null, {
          status: 304,
          headers: {
            'Cache-Control': 'private, no-store',
            ETag: 'W/"seq-42"',
            [LATEST_SEQ_HEADER]: '43',
          },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-store',
          ETag: 'W/"seq-42"',
          [LATEST_SEQ_HEADER]: '42',
        },
      });
    });

    const client = makeClient(customFetch as unknown as typeof fetch, () => store);

    // 1. Cold GET: no If-None-Match, cache: 'no-store', stores weak ETag + body.
    const first = await client.GET('/api/v1/mail/conversations', {
      params: { query: { view: 'all_inboxes' } },
    });
    expect(first.response.status).toBe(200);
    expect(first.data).toEqual(payload);
    expect(seenRequests[0]!.cache).toBe('no-store');
    expect(seenRequests[0]!.headers.get('If-None-Match')).toBeNull();

    // 2. Warm GET: sends If-None-Match, gets 304, returns parsed cached data with updated seq header.
    const second = await client.GET('/api/v1/mail/conversations', {
      params: { query: { view: 'all_inboxes' } },
    });
    expect(seenRequests[1]!.headers.get('If-None-Match')).toBe('W/"seq-42"');
    expect(second.response.status).toBe(200);
    expect(second.response.headers.get(LATEST_SEQ_HEADER)).toBe('43');
    expect(second.data).toEqual(payload);

    await store.flush();
    // Individual GETs must NOT advance global delta-sync `sync_seq` cursor (I1),
    // while per-ETag seq is updated cleanly.
    expect(await store.getSyncSeq()).toBeUndefined();
    expect((await store.getETag('/api/v1/mail/conversations?view=all_inboxes'))?.seq).toBe('43');

    // 3. Simulated cold reload: brand-new store + client reading persisted IDB still hits 304!
    store.close();
    const reloadedStore = createUserCacheStore({
      userID: 'usr_etag',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const reloadedClient = makeClient(customFetch as unknown as typeof fetch, () => reloadedStore);

    const third = await reloadedClient.GET('/api/v1/mail/conversations', {
      params: { query: { view: 'all_inboxes' } },
    });
    expect(seenRequests[2]!.headers.get('If-None-Match')).toBe('W/"seq-42"');
    expect(third.response.status).toBe(200);
    expect(third.data).toEqual(payload);
  });

  it('ignores strong ETags and never sends If-None-Match for single-item optimistic-concurrency routes', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_strong',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const seenHeaders: Array<string | null> = [];
    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      seenHeaders.push(req.headers.get('If-None-Match'));
      return new Response(JSON.stringify({ id: 'note_1', content: 'hello' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-store',
          ETag: '"strong-etag-1"',
        },
      });
    });

    const client = makeClient(customFetch as unknown as typeof fetch, () => store);

    await client.GET('/api/v1/notes/{id}', { params: { path: { id: 'note_1' } } });
    await store.flush();
    await client.GET('/api/v1/notes/{id}', { params: { path: { id: 'note_1' } } });

    expect(seenHeaders).toEqual([null, null]);
    expect(await store.getETag('/api/v1/notes/note_1')).toBeUndefined();
  });

  it('skips excluded auth/meta routes and preserves caller-supplied If-None-Match headers', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_excl',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const seen: Array<{ url: string; inm: string | null }> = [];
    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      seen.push({ url: req.url, inm: req.headers.get('If-None-Match') });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ETag: 'W/"should-skip-meta"',
        },
      });
    });

    const client = makeClient(customFetch as unknown as typeof fetch, () => store);
    await client.GET('/api/v1/me');
    await store.flush();
    await client.GET('/api/v1/me');
    expect(seen.map((s) => s.inm)).toEqual([null, null]);

    await client.GET('/api/v1/mail/vips', {
      headers: { 'If-None-Match': 'W/"caller-tag"' },
    });
    expect(seen[2]!.inm).toBe('W/"caller-tag"');
  });

  it('retries unconditionally with unbound fetch (no Illegal invocation) when cache is wiped mid-flight before a 304 arrives (I5)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_wipe_race',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    await store.putETag({
      requestKey: '/api/v1/mail/vips',
      etag: 'W/"old-etag"',
      bodyText: JSON.stringify({ items: [{ email: 'stale@example.com' }] }),
    });

    let call = 0;
    // Mimics native `window.fetch` which throws TypeError('Illegal invocation')
    // if called as a method on `options` (`reqOpts.fetch(...)`).
    async function strictWindowLikeFetch(
      this: unknown,
      input: RequestInfo | URL,
    ): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      const req = input as Request;
      call += 1;
      if (call === 1) {
        expect(req.headers.get('If-None-Match')).toBe('W/"old-etag"');
        await store.wipe();
        return new Response(null, { status: 304, headers: { ETag: 'W/"old-etag"' } });
      }
      expect(req.headers.get('If-None-Match')).toBeNull();
      return new Response(JSON.stringify({ items: [{ email: 'fresh@example.com' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const client = makeClient(strictWindowLikeFetch as unknown as typeof fetch, () => store);
    const result = await client.GET('/api/v1/mail/vips');
    expect(call).toBe(2);
    expect(result.response.status).toBe(200);
    expect(result.data).toEqual({ items: [{ email: 'fresh@example.com' }] });
  });

  it('bounds ETag lookup when IndexedDB is stalled so network GETs fall through without blocking (B2)', async () => {
    vi.useFakeTimers();
    const idb = createFakeIndexedDB();
    let releaseOpen!: () => void;
    idb.openGate = new Promise<void>((res) => {
      releaseOpen = res;
    });

    const store = createUserCacheStore({
      userID: 'usr_stalled',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      expect(req.headers.get('If-None-Match')).toBeNull();
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const client = makeClient(customFetch as unknown as typeof fetch, () => store, {
      lookupTimeoutMs: 25,
    });
    const pending = client.GET('/api/v1/mail/vips');

    // Advance 25 ms -> lookup times out and fetch fires immediately even though IDB is still stalled!
    await vi.advanceTimersByTimeAsync(25);
    const res = await pending;
    expect(customFetch).toHaveBeenCalledTimes(1);
    expect(res.response.status).toBe(200);

    idb.openGate = null;
    releaseOpen();
  });

  it('never stamps a new ETag onto a replaced body or overwrites with an older seq (I4)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_etag_order',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    await store.putETag({
      requestKey: '/api/v1/mail/vips',
      etag: 'W/"seq-20"',
      bodyText: '{"items":["v20"]}',
      seq: 20n,
    });

    // Older out-of-order 200 (seq 10 < 20) must be rejected.
    expect(
      await store.putETag({
        requestKey: '/api/v1/mail/vips',
        etag: 'W/"seq-10"',
        bodyText: '{"items":["v10"]}',
        seq: 10n,
      }),
    ).toBe(false);

    // Touch expecting W/"seq-10" must NOT overwrite W/"seq-20".
    await store.touchETag('/api/v1/mail/vips', 'W/"seq-10"', { etag: 'W/"bogus"', seq: 25n });
    const current = await store.getETag('/api/v1/mail/vips');
    expect(current?.etag).toBe('W/"seq-20"');
    expect(current?.bodyText).toBe('{"items":["v20"]}');
    expect(current?.seq).toBe('20');
  });

  it('respects injected isLeader, getActiveUserID, and onObserveLatestSeq callbacks without ambient globals', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_cb',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const observedSeqs: Array<{ userID: string; seq: bigint }> = [];
    let activeStore: ReturnType<typeof createUserCacheStore> | null = null;
    let leader = false;

    const customFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ items: [{ email: 'vip@example.com' }] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ETag: 'W/"seq-77"',
            [LATEST_SEQ_HEADER]: '77',
          },
        }),
    );

    const client = makeClient(customFetch as unknown as typeof fetch, () => activeStore, {
      getActiveUserID: () => 'usr_cb',
      isLeader: () => leader,
      onObserveLatestSeq: (userID, seq) => observedSeqs.push({ userID, seq }),
    });

    // Before store opens, X-Outpost-Latest-Seq is still captured via getActiveUserID.
    await client.GET('/api/v1/mail/vips');
    expect(observedSeqs).toEqual([{ userID: 'usr_cb', seq: 77n }]);

    // Follower tabs do not persist weak ETags to IDB.
    activeStore = store;
    await client.GET('/api/v1/mail/vips');
    await store.flush();
    expect(await store.getETag('/api/v1/mail/vips')).toBeUndefined();

    // Leader tabs persist weak ETags cleanly.
    leader = true;
    await client.GET('/api/v1/mail/vips');
    await store.flush();
    expect((await store.getETag('/api/v1/mail/vips'))?.etag).toBe('W/"seq-77"');
    store.close();
  });

  it('routes weak ETag/304, Date observation, pre-open seq capture, and follower write gating through host.createHttpMiddleware()', async () => {
    const fakePlatform = createFakeBrowserPlatform({
      initialNowMs: Date.parse('2026-12-30T10:00:00.000Z'),
    });
    const host = createWorkspaceSessionHost({ platform: fakePlatform.port });
    const bridge = getWorkspaceSessionHostBridge(host);

    const store = createUserCacheStore({
      userID: 'usr_host_etag',
      indexedDB: fakePlatform.idb!.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const seenInm: Array<string | null> = [];
    const payload = { items: [{ email: 'host@example.test' }] };
    const customFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      seenInm.push(req.headers.get('If-None-Match'));
      if (req.headers.get('If-None-Match') === 'W/"host-1"') {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: 'W/"host-1"',
            Date: 'Wed, 30 Dec 2026 10:00:10 GMT',
            [LATEST_SEQ_HEADER]: '102',
          },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ETag: 'W/"host-1"',
          Date: 'Wed, 30 Dec 2026 10:00:05 GMT',
          [LATEST_SEQ_HEADER]: '101',
        },
      });
    });

    const client = createOutpostClient({
      cache: 'no-store',
      fetch: customFetch as unknown as typeof fetch,
      Request: BrowserLikeRequest,
    });
    client.use(host.createHttpMiddleware());

    // Pre-open GET still captures Date + X-Outpost-Latest-Seq for the active policy user.
    bridge.setBrowserCachePolicy('usr_host_etag', true);
    await client.GET('/api/v1/mail/vips');
    expect(host.getServerClockOffsetMs()).toBe(5_000);
    expect(bridge.consumePreOpenApiSeq('usr_host_etag')).toBe(101n);

    // Follower role skips writing weak ETag.
    bridge.bindActiveStore(store);
    bridge.setSyncLeaderRole('usr_host_etag', 'follower');
    await client.GET('/api/v1/mail/vips');
    await store.flush();
    expect(await store.getETag('/api/v1/mail/vips')).toBeUndefined();

    // Leader role persists weak ETag and short-circuits 304 on the next GET.
    bridge.setSyncLeaderRole('usr_host_etag', 'leader');
    const cold = await client.GET('/api/v1/mail/vips');
    expect(cold.response.status).toBe(200);
    await store.flush();

    const warm = await client.GET('/api/v1/mail/vips');
    expect(warm.response.status).toBe(200);
    expect(warm.data).toEqual(payload);
    expect(seenInm.at(-1)).toBe('W/"host-1"');
    expect(host.getServerClockOffsetMs()).toBe(10_000);
    expect((await store.getETag('/api/v1/mail/vips'))?.seq).toBe('102');

    store.close();
    host.resetForTesting();
  });
});
