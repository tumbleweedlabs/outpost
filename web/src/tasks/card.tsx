import { AlignLeft, Check, Repeat } from 'lucide-react';
import { useState } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionItemProps } from '../components/selection';
import { formatDueDate, formatTaskTime, isTaskEffectivelyDone, type Task, type TaskCardSlots } from './api';

const MAX_INLINE_OPEN_SUBTASKS = 5;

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

export function Card({
  task,
  today,
  timeFormat = '12h',
  selected,
  tabbable,
  pending,
  selectionProps,
  onSelect,
  onOpen,
  onToggleDone,
  slots,
}: {
  task: Task;
  today: string;
  timeFormat?: TimeFormat;
  selected: boolean;
  tabbable: boolean;
  pending?: boolean;
  selectionProps?: SelectionItemProps;
  onSelect?: (id: string) => void;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskCardSlots;
}) {
  const done = isTaskEffectivelyDone(task, today);
  const [expanded, setExpanded] = useState(false);
  const [showDone, setShowDone] = useState(false);

  const subtasks = (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at);
  const openSubs = subtasks.filter((s) => !s.completed_at);
  const doneSubs = subtasks.filter((s) => Boolean(s.completed_at));
  const visibleOpen = expanded ? openSubs : openSubs.slice(0, MAX_INLINE_OPEN_SUBTASKS);

  const slotCtx = { task, today };
  const hasMetaChips = slots?.metaChips?.(slotCtx);
  const tagsSlot = slots?.tags?.(slotCtx);
  const customSubtasksSlot = slots?.subtasks?.(slotCtx);
  const footerSlot = slots?.footer?.(slotCtx);

  return (
    <div className="task-card-wrap">
      <article
        className="task-card"
        data-task-id={task.id}
        data-task-ref={task.ref}
        data-testid={`task-card-${task.ref}`}
        data-done={done || undefined}
        data-selected={selected ? 'true' : undefined}
        tabIndex={tabbable ? 0 : -1}
        {...(selectionProps ?? {
          onClick: () => onSelect?.(task.id),
          onDoubleClick: () => onOpen?.(task),
        })}
        aria-label={`${task.ref} ${task.title}`}
      >
        <div className="task-card-title-row">
          <TaskCheck task={task} today={today} disabled={pending} onToggle={onToggleDone} />
          <h3 className="task-card-title">{task.title}</h3>
          {slots?.menu?.(slotCtx)}
        </div>
        <div className="task-card-meta">
          <DueChip task={task} today={today} timeFormat={timeFormat} />
          {(task.priority === 'high' || task.priority === 'medium') && (
            <span
              className="task-priority"
              data-priority={task.priority}
              aria-label={`${task.priority} priority`}
            >
              {task.priority === 'high' ? '!!' : '!'}
            </span>
          )}
          {task.has_recurrence && <Repeat size={12} aria-label="Repeats" data-testid={`task-repeat-${task.ref}`} />}
          {task.description && <AlignLeft size={12} aria-label="Has a description" />}
          {hasMetaChips}
          {task.return_date && done && (
            <span className="task-back" data-testid={`task-back-${task.ref}`}>
              Back {formatDueDate(task.return_date, today)}
            </span>
          )}
          <span className="task-number">{task.ref}</span>
        </div>
        {tagsSlot ??
          ((task.tags?.length ?? 0) > 0 && (
            <div className="task-tags" data-testid={`task-tags-${task.ref}`}>
              {task.tags!.slice(0, 2).map((tag) => (
                <span key={tag} className="task-tag">
                  #{tag}
                </span>
              ))}
              {task.tags!.length > 2 && (
                <span className="task-tag-more">+{task.tags!.length - 2}</span>
              )}
            </div>
          ))}
        {customSubtasksSlot ??
          (subtasks.length > 0 && (
            <ul
              className="task-subtasks"
              data-selection-ignore=""
              data-testid={`task-subtasks-${task.ref}`}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {visibleOpen.map((subtask) => (
                <SubtaskLine
                  key={subtask.id}
                  task={subtask}
                  today={today}
                  timeFormat={timeFormat}
                  pending={pending}
                  onOpen={onOpen}
                  onToggleDone={onToggleDone}
                />
              ))}
              {!expanded && openSubs.length > MAX_INLINE_OPEN_SUBTASKS && (
                <li>
                  <button
                    type="button"
                    className="task-more"
                    data-testid={`task-subtasks-more-${task.ref}`}
                    onClick={() => setExpanded(true)}
                  >
                    +{openSubs.length - MAX_INLINE_OPEN_SUBTASKS} more
                  </button>
                </li>
              )}
              {showDone &&
                doneSubs.map((subtask) => (
                  <SubtaskLine
                    key={subtask.id}
                    task={subtask}
                    today={today}
                    timeFormat={timeFormat}
                    pending={pending}
                    onOpen={onOpen}
                    onToggleDone={onToggleDone}
                  />
                ))}
              {doneSubs.length > 0 && (
                <li>
                  <button
                    type="button"
                    className="task-more"
                    data-testid={`task-subtasks-done-${task.ref}`}
                    aria-expanded={showDone}
                    onClick={() => setShowDone((open) => !open)}
                  >
                    {doneSubs.length}/{subtasks.length} done
                  </button>
                </li>
              )}
            </ul>
          ))}
        {footerSlot}
      </article>
    </div>
  );
}

function SubtaskLine({
  task,
  today,
  timeFormat,
  pending,
  onOpen,
  onToggleDone,
}: {
  task: Task;
  today: string;
  timeFormat: TimeFormat;
  pending?: boolean;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  const done = Boolean(task.completed_at);
  return (
    <li
      className="task-subtask"
      data-subtask-id={task.id}
      data-subtask-ref={task.ref}
      data-testid={`task-subtask-${task.ref}`}
      data-done={done || undefined}
    >
      <TaskCheck task={task} size="sm" disabled={pending} onToggle={onToggleDone} />
      <span className="task-subtask-title" onDoubleClick={() => onOpen?.(task)}>
        {task.title}
      </span>
      {task.due_date && <DueChip task={task} today={today} timeFormat={timeFormat} />}
    </li>
  );
}
