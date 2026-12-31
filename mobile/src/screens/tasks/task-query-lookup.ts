import type { InfiniteData, QueryClient } from '@tanstack/react-query';

import { TASKS_QUERY_KEYS, type TaskResource, type TasksPageResource } from '../../tasks';

function isTaskFresher(candidate: TaskResource, current: TaskResource | null): boolean {
  if (!current) {
    return true;
  }
  if (candidate.version !== current.version) {
    return candidate.version > current.version;
  }
  return (candidate.updated_at ?? '') > (current.updated_at ?? '');
}

function collectMatchingTasksInArray(
  tasks: readonly TaskResource[] | null | undefined,
  needle: string,
  matches: TaskResource[],
  visitedRefs = new Set<TaskResource>(),
): void {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return;
  }
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
      continue;
    }
    if (visitedRefs.has(task)) {
      continue;
    }
    visitedRefs.add(task);
    if (task.id.toLowerCase() === needle || (task.ref ?? '').toLowerCase() === needle) {
      matches.push(task);
    }
    if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
      collectMatchingTasksInArray(task.subtasks, needle, matches, visitedRefs);
    }
  }
}

/**
 * Synchronously locates the freshest cached `TaskResource` (highest `version`,
 * then latest `updated_at`, by `id` or case-insensitive `T-` ref, including
 * nested subtasks) across all in-memory TanStack Query Tasks caches (`detail`,
 * `list`, `paged`, and `linked`) so opening any Task renders on frame 0 while
 * live detail refreshes quietly in the background.
 */
export function findTaskInQueryClient(
  queryClient: QueryClient,
  idOrRef: string,
): TaskResource | null {
  const needle = idOrRef.trim().toLowerCase();
  if (!needle) {
    return null;
  }

  const candidates: TaskResource[] = [];

  const detailQueries = queryClient.getQueriesData<TaskResource>({
    queryKey: TASKS_QUERY_KEYS.detailRoot,
  });
  for (const [, task] of detailQueries) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
      continue;
    }
    collectMatchingTasksInArray([task], needle, candidates);
  }

  const listQueries = queryClient.getQueriesData<readonly TaskResource[]>({
    queryKey: TASKS_QUERY_KEYS.listRoot,
  });
  for (const [, list] of listQueries) {
    collectMatchingTasksInArray(list, needle, candidates);
  }

  const pagedQueries = queryClient.getQueriesData<
    InfiniteData<TasksPageResource, string | undefined>
  >({
    queryKey: ['tasks', 'paged'],
  });
  for (const [, paged] of pagedQueries) {
    if (!paged || !Array.isArray(paged.pages)) {
      continue;
    }
    for (const page of paged.pages) {
      collectMatchingTasksInArray(page?.items, needle, candidates);
    }
  }

  const linkedQueries = queryClient.getQueriesData<
    readonly TaskResource[] | Readonly<Record<string, readonly TaskResource[]>>
  >({
    queryKey: TASKS_QUERY_KEYS.linkedRoot,
  });
  for (const [, value] of linkedQueries) {
    if (Array.isArray(value)) {
      collectMatchingTasksInArray(value, needle, candidates);
    } else if (value && typeof value === 'object') {
      for (const bucket of Object.values(value)) {
        collectMatchingTasksInArray(bucket, needle, candidates);
      }
    }
  }

  let best: TaskResource | null = null;
  for (const candidate of candidates) {
    if (isTaskFresher(candidate, best)) {
      best = candidate;
    }
  }
  return best;
}
