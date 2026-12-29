import { Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { TimeFormat } from '../../calendar/dates';
import { showToast } from '../../components/ui/toast';
import { useCreateTask } from '../api/mutations';
import type { Task } from '../api/types';
import { DueChip, TaskCheck } from '../card';
import '../tasks.css';
import './dialog.css';

export function TaskDialogSubtasksSection({
  userID,
  task,
  today,
  timeFormat,
  pendingToggle,
  movingTask,
  conflict,
  onSettleTitleAndFlush,
  onNavigateTask,
  onToggleDone,
  onMakeTask,
}: {
  userID: string;
  task: Task;
  today: string;
  timeFormat: TimeFormat;
  pendingToggle: boolean;
  movingTask: boolean;
  conflict: boolean;
  onSettleTitleAndFlush: () => void;
  onNavigateTask: (nextRef: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMakeTask: () => void;
}) {
  const createTask = useCreateTask(userID);
  const [newSubTitle, setNewSubTitle] = useState('');
  const [creatingSub, setCreatingSub] = useState(false);
  const subInputRef = useRef<HTMLInputElement | null>(null);

  const activeSubtasks = useMemo(
    () =>
      (task.subtasks ?? []).filter(
        (s) => !s.deleted_at && (task.archived_at ? true : !s.archived_at),
      ),
    [task.archived_at, task.subtasks],
  );

  const handleAddSubtask = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newSubTitle.trim();
    if (creatingSub || !trimmed) return;
    setCreatingSub(true);
    try {
      await createTask.mutateAsync({ title: trimmed, parent_id: task.id });
      setNewSubTitle('');
      requestAnimationFrame(() => subInputRef.current?.focus());
    } catch (err) {
      showToast({
        message: 'Could not add subtask',
        detail: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    } finally {
      setCreatingSub(false);
    }
  };

  return (
    <>
      {!task.parent_id &&
        (activeSubtasks.length > 0 || (!task.archived_at && !task.deleted_at)) && (
          <section className="task-dialog-section">
            <h3>Subtasks</h3>
            {activeSubtasks.length > 0 && (
              <ul className="task-dialog-subtasks" data-testid="task-dialog-subtasks">
                {activeSubtasks.map((subtask) => {
                  const subDone = Boolean(subtask.completed_at);
                  return (
                    <li key={subtask.id} data-done={subDone || undefined}>
                      <TaskCheck
                        task={subtask}
                        size="sm"
                        disabled={pendingToggle || Boolean(task.archived_at || subtask.archived_at)}
                        onToggle={onToggleDone}
                      />
                      <button
                        type="button"
                        data-testid={`task-dialog-subtask-${subtask.ref}`}
                        onClick={() => {
                          onSettleTitleAndFlush();
                          onNavigateTask(subtask.ref);
                        }}
                      >
                        {subtask.title}
                      </button>
                      <DueChip task={subtask} today={today} timeFormat={timeFormat} />
                      <span className="task-number">{subtask.ref}</span>
                    </li>
                  );
                })}
              </ul>
            )}
            {!task.archived_at && !task.deleted_at && (
              <form onSubmit={(event) => void handleAddSubtask(event)}>
                <label className="task-dialog-add-sub">
                  <Plus size={14} aria-hidden="true" />
                  <input
                    ref={subInputRef}
                    type="text"
                    value={newSubTitle}
                    disabled={creatingSub}
                    placeholder="Add subtask"
                    aria-label="Add subtask"
                    data-testid="task-dialog-add-subtask-input"
                    onChange={(event) => setNewSubTitle(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && newSubTitle) {
                        event.preventDefault();
                        event.stopPropagation();
                        setNewSubTitle('');
                      }
                    }}
                  />
                </label>
              </form>
            )}
          </section>
        )}

      {task.parent_id && (
        <div>
          <button
            type="button"
            className="secondary-button"
            data-testid="task-dialog-make-task"
            disabled={movingTask || conflict}
            onClick={onMakeTask}
          >
            Make task
          </button>
        </div>
      )}
    </>
  );
}
