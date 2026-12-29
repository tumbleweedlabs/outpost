import type { InfiniteData } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { parseLatestSeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { resolveTimeZone } from '../lib/date-time';
import type { CacheRecordInput } from './types';
import {
  hasFreshCachedQuery,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type Task = components['schemas']['TaskResource'];
type TasksPageResult = components['schemas']['TaskPageResult'];

export const TASKS_ARCHIVE_PAGE_LIMIT = 50;

export const tasksColumnsQueryKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'columns', timezone] as const;
export const tasksCountsQueryKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'counts', timezone] as const;
export const tasksTagsQueryKey = (userID: string) => ['tasks', userID, 'tags'] as const;
export const tasksListQueryKey = (
  userID: string,
  view: 'board' | 'list' | 'today' | 'upcoming',
  timezone: string,
) => ['tasks', userID, 'list', view, timezone] as const;
export const tasksDetailQueryKey = (userID: string, idOrRef: string) =>
  ['tasks', userID, 'detail', idOrRef] as const;
export const tasksArchivePagedQueryKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'paged', 'archive', timezone, TASKS_ARCHIVE_PAGE_LIMIT] as const;

function taskSearchText(t: Task): string {
  return [t.title, t.description, ...(t.tags ?? [])].filter(Boolean).join(' ').trim();
}

async function fetchFullTasksView(
  ctx: WarmupTaskContext,
  view: 'board' | 'today' | 'upcoming',
  timezone: string,
): Promise<{ items: Task[]; maxSeq?: bigint }> {
  const items: Task[] = [];
  let after: string | undefined;
  let maxSeq: bigint | undefined;
  for (;;) {
    throwIfAborted(ctx.signal);
    const cursor = after;
    const page = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/tasks', {
        signal: reqSignal,
        params: {
          query: {
            view,
            timezone,
            limit: 200,
            ...(cursor ? { after: cursor } : {}),
          },
        },
      });
      const data = requireData(res);
      const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
      if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
      return data;
    });
    items.push(...(page.items ?? []));
    if (!page.has_more || !page.next_cursor) break;
    after = page.next_cursor;
  }
  return { items, maxSeq };
}

export function createTasksWarmupTasks(): WarmupTask[] {
  return [
    {
      id: 'tasks:columns',
      app: 'tasks',
      kind: 'metadata',
      order: 0,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const key = tasksColumnsQueryKey(ctx.userID, timezone);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/tasks/columns', {
            signal: reqSignal,
            params: { query: { timezone } },
          });
          return { items: requireData(res).items ?? [], response: res.response };
        });
        throwIfAborted(ctx.signal);
        if (ctx.commitQueryData('tasks', key, fetched.items, { response: fetched.response })) {
          const store = ctx.getStore();
          if (store && !store.isDisabled() && fetched.items.length > 0) {
            const records: CacheRecordInput[] = fetched.items.map((col) => ({
              app: 'tasks',
              entityType: 'column',
              id: col.id,
              tier: 'core_metadata',
              data: col,
              searchText: col.name,
            }));
            await store.putRecords(records, store.getGeneration()).catch(() => undefined);
          }
        }
      },
    },
    {
      id: 'tasks:counts',
      app: 'tasks',
      kind: 'metadata',
      order: 1,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const key = tasksCountsQueryKey(ctx.userID, timezone);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/tasks/counts', {
            signal: reqSignal,
            params: { query: { timezone } },
          });
          return { data: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData('tasks', key, fetched.data, { response: fetched.response });
      },
    },
    {
      id: 'tasks:tags',
      app: 'tasks',
      kind: 'metadata',
      order: 2,
      async run(ctx) {
        const key = tasksTagsQueryKey(ctx.userID);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/tasks/tags', { signal: reqSignal });
          return { items: requireData(res).items ?? [], response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData('tasks', key, fetched.items, { response: fetched.response });
      },
    },
    {
      id: 'tasks:board',
      app: 'tasks',
      kind: 'metadata',
      order: 3,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const boardKey = tasksListQueryKey(ctx.userID, 'board', timezone);
        const listKey = tasksListQueryKey(ctx.userID, 'list', timezone);

        let items = ctx.queryClient.getQueryData<Task[]>(boardKey);
        let maxSeq: bigint | undefined;
        let boardCommitted = hasFreshCachedQuery(ctx.queryClient, boardKey) && Boolean(items);
        if (!boardCommitted) {
          const fetched = await fetchFullTasksView(ctx, 'board', timezone);
          throwIfAborted(ctx.signal);
          items = fetched.items;
          maxSeq = fetched.maxSeq;
          boardCommitted = ctx.commitQueryData('tasks', boardKey, items, { responseSeq: maxSeq });
        }

        if (!boardCommitted || !items) return;

        // Tasks List view uses the exact same `view=board` backend query.
        if (!hasFreshCachedQuery(ctx.queryClient, listKey)) {
          ctx.commitQueryData('tasks', listKey, items, { responseSeq: maxSeq });
        }

        // Seed individual task detail queries + structured IDB records for instant search/open.
        for (const task of items) {
          const detailKey = tasksDetailQueryKey(ctx.userID, task.id);
          if (!hasFreshCachedQuery(ctx.queryClient, detailKey)) {
            ctx.commitQueryData('tasks', detailKey, task, {
              responseSeq: maxSeq,
              skipBroadcast: true,
            });
          }
        }
        const store = ctx.getStore();
        if (store && !store.isDisabled() && items.length > 0) {
          const records: CacheRecordInput[] = items.map((task) => ({
            app: 'tasks',
            entityType: 'task',
            id: task.id,
            tier: 'core_metadata',
            data: task,
            searchText: taskSearchText(task),
          }));
          await store.putRecords(records, store.getGeneration()).catch(() => undefined);
        }
      },
    },
    {
      id: 'tasks:today',
      app: 'tasks',
      kind: 'metadata',
      order: 4,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const key = tasksListQueryKey(ctx.userID, 'today', timezone);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await fetchFullTasksView(ctx, 'today', timezone);
        throwIfAborted(ctx.signal);
        ctx.commitQueryData('tasks', key, fetched.items, { responseSeq: fetched.maxSeq });
      },
    },
    {
      id: 'tasks:upcoming',
      app: 'tasks',
      kind: 'metadata',
      order: 5,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const key = tasksListQueryKey(ctx.userID, 'upcoming', timezone);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await fetchFullTasksView(ctx, 'upcoming', timezone);
        throwIfAborted(ctx.signal);
        ctx.commitQueryData('tasks', key, fetched.items, { responseSeq: fetched.maxSeq });
      },
    },
    {
      id: 'tasks:archive',
      app: 'tasks',
      kind: 'metadata',
      order: 6,
      async run(ctx) {
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const key = tasksArchivePagedQueryKey(ctx.userID, timezone);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/tasks', {
            signal: reqSignal,
            params: {
              query: {
                view: 'archive',
                timezone,
                limit: TASKS_ARCHIVE_PAGE_LIMIT,
              },
            },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        const infinite: InfiniteData<TasksPageResult, string | undefined> = {
          pages: [fetched.page],
          pageParams: [undefined],
        };
        ctx.commitQueryData('tasks', key, infinite, { response: fetched.response });
      },
    },
  ];
}
