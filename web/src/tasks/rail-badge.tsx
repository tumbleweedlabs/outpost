import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { preferencesQuery } from '../api/queries';
import { msUntilNextMidnight, taskCountsQuery, useTasksTimezone } from './counts-query';
import './rail-badge.css';

export type TasksBadgeMode = 'count' | 'dot' | 'off';

/**
 * Reads the User's configured Tasks Rail badge mode. Returns undefined while
 * preferences are still loading so the rail does not issue an unnecessary
 * `/api/v1/tasks/counts` request when the badge is turned off.
 */
export function useTasksBadgeMode(userID: string): TasksBadgeMode | undefined {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  if (prefs) return prefs.tasks_badge_mode ?? 'count';
  return isError ? 'count' : undefined;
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
 * or overdue. Honors `tasks_badge_mode` (`count`, `dot`, or `off`), hides at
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

  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const schedule = () => {
      timer = window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
        schedule();
      }, msUntilNextMidnight(timezone));
    };
    schedule();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, queryClient, timezone, userID]);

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
