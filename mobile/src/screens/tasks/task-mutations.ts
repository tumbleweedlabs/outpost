import {
  checkResponse,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import { addCivilDays } from '../../calendar-primitives/wall-clock';
import {
  enqueueTaskComplete,
  enqueueTaskCreate,
  enqueueTaskDelete,
  enqueueTaskMove,
  enqueueTaskSnooze,
  enqueueTaskUncomplete,
  isLocalTaskId,
  type PendingChangesEngine,
  type TaskFollowInputPayload,
  type TaskLinkInputPayload,
  type TaskLinkKind,
  type TaskRecurrenceInputPayload,
  type TaskReminderInputPayload,
  type TaskWaitingOnInputPayload,
} from '../../queue';
import type { DurableWave2StagingStore, PendingChangeRecord } from '../../storage';
import type {
  EvictTasksOptions,
  ProjectTaskLocalLifecycleInput,
  TasksReadThroughStore,
} from '../../stores';
import { normalizeTagList } from '../../tags/normalize-tag-list';

import { doesMultiLinkedQueryContainTarget } from './cross-app-helpers';
import { TASKS_QUERY_KEYS } from './query-keys';
import type {
  CompleteTaskResource,
  TaskColumnResource,
  TaskPriority,
  TaskResource,
  TasksPageResource,
} from './types';

export { isLocalTaskId };

/**
 * Optimistically moves a top-level Task within a cached task array (reorder within
 * Stage, move across Stages with Done check-off/uncheck, or nest under a parent).
 */
export function optimisticallyMoveTaskInListCore(
  tasks: readonly TaskResource[],
  input: {
    readonly taskId: string;
    readonly columnId?: string;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly parentId?: string;
    readonly movesIntoDone?: boolean;
    readonly movesOutOfDone?: boolean;
    readonly nowIso?: string;
  },
): TaskResource[] {
  const source = tasks.find((t) => t.id === input.taskId);
  if (!source) {
    // Support reordering a subtask inside its parent's embedded subtasks list.
    const hasSubtask = tasks.some((parent) =>
      parent.subtasks?.some((sub) => sub.id === input.taskId),
    );
    if (!hasSubtask) {
      return [...tasks];
    }
    return tasks.map((parent) => {
      const subs = parent.subtasks;
      if (!subs || !subs.some((sub) => sub.id === input.taskId)) {
        return parent;
      }
      const sub = subs.find((s) => s.id === input.taskId)!;
      const remainingSubs = subs.filter((s) => s.id !== input.taskId);
      if (input.beforeId) {
        const idx = remainingSubs.findIndex((s) => s.id === input.beforeId);
        if (idx >= 0) {
          return {
            ...parent,
            subtasks: [...remainingSubs.slice(0, idx), sub, ...remainingSubs.slice(idx)],
          };
        }
      }
      if (input.afterId) {
        const idx = remainingSubs.findIndex((s) => s.id === input.afterId);
        if (idx >= 0) {
          return {
            ...parent,
            subtasks: [...remainingSubs.slice(0, idx + 1), sub, ...remainingSubs.slice(idx + 1)],
          };
        }
      }
      return { ...parent, subtasks: [...remainingSubs, sub] };
    });
  }

  if (input.parentId && input.parentId.length > 0) {
    const parent = tasks.find((t) => t.id === input.parentId);
    if (!parent) {
      return [...tasks];
    }
    const nestedChild: TaskResource = {
      ...source,
      parent_id: parent.id,
      parent_title: parent.title,
      column_id: parent.column_id,
    };
    return tasks
      .filter((t) => t.id !== source.id)
      .map((t) =>
        t.id === parent.id
          ? {
              ...t,
              subtasks: [...(t.subtasks ?? []), nestedChild],
            }
          : t,
      );
  }

  const targetColumnId = input.columnId ?? source.column_id;
  const crossStage = targetColumnId !== source.column_id;
  const updated: TaskResource = {
    ...source,
    column_id: targetColumnId,
    ...(input.movesIntoDone && !source.completed_at
      ? {
          previous_column_id: source.column_id,
          completed_at: input.nowIso ?? new Date().toISOString(),
        }
      : input.movesOutOfDone && source.completed_at
        ? {
            previous_column_id: undefined,
            completed_at: undefined,
            return_date: undefined,
          }
        : {}),
  };

  const remaining = tasks.filter((t) => t.id !== source.id);

  if (input.beforeId) {
    const idx = remaining.findIndex((t) => t.id === input.beforeId);
    if (idx >= 0) {
      return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
    }
  }
  if (input.afterId) {
    const idx = remaining.findIndex((t) => t.id === input.afterId);
    if (idx >= 0) {
      return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
    }
  }
  if (crossStage) {
    const firstInStage = remaining.findIndex((t) => !t.parent_id && t.column_id === targetColumnId);
    if (firstInStage >= 0) {
      return [...remaining.slice(0, firstInStage), updated, ...remaining.slice(firstInStage)];
    }
    return [updated, ...remaining];
  }
  return [...remaining, updated];
}

export type TaskMutationOutcome<T = TaskResource | void> =
  | { readonly status: 'sent'; readonly data?: T }
  | {
      readonly status: 'queued';
      readonly record: PendingChangeRecord | null;
      readonly records?: readonly PendingChangeRecord[];
      readonly recordsByTaskId?: Readonly<Record<string, PendingChangeRecord>>;
      readonly data?: T;
    }
  | { readonly status: 'offline_blocked'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

export interface TaskMutationRuntimeDeps {
  readonly apiClient: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Optional Tasks read-through store for immediate local lifecycle/eviction projections. */
  readonly tasksStore?: TasksReadThroughStore | null;
  readonly isOffline: boolean;
  readonly queryClient: QueryClient;
}

export async function safeProjectTaskLocalLifecycle(
  tasksStore: TasksReadThroughStore | null | undefined,
  input: ProjectTaskLocalLifecycleInput,
): Promise<void> {
  if (!tasksStore || input.taskIds.length === 0) {
    return;
  }
  try {
    await tasksStore.projectLocalLifecycle(input);
  } catch {
    // Best-effort local store projection; network/queue mutation already succeeded.
  }
}

export async function safeEvictTasks(
  tasksStore: TasksReadThroughStore | null | undefined,
  idsOrRefs: readonly string[],
  options?: EvictTasksOptions,
): Promise<void> {
  if (!tasksStore || (idsOrRefs.length === 0 && !options?.includeTrashed)) {
    return;
  }
  try {
    await tasksStore.evictTasks(idsOrRefs, options);
  } catch {
    // Best-effort local store eviction; server deletion already succeeded.
  }
}

export async function cancelTaskLifecycleQueries(
  queryClient: QueryClient,
  options: {
    readonly cancelLists?: boolean;
    readonly cancelArchive?: boolean;
    readonly cancelTrash?: boolean;
    readonly detailKeys?: readonly string[];
  },
): Promise<void> {
  const cancels: Promise<void>[] = [];
  if (options.cancelLists) {
    cancels.push(queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEYS.listRoot }));
  }
  if (options.cancelArchive) {
    cancels.push(queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEYS.pagedRoot('archive') }));
  }
  if (options.cancelTrash) {
    cancels.push(queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEYS.pagedRoot('trash') }));
  }
  const seenDetailKeys = new Set<string>();
  for (const rawKey of options.detailKeys ?? []) {
    const clean = rawKey.trim();
    if (!clean || seenDetailKeys.has(clean)) {
      continue;
    }
    seenDetailKeys.add(clean);
    cancels.push(queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEYS.detail(clean) }));
  }
  if (cancels.length > 0) {
    await Promise.all(cancels);
  }
}

export function isLikelyTaskNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return (
    err.name === 'TypeError' ||
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timed out') ||
    msg.includes('connection')
  );
}

export function invalidateTasksQueries(
  queryClient: QueryClient,
  options?: { readonly includeTags?: boolean },
): void {
  void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEYS.root });
  if (options?.includeTags) {
    void queryClient.invalidateQueries({ queryKey: ['tags'] });
  }
}

export function patchTaskAcrossListCaches(
  queryClient: QueryClient,
  taskId: string,
  updater: (task: TaskResource) => TaskResource | null,
): void {
  const applyToTask = (item: TaskResource): TaskResource | null => {
    if (item.id === taskId) {
      return updater(item);
    }
    if (item.subtasks && item.subtasks.some((sub) => sub.id === taskId)) {
      const nextSubtasks: TaskResource[] = [];
      for (const sub of item.subtasks) {
        if (sub.id === taskId) {
          const updatedSub = updater(sub);
          if (updatedSub) {
            nextSubtasks.push(updatedSub);
          }
        } else {
          nextSubtasks.push(sub);
        }
      }
      return { ...item, subtasks: nextSubtasks };
    }
    return item;
  };

  queryClient.setQueriesData<readonly TaskResource[]>(
    { queryKey: TASKS_QUERY_KEYS.listRoot },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const next: TaskResource[] = [];
      for (const item of prev) {
        const updated = applyToTask(item);
        if (updated) {
          next.push(updated);
        }
      }
      return next;
    },
  );

  queryClient.setQueriesData<readonly TaskResource[]>(
    { queryKey: TASKS_QUERY_KEYS.linkedRoot },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const next: TaskResource[] = [];
      for (const item of prev) {
        const updated = applyToTask(item);
        if (updated) {
          next.push(updated);
        }
      }
      return next;
    },
  );

  queryClient.setQueriesData<TaskResource | undefined>(
    { queryKey: TASKS_QUERY_KEYS.detailRoot },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const updated = applyToTask(prev);
      return updated ?? prev;
    },
  );
}

export function removeTaskAcrossPagedCaches(
  queryClient: QueryClient,
  view: 'archive' | 'trash',
  taskId: string,
): void {
  queryClient.setQueriesData<InfiniteData<TasksPageResource, string | undefined>>(
    { queryKey: TASKS_QUERY_KEYS.pagedRoot(view) },
    (prev) => {
      if (!prev) {
        return prev;
      }
      return {
        ...prev,
        pages: prev.pages.map((page) => ({
          ...page,
          items: (page.items ?? []).filter((item) => item.id !== taskId),
        })),
      };
    },
  );
}

/**
 * Re-inserts cancelled offline-deleted tasks back into the appropriate in-memory
 * TanStack Query caches without duplicating already-present task IDs:
 * - Archived tasks (`archived_at != null`) return to Archive paged queries and are
 *   never inserted into active view lists (`all` / `today` / `upcoming`).
 * - Active tasks (`archived_at == null`) return to active list queries (re-attaching
 *   nested subtasks under their parent when present).
 */
export function restoreTasksIntoListCaches(
  queryClient: QueryClient,
  tasks: readonly TaskResource[],
): void {
  if (tasks.length === 0) {
    return;
  }
  const activeTasks = tasks.filter((task) => !task.archived_at);
  const archivedTasks = tasks.filter((task) => Boolean(task.archived_at));

  if (activeTasks.length > 0) {
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: TASKS_QUERY_KEYS.listRoot },
      (prev) => {
        if (!prev) {
          return prev;
        }
        const existingIds = new Set<string>();
        for (const item of prev) {
          existingIds.add(item.id);
          for (const sub of item.subtasks ?? []) {
            existingIds.add(sub.id);
          }
        }
        let next = [...prev];
        const topLevelToPrepend: TaskResource[] = [];
        for (const task of activeTasks) {
          if (existingIds.has(task.id)) {
            continue;
          }
          if (task.parent_id && next.some((item) => item.id === task.parent_id)) {
            next = next.map((item) =>
              item.id === task.parent_id
                ? { ...item, subtasks: [...(item.subtasks ?? []), task] }
                : item,
            );
            existingIds.add(task.id);
          } else {
            topLevelToPrepend.push(task);
            existingIds.add(task.id);
          }
        }
        return topLevelToPrepend.length > 0 ? [...topLevelToPrepend, ...next] : next;
      },
    );
  }

  if (archivedTasks.length > 0) {
    queryClient.setQueriesData<InfiniteData<TasksPageResource, string | undefined>>(
      { queryKey: TASKS_QUERY_KEYS.pagedRoot('archive') },
      (prev) => {
        if (!prev) {
          return prev;
        }
        const existingIds = new Set<string>();
        for (const page of prev.pages) {
          for (const item of page.items ?? []) {
            existingIds.add(item.id);
          }
        }
        const toRestore = archivedTasks.filter((task) => !existingIds.has(task.id));
        if (toRestore.length === 0) {
          return prev;
        }
        if (prev.pages.length === 0) {
          return {
            ...prev,
            pages: [{ items: toRestore, has_more: false, next_cursor: null }],
            pageParams: [undefined],
          };
        }
        const [firstPage, ...restPages] = prev.pages;
        return {
          ...prev,
          pages: [
            {
              ...firstPage!,
              items: [...toRestore, ...(firstPage!.items ?? [])],
            },
            ...restPages,
          ],
        };
      },
    );
  }
}

type TaskListLocation =
  | { readonly kind: 'top'; readonly index: number }
  | { readonly kind: 'subtask'; readonly parentId: string; readonly index: number };

interface TaskArchiveLocation {
  readonly pageIndex: number;
  readonly itemIndex: number;
}

interface TaskDetailSubtaskLocation {
  readonly parentId: string;
  readonly index: number;
}

export interface TargetedTaskRemovalSnapshot {
  readonly listByTaskId: ReadonlyMap<string, ReadonlyMap<QueryKey, TaskListLocation>>;
  readonly linkedByTaskId: ReadonlyMap<string, ReadonlyMap<QueryKey, TaskListLocation>>;
  readonly archiveByTaskId: ReadonlyMap<string, ReadonlyMap<QueryKey, TaskArchiveLocation>>;
  readonly detailSubtaskByTaskId: ReadonlyMap<
    string,
    ReadonlyMap<QueryKey, TaskDetailSubtaskLocation>
  >;
}

function recordLocationsInTaskArray(
  queries: readonly [QueryKey, readonly TaskResource[] | undefined][],
  targetIds: ReadonlySet<string>,
): Map<string, Map<QueryKey, TaskListLocation>> {
  const byTaskId = new Map<string, Map<QueryKey, TaskListLocation>>();
  const record = (taskId: string, queryKey: QueryKey, loc: TaskListLocation) => {
    let perKey = byTaskId.get(taskId);
    if (!perKey) {
      perKey = new Map<QueryKey, TaskListLocation>();
      byTaskId.set(taskId, perKey);
    }
    if (!perKey.has(queryKey)) {
      perKey.set(queryKey, loc);
    }
  };
  for (const [queryKey, list] of queries) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i]!;
      if (targetIds.has(item.id)) {
        record(item.id, queryKey, { kind: 'top', index: i });
      }
      if (Array.isArray(item.subtasks)) {
        for (let s = 0; s < item.subtasks.length; s += 1) {
          const sub = item.subtasks[s]!;
          if (targetIds.has(sub.id)) {
            record(sub.id, queryKey, { kind: 'subtask', parentId: item.id, index: s });
          }
        }
      }
    }
  }
  return byTaskId;
}

/**
 * Captures targeted positions of specific tasks across active lists, linked lists,
 * and Archive pages before optimistic removal so rollback re-inserts ONLY failed
 * task(s) without overwriting concurrent unrelated deletions to other tasks.
 */
export function captureTargetedTaskRemovalSnapshot(
  queryClient: QueryClient,
  tasks: readonly TaskResource[],
): TargetedTaskRemovalSnapshot {
  const targetIds = new Set(tasks.map((t) => t.id));
  const listByTaskId = recordLocationsInTaskArray(
    queryClient.getQueriesData<readonly TaskResource[]>({
      queryKey: TASKS_QUERY_KEYS.listRoot,
    }),
    targetIds,
  );
  const linkedByTaskId = recordLocationsInTaskArray(
    queryClient.getQueriesData<readonly TaskResource[]>({
      queryKey: TASKS_QUERY_KEYS.linkedRoot,
    }),
    targetIds,
  );
  const archiveByTaskId = new Map<string, Map<QueryKey, TaskArchiveLocation>>();
  const archiveQueries = queryClient.getQueriesData<
    InfiniteData<TasksPageResource, string | undefined>
  >({
    queryKey: TASKS_QUERY_KEYS.pagedRoot('archive'),
  });
  for (const [queryKey, paged] of archiveQueries) {
    if (!paged || !Array.isArray(paged.pages)) {
      continue;
    }
    for (let p = 0; p < paged.pages.length; p += 1) {
      const items = paged.pages[p]?.items ?? [];
      for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx]!;
        if (!targetIds.has(item.id)) {
          continue;
        }
        let perKey = archiveByTaskId.get(item.id);
        if (!perKey) {
          perKey = new Map<QueryKey, TaskArchiveLocation>();
          archiveByTaskId.set(item.id, perKey);
        }
        if (!perKey.has(queryKey)) {
          perKey.set(queryKey, { pageIndex: p, itemIndex: idx });
        }
      }
    }
  }
  const detailSubtaskByTaskId = new Map<string, Map<QueryKey, TaskDetailSubtaskLocation>>();
  const detailQueries = queryClient.getQueriesData<TaskResource>({
    queryKey: TASKS_QUERY_KEYS.detailRoot,
  });
  for (const [queryKey, parent] of detailQueries) {
    if (!parent || !Array.isArray(parent.subtasks)) {
      continue;
    }
    for (let s = 0; s < parent.subtasks.length; s += 1) {
      const sub = parent.subtasks[s]!;
      if (!targetIds.has(sub.id)) {
        continue;
      }
      let perKey = detailSubtaskByTaskId.get(sub.id);
      if (!perKey) {
        perKey = new Map<QueryKey, TaskDetailSubtaskLocation>();
        detailSubtaskByTaskId.set(sub.id, perKey);
      }
      if (!perKey.has(queryKey)) {
        perKey.set(queryKey, { parentId: parent.id, index: s });
      }
    }
  }
  return { listByTaskId, linkedByTaskId, archiveByTaskId, detailSubtaskByTaskId };
}

function applyTargetedListRollback(
  queryClient: QueryClient,
  byTaskId: ReadonlyMap<string, ReadonlyMap<QueryKey, TaskListLocation>>,
  tasksToRestore: readonly TaskResource[],
): void {
  const insertionsByKey = new Map<
    QueryKey,
    { readonly task: TaskResource; readonly loc: TaskListLocation }[]
  >();
  for (const task of tasksToRestore) {
    const perKey = byTaskId.get(task.id);
    if (!perKey) {
      continue;
    }
    for (const [queryKey, loc] of perKey) {
      let bucket = insertionsByKey.get(queryKey);
      if (!bucket) {
        bucket = [];
        insertionsByKey.set(queryKey, bucket);
      }
      bucket.push({ task, loc });
    }
  }

  for (const [queryKey, entries] of insertionsByKey) {
    queryClient.setQueryData<readonly TaskResource[]>(queryKey, (prev) => {
      if (!prev) {
        return prev;
      }
      const existingIds = new Set<string>();
      for (const item of prev) {
        existingIds.add(item.id);
        for (const sub of item.subtasks ?? []) {
          existingIds.add(sub.id);
        }
      }
      let next = [...prev];
      const topEntries = entries
        .filter(
          (
            e,
          ): e is {
            readonly task: TaskResource;
            readonly loc: { readonly kind: 'top'; readonly index: number };
          } => e.loc.kind === 'top',
        )
        .sort((a, b) => a.loc.index - b.loc.index);
      for (const { task, loc } of topEntries) {
        if (existingIds.has(task.id)) {
          continue;
        }
        const idx = Math.max(0, Math.min(loc.index, next.length));
        next.splice(idx, 0, task);
        existingIds.add(task.id);
      }

      const subEntries = entries
        .filter(
          (
            e,
          ): e is {
            readonly task: TaskResource;
            readonly loc: {
              readonly kind: 'subtask';
              readonly parentId: string;
              readonly index: number;
            };
          } => e.loc.kind === 'subtask',
        )
        .sort((a, b) => a.loc.index - b.loc.index);
      for (const { task, loc } of subEntries) {
        if (existingIds.has(task.id)) {
          continue;
        }
        next = next.map((parent) => {
          if (parent.id !== loc.parentId) {
            return parent;
          }
          const subs = [...(parent.subtasks ?? [])];
          const idx = Math.max(0, Math.min(loc.index, subs.length));
          subs.splice(idx, 0, task);
          return { ...parent, subtasks: subs };
        });
        existingIds.add(task.id);
      }
      return next;
    });
  }
}

export function rollbackTargetedTaskRemoval(
  queryClient: QueryClient,
  snapshot: TargetedTaskRemovalSnapshot,
  tasksToRestore: readonly TaskResource[],
): void {
  if (tasksToRestore.length === 0) {
    return;
  }
  applyTargetedListRollback(queryClient, snapshot.listByTaskId, tasksToRestore);
  applyTargetedListRollback(queryClient, snapshot.linkedByTaskId, tasksToRestore);

  const archiveInsertionsByKey = new Map<
    QueryKey,
    { readonly task: TaskResource; readonly loc: TaskArchiveLocation }[]
  >();
  for (const task of tasksToRestore) {
    const perKey = snapshot.archiveByTaskId.get(task.id);
    if (!perKey) {
      continue;
    }
    for (const [queryKey, loc] of perKey) {
      let bucket = archiveInsertionsByKey.get(queryKey);
      if (!bucket) {
        bucket = [];
        archiveInsertionsByKey.set(queryKey, bucket);
      }
      bucket.push({ task, loc });
    }
  }

  for (const [queryKey, entries] of archiveInsertionsByKey) {
    queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(
      queryKey,
      (prev) => {
        if (!prev || prev.pages.length === 0) {
          return prev;
        }
        const existingIds = new Set<string>();
        for (const page of prev.pages) {
          for (const item of page.items ?? []) {
            existingIds.add(item.id);
          }
        }
        const pages = prev.pages.map((page) => ({
          ...page,
          items: [...(page.items ?? [])],
        }));
        const sorted = [...entries].sort(
          (a, b) => a.loc.pageIndex - b.loc.pageIndex || a.loc.itemIndex - b.loc.itemIndex,
        );
        for (const { task, loc } of sorted) {
          if (existingIds.has(task.id)) {
            continue;
          }
          const pageIdx = Math.max(0, Math.min(loc.pageIndex, pages.length - 1));
          const targetPage = pages[pageIdx]!;
          const itemIdx = Math.max(0, Math.min(loc.itemIndex, targetPage.items.length));
          targetPage.items.splice(itemIdx, 0, task);
          existingIds.add(task.id);
        }
        return { ...prev, pages };
      },
    );
  }

  const detailSubtaskInsertionsByKey = new Map<
    QueryKey,
    { readonly task: TaskResource; readonly loc: TaskDetailSubtaskLocation }[]
  >();
  for (const task of tasksToRestore) {
    const perKey = snapshot.detailSubtaskByTaskId.get(task.id);
    if (!perKey) {
      continue;
    }
    for (const [queryKey, loc] of perKey) {
      let bucket = detailSubtaskInsertionsByKey.get(queryKey);
      if (!bucket) {
        bucket = [];
        detailSubtaskInsertionsByKey.set(queryKey, bucket);
      }
      bucket.push({ task, loc });
    }
  }

  for (const [queryKey, entries] of detailSubtaskInsertionsByKey) {
    queryClient.setQueryData<TaskResource | undefined>(queryKey, (prev) => {
      if (!prev) {
        return prev;
      }
      const matchingEntries = entries
        .filter((e) => e.loc.parentId === prev.id)
        .sort((a, b) => a.loc.index - b.loc.index);
      if (matchingEntries.length === 0) {
        return prev;
      }
      const subs = [...(prev.subtasks ?? [])];
      const existingSubIds = new Set(subs.map((sub) => sub.id));
      let changed = false;
      for (const { task, loc } of matchingEntries) {
        if (existingSubIds.has(task.id)) {
          continue;
        }
        const idx = Math.max(0, Math.min(loc.index, subs.length));
        subs.splice(idx, 0, task);
        existingSubIds.add(task.id);
        changed = true;
      }
      return changed ? { ...prev, subtasks: subs } : prev;
    });
  }
}

export function resolveDoneStageId(queryClient: QueryClient): string | undefined {
  const stageQueries = queryClient.getQueriesData<readonly TaskColumnResource[]>({
    queryKey: TASKS_QUERY_KEYS.stagesRoot,
  });
  for (const [, stages] of stageQueries) {
    const done = stages?.find((s) => s.role === 'done');
    if (done) {
      return done.id;
    }
  }
  return undefined;
}

export function buildTaskQueueTargetId(
  taskId: string,
): { readonly localTaskId: string } | { readonly serverTaskId: string } {
  return isLocalTaskId(taskId) ? { localTaskId: taskId } : { serverTaskId: taskId };
}

export async function executeTaskComplete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<CompleteTaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } = input;
  const doneStageId = resolveDoneStageId(queryClient);
  const completedAt = input.nowIso ?? new Date().toISOString();

  const applyOptimisticComplete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      previous_column_id: prev.column_id,
      column_id: doneStageId ?? prev.column_id,
      completed_at: completedAt,
    }));
  };

  const enqueueOffline = async (
    alreadyOptimisticallyApplied: boolean,
  ): Promise<TaskMutationOutcome<CompleteTaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskComplete(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      isRecurring: Boolean(task.has_recurrence || task.follow),
      expectedDueDate: task.due_date ?? null,
      expectedScheduledDueDate: task.scheduled_due_date ?? null,
      expectedCompletionCount: task.completion_count,
      expectedLastCompletedAt: task.last_completed_at ?? null,
      timezone,
      displayLabel: `Complete "${task.title}"`,
    });
    if (!alreadyOptimisticallyApplied) {
      applyOptimisticComplete();
    }
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  // Repeating and event-following tasks roll forward on completion instead of moving to Done,
  // so skip online optimistic move-to-Done to avoid a jump-to-Done-then-jump-back flicker.
  const shouldOptimisticallyCompleteOnline = !task.has_recurrence && !task.follow;
  const priorTask = task;
  const rollbackOptimisticComplete = () => {
    if (!shouldOptimisticallyCompleteOnline) {
      return;
    }
    patchTaskAcrossListCaches(queryClient, task.id, () => priorTask);
  };
  if (shouldOptimisticallyCompleteOnline) {
    applyOptimisticComplete();
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/complete', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...cleanTask,
      subtasks: cleanTask.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(shouldOptimisticallyCompleteOnline);
    }
    rollbackOptimisticComplete();
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not complete task.',
    };
  }
}

export async function executeTaskUncomplete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly restoreSubtaskIds?: readonly string[];
    readonly expectedCompletionCount?: number;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    restoreSubtaskIds,
    expectedCompletionCount,
    timezone,
    queryClient,
  } = input;

  const applyOptimisticUncomplete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      column_id: prev.previous_column_id ?? prev.column_id,
      completed_at: undefined,
    }));
  };

  const enqueueOffline = async (
    alreadyOptimisticallyApplied: boolean,
  ): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskUncomplete(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      restoreSubtaskIds,
      expectedCompletionCount: expectedCompletionCount ?? task.completion_count,
      timezone,
      displayLabel: `Reopen "${task.title}"`,
    });
    if (!alreadyOptimisticallyApplied) {
      applyOptimisticUncomplete();
    }
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  const priorTask = task;
  const rollbackOptimisticUncomplete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, () => priorTask);
  };
  applyOptimisticUncomplete();

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: restoreSubtaskIds?.length ? { restore_subtask_ids: [...restoreSubtaskIds] } : {},
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(true);
    }
    rollbackOptimisticUncomplete();
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not reopen task.',
    };
  }
}

export async function executeTaskSnooze(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly dueDate: string;
    readonly dueTime?: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    dueDate,
    dueTime,
    timezone,
    queryClient,
  } = input;

  const applyOptimisticSnooze = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      due_date: dueDate,
      ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskSnooze(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      dueDate,
      dueTime,
      timezone,
      displayLabel: `Snooze "${task.title}" to ${dueDate}`,
    });
    applyOptimisticSnooze();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/snooze', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: {
          due_date: dueDate,
          ...(dueTime !== undefined ? { due_time: dueTime } : {}),
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not snooze task.',
    };
  }
}

export async function executeTaskDelete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, queueEngine, stagingStore, tasksStore, isOffline, task, queryClient } = input;
  const detailKeys = [
    task.id,
    ...(task.ref ? [task.ref] : []),
    ...(task.parent_id ? [task.parent_id] : []),
  ];

  const applyOptimisticDelete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
    removeTaskAcrossPagedCaches(queryClient, 'archive', task.id);
  };

  const enqueueOffline = async (
    alreadyOptimisticallyApplied: boolean,
    removalSnapshot?: TargetedTaskRemovalSnapshot,
  ): Promise<TaskMutationOutcome<void>> => {
    if (!queueEngine || !stagingStore) {
      if (alreadyOptimisticallyApplied && removalSnapshot) {
        rollbackTargetedTaskRemoval(queryClient, removalSnapshot, [task]);
        invalidateTasksQueries(queryClient, { includeTags: true });
      }
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    try {
      await cancelTaskLifecycleQueries(queryClient, {
        cancelLists: true,
        cancelArchive: true,
        detailKeys,
      });
      const record = await enqueueTaskDelete(queueEngine, stagingStore, {
        ...buildTaskQueueTargetId(task.id),
        ifMatch: task.etag ?? null,
        displayLabel: `Delete "${task.title}"`,
      });
      if (!alreadyOptimisticallyApplied) {
        applyOptimisticDelete();
      }
      await safeProjectTaskLocalLifecycle(tasksStore, {
        taskIds: [task.id],
        action: 'trash',
      });
      return { status: 'queued', record };
    } catch (err) {
      if (alreadyOptimisticallyApplied && removalSnapshot) {
        rollbackTargetedTaskRemoval(queryClient, removalSnapshot, [task]);
      }
      invalidateTasksQueries(queryClient, { includeTags: true });
      return {
        status: 'error',
        message: err instanceof Error ? err.message : 'Could not delete task.',
      };
    }
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  // Pre-DELETE detachment: cancel in-flight view/detail queries and detach from
  // list/linked/archive caches before sending DELETE, with targeted rollback on error.
  await cancelTaskLifecycleQueries(queryClient, {
    cancelLists: true,
    cancelArchive: true,
    detailKeys,
  });
  const removalSnapshot = captureTargetedTaskRemovalSnapshot(queryClient, [task]);
  applyOptimisticDelete();

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(task.etag ? { header: { 'If-Match': task.etag } } : {}),
        },
      }),
    );
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'trash',
    });
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent' };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(true, removalSnapshot);
    }
    rollbackTargetedTaskRemoval(queryClient, removalSnapshot, [task]);
    invalidateTasksQueries(queryClient, { includeTags: true });
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not delete task.',
    };
  }
}

export async function executeTaskRestore(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    /** Omit `If-Match` when undoing a fresh soft-delete whose 204 bumped server ETag. */
    readonly skipIfMatch?: boolean;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, tasksStore, isOffline, task, skipIfMatch = false, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Restoring a task from Trash requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const restored = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/restore', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(!skipIfMatch && task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    removeTaskAcrossPagedCaches(queryClient, 'trash', task.id);
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'restore',
      preserveArchived: restored?.archived_at !== undefined ? Boolean(restored.archived_at) : true,
    });
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: restored };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not restore task.',
    };
  }
}

export async function executeTaskMove(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly columnId?: string;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly parentId?: string;
    readonly movesIntoDone?: boolean;
    readonly movesOutOfDone?: boolean;
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<CompleteTaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    columnId,
    beforeId,
    afterId,
    parentId,
    movesIntoDone = false,
    movesOutOfDone = false,
    timezone,
    nowIso,
    queryClient,
  } = input;

  const idempotencyKey = newIdempotencyKey();

  const applyOptimisticMove = () => {
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: TASKS_QUERY_KEYS.listRoot },
      (prev) =>
        prev
          ? optimisticallyMoveTaskInListCore(prev, {
              taskId: task.id,
              columnId,
              beforeId,
              afterId,
              parentId,
              movesIntoDone,
              movesOutOfDone,
              nowIso,
            })
          : prev,
    );
    if (task.parent_id && (beforeId || afterId)) {
      queryClient.setQueriesData<TaskResource | undefined>(
        { queryKey: TASKS_QUERY_KEYS.detailRoot },
        (prev) => {
          if (!prev || prev.id !== task.parent_id || !prev.subtasks) {
            return prev;
          }
          const updated = optimisticallyMoveTaskInListCore([prev], {
            taskId: task.id,
            beforeId,
            afterId,
          });
          return updated[0] ?? prev;
        },
      );
    }
  };

  const enqueueOffline = async (
    alreadyOptimisticallyApplied: boolean,
  ): Promise<TaskMutationOutcome<CompleteTaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskMove(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      idempotencyKey,
      ifMatch: task.etag ?? null,
      columnId,
      beforeId,
      afterId,
      parentId,
      movesIntoDone,
      isRecurring: Boolean(task.has_recurrence || task.follow),
      expectedDueDate: task.due_date ?? null,
      expectedScheduledDueDate: task.scheduled_due_date ?? null,
      expectedCompletionCount: task.completion_count,
      expectedLastCompletedAt: task.last_completed_at ?? null,
      timezone,
      displayLabel: parentId ? `Make "${task.title}" a subtask` : `Move "${task.title}"`,
    });
    if (!alreadyOptimisticallyApplied) {
      applyOptimisticMove();
    }
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  const priorSnapshots = queryClient.getQueriesData<readonly TaskResource[]>({
    queryKey: TASKS_QUERY_KEYS.listRoot,
  });
  const rollbackOptimisticMove = () => {
    for (const [key, data] of priorSnapshots) {
      queryClient.setQueryData(key, data);
    }
  };
  applyOptimisticMove();

  try {
    const moved = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/move', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': idempotencyKey,
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: {
          ...(columnId !== undefined ? { column_id: columnId } : {}),
          ...(beforeId !== undefined ? { before_id: beforeId } : {}),
          ...(afterId !== undefined ? { after_id: afterId } : {}),
          ...(parentId !== undefined ? { parent_id: parentId } : {}),
        },
      }),
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: moved };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(true);
    }
    rollbackOptimisticMove();
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not move task.',
    };
  }
}

export async function executeTaskCreate(
  input: TaskMutationRuntimeDeps & {
    readonly title: string;
    readonly description?: string;
    readonly columnId?: string;
    readonly parentId?: string;
    readonly priority?: TaskPriority;
    readonly dueDate?: string;
    readonly dueTime?: string;
    readonly startDate?: string;
    readonly recurrence?: TaskRecurrenceInputPayload;
    readonly reminder?: TaskReminderInputPayload;
    readonly follow?: TaskFollowInputPayload;
    readonly tags?: readonly string[];
    readonly links?: readonly TaskLinkInputPayload[];
    readonly waitingOn?: readonly TaskWaitingOnInputPayload[];
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    title,
    description,
    columnId,
    parentId,
    priority,
    dueDate,
    dueTime,
    startDate,
    recurrence,
    reminder,
    follow,
    tags,
    links,
    waitingOn,
    timezone,
    nowIso,
    queryClient,
  } = input;

  const trimmedTitle = title.trim();
  if (!trimmedTitle) {
    return { status: 'error', message: 'Enter a task title.' };
  }
  const normalizedTags = normalizeTagList(tags);
  const idempotencyKey = newIdempotencyKey();

  const resolveInboxOrFirstStageId = (): string => {
    if (columnId) {
      return columnId;
    }
    const stageQueries = queryClient.getQueriesData<readonly TaskColumnResource[]>({
      queryKey: TASKS_QUERY_KEYS.stagesRoot,
    });
    for (const [, list] of stageQueries) {
      const inbox = list?.find((s) => s.role === 'inbox') ?? list?.[0];
      if (inbox) {
        return inbox.id;
      }
    }
    return '';
  };

  const insertCreatedIntoCaches = (created: TaskResource) => {
    if (parentId) {
      patchTaskAcrossListCaches(queryClient, parentId, (parent) => ({
        ...parent,
        subtasks: [...(parent.subtasks ?? []), created],
      }));
      return;
    }
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: TASKS_QUERY_KEYS.listView('all') },
      (prev) => (prev ? [created, ...prev] : [created]),
    );
    const matchingTargets = new Set<string>();
    for (const link of created.links ?? []) {
      if (link.target_id.trim()) {
        matchingTargets.add(`${link.kind}:${link.target_id.trim()}`);
      }
    }
    for (const blocker of created.waiting_on ?? []) {
      if (blocker.kind === 'contact' && blocker.target_id.trim()) {
        matchingTargets.add(`contact:${blocker.target_id.trim()}`);
      }
    }
    for (const entry of matchingTargets) {
      const sep = entry.indexOf(':');
      const kind = entry.slice(0, sep) as TaskLinkKind;
      const targetId = entry.slice(sep + 1);
      queryClient.setQueryData<readonly TaskResource[]>(
        TASKS_QUERY_KEYS.linked(kind, targetId),
        (prev) => {
          if (!prev) return [created];
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
      queryClient.setQueriesData<readonly TaskResource[]>(
        {
          queryKey: TASKS_QUERY_KEYS.linkedMultiRoot(kind),
          predicate: (query) => doesMultiLinkedQueryContainTarget(query.queryKey, kind, targetId),
        },
        (prev) => {
          if (!prev) return prev;
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
    }
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const resolvedColumnId = resolveInboxOrFirstStageId();
    const res = await enqueueTaskCreate(queueEngine, stagingStore, {
      idempotencyKey,
      ...(parentId && isLocalTaskId(parentId) ? { localParentTaskId: parentId } : {}),
      task: {
        title: trimmedTitle,
        ...(description ? { description } : {}),
        ...(parentId && !isLocalTaskId(parentId) ? { parent_id: parentId } : {}),
        ...(resolvedColumnId && !parentId ? { column_id: resolvedColumnId } : {}),
        ...(priority ? { priority } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(dueDate && dueTime ? { due_time: dueTime } : {}),
        ...(startDate ? { start_date: startDate } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(reminder ? { reminder } : {}),
        ...(follow ? { follow } : {}),
        ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
        ...(links && links.length > 0 ? { links } : {}),
        ...(waitingOn && waitingOn.length > 0 ? { waiting_on: waitingOn } : {}),
      },
      timezone,
      displayLabel: parentId ? `Add subtask "${trimmedTitle}"` : `Create "${trimmedTitle}"`,
    });
    const ts = nowIso ?? new Date().toISOString();
    const followLead =
      follow && typeof follow.show_days_before === 'number' && follow.show_days_before > 0
        ? follow.show_days_before
        : undefined;
    const computedStartDate =
      startDate ??
      (dueDate && followLead !== undefined ? addCivilDays(dueDate, -followLead) : undefined);
    const optimisticTask: TaskResource = {
      id: res.localTaskId,
      task_number: 0,
      ref: 'T-NEW',
      column_id: resolvedColumnId,
      ...(parentId ? { parent_id: parentId } : {}),
      title: trimmedTitle,
      description: description ?? '',
      priority: priority ?? 'none',
      position: '0',
      has_recurrence: Boolean(recurrence && recurrence.frequency !== 'none'),
      ...(dueDate ? { due_date: dueDate } : {}),
      ...(dueDate && dueTime ? { due_time: dueTime } : {}),
      ...(computedStartDate ? { start_date: computedStartDate } : {}),
      ...(follow && follow.kind !== 'none'
        ? {
            follow: {
              kind: follow.kind,
              ...(typeof follow.event_id === 'string' ? { event_id: follow.event_id } : {}),
              ...(typeof follow.contact_id === 'string' ? { contact_id: follow.contact_id } : {}),
              ...(followLead !== undefined ? { show_days_before: followLead } : {}),
            },
          }
        : {}),
      ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
      ...(links && links.length > 0
        ? {
            links: links.map((l) => ({
              kind: l.kind,
              target_id: l.target_id,
              title: l.target_id,
              status: 'live' as const,
            })),
          }
        : {}),
      ...(waitingOn && waitingOn.length > 0
        ? {
            is_blocked: true,
            waiting_on: waitingOn.map((w) => ({
              kind: w.kind,
              target_id: w.target_id ?? w.label ?? '',
              label: w.label ?? w.target_id ?? '',
              status: 'live' as const,
            })),
          }
        : {}),
      created_at: ts,
      updated_at: ts,
      version: 1,
      etag: '',
    };
    insertCreatedIntoCaches(optimisticTask);
    return { status: 'queued', record: res.record, data: optimisticTask };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const created = requireData(
      await apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone },
          header: { 'Idempotency-Key': idempotencyKey },
        },
        body: {
          title: trimmedTitle,
          ...(description ? { description } : {}),
          ...(parentId ? { parent_id: parentId } : {}),
          ...(columnId && !parentId ? { column_id: columnId } : {}),
          ...(priority ? { priority } : {}),
          ...(dueDate ? { due_date: dueDate } : {}),
          ...(dueDate && dueTime ? { due_time: dueTime } : {}),
          ...(startDate ? { start_date: startDate } : {}),
          ...(recurrence
            ? {
                recurrence: {
                  frequency: recurrence.frequency,
                  ...(recurrence.interval !== undefined ? { interval: recurrence.interval } : {}),
                  ...(recurrence.weekdays !== undefined
                    ? { weekdays: recurrence.weekdays ? [...recurrence.weekdays] : null }
                    : {}),
                  ...(recurrence.show_days_before_due !== undefined &&
                  recurrence.show_days_before_due !== null
                    ? { show_days_before_due: recurrence.show_days_before_due }
                    : {}),
                },
              }
            : {}),
          ...(reminder
            ? {
                reminder: {
                  kind: reminder.kind as NonNullable<
                    components['schemas']['CreateTaskInputBody']['reminder']
                  >['kind'],
                  ...(typeof reminder.offset_minutes === 'number'
                    ? { offset_minutes: reminder.offset_minutes }
                    : {}),
                  ...(typeof reminder.time === 'string' ? { time: reminder.time } : {}),
                },
              }
            : {}),
          ...(follow
            ? {
                follow: {
                  kind: follow.kind,
                  ...(typeof follow.event_id === 'string' ? { event_id: follow.event_id } : {}),
                  ...(typeof follow.contact_id === 'string'
                    ? { contact_id: follow.contact_id }
                    : {}),
                  ...(typeof follow.show_days_before === 'number'
                    ? { show_days_before: follow.show_days_before }
                    : typeof follow.show_days_before_due === 'number'
                      ? { show_days_before: follow.show_days_before_due }
                      : {}),
                },
              }
            : {}),
          ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
          ...(links && links.length > 0 ? { links: [...links] } : {}),
          ...(waitingOn && waitingOn.length > 0 ? { waiting_on: [...waitingOn] } : {}),
        },
      }),
    );
    insertCreatedIntoCaches(created);
    invalidateTasksQueries(queryClient, { includeTags: normalizedTags.length > 0 });
    return { status: 'sent', data: created };
  } catch (err) {
    if (isLikelyTaskNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not create task.',
    };
  }
}
