import { Hourglass, Repeat } from 'lucide-react';
import { effectiveShowDate, formatDueDate, isTaskEffectivelyDone } from '../api/format';
import type { Task } from '../api/types';
import { DueChip, TaskCheck } from '../card';

function isTaskBlocked(task: Task): boolean {
  return Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;
}

export interface FloatRowProps {
  task: Task;
  today: string;
  timeFormat: '12h' | '24h';
  expanded: boolean;
  upcoming: boolean;
  columnName?: string;
  pendingToggle: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}

export function FloatRow({
  task,
  today,
  timeFormat,
  expanded,
  upcoming,
  columnName,
  pendingToggle,
  onOpen,
  onToggleDone,
}: FloatRowProps) {
  const done = isTaskEffectivelyDone(task, today);
  const showDate = upcoming ? effectiveShowDate(task) : undefined;
  const blocked = isTaskBlocked(task);

  return (
    <li
      className="task-float-row"
      data-task-id={task.id}
      data-task-ref={task.ref}
      data-testid={`task-float-row-${task.ref}`}
      data-done={done || undefined}
    >
      <TaskCheck task={task} today={today} disabled={pendingToggle} onToggle={onToggleDone} />
      <button
        type="button"
        className="task-float-row-button"
        data-testid={`task-float-open-${task.ref}`}
        onClick={() => onOpen(task)}
      >
        <span className="task-float-title">
          {task.title}
          {task.parent_title && (
            <span className="task-float-parent"> · {task.parent_title}</span>
          )}
        </span>
        {blocked && (
          <Hourglass
            size={12}
            className="task-float-meta-icon"
            aria-label="Blocked"
            data-testid={`task-float-blocked-${task.ref}`}
          />
        )}
        {task.has_recurrence && (
          <Repeat
            size={12}
            className="task-float-meta-icon"
            aria-label="Repeats"
            data-testid={`task-float-repeat-${task.ref}`}
          />
        )}
        {expanded && columnName && (
          <span className="task-float-column" data-testid={`task-float-col-${task.ref}`}>
            {columnName}
          </span>
        )}
        {upcoming && showDate ? (
          <span className="task-due" data-testid={`task-float-shows-${task.ref}`}>
            Shows {formatDueDate(showDate, today)}
          </span>
        ) : (
          <DueChip task={task} today={today} timeFormat={timeFormat} />
        )}
      </button>
    </li>
  );
}
