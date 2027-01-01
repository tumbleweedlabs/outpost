import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { SelectionController } from '../components/selection';
import {
  registerCreateHandlers,
  useCreateRegistry,
  type CreateActionSeed,
} from '../shell/create-actions';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import type { Task, TaskActionExtensions, TaskColumn } from './api/types';
import {
  cleanupTaskLiveRegion,
  computeHorizontalColumnMove,
  computeVerticalReorder,
  isTaskColumnDrag,
  isTaskItemDrag,
} from './drag';
import {
  decideKeyboardMoveAction,
  focusTaskElement,
  isTaskKeyBlockedTarget,
  isTaskKeyOverlayOpen,
  resolveQueuedKeyboardMove,
  stepVertical,
  useTaskKeys,
  type QueuedTaskMove,
} from './keys';
import type { ListPrefs } from './list-view';
import type { TasksView } from './search-params';

export function useTasksShortcuts({
  isPhone,
  view,
  effectiveView,
  isArchiveOrTrash,
  listPrefs,
  columns,
  tasks,
  inboxColumn,
  keyGroups,
  selection,
  activeID,
  activeTask,
  overlayPaused,
  moveInFlightRef,
  movePending,
  undoInFlightRef,
  undoPending,
  undoSettleSeq,
  lastUndoSucceededRef,
  moveEpochRef,
  surfaceRef,
  quickAddInputRef,
  actionExtensions,
  onSetDraftColumnID,
  onOpenQuickAdd,
  onOpenTask,
  onDropMoveTask,
  onMoveTasks,
  onToggleDone,
}: {
  isPhone: boolean;
  view: TasksView;
  effectiveView: TasksView;
  isArchiveOrTrash: boolean;
  listPrefs: ListPrefs;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  inboxColumn: TaskColumn | undefined;
  keyGroups: readonly (readonly Task[])[];
  selection: SelectionController<Task>;
  activeID: string | null;
  activeTask: Task | undefined;
  overlayPaused: boolean;
  moveInFlightRef: React.RefObject<boolean>;
  movePending: boolean;
  undoInFlightRef: React.RefObject<boolean>;
  undoPending: boolean;
  undoSettleSeq: number;
  lastUndoSucceededRef: React.RefObject<boolean>;
  moveEpochRef: React.RefObject<number>;
  surfaceRef: React.RefObject<HTMLDivElement | null>;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  actionExtensions: TaskActionExtensions;
  onSetDraftColumnID: (columnID: string | null) => void;
  onOpenQuickAdd: (columnID: string, options?: { seed?: string }) => void;
  onOpenTask: (task: Task) => void;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
    options?: { keepFocus?: boolean; announcement?: string },
  ) => void;
  onMoveTasks: (targets: readonly Task[], column: TaskColumn) => void;
  onToggleDone: (
    task: Task,
    nextDone: boolean,
    options?: { keepFocus?: boolean },
  ) => void | Promise<boolean>;
}) {
  const navigate = useNavigate();

  useEffect(() => () => cleanupTaskLiveRegion(), []);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || isPhone) return;
    return autoScrollForElements({
      element: el,
      canScroll: ({ source }) => isTaskItemDrag(source.data) || isTaskColumnDrag(source.data),
    });
  }, [isPhone, surfaceRef]);

  const clearPendingCreate = useCreateRegistry((s) => s.clearPendingCreate);

  const focusInboxQuickAdd = useCallback(
    (seed?: CreateActionSeed) => {
      const pending = useCreateRegistry.getState().pendingRequest;
      if (pending?.action === 'tasks.newTask') {
        clearPendingCreate(pending.id);
      }
      if (isPhone) {
        onSetDraftColumnID(inboxColumn?.id ?? 'inbox');
        return;
      }
      if (view !== 'board') {
        void navigate({ to: '/tasks', search: { view: 'board' }, replace: true });
      }
      const targetID = inboxColumn?.id ?? 'inbox';
      onOpenQuickAdd(targetID, seed?.title ? { seed: seed.title } : undefined);
      requestAnimationFrame(() => {
        quickAddInputRef.current?.focus();
      });
    },
    [
      clearPendingCreate,
      inboxColumn?.id,
      isPhone,
      navigate,
      onOpenQuickAdd,
      onSetDraftColumnID,
      quickAddInputRef,
      view,
    ],
  );

  // Story 7: `+ New` and global `c` inside Tasks focus quick-add at the top of Inbox.
  useEffect(
    () => registerCreateHandlers({ 'tasks.newTask': focusInboxQuickAdd }),
    [focusInboxQuickAdd],
  );

  // Consume queued create requests triggered before LazyTasksPage mounted
  // (e.g. clicking `+ New task` on `/tasks` while the lazy chunk is still loading).
  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (pendingCreate?.action !== 'tasks.newTask') return;
    if (!inboxColumn) return;
    const req = pendingCreate;
    clearPendingCreate(req.id);
    focusInboxQuickAdd(req.seed);
  }, [clearPendingCreate, focusInboxQuickAdd, inboxColumn, pendingCreate]);

  const canKeyboardReorderVertical =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' ||
      (effectiveView === 'list' &&
        listPrefs.groupBy === 'column' &&
        listPrefs.sortBy === 'manual'));

  const canKeyboardMoveColumn =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' || (effectiveView === 'list' && listPrefs.groupBy === 'column'));

  const queuedUndoMoveRef = useRef<QueuedTaskMove | null>(null);

  // Clear any queued post-undo move when Tasks unmounts or hides inside React <Activity> (#1424)
  // so it never fires unexpectedly when the user returns later.
  useEffect(
    () => () => {
      queuedUndoMoveRef.current = null;
    },
    [],
  );

  const executeKeyboardReorderVertical = useCallback(
    (task: Task, direction: 'up' | 'down') => {
      const col = columns.find((c) => c.id === task.column_id);
      if (!col) return;
      const colCards = tasks.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === col.id,
      );
      const next = computeVerticalReorder(colCards, task.id, direction);
      if (!next) return;
      onDropMoveTask(
        task,
        col,
        {
          ...(next.before_id ? { before_id: next.before_id } : {}),
          ...(next.after_id ? { after_id: next.after_id } : {}),
        },
        {
          keepFocus: true,
          announcement: `Moved ${task.ref} ${direction} to position ${next.newIndex + 1} of ${next.total} in ${col.name}`,
        },
      );
    },
    [columns, onDropMoveTask, tasks],
  );

  const executeKeyboardMoveColumn = useCallback(
    (task: Task, direction: 'left' | 'right') => {
      const destCol = computeHorizontalColumnMove(columns, task.column_id, direction);
      if (!destCol) return;
      onDropMoveTask(task, destCol, {}, { keepFocus: true });
    },
    [columns, onDropMoveTask],
  );

  const handleKeyboardReorderVertical = useCallback(
    (direction: 'up' | 'down') => {
      const decision = decideKeyboardMoveAction({
        moveInFlight: moveInFlightRef.current,
        movePending,
        undoInFlight: undoInFlightRef.current,
        undoPending,
        moveEpoch: moveEpochRef.current,
        activeTask,
        command: { type: 'reorder-vertical', direction },
      });
      if (decision.type === 'queue') {
        queuedUndoMoveRef.current = decision.queued;
        return;
      }
      if (decision.type !== 'run' || !activeTask) return;
      executeKeyboardReorderVertical(activeTask, direction);
    },
    [
      activeTask,
      executeKeyboardReorderVertical,
      moveEpochRef,
      moveInFlightRef,
      movePending,
      undoInFlightRef,
      undoPending,
    ],
  );

  const handleKeyboardMoveColumn = useCallback(
    (direction: 'left' | 'right') => {
      const decision = decideKeyboardMoveAction({
        moveInFlight: moveInFlightRef.current,
        movePending,
        undoInFlight: undoInFlightRef.current,
        undoPending,
        moveEpoch: moveEpochRef.current,
        activeTask,
        command: { type: 'move-column', direction },
      });
      if (decision.type === 'queue') {
        queuedUndoMoveRef.current = decision.queued;
        return;
      }
      if (decision.type !== 'run' || !activeTask) return;
      executeKeyboardMoveColumn(activeTask, direction);
    },
    [
      activeTask,
      executeKeyboardMoveColumn,
      moveEpochRef,
      moveInFlightRef,
      movePending,
      undoInFlightRef,
      undoPending,
    ],
  );

  // Flush or discard any Shift+Arrow move queued while an Undo save was in flight
  // once the undo settles and React commits the restored task position/ETag (#1424).
  useEffect(() => {
    const queued = queuedUndoMoveRef.current;
    const outcome = resolveQueuedKeyboardMove({
      queued,
      moveInFlight: moveInFlightRef.current,
      movePending,
      undoInFlight: undoInFlightRef.current,
      undoPending,
      lastUndoSucceeded: lastUndoSucceededRef.current,
      moveEpoch: moveEpochRef.current,
      blocked: overlayPaused || isArchiveOrTrash || isPhone || selection.count > 1,
      activeID,
      activeTask,
      canReorderVertical: canKeyboardReorderVertical,
      canMoveColumn: canKeyboardMoveColumn,
    });
    if (outcome === 'idle' || outcome === 'wait') return;
    queuedUndoMoveRef.current = null;
    if (outcome !== 'execute' || !queued || !activeTask) return;
    if (queued.command.type === 'reorder-vertical') {
      executeKeyboardReorderVertical(activeTask, queued.command.direction);
    } else {
      executeKeyboardMoveColumn(activeTask, queued.command.direction);
    }
  }, [
    activeID,
    activeTask,
    canKeyboardMoveColumn,
    canKeyboardReorderVertical,
    executeKeyboardMoveColumn,
    executeKeyboardReorderVertical,
    isArchiveOrTrash,
    isPhone,
    lastUndoSucceededRef,
    moveEpochRef,
    moveInFlightRef,
    movePending,
    overlayPaused,
    selection.count,
    tasks,
    undoInFlightRef,
    undoPending,
    undoSettleSeq,
  ]);

  // Page-load arrow navigation, Enter to open, Escape to clear multi-selection,
  // and Shift+Arrow keyboard reordering/moving (Stories 27, 42).
  useTaskKeys({
    groups: keyGroups,
    activeID,
    activeTask,
    enableHorizontal: effectiveView === 'board',
    canClearSelection: selection.bulkActive,
    canReorderVertical: canKeyboardReorderVertical,
    canMoveColumn: canKeyboardMoveColumn,
    paused: overlayPaused || isArchiveOrTrash,
    onSelect: selection.setSingle,
    onOpen: onOpenTask,
    onClearSelection: selection.clear,
    onReorderVertical: handleKeyboardReorderVertical,
    onMoveColumn: handleKeyboardMoveColumn,
  });

  // Customizable Tasks shortcuts from User Settings (Stories 4, 7, 42, 44).
  const allShortcuts = useContext(ShellShortcuts);
  const taskShortcuts = useMemo(
    () => allShortcuts.filter((s) => s.scope === 'Tasks'),
    [allShortcuts],
  );

  useShortcuts(
    useCallback(
      (action) => {
        if (isTaskKeyOverlayOpen() || isTaskKeyBlockedTarget(document.activeElement)) return;
        switch (action) {
          case 'tasks.new':
            focusInboxQuickAdd();
            return;
          case 'tasks.next': {
            if (isArchiveOrTrash) return;
            const next = stepVertical(keyGroups, activeID, 'next');
            if (next) {
              selection.setSingle(next.id);
              focusTaskElement(next.id);
            }
            return;
          }
          case 'tasks.previous': {
            if (isArchiveOrTrash) return;
            const prev = stepVertical(keyGroups, activeID, 'previous');
            if (prev) {
              selection.setSingle(prev.id);
              focusTaskElement(prev.id);
            }
            return;
          }
          case 'tasks.complete': {
            if (isArchiveOrTrash) return;
            if (selection.count > 1) {
              const doneCol = columns.find((c) => c.role === 'done');
              const openSelected = selection.selectedItems.filter(
                (t) => !t.parent_id && !t.completed_at,
              );
              if (doneCol && openSelected.length > 0) {
                onMoveTasks(openSelected, doneCol);
              }
              return;
            }
            if (!activeTask) return;
            void onToggleDone(activeTask, !activeTask.completed_at, { keepFocus: true });
            return;
          }
          case 'tasks.trash': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onDelete && selection.selectedItems.length > 0) {
              void actionExtensions.onDelete(selection.selectedItems);
            }
            return;
          }
          case 'tasks.archive': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onArchive && selection.selectedItems.length > 0) {
              void actionExtensions.onArchive(selection.selectedItems);
            }
            return;
          }
          case 'tasks.snooze': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onSnooze && activeTask) {
              actionExtensions.onSnooze(activeTask);
            }
            return;
          }
          case 'tasks.waitingOn': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onWaitingOn && activeTask) {
              actionExtensions.onWaitingOn(activeTask);
            }
            return;
          }
        }
      },
      [
        actionExtensions,
        activeID,
        activeTask,
        columns,
        focusInboxQuickAdd,
        isArchiveOrTrash,
        keyGroups,
        onMoveTasks,
        onToggleDone,
        selection,
      ],
    ),
    overlayPaused,
    taskShortcuts,
    'Tasks',
  );
}
