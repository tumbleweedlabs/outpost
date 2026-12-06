import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';

export type Task = components['schemas']['TaskResource'];
export type TaskColumn = components['schemas']['ColumnResource'];
export type TaskCounts = components['schemas']['CountsResource'];
export type TasksView = 'board' | 'list' | 'today' | 'upcoming' | 'archive' | 'trash';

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

/** Extension slot descriptor for task context/dialog menu actions (T4+). */
export interface TaskMenuItemSlot {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: (task: Task) => void;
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

/** Milliseconds until 00:00:01 local time on the next calendar day (min 1s). */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
  return Math.max(1000, next.getTime() - now.getTime());
}

// All query keys share the 'tasks' root so SSE item.changed (pillar: "tasks")
// automatically invalidates Columns, Boards, Lists, and Rail counts.
export const taskColumnsKey = (userID: string, timezone: string) => ['tasks', userID, 'columns', timezone] as const;
export const taskCountsKey = (userID: string, timezone: string) => ['tasks', userID, 'counts', timezone] as const;
export const taskListKey = (userID: string, view: TasksView, timezone: string) =>
  ['tasks', userID, 'list', view, timezone] as const;

export function taskColumnsQuery(userID: string, timezone: string) {
  return queryOptions({
    queryKey: taskColumnsKey(userID, timezone),
    queryFn: async () => {
      const data = requireData(
        await apiClient.GET('/api/v1/tasks/columns', {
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
    queryFn: async () =>
      requireData(
        await apiClient.GET('/api/v1/tasks/counts', {
          params: { query: { timezone } },
        }),
      ),
  });
}

export function taskListQuery(userID: string, view: TasksView, timezone: string) {
  const apiView = view === 'list' ? 'board' : view;
  return queryOptions({
    queryKey: taskListKey(userID, view, timezone),
    queryFn: async () => {
      const items: Task[] = [];
      let after: string | undefined;
      for (;;) {
        const page = requireData(
          await apiClient.GET('/api/v1/tasks', {
            params: {
              query: {
                view: apiView,
                timezone,
                limit: 200,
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

export function useTaskColumns(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskColumnsQuery(userID, timezone));
}

export function useTaskCounts(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskCountsQuery(userID, timezone));
}

export function useTasksList(userID: string, view: TasksView) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskListQuery(userID, view, timezone));
}

export function useCreateTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      title: string;
      column_id?: string;
      due_date?: string;
      due_time?: string;
      priority?: 'none' | 'low' | 'medium' | 'high';
    }) =>
      requireData(
        await apiClient.POST('/api/v1/tasks', {
          body: input,
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    },
  });
}

export function useToggleTaskDone(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ task, done }: { task: Task; done: boolean }) => {
      if (done) {
        return requireData(
          await apiClient.POST('/api/v1/tasks/{id}/complete', {
            params: { path: { id: task.id }, header: { 'If-Match': task.etag } },
          }),
        );
      }
      return requireData(
        await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
          params: { path: { id: task.id }, header: { 'If-Match': task.etag } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    },
  });
}

export function useDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (task: Task) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/{id}', {
          params: { path: { id: task.id }, header: { 'If-Match': task.etag } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    },
  });
}
