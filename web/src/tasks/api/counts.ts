import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { preferencesQuery } from '../../api/queries';
import { requireData } from '../../api/result';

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

// Shares the ['tasks', userID] root so SSE item.changed (pillar: "tasks")
// and invalidateTaskSurfaces() automatically invalidate Rail counts.
export const taskCountsKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'counts', timezone] as const;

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

export function useTaskCounts(userID: string) {
  const timezone = useTasksTimezone(userID);
  return useQuery(taskCountsQuery(userID, timezone));
}
