import { CalendarDays, Repeat } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import { SwipeableListProvider, SwipeableRow } from '../components/ui/swipeable-row';
import { effectiveShowDate, formatDueDate, isTaskEffectivelyDone } from './api/format';
import { isOptimisticTaskID } from './api/optimistic-core';
import type { Task, TaskWaitingOn } from './api/types';
import { DueChip, EventDeletedBanner, TaskCheck } from './card';
import {
  buildTaskSwipeActions,
  isTaskSwipeEnabled,
  taskSwipeResetKey,
  type TaskSwipeSurface,
} from './task-swipe';
import { isTaskBlocked, WaitingLine } from './waiting-picker';
import './list.css';
import './tasks.css';

export function TaskRow({
  task,
  today,
  timeFormat = '12h',
  isPhone,
  selected,
  tabbable,
  pending,
  completePending = false,
  swipeSurface,
  swipeScopeKey,
  selectionDisablesSwipe = false,
  selectionProps,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onSnoozeTask,
  onDeleteTask,
  extra,
}: {
  task: Task;
  today: string;
  timeFormat?: TimeFormat;
  isPhone: boolean;
  selected: boolean;
  tabbable: boolean;
  pending: boolean;
  completePending?: boolean;
  swipeSurface?: TaskSwipeSurface;
  swipeScopeKey?: string;
  selectionDisablesSwipe?: boolean;
  selectionProps?: ReturnType<SelectionController<Task>['getItemProps']>;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void | boolean | Promise<void | boolean>;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onSnoozeTask?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void | boolean | Promise<void | boolean>;
  extra?: ReactNode;
}) {
  const isOptimistic = isOptimisticTaskID(task.id);
  const done = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const swipeEnabled = Boolean(swipeSurface) && isTaskSwipeEnabled(task, selectionDisablesSwipe);
  const swipeActions = useMemo(
    () =>
      swipeSurface
        ? buildTaskSwipeActions({
            task,
            today,
            surface: swipeSurface,
            testIdPrefix: 'tasks',
            completeDisabled: completePending,
            onToggleDone,
            onSnoozeTask,
            onDeleteTask,
          })
        : null,
    [completePending, onDeleteTask, onSnoozeTask, onToggleDone, swipeSurface, task, today],
  );

  const rowChildren = (
    <>
      <TaskCheck
        task={task}
        today={today}
        disabled={pending || completePending || isOptimistic}
        onToggle={onToggleDone}
      />
      <span className="tasks-row-title">
        {task.title}
        {task.parent_title && <span className="tasks-row-parent"> · {task.parent_title}</span>}
      </span>
      {blocked && (
        <WaitingLine
          task={task}
          variant="row"
          pendingDismiss={pending}
          onDismissDeletedBlocker={onDismissDeletedBlocker}
        />
      )}
      {task.follow_event_deleted && (
        <EventDeletedBanner
          task={task}
          variant="row"
          pending={pending}
          onKeep={onKeepAfterEventDeleted}
          onDelete={onDeleteTask}
        />
      )}
      {(task.priority === 'high' || task.priority === 'medium') && (
        <span
          className="task-priority"
          data-priority={task.priority}
          aria-label={`${task.priority} priority`}
        >
          {task.priority === 'high' ? '!!' : '!'}
        </span>
      )}
      {task.has_recurrence && (
        <Repeat size={12} aria-label="Repeats" data-testid={`task-repeat-${task.ref}`} />
      )}
      {task.return_date && done && (
        <span className="task-back" data-testid={`task-back-${task.ref}`}>
          Back {formatDueDate(task.return_date, today)}
        </span>
      )}
      <DueChip task={task} today={today} timeFormat={timeFormat} />
      {extra}
      <span className="task-number">{task.ref}</span>
    </>
  );

  const sharedRowProps = {
    'data-task-id': task.id,
    'data-task-ref': task.ref,
    'data-blocked': blocked || undefined,
    'data-done': done || undefined,
    'data-selected': selected ? 'true' : undefined,
    tabIndex: tabbable ? 0 : -1,
    ...(selectionProps ?? {
      onClick: () => {
        if (isPhone) onOpen(task);
      },
      onDoubleClick: () => onOpen(task),
    }),
  };

  if (!swipeActions) {
    return (
      <li className="tasks-row" data-testid={`tasks-row-${task.ref}`} {...sharedRowProps}>
        {rowChildren}
      </li>
    );
  }

  return (
    <SwipeableRow
      as="li"
      rowId={task.id}
      resetKey={taskSwipeResetKey(swipeScopeKey ?? 'tasks', task)}
      enabled={swipeEnabled}
      fullSwipeLeftTarget="outer-edge"
      rightActions={swipeActions.rightActions}
      leftActions={swipeActions.leftActions}
      className="tasks-row tasks-row-swipe"
      foregroundClassName="tasks-row-content"
      testID={`tasks-row-${task.ref}`}
      {...sharedRowProps}
    >
      {rowChildren}
    </SwipeableRow>
  );
}

const TODAY_SWIPE_SURFACE: TaskSwipeSurface = { surface: 'today' };
const UPCOMING_SWIPE_SURFACE: TaskSwipeSurface = { surface: 'upcoming' };

export function TodayView({
  tasks,
  today,
  timeFormat,
  isPhone,
  loading,
  activeID,
  selection,
  pendingToggle,
  pendingToggleTaskIDs,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onSnoozeTask,
  onDeleteTask,
}: {
  tasks: readonly Task[];
  today: string;
  timeFormat: TimeFormat;
  isPhone: boolean;
  loading: boolean;
  activeID: string | null;
  selection: SelectionController<Task>;
  pendingToggle: boolean;
  pendingToggleTaskIDs?: ReadonlySet<string>;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void | boolean | Promise<void | boolean>;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onSnoozeTask?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void | boolean | Promise<void | boolean>;
}) {
  if (loading)
    return (
      <p className="tasks-empty" role="status">
        Loading Today…
      </p>
    );

  const overdue = tasks.filter(
    (t) => !isTaskEffectivelyDone(t, today) && t.due_date && t.due_date < today,
  );
  const dueToday = tasks.filter((t) => isTaskEffectivelyDone(t, today) || t.due_date === today);

  if (overdue.length === 0 && dueToday.length === 0) {
    return (
      <p className="tasks-empty" data-testid="tasks-today-empty">
        Nothing due today.
      </p>
    );
  }

  const firstID = overdue[0]?.id ?? dueToday[0]?.id ?? null;
  const anySelected = activeID !== null && tasks.some((t) => t.id === activeID);
  const selectionDisablesSwipe = selection.touchMode || selection.bulkActive;

  return (
    <SwipeableListProvider>
      <div className="tasks-list" data-testid="tasks-today">
        {overdue.length > 0 && (
          <section aria-label="Overdue" data-testid="tasks-today-overdue">
            <h2 className="tasks-group-heading" data-tone="overdue">
              Overdue · {overdue.length}
            </h2>
            <ul>
              {overdue.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  today={today}
                  timeFormat={timeFormat}
                  isPhone={isPhone}
                  selected={selection.isSelected(task.id)}
                  tabbable={anySelected ? activeID === task.id : task.id === firstID}
                  pending={pendingToggle}
                  completePending={pendingToggleTaskIDs?.has(task.id) ?? false}
                  swipeSurface={TODAY_SWIPE_SURFACE}
                  swipeScopeKey="today"
                  selectionDisablesSwipe={selectionDisablesSwipe}
                  selectionProps={isPhone ? undefined : selection.getItemProps(task)}
                  onOpen={onOpen}
                  onToggleDone={onToggleDone}
                  onDismissDeletedBlocker={onDismissDeletedBlocker}
                  onKeepAfterEventDeleted={onKeepAfterEventDeleted}
                  onSnoozeTask={onSnoozeTask}
                  onDeleteTask={onDeleteTask}
                />
              ))}
            </ul>
          </section>
        )}
        <section aria-label="Today" data-testid="tasks-today-due">
          <h2 className="tasks-group-heading">Today · {dueToday.length}</h2>
          <ul>
            {dueToday.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                today={today}
                timeFormat={timeFormat}
                isPhone={isPhone}
                selected={selection.isSelected(task.id)}
                tabbable={anySelected ? activeID === task.id : task.id === firstID}
                pending={pendingToggle}
                completePending={pendingToggleTaskIDs?.has(task.id) ?? false}
                swipeSurface={TODAY_SWIPE_SURFACE}
                swipeScopeKey="today"
                selectionDisablesSwipe={selectionDisablesSwipe}
                selectionProps={isPhone ? undefined : selection.getItemProps(task)}
                onOpen={onOpen}
                onToggleDone={onToggleDone}
                onDismissDeletedBlocker={onDismissDeletedBlocker}
                onKeepAfterEventDeleted={onKeepAfterEventDeleted}
                onSnoozeTask={onSnoozeTask}
                onDeleteTask={onDeleteTask}
              />
            ))}
          </ul>
        </section>
      </div>
    </SwipeableListProvider>
  );
}

export function UpcomingView({
  tasks,
  today,
  timeFormat,
  isPhone,
  loading,
  activeID,
  selection,
  pendingToggle,
  pendingToggleTaskIDs,
  pendingShowNow,
  onOpen,
  onToggleDone,
  onShowNow,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onSnoozeTask,
  onDeleteTask,
}: {
  tasks: readonly Task[];
  today: string;
  timeFormat: TimeFormat;
  isPhone: boolean;
  loading: boolean;
  activeID: string | null;
  selection: SelectionController<Task>;
  pendingToggle: boolean;
  pendingToggleTaskIDs?: ReadonlySet<string>;
  pendingShowNow: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void | boolean | Promise<void | boolean>;
  onShowNow: (task: Task) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onSnoozeTask?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void | boolean | Promise<void | boolean>;
}) {
  const groups = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const task of tasks) {
      const showDate = effectiveShowDate(task);
      if (!showDate) continue;
      const bucket = map.get(showDate);
      if (bucket) {
        bucket.push(task);
      } else {
        map.set(showDate, [task]);
      }
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [tasks]);

  if (loading)
    return (
      <p className="tasks-empty" role="status">
        Loading Upcoming…
      </p>
    );
  if (groups.length === 0) {
    return (
      <p className="tasks-empty" data-testid="tasks-upcoming-empty">
        No upcoming tasks.
      </p>
    );
  }

  const firstID = groups[0]?.[1]?.[0]?.id ?? null;
  const anySelected = activeID !== null && tasks.some((t) => t.id === activeID);
  const selectionDisablesSwipe = selection.touchMode || selection.bulkActive;

  return (
    <SwipeableListProvider>
      <div className="tasks-list" data-testid="tasks-upcoming">
        {groups.map(([date, list]) => (
          <section
            key={date}
            aria-label={`Shows ${formatDueDate(date, today)}`}
            data-testid={`tasks-upcoming-group-${date}`}
          >
            <h2 className="tasks-group-heading">
              <CalendarDays size={13} aria-hidden="true" />
              <span>
                Shows {formatDueDate(date, today)} · {list.length}
              </span>
            </h2>
            <ul>
              {list.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  today={today}
                  timeFormat={timeFormat}
                  isPhone={isPhone}
                  selected={selection.isSelected(task.id)}
                  tabbable={anySelected ? activeID === task.id : task.id === firstID}
                  pending={pendingToggle}
                  completePending={pendingToggleTaskIDs?.has(task.id) ?? false}
                  swipeSurface={UPCOMING_SWIPE_SURFACE}
                  swipeScopeKey="upcoming"
                  selectionDisablesSwipe={selectionDisablesSwipe}
                  selectionProps={isPhone ? undefined : selection.getItemProps(task)}
                  onOpen={onOpen}
                  onToggleDone={onToggleDone}
                  onDismissDeletedBlocker={onDismissDeletedBlocker}
                  onKeepAfterEventDeleted={onKeepAfterEventDeleted}
                  onSnoozeTask={onSnoozeTask}
                  onDeleteTask={onDeleteTask}
                  extra={
                    <button
                      type="button"
                      className="tasks-show-now"
                      data-selection-ignore=""
                      data-testid={`tasks-show-now-${task.ref}`}
                      disabled={pendingShowNow}
                      onClick={(event) => {
                        event.stopPropagation();
                        onShowNow(task);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      Show now
                    </button>
                  }
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </SwipeableListProvider>
  );
}
