import { useCallback } from 'react';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import { formatDueDate } from './api/format';
import type { useBulkTasks, useMoveTask, useToggleTaskDone } from './api/mutations';
import { isOptimisticTaskID } from './api/optimistic-core';
import type { Task, TaskColumn } from './api/types';
import { TASK_PRIORITY_OPTIONS } from './context-menu';
import { announceTaskAction } from './drag';
import { focusTaskElement } from './keys';
import { usePendingTaskToggleIDs } from './use-pending-toggle-ids';

export function useTasksFieldMutations({
  today,
  selection,
  selectionRef,
  toggleDone,
  moveTask,
  bulkTasks,
  runTrackedUndo,
  bumpMoveEpoch,
}: {
  today: string;
  selection: SelectionController<Task>;
  selectionRef: React.RefObject<SelectionController<Task>>;
  toggleDone: ReturnType<typeof useToggleTaskDone>;
  moveTask: ReturnType<typeof useMoveTask>;
  bulkTasks: ReturnType<typeof useBulkTasks>;
  runTrackedUndo: (run: () => Promise<boolean>) => void;
  bumpMoveEpoch: () => void;
}) {
  const { pendingToggleTaskIDs, runWithPendingToggle } = usePendingTaskToggleIDs();

  const handleToggleDone = useCallback(
    async (task: Task, nextDone: boolean, options?: { keepFocus?: boolean }): Promise<boolean> => {
      if (isOptimisticTaskID(task.id)) return false;
      bumpMoveEpoch();
      return runWithPendingToggle(task.id, async () => {
        try {
          const result = await toggleDone.mutateAsync({ task, done: nextDone });
          if (options?.keepFocus) {
            selection.setSingle(task.id);
            focusTaskElement(task.id);
          }
          if (!nextDone) return true;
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
          showToast({
            id: 'tasks-check-off',
            message: `Checked off ${task.ref}`,
            detail: details.length > 0 ? details.join(' · ') : undefined,
            action: {
              label: 'Undo',
              run: () => {
                const priorAnchor = selectionRef.current.anchor;
                const priorSize = selectionRef.current.selectedIds.size;
                runTrackedUndo(async () => {
                  try {
                    await toggleDone.mutateAsync({
                      task: result,
                      done: false,
                      restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                      skipIfMatch: true,
                    });
                    if (
                      options?.keepFocus &&
                      selectionRef.current.anchor === priorAnchor &&
                      selectionRef.current.selectedIds.size === priorSize
                    ) {
                      selectionRef.current.setSingle(task.id);
                      focusTaskElement(task.id);
                    }
                    return true;
                  } catch (err) {
                    showToast({
                      message: 'Could not undo check-off',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                    return false;
                  }
                });
              },
            },
          });
          return true;
        } catch (err) {
          showToast({
            message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
          return false;
        }
      });
    },
    [
      bumpMoveEpoch,
      runTrackedUndo,
      runWithPendingToggle,
      selection,
      selectionRef,
      today,
      toggleDone,
    ],
  );

  const handleMoveTasks = useCallback(
    (rawTargets: readonly Task[], column: TaskColumn) => {
      const targets = rawTargets.filter((t) => !isOptimisticTaskID(t.id));
      if (targets.length === 0) return;
      bumpMoveEpoch();
      const snapshot = targets.map((t) => ({
        task: t,
        prevColumnID: t.column_id,
      }));
      if (targets.length === 1) {
        const target = targets[0]!;
        const prevColID = target.column_id;
        void moveTask.mutateAsync({ task: target, column_id: column.id }).then(
          (updated) => {
            const cascaded = updated.cascaded_subtask_ids ?? [];
            const liveMsg =
              column.role === 'done' && !target.completed_at
                ? `Checked off ${target.ref} and moved to ${column.name}`
                : `Moved ${target.ref} to ${column.name}`;
            announceTaskAction(liveMsg);
            showToast({
              id: 'tasks-move',
              message: `Moved ${target.ref} to ${column.name}`,
              action: {
                label: 'Undo',
                run: () => {
                  runTrackedUndo(async () => {
                    try {
                      if (column.role === 'done' && !target.completed_at) {
                        await toggleDone.mutateAsync({
                          task: updated,
                          done: false,
                          restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                          skipIfMatch: true,
                        });
                      } else {
                        await moveTask.mutateAsync({ task: updated, column_id: prevColID });
                      }
                      return true;
                    } catch (err) {
                      showToast({
                        message: 'Could not undo move',
                        detail: err instanceof Error ? err.message : undefined,
                        tone: 'error',
                      });
                      return false;
                    }
                  });
                },
              },
            });
          },
          (err) => {
            showToast({
              message: 'Could not move task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        );
        return;
      }

      void bulkTasks
        .mutateAsync({
          action: 'move',
          task_ids: targets.map((t) => t.id),
          column_id: column.id,
        })
        .then(
          (result) => {
            const count = result.updated_count;
            if (count === 0) {
              showToast({ message: `Selected tasks are already in ${column.name}` });
              return;
            }
            const cascadedSet = new Set(result.cascaded_subtask_ids ?? []);
            const updatedByID = new Map((result.tasks ?? []).map((t) => [t.id, t]));
            showToast({
              id: 'tasks-bulk-move',
              message: `Moved ${count} ${count === 1 ? 'task' : 'tasks'} to ${column.name}`,
              action: {
                label: 'Undo',
                run: () => {
                  const byPrevCol = new Map<string, string[]>();
                  const toUncomplete: { updated: Task; cascaded: string[] }[] = [];
                  for (const { task: orig, prevColumnID } of snapshot) {
                    if (prevColumnID === column.id) continue;
                    const updated = updatedByID.get(orig.id);
                    const subCascaded = (orig.subtasks ?? [])
                      .filter((s) => cascadedSet.has(s.id))
                      .map((s) => s.id);
                    if (
                      column.role === 'done' &&
                      !orig.completed_at &&
                      updated &&
                      subCascaded.length > 0
                    ) {
                      toUncomplete.push({ updated, cascaded: subCascaded });
                    } else {
                      const bucket = byPrevCol.get(prevColumnID) ?? [];
                      bucket.push(orig.id);
                      byPrevCol.set(prevColumnID, bucket);
                    }
                  }
                  runTrackedUndo(async () => {
                    try {
                      await Promise.all([
                        ...[...byPrevCol.entries()].map(([colID, ids]) =>
                          bulkTasks.mutateAsync({
                            action: 'move',
                            task_ids: ids,
                            column_id: colID,
                          }),
                        ),
                        ...toUncomplete.map(({ updated, cascaded }) =>
                          toggleDone.mutateAsync({
                            task: updated,
                            done: false,
                            restoreSubtaskIDs: cascaded,
                            skipIfMatch: true,
                          }),
                        ),
                      ]);
                      return true;
                    } catch (err) {
                      showToast({
                        message: 'Could not undo move',
                        detail: err instanceof Error ? err.message : undefined,
                        tone: 'error',
                      });
                      return false;
                    }
                  });
                },
              },
            });
          },
          (err) => {
            showToast({
              message: 'Could not move tasks',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        );
    },
    [bulkTasks, bumpMoveEpoch, moveTask, runTrackedUndo, toggleDone],
  );

  const handleSetPriority = useCallback(
    (rawTargets: readonly Task[], priority: Task['priority']) => {
      const targets = rawTargets.filter((t) => !isOptimisticTaskID(t.id));
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({ id: t.id, prevPriority: t.priority }));
      const label = TASK_PRIORITY_OPTIONS.find((opt) => opt.value === priority)?.label ?? priority;
      void bulkTasks
        .mutateAsync({
          action: 'priority',
          task_ids: targets.map((t) => t.id),
          priority,
        })
        .then(
          (result) => {
            const count = result.updated_count;
            if (count === 0) return;
            showToast({
              id: 'tasks-bulk-priority',
              message:
                targets.length === 1
                  ? `Set ${targets[0]!.ref} priority to ${label}`
                  : `Set priority to ${label} for ${count} ${count === 1 ? 'task' : 'tasks'}`,
              action: {
                label: 'Undo',
                run: () => {
                  const byPrev = new Map<Task['priority'], string[]>();
                  for (const item of snapshot) {
                    if (item.prevPriority === priority) continue;
                    const bucket = byPrev.get(item.prevPriority) ?? [];
                    bucket.push(item.id);
                    byPrev.set(item.prevPriority, bucket);
                  }
                  void Promise.all(
                    [...byPrev.entries()].map(([prevPrio, ids]) =>
                      bulkTasks.mutateAsync({
                        action: 'priority',
                        task_ids: ids,
                        priority: prevPrio,
                      }),
                    ),
                  ).catch((err) => {
                    showToast({
                      message: 'Could not undo priority change',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  });
                },
              },
            });
          },
          (err) => {
            showToast({
              message: 'Could not update priority',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        );
    },
    [bulkTasks],
  );

  const handleSetDueDate = useCallback(
    (rawTargets: readonly Task[], dueDate: string) => {
      const targets = rawTargets.filter((t) => !isOptimisticTaskID(t.id));
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({
        id: t.id,
        prevDueDate: t.due_date ?? '',
        prevDueTime: t.due_time ?? '',
      }));
      void bulkTasks
        .mutateAsync({
          action: 'due_date',
          task_ids: targets.map((t) => t.id),
          due_date: dueDate,
        })
        .then(
          (result) => {
            const count = result.updated_count;
            if (count === 0) return;
            showToast({
              id: 'tasks-bulk-due',
              message: dueDate
                ? `Updated due date for ${count} ${count === 1 ? 'task' : 'tasks'}`
                : `Cleared due date for ${count} ${count === 1 ? 'task' : 'tasks'}`,
              action: {
                label: 'Undo',
                run: () => {
                  const byPrev = new Map<string, { date: string; time: string; ids: string[] }>();
                  for (const item of snapshot) {
                    const key = `${item.prevDueDate}|${item.prevDueTime}`;
                    const entry = byPrev.get(key) ?? {
                      date: item.prevDueDate,
                      time: item.prevDueTime,
                      ids: [],
                    };
                    entry.ids.push(item.id);
                    byPrev.set(key, entry);
                  }
                  void Promise.all(
                    [...byPrev.values()].map(({ date, time, ids }) =>
                      bulkTasks.mutateAsync({
                        action: 'due_date',
                        task_ids: ids,
                        due_date: date,
                        ...(date && time ? { due_time: time } : {}),
                      }),
                    ),
                  ).catch((err) => {
                    showToast({
                      message: 'Could not undo due date change',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  });
                },
              },
            });
          },
          (err) => {
            showToast({
              message: 'Could not update due date',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        );
    },
    [bulkTasks],
  );

  const handleApplyTags = useCallback(
    async (rawTargets: readonly Task[], addTags: string[], removeTags: string[]) => {
      const targets = rawTargets.filter((t) => !isOptimisticTaskID(t.id));
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({
        id: t.id,
        prevTags: new Set(t.tags ?? []),
      }));
      let result;
      try {
        result = await bulkTasks.mutateAsync({
          action: 'tag',
          task_ids: targets.map((t) => t.id),
          ...(addTags.length > 0 ? { add_tags: addTags } : {}),
          ...(removeTags.length > 0 ? { remove_tags: removeTags } : {}),
        });
      } catch (err) {
        showToast({
          message: 'Could not update tags',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return;
      }
      const count = result.updated_count;
      if (count === 0) return;
      showToast({
        id: 'tasks-bulk-tag',
        message:
          targets.length === 1
            ? `Updated tags on ${targets[0]!.ref}`
            : `Updated tags on ${count} ${count === 1 ? 'task' : 'tasks'}`,
        action: {
          label: 'Undo',
          run: () => {
            const grouped = new Map<string, { add: string[]; remove: string[]; ids: string[] }>();
            for (const item of snapshot) {
              const undoRemove = addTags.filter((tag) => !item.prevTags.has(tag)).sort();
              const undoAdd = removeTags.filter((tag) => item.prevTags.has(tag)).sort();
              if (undoAdd.length === 0 && undoRemove.length === 0) continue;
              const key = `${undoAdd.join(',')}|${undoRemove.join(',')}`;
              const bucket = grouped.get(key) ?? { add: undoAdd, remove: undoRemove, ids: [] };
              bucket.ids.push(item.id);
              grouped.set(key, bucket);
            }
            void Promise.all(
              [...grouped.values()].map(({ add, remove, ids }) =>
                bulkTasks.mutateAsync({
                  action: 'tag',
                  task_ids: ids,
                  ...(add.length > 0 ? { add_tags: add } : {}),
                  ...(remove.length > 0 ? { remove_tags: remove } : {}),
                }),
              ),
            ).catch((err) => {
              showToast({
                message: 'Could not undo tag update',
                detail: err instanceof Error ? err.message : undefined,
                tone: 'error',
              });
            });
          },
        },
      });
    },
    [bulkTasks],
  );

  return {
    pendingToggleTaskIDs,
    handleToggleDone,
    handleMoveTasks,
    handleSetPriority,
    handleSetDueDate,
    handleApplyTags,
  };
}
