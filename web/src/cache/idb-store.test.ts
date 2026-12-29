import { describe, expect, it } from 'vitest';
import { resolveCacheBudgetBytes } from './budget';
import { createUserCacheStore } from './idb-store';
import { createFakeIndexedDB } from './test-idb';
import { DEFAULT_MAX_CACHE_BYTES } from './types';

const MiB = 1024 * 1024;

describe('UserCacheStore', () => {
  it('isolates IndexedDB databases per User and persists records, snapshots, ETags, and sync_seq across reloads', async () => {
    const idb = createFakeIndexedDB();
    const storeA = createUserCacheStore({
      userID: 'usr_alice',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const storeB = createUserCacheStore({
      userID: 'usr_bob',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    expect(storeA.dbName).not.toBe(storeB.dbName);

    await storeA.putRecord({
      app: 'mail',
      entityType: 'conversation',
      id: 'thr_1',
      tier: 'core_metadata',
      data: { subject: 'Alice thread' },
    });
    await storeA.putSnapshot({
      queryHash: '["mail","usr_alice","folders"]',
      queryKey: ['mail', 'usr_alice', 'folders'],
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox' }],
      dataUpdatedAt: 1000,
      seq: 55n,
    });
    await storeA.putETag({
      requestKey: '/api/v1/mail/conversations?view=inbox',
      etag: 'W/"alice-etag"',
      bodyText: '{"items":[{"id":"thr_1"}]}',
    });
    await storeA.setSyncSeq(55n);

    await storeB.putRecord({
      app: 'mail',
      entityType: 'conversation',
      id: 'thr_1',
      tier: 'core_metadata',
      data: { subject: 'Bob thread' },
    });
    await storeB.setSyncSeq(12n);

    expect(idb.listDatabases()).toEqual(['outpost-cache-v1-usr_alice', 'outpost-cache-v1-usr_bob']);

    // Simulate reload: close storeA and open a fresh instance against the same IDB.
    storeA.close();
    const reloadedA = createUserCacheStore({
      userID: 'usr_alice',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    expect(await reloadedA.getSyncSeq()).toBe(55n);
    expect((await reloadedA.getRecord('mail', 'conversation', 'thr_1'))?.data).toEqual({
      subject: 'Alice thread',
    });
    expect((await reloadedA.getSnapshot('["mail","usr_alice","folders"]'))?.data).toEqual([
      { id: 'inbox' },
    ]);
    expect((await reloadedA.getETag('/api/v1/mail/conversations?view=inbox'))?.etag).toBe(
      'W/"alice-etag"',
    );

    // Wiping Alice must not affect Bob.
    await reloadedA.wipe({ deleteDatabase: true });
    expect(idb.listDatabases()).toEqual(['outpost-cache-v1-usr_bob']);
    expect((await storeB.getRecord('mail', 'conversation', 'thr_1'))?.data).toEqual({
      subject: 'Bob thread',
    });
    expect(await storeB.getSyncSeq()).toBe(12n);
  });

  it('enforces 250 MiB default LRU eviction priority: oldest Mail HTML -> Drive thumbnails -> oldest Note bodies -> core list metadata', async () => {
    const idb = createFakeIndexedDB();
    let clock = 1_000;
    const store = createUserCacheStore({
      userID: 'usr_lru',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 20 * 1024 * MiB }), // 25% = 5 GiB -> capped at 250 MiB
      now: () => clock,
    });

    expect(await store.open()).toBe('idb');
    expect(store.getBudgetBytes()).toBe(DEFAULT_MAX_CACHE_BYTES);
    expect(store.getBudgetBytes()).toBe(250 * MiB);

    // Populate exactly 250 MiB across all priority tiers:
    // - core_metadata: 60 MiB (2 x 30 MiB)
    // - note_body:     60 MiB (2 x 30 MiB: old + new)
    // - drive_thumb:   60 MiB (2 x 30 MiB: old + new)
    // - mail_html:     70 MiB (2 x 35 MiB: old + new)
    // Total = 250 MiB
    clock = 100;
    await store.putRecord({
      app: 'mail',
      entityType: 'list_meta',
      id: 'core_old',
      tier: 'core_metadata',
      data: { list: 'inbox' },
      byteSize: 30 * MiB,
    });
    clock = 110;
    await store.putRecord({
      app: 'contacts',
      entityType: 'directory',
      id: 'core_new',
      tier: 'core_metadata',
      data: { count: 500 },
      byteSize: 30 * MiB,
    });

    clock = 200;
    await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'note_old',
      tier: 'note_body',
      data: '# Old note',
      byteSize: 30 * MiB,
    });
    clock = 210;
    await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'note_new',
      tier: 'note_body',
      data: '# New note',
      byteSize: 30 * MiB,
    });

    clock = 300;
    await store.putRecord({
      app: 'drive',
      entityType: 'thumbnail',
      id: 'thumb_old',
      tier: 'drive_thumbnail',
      data: 'thumb-old',
      byteSize: 30 * MiB,
    });
    clock = 310;
    await store.putRecord({
      app: 'drive',
      entityType: 'thumbnail',
      id: 'thumb_new',
      tier: 'drive_thumbnail',
      data: 'thumb-new',
      byteSize: 30 * MiB,
    });

    clock = 400;
    await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'html_old',
      tier: 'mail_html',
      data: '<p>old</p>',
      byteSize: 35 * MiB,
    });
    clock = 410;
    await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'html_new',
      tier: 'mail_html',
      data: '<p>new</p>',
      byteSize: 35 * MiB,
    });

    expect(store.getStats().totalBytes).toBe(250 * MiB);

    const hasRecord = (app: string, type: string, id: string) =>
      idb.getRawStoreEntries(store.dbName, 'records')?.has(`${app}:${type}:${id}`) ?? false;

    // 1. Add 30 MiB core metadata -> must evict oldest Mail HTML first (`html_old`, 35 MiB),
    // keeping `html_new`, both thumbnails, both notes, and all core metadata. Total = 245 MiB.
    clock = 500;
    await store.putRecord({
      app: 'calendar',
      entityType: 'occurrences',
      id: 'core_cal',
      tier: 'core_metadata',
      data: { events: [] },
      byteSize: 30 * MiB,
    });
    expect(hasRecord('mail', 'message_html', 'html_old')).toBe(false);
    expect(hasRecord('mail', 'message_html', 'html_new')).toBe(true);
    expect(hasRecord('drive', 'thumbnail', 'thumb_old')).toBe(true);
    expect(hasRecord('drive', 'thumbnail', 'thumb_new')).toBe(true);
    expect(hasRecord('notes', 'note_body', 'note_old')).toBe(true);
    expect(hasRecord('mail', 'list_meta', 'core_old')).toBe(true);

    // 2. Add 45 MiB core metadata (245 + 45 = 290 MiB, excess 40 MiB) -> evicts remaining
    // Mail HTML (`html_new`, 35 MiB) AND oldest Drive thumbnail (`thumb_old`, 30 MiB),
    // keeping `thumb_new`, both notes, and all core metadata. Total = 225 MiB.
    clock = 510;
    await store.putRecord({
      app: 'tasks',
      entityType: 'board',
      id: 'core_tasks',
      tier: 'core_metadata',
      data: { tasks: [] },
      byteSize: 45 * MiB,
    });
    expect(hasRecord('mail', 'message_html', 'html_new')).toBe(false);
    expect(hasRecord('drive', 'thumbnail', 'thumb_old')).toBe(false);
    expect(hasRecord('drive', 'thumbnail', 'thumb_new')).toBe(true);
    expect(hasRecord('notes', 'note_body', 'note_old')).toBe(true);
    expect(hasRecord('notes', 'note_body', 'note_new')).toBe(true);
    expect(hasRecord('mail', 'list_meta', 'core_old')).toBe(true);

    // 3. Touch `note_old` via `getRecord` so `note_new` becomes the older note body, then add 60 MiB
    // core metadata (225 + 60 = 285 MiB, excess 35 MiB) -> evicts `thumb_new` (30 MiB, last Drive thumbnail)
    // and `note_new` (30 MiB, now oldest Note body), keeping `note_old` and core metadata! Total = 225 MiB.
    clock = 520;
    expect(await store.getRecord('notes', 'note_body', 'note_old')).toBeDefined();
    clock = 530;
    await store.putRecord({
      app: 'drive',
      entityType: 'tree',
      id: 'core_drive',
      tier: 'core_metadata',
      data: { items: [] },
      byteSize: 60 * MiB,
    });
    expect(hasRecord('drive', 'thumbnail', 'thumb_new')).toBe(false);
    expect(hasRecord('notes', 'note_body', 'note_new')).toBe(false);
    expect(hasRecord('notes', 'note_body', 'note_old')).toBe(true);
    expect(hasRecord('mail', 'list_meta', 'core_old')).toBe(true);

    // 4. Add 60 MiB more core metadata (225 + 60 = 285 MiB, excess 35 MiB) -> evicts last Note body
    // (`note_old`, 30 MiB) and finally oldest `core_metadata` (`core_old`, 30 MiB)
    // ONLY because all lower tiers are now empty and cache is full. Total = 225 MiB.
    clock = 540;
    await store.putRecord({
      app: 'notes',
      entityType: 'list',
      id: 'core_notes_list',
      tier: 'core_metadata',
      data: { notes: [] },
      byteSize: 60 * MiB,
    });
    expect(hasRecord('notes', 'note_body', 'note_old')).toBe(false);
    expect(hasRecord('mail', 'list_meta', 'core_old')).toBe(false);
    expect(hasRecord('contacts', 'directory', 'core_new')).toBe(true);
    expect(await store.getRecord('mail', 'list_meta', 'core_old')).toBeUndefined();
    expect(await store.getRecord('contacts', 'directory', 'core_new')).toBeDefined();
    expect(store.getStats().totalBytes).toBeLessThanOrEqual(250 * MiB);
  });

  it('auto-clamps the LRU budget to <= 25% of navigator.storage.estimate().quota on tight profiles', async () => {
    // 400 MiB Incognito-like quota -> 25% = 100 MiB (< 250 MiB default)
    expect(
      await resolveCacheBudgetBytes({
        estimateStorage: async () => ({ quota: 400 * MiB }),
      }),
    ).toBe(100 * MiB);

    // 2 GiB disk quota -> 25% = 512 MiB -> capped at 250 MiB default
    expect(
      await resolveCacheBudgetBytes({
        estimateStorage: async () => ({ quota: 2048 * MiB }),
      }),
    ).toBe(250 * MiB);

    // Estimate error -> safe fallback to 250 MiB default
    expect(
      await resolveCacheBudgetBytes({
        estimateStorage: async () => {
          throw new Error('restricted');
        },
      }),
    ).toBe(250 * MiB);

    // End-to-end enforcement on a tight 4 MiB quota -> 25% = 1 MiB cap.
    const idb = createFakeIndexedDB();
    let clock = 10;
    const store = createUserCacheStore({
      userID: 'usr_tight',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 4 * MiB }),
      now: () => ++clock,
    });

    await store.open();
    expect(store.getBudgetBytes()).toBe(1 * MiB);

    await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'm1',
      tier: 'mail_html',
      data: 'html-1',
      byteSize: 600 * 1024,
    });
    await store.putRecord({
      app: 'mail',
      entityType: 'list',
      id: 'meta1',
      tier: 'core_metadata',
      data: 'meta-1',
      byteSize: 500 * 1024,
    });

    // 600 KiB + 500 KiB > 1 MiB -> `m1` (mail_html) evicted, `meta1` kept!
    expect(await store.getRecord('mail', 'message_html', 'm1')).toBeUndefined();
    expect(await store.getRecord('mail', 'list', 'meta1')).toBeDefined();
    expect(store.getStats().totalBytes).toBe(500 * 1024);

    // Single entry larger than entire clamped budget is skipped without wiping core_metadata.
    const storedHuge = await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'huge',
      tier: 'mail_html',
      data: 'huge',
      byteSize: 2 * MiB,
    });
    expect(storedHuge).toBe(false);
    expect(await store.getRecord('mail', 'list', 'meta1')).toBeDefined();
  });

  it('recovers from transient QuotaExceededError via emergency eviction and degrades cleanly to RAM-only on persistent QuotaExceededError', async () => {
    const idb = createFakeIndexedDB();
    let clock = 100;
    const store = createUserCacheStore({
      userID: 'usr_quota',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
      now: () => ++clock,
    });

    await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'evictable_html',
      tier: 'mail_html',
      data: '<p>big</p>',
      byteSize: 100 * 1024,
    });
    await store.putRecord({
      app: 'mail',
      entityType: 'list',
      id: 'important_meta',
      tier: 'core_metadata',
      data: { inbox: true },
      byteSize: 10 * 1024,
    });

    // 1. Transient QuotaExceededError: triggers emergency eviction of mail_html and retries once in IDB!
    idb.failNextPutWithQuotaExceeded = 1;
    const recovered = await store.putRecord({
      app: 'calendar',
      entityType: 'occurrences',
      id: 'cal_1',
      tier: 'core_metadata',
      data: { range: '2026-12' },
      byteSize: 20 * 1024,
    });
    expect(recovered).toBe(true);
    expect(store.getMode()).toBe('idb');
    expect(await store.getRecord('mail', 'message_html', 'evictable_html')).toBeUndefined();
    expect(await store.getRecord('calendar', 'occurrences', 'cal_1')).toBeDefined();
    expect(await store.getRecord('mail', 'list', 'important_meta')).toBeDefined();

    // 2. Persistent QuotaExceededError: degrades cleanly to RAM-only without throwing and serves data from RAM.
    idb.failAllPutsWithQuotaExceeded = true;
    const storedInRam = await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'note_ram',
      tier: 'note_body',
      data: '# Stored in RAM fallback',
      byteSize: 4 * 1024,
    });
    expect(storedInRam).toBe(true);
    expect(store.getMode()).toBe('ram-only');
    expect((await store.getRecord('notes', 'note_body', 'note_ram'))?.data).toBe(
      '# Stored in RAM fallback',
    );
  });

  it('degrades cleanly to RAM-only when IndexedDB is unavailable or open fails/blocks', async () => {
    // 1. indexedDB is null / unavailable
    const noIdbStore = createUserCacheStore({
      userID: 'usr_noidb',
      indexedDB: null,
      maxBytes: 1024,
    });
    expect(await noIdbStore.open()).toBe('ram-only');
    await noIdbStore.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 't1',
      tier: 'core_metadata',
      data: { title: 'Ship it' },
      byteSize: 512,
    });
    expect((await noIdbStore.getRecord('tasks', 'task', 't1'))?.data).toEqual({ title: 'Ship it' });

    // 2. indexedDB.open fails
    const brokenIdb = createFakeIndexedDB();
    brokenIdb.failOpenWith = new Error('LevelDB corrupted');
    const brokenStore = createUserCacheStore({
      userID: 'usr_broken',
      indexedDB: brokenIdb.factory,
    });
    expect(await brokenStore.open()).toBe('ram-only');
    expect(
      await brokenStore.putSnapshot({
        queryHash: 'h1',
        queryKey: ['tasks', 'usr_broken', 'list'],
        app: 'tasks',
        tier: 'core_metadata',
        data: [],
        dataUpdatedAt: 1,
      }),
    ).toBe(true);
    expect((await brokenStore.getSnapshot('h1'))?.data).toEqual([]);
  });

  it('aborts stale sibling writes atomically after wipe (keeping generation row) and lets sibling recover cleanly (B1, I8)', async () => {
    const idb = createFakeIndexedDB();
    const tabA = createUserCacheStore({
      userID: 'usr_gen',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const tabB = createUserCacheStore({
      userID: 'usr_gen',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    await tabA.putRecord({
      app: 'mail',
      entityType: 'conversation',
      id: 'secret_1',
      tier: 'core_metadata',
      data: { subject: 'Private' },
    });
    expect((await tabB.getRecord('mail', 'conversation', 'secret_1'))?.data).toEqual({
      subject: 'Private',
    });
    const staleGenB = tabB.getGeneration();

    // Tab A wipes in place (default wipe keeps DB + bumped generation row).
    const bumpedGen = await tabA.wipe();
    expect(bumpedGen).toBeGreaterThan(staleGenB);

    // Tab B tries to write at its stale generation -> must fail, never resurrect on disk,
    // clear Tab B's stale RAM mirror, and adopt the bumped generation!
    const written = await tabB.putRecord(
      {
        app: 'mail',
        entityType: 'conversation',
        id: 'zombie',
        tier: 'core_metadata',
        data: { subject: 'Should not resurrect' },
      },
      staleGenB,
    );
    expect(written).toBe(false);
    expect(idb.getRawStoreEntries(tabA.dbName, 'records')?.size).toBe(0);
    expect(await tabB.getRecord('mail', 'conversation', 'secret_1')).toBeUndefined();
    expect(tabB.getGeneration()).toBe(bumpedGen);

    // Subsequent write from Tab B at the adopted generation succeeds cleanly.
    expect(
      await tabB.putRecord({
        app: 'mail',
        entityType: 'conversation',
        id: 'fresh_after_relogin',
        tier: 'core_metadata',
        data: { subject: 'Fresh' },
      }),
    ).toBe(true);
    expect((await tabB.getRecord('mail', 'conversation', 'fresh_after_relogin'))?.data).toEqual({
      subject: 'Fresh',
    });
  });

  it('wipes IndexedDB on disk even when the store is disabled or in RAM-only mode (I2)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_wipe_disabled',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'n1',
      tier: 'note_body',
      data: 'secret note',
    });
    expect(idb.getRawStoreEntries(store.dbName, 'records')?.size).toBe(1);

    // Disable caching first (natural order for #1395), then wipe -> disk MUST be cleared.
    store.setDisabled(true);
    await store.wipe();
    expect(idb.getRawStoreEntries(store.dbName, 'records')?.size).toBe(0);

    // Re-enable, write, degrade to RAM-only via persistent quota error, then wipe -> disk MUST still be cleared.
    store.setDisabled(false);
    await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'n2',
      tier: 'note_body',
      data: 'disk row',
    });
    idb.failAllPutsWithQuotaExceeded = true;
    await store.putRecord({
      app: 'notes',
      entityType: 'note_body',
      id: 'n3',
      tier: 'note_body',
      data: 'ram row',
    });
    expect(store.getMode()).toBe('ram-only');
    idb.failAllPutsWithQuotaExceeded = false;

    await store.wipe();
    expect(idb.getRawStoreEntries(store.dbName, 'records')?.size).toBe(0);
    expect(await store.getRecord('notes', 'note_body', 'n3')).toBeUndefined();
  });

  it('never evicts higher-priority core_metadata to make room for a lower-tier Mail HTML write (N1)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_tier_guard',
      indexedDB: idb.factory,
      maxBytes: 1000,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    await store.putRecord({
      app: 'mail',
      entityType: 'list',
      id: 'core_1',
      tier: 'core_metadata',
      data: 'inbox-list',
      byteSize: 800,
    });

    // Attempting to store a 400-byte Mail HTML body when only core_metadata exists must skip
    // persisting the HTML body rather than evicting core_metadata.
    const stored = await store.putRecord({
      app: 'mail',
      entityType: 'message_html',
      id: 'html_1',
      tier: 'mail_html',
      data: '<p>body</p>',
      byteSize: 400,
    });
    expect(stored).toBe(false);
    expect(await store.getRecord('mail', 'list', 'core_1')).toBeDefined();
    expect(await store.getRecord('mail', 'message_html', 'html_1')).toBeUndefined();
  });

  it('does not degrade IDB to RAM-only on DataCloneError or closed-handle InvalidStateError (I6)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_resilient',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await store.open();

    // 1. Uncloneable value (DataCloneError) is dropped cleanly; store stays in 'idb' mode.
    idb.failNextPutWithError = new DOMException('Could not be cloned', 'DataCloneError');
    const bad = await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 'bad_1',
      tier: 'core_metadata',
      data: { title: 'bad' },
    });
    expect(bad).toBe(false);
    expect(store.getMode()).toBe('idb');

    // 2. Closed handle (InvalidStateError) reopens once and succeeds in 'idb' mode.
    idb.failNextTxWithInvalidState = true;
    const good = await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 'good_1',
      tier: 'core_metadata',
      data: { title: 'recovered' },
    });
    expect(good).toBe(true);
    expect(store.getMode()).toBe('idb');
    expect((await store.getRecord('tasks', 'task', 'good_1'))?.data).toEqual({
      title: 'recovered',
    });
  });

  it('prevents an in-flight write from refilling RAM after a concurrent wipe (I3)', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID: 'usr_race',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await store.open();

    let releaseWrite!: () => void;
    idb.writeGate = new Promise<void>((res) => {
      releaseWrite = res;
    });

    const pendingWrite = store.putRecord({
      app: 'mail',
      entityType: 'conversation',
      id: 'in_flight',
      tier: 'core_metadata',
      data: { subject: 'In flight' },
    });

    // Wipe while the write transaction is paused in flight.
    const wipePromise = store.wipe();
    idb.writeGate = null;
    releaseWrite();

    expect(await pendingWrite).toBe(false);
    await wipePromise;
    expect(await store.getRecord('mail', 'conversation', 'in_flight')).toBeUndefined();
  });

  it('keeps bulk listRecords scans linear and preserves hot RAM-mirrored ETags when records exceed ramMirrorMaxBytes', async () => {
    const idb = createFakeIndexedDB();
    let clock = 1_000;
    const store = createUserCacheStore({
      userID: 'usr_search_bulk',
      indexedDB: idb.factory,
      maxBytes: 250 * MiB,
      ramMirrorMaxBytes: 512 * 1024, // 512 KiB RAM mirror cap
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
      now: () => ++clock,
    });

    await store.putETag({
      requestKey: '/api/v1/mail/conversations?view=inbox',
      etag: 'W/"hot-etag"',
      bodyText: '{"items":[]}',
      tier: 'core_metadata',
      byteSize: 1024,
    });

    // Seed 2,500 records (2.5 MiB > 512 KiB RAM mirror cap) directly in a few batches.
    const batchSize = 500;
    for (let b = 0; b < 5; b += 1) {
      const batch = Array.from({ length: batchSize }, (_, i) => {
        const idx = b * batchSize + i;
        return {
          app: 'mail' as const,
          entityType: 'mail_message',
          id: `msg_${idx}`,
          tier: 'core_metadata' as const,
          data: { id: `msg_${idx}`, subject: `Subject ${idx}` },
          byteSize: 1024,
        };
      });
      expect(await store.putRecords(batch)).toBe(true);
    }

    // Insert a lower-tier ETag into the RAM mirror; if listRecords mirrored
    // core_metadata bulk scans into RAM, this lower-tier ETag would be evicted.
    await store.putETag({
      requestKey: '/api/v1/mail/conversations?view=inbox',
      etag: 'W/"hot-etag-2"',
      bodyText: '{"items":[]}',
      tier: 'mail_html',
      byteSize: 1024,
    });
    expect(store.peekETag('/api/v1/mail/conversations?view=inbox')?.etag).toBe('W/"hot-etag-2"');

    // Bulk scan (as Unified Local Search does) must NOT thrash/evict the hot RAM mirror
    // and must run linearly without O(N^2 log N) trimRamMirror stalls.
    const listed = await store.listRecords('mail', 'mail_message');
    expect(listed).toHaveLength(2500);
    expect(store.peekETag('/api/v1/mail/conversations?view=inbox')?.etag).toBe('W/"hot-etag-2"');
  });

  it('evicts RAM mirror entries in tier + LRU order without dropping smaller RAM entries for oversized disk records', async () => {
    const idb = createFakeIndexedDB();
    let clock = 100;
    const store = createUserCacheStore({
      userID: 'usr_ram_mirror_order',
      indexedDB: idb.factory,
      maxBytes: 10 * MiB,
      ramMirrorMaxBytes: 2500,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
      now: () => ++clock,
    });

    await store.putETag({
      requestKey: '/api/v1/mail/html/1',
      etag: 'W/"html-1"',
      bodyText: 'a',
      tier: 'mail_html',
      byteSize: 1000,
    });
    await store.putETag({
      requestKey: '/api/v1/mail/core/1',
      etag: 'W/"core-1"',
      bodyText: 'b',
      tier: 'core_metadata',
      byteSize: 1000,
    });
    // Adding another 1000-byte core_metadata entry exceeds 2500 -> evicts mail_html first, keeps core_1.
    await store.putETag({
      requestKey: '/api/v1/mail/core/2',
      etag: 'W/"core-2"',
      bodyText: 'c',
      tier: 'core_metadata',
      byteSize: 1000,
    });
    expect(store.peekETag('/api/v1/mail/html/1')).toBeUndefined();
    expect(store.peekETag('/api/v1/mail/core/1')?.etag).toBe('W/"core-1"');
    expect(store.peekETag('/api/v1/mail/core/2')?.etag).toBe('W/"core-2"');

    // Touch core/1 so core/2 becomes the oldest core_metadata entry in RAM.
    expect(store.peekETag('/api/v1/mail/core/1')?.etag).toBe('W/"core-1"');

    // Adding core/3 (1000 bytes) evicts core/2 (oldest), keeping core/1 and core/3.
    await store.putETag({
      requestKey: '/api/v1/mail/core/3',
      etag: 'W/"core-3"',
      bodyText: 'd',
      tier: 'core_metadata',
      byteSize: 1000,
    });
    expect(store.peekETag('/api/v1/mail/core/2')).toBeUndefined();
    expect(store.peekETag('/api/v1/mail/core/1')?.etag).toBe('W/"core-1"');
    expect(store.peekETag('/api/v1/mail/core/3')?.etag).toBe('W/"core-3"');

    // Storing a single 4000-byte record (> 2500-byte ramMirrorMaxBytes) persists to disk
    // without wiping the smaller hot RAM mirror entries.
    expect(
      await store.putRecord({
        app: 'notes',
        entityType: 'note',
        id: 'big_note',
        tier: 'note_body',
        data: { body: 'big' },
        byteSize: 4000,
      }),
    ).toBe(true);
    expect(store.peekETag('/api/v1/mail/core/1')?.etag).toBe('W/"core-1"');
    expect(store.peekETag('/api/v1/mail/core/3')?.etag).toBe('W/"core-3"');
    expect((await store.getRecord('notes', 'note', 'big_note'))?.data).toEqual({ body: 'big' });
  });

  it('keeps the most recently accessed entries in RAM when hydration exceeds ramMirrorMaxBytes regardless of key order', async () => {
    const idb = createFakeIndexedDB();
    const writer = createUserCacheStore({
      userID: 'usr_hydrate_lru',
      indexedDB: idb.factory,
      maxBytes: 10 * MiB,
      ramMirrorMaxBytes: 10 * MiB,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    // Key order (`a` < `b` < `c`) is opposite to recency (`a` newest, `c` oldest).
    await writer.putETag({
      requestKey: '/api/v1/mail/a',
      etag: 'W/"newest"',
      bodyText: 'a',
      app: 'mail',
      tier: 'core_metadata',
      byteSize: 1000,
      lastAccessedAt: 300,
    });
    await writer.putETag({
      requestKey: '/api/v1/mail/b',
      etag: 'W/"middle"',
      bodyText: 'b',
      app: 'mail',
      tier: 'core_metadata',
      byteSize: 1000,
      lastAccessedAt: 200,
    });
    await writer.putETag({
      requestKey: '/api/v1/mail/c',
      etag: 'W/"oldest"',
      bodyText: 'c',
      app: 'mail',
      tier: 'core_metadata',
      byteSize: 1000,
      lastAccessedAt: 100,
    });
    writer.close();

    // Reload with a 2,500-byte RAM mirror cap so hydration must evict 1 of the 3 entries.
    const reader = createUserCacheStore({
      userID: 'usr_hydrate_lru',
      indexedDB: idb.factory,
      maxBytes: 10 * MiB,
      ramMirrorMaxBytes: 2500,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await reader.readAppHydrationBundle('mail');

    expect(reader.peekETag('/api/v1/mail/a')?.etag).toBe('W/"newest"');
    expect(reader.peekETag('/api/v1/mail/b')?.etag).toBe('W/"middle"');
    expect(reader.peekETag('/api/v1/mail/c')).toBeUndefined();
  });
});
