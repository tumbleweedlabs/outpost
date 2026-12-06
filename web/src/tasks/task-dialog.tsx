import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, ChevronUp, MoreHorizontal, Plus, X } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { APIError } from '../api/result';
import { showToast } from '../components/ui/toast';
import {
  getTaskRequest,
  patchTaskRequest,
  useCreateTask,
  useDeleteTask,
  useMoveTask,
  useTask,
  useTasksTimezone,
  type Task,
  type TaskColumn,
  type TaskDialogSlots,
  type TaskPatch,
  type TasksView,
} from './api';
import { DueChip, TaskCheck } from './card';

const MarkdownEditor = lazy(() =>
  import('../notes/markdown-editor').then((module) => ({ default: module.MarkdownEditor })),
);

const AUTOSAVE_DELAY_MS = 350;

const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && Boolean(target.closest('input, textarea, select, [contenteditable]'));

export function orderedBoardTasks(tasks: readonly Task[], columns: readonly TaskColumn[]): Task[] {
  const byCol = new Map<string, Task[]>();
  for (const col of columns) byCol.set(col.id, []);
  for (const t of tasks) {
    if (t.parent_id || t.deleted_at || t.archived_at) continue;
    byCol.get(t.column_id)?.push(t);
  }
  const ordered: Task[] = [];
  for (const col of columns) {
    const bucket = byCol.get(col.id);
    if (bucket) ordered.push(...bucket);
  }
  return ordered;
}

export function dialogSiblings(
  task: Task,
  contextTasks: readonly Task[],
  columns: readonly TaskColumn[],
  view: TasksView,
  today: string,
  parentTask?: Task | null,
  listDoneOpen = false,
): Task[] {
  if (task.parent_id) {
    const parent = parentTask ?? contextTasks.find((t) => t.id === task.parent_id);
    const subs = (parent?.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at);
    return subs.length > 0 ? subs : [task];
  }
  if (view === 'today') {
    const overdue = contextTasks.filter((t) => !t.completed_at && t.due_date && t.due_date < today);
    const dueToday = contextTasks.filter((t) => t.completed_at || t.due_date === today);
    return [...overdue, ...dueToday];
  }
  if (view === 'list') {
    const visibleCols = listDoneOpen ? columns : columns.filter((c) => c.role !== 'done');
    return orderedBoardTasks(contextTasks, visibleCols);
  }
  if (view === 'board') {
    return orderedBoardTasks(contextTasks, columns);
  }
  return contextTasks.filter((t) => !t.parent_id);
}

export function resolveTitleForSave(
  draftTitle: string,
  savedTitle: string,
): { action: 'restore' | 'noop' | 'save'; title: string } {
  const trimmed = draftTitle.trim();
  if (!trimmed) return { action: 'restore', title: savedTitle };
  if (trimmed === savedTitle.trim()) return { action: 'noop', title: savedTitle };
  return { action: 'save', title: trimmed };
}

export function shouldDropNewTaskDraft(draftTitle: string, draftDescription: string): boolean {
  return draftTitle.trim() === '' && draftDescription.trim() === '';
}

export function formatFooterDate(isoTimestamp: string, timeZone: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;
  const nowYear = new Date().getFullYear();
  const sameYear = date.getFullYear() === nowYear;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
      timeZone,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export interface TaskDialogHostProps {
  userID: string;
  taskRef: string | null;
  draftColumnID?: string | null;
  view: TasksView;
  listDoneOpen?: boolean;
  today: string;
  columns: readonly TaskColumn[];
  contextTasks: readonly Task[];
  pendingToggle: boolean;
  onNavigateTask: (nextRef: string) => void;
  onClose: (closedTask: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
}

export function TaskDialogHost({
  userID,
  taskRef,
  draftColumnID = null,
  view,
  listDoneOpen = false,
  today,
  columns,
  contextTasks,
  pendingToggle,
  onNavigateTask,
  onClose,
  onToggleDone,
  slots,
}: TaskDialogHostProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const flushRef = useRef<() => void>(() => {});
  const pressedOutsideRef = useRef(false);
  const pendingSubtaskEscapeRef = useRef(false);
  const stepFocusRef = useRef<'prev' | 'next' | null>(null);

  const isOpen = Boolean(taskRef) || Boolean(draftColumnID);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const { data: fetchedTask, isLoading, error } = useTask(userID, taskRef);

  // Use cached task from contextTasks for instant initial render when available.
  const cachedTask = useMemo(() => {
    if (!taskRef) return undefined;
    const norm = taskRef.trim().toLowerCase();
    for (const t of contextTasks) {
      if (t.id === taskRef || t.ref.toLowerCase() === norm) return t;
      for (const sub of t.subtasks ?? []) {
        if (sub.id === taskRef || sub.ref.toLowerCase() === norm) return sub;
      }
    }
    return undefined;
  }, [contextTasks, taskRef]);

  const task = fetchedTask ?? cachedTask ?? null;
  const { data: fetchedParent } = useTask(userID, task?.parent_id ?? null);
  const parentTask = useMemo(() => {
    if (!task?.parent_id) return null;
    return fetchedParent ?? contextTasks.find((t) => t.id === task.parent_id) ?? null;
  }, [contextTasks, fetchedParent, task?.parent_id]);

  const setRef = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen, taskRef, draftColumnID]);

  const handleClose = useCallback(() => {
    pendingSubtaskEscapeRef.current = false;
    stepFocusRef.current = null;
    flushRef.current();
    onClose(task);
  }, [onClose, task]);

  const handleEscape = useCallback(() => {
    flushRef.current();
    if (task?.parent_id) {
      pendingSubtaskEscapeRef.current = true;
      const parentTarget = parentTask?.ref ?? task.parent_id;
      onNavigateTask(parentTarget);
      return;
    }
    pendingSubtaskEscapeRef.current = false;
    stepFocusRef.current = null;
    onClose(task);
  }, [onClose, onNavigateTask, parentTask?.ref, task]);

  const isOutsideDialog = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left
      || event.clientX > rect.right
      || event.clientY < rect.top
      || event.clientY > rect.bottom
    );
  };

  const label = task ? `${task.ref} ${task.title}` : draftColumnID ? 'New task' : 'Task';

  return (
    <dialog
      ref={setRef}
      className="task-dialog"
      data-testid="task-dialog"
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        handleEscape();
      }}
      onClose={(event) => {
        const dialog = event.currentTarget;
        if (pendingSubtaskEscapeRef.current) {
          pendingSubtaskEscapeRef.current = false;
          // Chromium can bypass cancel.preventDefault() when Esc is pressed
          // with no prior user activation (e.g. immediately after a deep link).
          // Keep the dialog open while stepping back to the parent task.
          if (isOpenRef.current && !dialog.open) {
            dialog.showModal();
          }
          return;
        }
        if (isOpenRef.current) {
          // If the browser closed the modal itself on a top-level task, sync
          // router/selection state so the app never thinks the dialog is open.
          handleClose();
        }
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = event.target === event.currentTarget && isOutsideDialog(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        const wasOutside = pressedOutsideRef.current;
        pressedOutsideRef.current = false;
        if (wasOutside && event.target === event.currentTarget && isOutsideDialog(event, event.currentTarget)) {
          handleClose();
        }
      }}
    >
      {isOpen && task && (
        <TaskDialogBody
          key={task.id}
          userID={userID}
          task={task}
          parentTask={parentTask}
          view={view}
          listDoneOpen={listDoneOpen}
          today={today}
          columns={columns}
          contextTasks={contextTasks}
          pendingToggle={pendingToggle}
          dialogEl={dialogEl}
          flushRef={flushRef}
          stepFocusRef={stepFocusRef}
          onNavigateTask={onNavigateTask}
          onClose={handleClose}
          onToggleDone={onToggleDone}
          slots={slots}
        />
      )}
      {isOpen && !task && draftColumnID && (
        <NewTaskDialogBody
          key={`draft-${draftColumnID}`}
          userID={userID}
          columnID={draftColumnID}
          columns={columns}
          flushRef={flushRef}
          onCreated={onNavigateTask}
          onClose={() => onClose(null)}
        />
      )}
      {isOpen && !task && !draftColumnID && (
        <div className="task-dialog-body">
          <header className="task-dialog-header">
            <span className="task-dialog-crumbs">{taskRef ?? 'Task'}</span>
            <div className="task-dialog-nav">
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                data-testid="task-dialog-close"
                onClick={handleClose}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </header>
          <div className="task-dialog-status" role="status">
            {isLoading
              ? 'Loading task…'
              : error instanceof APIError && error.status === 404
                ? `Task ${taskRef} could not be found.`
                : 'Could not load this task.'}
          </div>
        </div>
      )}
    </dialog>
  );
}

interface TaskDialogBodyProps {
  userID: string;
  task: Task;
  parentTask: Task | null;
  view: TasksView;
  listDoneOpen: boolean;
  today: string;
  columns: readonly TaskColumn[];
  contextTasks: readonly Task[];
  pendingToggle: boolean;
  dialogEl: HTMLDialogElement | null;
  flushRef: MutableRefObject<() => void>;
  stepFocusRef: MutableRefObject<'prev' | 'next' | null>;
  onNavigateTask: (nextRef: string) => void;
  onClose: () => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
}

function TaskDialogBody({
  userID,
  task,
  parentTask,
  view,
  listDoneOpen,
  today,
  columns,
  contextTasks,
  pendingToggle,
  dialogEl,
  flushRef,
  stepFocusRef,
  onNavigateTask,
  onClose,
  onToggleDone,
  slots,
}: TaskDialogBodyProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const timezone = useTasksTimezone(userID);
  const createTask = useCreateTask(userID);
  const moveTask = useMoveTask(userID);
  const deleteTask = useDeleteTask(userID);

  const [title, setTitle] = useState(task.title);
  const [newSubTitle, setNewSubTitle] = useState('');
  const [creatingSub, setCreatingSub] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  const subInputRef = useRef<HTMLInputElement | null>(null);
  const prevBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);

  // Keep refs synchronized for serialized ETag-safe autosave and mutations.
  const latestTaskRef = useRef(task);
  const latestEtagRef = useRef(task.etag);
  const titleRef = useRef(title);
  const savedTitleRef = useRef(task.title);
  const pendingPatchRef = useRef<TaskPatch>({});
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());
  const conflictRef = useRef(false);
  const deletedRef = useRef(false);

  titleRef.current = title;
  if (task.etag !== latestTaskRef.current.etag && !conflictRef.current) {
    latestEtagRef.current = task.etag;
    if (task.title !== latestTaskRef.current.title && title === latestTaskRef.current.title) {
      setTitle(task.title);
    }
    savedTitleRef.current = task.title;
  }
  latestTaskRef.current = task;

  const siblings = useMemo(
    () => dialogSiblings(task, contextTasks, columns, view, today, parentTask, listDoneOpen),
    [columns, contextTasks, listDoneOpen, parentTask, task, today, view],
  );
  const currentIndex = siblings.findIndex((s) => s.id === task.id);
  const prev = currentIndex > 0 ? siblings[currentIndex - 1] : undefined;
  const next = currentIndex >= 0 && currentIndex < siblings.length - 1 ? siblings[currentIndex + 1] : undefined;

  // Preserve keyboard focus on the header Previous/Next button across steps.
  useLayoutEffect(() => {
    const dir = stepFocusRef.current;
    if (!dir) return;
    stepFocusRef.current = null;
    const primary = dir === 'prev' ? prevBtnRef.current : nextBtnRef.current;
    const fallback = dir === 'prev' ? nextBtnRef.current : prevBtnRef.current;
    if (primary && !primary.disabled) {
      primary.focus();
    } else if (fallback && !fallback.disabled) {
      fallback.focus();
    }
  }, [stepFocusRef]);

  const updateCaches = useCallback(
    (updated: Task) => {
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (existing) => {
          if (!existing) return existing;
          if (existing.id === updated.id) {
            return { ...updated, subtasks: updated.subtasks ?? existing.subtasks };
          }
          if (updated.parent_id && existing.id === updated.parent_id && existing.subtasks?.length) {
            return {
              ...existing,
              subtasks: existing.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
            };
          }
          return existing;
        },
      );
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (list) =>
          list?.map((item) => {
            if (item.id === updated.id) {
              return { ...updated, subtasks: updated.subtasks ?? item.subtasks };
            }
            if (updated.parent_id && item.id === updated.parent_id && item.subtasks?.length) {
              return {
                ...item,
                subtasks: item.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
              };
            }
            return item;
          }),
      );
      // Narrow invalidation avoids refetching wikilink-ref widgets on every edit pause.
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'counts'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'columns'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'detail'] });
    },
    [queryClient, userID],
  );

  const flushPending = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (conflictRef.current || deletedRef.current) {
      pendingPatchRef.current = {};
      return;
    }
    const batch = pendingPatchRef.current;
    if (Object.keys(batch).length === 0) return;
    pendingPatchRef.current = {};

    const taskID = latestTaskRef.current.id;
    inFlightRef.current = inFlightRef.current.then(async () => {
      if (conflictRef.current || deletedRef.current) return;
      let currentBatch = batch;
      for (;;) {
        try {
          const updated = await patchTaskRequest(taskID, latestEtagRef.current, currentBatch);
          latestEtagRef.current = updated.etag;
          savedTitleRef.current = updated.title;
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            // Stop autosave on version conflict instead of overwriting another device's edit.
            conflictRef.current = true;
            pendingPatchRef.current = {};
            setConflict(true);
            return;
          }
          showToast({
            message: 'Could not save task changes',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
        if (conflictRef.current || deletedRef.current) return;
        const followUp = pendingPatchRef.current;
        if (Object.keys(followUp).length === 0) break;
        pendingPatchRef.current = {};
        currentBatch = followUp;
      }
    });
  }, [updateCaches]);

  const queuePatch = useCallback(
    (patch: TaskPatch, immediate = false) => {
      if (conflictRef.current || deletedRef.current) return;
      pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
      if (immediate) {
        flushPending();
        return;
      }
      if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        flushPending();
      }, AUTOSAVE_DELAY_MS);
    },
    [flushPending],
  );

  const settleTitleAndFlush = useCallback(() => {
    if (conflictRef.current || deletedRef.current) {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      pendingPatchRef.current = {};
      return;
    }
    const decision = resolveTitleForSave(titleRef.current, savedTitleRef.current);
    if (decision.action === 'restore') {
      setTitle(decision.title);
      delete pendingPatchRef.current.title;
    } else if (decision.action === 'save') {
      pendingPatchRef.current = { ...pendingPatchRef.current, title: decision.title };
    }
    flushPending();
  }, [flushPending]);

  const handleReloadLatest = useCallback(async () => {
    setReloading(true);
    try {
      const fresh = await getTaskRequest(latestTaskRef.current.id);
      conflictRef.current = false;
      pendingPatchRef.current = {};
      latestEtagRef.current = fresh.etag;
      savedTitleRef.current = fresh.title;
      setTitle(fresh.title);
      setConflict(false);
      updateCaches(fresh);
      setReloadSeq((n) => n + 1);
    } catch (err) {
      showToast({
        message: 'Could not reload task',
        detail: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    } finally {
      setReloading(false);
    }
  }, [updateCaches]);

  // Serialize Check off / Move / Make task behind any in-flight PATCH so they share the latest ETag.
  const queueSerializedAction = useCallback(
    (action: () => Promise<void> | void) => {
      settleTitleAndFlush();
      inFlightRef.current = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        await action();
      });
    },
    [settleTitleAndFlush],
  );

  const handleToggleCurrentDone = useCallback(
    (target: Task, nextDone: boolean) => {
      if (target.id !== latestTaskRef.current.id) {
        onToggleDone(target, nextDone);
        return;
      }
      queueSerializedAction(() => {
        onToggleDone({ ...latestTaskRef.current, etag: latestEtagRef.current }, nextDone);
      });
    },
    [onToggleDone, queueSerializedAction],
  );

  useEffect(() => {
    flushRef.current = settleTitleAndFlush;
    return () => {
      settleTitleAndFlush();
    };
  }, [flushRef, settleTitleAndFlush]);

  // Keyboard stepping (j/k, ArrowUp/ArrowDown) and x check-off while not typing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (menuOpen || isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if ((event.key === 'ArrowDown' || event.key === 'j') && next) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(next.ref);
      } else if ((event.key === 'ArrowUp' || event.key === 'k') && prev) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(prev.ref);
      } else if (event.key === 'x') {
        event.preventDefault();
        handleToggleCurrentDone(latestTaskRef.current, !Boolean(latestTaskRef.current.completed_at));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleCurrentDone, menuOpen, next, onNavigateTask, prev, settleTitleAndFlush]);

  const column = columns.find((c) => c.id === task.column_id);
  const activeSubtasks = useMemo(
    () => (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at),
    [task.subtasks],
  );
  const done = Boolean(task.completed_at);

  const handleColumnChange = (nextColumnID: string) => {
    if (!nextColumnID || nextColumnID === task.column_id || task.parent_id) return;
    queueSerializedAction(async () => {
      try {
        const updated = await moveTask.mutateAsync({
          task: latestTaskRef.current,
          column_id: nextColumnID,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          conflictRef.current = true;
          setConflict(true);
          return;
        }
        showToast({
          message: 'Could not move task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  };

  const handleMakeTask = () => {
    if (!task.parent_id) return;
    queueSerializedAction(async () => {
      try {
        const updated = await moveTask.mutateAsync({
          task: latestTaskRef.current,
          parent_id: '',
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        showToast({ message: `Promoted ${task.ref} to a task` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          conflictRef.current = true;
          setConflict(true);
          return;
        }
        showToast({
          message: 'Could not promote subtask',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  };

  const handleDelete = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    pendingPatchRef.current = {};
    deletedRef.current = true;
    inFlightRef.current = inFlightRef.current.then(async () => {
      try {
        await deleteTask.mutateAsync({ task: latestTaskRef.current, etag: latestEtagRef.current });
        showToast({ message: `Moved ${task.ref} to Trash` });
        onClose();
      } catch (err) {
        deletedRef.current = false;
        showToast({
          message: 'Could not delete task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  };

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

  const copyText = (text: string, labelText: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => showToast({ message: labelText }),
      () => showToast({ message: 'Could not copy to clipboard', tone: 'error' }),
    );
  };

  const mainSections = slots?.sections?.filter((s) => s.column === 'main') ?? [];
  const fieldSections = slots?.sections?.filter((s) => s.column === 'fields') ?? [];

  return (
    <div className="task-dialog-body">
      <header className="task-dialog-header">
        <nav className="task-dialog-crumbs" aria-label="Breadcrumb" data-testid="task-dialog-crumbs">
          <span className="task-dialog-column">{column?.name ?? 'Inbox'}</span>
          <ChevronRight size={12} aria-hidden="true" />
          {task.parent_id && (
            <>
              <button
                type="button"
                className="task-dialog-crumb-parent"
                data-testid="task-dialog-parent-crumb"
                onClick={() => {
                  settleTitleAndFlush();
                  onNavigateTask(parentTask?.ref ?? task.parent_id!);
                }}
              >
                {parentTask ? `${parentTask.ref} ${parentTask.title}` : task.parent_title ?? 'Parent task'}
              </button>
              <ChevronRight size={12} aria-hidden="true" />
            </>
          )}
          <span className="task-dialog-crumb-current" data-testid="task-dialog-ref">
            {task.parent_id ? `${task.ref} ${title || task.title}` : task.ref}
          </span>
        </nav>

        <div className="task-dialog-nav">
          <button
            ref={prevBtnRef}
            type="button"
            className="icon-button"
            aria-label="Previous task (k)"
            data-testid="task-dialog-prev"
            disabled={!prev}
            onClick={() => {
              if (!prev) return;
              stepFocusRef.current = 'prev';
              settleTitleAndFlush();
              onNavigateTask(prev.ref);
            }}
          >
            <ChevronUp size={16} aria-hidden="true" />
          </button>
          <button
            ref={nextBtnRef}
            type="button"
            className="icon-button"
            aria-label="Next task (j)"
            data-testid="task-dialog-next"
            disabled={!next}
            onClick={() => {
              if (!next) return;
              stepFocusRef.current = 'next';
              settleTitleAndFlush();
              onNavigateTask(next.ref);
            }}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <BaseMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <BaseMenu.Trigger
              className="icon-button"
              aria-label="Task actions"
              data-testid="task-dialog-menu"
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </BaseMenu.Trigger>
            <BaseMenu.Portal container={dialogEl ?? undefined}>
              <BaseMenu.Positioner side="bottom" align="end" sideOffset={4} className="menu-positioner">
                <BaseMenu.Popup className="menu-popup" aria-label={`Actions for ${task.ref}`}>
                  <BaseMenu.Item
                    className="menu-item"
                    onClick={() => handleToggleCurrentDone(task, !done)}
                  >
                    {done ? 'Mark not done' : 'Check off'}
                  </BaseMenu.Item>
                  {task.parent_id && (
                    <BaseMenu.Item className="menu-item" onClick={handleMakeTask}>
                      Make task
                    </BaseMenu.Item>
                  )}
                  {!task.parent_id && columns.length > 1 && (
                    <>
                      <BaseMenu.Separator className="menu-separator" />
                      {columns
                        .filter((c) => c.id !== task.column_id)
                        .map((c) => (
                          <BaseMenu.Item
                            key={c.id}
                            className="menu-item"
                            onClick={() => handleColumnChange(c.id)}
                          >
                            Move to {c.name}
                          </BaseMenu.Item>
                        ))}
                    </>
                  )}
                  {slots?.menuItems && slots.menuItems.length > 0 && (
                    <>
                      <BaseMenu.Separator className="menu-separator" />
                      {slots.menuItems.map((item) => (
                        <BaseMenu.Item
                          key={item.id}
                          className={item.danger ? 'menu-item tasks-menu-danger' : 'menu-item'}
                          onClick={() => item.onSelect(task)}
                        >
                          {item.label}
                        </BaseMenu.Item>
                      ))}
                    </>
                  )}
                  <BaseMenu.Separator className="menu-separator" />
                  <BaseMenu.Item
                    className="menu-item"
                    onClick={() => copyText(`${window.location.origin}/tasks/${task.ref}`, `Copied link to ${task.ref}`)}
                  >
                    Copy link
                  </BaseMenu.Item>
                  <BaseMenu.Item
                    className="menu-item"
                    onClick={() => copyText(task.ref, `Copied ${task.ref}`)}
                  >
                    Copy {task.ref}
                  </BaseMenu.Item>
                  <BaseMenu.Separator className="menu-separator" />
                  <BaseMenu.Item
                    className="menu-item tasks-menu-danger"
                    onClick={handleDelete}
                  >
                    Delete
                  </BaseMenu.Item>
                </BaseMenu.Popup>
              </BaseMenu.Positioner>
            </BaseMenu.Portal>
          </BaseMenu.Root>
          <button
            type="button"
            className="icon-button"
            aria-label="Close"
            data-testid="task-dialog-close"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {conflict && (
        <div className="task-dialog-conflict" role="alert" data-testid="task-dialog-conflict">
          <span>This task changed elsewhere. Reload the latest version before editing.</span>
          <button
            type="button"
            className="secondary-button"
            data-testid="task-dialog-reload"
            disabled={reloading}
            onClick={() => void handleReloadLatest()}
          >
            {reloading ? 'Reloading…' : 'Reload latest'}
          </button>
        </div>
      )}

      <div className="task-dialog-columns">
        <div className="task-dialog-main" data-testid="task-dialog-main">
          <div className="task-dialog-title-row">
            <TaskCheck task={task} disabled={pendingToggle || conflict} onToggle={handleToggleCurrentDone} />
            <input
              type="text"
              className="task-dialog-title"
              data-testid="task-dialog-title"
              aria-label="Title"
              value={title}
              disabled={conflict}
              onChange={(event) => {
                const val = event.target.value;
                setTitle(val);
                if (val.trim()) {
                  queuePatch({ title: val.trim() });
                } else {
                  delete pendingPatchRef.current.title;
                }
              }}
              onBlur={settleTitleAndFlush}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  settleTitleAndFlush();
                  event.currentTarget.blur();
                }
              }}
            />
          </div>

          <div className="task-dialog-description">
            <Suspense fallback={<div className="task-dialog-description-loading" aria-busy="true" />}>
              <MarkdownEditor
                standalone
                docKey={`${task.id}:${reloadSeq}`}
                userID={userID}
                initialContent={task.description}
                placeholder="Add a description (Markdown)…"
                ariaLabel="Description"
                enableTaskLinks
                testID="task-dialog-description"
                onChange={(nextDesc) => queuePatch({ description: nextDesc })}
                onBlur={flushPending}
                onOpenTask={(ref) => {
                  settleTitleAndFlush();
                  onNavigateTask(ref);
                }}
                onOpenNote={(noteID, line) => {
                  settleTitleAndFlush();
                  void navigate({ to: '/notes/$noteId', params: { noteId: noteID }, search: line ? { line } : {} });
                }}
              />
            </Suspense>
          </div>

          {!task.parent_id && (
            <section className="task-dialog-section">
              <h3>Subtasks</h3>
              {activeSubtasks.length > 0 && (
                <ul className="task-dialog-subtasks" data-testid="task-dialog-subtasks">
                  {activeSubtasks.map((subtask) => {
                    const subDone = Boolean(subtask.completed_at);
                    return (
                      <li key={subtask.id} data-done={subDone || undefined}>
                        <TaskCheck task={subtask} size="sm" disabled={pendingToggle} onToggle={onToggleDone} />
                        <button
                          type="button"
                          data-testid={`task-dialog-subtask-${subtask.ref}`}
                          onClick={() => {
                            settleTitleAndFlush();
                            onNavigateTask(subtask.ref);
                          }}
                        >
                          {subtask.title}
                        </button>
                        <DueChip task={subtask} today={today} />
                        <span className="task-number">{subtask.ref}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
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
            </section>
          )}

          {task.parent_id && (
            <div>
              <button
                type="button"
                className="secondary-button"
                data-testid="task-dialog-make-task"
                disabled={moveTask.isPending || conflict}
                onClick={handleMakeTask}
              >
                Make task
              </button>
            </div>
          )}

          {slots?.links && (
            <section className="task-dialog-section" data-testid="task-dialog-links-slot">
              <h3>Links</h3>
              {slots.links(task)}
            </section>
          )}

          {mainSections.map((section) => (
            <div key={section.id} data-slot-id={section.id}>
              {section.render(task)}
            </div>
          ))}
        </div>

        <aside className="task-dialog-fields" data-testid="task-dialog-fields">
          <Field label="Column">
            <select
              aria-label="Column"
              data-testid="task-dialog-column"
              value={task.column_id}
              disabled={Boolean(task.parent_id) || moveTask.isPending || conflict}
              onChange={(event) => handleColumnChange(event.target.value)}
            >
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>

          {slots?.schedule ? (
            <div data-testid="task-dialog-schedule-slot">{slots.schedule(task)}</div>
          ) : (
            <>
              <Field label="Due date">
                <input
                  type="date"
                  aria-label="Due date"
                  data-testid="task-dialog-due-date"
                  value={task.due_date ?? ''}
                  disabled={conflict}
                  onChange={(event) => {
                    const nextDate = event.target.value;
                    if (!nextDate) {
                      queuePatch({ due_date: '', due_time: '' }, true);
                    } else {
                      queuePatch({ due_date: nextDate }, true);
                    }
                  }}
                />
              </Field>
              <Field label="Due time">
                <input
                  type="time"
                  aria-label="Due time"
                  data-testid="task-dialog-due-time"
                  value={task.due_time ?? ''}
                  disabled={!task.due_date || conflict}
                  onChange={(event) => queuePatch({ due_time: event.target.value }, true)}
                />
              </Field>
              <Field label="Show on Board from">
                <input
                  type="date"
                  aria-label="Show on Board from"
                  data-testid="task-dialog-start-date"
                  value={task.start_date ?? ''}
                  disabled={conflict}
                  onChange={(event) => queuePatch({ start_date: event.target.value }, true)}
                />
              </Field>
            </>
          )}

          <Field label="Priority">
            <select
              aria-label="Priority"
              data-testid="task-dialog-priority"
              value={task.priority}
              disabled={conflict}
              onChange={(event) =>
                queuePatch({ priority: event.target.value as Task['priority'] }, true)
              }
            >
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>

          <Field label="Tags">
            <div data-testid="task-dialog-tags-slot">
              {slots?.tags ? slots.tags(task) : <span className="task-dialog-none">No tags</span>}
            </div>
          </Field>

          <Field label="Waiting on">
            <div data-testid="task-dialog-waiting-slot">
              {slots?.waitingOn ? slots.waitingOn(task) : <span className="task-dialog-none">Nothing</span>}
            </div>
          </Field>

          {fieldSections.map((section) => (
            <div key={section.id} data-slot-id={section.id}>
              {section.render(task)}
            </div>
          ))}
        </aside>
      </div>

      <footer className="task-dialog-footer" data-testid="task-dialog-footer">
        <span>
          Created {formatFooterDate(task.created_at, timezone)} · Updated {formatFooterDate(task.updated_at, timezone)}
        </span>
        {task.has_recurrence && slots?.recurrenceHistory?.(task)}
      </footer>
    </div>
  );
}

function NewTaskDialogBody({
  userID,
  columnID,
  columns,
  flushRef,
  onCreated,
  onClose,
}: {
  userID: string;
  columnID: string;
  columns: readonly TaskColumn[];
  flushRef: MutableRefObject<() => void>;
  onCreated: (ref: string) => void;
  onClose: () => void;
}) {
  const createTask = useCreateTask(userID);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [selectedColID, setSelectedColID] = useState(columnID);
  const [priority, setPriority] = useState<Task['priority']>('none');
  const [dueDate, setDueDate] = useState('');
  const committedRef = useRef(false);
  const closedRef = useRef(false);
  const stateRef = useRef({ title, description, selectedColID, priority, dueDate });
  stateRef.current = { title, description, selectedColID, priority, dueDate };

  const commitDraft = useCallback(
    async (navigateAfter: boolean) => {
      if (committedRef.current) return;
      const { title: t, description: d, selectedColID: colID, priority: prio, dueDate: due } = stateRef.current;
      if (shouldDropNewTaskDraft(t, d)) return;
      const finalTitle = t.trim() || d.trim().split('\n')[0]?.slice(0, 120) || '';
      if (!finalTitle) return;
      committedRef.current = true;
      try {
        const created = await createTask.mutateAsync({
          title: finalTitle,
          description: d || undefined,
          column_id: colID,
          priority: prio,
          due_date: due || undefined,
        });
        if (navigateAfter && !closedRef.current) onCreated(created.ref);
      } catch (err) {
        committedRef.current = false;
        showToast({
          message: 'Could not create task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    },
    [createTask, onCreated],
  );

  useEffect(() => {
    closedRef.current = false;
    flushRef.current = () => {
      closedRef.current = true;
      void commitDraft(false);
    };
    return () => {
      closedRef.current = true;
    };
  }, [commitDraft, flushRef]);

  const column = columns.find((c) => c.id === selectedColID);

  return (
    <div className="task-dialog-body">
      <header className="task-dialog-header">
        <nav className="task-dialog-crumbs" aria-label="Breadcrumb">
          <span className="task-dialog-column">{column?.name ?? 'Inbox'}</span>
          <ChevronRight size={12} aria-hidden="true" />
          <span>New task</span>
        </nav>
        <div className="task-dialog-nav">
          <button
            type="button"
            className="icon-button"
            aria-label="Close"
            data-testid="task-dialog-close"
            onClick={() => {
              closedRef.current = true;
              void commitDraft(false);
              onClose();
            }}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="task-dialog-columns">
        <div className="task-dialog-main">
          <div className="task-dialog-title-row">
            <input
              type="text"
              autoFocus
              className="task-dialog-title"
              data-testid="task-dialog-title"
              aria-label="Title"
              placeholder="Task title…"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && title.trim()) {
                  event.preventDefault();
                  void commitDraft(true);
                }
              }}
            />
          </div>
          <div className="task-dialog-description">
            <Suspense fallback={<div className="task-dialog-description-loading" aria-busy="true" />}>
              <MarkdownEditor
                standalone
                docKey={`draft-${columnID}`}
                userID={userID}
                initialContent=""
                placeholder="Add a description (Markdown)…"
                ariaLabel="Description"
                enableTaskLinks
                testID="task-dialog-description"
                onChange={setDescription}
              />
            </Suspense>
          </div>
        </div>
        <aside className="task-dialog-fields">
          <Field label="Column">
            <select aria-label="Column" value={selectedColID} onChange={(e) => setSelectedColID(e.target.value)}>
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Due date">
            <input type="date" aria-label="Due date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </Field>
          <Field label="Priority">
            <select aria-label="Priority" value={priority} onChange={(e) => setPriority(e.target.value as Task['priority'])}>
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>
        </aside>
      </div>
      <footer className="task-dialog-footer">
        <span>Draft · closes without saving if empty</span>
      </footer>
    </div>
  );
}

function Field({ label: text, children }: { label: string; children: ReactNode }) {
  return (
    <label className="task-field">
      <span className="task-field-label">{text}</span>
      {children}
    </label>
  );
}
