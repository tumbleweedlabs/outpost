import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { msUntilNextMidnight, useTaskCounts, useTasksTimezone } from './api';
import './tasks.css';

export function useTasksRailAriaLabel(userID: string, baseTitle: string): string {
  const { data } = useTaskCounts(userID);
  const count = data?.today_count ?? 0;
  if (count > 0) {
    return `${baseTitle}, ${count} due today`;
  }
  return baseTitle;
}

/**
 * Tasks Navigation Rail count badge showing open Tasks and Subtasks due today
 * or overdue. Hidden at zero; updates on task SSE events (via the shared
 * ['tasks'] query key invalidation) and automatically at midnight in the
 * user's configured timezone.
 */
export function TasksRailBadge({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  const { data } = useTaskCounts(userID);

  useEffect(() => {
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
  }, [queryClient, timezone, userID]);

  const count = data?.today_count ?? 0;
  if (count <= 0) {
    return <span className="tasks-rail-slot" data-testid="tasks-rail-badge-slot" aria-hidden="true" />;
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
