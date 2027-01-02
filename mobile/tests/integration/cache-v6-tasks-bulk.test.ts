import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  DEFAULT_APP_PREFERENCES,
  type SessionTeardownCallback,
} from '../../src/core/runtime/app-stores';
import { findTaskInQueryClient } from '../../src/screens/tasks/task-query-lookup';
import {
  attachQueryCachePersistence,
  createDiskFullGuard,
  isCompactLaunchSnapshotQueryKey,
  openMobileStorage,
  persistQueryToCache,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { createMobileAppStores, DEFAULT_PAGED_TASKS_LIMIT } from '../../src/stores';
import { runTasksBackgroundPrefetch } from '../../src/sync/tasks-background-prefetch';
import { TASKS_QUERY_KEYS, type TaskResource } from '../../src/tasks';
import { createTempMobileStorageRoots, startTestOutpostServer } from './harness';

describe('Mobile Tasks cache.db v6 bulk wiring & online SQLite-first integration (#1404)', () => {
  it('hydrates tasks_cached_items and tasks_cached_view_order through stores.tasks from a live Outpost server, resolves O(1) ID/ref/subtask lookups and synchronous QueryClient placeholders, keeps query_snapshots compact, and reconciles live delete tombstones', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(() => server.stop());

    const device = await createTempMobileStorageRoots();
    t.after(() => device.cleanup());

    const session = await server.bootstrapMobileSession();
    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    const teardowns = new Set<SessionTeardownCallback>();
    const stores = createMobileAppStores({
      scope: { instanceUrl: server.baseUrl, familyId: 'fam_int', userId: session.userId },
      storage: { cache: storage.cache },
      apiClient: session.apiClient,
      backgroundApiClient: session.apiClient,
      getCapabilities: () => [],
      httpTransport: {
        instanceUrl: server.baseUrl,
        getAccessToken: () => session.accessToken,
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
    });
    t.after(async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn());
      }
      await storage.close();
    });

    // Resolve default stages and today/future UTC dates from the live server.
    const colsResp = requireData(
      await session.apiClient.GET('/api/v1/tasks/columns', {
        params: { query: { timezone: 'UTC' } },
      }),
    );
    const cols = colsResp.items ?? [];
    const inboxCol = cols.find((c) => c.role === 'inbox') ?? cols[0];
    assert.ok(inboxCol, 'expected at least one task column');

    const nowUtc = new Date();
    const todayIso = nowUtc.toISOString().slice(0, 10);
    const futureDate = new Date(nowUtc.getTime() + 5 * 24 * 60 * 60 * 1000);
    const futureIso = futureDate.toISOString().slice(0, 10);

    // 1. Create real Tasks on the live Go server: Today + nested subtask, Upcoming, and Archived.
    const todayTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Today Task',
          description: 'Initial live server description',
          column_id: inboxCol.id,
          due_date: todayIso,
          tags: ['work/mobile'],
        },
      }),
    );

    const subtaskDrop = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Subtask To Delete',
          parent_id: todayTask.id,
          column_id: inboxCol.id,
          tags: ['qa'],
        },
      }),
    );

    const subtaskKeep = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Subtask To Keep',
          parent_id: todayTask.id,
          column_id: inboxCol.id,
        },
      }),
    );

    const boardTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Board Task',
          column_id: inboxCol.id,
          tags: ['ops'],
        },
      }),
    );

    const upcomingTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Upcoming Task',
          column_id: inboxCol.id,
          start_date: futureIso,
          due_date: futureIso,
          tags: ['roadmap'],
        },
      }),
    );

    const archiveSeedTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          title: 'Integration Archived Task',
          column_id: inboxCol.id,
        },
      }),
    );
    await session.apiClient.POST('/api/v1/tasks/{id}/archive', {
      params: {
        path: { id: archiveSeedTask.id },
        header: { 'Idempotency-Key': newIdempotencyKey() },
      },
    });

    // Record baseline sync seq before subsequent mutations.
    const initialChanges = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, pillars: 'tasks', limit: 200 } },
      }),
    );
    const seqAfterCreate = initialChanges.latest_seq ?? 0;

    // 2. Run background prefetch through stores.tasks + QueryClient with compact snapshot persistence attached.
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const persistence = attachQueryCachePersistence(qc, storage.cache);
    t.after(async () => {
      await persistence.dispose();
      qc.clear();
    });

    const prefetchRes = await runTasksBackgroundPrefetch({
      stores,
      queryClient: qc,
      timezone: 'UTC',
      budget: 'full',
      onPersistQueryKey: async (queryKey) => {
        await persistQueryToCache(qc, storage.cache, queryKey);
      },
    });
    assert.equal(prefetchRes.stoppedOnDiskFull, false);
    assert.deepEqual(prefetchRes.failedSteps, []);
    assert.ok(prefetchRes.stagesCount >= 1);
    assert.ok(prefetchRes.todayCount >= 1);
    assert.ok(prefetchRes.upcomingCount >= 1);
    assert.ok(prefetchRes.allCount >= 2);
    assert.ok(prefetchRes.archiveCount >= 1);

    // 3. Confirm tasks_cached_items + tasks_cached_view_order are populated and NO view blobs exist in cache_values.
    assert.equal(await storage.cache.getValue('tasks:cached:view:all'), null);
    assert.equal(await storage.cache.getValue('tasks:cached:view:today'), null);
    assert.equal(await storage.cache.getValue('tasks:cached:view:upcoming'), null);

    const cachedStages = await stores.tasks.readStages();
    assert.ok(cachedStages.some((c) => c.id === inboxCol.id));
    const cachedCounts = await stores.tasks.readCounts();
    assert.ok(cachedCounts && cachedCounts.today_count >= 1 && cachedCounts.upcoming_count >= 1);
    const cachedTags = await stores.tasks.readTags();
    assert.ok(cachedTags.some((tag) => tag.path === 'work/mobile'));

    const cachedAll = await stores.tasks.readView('all');
    assert.ok(cachedAll.some((item) => item.id === todayTask.id));
    assert.ok(cachedAll.some((item) => item.id === boardTask.id));

    const cachedWorkFiltered = await stores.tasks.readView('all', { tags: ['work'] });
    assert.deepEqual(
      cachedWorkFiltered.map((item) => item.id),
      [todayTask.id],
    );

    const cachedToday = await stores.tasks.readView('today');
    assert.ok(cachedToday.some((item) => item.id === todayTask.id));

    const cachedUpcoming = await stores.tasks.readView('upcoming');
    assert.ok(cachedUpcoming.some((item) => item.id === upcomingTask.id));

    const cachedArchive = await stores.tasks.readArchivePage1();
    assert.ok((cachedArchive.items ?? []).some((item) => item.id === archiveSeedTask.id));

    // O(1) SQLite bulk lookups via stores.tasks by UUID, case-insensitive T- ref, and nested subtask.
    assert.equal((await stores.tasks.readTask(todayTask.id))?.title, 'Integration Today Task');
    assert.equal(
      (await stores.tasks.readTask((todayTask.ref ?? '').toLowerCase()))?.id,
      todayTask.id,
    );
    assert.equal((await stores.tasks.readTask(subtaskKeep.id))?.parent_id, todayTask.id);
    assert.equal((await stores.tasks.readSubtasks(todayTask.id)).length, 2);

    // Synchronous QueryClient placeholder lookup works across lists, subtasks, and Archive page 1.
    assert.equal(findTaskInQueryClient(qc, (todayTask.ref ?? '').toLowerCase())?.id, todayTask.id);
    assert.equal(findTaskInQueryClient(qc, subtaskKeep.id)?.title, 'Integration Subtask To Keep');
    assert.equal(findTaskInQueryClient(qc, archiveSeedTask.id)?.title, 'Integration Archived Task');
    assert.ok(qc.getQueryData(TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT)));

    // 4. Online reconciliation: edit task on live server, fetch detail + tag-filtered view through stores.tasks,
    // verify tasks_cached_items updates while query_snapshots stays compact.
    const patched = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: todayTask.id },
          header: { 'If-Match': todayTask.etag },
        },
        body: {
          title: 'Integration Today Task Updated',
          description: 'Updated description from live server',
        },
      }),
    );

    const liveDetailResult = await stores.tasks.fetchTask({
      idOrRef: todayTask.ref ?? todayTask.id,
      timezone: 'UTC',
    });
    const liveDetail = liveDetailResult.data;
    assert.equal(liveDetail.title, patched.title);
    qc.setQueryData<TaskResource>(TASKS_QUERY_KEYS.detail(todayTask.id), liveDetail);

    const tagFilteredResult = await stores.tasks.fetchView({
      view: 'all',
      timezone: 'UTC',
      tags: ['work'],
    });
    const tagFilteredLive = tagFilteredResult.data;
    assert.equal(tagFilteredLive.length, 1);
    qc.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', ['work']), tagFilteredLive);

    await persistence.flush();
    const snapshots = await storage.cache.listQuerySnapshots();
    assert.ok(snapshots.length > 0);
    for (const snap of snapshots) {
      assert.equal(isCompactLaunchSnapshotQueryKey(snap.queryKey), true);
      assert.notDeepEqual(snap.queryKey.slice(0, 2), ['tasks', 'detail']);
      if (snap.queryKey[0] === 'tasks' && snap.queryKey[1] === 'list') {
        assert.ok(
          snap.queryKey.length <= 4,
          'tag-filtered task lists must stay out of query_snapshots',
        );
      }
    }

    // Fresh detail was persisted directly into tasks_cached_items via stores.tasks.
    assert.equal(liveDetailResult.cacheCommitted, true);
    const persistedDetail = await stores.tasks.readTask(todayTask.id);
    assert.equal(persistedDetail?.title, 'Integration Today Task Updated');
    assert.equal(persistedDetail?.description, 'Updated description from live server');

    // 5. Delete nested subtask & upcoming task on live server, then reconcile via stores.reconcileSyncChanges.
    await session.apiClient.DELETE('/api/v1/tasks/{id}', {
      params: {
        path: { id: subtaskDrop.id },
        header: { 'If-Match': subtaskDrop.etag },
      },
    });
    await session.apiClient.DELETE('/api/v1/tasks/{id}', {
      params: {
        path: { id: upcomingTask.id },
        header: { 'If-Match': upcomingTask.etag },
      },
    });

    const deltaAfterDelete = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: seqAfterCreate, pillars: 'tasks', limit: 200 } },
      }),
    );
    const syncChanges = (deltaAfterDelete.items ?? []).map((c) => ({
      seq: Number(c.seq),
      pillar: c.pillar,
      resource_type: c.resource_type,
      resource_id: c.resource_id,
      op: c.op,
    }));
    await stores.reconcileSyncChanges(syncChanges);

    // Deleted subtask is gone from tasks_cached_items AND pruned from parent payload_json.subtasks.
    assert.equal(await stores.tasks.readTask(subtaskDrop.id), null);
    const parentAfterPrune = await stores.tasks.readTask(todayTask.id);
    assert.ok(parentAfterPrune);
    assert.deepEqual(
      (parentAfterPrune.subtasks ?? []).map((s) => s.id),
      [subtaskKeep.id],
    );

    // Deleted upcoming task is gone from tasks_cached_items and tasks_cached_view_order.
    assert.equal(await stores.tasks.readTask(upcomingTask.id), null);
    assert.equal(
      (await stores.tasks.readView('upcoming')).some((row) => row.id === upcomingTask.id),
      false,
    );
  });
});
