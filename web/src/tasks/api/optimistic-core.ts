import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { getActiveUserCacheStore, isSyncLeaderForUser } from '../../cache/active-store';
import { invalidateTaskSurfaces, type InvalidateTaskSurfacesOptions } from './cache';
import { isTaskEffectivelyDone } from './format';
import type { Task, TaskColumn, TaskCounts, TasksPageResult } from './types';

export const OPTIMISTIC_TASK_ID_PREFIX = 'optimistic-task-';

export function isOptimisticTaskID(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.startsWith(OPTIMISTIC_TASK_ID_PREFIX);
}

export interface TaskLedger {
  nextSeq: number;
  latestSeqByID: Map<string, number>;
  inFlightByID: Map<string, number>;
  baselineByID: Map<string, CapturedItemState>;
  appliedCountsDeltaByID: Map<string, TaskCounts>;
  taskChains: Map<string, Promise<Task | undefined>>;
  totalInFlight: number;
  pendingInvalidation: InvalidateTaskSurfacesOptions | null;
}

const ledgersByClient = new WeakMap<QueryClient, Map<string, TaskLedger>>();

export function getTaskLedger(queryClient: QueryClient, userID: string): TaskLedger {
  let byUser = ledgersByClient.get(queryClient);
  if (!byUser) {
    byUser = new Map();
    ledgersByClient.set(queryClient, byUser);
  }
  let ledger = byUser.get(userID);
  if (!ledger) {
    ledger = {
      nextSeq: 0,
      latestSeqByID: new Map(),
      inFlightByID: new Map(),
      baselineByID: new Map(),
      appliedCountsDeltaByID: new Map(),
      taskChains: new Map(),
      totalInFlight: 0,
      pendingInvalidation: null,
    };
    byUser.set(userID, ledger);
  }
  return ledger;
}

/**
 * Serializes network mutations targeting the same Task ID so rapid back-to-back
 * edits (e.g. check then immediately uncheck) chain the server's new ETag instead
 * of tripping 412 Precondition Failed.
 */
export function enqueueTaskMutation<T>(
  queryClient: QueryClient,
  userID: string,
  taskID: string,
  run: (latestServerTask?: Task) => Promise<{ result: T; settledTask?: Task }>,
): Promise<T> {
  const ledger = getTaskLedger(queryClient, userID);
  const prev = ledger.taskChains.get(taskID);
  const exec = (async () => {
    const prevTask = prev ? await prev.catch(() => undefined) : undefined;
    try {
      return await run(prevTask);
    } catch (err) {
      throw Object.assign(err as object, { __prevSettledTask: prevTask });
    }
  })();
  const chainPromise = exec.then(
    (out) => out.settledTask,
    (err: { __prevSettledTask?: Task }) => err?.__prevSettledTask,
  );
  ledger.taskChains.set(taskID, chainPromise);
  void chainPromise.finally(() => {
    if (ledger.taskChains.get(taskID) === chainPromise) {
      ledger.taskChains.delete(taskID);
    }
  });
  return exec.then((out) => out.result);
}

function mergeInvalidationOpts(
  prev: InvalidateTaskSurfacesOptions | null,
  next: InvalidateTaskSurfacesOptions | undefined,
): InvalidateTaskSurfacesOptions | null {
  if (!next) return prev;
  if (!prev) return { ...next };
  return {
    tags: prev.tags || next.tags,
    eventDeletedNotices: prev.eventDeletedNotices || next.eventDeletedNotices,
    followKind: next.followKind ?? prev.followKind,
  };
}

export interface OptimisticSession {
  readonly seq: number;
  readonly entityIDs: readonly string[];
  readonly ledger: TaskLedger;
  isLatest: (id: string) => boolean;
  finish: (invalidateOpts?: InvalidateTaskSurfacesOptions) => void;
}

export interface TaskOptimisticTransaction<TCommit = Task> {
  readonly seq: number;
  readonly entityIDs: readonly string[];
  commit: (serverResult: TCommit, invalidateOpts?: InvalidateTaskSurfacesOptions) => void;
  rollback: (invalidateOpts?: InvalidateTaskSurfacesOptions) => void;
}

export function beginTaskOptimisticSession(
  queryClient: QueryClient,
  userID: string,
  entityIDs: readonly string[],
): OptimisticSession {
  void queryClient.cancelQueries({ queryKey: ['tasks', userID] });
  const ledger = getTaskLedger(queryClient, userID);
  const seq = ++ledger.nextSeq;
  const uniqueIDs = [...new Set(entityIDs.filter(Boolean))];
  ledger.totalInFlight += 1;
  for (const id of uniqueIDs) {
    ledger.latestSeqByID.set(id, seq);
    ledger.inFlightByID.set(id, (ledger.inFlightByID.get(id) ?? 0) + 1);
  }
  let finished = false;
  return {
    seq,
    entityIDs: uniqueIDs,
    ledger,
    isLatest: (id: string) => ledger.latestSeqByID.get(id) === seq,
    finish: (invalidateOpts?: InvalidateTaskSurfacesOptions) => {
      if (finished) return;
      finished = true;
      ledger.totalInFlight = Math.max(0, ledger.totalInFlight - 1);
      for (const id of uniqueIDs) {
        const nextCount = (ledger.inFlightByID.get(id) ?? 1) - 1;
        if (nextCount <= 0) {
          ledger.inFlightByID.delete(id);
          ledger.latestSeqByID.delete(id);
          ledger.baselineByID.delete(id);
          ledger.appliedCountsDeltaByID.delete(id);
        } else {
          ledger.inFlightByID.set(id, nextCount);
        }
      }
      if (invalidateOpts) {
        ledger.pendingInvalidation = mergeInvalidationOpts(
          ledger.pendingInvalidation,
          invalidateOpts,
        );
      }
      if (ledger.totalInFlight === 0 && ledger.pendingInvalidation) {
        const toRun = ledger.pendingInvalidation;
        ledger.pendingInvalidation = null;
        invalidateTaskSurfaces(queryClient, userID, toRun);
      }
    },
  };
}

/**
 * Records the server-confirmed pre-optimistic baseline for every ID that does
 * not already have an active in-flight baseline, and accumulates optimistic
 * counts deltas so rolling back two overlapping failed mutations restores the
 * true server-confirmed state instead of an intermediate failed optimistic value.
 */
export function recordBaselineAndCountsDelta(
  ledger: TaskLedger,
  captured: ReadonlyMap<string, CapturedItemState>,
): void {
  for (const [id, entry] of captured.entries()) {
    if (!ledger.baselineByID.has(id)) {
      ledger.baselineByID.set(id, entry);
    }
    const prevDelta = ledger.appliedCountsDeltaByID.get(id) ?? zeroCounts();
    ledger.appliedCountsDeltaByID.set(id, addCounts(prevDelta, entry.countsDelta));
  }
}

/**
 * Updates the stored baseline when an earlier mutation commits while a newer
 * overlapping mutation on the same task is still in flight, so if the newer
 * mutation fails it rolls back to the newly confirmed server state.
 */
export function updateCommittedBaseline(ledger: TaskLedger, committed: Task, today: string): void {
  const existing = ledger.baselineByID.get(committed.id);
  if (!existing) return;
  const prevBefore = existing.beforeTask;
  const committedMerged = prevBefore ? mergeTaskSubtasks(prevBefore, committed) : committed;
  const replacedLists = existing.lists.map((l) => ({
    ...l,
    item: l.item.id === committed.id ? mergeTaskSubtasks(l.item, committed) : l.item,
  }));
  const replacedPaged = existing.paged.map((p) => ({
    ...p,
    item: p.item.id === committed.id ? mergeTaskSubtasks(p.item, committed) : p.item,
  }));
  const replacedDetails = existing.details.map((d) => ({
    ...d,
    task:
      d.task.id === committed.id
        ? mergeTaskSubtasks(d.task, committed)
        : d.isParentOfTarget && d.task.subtasks?.length
          ? {
              ...d.task,
              subtasks: d.task.subtasks.map((s) => (s.id === committed.id ? committed : s)),
            }
          : d.task,
  }));
  const committedDelta = diffCounts(
    taskTreeCountsContribution(committedMerged, today),
    taskTreeCountsContribution(prevBefore, today),
  );
  const prevApplied = ledger.appliedCountsDeltaByID.get(committed.id) ?? zeroCounts();
  ledger.appliedCountsDeltaByID.set(committed.id, diffCounts(prevApplied, committedDelta));
  ledger.baselineByID.set(committed.id, {
    ...existing,
    beforeTask: committedMerged,
    lists: replacedLists,
    paged: replacedPaged,
    details: replacedDetails,
  });
}

function taskSearchText(task: Task): string {
  return [task.title, task.description, ...(task.tags ?? [])].filter(Boolean).join(' ').trim();
}

export function syncTaskRecordsToIDB(userID: string, tasks: readonly Task[]): void {
  const store = getActiveUserCacheStore();
  if (!store || store.userID !== userID || store.isDisabled() || !isSyncLeaderForUser(userID))
    return;
  const realTasks = tasks.filter((t) => !isOptimisticTaskID(t.id));
  if (realTasks.length === 0) return;
  const records = realTasks.map((task) => ({
    app: 'tasks' as const,
    entityType: 'task',
    id: task.id,
    tier: 'core_metadata' as const,
    data: task,
    searchText: taskSearchText(task),
  }));
  void store.putRecords(records, store.getGeneration()).catch(() => undefined);
}

export function deleteTaskRecordsFromIDB(userID: string, ids: readonly string[]): void {
  const store = getActiveUserCacheStore();
  if (!store || store.userID !== userID || store.isDisabled() || !isSyncLeaderForUser(userID))
    return;
  const gen = store.getGeneration();
  for (const id of ids) {
    if (isOptimisticTaskID(id)) continue;
    void store.deleteRecord('tasks', 'task', id, gen).catch(() => undefined);
  }
}

export function mergeTaskSubtasks(prev: Task, updated: Task): Task {
  return { ...updated, subtasks: updated.subtasks ?? prev.subtasks };
}

export function getCachedColumns(queryClient: QueryClient, userID: string): TaskColumn[] {
  const entries = queryClient.getQueriesData<TaskColumn[]>({
    queryKey: ['tasks', userID, 'columns'],
  });
  for (const [, cols] of entries) {
    if (Array.isArray(cols) && cols.length > 0) return cols;
  }
  return [];
}

export function findColumnByRole(
  columns: readonly TaskColumn[],
  role: TaskColumn['role'],
): TaskColumn | undefined {
  return columns.find((col) => col.role === role);
}

export function findColumnByID(
  columns: readonly TaskColumn[],
  id: string | undefined,
): TaskColumn | undefined {
  if (!id) return undefined;
  return columns.find((col) => col.id === id);
}

function taskMatchesTagFilters(
  tags: readonly string[] | null | undefined,
  filterTags: readonly string[],
): boolean {
  if (filterTags.length === 0) return true;
  if (!tags || tags.length === 0) return false;
  return tags.some((raw) => {
    const lower = raw.toLowerCase();
    return filterTags.some((f) => {
      const target = f.toLowerCase();
      return lower === target || lower.startsWith(`${target}/`);
    });
  });
}

export function zeroCounts(): TaskCounts {
  return {
    due_today_count: 0,
    overdue_count: 0,
    today_count: 0,
    upcoming_count: 0,
  };
}

export function addCounts(a: TaskCounts, b: TaskCounts): TaskCounts {
  return {
    due_today_count: a.due_today_count + b.due_today_count,
    overdue_count: a.overdue_count + b.overdue_count,
    today_count: a.today_count + b.today_count,
    upcoming_count: a.upcoming_count + b.upcoming_count,
  };
}

function isOptimisticUpcomingTask(
  task: Task,
  today: string,
  keepRecurringInUpcoming = false,
): boolean {
  if (!task.completed_at) {
    return Boolean(task.start_date && task.start_date > today);
  }
  if (task.return_date && task.return_date > today) {
    return true;
  }
  return Boolean(
    keepRecurringInUpcoming &&
    task.start_date &&
    task.start_date > today &&
    (task.has_recurrence || task.follow?.kind === 'birthday' || task.follow?.repeating),
  );
}

export function singleTaskCountsContribution(
  task: Task | undefined,
  today: string,
  options?: { readonly keepRecurringInUpcoming?: boolean },
): TaskCounts {
  if (!task || task.deleted_at || task.archived_at) return zeroCounts();
  const done = isTaskEffectivelyDone(task, today);
  const overdue = !done && Boolean(task.due_date && task.due_date < today) ? 1 : 0;
  const dueToday = !done && Boolean(task.due_date && task.due_date === today) ? 1 : 0;
  const upcoming = isOptimisticUpcomingTask(task, today, options?.keepRecurringInUpcoming) ? 1 : 0;
  return {
    due_today_count: dueToday,
    overdue_count: overdue,
    today_count: overdue + dueToday,
    upcoming_count: upcoming,
  };
}

export function taskTreeCountsContribution(
  task: Task | undefined,
  today: string,
  excludeSubtaskIDs?: ReadonlySet<string>,
  options?: { readonly keepRecurringInUpcoming?: boolean },
): TaskCounts {
  const base = singleTaskCountsContribution(task, today, options);
  if (!task || !task.subtasks || task.subtasks.length === 0) return base;
  let { due_today_count, overdue_count, today_count, upcoming_count } = base;
  for (const sub of task.subtasks) {
    if (excludeSubtaskIDs?.has(sub.id)) continue;
    const c = singleTaskCountsContribution(sub, today, options);
    due_today_count += c.due_today_count;
    overdue_count += c.overdue_count;
    today_count += c.today_count;
    upcoming_count += c.upcoming_count;
  }
  return { due_today_count, overdue_count, today_count, upcoming_count };
}

export function diffCounts(after: TaskCounts, before: TaskCounts): TaskCounts {
  return {
    due_today_count: after.due_today_count - before.due_today_count,
    overdue_count: after.overdue_count - before.overdue_count,
    today_count: after.today_count - before.today_count,
    upcoming_count: after.upcoming_count - before.upcoming_count,
  };
}

export function negateCounts(delta: TaskCounts): TaskCounts {
  return {
    due_today_count: -delta.due_today_count,
    overdue_count: -delta.overdue_count,
    today_count: -delta.today_count,
    upcoming_count: -delta.upcoming_count,
  };
}

function isNonZeroDelta(delta: TaskCounts): boolean {
  return (
    delta.due_today_count !== 0 ||
    delta.overdue_count !== 0 ||
    delta.today_count !== 0 ||
    delta.upcoming_count !== 0
  );
}

export function applyCountsDelta(
  queryClient: QueryClient,
  userID: string,
  delta: TaskCounts,
): void {
  if (!isNonZeroDelta(delta)) return;
  queryClient.setQueriesData<TaskCounts>({ queryKey: ['tasks', userID, 'counts'] }, (prev) => {
    if (!prev) return prev;
    return {
      due_today_count: Math.max(0, prev.due_today_count + delta.due_today_count),
      overdue_count: Math.max(0, prev.overdue_count + delta.overdue_count),
      today_count: Math.max(0, prev.today_count + delta.today_count),
      upcoming_count: Math.max(0, prev.upcoming_count + delta.upcoming_count),
    };
  });
}

export interface CapturedListEntry {
  readonly queryKey: QueryKey;
  readonly item: Task;
  readonly index: number;
  readonly parentID?: string;
}

export interface CapturedPagedEntry {
  readonly queryKey: QueryKey;
  readonly pageIndex: number;
  readonly item: Task;
  readonly index: number;
}

export interface CapturedDetailEntry {
  readonly queryKey: QueryKey;
  readonly task: Task;
  readonly isParentOfTarget: boolean;
}

export interface CapturedItemState {
  readonly id: string;
  readonly beforeTask?: Task;
  readonly lists: CapturedListEntry[];
  readonly paged: CapturedPagedEntry[];
  readonly details: CapturedDetailEntry[];
  countsDelta: TaskCounts;
}

export function getAllTaskListQueryEntries(
  queryClient: QueryClient,
  userID: string,
): Array<[QueryKey, Task[] | undefined]> {
  return [
    ...queryClient.getQueriesData<Task[]>({ queryKey: ['tasks', userID, 'list'] }),
    ...queryClient.getQueriesData<Task[]>({ queryKey: ['tasks', userID, 'calendar'] }),
    ...queryClient.getQueriesData<Task[]>({ queryKey: ['tasks', userID, 'linked'] }),
    ...queryClient.getQueriesData<Task[]>({ queryKey: ['task-event-deleted-notices', userID] }),
  ];
}

export function captureItemsState(
  queryClient: QueryClient,
  userID: string,
  targetIDs: readonly string[],
  fallbackTasks?: ReadonlyMap<string, Task>,
): Map<string, CapturedItemState> {
  const idSet = new Set(targetIDs);
  const map = new Map<string, CapturedItemState>();
  for (const id of idSet) {
    map.set(id, {
      id,
      beforeTask: fallbackTasks?.get(id),
      lists: [],
      paged: [],
      details: [],
      countsDelta: zeroCounts(),
    });
  }

  for (const [queryKey, items] of getAllTaskListQueryEntries(queryClient, userID)) {
    if (!Array.isArray(items)) continue;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (idSet.has(item.id)) {
        const entry = map.get(item.id)!;
        entry.lists.push({ queryKey, item, index: i });
        if (!entry.beforeTask || (item.subtasks && !entry.beforeTask.subtasks)) {
          (entry as { beforeTask?: Task }).beforeTask = item;
        }
      }
      if (item.subtasks?.length) {
        for (let j = 0; j < item.subtasks.length; j += 1) {
          const sub = item.subtasks[j]!;
          if (idSet.has(sub.id)) {
            const entry = map.get(sub.id)!;
            entry.lists.push({ queryKey, item: sub, index: j, parentID: item.id });
            if (!entry.beforeTask) {
              (entry as { beforeTask?: Task }).beforeTask = sub;
            }
          }
        }
      }
    }
  }

  for (const [queryKey, data] of queryClient.getQueriesData<InfiniteData<TasksPageResult>>({
    queryKey: ['tasks', userID, 'paged'],
  })) {
    if (!data?.pages) continue;
    for (let p = 0; p < data.pages.length; p += 1) {
      const pageItems = data.pages[p]?.items;
      if (!Array.isArray(pageItems)) continue;
      for (let i = 0; i < pageItems.length; i += 1) {
        const item = pageItems[i]!;
        if (idSet.has(item.id)) {
          const entry = map.get(item.id)!;
          entry.paged.push({ queryKey, pageIndex: p, item, index: i });
          if (!entry.beforeTask) {
            (entry as { beforeTask?: Task }).beforeTask = item;
          }
        }
      }
    }
  }

  for (const [queryKey, task] of queryClient.getQueriesData<Task>({
    queryKey: ['tasks', userID, 'detail'],
  })) {
    if (!task) continue;
    if (idSet.has(task.id)) {
      const entry = map.get(task.id)!;
      entry.details.push({ queryKey, task, isParentOfTarget: false });
      if (!entry.beforeTask || (task.subtasks && !entry.beforeTask.subtasks)) {
        (entry as { beforeTask?: Task }).beforeTask = task;
      }
    }
    if (task.subtasks?.length) {
      for (const sub of task.subtasks) {
        if (idSet.has(sub.id)) {
          const entry = map.get(sub.id)!;
          entry.details.push({ queryKey, task, isParentOfTarget: true });
          if (!entry.beforeTask) {
            (entry as { beforeTask?: Task }).beforeTask = sub;
          }
        }
      }
    }
  }

  return map;
}

function sameKey(a: QueryKey, b: QueryKey): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Merges a restored parent task with any subtasks that were superseded by a
 * newer mutation (so rolling back a parent never clobbers a newer subtask edit).
 */
function mergeParentKeepingNewerSubtasks(
  restoredParent: Task,
  currentParent: Task | undefined,
  isLatest: (id: string) => boolean,
): Task {
  if (!currentParent?.subtasks?.length) return restoredParent;
  const currentByID = new Map(currentParent.subtasks.map((s) => [s.id, s]));
  const baseSubs = restoredParent.subtasks ?? [];
  const mergedSubs: Task[] = [];
  const seen = new Set<string>();
  for (const sub of baseSubs) {
    seen.add(sub.id);
    if (!isLatest(sub.id)) {
      const live = currentByID.get(sub.id);
      if (live) {
        mergedSubs.push(live);
      }
      // If live subtask was removed by a newer delete/archive, do not resurrect it.
      continue;
    }
    mergedSubs.push(sub);
  }
  // Preserve any newly created subtask that wasn't in restoredParent.
  for (const live of currentParent.subtasks) {
    if (!seen.has(live.id) && !isLatest(live.id)) {
      mergedSubs.push(live);
    }
  }
  return { ...restoredParent, subtasks: mergedSubs };
}

export function rollbackCapturedItems(
  queryClient: QueryClient,
  userID: string,
  captured: ReadonlyMap<string, CapturedItemState>,
  session: OptimisticSession,
  options?: {
    removeInsertedIDs?: readonly string[];
  },
): void {
  const { isLatest, ledger } = session;
  // Prefer the true server-confirmed baseline stored on the ledger so two
  // overlapping failed mutations never restore an intermediate unsaved value.
  const toRestore: CapturedItemState[] = [];
  for (const [id, entry] of captured.entries()) {
    if (!isLatest(id)) continue;
    toRestore.push(ledger.baselineByID.get(id) ?? entry);
  }
  const restoreIDs = new Set(toRestore.map((c) => c.id));
  const removeIDs = new Set((options?.removeInsertedIDs ?? []).filter((id) => isLatest(id)));

  if (removeIDs.size > 0 || restoreIDs.size > 0) {
    for (const [queryKey, items] of getAllTaskListQueryEntries(queryClient, userID)) {
      if (!Array.isArray(items)) continue;
      const capturedTopHere = new Set<string>();
      for (const entry of toRestore) {
        if (entry.lists.some((l) => !l.parentID && sameKey(l.queryKey, queryKey))) {
          capturedTopHere.add(entry.id);
        }
      }
      let changed = false;
      const filtered: Task[] = [];
      for (const item of items) {
        if (removeIDs.has(item.id) || (restoreIDs.has(item.id) && !capturedTopHere.has(item.id))) {
          changed = true;
          continue;
        }
        if (item.subtasks?.length) {
          const nextSubs = item.subtasks.filter((sub) => !removeIDs.has(sub.id));
          if (nextSubs.length !== item.subtasks.length) {
            changed = true;
            filtered.push({ ...item, subtasks: nextSubs });
            continue;
          }
        }
        filtered.push(item);
      }
      if (changed) {
        queryClient.setQueryData<Task[]>(queryKey, filtered);
      }
    }
  }

  const listRestoresByKey = new Map<string, { queryKey: QueryKey; entries: CapturedListEntry[] }>();
  for (const entry of toRestore) {
    for (const listEntry of entry.lists) {
      const k = JSON.stringify(listEntry.queryKey);
      const bucket = listRestoresByKey.get(k) ?? { queryKey: listEntry.queryKey, entries: [] };
      bucket.entries.push(listEntry);
      listRestoresByKey.set(k, bucket);
    }
  }

  for (const { queryKey, entries } of listRestoresByKey.values()) {
    queryClient.setQueryData<Task[]>(queryKey, (current) => {
      if (!Array.isArray(current)) return current;
      const next = [...current];
      const topEntries = entries.filter((e) => !e.parentID).sort((a, b) => a.index - b.index);
      for (const e of topEntries) {
        const existingIdx = next.findIndex((t) => t.id === e.item.id);
        const existingLive = existingIdx >= 0 ? next[existingIdx] : undefined;
        if (existingIdx >= 0) {
          next.splice(existingIdx, 1);
        }
        const restoredItem = mergeParentKeepingNewerSubtasks(e.item, existingLive, isLatest);
        const insertAt = Math.min(Math.max(0, e.index), next.length);
        next.splice(insertAt, 0, restoredItem);
      }
      const subEntries = entries
        .filter((e) => Boolean(e.parentID))
        .sort((a, b) => a.index - b.index);
      for (const e of subEntries) {
        const parentIdx = next.findIndex((t) => t.id === e.parentID);
        if (parentIdx < 0) continue;
        const parent = next[parentIdx]!;
        const subs = [...(parent.subtasks ?? [])];
        const existingIdx = subs.findIndex((s) => s.id === e.item.id);
        if (existingIdx >= 0) {
          subs.splice(existingIdx, 1);
        }
        const insertAt = Math.min(Math.max(0, e.index), subs.length);
        subs.splice(insertAt, 0, e.item);
        next[parentIdx] = { ...parent, subtasks: subs };
      }
      return next;
    });
  }

  const pagedRestoresByKey = new Map<
    string,
    { queryKey: QueryKey; entries: CapturedPagedEntry[] }
  >();
  for (const entry of toRestore) {
    for (const pagedEntry of entry.paged) {
      const k = JSON.stringify(pagedEntry.queryKey);
      const bucket = pagedRestoresByKey.get(k) ?? { queryKey: pagedEntry.queryKey, entries: [] };
      bucket.entries.push(pagedEntry);
      pagedRestoresByKey.set(k, bucket);
    }
  }
  for (const { queryKey, entries } of pagedRestoresByKey.values()) {
    queryClient.setQueryData<InfiniteData<TasksPageResult>>(queryKey, (current) => {
      if (!current?.pages) return current;
      const pages = current.pages.map((page, pageIndex) => {
        const pageEntries = entries
          .filter((e) => e.pageIndex === pageIndex)
          .sort((a, b) => a.index - b.index);
        if (pageEntries.length === 0) return page;
        const nextItems = [...(page.items ?? [])];
        for (const e of pageEntries) {
          const existingIdx = nextItems.findIndex((t) => t.id === e.item.id);
          if (existingIdx >= 0) nextItems.splice(existingIdx, 1);
          const insertAt = Math.min(Math.max(0, e.index), nextItems.length);
          nextItems.splice(insertAt, 0, e.item);
        }
        return { ...page, items: nextItems };
      });
      return { ...current, pages };
    });
  }

  if (removeIDs.size > 0) {
    queryClient.setQueriesData<Task>({ queryKey: ['tasks', userID, 'detail'] }, (prev) => {
      if (!prev?.subtasks?.length) return prev;
      const nextSubs = prev.subtasks.filter((s) => !removeIDs.has(s.id));
      return nextSubs.length === prev.subtasks.length ? prev : { ...prev, subtasks: nextSubs };
    });
  }
  for (const entry of toRestore) {
    for (const d of entry.details) {
      queryClient.setQueryData<Task>(d.queryKey, (cur) => {
        if (!cur) return d.task;
        if (!d.isParentOfTarget) return mergeParentKeepingNewerSubtasks(d.task, cur, isLatest);
        const beforeSub = d.task.subtasks?.find((s) => s.id === entry.id);
        if (!beforeSub) return cur;
        const subs = [...(cur.subtasks ?? [])];
        const idx = subs.findIndex((s) => s.id === entry.id);
        if (idx >= 0) {
          subs[idx] = beforeSub;
        } else {
          const origIdx = d.task.subtasks?.findIndex((s) => s.id === entry.id) ?? subs.length;
          subs.splice(Math.min(Math.max(0, origIdx), subs.length), 0, beforeSub);
        }
        return { ...cur, subtasks: subs };
      });
    }
  }

  const totalRevertDelta = zeroCounts();
  for (const entry of toRestore) {
    const applied = ledger.appliedCountsDeltaByID.get(entry.id) ?? entry.countsDelta;
    const rev = negateCounts(applied);
    totalRevertDelta.due_today_count += rev.due_today_count;
    totalRevertDelta.overdue_count += rev.overdue_count;
    totalRevertDelta.today_count += rev.today_count;
    totalRevertDelta.upcoming_count += rev.upcoming_count;
    ledger.appliedCountsDeltaByID.delete(entry.id);
  }
  applyCountsDelta(queryClient, userID, totalRevertDelta);

  const recordsToPut: Task[] = [];
  const recordsToDelete: string[] = [...removeIDs];
  for (const entry of toRestore) {
    if (entry.beforeTask && !entry.beforeTask.deleted_at && !entry.beforeTask.archived_at) {
      recordsToPut.push(entry.beforeTask);
    } else {
      recordsToDelete.push(entry.id);
    }
  }
  if (recordsToPut.length > 0) syncTaskRecordsToIDB(userID, recordsToPut);
  if (recordsToDelete.length > 0) deleteTaskRecordsFromIDB(userID, recordsToDelete);
}

export function updateTaskAcrossQueries(
  queryClient: QueryClient,
  userID: string,
  today: string,
  updater: (item: Task) => Task | null,
  options?: {
    targetIDs?: ReadonlySet<string>;
    insertIfMissing?: readonly Task[];
    removeFromNotices?: ReadonlySet<string>;
    removeFromArchivePaged?: ReadonlySet<string>;
    removeFromTrashPaged?: ReadonlySet<string>;
    keepInTodayWhenDone?: boolean;
    keepRecurringInUpcoming?: boolean;
  },
): void {
  const keepInTodayWhenDone = options?.keepInTodayWhenDone ?? false;
  const keepRecurringInUpcoming = options?.keepRecurringInUpcoming ?? false;

  for (const [queryKey, list] of queryClient.getQueriesData<Task[]>({
    queryKey: ['tasks', userID, 'list'],
  })) {
    if (!Array.isArray(list)) continue;
    const view = typeof queryKey[3] === 'string' ? queryKey[3] : 'board';
    const tagsCsv = typeof queryKey[5] === 'string' ? queryKey[5] : '';
    const filterTags = tagsCsv ? tagsCsv.split(',').filter(Boolean) : [];
    const presentIDs = new Set<string>();
    const next: Task[] = [];

    for (const item of list) {
      let nextItem: Task | null = item;
      if (!options?.targetIDs || options.targetIDs.has(item.id)) {
        nextItem = updater(item);
      }
      if (nextItem && nextItem.subtasks?.length) {
        const nextSubs: Task[] = [];
        for (const sub of nextItem.subtasks) {
          const nextSub = !options?.targetIDs || options.targetIDs.has(sub.id) ? updater(sub) : sub;
          if (nextSub && !nextSub.deleted_at && !nextSub.archived_at) {
            nextSubs.push(nextSub);
          }
        }
        nextItem = { ...nextItem, subtasks: nextSubs };
      }
      if (!nextItem) continue;
      if (nextItem.deleted_at || nextItem.archived_at) continue;
      if (view === 'today') {
        const dueForToday = Boolean(nextItem.due_date && nextItem.due_date <= today);
        const keepDone = keepInTodayWhenDone && Boolean(nextItem.completed_at);
        if (!dueForToday && !keepDone) continue;
      } else if (view === 'upcoming') {
        if (!isOptimisticUpcomingTask(nextItem, today, keepRecurringInUpcoming)) continue;
      } else if (view === 'board' || view === 'list') {
        if (nextItem.start_date && nextItem.start_date > today) continue;
        if (filterTags.length > 0) {
          const matchesSelf = taskMatchesTagFilters(nextItem.tags, filterTags);
          const matchesSub = (nextItem.subtasks ?? []).some((s) =>
            taskMatchesTagFilters(s.tags, filterTags),
          );
          if (!matchesSelf && !matchesSub) continue;
        }
      }
      presentIDs.add(nextItem.id);
      next.push(nextItem);
    }

    if (options?.insertIfMissing?.length) {
      for (const candidate of options.insertIfMissing) {
        if (presentIDs.has(candidate.id) || candidate.deleted_at || candidate.archived_at) continue;
        if (candidate.parent_id && (view === 'board' || view === 'list')) {
          const pIdx = next.findIndex((t) => t.id === candidate.parent_id);
          if (pIdx >= 0) {
            const parent = next[pIdx]!;
            const subs = parent.subtasks ?? [];
            if (!subs.some((s) => s.id === candidate.id)) {
              next[pIdx] = { ...parent, subtasks: [...subs, candidate] };
            }
          }
          continue;
        }
        if (view === 'board' || view === 'list') {
          if (candidate.start_date && candidate.start_date > today) continue;
          if (filterTags.length > 0 && !taskMatchesTagFilters(candidate.tags, filterTags)) continue;
          next.push(candidate);
          presentIDs.add(candidate.id);
        } else if (view === 'today') {
          if (
            !isTaskEffectivelyDone(candidate, today) &&
            candidate.due_date &&
            candidate.due_date <= today
          ) {
            next.push(candidate);
            presentIDs.add(candidate.id);
          }
        } else if (view === 'upcoming') {
          if (isOptimisticUpcomingTask(candidate, today, keepRecurringInUpcoming)) {
            next.push(candidate);
            presentIDs.add(candidate.id);
          }
        }
      }
    }

    queryClient.setQueryData<Task[]>(queryKey, next);
  }

  for (const [queryKey, items] of queryClient.getQueriesData<Task[]>({
    queryKey: ['tasks', userID, 'calendar'],
  })) {
    if (!Array.isArray(items)) continue;
    const from = typeof queryKey[3] === 'string' ? queryKey[3] : '';
    const to = typeof queryKey[4] === 'string' ? queryKey[4] : '';
    const present = new Set<string>();
    const next: Task[] = [];
    for (const item of items) {
      const updated = !options?.targetIDs || options.targetIDs.has(item.id) ? updater(item) : item;
      if (!updated || updated.deleted_at || updated.archived_at) continue;
      if (from && to && (!updated.due_date || updated.due_date < from || updated.due_date > to))
        continue;
      present.add(updated.id);
      next.push(updated);
    }
    if (options?.insertIfMissing?.length && from && to) {
      for (const candidate of options.insertIfMissing) {
        if (present.has(candidate.id) || candidate.deleted_at || candidate.archived_at) continue;
        if (candidate.due_date && candidate.due_date >= from && candidate.due_date <= to) {
          next.push(candidate);
          present.add(candidate.id);
        }
      }
    }
    queryClient.setQueryData<Task[]>(queryKey, next);
  }

  for (const [queryKey, items] of queryClient.getQueriesData<Task[]>({
    queryKey: ['tasks', userID, 'linked'],
  })) {
    if (!Array.isArray(items)) continue;
    const next: Task[] = [];
    for (const item of items) {
      const updated = !options?.targetIDs || options.targetIDs.has(item.id) ? updater(item) : item;
      if (!updated || updated.deleted_at) continue;
      next.push(updated);
    }
    queryClient.setQueryData<Task[]>(queryKey, next);
  }

  for (const [queryKey, detail] of queryClient.getQueriesData<Task>({
    queryKey: ['tasks', userID, 'detail'],
  })) {
    if (!detail) continue;
    let nextDetail =
      !options?.targetIDs || options.targetIDs.has(detail.id) ? updater(detail) : detail;
    if (!nextDetail) nextDetail = detail;
    if (nextDetail.subtasks?.length) {
      const nextSubs: Task[] = [];
      for (const sub of nextDetail.subtasks) {
        const nextSub = !options?.targetIDs || options.targetIDs.has(sub.id) ? updater(sub) : sub;
        if (
          nextSub &&
          !nextSub.deleted_at &&
          (nextDetail.archived_at ? true : !nextSub.archived_at)
        ) {
          nextSubs.push(nextSub);
        }
      }
      nextDetail = { ...nextDetail, subtasks: nextSubs };
    }
    if (options?.insertIfMissing?.length) {
      for (const candidate of options.insertIfMissing) {
        if (candidate.parent_id === nextDetail.id) {
          const subs: Task[] = nextDetail.subtasks ?? [];
          if (!subs.some((s) => s.id === candidate.id)) {
            nextDetail = { ...nextDetail, subtasks: [...subs, candidate] };
          }
        }
      }
    }
    if (nextDetail !== detail) {
      queryClient.setQueryData<Task>(queryKey, nextDetail);
    }
  }

  if (options?.removeFromNotices?.size) {
    queryClient.setQueriesData<Task[]>(
      { queryKey: ['task-event-deleted-notices', userID] },
      (prev) => prev?.filter((item) => !options.removeFromNotices!.has(item.id)),
    );
  }

  if (options?.removeFromArchivePaged?.size) {
    queryClient.setQueriesData<InfiniteData<TasksPageResult>>(
      { queryKey: ['tasks', userID, 'paged', 'archive'] },
      (prev) =>
        prev
          ? {
              ...prev,
              pages: prev.pages.map((page) => ({
                ...page,
                items: (page.items ?? []).filter(
                  (item) => !options.removeFromArchivePaged!.has(item.id),
                ),
              })),
            }
          : prev,
    );
  }
  if (options?.removeFromTrashPaged?.size) {
    queryClient.setQueriesData<InfiniteData<TasksPageResult>>(
      { queryKey: ['tasks', userID, 'paged', 'trash'] },
      (prev) =>
        prev
          ? {
              ...prev,
              pages: prev.pages.map((page) => ({
                ...page,
                items: (page.items ?? []).filter(
                  (item) => !options.removeFromTrashPaged!.has(item.id),
                ),
              })),
            }
          : prev,
    );
  }
}
