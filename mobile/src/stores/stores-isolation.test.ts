/** @jest-environment node */
import type { ContactDetail } from '../contacts';
import type { TaskResource } from '../tasks/types';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from './core/test-harness';
import { createMobileAppStores, type CreateMobileAppStoresOptions } from './index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTask(overrides: Partial<TaskResource> & { readonly id: string }): TaskResource {
  const num = overrides.task_number ?? 1;
  const defaultRef = num < 10 ? `T-0${num}` : `T-${num}`;
  return {
    task_number: num,
    ref: defaultRef,
    column_id: 'col_inbox',
    title: `Task ${overrides.id}`,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    is_blocked: false,
    created_at: '2026-12-20T10:00:00.000Z',
    updated_at: '2026-12-20T10:00:00.000Z',
    version: 1,
    etag: `etag_${overrides.id}_v${overrides.version ?? 1}`,
    ...overrides,
  };
}

function makeContactDetail(
  overrides: Partial<ContactDetail> & { readonly id: string; readonly address_book_id: string },
): ContactDetail {
  return {
    display_name: `Contact ${overrides.id}`,
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: `${overrides.id}@example.test`,
    phone: '+1 (415) 555-0192',
    etag: `etag_${overrides.id}_v1`,
    details: [
      { kind: 'EMAIL', line: 1, label: 'Work', value: `${overrides.id}@example.test` },
      { kind: 'TEL', line: 2, label: 'Mobile', value: '+1 (415) 555-0192' },
    ],
    ...overrides,
  };
}

async function createScopedBundle(options: {
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly userId: string;
  readonly fetchImpl?: typeof fetch;
  readonly storeOptions?: CreateMobileAppStoresOptions;
}) {
  const env: StoreCoreTestContext = await createStoreCoreTestContext({
    scope: {
      instanceUrl: options.instanceUrl,
      familyId: options.familyId,
      userId: options.userId,
    },
    fetchImpl: options.fetchImpl,
  });
  const stores = createMobileAppStores(env.ctx, options.storeOptions);
  return { env, stores };
}

describe('createMobileAppStores ADR-0036 multi-(Instance, User) isolation (#1695)', () => {
  it('isolates write queues and teardown lifecycles across two (Instance, User) store bundles', async () => {
    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // Hold an active SQLite transaction open on bundle A so subsequent bundle A writes queue behind it.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      // Queue a write on bundle A (blocked behind bundle A's active transaction).
      const queuedWriteA = bundleA.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_1', title: 'Alpha queued write', task_number: 1, ref: 'T-01' }),
      ]);

      // Meanwhile, bundle B writes and reconciles immediately with zero contention on bundle A's queue.
      const writeB = await bundleB.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_1', title: 'Beta independent write', task_number: 1, ref: 'T-01' }),
      ]);
      expect(writeB.ok).toBe(true);
      expect((await bundleB.stores.tasks.readTask('tsk_iso_1'))?.title).toBe(
        'Beta independent write',
      );

      // Trigger session teardown on bundle A: cancels/aborts bundle A's queued write without touching bundle B.
      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const writeAResult = await queuedWriteA;
      await teardownA;

      expect(writeAResult.ok).toBe(false);
      expect(writeAResult.stoppedReason).toBe('teardown');

      // Bundle B remains fully live and unaffected by bundle A's teardown.
      const followUpB = await bundleB.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_2', title: 'Beta post-A-teardown', task_number: 2, ref: 'T-02' }),
      ]);
      expect(followUpB.ok).toBe(true);
      expect((await bundleB.stores.tasks.readTask('tsk_iso_2'))?.title).toBe(
        'Beta post-A-teardown',
      );
      const searchB = await bundleB.stores.search.searchTasks('Beta');
      expect(searchB.map((hit) => hit.taskId).sort()).toEqual(['tsk_iso_1', 'tsk_iso_2']);
    } finally {
      holdATx.resolve();
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates tombstone fences (sync delete & HTTP 404 ref fences) for identical entity IDs and refs across bundles', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();
    let aFetched = false;
    let bFetched = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/tasks/tsk_shared')) {
          aFetched = true;
          return fetchAGate.promise;
        }
        if (url.endsWith('/api/v1/tasks/T-404')) {
          return jsonResponse({ code: 'not_found', message: 'Not found' }, 404);
        }
        return jsonResponse({});
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/tasks/tsk_shared')) {
          bFetched = true;
          return fetchBGate.promise;
        }
        if (url.endsWith('/api/v1/tasks/T-404')) {
          return jsonResponse(
            makeTask({ id: 'tsk_404_beta', task_number: 404, ref: 'T-404', title: 'Beta T-404' }),
          );
        }
        return jsonResponse({});
      },
    });

    try {
      // 1. Start concurrent fetches for the EXACT same task ID on both bundles.
      const inFlightA = bundleA.stores.tasks.fetchTask({ idOrRef: 'tsk_shared' });
      const inFlightB = bundleB.stores.tasks.fetchTask({ idOrRef: 'tsk_shared' });
      await flushMicrotasks(10);
      expect(aFetched).toBe(true);
      expect(bFetched).toBe(true);

      // Mark delete tombstone on bundle A ONLY while both fetches are still in flight.
      bundleA.stores.markSyncTombstones([
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_shared',
          op: 'delete',
        },
      ]);

      const sharedTaskA = makeTask({
        id: 'tsk_shared',
        task_number: 7,
        ref: 'T-07',
        title: 'Stale Alpha Task',
      });
      const sharedTaskB = makeTask({
        id: 'tsk_shared',
        task_number: 7,
        ref: 'T-07',
        title: 'Live Beta Task',
      });
      fetchAGate.resolve(jsonResponse(sharedTaskA));
      fetchBGate.resolve(jsonResponse(sharedTaskB));

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.data.id).toBe('tsk_shared');
      expect(resB.data.id).toBe('tsk_shared');

      // Bundle A fenced its stale fetch (NOT cached), while bundle B cached its copy cleanly!
      expect(await bundleA.stores.tasks.readTask('tsk_shared')).toBeNull();
      expect((await bundleB.stores.tasks.readTask('tsk_shared'))?.title).toBe('Live Beta Task');
      expect(await bundleA.stores.search.searchTasks('Stale Alpha')).toEqual([]);
      expect((await bundleB.stores.search.searchTasks('Live Beta')).map((h) => h.taskId)).toEqual([
        'tsk_shared',
      ]);

      // 2. HTTP 404 ref fence on bundle A ('T-404') must NOT fence bundle B's 'T-404'.
      await expect(bundleA.stores.tasks.fetchTask({ idOrRef: 'T-404' })).rejects.toThrow();
      const beta404 = await bundleB.stores.tasks.fetchTask({ idOrRef: 'T-404' });
      expect(beta404.cacheCommitted).toBe(true);
      expect((await bundleB.stores.tasks.readTask('t-404'))?.title).toBe('Beta T-404');
      expect(await bundleA.stores.tasks.readTask('t-404')).toBeNull();
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates CacheStore rebuild-generation state across two bundles', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async () => fetchAGate.promise,
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async () => fetchBGate.promise,
    });

    try {
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(0);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      // Start fetches on both bundles capturing generation 0 before network I/O.
      const inFlightA = bundleA.stores.tasks.fetchTask({ idOrRef: 'tsk_gen_1' });
      const inFlightB = bundleB.stores.tasks.fetchTask({ idOrRef: 'tsk_gen_1' });
      await flushMicrotasks(10);

      // Rebuild bundle A's cache.db ONLY (incrementing bundle A generation 0 -> 1).
      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      fetchAGate.resolve(
        jsonResponse(
          makeTask({ id: 'tsk_gen_1', task_number: 11, ref: 'T-11', title: 'Alpha Pre-Rebuild' }),
        ),
      );
      fetchBGate.resolve(
        jsonResponse(
          makeTask({ id: 'tsk_gen_1', task_number: 11, ref: 'T-11', title: 'Beta Unaffected' }),
        ),
      );

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.cacheCommitted).toBe(false);
      expect(resA.cacheWriteOutcome).toBe('skipped');
      expect(await bundleA.stores.tasks.readTask('tsk_gen_1')).toBeNull();

      expect(resB.cacheCommitted).toBe(true);
      expect(resB.cacheWriteOutcome).toBe('committed');
      expect((await bundleB.stores.tasks.readTask('tsk_gen_1'))?.title).toBe('Beta Unaffected');
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('assembles frozen MobileAppStores with pre-wired optional per-App slots and injected legacy reconcilers', async () => {
    const legacyMailCalls: string[] = [];
    const customCalendarSlot = Object.freeze({ kind: 'calendar-slot-stub' });

    const { env, stores } = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      storeOptions: {
        appStores: {
          calendar: customCalendarSlot,
        },
        legacyBulkReconcilers: {
          mail: async (_cache, changes) => {
            legacyMailCalls.push(...changes.map((c) => c.resource_id));
            return { affectedThreadIds: ['thr_injected_1'] };
          },
        },
      },
    });

    try {
      expect(Object.isFrozen(stores)).toBe(true);
      expect(Object.isFrozen(stores.contacts)).toBe(true);
      expect(stores.calendar).toBe(customCalendarSlot);
      expect(stores.mail).toBeUndefined();

      const res = await stores.reconcileSyncChanges([
        {
          seq: 5,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_injected_1',
          op: 'delete',
        },
      ]);
      expect(res.ok).toBe(true);
      expect(legacyMailCalls).toEqual(['msg_injected_1']);
      expect(res.mailAffectedThreadIds).toEqual(['thr_injected_1']);
    } finally {
      await env.cleanup();
    }
  });

  it('isolates stores.contacts write queues, teardown, tombstone fences (sync delete & HTTP 404), and rebuild generations across two (Instance, User) bundles (#1729)', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();
    const rebuildAGate = createDeferred<Response>();
    const rebuildBGate = createDeferred<Response>();
    let aDetailFetched = false;
    let bDetailFetched = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/contacts/cnt_shared')) {
          aDetailFetched = true;
          return fetchAGate.promise;
        }
        if (url.endsWith('/api/v1/contacts/cnt_404')) {
          return jsonResponse({ code: 'not_found', message: 'Not found' }, 404);
        }
        if (url.endsWith('/api/v1/contacts/cnt_rebuild')) {
          return rebuildAGate.promise;
        }
        return jsonResponse({});
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/contacts/cnt_shared')) {
          bDetailFetched = true;
          return fetchBGate.promise;
        }
        if (url.endsWith('/api/v1/contacts/cnt_404')) {
          return jsonResponse(
            makeContactDetail({
              id: 'cnt_404',
              address_book_id: 'ab_beta',
              display_name: 'Beta Live 404 Twin',
            }),
          );
        }
        if (url.endsWith('/api/v1/contacts/cnt_rebuild')) {
          return rebuildBGate.promise;
        }
        return jsonResponse({});
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Tombstone fence isolation (sync delete on bundle A does NOT fence bundle B's identical contact ID).
      const inFlightA = bundleA.stores.contacts.fetchContactDetail({ contactId: 'cnt_shared' });
      const inFlightB = bundleB.stores.contacts.fetchContactDetail({ contactId: 'cnt_shared' });
      await flushMicrotasks(10);
      expect(aDetailFetched).toBe(true);
      expect(bDetailFetched).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_shared',
          op: 'delete',
        },
      ]);

      fetchAGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_shared',
            address_book_id: 'ab_alpha',
            display_name: 'Stale Alpha Contact',
          }),
        ),
      );
      fetchBGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_shared',
            address_book_id: 'ab_beta',
            display_name: 'Live Beta Contact',
          }),
        ),
      );

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.cacheCommitted).toBe(false);
      expect(resB.cacheCommitted).toBe(true);
      expect(await bundleA.stores.contacts.readContact('cnt_shared')).toBeNull();
      expect((await bundleB.stores.contacts.readContact('cnt_shared'))?.displayName).toBe(
        'Live Beta Contact',
      );
      expect(await bundleA.stores.search.searchContacts('Stale Alpha')).toEqual([]);
      expect(
        (await bundleB.stores.search.searchContacts('Live Beta')).map((h) => h.contactId),
      ).toEqual(['cnt_shared']);

      // 2. HTTP 404 fence isolation (404 on bundle A does NOT fence bundle B's identical contact ID).
      await expect(
        bundleA.stores.contacts.fetchContactDetail({ contactId: 'cnt_404' }),
      ).rejects.toThrow();
      const beta404 = await bundleB.stores.contacts.fetchContactDetail({ contactId: 'cnt_404' });
      expect(beta404.cacheCommitted).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_404'))?.displayName).toBe(
        'Beta Live 404 Twin',
      );
      expect(await bundleA.stores.contacts.readContact('cnt_404')).toBeNull();

      // 3. Cache rebuild-generation isolation across bundles.
      const rebuildInFlightA = bundleA.stores.contacts.fetchContactDetail({
        contactId: 'cnt_rebuild',
      });
      const rebuildInFlightB = bundleB.stores.contacts.fetchContactDetail({
        contactId: 'cnt_rebuild',
      });
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      rebuildAGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_rebuild',
            address_book_id: 'ab_alpha',
            display_name: 'Alpha Pre-Rebuild Contact',
          }),
        ),
      );
      rebuildBGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_rebuild',
            address_book_id: 'ab_beta',
            display_name: 'Beta Unaffected Contact',
          }),
        ),
      );

      const [rebuildResA, rebuildResB] = await Promise.all([rebuildInFlightA, rebuildInFlightB]);
      expect(rebuildResA.cacheCommitted).toBe(false);
      expect(rebuildResA.cacheWriteOutcome).toBe('skipped');
      expect(await bundleA.stores.contacts.readContact('cnt_rebuild')).toBeNull();
      expect(rebuildResB.cacheCommitted).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_rebuild'))?.displayName).toBe(
        'Beta Unaffected Contact',
      );

      // 4. Write queue & teardown isolation across bundles.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedContactWriteA = bundleA.stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_queued',
          address_book_id: 'ab_alpha',
          display_name: 'Alpha Queued Contact',
        }),
        'etag_alpha_queued',
      );

      const immediateContactWriteB = await bundleB.stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_queued',
          address_book_id: 'ab_beta',
          display_name: 'Beta Independent Contact',
        }),
        'etag_beta_queued',
      );
      expect(immediateContactWriteB.ok).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_queued'))?.displayName).toBe(
        'Beta Independent Contact',
      );

      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const queuedAResult = await queuedContactWriteA;
      await teardownA;

      expect(queuedAResult.ok).toBe(false);
      expect(queuedAResult.stoppedReason).toBe('teardown');

      // Bundle B remains fully live after bundle A teardown, including sync reconciliation.
      const reconcileB = await bundleB.stores.reconcileSyncChanges([
        {
          seq: 10,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_queued',
          op: 'delete',
        },
      ]);
      expect(reconcileB.ok).toBe(true);
      expect(await bundleB.stores.contacts.readContact('cnt_queued')).toBeNull();
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      rebuildAGate.resolve(jsonResponse({}));
      rebuildBGate.resolve(jsonResponse({}));
      holdATx.resolve();
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });
});
