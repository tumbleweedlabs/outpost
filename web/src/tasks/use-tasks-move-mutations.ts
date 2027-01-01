import { useCallback, useRef } from 'react';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import { formatDueDate } from './api/format';
import type { useMoveTask, useToggleTaskDone } from './api/mutations';
import { isOptimisticTaskID } from './api/optimistic-core';
import { getTaskRequest } from './api/queries';
import type { Task, TaskColumn } from './api/types';
import { announceTaskAction } from './drag';
import { focusTaskElement } from './keys';

export function useTasksMoveMutations({
  timezone,
  today,
  tasks,
  selection,
  selectionRef,
  moveTask,
  toggleDone,
  runTrackedUndo,
  bumpMoveEpoch,
}: {
  userID: string;
  timezone: string;
  today: string;
  tasks: readonly Task[];
  selection?: SelectionController<Task>;
  selectionRef?: React.RefObject<SelectionController<Task>>;
  moveTask: ReturnType<typeof useMoveTask>;
  toggleDone: ReturnType<typeof useToggleTaskDone>;
  runTrackedUndo?: (run: () => Promise<boolean>) => void;
  bumpMoveEpoch?: () => void;
}) {
  const moveInFlightRef = useRef(false);
  const executeUndo = useCallback(
    (run: () => Promise<boolean>) => {
      if (runTrackedUndo) {
        runTrackedUndo(run);
      } else {
        void run();
      }
    },
    [runTrackedUndo],
  );

  const handleDropMoveTask = useCallback(
    (
      task: Task,
      destColumn: TaskColumn,
      neighbor: { before_id?: string; after_id?: string },
      options?: { keepFocus?: boolean; announcement?: string },
    ) => {
      if (isOptimisticTaskID(task.id)) return;
      const prevColID = task.column_id;
      const wasCompleted = Boolean(task.completed_at);
      const sameColCards = tasks.filter(
        (t) =>
          !isOptimisticTaskID(t.id) &&
          !t.parent_id &&
          !t.deleted_at &&
          !t.archived_at &&
          t.column_id === prevColID,
      );
      const prevIndex = sameColCards.findIndex((t) => t.id === task.id);
      const prevBeforeID = prevIndex >= 0 ? sameColCards[prevIndex + 1]?.id : undefined;
      const prevAfterID = prevIndex > 0 ? sameColCards[prevIndex - 1]?.id : undefined;

      // Optimistic order/column update + concurrency-safe rollback happen inside useMoveTask.
      bumpMoveEpoch?.();
      moveInFlightRef.current = true;

      void moveTask
        .mutateAsync({
          task,
          column_id: destColumn.id,
          ...(neighbor.before_id && !isOptimisticTaskID(neighbor.before_id)
            ? { before_id: neighbor.before_id }
            : {}),
          ...(neighbor.after_id && !isOptimisticTaskID(neighbor.after_id)
            ? { after_id: neighbor.after_id }
            : {}),
        })
        .then(
          (updated) => {
            if (options?.keepFocus) {
              selection?.setSingle(task.id);
              focusTaskElement(task.id);
            }
            const cascaded = updated.cascaded_subtask_ids ?? [];
            const crossColumn = destColumn.id !== prevColID;
            const checkedOff = crossColumn && destColumn.role === 'done' && !wasCompleted;
            const liveMsg =
              options?.announcement ??
              (checkedOff
                ? `Checked off ${task.ref} and moved to ${destColumn.name}`
                : crossColumn
                  ? `Moved ${task.ref} to ${destColumn.name}`
                  : `Reordered ${task.ref} in ${destColumn.name}`);
            announceTaskAction(liveMsg);

            const details: string[] = [];
            if (checkedOff && updated.return_date) {
              details.push(`Back ${formatDueDate(updated.return_date, today)}`);
            }
            if (checkedOff && cascaded.length > 0) {
              details.push(
                `Also checked off ${cascaded.length} ${cascaded.length === 1 ? 'subtask' : 'subtasks'}`,
              );
            }

            showToast({
              id: 'tasks-move',
              message: checkedOff
                ? `Checked off ${task.ref}`
                : crossColumn
                  ? `Moved ${task.ref} to ${destColumn.name}`
                  : `Reordered ${task.ref}`,
              detail: details.length > 0 ? details.join(' · ') : undefined,
              action: {
                label: 'Undo',
                run: () => {
                  const initialSelection = selectionRef?.current ?? selection;
                  const priorAnchor = initialSelection?.anchor;
                  const priorSize = initialSelection?.selectedIds.size;
                  const undoNeighbor = prevBeforeID
                    ? { before_id: prevBeforeID }
                    : prevAfterID
                      ? { after_id: prevAfterID }
                      : {};
                  if (checkedOff) {
                    executeUndo(async () => {
                      try {
                        const restored = await toggleDone.mutateAsync({
                          task: updated,
                          done: false,
                          restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                          skipIfMatch: true,
                        });
                        if (undoNeighbor.before_id || undoNeighbor.after_id) {
                          try {
                            await moveTask.mutateAsync({
                              task: restored,
                              column_id: prevColID,
                              ...undoNeighbor,
                            });
                          } catch {
                            // Neighbor may have moved; task is already restored to its column.
                          }
                        }
                        const currentSelection = selectionRef?.current ?? selection;
                        if (
                          options?.keepFocus &&
                          currentSelection &&
                          currentSelection.anchor === priorAnchor &&
                          currentSelection.selectedIds.size === priorSize
                        ) {
                          currentSelection.setSingle(task.id);
                          focusTaskElement(task.id);
                        }
                        announceTaskAction(`Undid move of ${task.ref}`);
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
                    return;
                  }
                  executeUndo(async () => {
                    try {
                      const fresh = await getTaskRequest(task.id, timezone);
                      try {
                        await moveTask.mutateAsync({
                          task: fresh,
                          column_id: prevColID,
                          ...undoNeighbor,
                        });
                      } catch {
                        await moveTask.mutateAsync({ task: fresh, column_id: prevColID });
                      }
                      const currentSelection = selectionRef?.current ?? selection;
                      if (
                        options?.keepFocus &&
                        currentSelection &&
                        currentSelection.anchor === priorAnchor &&
                        currentSelection.selectedIds.size === priorSize
                      ) {
                        currentSelection.setSingle(task.id);
                        focusTaskElement(task.id);
                      }
                      announceTaskAction(`Undid move of ${task.ref}`);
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
        )
        .finally(() => {
          moveInFlightRef.current = false;
        });
    },
    [
      bumpMoveEpoch,
      executeUndo,
      moveTask,
      selection,
      selectionRef,
      tasks,
      timezone,
      today,
      toggleDone,
    ],
  );

  const handleMakeSubtask = useCallback(
    (source: Task, targetParent: Task) => {
      if (
        isOptimisticTaskID(source.id) ||
        isOptimisticTaskID(targetParent.id) ||
        source.parent_id ||
        source.has_recurrence ||
        targetParent.parent_id ||
        source.id === targetParent.id
      ) {
        return;
      }
      bumpMoveEpoch?.();
      const prevColID = source.column_id;
      const sameColCards = tasks.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === prevColID,
      );
      const prevIndex = sameColCards.findIndex((t) => t.id === source.id);
      const prevBeforeID = prevIndex >= 0 ? sameColCards[prevIndex + 1]?.id : undefined;
      const prevAfterID = prevIndex > 0 ? sameColCards[prevIndex - 1]?.id : undefined;

      void (async () => {
        // Fetch fresh task detail so Undo captures future-start Subtasks not shown on the Board.
        let latestSource = source;
        try {
          latestSource = await getTaskRequest(source.id, timezone);
        } catch {
          // Fall back to the cached Board copy if detail fetch fails.
        }
        const prevSubtaskIDs = (latestSource.subtasks ?? source.subtasks ?? [])
          .filter((s) => !s.deleted_at && !s.archived_at)
          .map((s) => s.id);

        moveTask.mutate(
          { task: latestSource, parent_id: targetParent.id },
          {
            onSuccess: () => {
              selection?.setSingle(targetParent.id);
              const msg = `Made ${source.ref} a subtask of ${targetParent.ref}`;
              announceTaskAction(msg);
              showToast({
                id: 'tasks-nest',
                message: msg,
                detail:
                  prevSubtaskIDs.length > 0
                    ? `Also moved ${prevSubtaskIDs.length} ${prevSubtaskIDs.length === 1 ? 'subtask' : 'subtasks'} under ${targetParent.ref}`
                    : undefined,
                action: {
                  label: 'Undo',
                  run: () => {
                    const initialSelection = selectionRef?.current ?? selection;
                    const priorAnchor = initialSelection?.anchor;
                    const priorSize = initialSelection?.selectedIds.size;
                    executeUndo(async () => {
                      try {
                        const freshSource = await getTaskRequest(source.id, timezone);
                        const undoNeighbor = prevBeforeID
                          ? { before_id: prevBeforeID }
                          : prevAfterID
                            ? { after_id: prevAfterID }
                            : {};
                        try {
                          await moveTask.mutateAsync({
                            task: freshSource,
                            parent_id: '',
                            column_id: prevColID,
                            ...undoNeighbor,
                          });
                        } catch {
                          await moveTask.mutateAsync({
                            task: freshSource,
                            parent_id: '',
                            column_id: prevColID,
                          });
                        }
                        for (const subID of prevSubtaskIDs) {
                          const freshSub = await getTaskRequest(subID, timezone);
                          await moveTask.mutateAsync({
                            task: freshSub,
                            parent_id: source.id,
                          });
                        }
                        const currentSelection = selectionRef?.current ?? selection;
                        if (
                          currentSelection &&
                          currentSelection.anchor === priorAnchor &&
                          currentSelection.selectedIds.size === priorSize
                        ) {
                          currentSelection.setSingle(source.id);
                        }
                        announceTaskAction(`Restored ${source.ref} as a top-level task`);
                        return true;
                      } catch (err) {
                        showToast({
                          message: 'Could not undo nesting',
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
            onError: (err) => {
              showToast({
                message: 'Could not make subtask',
                detail: err instanceof Error ? err.message : undefined,
                tone: 'error',
              });
            },
          },
        );
      })();
    },
    [bumpMoveEpoch, executeUndo, moveTask, selection, selectionRef, tasks, timezone],
  );

  const handlePromoteSubtask = useCallback(
    (
      subtask: Task,
      destColumn?: TaskColumn,
      neighbor?: { before_id?: string; after_id?: string },
    ) => {
      if (!subtask.parent_id || isOptimisticTaskID(subtask.id)) return;
      bumpMoveEpoch?.();
      const origParentID = subtask.parent_id;
      const wasCompleted = Boolean(subtask.completed_at);
      const parentTask = tasks.find((t) => t.id === origParentID);
      const siblings = (parentTask?.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at);
      const sibIdx = siblings.findIndex((s) => s.id === subtask.id);
      const prevSubBeforeID = sibIdx >= 0 ? siblings[sibIdx + 1]?.id : undefined;
      const prevSubAfterID = sibIdx > 0 ? siblings[sibIdx - 1]?.id : undefined;

      moveTask.mutate(
        {
          task: subtask,
          parent_id: '',
          ...(destColumn ? { column_id: destColumn.id } : {}),
          ...(neighbor?.before_id ? { before_id: neighbor.before_id } : {}),
          ...(neighbor?.after_id ? { after_id: neighbor.after_id } : {}),
        },
        {
          onSuccess: () => {
            selection?.setSingle(subtask.id);
            const msg = destColumn
              ? `Promoted ${subtask.ref} to ${destColumn.name}`
              : `Promoted ${subtask.ref} to a task`;
            announceTaskAction(msg);
            showToast({
              id: 'tasks-promote',
              message: msg,
              action: {
                label: 'Undo',
                run: () => {
                  executeUndo(async () => {
                    try {
                      const fresh = await getTaskRequest(subtask.id, timezone);
                      const undoNeighbor = prevSubBeforeID
                        ? { before_id: prevSubBeforeID }
                        : prevSubAfterID
                          ? { after_id: prevSubAfterID }
                          : {};
                      let restored: Task;
                      try {
                        restored = await moveTask.mutateAsync({
                          task: fresh,
                          parent_id: origParentID,
                          ...undoNeighbor,
                        });
                      } catch {
                        restored = await moveTask.mutateAsync({
                          task: fresh,
                          parent_id: origParentID,
                        });
                      }
                      if (wasCompleted && !restored.completed_at) {
                        await toggleDone.mutateAsync({
                          task: restored,
                          done: true,
                          skipIfMatch: true,
                        });
                      }
                      announceTaskAction(`Moved ${subtask.ref} back as a subtask`);
                      return true;
                    } catch (err) {
                      showToast({
                        message: 'Could not undo promotion',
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
          onError: (err) => {
            showToast({
              message: 'Could not promote subtask',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [bumpMoveEpoch, executeUndo, moveTask, selection, tasks, timezone, toggleDone],
  );

  const handleMakeTask = useCallback(
    (subtask: Task) => {
      handlePromoteSubtask(subtask);
    },
    [handlePromoteSubtask],
  );

  return {
    moveInFlightRef,
    handleDropMoveTask,
    handleMakeSubtask,
    handlePromoteSubtask,
    handleMakeTask,
  };
}
