import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { checkResponse, requireData } from '../../api/result';
import { idempotencyKey, invalidateTaskSurfaces, taskColumnsKey } from './cache';
import { useTasksTimezone } from './counts';
import { applyOptimisticArchiveColumnDone } from './optimistic';
import type { ArchiveDoneResult, TaskColumn } from './types';

export function taskColumnsQuery(userID: string, timezone: string) {
  return queryOptions({
    queryKey: taskColumnsKey(userID, timezone),
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET('/api/v1/tasks/columns', {
          signal,
          params: { query: { timezone } },
        }),
      );
      return data.items ?? [];
    },
  });
}

export function useTaskColumns(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskColumnsQuery(userID, timezone));
}

export function useCreateTaskColumn(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { name: string; before_id?: string; after_id?: string }) =>
      requireData(
        await apiClient.POST('/api/v1/tasks/columns', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body: input,
        }),
      ),
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useUpdateTaskColumn(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      column,
      name,
      before_id,
      after_id,
    }: {
      column: TaskColumn;
      name?: string;
      before_id?: string;
      after_id?: string;
    }) =>
      requireData(
        await apiClient.PATCH('/api/v1/tasks/columns/{id}', {
          params: {
            path: { id: column.id },
            header: { 'If-Match': column.etag },
          },
          body: {
            ...(name !== undefined ? { name } : {}),
            ...(before_id !== undefined ? { before_id } : {}),
            ...(after_id !== undefined ? { after_id } : {}),
          },
        }),
      ),
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useDeleteTaskColumn(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      column,
      transferToColumnID,
    }: {
      column: TaskColumn;
      transferToColumnID?: string;
    }) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/columns/{id}', {
          params: {
            path: { id: column.id },
            query: transferToColumnID ? { transfer_to_column_id: transferToColumnID } : undefined,
            header: { 'If-Match': column.etag },
          },
        }),
      );
    },
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useArchiveColumnDone(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async (columnID: string): Promise<ArchiveDoneResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/columns/{id}/archive-done', {
          params: {
            path: { id: columnID },
            header: { 'Idempotency-Key': idempotencyKey() },
          },
        }),
      ),
    onMutate: (columnID) =>
      applyOptimisticArchiveColumnDone(queryClient, userID, timezone, columnID),
    onSuccess: (result, _columnID, tx) => {
      if (tx) {
        tx.commit(result.archived_task_ids ?? []);
      } else {
        invalidateTaskSurfaces(queryClient, userID);
      }
    },
    onError: (_err, _columnID, tx) => {
      tx?.rollback();
    },
  });
}
