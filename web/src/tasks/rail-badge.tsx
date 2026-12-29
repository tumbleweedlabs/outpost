import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { preferencesQuery } from '../api/queries';
import { useToday } from '../lib/use-now';
import { taskCountsQuery, useTasksTimezone } from './api/counts';
import './rail-badge.css';

export type TasksBadgeMode = 'count' | 'dot' | 'off';

/**
 * Reads the User's configured Workspace-wide badge style. Returns undefined while
 * preferences are still loading so the rail does not issue an unnecessary
 * `/api/v1/tasks/counts` request when badges are turned off.
 */
export function useTasksBadgeMode(userID: string): TasksBadgeMode | undefined {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  if (prefs) return prefs.badge_mode ?? 'dot';
  return isError ? 'dot' : undefined;
}

function useRailTaskCounts(userID: string, badgeMode: TasksBadgeMode | undefined) {
  const timezone = useTasksTimezone(userID);
  return useQuery({
    ...taskCountsQuery(userID, timezone),
    enabled: badgeMode !== undefined && badgeMode !== 'off',
  });
}

export function useTasksRailAriaLabel(
  userID: string,
  baseTitle: string,
  badgeMode: TasksBadgeMode | undefined,
): string {
  const { data } = useRailTaskCounts(userID, badgeMode);
  const count = data?.today_count ?? 0;
  if (badgeMode === 'count' && count > 0) {
    return `${baseTitle}, ${count} due today`;
  }
  if (badgeMode === 'dot' && count > 0) {
    return `${baseTitle}, tasks due today`;
  }
  return baseTitle;
}

/**
 * Tasks Navigation Rail badge showing open Tasks and Subtasks due today
 * or overdue. Honors `badge_mode` (`dot`, `count`, or `off`), hides at
 * zero, updates on task SSE events (via the shared `['tasks']` query key
 * invalidation), and rolls over automatically at midnight in the user's
 * configured timezone when enabled.
 */
export function TasksRailBadge({
  userID,
  badgeMode,
}: {
  userID: string;
  badgeMode: TasksBadgeMode | undefined;
}) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  const { data } = useRailTaskCounts(userID, badgeMode);
  const active = badgeMode !== undefined && badgeMode !== 'off';
  const today = useToday(timezone);
  const lastSeenRef = useRef<{ userID: string; timezone: string; today: string }>({
    userID,
    timezone,
    today,
  });

  useEffect(() => {
    const prev = lastSeenRef.current;
    const sameContext = prev.userID === userID && prev.timezone === timezone;
    lastSeenRef.current = { userID, timezone, today };
    if (active && sameContext && prev.today !== today) {
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    }
  }, [active, queryClient, timezone, today, userID]);

  const count = data?.today_count ?? 0;
  if (!active || count <= 0) {
    return <span className="tasks-rail-slot" data-testid="tasks-rail-badge-slot" aria-hidden="true" />;
  }

  if (badgeMode === 'dot') {
    return (
      <span className="tasks-rail-slot" data-testid="tasks-rail-badge-slot" aria-hidden="true">
        <span className="tasks-rail-dot" data-testid="tasks-rail-dot" />
      </span>
    );
  }

  const countLabel = count > 99 ? '99+' : String(count);

  return (
    <span className="tasks-rail-slot" data-testid="tasks-rail-badge-slot" aria-hidden="true">
      <span className="tasks-rail-count" data-testid="tasks-rail-count">
        {countLabel}
      </span>
    </span>
  );
}
