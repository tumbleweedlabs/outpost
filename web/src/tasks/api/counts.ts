import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import {
  getBrowserTimeZone,
  toDayKey,
  useDateTimePreferences,
} from '../../lib/date-time';
export { msUntilNextMidnight } from '../../lib/use-now';

export function browserTimezone(): string {
  return getBrowserTimeZone();
}

export function useTasksTimezone(userID: string): string {
  return useDateTimePreferences(userID).timezone;
}

export function todayDateString(timeZone: string, now: Date = new Date()): string {
  const key = toDayKey(now, { timezone: timeZone });
  if (key) return key;
  return Number.isNaN(now.getTime()) ? '' : now.toISOString().slice(0, 10);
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
