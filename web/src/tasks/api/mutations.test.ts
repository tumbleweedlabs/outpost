import {
  MutationObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type InfiniteData,
} from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../api/client';
import type { SelectionController } from '../../components/selection';
import * as toastModule from '../../components/ui/toast';
import { taskColumnsKey, taskDetailKey, taskListKey, taskPagedListKey } from './cache';
import {
  createArchiveTaskMutationOptions,
  createBulkTasksMutationOptions,
  createCreateTaskMutationOptions,
  createDeleteTaskMutationOptions,
  createEmptyTaskTrashMutationOptions,
  createPermanentDeleteTaskMutationOptions,
  createSnoozeTaskMutationOptions,
  createToggleTaskDoneMutationOptions,
  undoRestoreTask,
  undoUnarchiveTask,
} from './mutations';
import { isOptimisticTaskID } from './optimistic';
import { taskDetailQuery } from './queries';
import type { Task, TaskColumn, TasksPageResult } from './types';
import { useTasksMutations } from '../use-tasks-mutations';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_001',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Updated title before Backspace',
    description: '',
    position: 'a0',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    tags: [],
    links: [],
    waiting_on: [],
    etag: 'W/"1"',
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
    ...overrides,
  };
}

describe('undoRestoreTask and undoUnarchiveTask', () => {
  it('writes the restored parent ETag, clears stale embedded subtasks, and drops inactive cached subtask details', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const staleSubtask = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_001',
      title: 'Child',
      etag: 'W/"2"',
      deleted_at: '2026-12-14T01:00:00Z',
    });
    const staleParent = makeTask({
      etag: 'W/"2"',
      deleted_at: '2026-12-14T01:00:00Z',
      subtasks: [staleSubtask],
    });
    const otherTask = makeTask({ id: 'tsk_other', ref: 'T-99', etag: 'W/"5"' });

    const byRefKey = taskDetailQuery(userID, 'T-01', 'UTC').queryKey;
    const byIDKey = taskDetailQuery(userID, 'tsk_001', 'UTC').queryKey;
    const subKey = taskDetailQuery(userID, 'T-02', 'UTC').queryKey;
    const otherKey = taskDetailQuery(userID, 'T-99', 'UTC').queryKey;

    queryClient.setQueryData(byRefKey, staleParent);
    queryClient.setQueryData(byIDKey, staleParent);
    queryClient.setQueryData(subKey, staleSubtask);
    queryClient.setQueryData(otherKey, otherTask);

    const restored = makeTask({
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    const requestFn = vi.fn().mockResolvedValue(restored);

    await undoRestoreTask(queryClient, userID, 'tsk_001', { skipIfMatch: true }, requestFn);

    expect(requestFn).toHaveBeenCalledWith('tsk_001', { skipIfMatch: true });
    expect(queryClient.getQueryData<Task>(byRefKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    expect(queryClient.getQueryData<Task>(byIDKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    // Inactive subtask detail entry was removed so reopening it fetches the bumped ETag.
    expect(queryClient.getQueryData<Task>(subKey)).toBeUndefined();
    expect(queryClient.getQueryData<Task>(otherKey)).toEqual(otherTask);
  });

  it('updates parent detail on unarchive without detaching an actively observed subtask detail query', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const staleSubtask = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_001',
      etag: 'W/"2"',
      archived_at: '2026-12-14T01:00:00Z',
    });
    const staleParent = makeTask({
      etag: 'W/"2"',
      archived_at: '2026-12-14T01:00:00Z',
      subtasks: [staleSubtask],
    });
    const unarchivedParent = makeTask({
      etag: 'W/"4"',
      archived_at: undefined,
      subtasks: undefined,
    });

    const parentKey = taskDetailQuery(userID, 'T-01', 'UTC').queryKey;
    const subKey = taskDetailQuery(userID, 'T-02', 'UTC').queryKey;
    queryClient.setQueryData(parentKey, staleParent);
    queryClient.setQueryData(subKey, staleSubtask);

    const observer = new QueryObserver<Task>(queryClient, {
      queryKey: subKey,
      queryFn: () => Promise.resolve(staleSubtask),
      staleTime: Infinity,
    });
    const unsub = observer.subscribe(() => {});
    try {
      const requestFn = vi.fn().mockResolvedValue(unarchivedParent);
      await undoUnarchiveTask(queryClient, userID, 'tsk_001', { skipIfMatch: true }, requestFn);

      expect(queryClient.getQueryData<Task>(parentKey)).toMatchObject({
        etag: 'W/"4"',
        archived_at: undefined,
        subtasks: undefined,
      });
      // Active subtask detail query stays in cache so the caller's invalidateQueries can refetch it.
      expect(queryClient.getQueryCache().find({ queryKey: subKey })).toBeDefined();
    } finally {
      unsub();
    }
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function serverErrorResponse(status = 500, detail = 'server unavailable') {
  return {
    data: undefined,
    error: { code: 'internal_error', detail },
    response: new Response(null, { status }),
  };
}

function okResponse<T>(data: T) {
  return {
    data,
    error: undefined,
    response: new Response(null, { status: 200 }),
  };
}

describe('Tasks MutationObserver optimistic updates, rollback, and server-confirmed deletes', () => {
  const userID = 'usr_mut_1';
  const tz = 'UTC';
  const cols: TaskColumn[] = [
    {
      id: 'col_inbox',
      name: 'Inbox',
      role: 'inbox',
      position: 'a0',
      task_count: 0,
      etag: 'W/"1"',
      created_at: '2026-12-24T00:00:00Z',
      updated_at: '2026-12-24T00:00:00Z',
    },
    {
      id: 'col_done',
      name: 'Done',
      role: 'done',
      position: 'a1',
      task_count: 0,
      etag: 'W/"1"',
      created_at: '2026-12-24T00:00:00Z',
      updated_at: '2026-12-24T00:00:00Z',
    },
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies immediate optimistic toggle, snooze, archive, trash, quick-create, and bulk edits before API responds, and rolls back on failure', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(taskColumnsKey(userID, tz), cols);
    const boardKey = taskListKey(userID, 'board', tz);
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', title: 'One', due_date: '2026-12-24' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02', title: 'Two', priority: 'low' });
    queryClient.setQueryData(boardKey, [t1, t2]);
    queryClient.setQueryData(taskDetailKey(userID, t1.ref), t1);

    // 1. Toggle done: optimistic before resolve, rolled back on server 500.
    const dToggle = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dToggle.promise as never);
    const toggleObs = new MutationObserver(
      queryClient,
      createToggleTaskDoneMutationOptions(queryClient, userID, tz),
    );
    const togglePromise = toggleObs.mutate({ task: t1, done: true }).catch((e) => e);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.completed_at).toBeTruthy();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.column_id).toBe('col_done');
    dToggle.resolve(serverErrorResponse(500, 'toggle failed'));
    const toggleErr = await togglePromise;
    expect(toggleErr).toBeInstanceOf(Error);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.completed_at).toBeUndefined();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.column_id).toBe('col_inbox');

    // 2. Snooze: optimistic before resolve, rolled back on server 500.
    const dSnooze = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dSnooze.promise as never);
    const snoozeObs = new MutationObserver(
      queryClient,
      createSnoozeTaskMutationOptions(queryClient, userID, tz),
    );
    const snoozePromise = snoozeObs.mutate({ task: t1, due_date: '2026-12-30' }).catch((e) => e);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.due_date).toBe('2026-12-30');
    dSnooze.resolve(serverErrorResponse(500, 'snooze failed'));
    await snoozePromise;
    expect(queryClient.getQueryData<Task[]>(boardKey)?.[0]!.due_date).toBe('2026-12-24');

    // 3. Archive: optimistic removal before resolve, rolled back on server 500.
    const dArch = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dArch.promise as never);
    const archObs = new MutationObserver(
      queryClient,
      createArchiveTaskMutationOptions(queryClient, userID, tz),
    );
    const archPromise = archObs.mutate({ task: t1 }).catch((e) => e);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual(['tsk_2']);
    dArch.resolve(serverErrorResponse(500, 'archive failed'));
    await archPromise;
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);

    // 4. Move to Trash: optimistic removal before resolve, rolled back on server 500.
    const dDel = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'DELETE').mockImplementationOnce(() => dDel.promise as never);
    const delObs = new MutationObserver(
      queryClient,
      createDeleteTaskMutationOptions(queryClient, userID, tz),
    );
    const delPromise = delObs.mutate({ task: t2 }).catch((e) => e);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual(['tsk_1']);
    dDel.resolve(serverErrorResponse(500, 'trash failed'));
    await delPromise;
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);

    // 5. Quick-create: optimistic card before resolve, rolled back on server 500.
    const dCreate = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dCreate.promise as never);
    const createObs = new MutationObserver(
      queryClient,
      createCreateTaskMutationOptions(queryClient, userID, tz),
    );
    const createPromise = createObs
      .mutate({ title: 'Instant card', column_id: 'col_inbox' })
      .catch((e) => e);
    const duringCreate = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(duringCreate).toHaveLength(3);
    expect(isOptimisticTaskID(duringCreate[2]!.id)).toBe(true);
    expect(duringCreate[2]!.title).toBe('Instant card');
    dCreate.resolve(serverErrorResponse(500, 'create failed'));
    await createPromise;
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
    ]);

    // 6. Bulk priority update: optimistic before resolve, rolled back on server 500.
    const dBulk = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dBulk.promise as never);
    const bulkObs = new MutationObserver(
      queryClient,
      createBulkTasksMutationOptions(queryClient, userID, tz),
    );
    const bulkPromise = bulkObs
      .mutate({ action: 'priority', task_ids: ['tsk_1', 'tsk_2'], priority: 'high' })
      .catch((e) => e);
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.priority)).toEqual([
      'high',
      'high',
    ]);
    dBulk.resolve(serverErrorResponse(500, 'bulk failed'));
    await bulkPromise;
    expect(queryClient.getQueryData<Task[]>(boardKey)?.map((t) => t.priority)).toEqual([
      'none',
      'low',
    ]);
  });

  it('keeps Delete permanently and Empty Trash strictly server-confirmed (no optimistic removal before 2xx)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const trashed = makeTask({ id: 'tsk_trash', ref: 'T-88', deleted_at: '2026-12-20T00:00:00Z' });
    const trashKey = taskPagedListKey(userID, 'trash', tz, 50);
    const initialTrash: InfiniteData<TasksPageResult> = {
      pages: [{ items: [trashed], has_more: false, next_cursor: null }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(trashKey, initialTrash);

    const dPerm = createDeferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockImplementationOnce(() => dPerm.promise as never);
    const permObs = new MutationObserver(
      queryClient,
      createPermanentDeleteTaskMutationOptions(queryClient, userID),
    );
    const permPromise = permObs.mutate({ task: trashed });

    // While permanent delete is in flight, Trash cache MUST remain untouched!
    expect(
      queryClient
        .getQueryData<InfiniteData<TasksPageResult>>(trashKey)
        ?.pages[0]?.items?.map((t) => t.id),
    ).toEqual(['tsk_trash']);
    dPerm.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await permPromise;

    // Empty Trash: while in flight, Trash cache MUST remain untouched!
    const dEmpty = createDeferred<ReturnType<typeof okResponse<{ deleted_count: number }>>>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => dEmpty.promise as never);
    const emptyObs = new MutationObserver(
      queryClient,
      createEmptyTaskTrashMutationOptions(queryClient, userID),
    );
    const emptyPromise = emptyObs.mutate();

    expect(
      queryClient
        .getQueryData<InfiniteData<TasksPageResult>>(trashKey)
        ?.pages[0]?.items?.map((t) => t.id),
    ).toEqual(['tsk_trash']);
    dEmpty.resolve(okResponse({ deleted_count: 1 }));
    await emptyPromise;
  });

  it('chains per-task ETags across rapid check then uncheck so uncheck never 412s (H3)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(taskColumnsKey(userID, tz), cols);
    const boardKey = taskListKey(userID, 'board', tz);
    const t1 = makeTask({ id: 'tsk_chain', ref: 'T-10', etag: 'W/"1"' });
    queryClient.setQueryData(boardKey, [t1]);

    const seenHeaders: Array<{ path: string; ifMatch?: string }> = [];
    const dComplete =
      createDeferred<ReturnType<typeof okResponse<Task & { cascaded_subtask_ids?: string[] }>>>();
    const dUncomplete = createDeferred<ReturnType<typeof okResponse<Task>>>();

    vi.spyOn(apiClient, 'POST').mockImplementation(((
      path: string,
      init: { params?: { header?: { 'If-Match'?: string } } },
    ) => {
      seenHeaders.push({ path, ifMatch: init.params?.header?.['If-Match'] });
      if (path === '/api/v1/tasks/{id}/complete') return dComplete.promise;
      if (path === '/api/v1/tasks/{id}/uncomplete') return dUncomplete.promise;
      throw new Error(`unexpected path ${path}`);
    }) as never);

    const obs1 = new MutationObserver(
      queryClient,
      createToggleTaskDoneMutationOptions(queryClient, userID, tz),
    );
    const obs2 = new MutationObserver(
      queryClient,
      createToggleTaskDoneMutationOptions(queryClient, userID, tz),
    );

    // Rapid check then uncheck while first request is still in flight.
    const p1 = obs1.mutate({ task: t1, done: true });
    const optimisticDone = queryClient.getQueryData<Task[]>(boardKey)![0]!;
    expect(optimisticDone.completed_at).toBeTruthy();

    const p2 = obs2.mutate({ task: optimisticDone, done: false });
    expect(queryClient.getQueryData<Task[]>(boardKey)![0]!.completed_at).toBeUndefined();

    // Only /complete should have hit the wire so far (chained per task ID).
    await vi.waitFor(() =>
      expect(seenHeaders).toEqual([{ path: '/api/v1/tasks/{id}/complete', ifMatch: 'W/"1"' }]),
    );

    // Resolve /complete with bumped ETag W/"2".
    dComplete.resolve(
      okResponse({
        ...t1,
        column_id: 'col_done',
        completed_at: '2026-12-24T12:00:00Z',
        etag: 'W/"2"',
      }),
    );
    await p1;

    // Wait for /uncomplete to run with the chained ETag W/"2" (NOT stale W/"1")!
    await vi.waitFor(() =>
      expect(seenHeaders).toEqual([
        { path: '/api/v1/tasks/{id}/complete', ifMatch: 'W/"1"' },
        { path: '/api/v1/tasks/{id}/uncomplete', ifMatch: 'W/"2"' },
      ]),
    );

    dUncomplete.resolve(
      okResponse({
        ...t1,
        column_id: 'col_inbox',
        completed_at: undefined,
        etag: 'W/"3"',
      }),
    );
    await p2;

    const finalTask = queryClient.getQueryData<Task[]>(boardKey)![0]!;
    expect(finalTask.completed_at).toBeUndefined();
    expect(finalTask.etag).toBe('W/"3"');
  });

  it('emits error toasts (including Retry on quick-add) even when Tasks actions overlap (H1, M2, M6, M7)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(taskColumnsKey(userID, tz), cols);
    const boardKey = taskListKey(userID, 'board', tz);
    const t1 = makeTask({ id: 'tsk_a', ref: 'T-01', title: 'Alpha' });
    const t2 = makeTask({ id: 'tsk_b', ref: 'T-02', title: 'Beta' });
    queryClient.setQueryData(boardKey, [t1, t2]);

    const toastSpy = vi.spyOn(toastModule, 'showToast').mockReturnValue('toast-1');
    const selection: SelectionController<Task> = {
      selectedIds: new Set<string>(),
      selectedItems: [],
      selectedMeta: new Map<string, undefined>(),
      count: 0,
      anchor: undefined,
      touchMode: false,
      bulkActive: false,
      hasSelection: false,
      isSelected: () => false,
      select: vi.fn(),
      setSingle: vi.fn(),
      deselect: vi.fn(),
      selectAll: vi.fn(),
      clear: vi.fn(),
      enterTouchMode: vi.fn(),
      exitTouchMode: vi.fn(),
      getItemProps: () => ({
        'data-selection-item': '',
        onMouseDown: () => {},
        onClick: () => {},
        onClickCapture: () => {},
        onDoubleClick: () => {},
      }),
    };

    let actions!: ReturnType<typeof useTasksMutations>;
    function Harness() {
      actions = useTasksMutations({
        userID,
        timezone: tz,
        today: '2026-12-24',
        timeFormat: '12h',
        columns: cols,
        tasks: [t1, t2],
        selection,
        onColumnDeleted: () => {},
      });
      return null;
    }
    renderToStaticMarkup(
      createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)),
    );

    // 1. Overlapping quick-adds: A fails, B succeeds -> A rolls back AND emits error toast with Retry!
    const dCreateA = createDeferred<ReturnType<typeof serverErrorResponse>>();
    const dCreateB = createDeferred<ReturnType<typeof okResponse<Task>>>();
    const dRetryA = createDeferred<ReturnType<typeof okResponse<Task>>>();
    vi.spyOn(apiClient, 'POST')
      .mockImplementationOnce(() => dCreateA.promise as never)
      .mockImplementationOnce(() => dCreateB.promise as never)
      .mockImplementationOnce(() => dRetryA.promise as never);

    await actions.handleQuickAdd('col_inbox', {
      title: 'Task A',
      tags: [],
      contacts: [],
      links: [],
      waitingOn: [],
      raw: 'Task A',
      resolvedLinks: [],
    });
    await actions.handleQuickAdd('col_inbox', {
      title: 'Task B',
      tags: [],
      contacts: [],
      links: [],
      waitingOn: [],
      raw: 'Task B',
      resolvedLinks: [],
    });
    expect(queryClient.getQueryData<Task[]>(boardKey)).toHaveLength(4);

    // Fail A, succeed B.
    dCreateA.resolve(serverErrorResponse(500, 'disk full'));
    dCreateB.resolve(okResponse(makeTask({ id: 'tsk_srv_b', ref: 'T-20', title: 'Task B' })));

    await vi.waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Could not add "Task A"',
          detail: 'disk full',
          tone: 'error',
          action: expect.objectContaining({ label: 'Retry' }),
        }),
      ),
    );
    const boardAfterOverlap = queryClient.getQueryData<Task[]>(boardKey)!;
    expect(boardAfterOverlap.some((t) => t.title === 'Task A')).toBe(false);
    expect(boardAfterOverlap.some((t) => t.id === 'tsk_srv_b' && t.title === 'Task B')).toBe(true);

    // Clicking Retry re-submits Task A and succeeds!
    const retryToastCall = toastSpy.mock.calls.find(
      (c) => c[0].message === 'Could not add "Task A"',
    );
    retryToastCall![0].action!.run();
    expect(queryClient.getQueryData<Task[]>(boardKey)?.some((t) => t.title === 'Task A')).toBe(
      true,
    );
    dRetryA.resolve(okResponse(makeTask({ id: 'tsk_srv_a', ref: 'T-21', title: 'Task A' })));
    await vi.waitFor(() =>
      expect(queryClient.getQueryData<Task[]>(boardKey)?.some((t) => t.id === 'tsk_srv_a')).toBe(
        true,
      ),
    );

    // 2. Overlapping toggles: toggle t1 fails AND toggle t2 fails -> BOTH emit error toasts (H1, M6)!
    toastSpy.mockClear();
    const dTog1 = createDeferred<ReturnType<typeof serverErrorResponse>>();
    const dTog2 = createDeferred<ReturnType<typeof serverErrorResponse>>();
    vi.spyOn(apiClient, 'POST')
      .mockImplementationOnce(() => dTog1.promise as never)
      .mockImplementationOnce(() => dTog2.promise as never);

    actions.handleToggleDone(t1, true);
    actions.handleToggleDone(t2, true);

    dTog1.resolve(serverErrorResponse(500, 'err1'));
    dTog2.resolve(serverErrorResponse(500, 'err2'));

    await vi.waitFor(() => {
      const errorToasts = toastSpy.mock.calls.filter((c) => c[0].tone === 'error');
      expect(errorToasts).toHaveLength(2);
      expect(errorToasts.map((c) => c[0].detail).sort()).toEqual(['err1', 'err2']);
    });
  });
});
