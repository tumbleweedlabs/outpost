/*
 * Baseline Workbench Tasks panel: Inbox quick-add (handling external triggers
 * from + New, create:task, and Add to Tasks) plus active open task list with
 * check-off and click-to-open Task dialog.
 */
import { Hourglass, Repeat } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { showToast } from '../components/ui/toast';
import { isTaskEffectivelyDone } from '../tasks/api/format';
import { useCreateTask } from '../tasks/api/mutations';
import type { Task } from '../tasks/api/types';
import { DueChip, TaskCheck } from '../tasks/card-primitives';
import {
  TaskQuickAdd,
  type QuickAddSubmitPayload,
  type TaskQuickAddPrefill,
} from '../tasks/quick-add';
import { useWorkbenchStore } from './workbench-store';

function isTaskBlocked(task: Task): boolean {
  return Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;
}

export interface WorkbenchTasksPanelProps {
  userID: string;
  today: string;
  timeFormat: '12h' | '24h';
  inboxColumnID?: string;
  tasks: readonly Task[];
  isLoading: boolean;
  pendingToggle: boolean;
  onOpenTask: (ref: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onCloseWorkbench: () => void;
}

export function WorkbenchTasksPanel({
  userID,
  today,
  timeFormat,
  inboxColumnID,
  tasks,
  isLoading,
  pendingToggle,
  onOpenTask,
  onToggleDone,
  onCloseWorkbench,
}: WorkbenchTasksPanelProps) {
  const createTask = useCreateTask(userID);
  const quickAddRequest = useWorkbenchStore((s) => s.quickAddRequest);
  const clearQuickAddRequest = useWorkbenchStore((s) => s.clearQuickAddRequest);

  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [quickAddPrefill, setQuickAddPrefill] = useState<TaskQuickAddPrefill | null>(null);
  const [quickAddKey, setQuickAddKey] = useState(0);
  const [focusTick, setFocusTick] = useState(0);

  // Consume external quick-add triggers (+ New -> New task, create:task, Add to Tasks -> New task).
  useEffect(() => {
    if (!quickAddRequest) return;
    const req = quickAddRequest;
    clearQuickAddRequest(req.id);
    if (req.prefill) {
      setQuickAddPrefill(req.prefill);
      setQuickAddSeed(req.prefill.title ?? '');
    } else {
      setQuickAddPrefill(null);
      setQuickAddSeed(req.seed ?? '');
    }
    setQuickAddKey((k) => k + 1);
    setFocusTick((t) => t + 1);
  }, [clearQuickAddRequest, quickAddRequest]);

  // Focus the freshly mounted quick-add input after React commits the keyed remount.
  useEffect(() => {
    if (focusTick === 0) return;
    const input = quickAddInputRef.current;
    if (input && input.isConnected) {
      input.focus();
      return;
    }
    const frame = requestAnimationFrame(() => {
      quickAddInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTick, quickAddKey]);

  const handleQuickAddSubmit = useCallback(
    async (payload: QuickAddSubmitPayload): Promise<boolean> => {
      try {
        const created = await createTask.mutateAsync({
          ...payload.createExtras,
          title: payload.title,
          ...(inboxColumnID ? { column_id: inboxColumnID } : {}),
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.waitingOn.length > 0 ? { waiting_on: payload.waitingOn } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        setQuickAddSeed('');
        setQuickAddPrefill(null);
        showToast({
          id: 'workbench-quick-add',
          message: `Added to Inbox · ${created.ref}`,
          detail: created.title,
          action: {
            label: 'Open',
            run: () => onOpenTask(created.ref),
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask, inboxColumnID, onOpenTask],
  );

  return (
    <div className="workbench-tasks-panel" data-testid="workbench-tasks-panel">
      <div className="workbench-quick-add-wrap">
        <TaskQuickAdd
          key={quickAddKey}
          userID={userID}
          today={today}
          timeFormat={timeFormat}
          placeholder="Add to Inbox… try fri or #home"
          ariaLabel="Add a task to Inbox"
          initialValue={quickAddSeed}
          prefill={quickAddPrefill}
          autoFocus={false}
          inputRef={quickAddInputRef}
          testID="workbench-quick-add"
          className="workbench-quick-add"
          onSubmit={handleQuickAddSubmit}
          onPrefillConsumed={() => setQuickAddPrefill(null)}
          onClose={onCloseWorkbench}
        />
      </div>

      <ul className="workbench-task-rows" data-testid="workbench-task-rows">
        {tasks.map((task) => {
          const done = isTaskEffectivelyDone(task, today);
          const blocked = isTaskBlocked(task);
          return (
            <li
              key={task.id}
              className="workbench-task-row"
              data-task-id={task.id}
              data-task-ref={task.ref}
              data-testid={`workbench-task-row-${task.ref}`}
              data-done={done || undefined}
            >
              <TaskCheck
                task={task}
                today={today}
                disabled={pendingToggle}
                onToggle={onToggleDone}
              />
              <button
                type="button"
                className="workbench-task-row-button"
                data-testid={`workbench-task-open-${task.ref}`}
                onClick={() => onOpenTask(task.ref)}
              >
                <span className="workbench-task-title">
                  {task.title}
                  {task.parent_title && (
                    <span className="workbench-task-parent"> · {task.parent_title}</span>
                  )}
                </span>
                {blocked && (
                  <Hourglass
                    size={12}
                    className="workbench-task-meta-icon"
                    aria-label="Blocked"
                    data-testid={`workbench-task-blocked-${task.ref}`}
                  />
                )}
                {task.has_recurrence && (
                  <Repeat
                    size={12}
                    className="workbench-task-meta-icon"
                    aria-label="Repeats"
                    data-testid={`workbench-task-repeat-${task.ref}`}
                  />
                )}
                <DueChip task={task} today={today} timeFormat={timeFormat} />
              </button>
            </li>
          );
        })}
        {!isLoading && tasks.length === 0 && (
          <li className="workbench-task-empty" data-testid="workbench-task-empty">
            No open tasks.
          </li>
        )}
      </ul>
    </div>
  );
}
