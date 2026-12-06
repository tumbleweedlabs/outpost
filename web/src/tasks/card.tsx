import { AlignLeft, Check, Repeat } from 'lucide-react';
import { formatDueDate, type Task, type TaskCardSlots } from './api';

export function TaskCheck({
  task,
  size = 'md',
  disabled,
  onToggle,
}: {
  task: Task;
  size?: 'sm' | 'md';
  disabled?: boolean;
  onToggle: (task: Task, nextDone: boolean) => void;
}) {
  const done = Boolean(task.completed_at);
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

export function DueChip({ task, today }: { task: Task; today: string }) {
  if (!task.due_date) return null;
  const done = Boolean(task.completed_at);
  const overdue = !done && task.due_date < today;
  return (
    <span className="task-due" data-overdue={overdue || undefined}>
      {formatDueDate(task.due_date, today)}
      {task.due_time ? ` ${task.due_time}` : ''}
    </span>
  );
}

export function Card({
  task,
  today,
  selected,
  tabbable,
  pending,
  onSelect,
  onOpen,
  onToggleDone,
  slots,
}: {
  task: Task;
  today: string;
  selected: boolean;
  tabbable: boolean;
  pending?: boolean;
  onSelect: (id: string) => void;
  onOpen?: (id: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskCardSlots;
}) {
  const done = Boolean(task.completed_at);
  const slotCtx = { task, today };
  const hasMetaChips = slots?.metaChips?.(slotCtx);
  const tagsSlot = slots?.tags?.(slotCtx);
  const subtasksSlot = slots?.subtasks?.(slotCtx);
  const footerSlot = slots?.footer?.(slotCtx);

  return (
    <div className="task-card-wrap">
      <article
        className="task-card"
        data-task-id={task.id}
        data-task-ref={task.ref}
        data-testid={`task-card-${task.ref}`}
        data-done={done || undefined}
        data-selected={selected || undefined}
        tabIndex={tabbable ? 0 : -1}
        onClick={() => onSelect(task.id)}
        onDoubleClick={() => onOpen?.(task.id)}
        aria-label={`${task.ref} ${task.title}`}
      >
        <div className="task-card-title-row">
          <TaskCheck task={task} disabled={pending} onToggle={onToggleDone} />
          <h3 className="task-card-title">{task.title}</h3>
          {slots?.menu?.(slotCtx)}
        </div>
        <div className="task-card-meta">
          <DueChip task={task} today={today} />
          {(task.priority === 'high' || task.priority === 'medium') && (
            <span
              className="task-priority"
              data-priority={task.priority}
              aria-label={`${task.priority} priority`}
            >
              {task.priority === 'high' ? '!!' : '!'}
            </span>
          )}
          {task.has_recurrence && <Repeat size={12} aria-label="Repeats" />}
          {task.description && <AlignLeft size={12} aria-label="Has a description" />}
          {hasMetaChips}
          {task.return_date && done && (
            <span className="task-back">Back {formatDueDate(task.return_date, today)}</span>
          )}
          <span className="task-number">{task.ref}</span>
        </div>
        {tagsSlot}
        {subtasksSlot}
        {footerSlot}
      </article>
    </div>
  );
}
