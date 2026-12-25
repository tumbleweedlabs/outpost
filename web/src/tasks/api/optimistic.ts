import type { QueryClient } from '@tanstack/react-query';
import { idempotencyKey, type InvalidateTaskSurfacesOptions } from './cache';
import { todayDateString } from './counts';
import {
  applyCountsDelta,
  beginTaskOptimisticSession,
  captureItemsState,
  deleteTaskRecordsFromIDB,
  diffCounts,
  findColumnByID,
  findColumnByRole,
  getAllTaskListQueryEntries,
  getCachedColumns,
  isOptimisticTaskID,
  mergeTaskSubtasks,
  negateCounts,
  OPTIMISTIC_TASK_ID_PREFIX,
  recordBaselineAndCountsDelta,
  rollbackCapturedItems,
  singleTaskCountsContribution,
  syncTaskRecordsToIDB,
  taskTreeCountsContribution,
  updateCommittedBaseline,
  updateTaskAcrossQueries,
  zeroCounts,
  type TaskOptimisticTransaction,
} from './optimistic-core';
import { applyOptimisticTaskToggle } from './toggle-mutation';
import type {
  BulkTasksInput,
  BulkTasksResult,
  CompleteTaskResult,
  CreateTaskInput,
  Task,
  TaskColumn,
  TaskPatch,
} from './types';

export {
  applyOptimisticTaskToggle,
  isOptimisticTaskID,
  OPTIMISTIC_TASK_ID_PREFIX,
  type TaskOptimisticTransaction,
};

export interface TaskCreateOptimisticTransaction {
  readonly seq: number;
  readonly tempID: string;
  readonly optimisticTask: Task;
  commit: (created: Task, invalidateOpts?: InvalidateTaskSurfacesOptions) => void;
  rollback: (invalidateOpts?: InvalidateTaskSurfacesOptions) => void;
}

export function applyOptimisticTaskCreate(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  input: CreateTaskInput,
): TaskCreateOptimisticTransaction {
  const today = todayDateString(timezone);
  const columns = getCachedColumns(queryClient, userID);
  const inboxCol = findColumnByRole(columns, 'inbox');
  const tempID = `${OPTIMISTIC_TASK_ID_PREFIX}${idempotencyKey()}`;
  const nowISO = new Date().toISOString();

  const session = beginTaskOptimisticSession(queryClient, userID, [tempID]);
  const captured = captureItemsState(queryClient, userID, [tempID]);

  const optimisticTask: Task = {
    id: tempID,
    task_number: 0,
    ref: '',
    column_id: input.column_id ?? inboxCol?.id ?? '',
    ...(input.parent_id ? { parent_id: input.parent_id } : {}),
    title: input.title.trim(),
    description: input.description ?? '',
    position: 'zzzzzz',
    priority: input.priority ?? 'none',
    ...(input.due_date ? { due_date: input.due_date } : {}),
    ...(input.due_time ? { due_time: input.due_time } : {}),
    ...(input.start_date ? { start_date: input.start_date } : {}),
    has_recurrence: Boolean(input.recurrence),
    version: 0,
    tags: input.tags ? [...input.tags] : [],
    links: [],
    waiting_on: [],
    etag: '',
    created_at: nowISO,
    updated_at: nowISO,
  };

  const delta = singleTaskCountsContribution(optimisticTask, today);
  captured.get(tempID)!.countsDelta = delta;
  recordBaselineAndCountsDelta(session.ledger, captured);

  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => item,
    { insertIfMissing: [optimisticTask] },
  );
  applyCountsDelta(queryClient, userID, delta);
  // Temp records are NOT written to IDB `records` store until server confirms a real ID (L3).

  return {
    seq: session.seq,
    tempID,
    optimisticTask,
    commit: (created, invalidateOpts) => {
      // Swap tempID -> created in every query cache, deduplicating if SSE/refetch already added created.id (L2).
      for (const [queryKey, items] of getAllTaskListQueryEntries(queryClient, userID)) {
        if (!Array.isArray(items)) continue;
        let changed = false;
        const alreadyHasReal = items.some((i) => i.id === created.id);
        const next: Task[] = [];
        for (const item of items) {
          if (item.id === tempID) {
            changed = true;
            if (!alreadyHasReal) next.push(created);
            continue;
          }
          if (item.id === created.id && alreadyHasReal) {
            changed = true;
            next.push(mergeTaskSubtasks(item, created));
            continue;
          }
          if (item.subtasks?.some((s) => s.id === tempID)) {
            changed = true;
            const subHasReal = item.subtasks.some((s) => s.id === created.id);
            const nextSubs = item.subtasks
              .filter((s) => !(s.id === tempID && subHasReal))
              .map((s) => (s.id === tempID || s.id === created.id ? created : s));
            next.push({ ...item, subtasks: nextSubs });
            continue;
          }
          next.push(item);
        }
        if (changed) queryClient.setQueryData<Task[]>(queryKey, next);
      }
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => {
          if (!prev) return prev;
          if (prev.id === tempID) return created;
          if (prev.subtasks?.some((s) => s.id === tempID)) {
            const subHasReal = prev.subtasks.some((s) => s.id === created.id);
            return {
              ...prev,
              subtasks: prev.subtasks
                .filter((s) => !(s.id === tempID && subHasReal))
                .map((s) => (s.id === tempID || s.id === created.id ? created : s)),
            };
          }
          return prev;
        },
      );
      syncTaskRecordsToIDB(userID, [created]);
      session.finish(
        invalidateOpts ?? {
          tags: true,
          followKind: input.follow?.kind,
        },
      );
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session, {
        removeInsertedIDs: [tempID],
      });
      session.finish(invalidateOpts ?? {});
    },
  };
}

function applyPatchFields(item: Task, patch: TaskPatch): Task {
  const next: Task = { ...item };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.priority !== undefined) next.priority = patch.priority;
  if (patch.due_date !== undefined) {
    next.due_date = patch.due_date || undefined;
    if (!patch.due_date) next.due_time = undefined;
  }
  if (patch.due_time !== undefined) {
    next.due_time = patch.due_time || undefined;
  }
  if (patch.start_date !== undefined) {
    next.start_date = patch.start_date || undefined;
  }
  if (patch.tags !== undefined) {
    next.tags = patch.tags ? [...patch.tags] : [];
  }
  if (patch.recurrence !== undefined) {
    next.has_recurrence = Boolean(patch.recurrence);
  }
  if (patch.reminder !== undefined) {
    next.reminder = patch.reminder ?? undefined;
  }
  return next;
}

export function applyOptimisticTaskPatch(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  taskID: string,
  patch: TaskPatch,
  fallbackTask?: Task,
): TaskOptimisticTransaction<Task> {
  const today = todayDateString(timezone);
  const session = beginTaskOptimisticSession(queryClient, userID, [taskID]);
  const fallback = fallbackTask ? new Map([[taskID, fallbackTask]]) : undefined;
  const captured = captureItemsState(queryClient, userID, [taskID], fallback);
  const before = captured.get(taskID)?.beforeTask;

  if (before) {
    const after = applyPatchFields(before, patch);
    const delta = diffCounts(
      singleTaskCountsContribution(after, today),
      singleTaskCountsContribution(before, today),
    );
    captured.get(taskID)!.countsDelta = delta;
    recordBaselineAndCountsDelta(session.ledger, captured);

    updateTaskAcrossQueries(
      queryClient,
      userID,
      today,
      (item) => (item.id === taskID ? applyPatchFields(item, patch) : item),
      { targetIDs: new Set([taskID]), insertIfMissing: [after] },
    );
    applyCountsDelta(queryClient, userID, delta);
    syncTaskRecordsToIDB(userID, [after]);
  } else {
    recordBaselineAndCountsDelta(session.ledger, captured);
  }

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      updateCommittedBaseline(session.ledger, updated, today);
      if (session.isLatest(taskID)) {
        updateTaskAcrossQueries(
          queryClient,
          userID,
          today,
          (item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item),
          { targetIDs: new Set([updated.id]), insertIfMissing: [updated] },
        );
        syncTaskRecordsToIDB(userID, [updated]);
      }
      session.finish(invalidateOpts);
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

function reorderTaskListOptimistically(
  tasks: readonly Task[],
  taskID: string,
  destColumn: TaskColumn | undefined,
  columnID: string | undefined,
  neighbor: { before_id?: string; after_id?: string },
): Task[] {
  const source = tasks.find((t) => t.id === taskID && !t.parent_id);
  if (!source) return [...tasks];
  const nextColID = columnID ?? destColumn?.id ?? source.column_id;
  const crossColumn = source.column_id !== nextColID;
  const movedIntoDone = crossColumn && destColumn?.role === 'done' && !source.completed_at;
  const movedOutOfDone = crossColumn && destColumn?.role !== 'done' && Boolean(source.completed_at);

  const updated: Task = {
    ...source,
    column_id: nextColID,
    ...(movedIntoDone
      ? {
          completed_at: new Date().toISOString(),
          previous_column_id: source.column_id,
          return_date: undefined,
        }
      : movedOutOfDone
        ? {
            completed_at: undefined,
            previous_column_id: undefined,
            return_date: undefined,
          }
        : {}),
  };

  const remaining = tasks.filter((t) => t.id !== taskID);
  if (neighbor.before_id) {
    const idx = remaining.findIndex((t) => t.id === neighbor.before_id);
    if (idx >= 0) return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
  }
  if (neighbor.after_id) {
    const idx = remaining.findIndex((t) => t.id === neighbor.after_id);
    if (idx >= 0) return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
  }
  if (crossColumn) {
    const firstInCol = remaining.findIndex((t) => !t.parent_id && t.column_id === nextColID);
    if (firstInCol >= 0) return [...remaining.slice(0, firstInCol), updated, ...remaining.slice(firstInCol)];
    return [updated, ...remaining];
  }
  return [...remaining, updated];
}

export function applyOptimisticTaskMove(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  params: {
    task: Task;
    column_id?: string;
    parent_id?: string;
    before_id?: string;
    after_id?: string;
  },
): TaskOptimisticTransaction<CompleteTaskResult> {
  const { task, column_id, parent_id, before_id, after_id } = params;
  const today = todayDateString(timezone);
  const columns = getCachedColumns(queryClient, userID);
  const destCol = findColumnByID(columns, column_id);

  const session = beginTaskOptimisticSession(queryClient, userID, [task.id]);
  const captured = captureItemsState(queryClient, userID, [task.id], new Map([[task.id, task]]));
  const before = captured.get(task.id)?.beforeTask ?? task;

  const isNesting = parent_id !== undefined && parent_id !== '';
  const isPromoting = parent_id === '' && Boolean(before.parent_id);

  if (!isNesting && !isPromoting && !before.parent_id) {
    const nextColID = column_id ?? before.column_id;
    const crossColumn = before.column_id !== nextColID;
    const movedIntoDone = crossColumn && destCol?.role === 'done' && !before.completed_at;
    const movedOutOfDone = crossColumn && destCol?.role !== 'done' && Boolean(before.completed_at);
    const updatedTask: Task = {
      ...before,
      column_id: nextColID,
      ...(movedIntoDone
        ? { completed_at: new Date().toISOString(), previous_column_id: before.column_id, return_date: undefined }
        : movedOutOfDone
          ? { completed_at: undefined, previous_column_id: undefined, return_date: undefined }
          : {}),
    };
    const delta = diffCounts(
      taskTreeCountsContribution(updatedTask, today),
      taskTreeCountsContribution(before, today),
    );
    captured.get(task.id)!.countsDelta = delta;
    recordBaselineAndCountsDelta(session.ledger, captured);

    for (const [queryKey, list] of queryClient.getQueriesData<Task[]>({
      queryKey: ['tasks', userID, 'list'],
    })) {
      if (!Array.isArray(list)) continue;
      const view = typeof queryKey[3] === 'string' ? queryKey[3] : 'board';
      if (view === 'board' || view === 'list') {
        queryClient.setQueryData<Task[]>(
          queryKey,
          reorderTaskListOptimistically(list, task.id, destCol, nextColID, { before_id, after_id }),
        );
      } else {
        queryClient.setQueryData<Task[]>(
          queryKey,
          list.map((item) => (item.id === task.id ? { ...updatedTask, subtasks: item.subtasks } : item)),
        );
      }
    }
    queryClient.setQueriesData<Task>(
      { queryKey: ['tasks', userID, 'detail'] },
      (prev) => (prev && prev.id === task.id ? { ...updatedTask, subtasks: prev.subtasks } : prev),
    );
    applyCountsDelta(queryClient, userID, delta);
    syncTaskRecordsToIDB(userID, [updatedTask]);
  } else {
    recordBaselineAndCountsDelta(session.ledger, captured);
  }

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
      updateCommittedBaseline(session.ledger, cleanTask, today);
      if (session.isLatest(task.id)) {
        updateTaskAcrossQueries(
          queryClient,
          userID,
          today,
          (item) => (item.id === cleanTask.id ? mergeTaskSubtasks(item, cleanTask) : item),
          { targetIDs: new Set([cleanTask.id]), keepInTodayWhenDone: true },
        );
        syncTaskRecordsToIDB(userID, [cleanTask]);
      }
      session.finish(invalidateOpts ?? {});
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskSnooze(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  params: {
    task: Task;
    due_date: string;
    due_time?: string;
  },
): TaskOptimisticTransaction<Task> {
  const { task, due_date, due_time } = params;
  const today = todayDateString(timezone);
  const session = beginTaskOptimisticSession(queryClient, userID, [task.id]);
  const captured = captureItemsState(queryClient, userID, [task.id], new Map([[task.id, task]]));
  const before = captured.get(task.id)?.beforeTask ?? task;

  const nextDueTime = due_time === undefined ? before.due_time : (due_time === '' ? undefined : due_time);
  const after: Task = {
    ...before,
    due_date,
    due_time: nextDueTime,
  };
  const delta = diffCounts(
    singleTaskCountsContribution(after, today),
    singleTaskCountsContribution(before, today),
  );
  captured.get(task.id)!.countsDelta = delta;
  recordBaselineAndCountsDelta(session.ledger, captured);

  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (item.id === task.id ? { ...item, due_date, due_time: nextDueTime } : item),
    { targetIDs: new Set([task.id]), insertIfMissing: [after] },
  );
  applyCountsDelta(queryClient, userID, delta);
  syncTaskRecordsToIDB(userID, [after]);

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      updateCommittedBaseline(session.ledger, updated, today);
      if (session.isLatest(task.id)) {
        updateTaskAcrossQueries(
          queryClient,
          userID,
          today,
          (item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item),
          { targetIDs: new Set([updated.id]), insertIfMissing: [updated] },
        );
        syncTaskRecordsToIDB(userID, [updated]);
      }
      session.finish(invalidateOpts ?? {});
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskArchive(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  task: Task,
): TaskOptimisticTransaction<Task> {
  const today = todayDateString(timezone);
  const nowISO = new Date().toISOString();
  const session = beginTaskOptimisticSession(queryClient, userID, [task.id]);
  const captured = captureItemsState(queryClient, userID, [task.id], new Map([[task.id, task]]));
  const before = captured.get(task.id)?.beforeTask ?? task;

  const delta = negateCounts(taskTreeCountsContribution(before, today));
  captured.get(task.id)!.countsDelta = delta;
  recordBaselineAndCountsDelta(session.ledger, captured);

  const targetSet = new Set([task.id]);
  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (item.id === task.id ? { ...item, archived_at: nowISO } : item),
    { targetIDs: targetSet, removeFromNotices: targetSet },
  );
  applyCountsDelta(queryClient, userID, delta);
  deleteTaskRecordsFromIDB(userID, [task.id]);

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      updateCommittedBaseline(session.ledger, updated, today);
      if (session.isLatest(task.id)) {
        queryClient.setQueriesData<Task>(
          { queryKey: ['tasks', userID, 'detail'] },
          (prev) => (prev && prev.id === updated.id ? mergeTaskSubtasks(prev, updated) : prev),
        );
        deleteTaskRecordsFromIDB(userID, [updated.id]);
      }
      session.finish(invalidateOpts ?? { tags: true });
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskUnarchive(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  taskID: string,
): TaskOptimisticTransaction<Task> {
  const today = todayDateString(timezone);
  const session = beginTaskOptimisticSession(queryClient, userID, [taskID]);
  const captured = captureItemsState(queryClient, userID, [taskID]);
  recordBaselineAndCountsDelta(session.ledger, captured);
  const targetSet = new Set([taskID]);

  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (item.id === taskID ? { ...item, archived_at: undefined } : item),
    { targetIDs: targetSet, removeFromArchivePaged: targetSet },
  );

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      updateCommittedBaseline(session.ledger, updated, today);
      if (session.isLatest(taskID)) {
        syncTaskRecordsToIDB(userID, [updated]);
      }
      session.finish(
        invalidateOpts ?? {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        },
      );
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskDelete(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  task: Task,
): TaskOptimisticTransaction<void> {
  const today = todayDateString(timezone);
  const nowISO = new Date().toISOString();
  const session = beginTaskOptimisticSession(queryClient, userID, [task.id]);
  const captured = captureItemsState(queryClient, userID, [task.id], new Map([[task.id, task]]));
  const before = captured.get(task.id)?.beforeTask ?? task;

  const delta = negateCounts(taskTreeCountsContribution(before, today));
  captured.get(task.id)!.countsDelta = delta;
  recordBaselineAndCountsDelta(session.ledger, captured);

  const targetSet = new Set([task.id]);
  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (item.id === task.id ? { ...item, deleted_at: nowISO } : item),
    {
      targetIDs: targetSet,
      removeFromNotices: targetSet,
      removeFromArchivePaged: targetSet,
    },
  );
  applyCountsDelta(queryClient, userID, delta);
  deleteTaskRecordsFromIDB(userID, [task.id]);

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (_result, invalidateOpts) => {
      if (session.isLatest(task.id)) {
        deleteTaskRecordsFromIDB(userID, [task.id]);
      }
      session.finish(
        invalidateOpts ?? {
          tags: true,
          followKind: task.follow?.kind,
        },
      );
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskRestore(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  taskID: string,
): TaskOptimisticTransaction<Task> {
  const today = todayDateString(timezone);
  const session = beginTaskOptimisticSession(queryClient, userID, [taskID]);
  const captured = captureItemsState(queryClient, userID, [taskID]);
  recordBaselineAndCountsDelta(session.ledger, captured);
  const targetSet = new Set([taskID]);

  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (item.id === taskID ? { ...item, deleted_at: undefined } : item),
    { targetIDs: targetSet, removeFromTrashPaged: targetSet },
  );

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      updateCommittedBaseline(session.ledger, updated, today);
      if (session.isLatest(taskID)) {
        syncTaskRecordsToIDB(userID, [updated]);
      }
      session.finish(
        invalidateOpts ?? {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        },
      );
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticTaskBulk(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  body: BulkTasksInput,
): TaskOptimisticTransaction<BulkTasksResult> {
  const today = todayDateString(timezone);
  const taskIDs = [...new Set(body.task_ids ?? [])].filter((id) => !isOptimisticTaskID(id));
  const targetSet = new Set(taskIDs);
  const nowISO = new Date().toISOString();
  const columns = getCachedColumns(queryClient, userID);
  const destCol = body.action === 'move' ? findColumnByID(columns, body.column_id) : undefined;
  const addTags = body.add_tags ?? [];
  const removeTagSet = new Set(body.remove_tags ?? []);

  const session = beginTaskOptimisticSession(queryClient, userID, taskIDs);
  const captured = captureItemsState(queryClient, userID, taskIDs);

  const transform = (item: Task): Task => {
    switch (body.action) {
      case 'archive':
        return { ...item, archived_at: nowISO };
      case 'delete':
        return { ...item, deleted_at: nowISO };
      case 'priority':
        return body.priority ? { ...item, priority: body.priority } : item;
      case 'due_date': {
        const nextDue = body.due_date || undefined;
        const nextTime =
          !nextDue
            ? undefined
            : body.due_time === undefined
              ? item.due_time
              : (body.due_time || undefined);
        return { ...item, due_date: nextDue, due_time: nextTime };
      }
      case 'tag': {
        const nextTags = (item.tags ?? []).filter((t) => !removeTagSet.has(t));
        for (const tag of addTags) {
          if (!nextTags.includes(tag)) nextTags.push(tag);
        }
        return { ...item, tags: nextTags };
      }
      case 'move': {
        if (!body.column_id) return item;
        const crossColumn = item.column_id !== body.column_id;
        const movedIntoDone = crossColumn && destCol?.role === 'done' && !item.completed_at;
        const movedOutOfDone = crossColumn && destCol?.role !== 'done' && Boolean(item.completed_at);
        return {
          ...item,
          column_id: body.column_id,
          ...(movedIntoDone
            ? { completed_at: nowISO, previous_column_id: item.column_id, return_date: undefined }
            : movedOutOfDone
              ? { completed_at: undefined, previous_column_id: undefined, return_date: undefined }
              : {}),
        };
      }
      default:
        return item;
    }
  };

  const totalDelta = zeroCounts();
  const updatedRecords: Task[] = [];
  const deletedRecordIDs: string[] = [];

  for (const id of taskIDs) {
    const entry = captured.get(id)!;
    const before = entry.beforeTask;
    if (!before) continue;
    const after = transform(before);
    // Exclude embedded subtasks already in targetSet to avoid double-counting badges (L5).
    const delta = diffCounts(
      body.action === 'archive' || body.action === 'delete'
        ? zeroCounts()
        : taskTreeCountsContribution(after, today, targetSet),
      taskTreeCountsContribution(before, today, targetSet),
    );
    entry.countsDelta = delta;
    totalDelta.due_today_count += delta.due_today_count;
    totalDelta.overdue_count += delta.overdue_count;
    totalDelta.today_count += delta.today_count;
    totalDelta.upcoming_count += delta.upcoming_count;
    if (body.action === 'archive' || body.action === 'delete') {
      deletedRecordIDs.push(id);
    } else {
      updatedRecords.push(after);
    }
  }
  recordBaselineAndCountsDelta(session.ledger, captured);

  const isRemoval = body.action === 'archive' || body.action === 'delete';
  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (targetSet.has(item.id) ? transform(item) : item),
    {
      targetIDs: targetSet,
      removeFromNotices: isRemoval ? targetSet : undefined,
      removeFromArchivePaged: body.action === 'delete' ? targetSet : undefined,
      insertIfMissing: !isRemoval ? updatedRecords : undefined,
    },
  );
  applyCountsDelta(queryClient, userID, totalDelta);
  if (updatedRecords.length > 0) syncTaskRecordsToIDB(userID, updatedRecords);
  if (deletedRecordIDs.length > 0) deleteTaskRecordsFromIDB(userID, deletedRecordIDs);

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (result, invalidateOpts) => {
      for (const t of result.tasks ?? []) {
        updateCommittedBaseline(session.ledger, t, today);
      }
      const latestTasks = (result.tasks ?? []).filter((t) => session.isLatest(t.id));
      const updatedByID = new Map(latestTasks.map((t) => [t.id, t]));
      if (updatedByID.size > 0) {
        if (result.action === 'archive' || result.action === 'delete') {
          updateTaskAcrossQueries(
            queryClient,
            userID,
            today,
            (item) => {
              const next = updatedByID.get(item.id);
              return next ? mergeTaskSubtasks(item, next) : item;
            },
            {
              targetIDs: new Set(updatedByID.keys()),
              removeFromNotices: new Set(updatedByID.keys()),
              removeFromArchivePaged: result.action === 'delete' ? new Set(updatedByID.keys()) : undefined,
            },
          );
          deleteTaskRecordsFromIDB(userID, [...updatedByID.keys()]);
        } else {
          updateTaskAcrossQueries(
            queryClient,
            userID,
            today,
            (item) => {
              const next = updatedByID.get(item.id);
              return next ? mergeTaskSubtasks(item, next) : item;
            },
            {
              targetIDs: new Set(updatedByID.keys()),
              insertIfMissing: [...updatedByID.values()],
            },
          );
          syncTaskRecordsToIDB(userID, [...updatedByID.values()]);
        }
      }
      session.finish(invalidateOpts ?? { tags: true });
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function applyOptimisticArchiveColumnDone(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  columnID: string,
): TaskOptimisticTransaction<readonly string[]> {
  const today = todayDateString(timezone);
  const nowISO = new Date().toISOString();
  const candidateIDs = new Set<string>();
  const fallback = new Map<string, Task>();

  for (const [, list] of queryClient.getQueriesData<Task[]>({
    queryKey: ['tasks', userID, 'list'],
  })) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (
        !isOptimisticTaskID(t.id)
        && !t.parent_id
        && !t.deleted_at
        && !t.archived_at
        && t.column_id === columnID
        && Boolean(t.completed_at)
        && !t.has_recurrence
        && !t.return_date
      ) {
        candidateIDs.add(t.id);
        fallback.set(t.id, t);
      }
    }
  }

  const ids = [...candidateIDs];
  const session = beginTaskOptimisticSession(queryClient, userID, ids);
  const captured = captureItemsState(queryClient, userID, ids, fallback);
  recordBaselineAndCountsDelta(session.ledger, captured);

  if (ids.length > 0) {
    updateTaskAcrossQueries(
      queryClient,
      userID,
      today,
      (item) => (candidateIDs.has(item.id) ? { ...item, archived_at: nowISO } : item),
      { targetIDs: candidateIDs, removeFromNotices: candidateIDs },
    );
    deleteTaskRecordsFromIDB(userID, ids);
  }

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (_archivedIDs, invalidateOpts) => {
      session.finish(invalidateOpts ?? { tags: true });
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      session.finish(invalidateOpts ?? {});
    },
  };
}
