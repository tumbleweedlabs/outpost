import { focusManager, hashKey, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordQuerySeqValue } from '../api/query-seq';
import { setSyncLeaderRole } from '../cache/active-store';
import { createUserCacheStore } from '../cache/idb-store';
import { createFakeIndexedDB } from '../cache/test-idb';
import { mailIdentitiesKey } from '../mail/identities';
import {
  createWebQueryClient,
  defaultQueryStaleTime,
  DELTA_SYNCED_STALE_TIME_MS,
  isDeltaSyncedQueryKey,
  setWorkspaceSSETokenHealthy,
} from '../routing/query-client';
import {
  applySurgicalChangesBatch,
  catchUpFromSyncChanges,
  MAX_SYNC_CHANGES_BACKLOG,
  SyncCursorExpiredError,
  type FetchSyncChangesFn,
  type SyncChangeItem,
} from './delta-sync';
import { createWorkspaceEventDispatcher } from './dispatcher';
import type { CachePatchNotice } from './sync-leader';
import { createLazyWorkspaceEventDispatcher } from './use-workspace-events';
import {
  createFakeBroadcastHub,
  createFakeLifecycleTargets,
  createFakeLockManager,
  createFakeStreamTransport,
} from './test-sync-env';

const MiB = 1024 * 1024;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

function observe<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  queryFn: () => Promise<T>,
  options?: { staleTime?: number },
) {
  const observer = new QueryObserver<T>(queryClient, {
    queryKey,
    queryFn,
    staleTime: options?.staleTime ?? 0,
  });
  const unsub = observer.subscribe(() => {});
  cleanups.push(unsub);
  return observer;
}

describe('surgical SSE delta patching and zero initial-open refetch storms', () => {
  it('replaces coarse root invalidations with surgical per-resource updates across Calendar, Tasks, Drive, and Notes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const userID = 'usr_surgical';
    const otherUserID = 'usr_other';
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const transport = createFakeStreamTransport();

    const calEvents = vi.fn(async () => ({
      items: [
        { event_id: 'evt_1', title: 'Standup' },
        { event_id: 'evt_2', title: 'Lunch' },
      ],
      incomplete: false,
    }));
    const calCalendars = vi.fn(async () => [{ id: 'cal_1', name: 'Personal' }]);
    const calEvent1 = vi.fn(async () => ({ id: 'evt_1', title: 'Standup' }));
    const calEvent2 = vi.fn(async () => ({ id: 'evt_2', title: 'Lunch' }));
    const calTrash = vi.fn(async () => ({ items: [] }));
    const otherUserCal = vi.fn(async () => ({ items: [] }));

    const tasksList = vi.fn(async () => [
      { id: 'tsk_1', title: 'One' },
      { id: 'tsk_2', title: 'Two' },
    ]);
    const tasksColumns = vi.fn(async () => [{ id: 'col_1', name: 'Todo' }]);
    const taskDetail1 = vi.fn(async () => ({ id: 'tsk_1', title: 'One' }));
    const taskDetail2 = vi.fn(async () => ({ id: 'tsk_2', title: 'Two' }));
    const otherUserTasks = vi.fn(async () => [{ id: 'tsk_other' }]);

    const driveFolderA = vi.fn(async () => ({
      pages: [{ items: [{ id: 'itm_a1', name: 'A1.txt' }] }],
      pageParams: [undefined],
    }));
    const driveFolderB = vi.fn(async () => ({
      pages: [{ items: [{ id: 'itm_b1', name: 'B1.txt' }] }],
      pageParams: [undefined],
    }));
    const driveItemA1 = vi.fn(async () => ({ id: 'itm_a1', name: 'A1.txt' }));
    const driveItemB1 = vi.fn(async () => ({ id: 'itm_b1', name: 'B1.txt' }));
    const notesList = vi.fn(async () => ({
      pages: [{ items: [{ id: 'itm_n1', title: 'Note 1' }] }],
      pageParams: [undefined],
    }));
    const noteBody1 = vi.fn(async () => ({ id: 'itm_n1', content: 'Body 1' }));
    const noteBody2 = vi.fn(async () => ({ id: 'itm_n2', content: 'Body 2' }));
    const noteFolders = vi.fn(async () => ({ items: [{ id: 'fld_notes', path: '/Notes' }] }));

    observe(
      queryClient,
      ['calendar', userID, 'occurrences', '2026-12-01', '2026-12-31', 'UTC'],
      calEvents,
    );
    observe(queryClient, ['calendar', userID, 'calendars'], calCalendars);
    observe(queryClient, ['calendar', userID, 'event', 'evt_1'], calEvent1);
    observe(queryClient, ['calendar', userID, 'event', 'evt_2'], calEvent2);
    observe(queryClient, ['calendar', userID, 'trash'], calTrash);
    observe(
      queryClient,
      ['calendar', otherUserID, 'occurrences', '2026-12-01', '2026-12-31', 'UTC'],
      otherUserCal,
    );

    observe(queryClient, ['tasks', userID, 'list', 'board', 'UTC'], tasksList);
    observe(queryClient, ['tasks', userID, 'columns', 'UTC'], tasksColumns);
    observe(queryClient, ['tasks', userID, 'detail', 'tsk_1'], taskDetail1);
    observe(queryClient, ['tasks', userID, 'detail', 'tsk_2'], taskDetail2);
    observe(queryClient, ['tasks', otherUserID, 'list', 'board', 'UTC'], otherUserTasks);

    observe(
      queryClient,
      ['drive', userID, 'fld_a', false, { sort: 'name', order: 'asc' }],
      driveFolderA,
    );
    observe(
      queryClient,
      ['drive', userID, 'fld_b', false, { sort: 'name', order: 'asc' }],
      driveFolderB,
    );
    observe(queryClient, ['drive', userID, 'item', 'itm_a1', false], driveItemA1);
    observe(queryClient, ['drive', userID, 'item', 'itm_b1', false], driveItemB1);
    observe(queryClient, ['notes', userID, 'list', {}], notesList);
    observe(queryClient, ['notes', userID, 'note', 'itm_n1'], noteBody1);
    observe(queryClient, ['notes', userID, 'note', 'itm_n2'], noteBody2);
    observe(queryClient, ['notes', userID, 'folders'], noteFolders);

    await vi.advanceTimersByTimeAsync(0);

    const allSpies = [
      calEvents,
      calCalendars,
      calEvent1,
      calEvent2,
      calTrash,
      otherUserCal,
      tasksList,
      tasksColumns,
      taskDetail1,
      taskDetail2,
      otherUserTasks,
      driveFolderA,
      driveFolderB,
      driveItemA1,
      driveItemB1,
      notesList,
      noteBody1,
      noteBody2,
      noteFolders,
    ];
    for (const s of allSpies) {
      expect(s).toHaveBeenCalledTimes(1);
      s.mockClear();
    }

    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
    });
    cleanups.push(
      () => disp.stop(),
      () => queryClient.clear(),
    );

    disp.start();
    const conn = transport.handles[0]!;
    conn.open({ latestSeq: 100n });

    // Initial SSE open fires ZERO redundant refetches across every App.
    await vi.advanceTimersByTimeAsync(500);
    for (const s of allSpies) expect(s).not.toHaveBeenCalled();

    // 1. Calendar event upsert targets occurrences + evt_1 only (NOT calendars, evt_2, trash, or other user).
    conn.emit(
      'item.changed',
      { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_1', op: 'upsert', seq: 101 },
      '101',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calEvents).toHaveBeenCalledTimes(1);
    expect(calEvent1).toHaveBeenCalledTimes(1);
    expect(calCalendars).not.toHaveBeenCalled();
    expect(calEvent2).not.toHaveBeenCalled();
    expect(calTrash).not.toHaveBeenCalled();
    expect(otherUserCal).not.toHaveBeenCalled();

    // 2. Tasks task upsert targets tasksList + taskDetail1 only (NOT columns, taskDetail2, or other user).
    conn.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'upsert', seq: 102 },
      '102',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(tasksList).toHaveBeenCalledTimes(1);
    expect(taskDetail1).toHaveBeenCalledTimes(1);
    expect(tasksColumns).not.toHaveBeenCalled();
    expect(taskDetail2).not.toHaveBeenCalled();
    expect(otherUserTasks).not.toHaveBeenCalled();

    // 3. Tasks column upsert targets columns only (NOT tasksList or task details).
    tasksList.mockClear();
    taskDetail1.mockClear();
    conn.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'column', resource_id: 'col_1', op: 'upsert', seq: 103 },
      '103',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(tasksColumns).toHaveBeenCalledTimes(1);
    expect(tasksList).not.toHaveBeenCalled();
    expect(taskDetail1).not.toHaveBeenCalled();

    // 4. Drive item upsert in fld_a targets fld_a + driveItemA1 + notesList (NOT fld_b, driveItemB1, or unrelated noteBody2).
    conn.emit(
      'item.changed',
      {
        pillar: 'drive',
        resource_type: 'item',
        resource_id: 'itm_a1',
        parent_id: 'fld_a',
        op: 'upsert',
        seq: 104,
      },
      '104',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(driveFolderA).toHaveBeenCalledTimes(1);
    expect(driveItemA1).toHaveBeenCalledTimes(1);
    expect(notesList).toHaveBeenCalledTimes(1);
    expect(driveFolderB).not.toHaveBeenCalled();
    expect(driveItemB1).not.toHaveBeenCalled();
    expect(noteBody2).not.toHaveBeenCalled();

    // 5. Notes note upsert for itm_n1 targets notesList + noteBody1 only (NOT noteBody2 or noteFolders).
    notesList.mockClear();
    noteFolders.mockClear();
    conn.emit(
      'item.changed',
      {
        pillar: 'notes',
        resource_type: 'note',
        resource_id: 'itm_n1',
        parent_id: 'fld_notes',
        op: 'upsert',
        seq: 105,
      },
      '105',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(notesList).toHaveBeenCalledTimes(1);
    expect(noteBody1).toHaveBeenCalledTimes(1);
    expect(noteBody2).not.toHaveBeenCalled();
    expect(noteFolders).not.toHaveBeenCalled();

    // 6. Sequence-gated dedup: an event whose seq <= query's observed seq fires 0 refetches.
    calEvents.mockClear();
    recordQuerySeqValue(
      queryClient,
      ['calendar', userID, 'occurrences', '2026-12-01', '2026-12-31', 'UTC'],
      120n,
    );
    conn.emit(
      'item.changed',
      { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_1', op: 'upsert', seq: 115 },
      '115',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calEvents).not.toHaveBeenCalled();
  });

  it('surgically patches IndexedDB + TanStack Query in place on delete and broadcasts the patch from leader to follower', async () => {
    const userID = 'usr_del';
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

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
    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
      () => qcA.clear(),
      () => qcB.clear(),
      () => setSyncLeaderRole(userID, null),
    );

    const tasksListKey = ['tasks', userID, 'list', 'board', 'UTC'] as const;
    const taskDetailKey = ['tasks', userID, 'detail', 'tsk_1'] as const;
    const initialTasks = [
      { id: 'tsk_1', title: 'Delete me' },
      { id: 'tsk_2', title: 'Keep me' },
    ];
    qcA.setQueryData(tasksListKey, initialTasks);
    qcB.setQueryData(tasksListKey, initialTasks);
    qcA.setQueryData(taskDetailKey, { id: 'tsk_1', title: 'Delete me' });
    qcB.setQueryData(taskDetailKey, { id: 'tsk_1', title: 'Delete me' });

    // Seed IndexedDB snapshots + record + ETag on leader.
    await storeA.putSnapshot({
      queryHash: hashKey(tasksListKey),
      queryKey: tasksListKey,
      app: 'tasks',
      tier: 'core_metadata',
      data: initialTasks,
      dataUpdatedAt: 1000,
      seq: 50n,
    });
    await storeA.putSnapshot({
      queryHash: hashKey(taskDetailKey),
      queryKey: taskDetailKey,
      app: 'tasks',
      tier: 'detail',
      data: { id: 'tsk_1', title: 'Delete me' },
      dataUpdatedAt: 1000,
      seq: 50n,
    });
    await storeA.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 'tsk_1',
      tier: 'detail',
      data: { id: 'tsk_1' },
      seq: 50n,
    });
    await storeA.putETag({
      requestKey: '/api/v1/tasks/tsk_1',
      etag: 'W/"50"',
      bodyText: '{"id":"tsk_1"}',
      seq: 50n,
    });
    await storeA.setSyncSeq(50n);

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const aLeader = deferred<void>();
    cleanups.push(
      dispA.subscribeRole(() => {
        if (dispA.isLeader()) aLeader.resolve();
      }),
    );
    dispA.start();
    await aLeader.promise;
    transportA.handles[0]!.open({ latestSeq: 50n });

    dispB.start();
    await flushMicrotasks();
    expect(dispB.getRole()).toBe('follower');

    const followerPatched = deferred<CachePatchNotice>();
    cleanups.push(dispB.subscribeCachePatch((p) => followerPatched.resolve(p)));

    // Leader receives surgical delete SSE event for tsk_1 at seq 51.
    transportA.handles[0]!.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'delete', seq: 51 },
      '51',
    );

    const patch = await followerPatched.promise;
    await storeA.flush();

    expect(patch.kind).toBe('delta');
    expect(patch.syncSeq).toBe('51');
    expect(patch.queryHashes).toContain(hashKey(tasksListKey));
    expect(patch.removedQueryKeys).toContainEqual(taskDetailKey);
    expect(patch.recordKeys).toContain('tasks:task:tsk_1');

    // Leader and follower QueryClients both removed tsk_1 without refetching the list.
    expect(qcA.getQueryData(tasksListKey)).toEqual([{ id: 'tsk_2', title: 'Keep me' }]);
    expect(qcB.getQueryData(tasksListKey)).toEqual([{ id: 'tsk_2', title: 'Keep me' }]);
    expect(qcA.getQueryData(taskDetailKey)).toBeUndefined();
    expect(qcB.getQueryData(taskDetailKey)).toBeUndefined();

    // IndexedDB snapshots, record, ETag, and sync_seq were all updated surgically.
    // Note: list snapshot keeps its pre-delete seq (50n) so earlier/concurrent upserts still refresh.
    const idbSnap = await storeB.getSnapshot(hashKey(tasksListKey), { bypassRam: true });
    expect(idbSnap?.data).toEqual([{ id: 'tsk_2', title: 'Keep me' }]);
    expect(idbSnap?.seq).toBe('50');
    expect(await storeA.getSnapshot(hashKey(taskDetailKey), { bypassRam: true })).toBeUndefined();
    expect(await storeA.getRecord('tasks', 'task', 'tsk_1')).toBeUndefined();
    expect(await storeA.getETag('/api/v1/tasks/tsk_1')).toBeUndefined();
    expect(await storeA.getSyncSeq()).toBe(51n);
  });

  it('does not let a delete cancel the refresh for an earlier upsert in the same list (catch-up and live)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const userID = 'usr_upsert_del';
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const transport = createFakeStreamTransport();
    cleanups.push(() => qc.clear());

    const listKey = ['tasks', userID, 'list', 'board', 'UTC'] as const;
    let serverList = [{ id: 'tsk_y', title: 'Y' }];
    const fetchList = vi.fn(async () => serverList);
    observe(qc, listKey, fetchList);
    await vi.advanceTimersByTimeAsync(0);
    recordQuerySeqValue(qc, listKey, 10n);
    fetchList.mockClear();

    // 1. In a single catch-up batch: task X added at seq 11, then task Y deleted at seq 12.
    serverList = [{ id: 'tsk_x', title: 'X' }];
    await applySurgicalChangesBatch(
      [
        { seq: 11n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_x', op: 'upsert' },
        { seq: 12n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_y', op: 'delete' },
      ],
      { userID, queryClient: qc, store: null, isLeader: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchList).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(listKey)).toEqual([{ id: 'tsk_x', title: 'X' }]);

    // 2. Live SSE: task Z added at seq 13 (120ms coalesced), then task X deleted at seq 14 at 40ms.
    recordQuerySeqValue(qc, listKey, 12n);
    fetchList.mockClear();
    serverList = [{ id: 'tsk_z', title: 'Z' }];
    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient: qc,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
    });
    cleanups.push(() => disp.stop());
    disp.start();
    const conn = transport.handles[0]!;
    conn.open({ latestSeq: 12n });

    conn.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_z', op: 'upsert', seq: 13 },
      '13',
    );
    await vi.advanceTimersByTimeAsync(40);
    conn.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_x', op: 'delete', seq: 14 },
      '14',
    );
    await vi.advanceTimersByTimeAsync(120);

    expect(fetchList).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(listKey)).toEqual([{ id: 'tsk_z', title: 'Z' }]);
  });

  it('applies multiple deletes to an unloaded IndexedDB snapshot in one catch-up without resurrecting the first item', async () => {
    const userID = 'usr_multi_del';
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(
      () => store.close(),
      () => qc.clear(),
    );

    const listKey = ['tasks', userID, 'list', 'board', 'UTC'] as const;
    await store.putSnapshot({
      queryHash: hashKey(listKey),
      queryKey: listKey,
      app: 'tasks',
      tier: 'core_metadata',
      data: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
      dataUpdatedAt: 1000,
      seq: 10n,
    });
    // QueryClient intentionally does NOT hold listKey (unloaded App on leader).
    await applySurgicalChangesBatch(
      [
        { seq: 11n, pillar: 'tasks', resource_type: 'task', resource_id: 'A', op: 'delete' },
        { seq: 12n, pillar: 'tasks', resource_type: 'task', resource_id: 'B', op: 'delete' },
      ],
      { userID, queryClient: qc, store, isLeader: true },
    );
    await store.flush();

    const snap = await store.getSnapshot(hashKey(listKey), { bypassRam: true });
    expect(snap?.data).toEqual([{ id: 'C' }]);
  });

  it('cancels an in-flight pre-delete refetch so it cannot resurrect a deleted item', async () => {
    const userID = 'usr_inflight_del';
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    cleanups.push(() => qc.clear());

    const listKey = ['tasks', userID, 'list', 'board', 'UTC'] as const;
    const staleFetch = deferred<Array<{ id: string }>>();
    const signals: AbortSignal[] = [];
    let call = 0;

    const observer = new QueryObserver(qc, {
      queryKey: listKey,
      queryFn: ({ signal }) => {
        signals.push(signal);
        call += 1;
        if (call === 1) return Promise.resolve([{ id: 'tsk_1' }, { id: 'tsk_2' }]);
        if (call === 2) return staleFetch.promise;
        return Promise.resolve([{ id: 'tsk_2' }]);
      },
    });
    cleanups.push(observer.subscribe(() => {}));
    await flushMicrotasks();

    // Start a refetch that began BEFORE tsk_1 was deleted.
    void qc.invalidateQueries({ queryKey: listKey, exact: true });
    await flushMicrotasks();
    expect(call).toBe(2);
    expect(signals[1]?.aborted).toBe(false);

    // Live delete arrives while fetch #2 is still in flight.
    await applySurgicalChangesBatch(
      [{ seq: 20n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'delete' }],
      { userID, queryClient: qc, store: null, isLeader: true },
    );
    await flushMicrotasks();

    expect(signals[1]?.aborted).toBe(true);
    // Resolving the canceled stale fetch late must never bring tsk_1 back.
    staleFetch.resolve([{ id: 'tsk_1' }, { id: 'tsk_2' }]);
    await flushMicrotasks();
    expect(qc.getQueryData(listKey)).toEqual([{ id: 'tsk_2' }]);
  });
});

describe('resync.required (gap_too_large) paginated sync-changes catch-up & 410 / >5,000 rebuild fallback', () => {
  it('paginates GET /api/v1/sync/changes?since=<seq> in leader tab only, patches IndexedDB + followers surgically, and skips unaffected Apps', async () => {
    const userID = 'usr_gap';
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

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
    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
      () => qcA.clear(),
      () => qcB.clear(),
      () => setSyncLeaderRole(userID, null),
    );

    const calOccKey = [
      'calendar',
      userID,
      'occurrences',
      '2026-12-01',
      '2026-12-31',
      'UTC',
    ] as const;
    const mailFetchA = vi.fn(async () => ['msg_1']);
    const contactsFetchA = vi.fn(async () => ['cnt_1']);
    const contactsFetchB = vi.fn(async () => ['cnt_1']);
    const taskDetailFetchA = vi.fn(async () => ({ id: 'tsk_edited', title: 'Old' }));
    const taskDetailFetchB = vi.fn(async () => ({ id: 'tsk_edited', title: 'Old' }));

    observe(qcA, ['mail', userID, 'messages', 'inbox'], mailFetchA);
    observe(qcA, ['contacts', userID, 'list'], contactsFetchA);
    observe(qcB, ['contacts', userID, 'list'], contactsFetchB);
    observe(qcA, ['tasks', userID, 'detail', 'tsk_edited'], taskDetailFetchA);
    observe(qcB, ['tasks', userID, 'detail', 'tsk_edited'], taskDetailFetchB);
    await flushMicrotasks();

    const initialCal = {
      items: [
        { event_id: 'evt_gone', title: 'Canceled' },
        { event_id: 'evt_stay', title: 'Stay' },
      ],
      incomplete: false,
    };
    qcA.setQueryData(calOccKey, initialCal);
    qcB.setQueryData(calOccKey, initialCal);
    await storeA.putSnapshot({
      queryHash: hashKey(calOccKey),
      queryKey: calOccKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: initialCal,
      dataUpdatedAt: 1000,
      seq: 100n,
    });
    await storeA.setSyncSeq(100n);
    const genBefore = storeA.getGeneration();

    const fetchedPages: Array<{ since: bigint; limit: number }> = [];
    const fetchSyncChangesA = vi.fn<FetchSyncChangesFn>(async ({ since, limit }) => {
      fetchedPages.push({ since, limit });
      if (since === 100n) {
        return {
          items: [
            {
              seq: 101n,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_gone',
              op: 'delete',
            },
            {
              seq: 300n,
              pillar: 'tasks',
              resource_type: 'task',
              resource_id: 'tsk_other',
              op: 'upsert',
            },
          ],
          latestSeq: 650n,
          hasMore: true,
        };
      }
      if (since === 300n) {
        return {
          items: [
            {
              seq: 500n,
              pillar: 'tasks',
              resource_type: 'task',
              resource_id: 'tsk_edited',
              op: 'upsert',
            },
          ],
          latestSeq: 650n,
          hasMore: true,
        };
      }
      return {
        items: [
          {
            seq: 650n,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_gone',
            op: 'delete',
          },
        ],
        latestSeq: 650n,
        hasMore: false,
      };
    });
    const fetchSyncChangesB: FetchSyncChangesFn = vi.fn();

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
      fetchSyncChanges: fetchSyncChangesA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
      fetchSyncChanges: fetchSyncChangesB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const aLeader = deferred<void>();
    cleanups.push(
      dispA.subscribeRole(() => {
        if (dispA.isLeader()) aLeader.resolve();
      }),
    );
    dispA.start();
    await aLeader.promise;
    transportA.handles[0]!.open({ latestSeq: 100n });

    dispB.start();
    await flushMicrotasks();

    mailFetchA.mockClear();
    contactsFetchA.mockClear();
    contactsFetchB.mockClear();
    taskDetailFetchA.mockClear();
    taskDetailFetchB.mockClear();

    const followerPatched = deferred<CachePatchNotice>();
    cleanups.push(dispB.subscribeCachePatch((p) => followerPatched.resolve(p)));

    // Simulate reconnect with gap_too_large (>500 events while disconnected).
    transportA.handles[0]!.emit('resync.required', { reason: 'gap_too_large', latest_seq: 650 });

    const patch = await followerPatched.promise;
    await flushMicrotasks();

    // Leader paginated 3 pages from seq 100 -> 300 -> 500 -> 650; follower made 0 sync/changes calls!
    expect(fetchedPages).toEqual([
      { since: 100n, limit: 200 },
      { since: 300n, limit: 200 },
      { since: 500n, limit: 200 },
    ]);
    expect(fetchSyncChangesB).not.toHaveBeenCalled();

    // IndexedDB was NOT wiped (generation unchanged), sync_seq advanced to 650, and calendar snapshot patched in place!
    expect(storeA.getGeneration()).toBe(genBefore);
    expect(await storeA.getSyncSeq()).toBe(650n);
    expect(qcA.getQueryData(calOccKey)).toEqual({
      items: [{ event_id: 'evt_stay', title: 'Stay' }],
      incomplete: false,
    });
    expect(qcB.getQueryData(calOccKey)).toEqual({
      items: [{ event_id: 'evt_stay', title: 'Stay' }],
      incomplete: false,
    });
    expect(patch.kind).toBe('delta');
    expect(patch.syncSeq).toBe('650');

    // Only affected task detail refetched; unaffected Mail & Contacts fired ZERO refetches!
    expect(taskDetailFetchA).toHaveBeenCalledTimes(1);
    expect(taskDetailFetchB).toHaveBeenCalledTimes(1);
    expect(mailFetchA).not.toHaveBeenCalled();
    expect(contactsFetchA).not.toHaveBeenCalled();
    expect(contactsFetchB).not.toHaveBeenCalled();
  });

  it('patches exactly 5,000 changes surgically without wiping and rebuilds cache ONLY when backlog exceeds 5,000', async () => {
    const userID = 'usr_5000';
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(
      () => store.close(),
      () => qc.clear(),
    );

    await store.putRecord({
      app: 'mail',
      entityType: 'folder',
      id: 'f1',
      tier: 'core_metadata',
      data: { id: 'f1' },
      seq: 1n,
    });
    await store.setSyncSeq(1n);

    // Helper to synthesize N changes across 200-item pages.
    const makePagedFetcher = (total: number, extraHasMore = false): FetchSyncChangesFn => {
      let emitted = 0;
      return async ({ since, limit }) => {
        const remaining = total - emitted;
        const count = Math.min(limit, remaining);
        const items: SyncChangeItem[] = [];
        for (let i = 1; i <= count; i += 1) {
          const seq = since + BigInt(i);
          items.push({
            seq,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: `tsk_${seq}`,
            op: 'upsert',
          });
        }
        emitted += count;
        const hasMore = emitted < total || extraHasMore;
        return { items, latestSeq: 1n + BigInt(total + (extraHasMore ? 1 : 0)), hasMore };
      };
    };

    // 1. Exactly 5,000 changes (25 pages of 200, hasMore=false) -> patches surgically, NO rebuild!
    const exact5000 = await catchUpFromSyncChanges({
      userID,
      queryClient: qc,
      store,
      isLeader: true,
      since: 1n,
      fetchSyncChanges: makePagedFetcher(MAX_SYNC_CHANGES_BACKLOG, false),
    });
    expect(exact5000.outcome).toBe('patched');
    if (exact5000.outcome === 'patched') {
      expect(exact5000.appliedCount).toBe(5_000);
      expect(exact5000.pageCount).toBe(25);
      expect(exact5000.latestSeq).toBe(5_001n);
    }
    expect(await store.getRecord('mail', 'folder', 'f1')).toBeDefined();

    // 2. 5,001 changes (backlog > 5,000) -> returns rebuild outcome without finishing extra pages!
    const over5000 = await catchUpFromSyncChanges({
      userID,
      queryClient: qc,
      store,
      isLeader: true,
      since: 1n,
      fetchSyncChanges: makePagedFetcher(MAX_SYNC_CHANGES_BACKLOG, true),
    });
    expect(over5000.outcome).toBe('rebuild');
    if (over5000.outcome === 'rebuild') {
      expect(over5000.reason).toBe('backlog_too_large');
      expect(over5000.pageCount).toBe(25);
    }
  });

  it('rebuilds IndexedDB and broadcasts rebuild to followers on 410 cursor_expired or >5,000 backlog during gap_too_large', async () => {
    const userID = 'usr_rebuild';
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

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
    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
      () => qcA.clear(),
      () => qcB.clear(),
      () => setSyncLeaderRole(userID, null),
    );

    const contactsFetchA = vi.fn(async () => ['v1']);
    const contactsFetchB = vi.fn(async () => ['v1']);
    observe(qcA, ['contacts', userID, 'list'], contactsFetchA);
    observe(qcB, ['contacts', userID, 'list'], contactsFetchB);
    await flushMicrotasks();

    await storeA.putRecord({
      app: 'contacts',
      entityType: 'contact',
      id: 'stale_1',
      tier: 'detail',
      data: { id: 'stale_1' },
      seq: 10n,
    });
    await storeA.setSyncSeq(10n);
    const genBefore = storeA.getGeneration();

    // 410 sync_cursor_expired from GET /api/v1/sync/changes.
    const fetch410: FetchSyncChangesFn = vi.fn(async () => {
      throw new SyncCursorExpiredError({ latestSeq: 900n, prunedBeforeSeq: 500n });
    });

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
      fetchSyncChanges: fetch410,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const aLeader = deferred<void>();
    cleanups.push(
      dispA.subscribeRole(() => {
        if (dispA.isLeader()) aLeader.resolve();
      }),
    );
    dispA.start();
    await aLeader.promise;
    transportA.handles[0]!.open({ latestSeq: 10n });

    dispB.start();
    await flushMicrotasks();

    contactsFetchA.mockClear();
    contactsFetchB.mockClear();

    const rebuildNotice = deferred<CachePatchNotice>();
    cleanups.push(dispB.subscribeCachePatch((p) => rebuildNotice.resolve(p)));

    transportA.handles[0]!.emit('resync.required', { reason: 'gap_too_large', latest_seq: 900 });

    const notice = await rebuildNotice.promise;
    await flushMicrotasks();

    expect(fetch410).toHaveBeenCalledTimes(1);
    expect(notice).toEqual({ kind: 'rebuild', syncSeq: '900' });
    // Leader wiped stale IDB entries, bumped generation, stayed enabled, and anchored sync_seq to 900.
    expect(storeA.isDisabled()).toBe(false);
    expect(storeA.getGeneration()).toBeGreaterThan(genBefore);
    expect(await storeA.getRecord('contacts', 'contact', 'stale_1')).toBeUndefined();
    expect(await storeA.getSyncSeq()).toBe(900n);
    // Both leader and follower refreshed active queries.
    expect(contactsFetchA).toHaveBeenCalledTimes(1);
    expect(contactsFetchB).toHaveBeenCalledTimes(1);
  });

  it('catches up stale persisted IndexedDB sync_seq via sync/changes on cold initial SSE open without wiping', async () => {
    const userID = 'usr_cold_open';
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const transport = createFakeStreamTransport();
    cleanups.push(
      () => store.close(),
      () => qc.clear(),
    );

    const notesKey = ['notes', userID, 'list', {}] as const;
    const initialNotes = {
      pages: [
        {
          items: [
            { id: 'itm_deleted', title: 'Old' },
            { id: 'itm_keep', title: 'Keep' },
          ],
        },
      ],
      pageParams: [undefined],
    };
    qc.setQueryData(notesKey, initialNotes);
    await store.putSnapshot({
      queryHash: hashKey(notesKey),
      queryKey: notesKey,
      app: 'notes',
      tier: 'core_metadata',
      data: initialNotes,
      dataUpdatedAt: 1000,
      seq: 20n,
    });
    await store.setSyncSeq(20n);

    const seqWritten = deferred<void>();
    const origSetSyncSeq = store.setSyncSeq.bind(store);
    vi.spyOn(store, 'setSyncSeq').mockImplementation(async (seq, gen) => {
      await origSetSyncSeq(seq, gen);
      if (seq === 25n) seqWritten.resolve();
    });

    const fetchSyncChanges = vi.fn<FetchSyncChangesFn>(async ({ since }) => {
      expect(since).toBe(20n);
      return {
        items: [
          {
            seq: 25n,
            pillar: 'notes',
            resource_type: 'note',
            resource_id: 'itm_deleted',
            op: 'delete',
          },
        ],
        latestSeq: 25n,
        hasMore: false,
      };
    });

    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient: qc,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => store,
      fetchSyncChanges,
    });
    cleanups.push(() => disp.stop());

    disp.start();
    transport.handles[0]!.open({ latestSeq: 25n });
    await seqWritten.promise;
    await store.flush();

    expect(fetchSyncChanges).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(notesKey)).toEqual({
      pages: [{ items: [{ id: 'itm_keep', title: 'Keep' }] }],
      pageParams: [undefined],
    });
    expect(await store.getSyncSeq()).toBe(25n);
  });

  it('patches follower-only open Drive folders, Tasks lists, and Note subscribers even when leader does not hold those queries', async () => {
    const userID = 'usr_follower_only';
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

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
    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(
      () => storeA.close(),
      () => storeB.close(),
      () => qcA.clear(),
      () => qcB.clear(),
      () => setSyncLeaderRole(userID, null),
    );

    // Leader holds ONLY Mail. Follower holds a Drive folder, a Tasks list, and an open Note!
    const mailFetchA = vi.fn(async () => ['msg_1']);
    const folderFetchB = vi.fn(async () => ({
      pages: [{ items: [{ id: 'itm_old' }], total_count: 1 }],
      pageParams: [undefined],
    }));
    const tasksKeyB = ['tasks', userID, 'list', 'board', 'UTC'] as const;

    observe(qcA, ['mail', userID, 'messages', 'inbox'], mailFetchA);
    observe(
      qcB,
      ['drive', userID, 'fld_follower', false, { sort: 'name', order: 'asc' }],
      folderFetchB,
    );
    qcB.setQueryData(tasksKeyB, [{ id: 'tsk_gone' }, { id: 'tsk_keep' }]);
    await flushMicrotasks();

    const fetchSyncChangesA = vi.fn<FetchSyncChangesFn>(async () => ({
      items: [
        {
          seq: 101n,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'itm_new',
          parent_id: 'fld_follower',
          op: 'upsert',
        },
        {
          seq: 102n,
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_gone',
          op: 'delete',
        },
        {
          seq: 103n,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'itm_note_open',
          parent_id: 'fld_notes',
          op: 'upsert',
        },
      ],
      latestSeq: 103n,
      hasMore: false,
    }));

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
      fetchSyncChanges: fetchSyncChangesA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const noteSignalsB: boolean[] = [];
    cleanups.push(
      dispB.subscribeNoteRefresh('itm_note_open', (reconnect) => noteSignalsB.push(reconnect)),
    );

    const aLeader = deferred<void>();
    cleanups.push(
      dispA.subscribeRole(() => {
        if (dispA.isLeader()) aLeader.resolve();
      }),
    );
    dispA.start();
    await aLeader.promise;
    transportA.handles[0]!.open({ latestSeq: 100n });

    dispB.start();
    await flushMicrotasks();

    mailFetchA.mockClear();
    folderFetchB.mockClear();
    noteSignalsB.length = 0;

    const followerDone = deferred<void>();
    cleanups.push(dispB.subscribeCachePatch(() => followerDone.resolve()));

    transportA.handles[0]!.emit('resync.required', { reason: 'gap_too_large', latest_seq: 103 });
    await followerDone.promise;
    await flushMicrotasks();

    // Follower refreshed its Drive folder, removed the deleted task, and notified its open Note!
    expect(folderFetchB).toHaveBeenCalledTimes(1);
    expect(qcB.getQueryData(tasksKeyB)).toEqual([{ id: 'tsk_keep' }]);
    expect(noteSignalsB).toEqual([false]);
    // Leader's Mail was untouched!
    expect(mailFetchA).not.toHaveBeenCalled();
  });

  it('broadcasts refresh to followers on failed catch-up and catches up on next reconnect without Last-Event-ID', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const userID = 'usr_failed_catchup';
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cleanups.push(
      () => qcA.clear(),
      () => qcB.clear(),
      () => setSyncLeaderRole(userID, null),
    );

    const contactsA = vi.fn(async () => ['v1']);
    const contactsB = vi.fn(async () => ['v1']);
    observe(qcA, ['contacts', userID, 'list'], contactsA);
    observe(qcB, ['contacts', userID, 'list'], contactsB);
    await vi.advanceTimersByTimeAsync(0);

    let attempt = 0;
    const fetchSyncChangesA = vi.fn<FetchSyncChangesFn>(async ({ since }) => {
      attempt += 1;
      if (attempt === 1) throw new Error('502 Bad Gateway');
      expect(since).toBe(50n);
      return {
        items: [
          {
            seq: 65n,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_1',
            op: 'upsert',
          },
        ],
        latestSeq: 65n,
        hasMore: false,
      };
    });

    const dispA = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      fetchSyncChanges: fetchSyncChangesA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID,
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const aLeader = deferred<void>();
    cleanups.push(
      dispA.subscribeRole(() => {
        if (dispA.isLeader()) aLeader.resolve();
      }),
    );
    dispA.start();
    await aLeader.promise;
    const conn1 = transportA.handles[0]!;
    conn1.open({ latestSeq: 50n });

    dispB.start();
    await vi.advanceTimersByTimeAsync(0);
    contactsA.mockClear();
    contactsB.mockClear();

    // 1. gap_too_large fails with 502 -> BOTH leader and follower refresh!
    conn1.emit('resync.required', { reason: 'gap_too_large', latest_seq: 60 });
    await vi.advanceTimersByTimeAsync(200);
    expect(contactsA).toHaveBeenCalledTimes(1);
    expect(contactsB).toHaveBeenCalledTimes(1);

    // 2. Next disconnect & reconnect sends NO Last-Event-ID (cleared by resync.required),
    // yet leader catches up via sync/changes?since=50 when latestSeq (65) > syncedSeq (50)!
    contactsA.mockClear();
    contactsB.mockClear();
    conn1.close();
    await vi.advanceTimersByTimeAsync(1000);
    const conn2 = transportA.handles[1]!;
    expect(conn2.connection.lastEventID).toBeUndefined();
    conn2.open({ latestSeq: 65n });
    await vi.advanceTimersByTimeAsync(200);

    expect(fetchSyncChangesA).toHaveBeenCalledTimes(2);
    expect(contactsA).toHaveBeenCalledTimes(1);
    expect(contactsB).toHaveBeenCalledTimes(1);
  });

  it('does not skip an in-flight gap when a live event arrives before a second resync.required', async () => {
    const userID = 'usr_double_gap';
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const transport = createFakeStreamTransport();
    cleanups.push(() => qc.clear());

    const firstPage = deferred<{ items: SyncChangeItem[]; latestSeq: bigint; hasMore: boolean }>();
    const sinceCalls: bigint[] = [];
    const fetchSyncChanges = vi.fn<FetchSyncChangesFn>(async ({ since }) => {
      sinceCalls.push(since);
      if (sinceCalls.length === 1) return firstPage.promise;
      return {
        items: [
          {
            seq: 200n,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_gap',
            op: 'upsert',
          },
        ],
        latestSeq: 200n,
        hasMore: false,
      };
    });

    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient: qc,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
      fetchSyncChanges,
    });
    cleanups.push(() => disp.stop());
    disp.start();
    const conn = transport.handles[0]!;
    conn.open({ latestSeq: 100n });

    // Start first catch-up from seq 100.
    conn.emit('resync.required', { reason: 'gap_too_large', latest_seq: 180 });
    await flushMicrotasks();
    expect(sinceCalls).toEqual([100n]);

    // A live event at seq 190 arrives while catch-up #1 is still in flight.
    conn.emit(
      'item.changed',
      {
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_190',
        op: 'upsert',
        seq: 190,
      },
      '190',
    );
    await flushMicrotasks();

    // Second resync.required arrives and aborts catch-up #1 -> must still start from 100n (contiguous syncedSeq), NOT 190n!
    conn.emit('resync.required', { reason: 'gap_too_large', latest_seq: 200 });
    await flushMicrotasks();
    expect(sinceCalls).toEqual([100n, 100n]);
  });
});

describe('QueryClient refetchOnWindowFocus policy for delta-synced queries', () => {
  it('fires 0 HTTP refetches on tab focus while SSE is healthy, falls back when SSE is down, and keeps non-delta queries refetching', async () => {
    const userID = 'usr_focus';
    const qc = createWebQueryClient();
    qc.mount();
    const sseToken = Symbol('test-sse');
    setWorkspaceSSETokenHealthy(sseToken, true);
    cleanups.push(() => {
      setWorkspaceSSETokenHealthy(sseToken, false);
      qc.unmount();
      qc.clear();
    });

    const deltaKeys: ReadonlyArray<readonly unknown[]> = [
      ['mail', userID, 'messages', 'inbox'],
      ['mail-identities', userID, 'acc_1'],
      ['calendar', userID, 'occurrences', '2026-12-01', '2026-12-31', 'UTC'],
      ['calendar-birthdays', userID, '2026-12-01', '2026-12-31'],
      ['contacts', userID, 'list'],
      ['tasks', userID, 'list', 'board', 'UTC'],
      ['task-event-deleted-notices', userID, 'UTC'],
      ['drive', userID, null, false, { sort: 'name', order: 'asc' }],
      ['notes', userID, 'list', {}],
      ['note-attachments', userID, 'itm_1'],
      ['tags', userID],
      ['shares', userID],
      ['notifications', 'dismissals', userID],
      ['settings', 'preferences', userID],
      ['storage-usage', userID],
    ];

    const nonDeltaKeys: ReadonlyArray<readonly unknown[]> = [
      ['jobs', userID, 'drive-storage'],
      ['sync-disconnect', userID, 'conn_1'],
      ['admin', 'users'],
      ['session', 'profile'],
      ['mail-signatures', userID],
      ['capabilities', userID],
    ];

    const deltaFetches = deltaKeys.map((qk) => {
      expect(isDeltaSyncedQueryKey(qk)).toBe(true);
      const fn = vi.fn(async () => 'ok');
      observe(qc, qk, fn, { staleTime: 0 });
      return { qk, fn };
    });

    const nonDeltaFetches = nonDeltaKeys.map((qk) => {
      expect(isDeltaSyncedQueryKey(qk)).toBe(false);
      const fn = vi.fn(async () => 'ok');
      observe(qc, qk, fn, { staleTime: 0 });
      return { qk, fn };
    });

    await flushMicrotasks();
    for (const { fn } of [...deltaFetches, ...nonDeltaFetches]) {
      expect(fn).toHaveBeenCalledTimes(1);
      fn.mockClear();
    }

    // 1. While SSE is healthy: tab focus return fires ZERO HTTP refetches for all delta-synced queries!
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await flushMicrotasks();

    for (const { qk, fn } of deltaFetches) {
      expect(
        fn,
        `expected 0 window-focus refetches while SSE healthy for ${JSON.stringify(qk)}`,
      ).not.toHaveBeenCalled();
    }
    for (const { qk, fn } of nonDeltaFetches) {
      expect(
        fn,
        `expected non-delta query ${JSON.stringify(qk)} to refetch on focus`,
      ).toHaveBeenCalledTimes(1);
    }

    // 2. When SSE is down/blocked: tab focus return falls back and refreshes stale delta-synced queries!
    for (const { fn } of [...deltaFetches, ...nonDeltaFetches]) fn.mockClear();
    setWorkspaceSSETokenHealthy(sseToken, false);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await flushMicrotasks();

    for (const { qk, fn } of deltaFetches) {
      expect(
        fn,
        `expected focus fallback when SSE is down for ${JSON.stringify(qk)}`,
      ).toHaveBeenCalledTimes(1);
    }
  });
});

describe('reconnect zero-gap silence, cursor_expired rebuild, and transient error safety', () => {
  it('stays completely silent on zero-gap reconnect and preserves IndexedDB on transient non-410 sync/changes errors', async () => {
    const userID = 'usr_reconnect';
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({
      userID,
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const transport = createFakeStreamTransport();
    cleanups.push(
      () => store.close(),
      () => qc.clear(),
    );

    const contactsFetch = vi.fn(async () => ['c1']);
    const jobsFetch = vi.fn(async () => ['job_1']);
    observe(qc, ['contacts', userID, 'list'], contactsFetch);
    observe(qc, ['jobs', userID], jobsFetch);
    await flushMicrotasks();
    contactsFetch.mockClear();
    jobsFetch.mockClear();

    await store.putRecord({
      app: 'contacts',
      entityType: 'contact',
      id: 'c1',
      tier: 'detail',
      data: { id: 'c1' },
      seq: 40n,
    });
    await store.setSyncSeq(40n);
    const genBefore = store.getGeneration();

    const transientFetch = vi.fn<FetchSyncChangesFn>(async () => {
      throw new Error('502 Bad Gateway');
    });

    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient: qc,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => store,
      fetchSyncChanges: transientFetch,
    });
    cleanups.push(() => disp.stop());

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    disp.start();
    const conn1 = transport.handles[0]!;
    conn1.open({ latestSeq: 40n });
    await vi.advanceTimersByTimeAsync(200);
    expect(contactsFetch).not.toHaveBeenCalled();

    // Drop and reconnect at the exact same latestSeq (40n) -> ZERO delta-synced refetches,
    // while ephemeral non-replayed operational queries (jobs) still refresh!
    conn1.close();
    await vi.advanceTimersByTimeAsync(1000);
    const conn2 = transport.handles[1]!;
    expect(conn2.connection.lastEventID).toBe('40');
    conn2.open({ latestSeq: 40n });
    await vi.advanceTimersByTimeAsync(250);
    expect(contactsFetch).not.toHaveBeenCalled();
    expect(jobsFetch).toHaveBeenCalledTimes(1);

    // Transient 502 during gap_too_large refreshes active queries WITHOUT wiping valid IndexedDB records.
    conn2.emit('resync.required', { reason: 'gap_too_large', latest_seq: 600 });
    await vi.advanceTimersByTimeAsync(200);
    expect(transientFetch).toHaveBeenCalledTimes(1);
    expect(contactsFetch).toHaveBeenCalledTimes(1);
    expect(store.getGeneration()).toBe(genBefore);
    expect(await store.getRecord('contacts', 'contact', 'c1')).toBeDefined();

    // Direct SSE resync.required (cursor_expired) wipes IndexedDB and refreshes active queries without calling sync/changes.
    contactsFetch.mockClear();
    transientFetch.mockClear();
    conn2.emit('resync.required', { reason: 'cursor_expired', latest_seq: 900 });
    await vi.advanceTimersByTimeAsync(200);
    expect(transientFetch).not.toHaveBeenCalled();
    expect(store.getGeneration()).toBeGreaterThan(genBefore);
    expect(await store.getRecord('contacts', 'contact', 'c1')).toBeUndefined();
    expect(await store.getSyncSeq()).toBe(900n);
    expect(contactsFetch).toHaveBeenCalledTimes(1);
  });

  it('retries lazy dispatcher chunk loading with backoff when initial dynamic import fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(() => qc.clear());

    let loads = 0;
    const realStart = vi.fn();
    const realStop = vi.fn();
    const loader = vi.fn(async () => {
      loads += 1;
      if (loads === 1) throw new Error('Network chunk load error');
      return {
        createWorkspaceEventDispatcher: () => ({
          userID: 'usr_retry',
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
          stop: realStop,
        }),
      } as unknown as typeof import('./dispatcher');
    });

    const proxy = createLazyWorkspaceEventDispatcher(
      'usr_retry',
      qc,
      { current: undefined },
      loader,
    );
    cleanups.push(() => proxy.stop());

    proxy.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loads).toBe(1);
    expect(proxy.getStatus()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(1000);
    expect(loads).toBe(2);
    expect(realStart).toHaveBeenCalledTimes(1);
    expect(proxy.getStatus()).toBe('connected');
  });

  it('invalidates mailIdentitiesKey on mail_identity SSE/delta-sync changes and preserves 30s preferences fallback when SSE is down', async () => {
    const userID = 'usr_identities';
    const qc = createWebQueryClient();
    cleanups.push(() => qc.clear());

    // 1. defaultQueryStaleTime: preferences keep 30s dedupe window when SSE is unhealthy and switch to 5m when healthy.
    const sseToken = Symbol('prefs-stale-sse');
    cleanups.push(() => setWorkspaceSSETokenHealthy(sseToken, false));
    setWorkspaceSSETokenHealthy(sseToken, false);
    expect(
      defaultQueryStaleTime({ queryKey: ['settings', 'preferences', userID], state: {} as never }),
    ).toBe(30_000);
    expect(
      defaultQueryStaleTime({ queryKey: ['mail', userID, 'folders'], state: {} as never }),
    ).toBe(0);

    setWorkspaceSSETokenHealthy(sseToken, true);
    expect(
      defaultQueryStaleTime({ queryKey: ['settings', 'preferences', userID], state: {} as never }),
    ).toBe(DELTA_SYNCED_STALE_TIME_MS);
    expect(
      defaultQueryStaleTime({
        queryKey: [...mailIdentitiesKey(userID), 'acc_1'],
        state: {} as never,
      }),
    ).toBe(DELTA_SYNCED_STALE_TIME_MS);

    // 2. Live mail_identity change invalidates the real ['mail-identities', userID, ...] query key.
    const identityKey = [...mailIdentitiesKey(userID), 'acc_1'] as const;
    const identityFetch = vi.fn(async () => [{ id: 'id_1', email: 'alice@example.test' }]);
    observe(qc, identityKey, identityFetch);
    await flushMicrotasks();
    expect(identityFetch).toHaveBeenCalledTimes(1);

    await applySurgicalChangesBatch(
      [
        {
          seq: 10n,
          pillar: 'mail',
          resource_type: 'mail_identity',
          resource_id: 'id_1',
          op: 'upsert',
        },
      ],
      { userID, queryClient: qc, store: null, isLeader: true },
    );
    await flushMicrotasks();
    expect(identityFetch).toHaveBeenCalledTimes(2);
  });

  it('preserves isInvalidated on an off-screen list when a live delete arrives after an earlier upsert', async () => {
    const userID = 'usr_preserve_inv';
    const qc = createWebQueryClient();
    cleanups.push(() => qc.clear());

    const listKey = ['tasks', userID, 'list'] as const;
    qc.setQueryData(listKey, [
      { id: 'tsk_a', title: 'Task A' },
      { id: 'tsk_b', title: 'Task B' },
    ]);

    // Earlier upsert invalidates the inactive (off-screen) query.
    await applySurgicalChangesBatch(
      [{ seq: 11n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_new', op: 'upsert' }],
      { userID, queryClient: qc, store: null, isLeader: true },
    );
    expect(qc.getQueryCache().find({ queryKey: listKey, exact: true })?.state.isInvalidated).toBe(
      true,
    );

    // Subsequent live delete patches tsk_a out in place without clearing isInvalidated.
    await applySurgicalChangesBatch(
      [{ seq: 12n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_a', op: 'delete' }],
      { userID, queryClient: qc, store: null, isLeader: true },
    );

    const query = qc.getQueryCache().find({ queryKey: listKey, exact: true });
    expect(query?.state.data).toEqual([{ id: 'tsk_b', title: 'Task B' }]);
    expect(query?.state.isInvalidated).toBe(true);
  });

  it('serializes concurrent live delete batches so two deletes never resurrect the first deleted item in IndexedDB', async () => {
    const userID = 'usr_concurrent_deletes';
    const qc = createWebQueryClient();
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    cleanups.push(
      () => qc.clear(),
      () => store.close(),
    );

    const listKey = ['tasks', userID, 'list'] as const;
    const listHash = JSON.stringify(listKey);
    await store.putSnapshot({
      queryHash: listHash,
      queryKey: listKey,
      app: 'tasks',
      tier: 'core_metadata',
      data: [
        { id: 'tsk_1', title: 'One' },
        { id: 'tsk_2', title: 'Two' },
        { id: 'tsk_3', title: 'Three' },
      ],
      dataUpdatedAt: Date.now(),
      seq: '5',
    });

    // Fire two delete batches concurrently without awaiting between them.
    await Promise.all([
      applySurgicalChangesBatch(
        [{ seq: 6n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'delete' }],
        { userID, queryClient: qc, store, isLeader: true },
      ),
      applySurgicalChangesBatch(
        [{ seq: 7n, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_2', op: 'delete' }],
        { userID, queryClient: qc, store, isLeader: true },
      ),
    ]);

    const snaps = await store.listSnapshots('tasks');
    const saved = snaps.find((s) => s.queryHash === listHash);
    expect(saved?.data).toEqual([{ id: 'tsk_3', title: 'Three' }]);
  });

  it('invalidates scratchpad query and emits note refresh on catch-up scratchpad change', async () => {
    const userID = 'usr_scratchpad_catchup';
    const qc = createWebQueryClient();
    cleanups.push(() => qc.clear());

    const scratchKey = ['notes', userID, 'scratchpad'] as const;
    const scratchFetch = vi.fn(async () => ({ content: 'v1' }));
    observe(qc, scratchKey, scratchFetch);
    await flushMicrotasks();
    expect(scratchFetch).toHaveBeenCalledTimes(1);

    const res = await applySurgicalChangesBatch(
      [
        {
          seq: 20n,
          pillar: 'notes',
          resource_type: 'scratchpad',
          resource_id: 'scratchpad',
          op: 'upsert',
        },
      ],
      { userID, queryClient: qc, store: null, isLeader: true },
    );
    await flushMicrotasks();

    expect(scratchFetch).toHaveBeenCalledTimes(2);
    expect(res.sideEffects.noteRefreshSignals).toContainEqual({
      itemID: 'scratchpad',
      reconnect: false,
    });
  });

  it('evicts stale Mail View list snapshots from IndexedDB on live mail_view upserts while /mail is unmounted', async () => {
    const userID = 'usr_mail_view_live_idb';
    const qc = createWebQueryClient();
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    const transport = createFakeStreamTransport();
    cleanups.push(
      () => qc.clear(),
      () => store.close(),
    );

    const purchasesKey = [
      'mail',
      userID,
      'views',
      'conversations',
      'purchases',
      '',
      '',
      '',
      '',
    ] as const;
    const purchasesHash = hashKey(purchasesKey);
    await store.putSnapshot({
      queryHash: purchasesHash,
      queryKey: purchasesKey,
      app: 'mail',
      tier: 'core_metadata',
      data: { pages: [{ items: [{ id: 'stale_shipping' }] }], pageParams: [undefined] },
      dataUpdatedAt: Date.now(),
      seq: '10',
    });

    const disp = createWorkspaceEventDispatcher({
      userID,
      queryClient: qc,
      connect: transport.connect,
      locks: null,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => store,
    });
    cleanups.push(() => disp.stop());

    disp.start();
    const conn = transport.handles[0]!;
    conn.open({ latestSeq: 10n });
    await flushMicrotasks();

    // Live mail_view upsert arrives while /mail is unmounted (e.g. Reset Purchases learning in Settings).
    conn.emit(
      'item.changed',
      {
        pillar: 'mail',
        resource_type: 'mail_view',
        resource_id: 'purchases',
        op: 'upsert',
        seq: 11,
      },
      '11',
    );
    await flushMicrotasks(20);

    const remaining = await store.listSnapshots('mail');
    expect(remaining.find((s) => s.queryHash === purchasesHash)).toBeUndefined();
    expect(await store.getSyncSeq()).toBe(11n);
  });

  it('evicts stale off-screen list snapshots from IndexedDB during surgical catch-up batches', async () => {
    const userID = 'usr_cal_catchup_idb';
    const qc = createWebQueryClient();
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    cleanups.push(
      () => qc.clear(),
      () => store.close(),
    );

    const calendarsKey = ['calendar', userID, 'calendars'] as const;
    const calendarsHash = hashKey(calendarsKey);
    await store.putSnapshot({
      queryHash: calendarsHash,
      queryKey: calendarsKey,
      app: 'calendar',
      tier: 'core_metadata',
      data: [{ id: 'cal_1', name: 'Personal', read_only: false }],
      dataUpdatedAt: Date.now(),
      seq: '10',
    });

    await applySurgicalChangesBatch(
      [
        {
          seq: 12n,
          pillar: 'calendar',
          resource_type: 'calendar',
          resource_id: 'cal_1',
          op: 'upsert',
        },
      ],
      { userID, queryClient: qc, store, isLeader: true },
      { syncSeq: 12n, advanceSyncSeq: true },
    );

    const remaining = await store.listSnapshots('calendar');
    expect(remaining.find((s) => s.queryHash === calendarsHash)).toBeUndefined();
    expect(await store.getSyncSeq()).toBe(12n);
  });

  it('removes list, groups, and memberships queries when an address_book delete arrives', async () => {
    const userID = 'usr_abk_delete';
    const bookID = 'abk_club';
    const qc = createWebQueryClient();
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    cleanups.push(
      () => qc.clear(),
      () => store.close(),
    );

    const booksKey = ['contacts', userID, 'books'] as const;
    const listKey = ['contacts', userID, 'list', bookID, 'window'] as const;
    const groupsKey = ['contacts', userID, 'groups', bookID] as const;
    const membershipsKey = ['contacts', userID, 'memberships', bookID, 'cnt_ada'] as const;

    qc.setQueryData(booksKey, {
      pages: [{ items: [{ id: bookID, name: 'Club' }] }],
      pageParams: [undefined],
    });
    qc.setQueryData(listKey, { pages: [{ items: [{ id: 'cnt_ada' }] }], pageParams: [undefined] });
    qc.setQueryData(groupsKey, {
      pages: [{ items: [{ id: 'grp_founders' }] }],
      pageParams: [undefined],
    });
    qc.setQueryData(membershipsKey, {
      pages: [{ items: [{ id: 'grp_founders' }] }],
      pageParams: [undefined],
    });

    await applySurgicalChangesBatch(
      [
        {
          seq: 15n,
          pillar: 'contacts',
          resource_type: 'address_book',
          resource_id: bookID,
          op: 'delete',
        },
      ],
      { userID, queryClient: qc, store, isLeader: true },
      { syncSeq: 15n, advanceSyncSeq: true },
    );

    expect(qc.getQueryData(listKey)).toBeUndefined();
    expect(qc.getQueryData(groupsKey)).toBeUndefined();
    expect(qc.getQueryData(membershipsKey)).toBeUndefined();
    expect(qc.getQueryData(booksKey)).toEqual({
      pages: [{ items: [] }],
      pageParams: [undefined],
    });
  });
});
