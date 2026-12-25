import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { Task, TaskPatch } from './types';

export async function patchTaskRequest(
  idOrRef: string,
  etag: string,
  patch: TaskPatch,
  timezone?: string,
): Promise<Task> {
  return requireData(
    await apiClient.PATCH('/api/v1/tasks/{id}', {
      params: {
        path: { id: idOrRef },
        header: { 'If-Match': etag },
        ...(timezone ? { query: { timezone } } : {}),
      },
      body: patch,
    }),
  );
}
