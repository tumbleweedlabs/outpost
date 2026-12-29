import { apiClient } from '../api/client';
import { parseLatestSeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { addDays } from '../lib/civil-date';
import { resolveTimeZone, todayKey } from '../lib/date-time';
import type { CacheRecordInput } from './types';
import {
  hasFreshCachedQuery,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type CalendarResource = components['schemas']['CalendarResource'];
type CalendarEventResource = components['schemas']['CalendarEventResource'];
type BirthdayOccurrence = components['schemas']['BirthdayOccurrence'];
type TaskResource = components['schemas']['TaskResource'];

export const CALENDAR_PREWARM_PAST_DAYS = 180;
export const CALENDAR_PREWARM_FUTURE_DAYS = 185;
export const CALENDAR_OCCURRENCE_BATCH_CAPABILITY = 'calendar_occurrence_batch';
export const CALENDAR_OCCURRENCE_BATCH_LIMIT = 1000;
const CALENDAR_FALLBACK_CHUNK_DAYS = 90;

export const calendarsListQueryKey = (userID: string) => ['calendar', userID, 'calendars'] as const;
export const calendarOccurrencesQueryKey = (
  userID: string,
  start: string,
  end: string,
  timezone: string,
) => ['calendar', userID, 'occurrences', start, end, timezone] as const;
export const calendarBirthdaysQueryKey = (userID: string, from: string, to: string) =>
  ['calendar-birthdays', userID, from, to] as const;
export const calendarTasksQueryKey = (userID: string, from: string, to: string, timezone: string) =>
  ['tasks', userID, 'calendar', from, to, timezone] as const;

export function computeCalendarWarmWindow(
  timezone: string,
  now: Date = new Date(),
): { readonly start: string; readonly end: string; readonly birthdayTo: string } {
  const today = todayKey({ timezone }, now);
  const start = addDays(today, -CALENDAR_PREWARM_PAST_DAYS);
  const end = addDays(today, CALENDAR_PREWARM_FUTURE_DAYS);
  return { start, end, birthdayTo: end };
}

function eventRecordID(occ: CalendarEventResource): string {
  return occ.recurrence_id ? `${occ.id}:${occ.recurrence_id}` : `${occ.id}:${occ.start}`;
}

export function createCalendarWarmupTasks(
  nowProvider: () => Date = () => new Date(),
): WarmupTask[] {
  return [
    {
      id: 'calendar:calendars',
      app: 'calendar',
      kind: 'metadata',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const key = calendarsListQueryKey(userID);
        if (hasFreshCachedQuery(queryClient, key)) return;

        let maxSeq: bigint | undefined;
        const items = await ctx.runRequest(async (reqSignal) => {
          const all: CalendarResource[] = [];
          let after: string | undefined;
          do {
            throwIfAborted(reqSignal);
            const res = await apiClient.GET('/api/v1/calendars', {
              signal: reqSignal,
              headers: { 'X-Outpost-Activity': 'background' },
              params: { query: { after } },
            });
            const page = requireData(res);
            const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
            if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
            all.push(...(page.items ?? []));
            after = page.next_cursor ?? undefined;
          } while (after);
          return all.sort((a, b) => a.order - b.order);
        });
        throwIfAborted(signal);
        if (ctx.commitQueryData('calendar', key, items, { responseSeq: maxSeq })) {
          const store = ctx.getStore();
          if (store && !store.isDisabled() && items.length > 0) {
            const records: CacheRecordInput[] = items.map((cal) => ({
              app: 'calendar',
              entityType: 'calendar',
              id: cal.id,
              tier: 'core_metadata',
              data: cal,
              searchText: cal.name,
            }));
            await store.putRecords(records, store.getGeneration()).catch(() => undefined);
          }
        }
      },
    },
    {
      id: 'calendar:occurrences',
      app: 'calendar',
      kind: 'metadata',
      order: 1,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const timezone = resolveTimeZone(ctx.getPreferences()?.calendar_timezone);
        const { start, end } = computeCalendarWarmWindow(timezone, nowProvider());
        const key = calendarOccurrencesQueryKey(userID, start, end, timezone);
        if (hasFreshCachedQuery(queryClient, key)) return;

        const supportsBatch = ctx.hasCapability(CALENDAR_OCCURRENCE_BATCH_CAPABILITY);
        const items: CalendarEventResource[] = [];
        const seen = new Set<string>();
        let incomplete = false;
        let maxSeq: bigint | undefined;

        const fetchRange = async (rangeStart: string, rangeEnd: string, limit?: number) => {
          let after: string | undefined;
          do {
            throwIfAborted(signal);
            const page = await ctx.runRequest(async (reqSignal) => {
              const res = await apiClient.GET('/api/v1/calendar/occurrences', {
                signal: reqSignal,
                headers: { 'X-Outpost-Activity': 'background' },
                params: {
                  query: {
                    start: rangeStart,
                    end: rangeEnd,
                    timezone,
                    ...(limit !== undefined ? { limit } : {}),
                    ...(after ? { after } : {}),
                  },
                },
              });
              const data = requireData(res);
              const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
              if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
              return data;
            });
            incomplete ||= Boolean(page.incomplete);
            for (const item of page.items ?? []) {
              const dedupKey = eventRecordID(item);
              if (!seen.has(dedupKey)) {
                seen.add(dedupKey);
                items.push(item);
              }
            }
            after = page.next_cursor ?? undefined;
          } while (after);
        };

        if (supportsBatch) {
          await fetchRange(start, end, CALENDAR_OCCURRENCE_BATCH_LIMIT);
        } else {
          let cursorStart = start;
          while (cursorStart < end) {
            const nextEnd = addDays(cursorStart, CALENDAR_FALLBACK_CHUNK_DAYS);
            const chunkEnd = nextEnd < end ? nextEnd : end;
            await fetchRange(cursorStart, chunkEnd);
            cursorStart = chunkEnd;
          }
        }

        throwIfAborted(signal);
        if (ctx.commitQueryData('calendar', key, { items, incomplete }, { responseSeq: maxSeq })) {
          const store = ctx.getStore();
          if (store && !store.isDisabled() && items.length > 0) {
            const records: CacheRecordInput[] = items.map((occ) => ({
              app: 'calendar',
              entityType: 'event',
              id: eventRecordID(occ),
              tier: 'core_metadata',
              data: occ,
              searchText: occ.summary,
            }));
            await store.putRecords(records, store.getGeneration()).catch(() => undefined);
          }
        }
      },
    },
    {
      id: 'calendar:birthdays',
      app: 'calendar',
      kind: 'metadata',
      order: 2,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const prefs = ctx.getPreferences();
        if (prefs?.calendar_birthdays_enabled === false) return;

        const timezone = resolveTimeZone(prefs?.calendar_timezone);
        const { start, birthdayTo } = computeCalendarWarmWindow(timezone, nowProvider());
        const key = calendarBirthdaysQueryKey(userID, start, birthdayTo);
        if (hasFreshCachedQuery(queryClient, key)) return;

        const items: BirthdayOccurrence[] = [];
        let after: string | undefined;
        let maxSeq: bigint | undefined;
        do {
          throwIfAborted(signal);
          const page = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/calendar/birthdays', {
              signal: reqSignal,
              headers: { 'X-Outpost-Activity': 'background' },
              params: { query: { from: start, to: birthdayTo, ...(after ? { after } : {}) } },
            });
            const data = requireData(res);
            const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
            if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
            return data;
          });
          items.push(...(page.items ?? []));
          after = page.next_cursor ?? undefined;
        } while (after);

        throwIfAborted(signal);
        ctx.commitQueryData('calendar', key, items, { responseSeq: maxSeq });
      },
    },
    {
      id: 'calendar:tasks',
      app: 'calendar',
      kind: 'metadata',
      order: 3,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const prefs = ctx.getPreferences();
        if (prefs?.calendar_tasks_enabled === false) return;

        const timezone = resolveTimeZone(prefs?.calendar_timezone);
        const { start, end } = computeCalendarWarmWindow(timezone, nowProvider());
        const key = calendarTasksQueryKey(userID, start, end, timezone);
        if (hasFreshCachedQuery(queryClient, key)) return;

        const items: TaskResource[] = [];
        let after: string | undefined;
        let maxSeq: bigint | undefined;
        for (;;) {
          throwIfAborted(signal);
          const cursor = after;
          const page = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/tasks', {
              signal: reqSignal,
              headers: { 'X-Outpost-Activity': 'background' },
              params: {
                query: {
                  due_from: start,
                  due_to: end,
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

        throwIfAborted(signal);
        ctx.commitQueryData('tasks', key, items, { responseSeq: maxSeq });
      },
    },
  ];
}
