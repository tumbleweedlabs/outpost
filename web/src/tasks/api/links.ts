import { queryOptions, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { apiClient } from '../../api/client';
import { APIError, requireData } from '../../api/result';
import { idempotencyKey, invalidateTaskSurfaces, taskLinkedKey } from './cache';
import type {
  ResolveTaskLinkResult,
  Task,
  TaskLink,
  TaskLinkInput,
  TaskLinkKind,
  TaskWaitingOn,
  TaskWaitingOnInput,
  WorkspaceSearchResults,
} from './types';

export function toTaskLinkInputs(
  links: readonly Pick<TaskLink, 'kind' | 'target_id'>[],
): TaskLinkInput[] {
  const seen = new Set<string>();
  const out: TaskLinkInput[] = [];
  for (const link of links) {
    const id = link.target_id.trim();
    if (!id) continue;
    const key = `${link.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: link.kind, target_id: id });
  }
  return out;
}

export async function resolveTaskLinkRequest(
  taskID: string,
  input: { kind: TaskLinkKind; target_id: string },
): Promise<ResolveTaskLinkResult> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/resolve-link', {
      params: {
        path: { id: taskID },
        header: { 'Idempotency-Key': idempotencyKey() },
      },
      body: input,
    }),
  );
}

export function useResolveTaskLink(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      taskID,
      kind,
      targetID,
    }: {
      taskID: string;
      kind: TaskLinkKind;
      targetID: string;
    }): Promise<ResolveTaskLinkResult> =>
      resolveTaskLinkRequest(taskID, { kind, target_id: targetID }),
    onSuccess: (result, vars) => {
      if (result.healed || result.link.status === 'deleted') {
        const updateLinks = (existing: Task): Task => {
          if (existing.id !== vars.taskID || !existing.links?.length) return existing;
          return {
            ...existing,
            links: existing.links.map((l) =>
              l.kind === vars.kind && l.target_id === vars.targetID ? result.link : l,
            ),
          };
        };
        queryClient.setQueriesData<Task>(
          { queryKey: ['tasks', userID, 'detail'] },
          (prev) => (prev ? updateLinks(prev) : prev),
        );
        queryClient.setQueriesData<Task[]>(
          { queryKey: ['tasks', userID, 'list'] },
          (prev) => prev?.map(updateLinks),
        );
        invalidateTaskSurfaces(queryClient, userID);
      }
    },
  });
}

export function toTaskWaitingOnInputs(
  items: readonly Pick<TaskWaitingOn, 'kind' | 'target_id' | 'label'>[],
): TaskWaitingOnInput[] {
  const seen = new Set<string>();
  const out: TaskWaitingOnInput[] = [];
  for (const item of items) {
    const targetID = item.target_id.trim();
    const label = item.label.trim();
    const key = `${item.kind}:${targetID || label}`;
    if (!targetID && !label) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    if (item.kind === 'text') {
      out.push({ kind: 'text', target_id: targetID || label, label: label || targetID });
    } else {
      out.push({ kind: item.kind, target_id: targetID });
    }
  }
  return out;
}

export async function dismissDeletedBlockerRequest(
  idOrRef: string,
  etag?: string,
  targetID?: string,
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/dismiss-deleted-blocker', {
      params: {
        path: { id: idOrRef },
        header: {
          ...(etag ? { 'If-Match': etag } : {}),
          'Idempotency-Key': idempotencyKey(),
        },
      },
      ...(targetID ? { body: { target_id: targetID } } : {}),
    }),
  );
}

export function useDismissDeletedBlocker(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      targetID,
      etag,
    }: {
      task: Pick<Task, 'id' | 'ref' | 'etag'>;
      targetID?: string;
      etag?: string;
    }): Promise<Task> => dismissDeletedBlockerRequest(task.id, etag ?? task.etag, targetID),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export async function searchWorkspaceLinks(
  params: {
    q: string;
    kinds?: readonly TaskLinkKind[];
    limit?: number;
    timezone?: string;
  },
  signal?: AbortSignal,
): Promise<WorkspaceSearchResults> {
  const trimmed = params.q.trim();
  if (!trimmed) {
    return { mail: [], calendar: [], contacts: [], drive: [], notes: [], tasks: [] };
  }
  return requireData(
    await apiClient.GET('/api/v1/search', {
      signal,
      params: {
        query: {
          q: trimmed,
          ...(params.kinds && params.kinds.length > 0 ? { kinds: params.kinds.join(',') } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.timezone ? { timezone: params.timezone } : {}),
        },
      },
    }),
  );
}

export async function fetchLinkedTasks(
  kind: TaskLinkKind,
  targetID: string,
  signal?: AbortSignal,
): Promise<Task[]> {
  const trimmed = targetID.trim();
  if (!trimmed) return [];
  try {
    const data = requireData(
      await apiClient.GET('/api/v1/tasks/linked', {
        signal,
        params: {
          query: {
            kind,
            target_id: trimmed,
          },
        },
      }),
    );
    return data.items ?? [];
  } catch (err) {
    if (err instanceof APIError && err.status === 404) {
      return [];
    }
    throw err;
  }
}

export function linkedTasksQuery(userID: string, kind: TaskLinkKind, targetID: string) {
  return queryOptions({
    queryKey: taskLinkedKey(userID, kind, targetID),
    queryFn: ({ signal }) => fetchLinkedTasks(kind, targetID, signal),
    retry: false,
  });
}

export function useLinkedTasks(
  userID: string,
  kind: TaskLinkKind,
  targetID: string | null | undefined,
  options?: { enabled?: boolean },
) {
  const trimmed = targetID?.trim() ?? '';
  return useQuery({
    ...linkedTasksQuery(userID, kind, trimmed),
    enabled: (options?.enabled ?? true) && Boolean(userID) && Boolean(trimmed),
  });
}

export function mergeLinkedTaskLists(lists: readonly (readonly Task[] | undefined)[]): Task[] {
  const seen = new Set<string>();
  const merged: Task[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const task of list) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      merged.push(task);
    }
  }
  return merged;
}

export function useMultiLinkedTasks(
  userID: string,
  kind: TaskLinkKind,
  targetIDs: readonly string[],
  options?: { enabled?: boolean },
) {
  const uniqueIDs = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of targetIDs) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [targetIDs]);

  const enabled = (options?.enabled ?? true) && Boolean(userID) && uniqueIDs.length > 0;
  const results = useQueries({
    queries: uniqueIDs.map((id) => ({
      ...linkedTasksQuery(userID, kind, id),
      enabled,
    })),
  });

  const data = useMemo(
    () => mergeLinkedTaskLists(results.map((r) => r.data)),
    [results],
  );
  const isLoading = results.some((r) => r.isLoading);
  const isError = results.length > 0 && results.every((r) => r.isError);

  return { data, isLoading, isError };
}
