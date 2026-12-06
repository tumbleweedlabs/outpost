import {
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatMinutes, type TimeFormat, type WeekStart } from '../calendar/dates';

export type Task = components['schemas']['TaskResource'];
export type CreateTaskInput = components['schemas']['CreateTaskInputBody'];
export type TaskLink = components['schemas']['TaskLinkResource'];
export type TaskLinkInput = components['schemas']['TaskLinkInput'];
export type TaskLinkKind = TaskLink['kind'];
export type TaskWaitingOn = components['schemas']['TaskWaitingOnResource'];
export type TaskWaitingOnInput = components['schemas']['TaskWaitingOnInput'];
export type TaskWaitingOnKind = TaskWaitingOn['kind'];
export type ResolveTaskLinkResult = components['schemas']['ResolveTaskLinkResult'];
export type WorkspaceSearchResults = components['schemas']['WorkspaceSearchResults'];
export type TaskSearchHit = components['schemas']['TaskSearchHit'];
export type TaskSearchResults = components['schemas']['TaskSearchResults'];
export type TaskRecurrence = components['schemas']['TaskRecurrence'];
export type TaskRecurrenceInput = components['schemas']['TaskRecurrenceInput'];
export type TaskFollow = components['schemas']['TaskFollow'];
export type TaskFollowInput = components['schemas']['TaskFollowInput'];
export type TaskReminder = components['schemas']['TaskReminder'];
export type TaskReminderInput = components['schemas']['TaskReminderInput'];
export type TaskReminderItem = components['schemas']['TaskReminderItem'];
export type TasksPageResult = components['schemas']['PageTaskResource'];
export type CompleteTaskResult = components['schemas']['CompleteTaskResource'];
export type ArchiveDoneResult = components['schemas']['ArchiveDoneResult'];
export type EmptyTrashResult = components['schemas']['EmptyTrashResult'];
export type BulkTasksInput = components['schemas']['BulkTasksInputBody'];
export type BulkTasksResult = components['schemas']['BulkTasksResult'];
export type TaskColumn = components['schemas']['ColumnResource'];
export type TaskCounts = components['schemas']['CountsResource'];
export type SharedTag = components['schemas']['SharedTag'];
export type TaskTagCount = components['schemas']['TaskTagCount'];
export const TASKS_VIEWS = ['board', 'list', 'today', 'upcoming', 'archive', 'trash'] as const;
export type TasksView = (typeof TASKS_VIEWS)[number];

export interface TaskCardSlotContext {
  task: Task;
  today: string;
}

/**
 * Extension slots so later Tasks tickets (Subtasks, Tags, Waiting On, Links,
 * Menus, Drag-and-Drop) plug into Board Cards without rewriting card.tsx.
 */
export interface TaskCardSlots {
  metaChips?: (ctx: TaskCardSlotContext) => ReactNode;
  tags?: (ctx: TaskCardSlotContext) => ReactNode;
  subtasks?: (ctx: TaskCardSlotContext) => ReactNode;
  footer?: (ctx: TaskCardSlotContext) => ReactNode;
  menu?: (ctx: TaskCardSlotContext) => ReactNode;
}

/** Extension slot descriptor for sections inside the Task dialog (T4+). */
export interface TaskDialogSectionSlot {
  id: string;
  column: 'main' | 'fields';
  render: (task: Task) => ReactNode;
}

/** Named extension slots inside the Task dialog for Schedule, Tags, Waiting On, and Links. */
export interface TaskDialogSlots {
  schedule?: (task: Task) => ReactNode;
  tags?: (task: Task) => ReactNode;
  waitingOn?: (task: Task) => ReactNode;
  links?: (task: Task) => ReactNode;
  recurrenceHistory?: (task: Task) => ReactNode;
  sections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
}

/** Extension slot descriptor for task context/dialog menu actions (T4+). */
export interface TaskMenuItemSlot {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: (task: Task) => void;
}

/**
 * Structured extension hooks for later Tasks slices (Archive/Trash #585,
 * Snooze #586, Tags #589, Waiting On #590, Make subtask #591) so they plug into
 * the shared right-click menu, dialog menu, bulk bar, and keyboard shortcuts
 * without rewriting them.
 */
export interface TaskActionExtensions {
  onWaitingOn?: (task: Task) => void;
  renderSnoozeSubmenu?: (ctx: { task: Task; portalContainer?: HTMLElement | null }) => ReactNode;
  onSnooze?: (task: Task) => void;
  onAddTag?: (tasks: readonly Task[]) => void;
  onMakeSubtaskOf?: (task: Task) => void;
  onArchive?: (tasks: readonly Task[]) => void | Promise<boolean>;
  onUnarchive?: (task: Task) => void | Promise<boolean>;
  onDelete?: (tasks: readonly Task[]) => void | Promise<boolean>;
  renderBulkBarExtra?: (ctx: {
    selectedTasks: readonly Task[];
    busy: boolean;
    clearSelection: () => void;
  }) => ReactNode;
}

export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function useTasksTimezone(userID: string): string {
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return prefs?.calendar_timezone || browserTimezone();
}

export function useTasksCalendarPrefs(userID: string): {
  timezone: string;
  weekStart: WeekStart;
  timeFormat: TimeFormat;
} {
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return {
    timezone: prefs?.calendar_timezone || browserTimezone(),
    weekStart: prefs?.calendar_week_start ?? 'sunday',
    timeFormat: prefs?.calendar_time_format ?? '12h',
  };
}

export function hhmmToMinutes(hhmm: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return undefined;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return undefined;
  return hh * 60 + mm;
}

export function minutesToHHMM(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(minutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatTaskTime(hhmm: string, timeFormat: TimeFormat = '12h'): string {
  const mins = hhmmToMinutes(hhmm);
  if (mins === undefined) return hhmm;
  return formatMinutes(mins, timeFormat);
}

export function isTaskEffectivelyDone(task: Task, today: string): boolean {
  if (!task.completed_at) return false;
  if (task.return_date && task.return_date <= today) return false;
  return true;
}

export function effectiveShowDate(task: Task): string | undefined {
  if (task.completed_at && task.return_date) return task.return_date;
  return task.start_date;
}

export function todayDateString(timeZone: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * Returns today's YYYY-MM-DD date in timeZone and schedules a local-midnight
 * rollover timer so Today, Upcoming, and Board refresh cleanly across midnight.
 */
export function useLocalToday(userID: string, timeZone: string): string {
  const queryClient = useQueryClient();
  const [today, setToday] = useState(() => todayDateString(timeZone));

  useEffect(() => {
    setToday(todayDateString(timeZone));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        setToday(todayDateString(timeZone));
        invalidateTaskSurfaces(queryClient, userID);
        schedule();
      }, msUntilNextMidnight(timeZone));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [queryClient, timeZone, userID]);

  return today;
}

export function formatDueDate(isoDate: string, today: string): string {
  if (isoDate === today) return 'Today';
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const date = new Date(Date.UTC(y, m - 1, d));
  const [ty, tm, td] = today.split('-').map(Number);
  if (ty && tm && td) {
    const todayUTC = Date.UTC(ty, tm - 1, td);
    const diffDays = Math.round((date.getTime() - todayUTC) / 86_400_000);
    if (diffDays === 1) return 'Tomorrow';
    if (diffDays === -1) return 'Yesterday';
  }
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date);
}

/** Milliseconds until 00:00:01 on the next calendar day in the given IANA timezone (min 1s). */
export function msUntilNextMidnight(timeZone: string, now: Date = new Date()): number {
  const today = todayDateString(timeZone, now);
  const timeParts = (d: Date) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(d);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return { h: get('hour') % 24, m: get('minute'), s: get('second') };
  };
  try {
    const cur = timeParts(now);
    let target = now.getTime() + ((24 - cur.h) * 3600 - cur.m * 60 - cur.s + 1) * 1000;
    for (let i = 0; i < 2; i++) {
      const candidate = new Date(target);
      const candDate = todayDateString(timeZone, candidate);
      const candTime = timeParts(candidate);
      if (candDate === today) {
        target += ((24 - candTime.h) * 3600 - candTime.m * 60 - candTime.s + 1) * 1000;
      } else {
        const secsIntoDay = candTime.h * 3600 + candTime.m * 60 + candTime.s;
        if (secsIntoDay > 5) {
          target -= (secsIntoDay - 1) * 1000;
        } else {
          break;
        }
      }
    }
    return Math.max(1000, target - now.getTime());
  } catch {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
    return Math.max(1000, next.getTime() - now.getTime());
  }
}

// All query keys share the 'tasks' root so SSE item.changed (pillar: "tasks")
// automatically invalidates Columns, Boards, Lists, and Rail counts.
export const taskColumnsKey = (userID: string, timezone: string) => ['tasks', userID, 'columns', timezone] as const;
export const taskCountsKey = (userID: string, timezone: string) => ['tasks', userID, 'counts', timezone] as const;
export const taskTagsKey = (userID: string) => ['tasks', userID, 'tags'] as const;
export const sharedTagsKey = (userID: string, prefix: string, limit: number) =>
  ['tags', userID, 'shared', prefix, limit] as const;
export const taskListKey = (
  userID: string,
  view: TasksView,
  timezone: string,
  tags?: readonly string[],
) =>
  tags && tags.length > 0
    ? (['tasks', userID, 'list', view, timezone, [...tags].sort().join(',')] as const)
    : (['tasks', userID, 'list', view, timezone] as const);
export const taskPagedListKey = (
  userID: string,
  view: 'archive' | 'trash',
  timezone: string,
  limit: number,
) => ['tasks', userID, 'paged', view, timezone, limit] as const;
export const taskDetailKey = (userID: string, idOrRef: string) =>
  ['tasks', userID, 'detail', idOrRef] as const;
export const taskRemindersKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'reminders', timezone] as const;
export const taskEventDeletedNoticesKey = (userID: string, timezone: string) =>
  ['task-event-deleted-notices', userID, timezone] as const;
export const taskLinkedKey = (userID: string, kind: TaskLinkKind, targetID: string) =>
  ['tasks', userID, 'linked', kind, targetID] as const;

export interface InvalidateTaskSurfacesOptions {
  tags?: boolean;
  eventDeletedNotices?: boolean;
  followKind?: TaskFollow['kind'] | TaskFollowInput['kind'];
}

export function invalidateTaskSurfaces(
  queryClient: QueryClient,
  userID: string,
  opts: InvalidateTaskSurfacesOptions = {},
): void {
  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
  if (opts.tags) {
    void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
  }
  if (opts.eventDeletedNotices) {
    void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
  }
  if (opts.followKind === 'event') {
    void queryClient.invalidateQueries({ queryKey: ['calendar', userID] });
  } else if (opts.followKind === 'birthday') {
    void queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'card'] });
  }
}

export function hasFlaggedEventDeletedNotices(queryClient: QueryClient, userID: string): boolean {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: ['task-event-deleted-notices', userID], type: 'active' })
    .some(({ state }) =>
      Array.isArray(state.data)
      && state.data.some(
        (item) =>
          item !== null
          && typeof item === 'object'
          && (item as { follow_event_deleted?: unknown }).follow_event_deleted === true,
      ),
    );
}

export async function fetchActiveTasks(timezone?: string, signal?: AbortSignal): Promise<Task[]> {
  const items: Task[] = [];
  let after: string | undefined;
  do {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks', {
        signal,
        params: {
          query: {
            limit: 200,
            ...(timezone ? { timezone } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    items.push(...(page.items ?? []));
    after = page.has_more && page.next_cursor ? page.next_cursor : undefined;
  } while (after);
  return items;
}

export async function fetchTaskReminders(params: {
  from: string;
  through: string;
  timezone?: string;
  signal?: AbortSignal;
}): Promise<TaskReminderItem[]> {
  const items: TaskReminderItem[] = [];
  let after: string | undefined;
  do {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks/reminders', {
        signal: params.signal,
        params: {
          query: {
            from: params.from,
            through: params.through,
            ...(params.timezone ? { timezone: params.timezone } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    items.push(...(page.items ?? []));
    after = page.has_more && page.next_cursor ? page.next_cursor : undefined;
  } while (after);
  return items;
}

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

export function taskCountsQuery(userID: string, timezone: string) {
  return queryOptions({
    queryKey: taskCountsKey(userID, timezone),
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/tasks/counts', {
          signal,
          params: { query: { timezone } },
        }),
      ),
  });
}

export async function fetchSharedTags(
  prefix = '',
  limit = 8,
  signal?: AbortSignal,
): Promise<SharedTag[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tags', {
      signal,
      params: {
        query: {
          ...(prefix ? { prefix } : {}),
          limit,
        },
      },
    }),
  );
  return data.items ?? [];
}

export function sharedTagsQuery(userID: string, prefix = '', limit = 8) {
  return queryOptions({
    queryKey: sharedTagsKey(userID, prefix, limit),
    staleTime: 10_000,
    queryFn: ({ signal }) => fetchSharedTags(prefix, limit, signal),
  });
}

export function useSharedTags(
  userID: string,
  prefix = '',
  options?: { enabled?: boolean; limit?: number },
) {
  const limit = options?.limit ?? 8;
  return useQuery({
    ...sharedTagsQuery(userID, prefix, limit),
    enabled: options?.enabled ?? true,
  });
}

export function taskTagsQuery(userID: string) {
  return queryOptions({
    queryKey: taskTagsKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/tasks/tags', { signal }));
      return data.items ?? [];
    },
  });
}

export function useTaskTags(userID: string, options?: { enabled?: boolean }) {
  return useQuery({
    ...taskTagsQuery(userID),
    enabled: options?.enabled ?? true,
  });
}

export function taskListQuery(
  userID: string,
  view: TasksView,
  timezone: string,
  tags?: readonly string[],
) {
  const apiView = view === 'list' ? 'board' : view;
  const tagFilter = tags && tags.length > 0 ? [...tags] : undefined;
  return queryOptions({
    queryKey: taskListKey(userID, view, timezone, tagFilter),
    queryFn: async ({ signal }) => {
      const items: Task[] = [];
      let after: string | undefined;
      for (;;) {
        const page = requireData(
          await apiClient.GET('/api/v1/tasks', {
            signal,
            params: {
              query: {
                view: apiView,
                timezone,
                limit: 200,
                ...(tagFilter ? { tag: tagFilter } : {}),
                ...(after ? { after } : {}),
              },
            },
          }),
        );
        items.push(...(page.items ?? []));
        if (!page.has_more || !page.next_cursor) break;
        after = page.next_cursor;
      }
      return items;
    },
  });
}

export type TaskPatch = components['schemas']['UpdateTaskInputBody'];

export function taskDetailQuery(userID: string, idOrRef: string, timezone?: string) {
  return queryOptions({
    queryKey: taskDetailKey(userID, idOrRef),
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/tasks/{id}', {
          signal,
          params: {
            path: { id: idOrRef },
            ...(timezone ? { query: { timezone } } : {}),
          },
        }),
      ),
  });
}

export function useTask(userID: string, idOrRef: string | null | undefined) {
  const timezone = useTasksTimezone(userID);
  return useQuery({
    ...taskDetailQuery(userID, idOrRef ?? '', timezone),
    enabled: Boolean(idOrRef),
  });
}

export function useTaskColumns(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskColumnsQuery(userID, timezone));
}

export function useTaskCounts(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskCountsQuery(userID, timezone));
}

export function useTasksList(
  userID: string,
  view: TasksView,
  options?: { enabled?: boolean; tags?: readonly string[] },
) {
  const timezone = useTasksTimezone(userID);
  return useQuery({
    ...taskListQuery(userID, view, timezone, options?.tags),
    enabled: options?.enabled ?? true,
  });
}

export function usePagedTasksList(
  userID: string,
  view: 'archive' | 'trash',
  options?: { enabled?: boolean; limit?: number },
) {
  const timezone = useTasksTimezone(userID);
  const limit = options?.limit ?? 50;
  return useInfiniteQuery<
    TasksPageResult,
    Error,
    InfiniteData<TasksPageResult>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: taskPagedListKey(userID, view, timezone, limit),
    enabled: options?.enabled ?? true,
    initialPageParam: undefined,
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/tasks', {
          signal,
          params: {
            query: {
              view,
              timezone,
              limit,
              ...(pageParam ? { after: pageParam } : {}),
            },
          },
        }),
      ),
  });
}

function idempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function getTaskRequest(idOrRef: string, timezone?: string): Promise<Task> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/{id}', {
      params: {
        path: { id: idOrRef },
        ...(timezone ? { query: { timezone } } : {}),
      },
    }),
  );
}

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

export function useCreateTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateTaskInput) =>
      requireData(
        await apiClient.POST('/api/v1/tasks', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body: input,
        }),
      ),
    onSuccess: (_created, vars) => {
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        followKind: vars.follow?.kind,
      });
    },
  });
}

export function useMoveTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      column_id,
      parent_id,
      before_id,
      after_id,
      etag,
    }: {
      task: Task;
      column_id?: string;
      parent_id?: string;
      before_id?: string;
      after_id?: string;
      etag?: string;
    }): Promise<CompleteTaskResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/move', {
          params: {
            path: { id: task.id },
            query: { timezone },
            header: {
              'If-Match': etag ?? task.etag,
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
      ),
    onSuccess: (updated) => {
      const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === cleanTask.id ? { ...cleanTask, subtasks: cleanTask.subtasks ?? prev.subtasks } : prev),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useToggleTaskDone(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      done,
      restoreSubtaskIDs,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      done: boolean;
      restoreSubtaskIDs?: string[];
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<CompleteTaskResult> => {
      const headers: { 'If-Match'?: string; 'Idempotency-Key': string } = {
        'Idempotency-Key': idempotencyKey(),
        ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
      };
      if (done) {
        return requireData(
          await apiClient.POST('/api/v1/tasks/{id}/complete', {
            params: { path: { id: task.id }, query: { timezone }, header: headers },
          }),
        );
      }
      return requireData(
        await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
          params: { path: { id: task.id }, query: { timezone }, header: headers },
          ...(restoreSubtaskIDs?.length ? { body: { restore_subtask_ids: restoreSubtaskIDs } } : {}),
        }),
      );
    },
    onSuccess: (updated, vars) => {
      const { cascaded_subtask_ids: cascadedIDs, ...cleanTask } = updated;
      const cascadedSet = new Set(cascadedIDs ?? []);
      const restoredSet = new Set(vars.restoreSubtaskIDs ?? []);
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) =>
          prev?.map((item) => {
            if (item.id === cleanTask.id) {
              const prevSubs = item.subtasks;
              if (!prevSubs || prevSubs.length === 0) return cleanTask;
              const nextSubs = prevSubs.map((sub) => {
                if (vars.done && cascadedSet.has(sub.id)) {
                  return { ...sub, column_id: cleanTask.column_id, completed_at: cleanTask.completed_at };
                }
                if (!vars.done && restoredSet.has(sub.id)) {
                  return { ...sub, column_id: cleanTask.column_id, completed_at: undefined };
                }
                if (sub.column_id !== cleanTask.column_id) {
                  return { ...sub, column_id: cleanTask.column_id };
                }
                return sub;
              });
              return { ...cleanTask, subtasks: nextSubs };
            }
            if (cleanTask.parent_id && item.id === cleanTask.parent_id && item.subtasks?.length) {
              return {
                ...item,
                subtasks: item.subtasks.map((sub) => (sub.id === cleanTask.id ? cleanTask : sub)),
              };
            }
            return item;
          }),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => {
          if (!prev) return prev;
          if (prev.id === cleanTask.id) {
            const prevSubs = prev.subtasks;
            if (!prevSubs || prevSubs.length === 0) return cleanTask;
            const nextSubs = prevSubs.map((sub) => {
              if (vars.done && cascadedSet.has(sub.id)) {
                return { ...sub, column_id: cleanTask.column_id, completed_at: cleanTask.completed_at };
              }
              if (!vars.done && restoredSet.has(sub.id)) {
                return { ...sub, column_id: cleanTask.column_id, completed_at: undefined };
              }
              if (sub.column_id !== cleanTask.column_id) {
                return { ...sub, column_id: cleanTask.column_id };
              }
              return sub;
            });
            return { ...cleanTask, subtasks: nextSubs };
          }
          if (cleanTask.parent_id && prev.id === cleanTask.parent_id && prev.subtasks?.length) {
            return {
              ...prev,
              subtasks: prev.subtasks.map((sub) => (sub.id === cleanTask.id ? cleanTask : sub)),
            };
          }
          return prev;
        },
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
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

export function useDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: Task | { task: Task; etag?: string; skipIfMatch?: boolean }) => {
      const target = 'task' in input ? input.task : input;
      const skipIfMatch = 'task' in input ? Boolean(input.skipIfMatch) : false;
      const ifMatch = 'task' in input ? (input.etag ?? target.etag) : target.etag;
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/{id}', {
          params: {
            path: { id: target.id },
            ...(skipIfMatch ? {} : { header: { 'If-Match': ifMatch } }),
          },
        }),
      );
    },
    onSuccess: (_result, vars) => {
      const target = 'task' in vars ? vars.task : vars;
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) => prev?.filter((item) => item.id !== target.id),
      );
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        followKind: target.follow?.kind,
      });
    },
  });
}

export function useArchiveTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Task;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/archive', {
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
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) => prev?.filter((item) => item.id !== updated.id),
      );
      invalidateTaskSurfaces(queryClient, userID, { tags: true });
    },
  });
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

export function useUnarchiveTask(userID: string) {
  const queryClient = useQueryClient();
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
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        eventDeletedNotices: Boolean(updated.follow_event_deleted),
      });
    },
  });
}

export function useRestoreTask(userID: string) {
  const queryClient = useQueryClient();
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
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        eventDeletedNotices: Boolean(updated.follow_event_deleted),
      });
    },
  });
}

export function usePermanentDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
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

export function useEmptyTaskTrash(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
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

export function useArchiveColumnDone(userID: string) {
  const queryClient = useQueryClient();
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
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useBulkTasks(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: BulkTasksInput): Promise<BulkTasksResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/bulk', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body,
        }),
      ),
    onSuccess: (result) => {
      const updatedByID = new Map((result.tasks ?? []).map((t) => [t.id, t]));
      if (updatedByID.size > 0) {
        if (result.action === 'archive' || result.action === 'delete') {
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['tasks', userID, 'list'] },
            (prev) => prev?.filter((item) => !updatedByID.has(item.id)),
          );
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['task-event-deleted-notices', userID] },
            (prev) => prev?.filter((item) => !updatedByID.has(item.id)),
          );
        } else {
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['tasks', userID, 'list'] },
            (prev) => prev?.map((item) => {
              const next = updatedByID.get(item.id);
              return next ? { ...next, subtasks: next.subtasks ?? item.subtasks } : item;
            }),
          );
        }
        queryClient.setQueriesData<Task>(
          { queryKey: ['tasks', userID, 'detail'] },
          (prev) => {
            if (!prev) return prev;
            const next = updatedByID.get(prev.id);
            return next ? { ...next, subtasks: next.subtasks ?? prev.subtasks } : prev;
          },
        );
      }
      invalidateTaskSurfaces(queryClient, userID, { tags: true });
    },
  });
}

export function useSnoozeTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      due_date,
      due_time,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      due_date: string;
      due_time?: string;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/snooze', {
          params: {
            path: { id: task.id },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
          body: {
            due_date,
            ...(due_time !== undefined ? { due_time } : {}),
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) =>
          prev?.map((item) => {
            if (item.id === updated.id) {
              return { ...updated, subtasks: updated.subtasks ?? item.subtasks };
            }
            if (updated.parent_id && item.id === updated.parent_id && item.subtasks?.length) {
              return {
                ...item,
                subtasks: item.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
              };
            }
            return item;
          }),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => {
          if (!prev) return prev;
          if (prev.id === updated.id) {
            return { ...updated, subtasks: updated.subtasks ?? prev.subtasks };
          }
          if (updated.parent_id && prev.id === updated.parent_id && prev.subtasks?.length) {
            return {
              ...prev,
              subtasks: prev.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
            };
          }
          return prev;
        },
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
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
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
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
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) =>
          prev?.map((item) =>
            item.id === updated.id
              ? { ...updated, subtasks: updated.subtasks ?? item.subtasks }
              : item,
          ),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) =>
          prev && prev.id === updated.id
            ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks }
            : prev,
      );
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) =>
          prev?.map((item) =>
            item.id === updated.id
              ? { ...updated, subtasks: updated.subtasks ?? item.subtasks }
              : item,
          ),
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
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) =>
          prev?.map((item) =>
            item.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? item.subtasks } : item,
          ),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}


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

export async function searchTasksRequest(
  params: {
    q: string;
    timezone?: string;
    limit?: number;
    cursor?: string;
  },
  signal?: AbortSignal,
): Promise<TaskSearchResults> {
  const trimmed = params.q.trim();
  if (!trimmed) {
    return { items: [], has_more: false, next_cursor: null, total_count: 0 };
  }
  return requireData(
    await apiClient.GET('/api/v1/tasks/search', {
      signal,
      params: {
        query: {
          q: trimmed,
          ...(params.timezone ? { timezone: params.timezone } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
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
