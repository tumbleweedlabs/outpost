import {
  mutationOptions,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { checkResponse, requireData } from '../../api/result';
import { idempotencyKey, invalidateTaskSurfaces } from './cache';
import { useTasksTimezone } from './counts';
import {
  applyOptimisticTaskArchive,
  applyOptimisticTaskBulk,
  applyOptimisticTaskCreate,
  applyOptimisticTaskDelete,
  applyOptimisticTaskMove,
  applyOptimisticTaskRestore,
  applyOptimisticTaskSnooze,
  applyOptimisticTaskUnarchive,
} from './optimistic';
import { enqueueTaskMutation, mergeTaskSubtasks } from './optimistic-core';
import { patchTaskRequest } from './patch';
import {
  createToggleTaskDoneMutationOptions,
  useToggleTaskDone,
  type ToggleTaskDoneVariables,
} from './toggle-mutation';
import type {
  BulkTasksInput,
  BulkTasksResult,
  CompleteTaskResult,
  CreateTaskInput,
  EmptyTrashResult,
  Task,
} from './types';

export {
  createToggleTaskDoneMutationOptions,
  patchTaskRequest,
  useToggleTaskDone,
  type ToggleTaskDoneVariables,
};

export function updateDetailTask(queryClient: QueryClient, userID: string, updated: Task): void {
  queryClient.setQueriesData<Task>({ queryKey: ['tasks', userID, 'detail'] }, (prev) =>
    prev && prev.id === updated.id ? mergeTaskSubtasks(prev, updated) : prev,
  );
}

export function syncRestoredTaskDetail(
  queryClient: QueryClient,
  userID: string,
  restored: Task,
): void {
  queryClient.setQueriesData<Task>(
    { queryKey: ['tasks', userID, 'detail'] },
    // Replace without carrying over prev.subtasks: restore/unarchive endpoints bump subtask
    // ETags on the server without returning subtasks, so stale embedded subtasks must wait
    // for the detail refetch rather than sending pre-delete ETags.
    (prev) => (prev && prev.id === restored.id ? restored : prev),
  );
  // Drop unobserved cached child subtask details so reopening one fetches its bumped ETag;
  // any mounted observer stays attached for the caller's invalidateQueries refetch.
  queryClient.removeQueries({
    queryKey: ['tasks', userID, 'detail'],
    predicate: (query) =>
      query.getObserversCount() === 0 &&
      (query.state.data as Task | undefined)?.parent_id === restored.id,
  });
}

export function createCreateTaskMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: async (input: CreateTaskInput) =>
      requireData(
        await apiClient.POST('/api/v1/tasks', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body: input,
        }),
      ),
    onMutate: (input) => applyOptimisticTaskCreate(queryClient, userID, timezone, input),
    onSuccess: (created, vars, tx) => {
      if (tx) {
        tx.commit(created, {
          tags: true,
          followKind: vars.follow?.kind,
        });
      } else {
        invalidateTaskSurfaces(queryClient, userID, {
          tags: true,
          followKind: vars.follow?.kind,
        });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useCreateTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createCreateTaskMutationOptions(queryClient, userID, timezone));
}

export type MoveTaskVariables = {
  task: Task;
  column_id?: string;
  parent_id?: string;
  before_id?: string;
  after_id?: string;
  etag?: string;
};

export function createMoveTaskMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: ({
      task,
      column_id,
      parent_id,
      before_id,
      after_id,
      etag,
    }: MoveTaskVariables): Promise<CompleteTaskResult> =>
      enqueueTaskMutation(queryClient, userID, task.id, async (latestServerTask) => {
        const updated = requireData(
          await apiClient.POST('/api/v1/tasks/{id}/move', {
            params: {
              path: { id: task.id },
              query: { timezone },
              header: {
                'If-Match': latestServerTask?.etag ?? etag ?? task.etag,
                'Idempotency-Key': idempotencyKey(),
              },
            },
            body: {
              ...(column_id !== undefined ? { column_id } : {}),
              ...(parent_id !== undefined ? { parent_id } : {}),
              ...(before_id !== undefined ? { before_id } : {}),
              ...(after_id !== undefined ? { after_id } : {}),
            },
          }),
        );
        const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
        return { result: updated, settledTask: cleanTask };
      }),
    onMutate: (vars) => applyOptimisticTaskMove(queryClient, userID, timezone, vars),
    onSuccess: (updated, _vars, tx) => {
      if (tx) {
        tx.commit(updated);
      } else {
        const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
        updateDetailTask(queryClient, userID, cleanTask);
        invalidateTaskSurfaces(queryClient, userID);
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useMoveTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createMoveTaskMutationOptions(queryClient, userID, timezone));
}

export type DeleteTaskVariables = Task | { task: Task; etag?: string; skipIfMatch?: boolean };

export function createDeleteTaskMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: (input: DeleteTaskVariables) => {
      const target = 'task' in input ? input.task : input;
      const skipIfMatch = 'task' in input ? Boolean(input.skipIfMatch) : false;
      const explicitETag = 'task' in input ? (input.etag ?? target.etag) : target.etag;
      return enqueueTaskMutation(queryClient, userID, target.id, async (latestServerTask) => {
        checkResponse(
          await apiClient.DELETE('/api/v1/tasks/{id}', {
            params: {
              path: { id: target.id },
              ...(skipIfMatch
                ? {}
                : { header: { 'If-Match': latestServerTask?.etag ?? explicitETag } }),
            },
          }),
        );
        return { result: undefined };
      });
    },
    onMutate: (vars) => {
      const target = 'task' in vars ? vars.task : vars;
      return applyOptimisticTaskDelete(queryClient, userID, timezone, target);
    },
    onSuccess: (_result, vars, tx) => {
      const target = 'task' in vars ? vars.task : vars;
      if (tx) {
        tx.commit(undefined, {
          tags: true,
          followKind: target.follow?.kind,
        });
      } else {
        queryClient.setQueriesData<Task[]>(
          { queryKey: ['task-event-deleted-notices', userID] },
          (prev) => prev?.filter((item) => item.id !== target.id),
        );
        invalidateTaskSurfaces(queryClient, userID, {
          tags: true,
          followKind: target.follow?.kind,
        });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createDeleteTaskMutationOptions(queryClient, userID, timezone));
}

export type ArchiveTaskVariables = {
  task: Task;
  etag?: string;
  skipIfMatch?: boolean;
};

export function createArchiveTaskMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: ({ task, etag, skipIfMatch }: ArchiveTaskVariables): Promise<Task> =>
      enqueueTaskMutation(queryClient, userID, task.id, async (latestServerTask) => {
        const updated = requireData(
          await apiClient.POST('/api/v1/tasks/{id}/archive', {
            params: {
              path: { id: task.id },
              header: {
                'Idempotency-Key': idempotencyKey(),
                ...(skipIfMatch ? {} : { 'If-Match': latestServerTask?.etag ?? etag ?? task.etag }),
              },
            },
          }),
        );
        return { result: updated, settledTask: updated };
      }),
    onMutate: ({ task }) => applyOptimisticTaskArchive(queryClient, userID, timezone, task),
    onSuccess: (updated, _vars, tx) => {
      if (tx) {
        tx.commit(updated, { tags: true });
      } else {
        updateDetailTask(queryClient, userID, updated);
        queryClient.setQueriesData<Task[]>(
          { queryKey: ['task-event-deleted-notices', userID] },
          (prev) => prev?.filter((item) => item.id !== updated.id),
        );
        invalidateTaskSurfaces(queryClient, userID, { tags: true });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useArchiveTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createArchiveTaskMutationOptions(queryClient, userID, timezone));
}

export async function unarchiveTaskRequest(
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/unarchive', {
      params: {
        path: { id: taskID },
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export async function restoreTaskRequest(
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/restore', {
      params: {
        path: { id: taskID },
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export async function undoUnarchiveTask(
  queryClient: QueryClient,
  userID: string,
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
  requestFn: typeof unarchiveTaskRequest = unarchiveTaskRequest,
): Promise<Task> {
  const restored = await requestFn(taskID, options);
  syncRestoredTaskDetail(queryClient, userID, restored);
  return restored;
}

export async function undoRestoreTask(
  queryClient: QueryClient,
  userID: string,
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
  requestFn: typeof restoreTaskRequest = restoreTaskRequest,
): Promise<Task> {
  const restored = await requestFn(taskID, options);
  syncRestoredTaskDetail(queryClient, userID, restored);
  return restored;
}

export function useUnarchiveTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      taskID,
      etag,
      skipIfMatch,
    }: {
      taskID: string;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> => unarchiveTaskRequest(taskID, { etag, skipIfMatch }),
    onMutate: ({ taskID }) => applyOptimisticTaskUnarchive(queryClient, userID, timezone, taskID),
    onSuccess: (updated, _vars, tx) => {
      syncRestoredTaskDetail(queryClient, userID, updated);
      if (tx) {
        tx.commit(updated, {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        });
      } else {
        invalidateTaskSurfaces(queryClient, userID, {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useRestoreTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      taskID,
      etag,
      skipIfMatch,
    }: {
      taskID: string;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> => restoreTaskRequest(taskID, { etag, skipIfMatch }),
    onMutate: ({ taskID }) => applyOptimisticTaskRestore(queryClient, userID, timezone, taskID),
    onSuccess: (updated, _vars, tx) => {
      syncRestoredTaskDetail(queryClient, userID, updated);
      if (tx) {
        tx.commit(updated, {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        });
      } else {
        invalidateTaskSurfaces(queryClient, userID, {
          tags: true,
          eventDeletedNotices: Boolean(updated.follow_event_deleted),
        });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

// Strictly server-confirmed: irreversible permanent deletion never mutates caches optimistically.
export function createPermanentDeleteTaskMutationOptions(queryClient: QueryClient, userID: string) {
  return mutationOptions({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Task;
      etag?: string;
      skipIfMatch?: boolean;
    }) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/{id}/permanent', {
          params: {
            path: { id: task.id },
            ...(skipIfMatch ? {} : { header: { 'If-Match': etag ?? task.etag } }),
          },
        }),
      );
    },
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function usePermanentDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation(createPermanentDeleteTaskMutationOptions(queryClient, userID));
}

// Strictly server-confirmed: irreversible Empty Trash never mutates caches optimistically.
export function createEmptyTaskTrashMutationOptions(queryClient: QueryClient, userID: string) {
  return mutationOptions({
    mutationFn: async (): Promise<EmptyTrashResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/trash/empty', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
        }),
      ),
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useEmptyTaskTrash(userID: string) {
  const queryClient = useQueryClient();
  return useMutation(createEmptyTaskTrashMutationOptions(queryClient, userID));
}

export function createBulkTasksMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: async (body: BulkTasksInput): Promise<BulkTasksResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/bulk', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body,
        }),
      ),
    onMutate: (body) => applyOptimisticTaskBulk(queryClient, userID, timezone, body),
    onSuccess: (result, _vars, tx) => {
      if (tx) {
        tx.commit(result, { tags: true });
      } else {
        invalidateTaskSurfaces(queryClient, userID, { tags: true });
      }
    },
    onError: (_err, _vars, tx) => {
      tx?.rollback();
    },
  });
}

export function useBulkTasks(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createBulkTasksMutationOptions(queryClient, userID, timezone));
}

export type SnoozeTaskVariables = {
  task: Task;
  due_date: string;
  due_time?: string;
  skipIfMatch?: boolean;
  etag?: string;
};

export function createSnoozeTaskMutationOptions(
  queryClient: QueryClient,
  userID: string,
  timezone: string,
) {
  return mutationOptions({
    mutationFn: ({
      task,
      due_date,
      due_time,
      skipIfMatch,
      etag,
    }: SnoozeTaskVariables): Promise<Task> =>
      enqueueTaskMutation(queryClient, userID, task.id, async (latestServerTask) => {
        const updated = requireData(
          await apiClient.POST('/api/v1/tasks/{id}/snooze', {
            params: {
              path: { id: task.id },
              header: {
                'Idempotency-Key': idempotencyKey(),
                ...(skipIfMatch ? {} : { 'If-Match': latestServerTask?.etag ?? etag ?? task.etag }),
              },
            },
            body: {
              due_date,
              ...(due_time !== undefined ? { due_time } : {}),
            },
          }),
        );
        return { result: updated, settledTask: updated };
      }),
    onMutate: (vars) => applyOptimisticTaskSnooze(queryClient, userID, timezone, vars),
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

export function useSnoozeTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation(createSnoozeTaskMutationOptions(queryClient, userID, timezone));
}

export function useShowTaskNow(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/show-now', {
          params: {
            path: { id: task.id },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
        }),
      ),
    onSuccess: (updated) => {
      updateDetailTask(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export async function keepTaskAfterEventDeletedRequest(
  idOrRef: string,
  options?: { etag?: string; skipIfMatch?: boolean; timezone?: string },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/keep-after-event-deleted', {
      params: {
        path: { id: idOrRef },
        ...(options?.timezone ? { query: { timezone: options.timezone } } : {}),
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export function useKeepTaskAfterEventDeleted(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Pick<Task, 'id' | 'ref' | 'etag'>;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> =>
      keepTaskAfterEventDeletedRequest(task.id, {
        etag: etag ?? task.etag,
        skipIfMatch,
        timezone,
      }),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>({ queryKey: ['tasks', userID, 'list'] }, (prev) =>
        prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      updateDetailTask(queryClient, userID, updated);
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) =>
          prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useStopTaskRepeating(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/stop-repeating', {
          params: {
            path: { id: task.id },
            query: { timezone },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>({ queryKey: ['tasks', userID, 'list'] }, (prev) =>
        prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      updateDetailTask(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}
