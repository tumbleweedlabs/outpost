import {
  mutationOptions,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import { idempotencyKey, invalidateTaskSurfaces } from './cache';
import { todayDateString, useTasksTimezone } from './counts';
import {
  applyCountsDelta,
  beginTaskOptimisticSession,
  captureItemsState,
  diffCounts,
  enqueueTaskMutation,
  findColumnByID,
  findColumnByRole,
  getCachedColumns,
  recordBaselineAndCountsDelta,
  rollbackCapturedItems,
  syncTaskRecordsToIDB,
  taskTreeCountsContribution,
  updateCommittedBaseline,
  updateTaskAcrossQueries,
  type TaskOptimisticTransaction,
} from './optimistic-core';
import type { CompleteTaskResult, Task } from './types';

export type ToggleTaskDoneVariables = {
  task: Task;
  done: boolean;
  restoreSubtaskIDs?: string[];
  skipIfMatch?: boolean;
  etag?: string;
};

async function toggleTaskDoneRequest(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  vars: ToggleTaskDoneVariables,
): Promise<CompleteTaskResult> {
  return enqueueTaskMutation(queryClient, userID, vars.task.id, async (latestServerTask) => {
    const etag = latestServerTask?.etag ?? vars.etag ?? vars.task.etag;
    const headers: { 'If-Match'?: string; 'Idempotency-Key': string } = {
      'Idempotency-Key': idempotencyKey(),
      ...(vars.skipIfMatch ? {} : { 'If-Match': etag }),
    };
    const updated = vars.done
      ? requireData(
          await apiClient.POST('/api/v1/tasks/{id}/complete', {
            params: { path: { id: vars.task.id }, query: { timezone }, header: headers },
          }),
        )
      : requireData(
          await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
            params: { path: { id: vars.task.id }, query: { timezone }, header: headers },
            ...(vars.restoreSubtaskIDs?.length
              ? { body: { restore_subtask_ids: vars.restoreSubtaskIDs } }
              : {}),
          }),
        );
    const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated as CompleteTaskResult;
    return { result: updated, settledTask: cleanTask };
  });
}

export function applyOptimisticTaskToggle(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  params: {
    task: Task;
    done: boolean;
    restoreSubtaskIDs?: readonly string[];
  },
): TaskOptimisticTransaction<CompleteTaskResult> {
  const { task, done, restoreSubtaskIDs } = params;
  const today = todayDateString(timezone);
  const columns = getCachedColumns(queryClient, userID);
  const doneCol = findColumnByRole(columns, 'done');
  const inboxCol = findColumnByRole(columns, 'inbox');
  const nowISO = new Date().toISOString();
  const restoreSet = new Set(restoreSubtaskIDs ?? []);

  // Pre-capture parent to determine affected subtasks so their IDs are tracked
  // individually in the ledger (M4) and standalone subtask chips update too (L4).
  const initialCapture = captureItemsState(
    queryClient,
    userID,
    [task.id],
    new Map([[task.id, task]]),
  );
  const before = initialCapture.get(task.id)?.beforeTask ?? task;

  const nextColumnID = (() => {
    if (before.parent_id) return before.column_id;
    if (done) {
      return doneCol ? doneCol.id : before.column_id;
    }
    if (doneCol && before.column_id === doneCol.id) {
      const prevCol = findColumnByID(columns, before.previous_column_id);
      return prevCol?.id ?? inboxCol?.id ?? before.column_id;
    }
    return before.column_id;
  })();

  const affectedSubIDs: string[] = [];
  const subFallback = new Map<string, Task>([[task.id, before]]);
  for (const sub of before.subtasks ?? []) {
    const willComplete = done && !sub.completed_at && !sub.deleted_at && !sub.archived_at;
    const willRestore = !done && restoreSet.has(sub.id);
    const willMoveCol = sub.column_id !== nextColumnID;
    if (willComplete || willRestore || willMoveCol) {
      affectedSubIDs.push(sub.id);
      subFallback.set(sub.id, sub);
    }
  }
  const affectedSubSet = new Set(affectedSubIDs);
  const allTargetIDs = [task.id, ...affectedSubIDs];
  const allTargetSet = new Set(allTargetIDs);

  const session = beginTaskOptimisticSession(queryClient, userID, allTargetIDs);
  const captured = captureItemsState(queryClient, userID, allTargetIDs, subFallback);

  const transformSubtask = (sub: Task): Task => {
    if (done && !sub.completed_at && !sub.deleted_at && !sub.archived_at) {
      return { ...sub, column_id: nextColumnID, completed_at: nowISO, return_date: undefined };
    }
    if (!done && restoreSet.has(sub.id)) {
      return { ...sub, column_id: nextColumnID, completed_at: undefined, return_date: undefined };
    }
    if (sub.column_id !== nextColumnID) {
      return { ...sub, column_id: nextColumnID };
    }
    return sub;
  };

  const applyOptimisticToggle = (item: Task): Task => {
    if (item.id === task.id) {
      return {
        ...item,
        column_id: nextColumnID,
        completed_at: done ? nowISO : undefined,
        previous_column_id: done && nextColumnID !== item.column_id ? item.column_id : undefined,
        // Clear return_date on optimistic toggle so a returned recurring task
        // immediately reads as done via isTaskEffectivelyDone (M5).
        return_date: undefined,
      };
    }
    if (affectedSubSet.has(item.id)) {
      return transformSubtask(item);
    }
    return item;
  };

  const afterParentPreview: Task = {
    ...applyOptimisticToggle(before),
    ...(before.subtasks ? { subtasks: before.subtasks.map(transformSubtask) } : {}),
  };
  const delta = diffCounts(
    taskTreeCountsContribution(afterParentPreview, today, undefined, {
      keepRecurringInUpcoming: done,
    }),
    taskTreeCountsContribution(before, today),
  );
  captured.get(task.id)!.countsDelta = delta;
  recordBaselineAndCountsDelta(session.ledger, captured);

  updateTaskAcrossQueries(
    queryClient,
    userID,
    today,
    (item) => (allTargetSet.has(item.id) ? applyOptimisticToggle(item) : item),
    { targetIDs: allTargetSet, keepInTodayWhenDone: true, keepRecurringInUpcoming: done },
  );
  applyCountsDelta(queryClient, userID, delta);
  syncTaskRecordsToIDB(userID, [afterParentPreview]);

  return {
    seq: session.seq,
    entityIDs: session.entityIDs,
    commit: (updated, invalidateOpts) => {
      const { cascaded_subtask_ids: cascadedIDs, ...cleanTask } = updated;
      const cascadedSet = new Set(cascadedIDs ?? []);
      updateCommittedBaseline(session.ledger, cleanTask, today);
      if (session.isLatest(task.id)) {
        const commitTargetSet = new Set([cleanTask.id, ...affectedSubIDs, ...cascadedSet]);
        updateTaskAcrossQueries(
          queryClient,
          userID,
          today,
          (item) => {
            if (item.id === cleanTask.id)
              return { ...cleanTask, subtasks: cleanTask.subtasks ?? item.subtasks };
            if (commitTargetSet.has(item.id) && session.isLatest(item.id)) {
              if (done && cascadedSet.has(item.id)) {
                return {
                  ...item,
                  column_id: cleanTask.column_id,
                  completed_at: cleanTask.completed_at,
                };
              }
              if (!done && restoreSet.has(item.id)) {
                return { ...item, column_id: cleanTask.column_id, completed_at: undefined };
              }
              if (item.parent_id === cleanTask.id && item.column_id !== cleanTask.column_id) {
                return { ...item, column_id: cleanTask.column_id };
              }
            }
            return item;
          },
          { targetIDs: commitTargetSet, keepInTodayWhenDone: true },
        );
        syncTaskRecordsToIDB(userID, [cleanTask]);
      }
      session.finish(invalidateOpts ?? {});
    },
    rollback: (invalidateOpts) => {
      rollbackCapturedItems(queryClient, userID, captured, session);
      // Always invalidate after rollback so cancelled queries restart and counts reconcile (M1).
      session.finish(invalidateOpts ?? {});
    },
  };
}

export function createToggleTaskDoneMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: (vars: ToggleTaskDoneVariables) =>
      toggleTaskDoneRequest(queryClient, userID, timezone, vars),
    onMutate: (vars) => applyOptimisticTaskToggle(queryClient, userID, timezone, vars),
    onSuccess: (updated, _vars, tx) => {
      if (tx) {
        tx.commit(updated);
      } else {
        invalidateTaskSurfaces(queryClient, userID);
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export async function executeToggleTaskDone(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
  vars: ToggleTaskDoneVariables,
): Promise<CompleteTaskResult> {
  const tx = applyOptimisticTaskToggle(queryClient, userID, timezone, vars);
  try {
    const updated = await toggleTaskDoneRequest(queryClient, userID, timezone, vars);
    tx.commit(updated);
    return updated;
  } catch (err) {
    tx.rollback();
    throw err;
  }
}

export function useToggleTaskDone(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createToggleTaskDoneMutationOptions(queryClient, userID, timezone));
}
