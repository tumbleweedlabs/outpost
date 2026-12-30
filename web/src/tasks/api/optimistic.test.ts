import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachQueryPersistence } from '../../cache/query-persistence';
import type { UserCacheStore } from '../../cache/types';
import { bindProductionSessionForTest, flushMicrotasks } from '../../session/test-helpers';
import {
  taskColumnsKey,
  taskDetailKey,
  taskEventDeletedNoticesKey,
  taskLinkedKey,
  taskListKey,
  taskPagedListKey,
} from './cache';
import { taskCountsKey } from './counts';
import { isTaskEffectivelyDone } from './format';
import {
  applyOptimisticArchiveColumnDone,
  applyOptimisticTaskArchive,
  applyOptimisticTaskBulk,
  applyOptimisticTaskCreate,
  applyOptimisticTaskDelete,
  applyOptimisticTaskMove,
  applyOptimisticTaskPatch,
  applyOptimisticTaskSnooze,
  applyOptimisticTaskToggle,
  isOptimisticTaskID,
} from './optimistic';
import { resolveMoveNeighbor } from '../drag';
import type { Task, TaskColumn, TaskCounts, TasksPageResult } from './types';

const USER_ID = 'usr_opt_tasks';
const TZ = 'UTC';
const TODAY = '2026-12-24';

function makeColumn(overrides: Partial<TaskColumn> = {}): TaskColumn {
  return {
    id: 'col_inbox',
    name: 'Inbox',
    role: 'inbox',
    position: 'a0',
    task_count: 0,
    etag: 'W/"c1"',
    created_at: '2026-12-24T00:00:00Z',
    updated_at: '2026-12-24T00:00:00Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_001',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Ship zero-wait UX',
    description: '',
    position: 'a0',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    tags: [],
    links: [],
    waiting_on: [],
    etag: 'W/"1"',
    created_at: '2026-12-24T00:00:00Z',
    updated_at: '2026-12-24T00:00:00Z',
    ...overrides,
  };
}

function makeCounts(overrides: Partial<TaskCounts> = {}): TaskCounts {
  return {
    due_today_count: 1,
    overdue_count: 0,
    today_count: 1,
    upcoming_count: 0,
    ...overrides,
  };
}

async function setupEnv() {
  const bound = bindProductionSessionForTest({ userID: USER_ID });
  const { store, queryClient } = bound;
  await store.open();
  const detach = attachQueryPersistence(queryClient, store);

  const inbox = makeColumn({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' });
  const doing = makeColumn({
    id: 'col_doing',
    name: 'In Progress',
    role: undefined,
    position: 'a1',
  });
  const done = makeColumn({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' });
  queryClient.setQueryData(taskColumnsKey(USER_ID, TZ), [inbox, doing, done]);

  return {
    bound,
    store,
    queryClient,
    columns: { inbox, doing, done },
    cleanup: () => {
      detach();
      bound.cleanup();
      queryClient.clear();
    },
  };
}

describe('Tasks optimistic mutations with QueryClient + IndexedDB sync and rollback', () => {
  let cleanup: (() => void) | undefined;
  let bound: ReturnType<typeof bindProductionSessionForTest>;
  let store: UserCacheStore;
  let queryClient: QueryClient;
  let columns: { inbox: TaskColumn; doing: TaskColumn; done: TaskColumn };

  const flushCache = async () => {
    await flushMicrotasks();
    await store.flush();
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    const env = await setupEnv();
    cleanup = env.cleanup;
    bound = env.bound;
    store = env.store;
    queryClient = env.queryClient;
    columns = env.columns;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.useRealTimers();
  });

  it('optimistically toggles task completion (and subtasks), syncs IDB, and rolls back cleanly on error', async () => {
    const sub = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_001',
      title: 'Subtask',
    });
    const task = makeTask({
      due_date: TODAY,
      subtasks: [sub],
    });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const todayKey = taskListKey(USER_ID, 'today', TZ);
    const detailKey = taskDetailKey(USER_ID, task.ref);
    const calKey = ['tasks', USER_ID, 'calendar', '2026-12-20', '2026-12-27', TZ] as const;
    const linkedKey = taskLinkedKey(USER_ID, 'note', 'note_1');
    const countsKey = taskCountsKey(USER_ID, TZ);

    queryClient.setQueryData(boardKey, [task]);
    queryClient.setQueryData(todayKey, [task]);
    queryClient.setQueryData(detailKey, task);
    queryClient.setQueryData(calKey, [task]);
    queryClient.setQueryData(linkedKey, [task]);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 1, today_count: 1 }));
    await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: task.id,
      tier: 'core_metadata',
      data: task,
    });
    await flushCache();

    const tx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, { task, done: true });

    // Immediate optimistic state across all surfaces.
    const optBoard = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(optBoard[0]!.completed_at).toBeTruthy();
    expect(optBoard[0]!.column_id).toBe(columns.done.id);
    expect(optBoard[0]!.subtasks?.[0]!.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<Task>(detailKey)?.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<Task[]>(calKey)?.[0]!.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<Task[]>(linkedKey)?.[0]!.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({
      due_today_count: 0,
      today_count: 0,
    });

    await flushCache();
    const idbAfterOpt = await store.getRecord<Task>('tasks', 'task', task.id);
    expect(idbAfterOpt?.data.completed_at).toBeTruthy();
    expect(idbAfterOpt?.data.column_id).toBe(columns.done.id);

    // Server fails -> rollback restores exact prior state in QueryClient and IndexedDB.
    tx.rollback();
    await flushCache();

    const rolledBoard = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(rolledBoard[0]!.completed_at).toBeUndefined();
    expect(rolledBoard[0]!.column_id).toBe(columns.inbox.id);
    expect(rolledBoard[0]!.subtasks?.[0]!.completed_at).toBeUndefined();
    expect(queryClient.getQueryData<Task>(detailKey)?.completed_at).toBeUndefined();
    expect(queryClient.getQueryData<Task[]>(calKey)?.[0]!.completed_at).toBeUndefined();
    expect(queryClient.getQueryData<Task[]>(linkedKey)?.[0]!.completed_at).toBeUndefined();
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({
      due_today_count: 1,
      today_count: 1,
    });

    const idbAfterRollback = await store.getRecord<Task>('tasks', 'task', task.id);
    expect(idbAfterRollback?.data.completed_at).toBeUndefined();
    expect(idbAfterRollback?.data.column_id).toBe(columns.inbox.id);
  });

  it('optimistically quick-creates a task, swaps in server task on commit, and removes temp task on rollback', async () => {
    const existing = makeTask({ id: 'tsk_existing', ref: 'T-01' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const listKey = taskListKey(USER_ID, 'list', TZ);
    const todayKey = taskListKey(USER_ID, 'today', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);

    queryClient.setQueryData(boardKey, [existing]);
    queryClient.setQueryData(listKey, [existing]);
    queryClient.setQueryData(todayKey, []);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 0, today_count: 0 }));

    const tx = applyOptimisticTaskCreate(queryClient, USER_ID, TZ, {
      title: 'Buy milk',
      column_id: columns.inbox.id,
      due_date: TODAY,
      tags: ['home'],
    });

    expect(isOptimisticTaskID(tx.tempID)).toBe(true);
    expect(
      queryClient
        .getQueryData<Task[]>(boardKey)
        ?.some((t) => t.id === tx.tempID && t.title === 'Buy milk'),
    ).toBe(true);
    expect(queryClient.getQueryData<Task[]>(listKey)?.some((t) => t.id === tx.tempID)).toBe(true);
    expect(queryClient.getQueryData<Task[]>(todayKey)?.some((t) => t.id === tx.tempID)).toBe(true);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({
      due_today_count: 1,
      today_count: 1,
    });

    // Temp records are NOT persisted to IDB `records` before server commit (L3),
    // preventing phantom records if the tab closes mid-request.
    await flushCache();
    expect(await store.getRecord<Task>('tasks', 'task', tx.tempID)).toBeUndefined();

    // Commit replaces temp task with authoritative server task and writes IDB record.
    // Also simulate SSE/refetch already inserting the real task to verify deduplication (L2).
    const created = makeTask({
      id: 'tsk_server_99',
      task_number: 99,
      ref: 'T-99',
      title: 'Buy milk',
      column_id: columns.inbox.id,
      due_date: TODAY,
      tags: ['home'],
    });
    queryClient.setQueryData<Task[]>(boardKey, (cur) => [...(cur ?? []), created]);
    tx.commit(created);
    await flushCache();

    const afterCommit = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(afterCommit.some((t) => t.id === tx.tempID)).toBe(false);
    expect(afterCommit.filter((t) => t.id === 'tsk_server_99')).toHaveLength(1);
    expect(afterCommit.some((t) => t.id === 'tsk_server_99' && t.ref === 'T-99')).toBe(true);
    expect(await store.getRecord<Task>('tasks', 'task', tx.tempID)).toBeUndefined();
    expect((await store.getRecord<Task>('tasks', 'task', 'tsk_server_99'))?.data.ref).toBe('T-99');

    // Rollback on a second create removes temp task cleanly.
    const tx2 = applyOptimisticTaskCreate(queryClient, USER_ID, TZ, {
      title: 'Will fail',
      column_id: columns.inbox.id,
      due_date: TODAY,
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.some((t) => t.id === tx2.tempID)).toBe(true);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(2);

    tx2.rollback();
    await flushCache();

    expect(queryClient.getQueryData<Task[]>(boardKey)?.some((t) => t.id === tx2.tempID)).toBe(
      false,
    );
    expect(queryClient.getQueryData<Task[]>(todayKey)?.some((t) => t.id === tx2.tempID)).toBe(
      false,
    );
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(1);
    expect(await store.getRecord<Task>('tasks', 'task', tx2.tempID)).toBeUndefined();
  });

  it('optimistically applies inline edits (patch) and rolls back cleanly on server rejection', async () => {
    const task = makeTask({ title: 'Original title', priority: 'low', tags: ['work'] });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const detailKey = taskDetailKey(USER_ID, task.ref);
    queryClient.setQueryData(boardKey, [task]);
    queryClient.setQueryData(detailKey, task);
    await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: task.id,
      tier: 'core_metadata',
      data: task,
    });
    await flushCache();

    const tx = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, task.id, {
      title: 'Renamed inline',
      priority: 'high',
      tags: ['work', 'urgent'],
    });

    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]).toMatchObject({
      title: 'Renamed inline',
      priority: 'high',
      tags: ['work', 'urgent'],
    });
    expect(queryClient.getQueryData<Task>(detailKey)).toMatchObject({
      title: 'Renamed inline',
      priority: 'high',
    });

    await flushCache();
    expect((await store.getRecord<Task>('tasks', 'task', task.id))?.data.title).toBe(
      'Renamed inline',
    );

    tx.rollback();
    await flushCache();

    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]).toMatchObject({
      title: 'Original title',
      priority: 'low',
      tags: ['work'],
    });
    expect(queryClient.getQueryData<Task>(detailKey)?.title).toBe('Original title');
    expect((await store.getRecord<Task>('tasks', 'task', task.id))?.data.title).toBe(
      'Original title',
    );
  });

  it('optimistically snoozes a task out of Today view and rolls back to original position on failure', async () => {
    const task = makeTask({ due_date: TODAY, due_time: '09:00' });
    const other = makeTask({ id: 'tsk_002', ref: 'T-02', due_date: TODAY });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const todayKey = taskListKey(USER_ID, 'today', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);

    queryClient.setQueryData(boardKey, [task, other]);
    queryClient.setQueryData(todayKey, [task, other]);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 2, today_count: 2 }));
    await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: task.id,
      tier: 'core_metadata',
      data: task,
    });

    const tx = applyOptimisticTaskSnooze(queryClient, USER_ID, TZ, {
      task,
      due_date: '2026-12-26',
      due_time: '14:00',
    });

    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]).toMatchObject({
      due_date: '2026-12-26',
      due_time: '14:00',
    });
    expect(queryClient.getQueryData<Task[]>(todayKey)?.map((t) => t.id)).toEqual(['tsk_002']);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({
      due_today_count: 1,
      today_count: 1,
    });

    tx.rollback();
    await flushCache();

    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]).toMatchObject({
      due_date: TODAY,
      due_time: '09:00',
    });
    expect(queryClient.getQueryData<Task[]>(todayKey)?.map((t) => t.id)).toEqual([
      'tsk_001',
      'tsk_002',
    ]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({
      due_today_count: 2,
      today_count: 2,
    });
    expect((await store.getRecord<Task>('tasks', 'task', task.id))?.data.due_date).toBe(TODAY);
  });

  it('optimistically archives and trashes single tasks and rolls back to exact index and IDB record on failure', async () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', due_date: TODAY });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02' });
    const t3 = makeTask({ id: 'tsk_3', ref: 'T-03' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const noticesKey = taskEventDeletedNoticesKey(USER_ID, TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);

    queryClient.setQueryData(boardKey, [t1, t2, t3]);
    queryClient.setQueryData(noticesKey, [t1]);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 1, today_count: 1 }));
    await store.putRecords([
      { app: 'tasks', entityType: 'task', id: t1.id, tier: 'core_metadata', data: t1 },
      { app: 'tasks', entityType: 'task', id: t2.id, tier: 'core_metadata', data: t2 },
    ]);

    // Archive t1
    const archTx = applyOptimisticTaskArchive(queryClient, USER_ID, TZ, t1);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_2',
      'tsk_3',
    ]);
    expect(queryClient.getQueryData<Task[]>(noticesKey)).toEqual([]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(0);
    await flushCache();
    expect(await store.getRecord('tasks', 'task', t1.id)).toBeUndefined();

    archTx.rollback();
    await flushCache();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
      'tsk_3',
    ]);
    expect(queryClient.getQueryData<Task[]>(noticesKey)?.map((t) => t.id)).toEqual(['tsk_1']);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(1);
    expect((await store.getRecord<Task>('tasks', 'task', t1.id))?.data.id).toBe('tsk_1');

    // Move t2 to Trash
    const delTx = applyOptimisticTaskDelete(queryClient, USER_ID, TZ, t2);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_3',
    ]);
    await flushCache();
    expect(await store.getRecord('tasks', 'task', t2.id)).toBeUndefined();

    delTx.rollback();
    await flushCache();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
      'tsk_3',
    ]);
    expect((await store.getRecord<Task>('tasks', 'task', t2.id))?.data.id).toBe('tsk_2');
  });

  it('optimistically handles all batch mutations (priority, due_date, tag, move, archive, delete) with rollback and avoids parent/subtask double-counting', () => {
    const sub = makeTask({
      id: 'tsk_1_sub',
      ref: 'T-03',
      parent_id: 'tsk_1',
      due_date: TODAY,
      priority: 'none',
    });
    const t1 = makeTask({
      id: 'tsk_1',
      ref: 'T-01',
      priority: 'none',
      due_date: TODAY,
      tags: ['a'],
      subtasks: [sub],
    });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02', priority: 'low', tags: ['a', 'b'] });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);
    queryClient.setQueryData(boardKey, [t1, t2]);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 2, today_count: 2 }));

    const prioTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'priority',
      task_ids: ['tsk_1', 'tsk_2'],
      priority: 'high',
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.priority)).toEqual([
      'high',
      'high',
    ]);
    prioTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.priority)).toEqual([
      'none',
      'low',
    ]);

    const dueTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'due_date',
      task_ids: ['tsk_1', 'tsk_2'],
      due_date: '2026-12-29',
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.due_date)).toEqual([
      '2026-12-29',
      '2026-12-29',
    ]);
    dueTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.due_date)).toEqual([
      TODAY,
      undefined,
    ]);

    const tagTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'tag',
      task_ids: ['tsk_1', 'tsk_2'],
      add_tags: ['urgent'],
      remove_tags: ['a'],
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.tags)).toEqual([
      ['urgent'],
      ['b', 'urgent'],
    ]);
    tagTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.tags)).toEqual([
      ['a'],
      ['a', 'b'],
    ]);

    const moveTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'move',
      task_ids: ['tsk_1', 'tsk_2'],
      column_id: columns.doing.id,
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.column_id)).toEqual([
      columns.doing.id,
      columns.doing.id,
    ]);
    moveTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.column_id)).toEqual([
      columns.inbox.id,
      columns.inbox.id,
    ]);

    const archTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'archive',
      task_ids: ['tsk_1', 'tsk_2'],
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)).toEqual([]);
    archTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);

    // Bulk delete selecting both parent and its embedded subtask must not double-count counts delta (L5).
    const bulkDelTx = applyOptimisticTaskBulk(queryClient, USER_ID, TZ, {
      action: 'delete',
      task_ids: ['tsk_1', 'tsk_1_sub', 'tsk_2'],
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)).toEqual([]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(0);
    bulkDelTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(2);
  });

  it('keeps concurrent disjoint and overlapping mutations safe when an older mutation fails', async () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', due_date: TODAY, priority: 'none' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02', due_date: TODAY, priority: 'none' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);
    queryClient.setQueryData(boardKey, [t1, t2]);
    queryClient.setQueryData(countsKey, makeCounts({ due_today_count: 2, today_count: 2 }));

    // 1. Disjoint: M1 archives t1, M2 toggles t2 done. M1 fails -> t1 restored, t2 stays done!
    const m1 = applyOptimisticTaskArchive(queryClient, USER_ID, TZ, t1);
    const m2 = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, { task: t2, done: true });

    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual(['tsk_2']);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(0);

    m1.rollback();

    const afterM1Fail = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(afterM1Fail.map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
    expect(afterM1Fail.find((t) => t.id === 'tsk_2')?.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<TaskCounts>(countsKey)?.today_count).toBe(1);
    m2.commit(
      makeTask({ ...t2, column_id: columns.done.id, completed_at: '2026-12-24T12:00:00Z' }),
    );

    // 2. Overlapping same item: M3 sets t1 priority=medium, M4 sets t1 priority=high.
    // M3 fails AFTER M4 started -> M3 must NOT roll back t1 to priority='none'!
    const m3 = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, 'tsk_1', { priority: 'medium' });
    const m4 = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, 'tsk_1', { priority: 'high' });
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.find((t) => t.id === 'tsk_1')?.priority,
    ).toBe('high');

    m3.rollback();
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.find((t) => t.id === 'tsk_1')?.priority,
    ).toBe('high');

    m4.commit(makeTask({ ...t1, priority: 'high', etag: 'W/"3"' }));
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.find((t) => t.id === 'tsk_1')?.priority,
    ).toBe('high');
  });

  it('optimistically moves tasks across columns and archives all done in a column with rollback', () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', column_id: columns.inbox.id });
    const t2 = makeTask({
      id: 'tsk_2',
      ref: 'T-02',
      column_id: columns.done.id,
      completed_at: '2026-12-24T10:00:00Z',
    });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    queryClient.setQueryData(boardKey, [t1, t2]);

    const moveTx = applyOptimisticTaskMove(queryClient, USER_ID, TZ, {
      task: t1,
      column_id: columns.doing.id,
    });
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.find((t) => t.id === 'tsk_1')?.column_id,
    ).toBe(columns.doing.id);
    moveTx.rollback();
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.find((t) => t.id === 'tsk_1')?.column_id,
    ).toBe(columns.inbox.id);

    const archDoneTx = applyOptimisticArchiveColumnDone(queryClient, USER_ID, TZ, columns.done.id);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual(['tsk_1']);
    archDoneTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);
  });

  it('preserves archived paged list snapshot during non-destructive delete rollback', () => {
    const archivedTask = makeTask({
      id: 'tsk_arch',
      ref: 'T-55',
      archived_at: '2026-12-20T00:00:00Z',
    });
    const archivePagedKey = taskPagedListKey(USER_ID, 'archive', TZ, 50);
    const initial: InfiniteData<TasksPageResult> = {
      pages: [{ items: [archivedTask], has_more: false, next_cursor: null }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(archivePagedKey, initial);

    const tx = applyOptimisticTaskDelete(queryClient, USER_ID, TZ, archivedTask);
    expect(
      queryClient.getQueryData<InfiniteData<TasksPageResult>>(archivePagedKey)?.pages[0]?.items,
    ).toEqual([]);

    tx.rollback();
    expect(
      queryClient
        .getQueryData<InfiniteData<TasksPageResult>>(archivePagedKey)
        ?.pages[0]?.items?.map((t) => t.id),
    ).toEqual(['tsk_arch']);
  });

  it('restores the true server-confirmed baseline and restarts invalidation when two overlapping mutations both fail (H2, M1)', async () => {
    const task = makeTask({ id: 'tsk_1', ref: 'T-01', priority: 'none', title: 'Server baseline' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    queryClient.setQueryData(boardKey, [task]);
    await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: task.id,
      tier: 'core_metadata',
      data: task,
    });
    await flushCache();

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const m1 = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, 'tsk_1', { priority: 'medium' });
    const m2 = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, 'tsk_1', { priority: 'high' });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.priority).toBe('high');

    // First fails (skipped because m2 is newer) -> no premature invalidation yet.
    m1.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.priority).toBe('high');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Second also fails -> must restore true pre-m1 server baseline ('none'), NOT m1's 'medium', and invalidate!
    m2.rollback();
    await flushCache();

    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.priority).toBe('none');
    expect((await store.getRecord<Task>('tasks', 'task', 'tsk_1'))?.data.priority).toBe('none');
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it('preserves newer subtask edits when an older parent toggle fails and updates standalone subtask calendar chips (M4, L4)', () => {
    const sub = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_1',
      title: 'Original subtask',
      due_date: TODAY,
    });
    const parent = makeTask({
      id: 'tsk_1',
      ref: 'T-01',
      title: 'Parent',
      subtasks: [sub],
    });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const calKey = ['tasks', USER_ID, 'calendar', '2026-12-20', '2026-12-27', TZ] as const;
    queryClient.setQueryData(boardKey, [parent]);
    // Standalone subtask chip shown on Calendar.
    queryClient.setQueryData(calKey, [sub]);

    // Toggle parent done -> both embedded subtask and standalone calendar chip mark done immediately (L4).
    const toggleTx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, {
      task: parent,
      done: true,
    });
    expect(
      queryClient.getQueryData<Task[]>(boardKey)?.[0]?.subtasks?.[0]?.completed_at,
    ).toBeTruthy();
    expect(queryClient.getQueryData<Task[]>(calKey)?.[0]?.completed_at).toBeTruthy();

    // While parent toggle is in flight, a newer edit updates the subtask's title and priority.
    const subPatchTx = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, sub.id, {
      title: 'Edited subtask',
      priority: 'high',
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.subtasks?.[0]).toMatchObject({
      title: 'Edited subtask',
      priority: 'high',
    });

    // Parent toggle fails -> parent rolls back, but subtask MUST keep its newer edit (M4)!
    toggleTx.rollback();
    const afterParentFail = queryClient.getQueryData<Task[]>(boardKey)?.[0];
    expect(afterParentFail).toBeDefined();
    expect(afterParentFail!.completed_at).toBeUndefined();
    expect(afterParentFail!.column_id).toBe(columns.inbox.id);
    expect(afterParentFail!.subtasks?.[0]).toMatchObject({
      title: 'Edited subtask',
      priority: 'high',
    });
    expect(queryClient.getQueryData<Task[]>(calKey)?.[0]).toMatchObject({
      title: 'Edited subtask',
      priority: 'high',
    });

    subPatchTx.commit(
      makeTask({ ...sub, title: 'Edited subtask', priority: 'high', etag: 'W/"2"' }),
    );
  });

  it('clears return_date immediately when checking off a returned recurring task (M5)', () => {
    const recurring = makeTask({
      id: 'tsk_rec',
      ref: 'T-09',
      has_recurrence: true,
      completed_at: '2026-12-20T09:00:00Z',
      return_date: TODAY,
      due_date: TODAY,
    });
    expect(isTaskEffectivelyDone(recurring, TODAY)).toBe(false);

    const boardKey = taskListKey(USER_ID, 'board', TZ);
    queryClient.setQueryData(boardKey, [recurring]);

    const tx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, { task: recurring, done: true });
    const optimistic = queryClient.getQueryData<Task[]>(boardKey)?.[0];
    expect(optimistic).toBeDefined();
    expect(optimistic!.return_date).toBeUndefined();
    expect(isTaskEffectivelyDone(optimistic!, TODAY)).toBe(true);

    tx.rollback();
    const rolled = queryClient.getQueryData<Task[]>(boardKey)?.[0];
    expect(rolled).toBeDefined();
    expect(rolled!.return_date).toBe(TODAY);
    expect(isTaskEffectivelyDone(rolled!, TODAY)).toBe(false);
  });

  it('removes a task from board/list when patched with a future start_date and restores it on rollback (L5)', () => {
    const task = makeTask({ id: 'tsk_start', ref: 'T-11', title: 'Start later' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const listKey = taskListKey(USER_ID, 'list', TZ);
    queryClient.setQueryData(boardKey, [task]);
    queryClient.setQueryData(listKey, [task]);

    const tx = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, task.id, {
      start_date: '2026-12-28',
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)).toEqual([]);
    expect(queryClient.getQueryData<Task[]>(listKey)).toEqual([]);

    tx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual(['tsk_start']);
    expect(queryClient.getQueryData<Task[]>(listKey)?.map((t) => t.id)).toEqual(['tsk_start']);
  });

  it('excludes unsaved optimistic task IDs from drop neighbor resolution (H4)', () => {
    const items = [
      { id: 'tsk_real_1' },
      { id: 'optimistic-task-123' },
      { id: 'tsk_real_2' },
      { id: 'optimistic-task-456' },
    ];
    // Dropping before an optimistic task resolves to the next persisted task.
    expect(resolveMoveNeighbor(items, 'optimistic-task-123', 'tsk_dragged')).toEqual({
      before_id: 'tsk_real_2',
    });
    // Dropping at the end skips trailing optimistic tasks and uses the last persisted task.
    expect(resolveMoveNeighbor(items, null, 'tsk_dragged')).toEqual({
      after_id: 'tsk_real_2',
    });
    // Dropping before a trailing optimistic task falls back to after the last persisted task.
    expect(resolveMoveNeighbor(items, 'optimistic-task-456', 'tsk_dragged')).toEqual({
      after_id: 'tsk_real_2',
    });
  });

  it('optimistically removes a completed non-recurring task from Upcoming and decrements upcoming_count', () => {
    const future = makeTask({
      id: 'tsk_future',
      ref: 'T-12',
      title: 'Start next week',
      start_date: '2026-12-28',
    });
    const upcomingKey = taskListKey(USER_ID, 'upcoming', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);
    queryClient.setQueryData(upcomingKey, [future]);
    queryClient.setQueryData(countsKey, makeCounts({ upcoming_count: 1 }));

    const tx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, { task: future, done: true });

    expect(queryClient.getQueryData<Task[]>(upcomingKey)).toEqual([]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({ upcoming_count: 0 });

    tx.rollback();
    expect(queryClient.getQueryData<Task[]>(upcomingKey)?.map((t) => t.id)).toEqual(['tsk_future']);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({ upcoming_count: 1 });
  });

  it('moves active recurring tasks to Done optimistically and keeps recurring Upcoming tasks visible until server return_date arrives', () => {
    const activeRecurring = makeTask({
      id: 'tsk_rec_board',
      ref: 'T-13',
      title: 'Weekly standup prep',
      has_recurrence: true,
      due_date: TODAY,
    });
    const upcomingRecurring = makeTask({
      id: 'tsk_rec_upcoming',
      ref: 'T-14',
      title: 'Monthly review',
      has_recurrence: true,
      start_date: '2026-12-28',
      due_date: '2027-01-02',
    });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    const upcomingKey = taskListKey(USER_ID, 'upcoming', TZ);
    const countsKey = taskCountsKey(USER_ID, TZ);
    queryClient.setQueryData(boardKey, [activeRecurring]);
    queryClient.setQueryData(upcomingKey, [upcomingRecurring]);
    queryClient.setQueryData(
      countsKey,
      makeCounts({ due_today_count: 1, today_count: 1, upcoming_count: 1 }),
    );

    const boardTx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, {
      task: activeRecurring,
      done: true,
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.column_id).toBe(columns.done.id);
    boardTx.rollback();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.column_id).toBe(columns.inbox.id);

    const upcomingTx = applyOptimisticTaskToggle(queryClient, USER_ID, TZ, {
      task: upcomingRecurring,
      done: true,
    });
    expect(queryClient.getQueryData<Task[]>(upcomingKey)?.map((t) => t.id)).toEqual([
      'tsk_rec_upcoming',
    ]);
    expect(queryClient.getQueryData<TaskCounts>(countsKey)).toMatchObject({ upcoming_count: 1 });

    // Server commits with the next occurrence's return_date -> stays in Upcoming.
    upcomingTx.commit({
      ...upcomingRecurring,
      column_id: columns.done.id,
      completed_at: '2026-12-24T12:00:00Z',
      return_date: '2027-01-28',
    });
    expect(queryClient.getQueryData<Task[]>(upcomingKey)?.[0]?.return_date).toBe('2027-01-28');
  });

  it('skips IndexedDB record writes and deletes on follower tabs while updating QueryClient optimistically', async () => {
    bound.setRole('follower');
    const task = makeTask({ id: 'tsk_follower', ref: 'T-77', title: 'Initial title' });
    const boardKey = taskListKey(USER_ID, 'board', TZ);
    queryClient.setQueryData(boardKey, [task]);
    await store.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: task.id,
      tier: 'core_metadata',
      data: task,
    });
    await flushCache();

    const patchTx = applyOptimisticTaskPatch(queryClient, USER_ID, TZ, task.id, {
      title: 'Follower edited',
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]?.title).toBe('Follower edited');
    await flushCache();
    expect((await store.getRecord<Task>('tasks', 'task', task.id))?.data.title).toBe(
      'Initial title',
    );
    patchTx.commit(makeTask({ ...task, title: 'Follower edited' }));

    const delTx = applyOptimisticTaskDelete(queryClient, USER_ID, TZ, task);
    expect(queryClient.getQueryData<Task[]>(boardKey)).toEqual([]);
    await flushCache();
    expect(await store.getRecord<Task>('tasks', 'task', task.id)).toBeDefined();
    delTx.rollback();
  });
});
