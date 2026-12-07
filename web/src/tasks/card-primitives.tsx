import { Check } from 'lucide-react';
import type { TimeFormat } from '../calendar/dates';
import { formatDueDate, formatTaskTime, isTaskEffectivelyDone } from './api/format';
import type { Task } from './api/types';
import './card-primitives.css';

export function TaskCheck({
  task,
  today,
  size = 'md',
  disabled,
  onToggle,
}: {
  task: Task;
  today?: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
  onToggle: (task: Task, nextDone: boolean) => void;
}) {
  const done = today ? isTaskEffectivelyDone(task, today) : Boolean(task.completed_at);
  return (
    <button
      type="button"
      className="task-check"
      data-size={size}
      data-done={done || undefined}
      data-testid={`task-check-${task.ref}`}
      disabled={disabled}
      aria-label={done ? `Mark ${task.title} not done` : `Check off ${task.title}`}
      aria-pressed={done}
      onClick={(event) => {
        event.stopPropagation();
        onToggle(task, !done);
      }}
    >
      {done && <Check size={size === 'sm' ? 10 : 12} strokeWidth={3} aria-hidden="true" />}
    </button>
  );
}

export function DueChip({
  task,
  today,
  timeFormat = '12h',
}: {
  task: Task;
  today: string;
  timeFormat?: TimeFormat;
}) {
  if (!task.due_date) return null;
  const done = isTaskEffectivelyDone(task, today);
  const overdue = !done && task.due_date < today;
  return (
    <span className="task-due" data-overdue={overdue || undefined}>
      {formatDueDate(task.due_date, today)}
      {task.due_time ? ` ${formatTaskTime(task.due_time, timeFormat)}` : ''}
    </span>
  );
}
