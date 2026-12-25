import { useQueryClient } from '@tanstack/react-query';
import { Hourglass, ListTodo, Repeat } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { showToast } from '../components/ui/toast';
import { formatDueDate, isTaskEffectivelyDone } from './api/format';
import { useLinkedTasks, useMultiLinkedTasks } from './api/links';
import { useLocalToday, useTasksCalendarPrefs } from './api/queries';
import type { ToggleTaskDoneVariables } from './api/toggle-mutation';
import type { CompleteTaskResult, Task, TaskLinkKind } from './api/types';
import { DueChip, TaskCheck } from './card-primitives';
import type { TaskSurfaceNotice } from './add-to-tasks';
import { openTaskDialog } from '../workbench/workbench-store';
import './add-to-tasks.css';

export interface PartitionedLinkedTasks {
  waitingTasks: Task[];
  linkedTasks: Task[];
}

export function partitionLinkedTasks(
  tasks: readonly Task[],
  kind: TaskLinkKind,
  targetID?: string | null,
): PartitionedLinkedTasks {
  if (kind !== 'contact' || !targetID) {
    return { waitingTasks: [], linkedTasks: [...tasks] };
  }
  const waitingTasks: Task[] = [];
  const linkedTasks: Task[] = [];
  for (const task of tasks) {
    const isWaitingOnTarget = (task.waiting_on ?? []).some(
      (blocker) => blocker.kind === 'contact' && blocker.target_id === targetID,
    );
    if (isWaitingOnTarget) {
      waitingTasks.push(task);
    } else {
      linkedTasks.push(task);
    }
  }
  return { waitingTasks, linkedTasks };
}

export interface LinkedTasksListProps {
  userID: string;
  kind: TaskLinkKind;
  targetID?: string | null;
  /** Optional list of target IDs (e.g. all messages in a Mail conversation). */
  targetIDs?: readonly string[];
  /** Display name for Contact Waiting On group heading. */
  contactName?: string;
  heading?: string;
  headerAction?: ReactNode;
  hideWhenEmpty?: boolean;
  emptyText?: string;
  compact?: boolean;
  className?: string;
  testID?: string;
  onOpenTask?: (task: Task) => void;
  /** Optional surface-local notice handler (used inside modal `<dialog>` surfaces like DriveLightbox). */
  onNotice?: (notice: TaskSurfaceNotice) => void;
}

function LinkedTaskRow({
  task,
  today,
  timeFormat,
  pendingToggle,
  onToggleDone,
  onOpen,
}: {
  task: Task;
  today: string;
  timeFormat: '12h' | '24h';
  pendingToggle: boolean;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onOpen: (task: Task) => void;
}) {
  const done = isTaskEffectivelyDone(task, today);
  const blocked = Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;

  return (
    <li
      className="linked-tasks-row"
      data-task-id={task.id}
      data-task-ref={task.ref}
      data-done={done ? 'true' : undefined}
      data-testid={`linked-task-row-${task.ref}`}
    >
      <TaskCheck task={task} today={today} disabled={pendingToggle} onToggle={onToggleDone} />
      <button
        type="button"
        className="linked-tasks-row-button"
        data-testid={`linked-task-open-${task.ref}`}
        onClick={() => onOpen(task)}
      >
        <span className="linked-tasks-row-ref">{task.ref}</span>
        <span className="linked-tasks-row-title" title={task.title}>
          {task.title}
          {task.parent_title && (
            <span className="linked-tasks-row-parent"> · {task.parent_title}</span>
          )}
        </span>
        {blocked && (
          <Hourglass size={12} className="linked-tasks-row-icon" aria-label="Blocked" />
        )}
        {task.has_recurrence && (
          <Repeat size={12} className="linked-tasks-row-icon" aria-label="Repeats" />
        )}
        <DueChip task={task} today={today} timeFormat={timeFormat} />
      </button>
    </li>
  );
}

export function LinkedTasksList({
  userID,
  kind,
  targetID,
  targetIDs,
  contactName,
  heading = 'Linked tasks',
  headerAction,
  hideWhenEmpty = true,
  emptyText = 'No linked tasks.',
  compact = false,
  className,
  testID = 'linked-tasks-section',
  onOpenTask,
  onNotice,
}: LinkedTasksListProps) {
  const { timezone, timeFormat } = useTasksCalendarPrefs(userID);
  const today = useLocalToday(userID, timezone);
  const queryClient = useQueryClient();
  const toggleModuleRef = useRef<typeof import('./api/toggle-mutation') | null>(null);

  useEffect(() => {
    let active = true;
    void import('./api/toggle-mutation').then((mod) => {
      if (active) toggleModuleRef.current = mod;
    });
    return () => {
      active = false;
    };
  }, []);

  const runToggleMutation = useCallback(
    async (vars: ToggleTaskDoneVariables): Promise<CompleteTaskResult> => {
      const mod = toggleModuleRef.current ?? (await import('./api/toggle-mutation'));
      toggleModuleRef.current = mod;
      return mod.executeToggleTaskDone(queryClient, userID, timezone, vars);
    },
    [queryClient, timezone, userID],
  );

  const useMulti = Boolean(targetIDs && targetIDs.length > 0);
  const singleQuery = useLinkedTasks(userID, kind, targetID, { enabled: !useMulti });
  const multiQuery = useMultiLinkedTasks(userID, kind, targetIDs ?? [], { enabled: useMulti });

  const tasks = useMemo(
    () => (useMulti ? multiQuery.data : (singleQuery.data ?? [])),
    [multiQuery.data, singleQuery.data, useMulti],
  );
  const isLoading = useMulti ? multiQuery.isLoading : singleQuery.isLoading;

  const { waitingTasks, linkedTasks } = useMemo(
    () => partitionLinkedTasks(tasks, kind, targetID),
    [kind, targetID, tasks],
  );

  const handleToggleDone = useCallback(
    (task: Task, nextDone: boolean) => {
      void runToggleMutation({ task, done: nextDone }).then(
        (result) => {
          if (!nextDone) return;
          const cascaded = result.cascaded_subtask_ids ?? [];
          const details: string[] = [];
          if (result.return_date) {
            details.push(`Back ${formatDueDate(result.return_date, today)}`);
          }
          if (cascaded.length > 0) {
            details.push(
              `Also checked off ${cascaded.length} ${cascaded.length === 1 ? 'subtask' : 'subtasks'}`,
            );
          }
          const undoCheckOff = () => {
            void runToggleMutation({
              task: result,
              done: false,
              restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
              skipIfMatch: true,
            }).catch((err) => {
              showToast({
                message: 'Could not undo check-off',
                detail: err instanceof Error ? err.message : undefined,
                tone: 'error',
              });
            });
          };
          if (onNotice) {
            onNotice({
              message: `Checked off ${task.ref}`,
              detail: details.length > 0 ? details.join(' · ') : undefined,
              undo: undoCheckOff,
            });
          } else {
            showToast({
              id: 'tasks-check-off',
              message: `Checked off ${task.ref}`,
              detail: details.length > 0 ? details.join(' · ') : undefined,
              action: {
                label: 'Undo',
                run: undoCheckOff,
              },
            });
          }
        },
        (err) => {
          showToast({
            message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        },
      );
    },
    [onNotice, runToggleMutation, today],
  );

  const handleOpen = useCallback(
    (task: Task) => {
      if (onOpenTask) {
        onOpenTask(task);
        return;
      }
      openTaskDialog(task.ref);
    },
    [onOpenTask],
  );

  const totalCount = waitingTasks.length + linkedTasks.length;
  if (totalCount === 0 && hideWhenEmpty && !headerAction) {
    return null;
  }

  const waitingHeading = contactName ? `Waiting on ${contactName}` : 'Waiting on';

  return (
    <section
      className={className ? `linked-tasks-section ${className}` : 'linked-tasks-section'}
      data-compact={compact ? 'true' : undefined}
      data-kind={kind}
      data-testid={testID}
      aria-label={heading}
    >
      {kind === 'contact' && waitingTasks.length > 0 && (
        <div
          className="linked-tasks-group"
          data-waiting="true"
          data-testid="contact-waiting-on-tasks"
        >
          <div className="linked-tasks-head">
            <h3 className="linked-tasks-heading">
              <Hourglass size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{waitingHeading}</span>
              <span className="linked-tasks-count">{waitingTasks.length}</span>
            </h3>
          </div>
          <ul className="linked-tasks-list">
            {waitingTasks.map((task) => (
              <LinkedTaskRow
                key={task.id}
                task={task}
                today={today}
                timeFormat={timeFormat}
                pendingToggle={false}
                onToggleDone={handleToggleDone}
                onOpen={handleOpen}
              />
            ))}
          </ul>
        </div>
      )}

      {(linkedTasks.length > 0 || !hideWhenEmpty || headerAction) && (
        <div className="linked-tasks-group" data-testid="linked-tasks-group">
          <div className="linked-tasks-head">
            <h3 className="linked-tasks-heading">
              <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{heading}</span>
              {linkedTasks.length > 0 && (
                <span className="linked-tasks-count">{linkedTasks.length}</span>
              )}
            </h3>
            {headerAction}
          </div>

          {linkedTasks.length > 0 ? (
            <ul className="linked-tasks-list" data-testid="linked-tasks-list">
              {linkedTasks.map((task) => (
                <LinkedTaskRow
                  key={task.id}
                  task={task}
                  today={today}
                  timeFormat={timeFormat}
                  pendingToggle={false}
                  onToggleDone={handleToggleDone}
                  onOpen={handleOpen}
                />
              ))}
            </ul>
          ) : isLoading ? (
            <p className="linked-tasks-empty" role="status">
              Loading tasks…
            </p>
          ) : !hideWhenEmpty ? (
            <p className="linked-tasks-empty">{emptyText}</p>
          ) : null}
        </div>
      )}
    </section>
  );
}
