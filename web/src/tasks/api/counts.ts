import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import {
  getBrowserTimeZone,
  resolveTimeZone,
  toDayKey,
  toWallClock,
  useDateTimePreferences,
} from '../../lib/date-time';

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

function wallClockParts(date: Date, timezone: string): { date: string; h: number; m: number; s: number } | null {
  const wall = toWallClock(date, { timezone });
  if (!wall) return null;
  return {
    date: wall.slice(0, 10),
    h: Number(wall.slice(11, 13)),
    m: Number(wall.slice(14, 16)),
    s: Number(wall.slice(17, 19)),
  };
}

/** Milliseconds until 00:00:01 on the next calendar day in the given IANA timezone (min 1s). */
export function msUntilNextMidnight(timeZone: string, now: Date = new Date()): number {
  const zone = resolveTimeZone(timeZone);
  const cur = wallClockParts(now, zone);
  if (!cur) return 60_000;
  const today = cur.date;
  let target = now.getTime() + ((24 - cur.h) * 3600 - cur.m * 60 - cur.s + 1) * 1000;
  for (let i = 0; i < 3; i++) {
    const cand = wallClockParts(new Date(target), zone);
    if (!cand) break;
    if (cand.date <= today) {
      target += ((24 - cand.h) * 3600 - cand.m * 60 - cand.s + 1) * 1000;
    } else {
      const secsIntoDay = cand.h * 3600 + cand.m * 60 + cand.s;
      if (secsIntoDay > 5) {
        const earlier = target - (secsIntoDay - 1) * 1000;
        const earlierParts = wallClockParts(new Date(earlier), zone);
        if (earlierParts && earlierParts.date > today) {
          target = earlier;
        } else {
          // Midnight itself was skipped by DST (e.g. 00:00 -> 01:00); keep the first instant of the new day.
          break;
        }
      } else {
        break;
      }
    }
  }
  return Math.max(1000, target - now.getTime());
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
