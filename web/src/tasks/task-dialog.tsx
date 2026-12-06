import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { Calendar, ChevronDown, ChevronRight, ChevronUp, MoreHorizontal, Plus, X } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import '../calendar/calendar.css';
import { addDays, type TimeFormat, type WeekStart } from '../calendar/dates';
import { MiniMonth } from '../calendar/mini-month';
import { parseClockTime, startSuggestions } from '../calendar/quick-time';
import { preferencesQuery } from '../api/queries';
import { APIError } from '../api/result';
import { showToast } from '../components/ui/toast';
import { useReportOpenNotificationTarget } from '../notifications/web-push';
import { recordRecentItem, removeRecentItem } from '../shell/recent-items';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { keyboardLayout } from '../shortcuts/keyboard-layout';
import { createShortcutMatcher, keyboardStrokes } from '../shortcuts/registry';
import {
  dismissDeletedBlockerRequest,
  formatDueDate,
  formatTaskTime,
  getTaskRequest,
  isTaskEffectivelyDone,
  minutesToHHMM,
  patchTaskRequest,
  restoreTaskRequest,
  toTaskLinkInputs,
  useCreateTask,
  useDeleteTask,
  useKeepTaskAfterEventDeleted,
  useMoveTask,
  useResolveTaskLink,
  useShowTaskNow,
  useStopTaskRepeating,
  useTask,
  useTasksCalendarPrefs,
  type Task,
  type TaskActionExtensions,
  type TaskColumn,
  type TaskDialogSlots,
  type TaskFollow,
  type TaskLink,
  type TaskPatch,
  type TaskReminder,
  type TaskReminderInput,
  type TasksView,
  type TaskWaitingOnInput,
} from './api';
import { DueChip, TaskCheck } from './card';
import { TaskActionMenuContent } from './context-menu';
import {
  eventDeletedBannerText,
  FOLLOW_DIALOG_LEAD_OPTIONS,
  followDetachPrompt,
  formatFollowLead,
  formatFollowSummary,
} from './follow';
import { linkKey, TaskLinksSection, type LinkCandidate } from './link-picker';
import { TaskWaitingOnEditor } from './waiting-picker';
import { formatRecurrenceHistory, RecurrencePicker, RecurringShowFromField } from './recurrence-picker';
import { TaskTagEditor } from './tag-picker';

const MarkdownEditor = lazy(() =>
  import('../notes/markdown-editor').then((module) => ({ default: module.MarkdownEditor })),
);

const AUTOSAVE_DELAY_MS = 350;

const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  Boolean(
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], .cm-editor',
    ),
  );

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
    const includeArchived = Boolean(parent?.archived_at || task.archived_at);
    const subs = (parent?.subtasks ?? []).filter(
      (s) => !s.deleted_at && (includeArchived || !s.archived_at),
    );
    return subs.length > 0 ? subs : [task];
  }
  if (view === 'today') {
    const overdue = contextTasks.filter((t) => !isTaskEffectivelyDone(t, today) && t.due_date && t.due_date < today);
    const dueToday = contextTasks.filter((t) => isTaskEffectivelyDone(t, today) || t.due_date === today);
    return [...overdue, ...dueToday];
  }
  if (view === 'upcoming') {
    return [...contextTasks];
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
  paused?: boolean;
  onNavigateTask: (nextRef: string) => void;
  onClose: (closedTask: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
  actionExtensions?: TaskActionExtensions;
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
  paused = false,
  onNavigateTask,
  onClose,
  onToggleDone,
  slots,
  actionExtensions,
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

  const handleClose = useCallback(
    (overrideTask?: Task | null) => {
      pendingSubtaskEscapeRef.current = false;
      stepFocusRef.current = null;
      flushRef.current();
      onClose(overrideTask === undefined ? task : overrideTask);
    },
    [onClose, task],
  );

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
      data-testid={isOpen ? 'task-dialog' : undefined}
      aria-label={label}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        handleEscape();
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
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
          paused={paused}
          dialogEl={dialogEl}
          flushRef={flushRef}
          stepFocusRef={stepFocusRef}
          onNavigateTask={onNavigateTask}
          onClose={handleClose}
          onToggleDone={onToggleDone}
          slots={slots}
          actionExtensions={actionExtensions}
        />
      )}
      {isOpen && !task && draftColumnID && (
        <NewTaskDialogBody
          key={`draft-${draftColumnID}`}
          userID={userID}
          columnID={draftColumnID}
          columns={columns}
          today={today}
          dialogEl={dialogEl}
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
                onClick={() => handleClose()}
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
  paused: boolean;
  dialogEl: HTMLDialogElement | null;
  flushRef: MutableRefObject<() => void>;
  stepFocusRef: MutableRefObject<'prev' | 'next' | null>;
  onNavigateTask: (nextRef: string) => void;
  onClose: (overrideTask?: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
  actionExtensions?: TaskActionExtensions;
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
  paused,
  dialogEl,
  flushRef,
  stepFocusRef,
  onNavigateTask,
  onClose,
  onToggleDone,
  slots,
  actionExtensions,
}: TaskDialogBodyProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const reminderDefaults: TaskReminderDefaults = {
    timed: prefs?.tasks_default_timed_reminder ?? 'at_time',
    date: prefs?.tasks_default_date_reminder ?? 'none',
    dateTime: prefs?.tasks_date_reminder_time || '09:00',
  };
  useReportOpenNotificationTarget(task.id);
  const createTask = useCreateTask(userID);
  const moveTask = useMoveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const keepAfterEventDeleted = useKeepTaskAfterEventDeleted(userID);
  const resolveTaskLink = useResolveTaskLink(userID);
  const showTaskNow = useShowTaskNow(userID);
  const stopRepeating = useStopTaskRepeating(userID);

  const [title, setTitle] = useState(task.title);
  const [scheduleDraft, setScheduleDraft] = useState<{
    dueDate?: string;
    dueTime?: string;
    reminder?: TaskReminder | null;
  } | null>(null);
  const [pendingDetach, setPendingDetach] = useState<{
    follow: TaskFollow;
    apply: () => void;
  } | null>(null);
  const [detachCancelSeq, setDetachCancelSeq] = useState(0);
  const [linksDraft, setLinksDraft] = useState<TaskLink[] | null>(null);
  const linksDraftRef = useRef<TaskLink[] | null>(null);
  const lastAddedLinkRef = useRef<{ kind: TaskLink['kind']; targetID: string } | null>(null);
  const [newSubTitle, setNewSubTitle] = useState('');
  const [creatingSub, setCreatingSub] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  const subInputRef = useRef<HTMLInputElement | null>(null);
  const waitingInputRef = useRef<HTMLInputElement | null>(null);
  const waitingLabelID = useId();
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
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'paged'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'counts'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'columns'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'detail'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'tags'] });
      void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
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
          const updated = await patchTaskRequest(taskID, latestEtagRef.current, currentBatch, timezone);
          latestEtagRef.current = updated.etag;
          savedTitleRef.current = updated.title;
          if (currentBatch.links !== undefined) {
            lastAddedLinkRef.current = null;
          }
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            // Stop autosave on version conflict instead of overwriting another device's edit.
            conflictRef.current = true;
            pendingPatchRef.current = {};
            setScheduleDraft(null);
            linksDraftRef.current = null;
            setLinksDraft(null);
            lastAddedLinkRef.current = null;
            setConflict(true);
            return;
          }
          if (
            currentBatch.links !== undefined &&
            err instanceof APIError &&
            (err.status === 404 || err.status === 422) &&
            lastAddedLinkRef.current
          ) {
            removeRecentItem(userID, lastAddedLinkRef.current.kind, lastAddedLinkRef.current.targetID);
          }
          setScheduleDraft(null);
          linksDraftRef.current = null;
          setLinksDraft(null);
          lastAddedLinkRef.current = null;
          showToast({
            message: 'Could not save task changes',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
        if (conflictRef.current || deletedRef.current) return;
        const followUp = pendingPatchRef.current;
        if (Object.keys(followUp).length === 0) {
          setScheduleDraft(null);
          linksDraftRef.current = null;
          setLinksDraft(null);
          lastAddedLinkRef.current = null;
          break;
        }
        pendingPatchRef.current = {};
        currentBatch = followUp;
      }
    });
  }, [timezone, updateCaches, userID]);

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
      const fresh = await getTaskRequest(latestTaskRef.current.id, timezone);
      conflictRef.current = false;
      pendingPatchRef.current = {};
      latestEtagRef.current = fresh.etag;
      savedTitleRef.current = fresh.title;
      setTitle(fresh.title);
      setScheduleDraft(null);
      linksDraftRef.current = null;
      setLinksDraft(null);
      lastAddedLinkRef.current = null;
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
  }, [timezone, updateCaches]);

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

  const handleStopRepeating = useCallback(() => {
    if (!latestTaskRef.current.has_recurrence) return;
    queueSerializedAction(async () => {
      try {
        const updated = await stopRepeating.mutateAsync({
          task: latestTaskRef.current,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        updateCaches(updated);
        showToast({ message: `Stopped repeating ${updated.ref}` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          conflictRef.current = true;
          setConflict(true);
          return;
        }
        showToast({
          message: 'Could not stop repeating',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [queueSerializedAction, stopRepeating, updateCaches]);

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

  const allShortcuts = useContext(ShellShortcuts);
  const dialogShortcutMatcher = useMemo(() => {
    const taskDefs = allShortcuts.filter((s) => s.scope === 'Tasks');
    return createShortcutMatcher(taskDefs, 'Tasks');
  }, [allShortcuts]);

  const handleArchiveFromDialog = useCallback(() => {
    if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
    if (!actionExtensions?.onArchive) return;
    queueSerializedAction(async () => {
      if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      const ok = await actionExtensions.onArchive?.([snapshot]);
      if (ok !== false) {
        deletedRef.current = true;
        onClose(snapshot.parent_id ? snapshot : null);
      }
    });
  }, [actionExtensions, onClose, queueSerializedAction]);

  const handleUnarchiveFromDialog = useCallback(() => {
    if (!latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
    if (!actionExtensions?.onUnarchive) return;
    queueSerializedAction(async () => {
      if (!latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      await actionExtensions.onUnarchive?.(snapshot);
    });
  }, [actionExtensions, queueSerializedAction]);

  const handleDelete = useCallback(() => {
    if (latestTaskRef.current.deleted_at) return;
    queueSerializedAction(async () => {
      if (latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      deletedRef.current = true;
      if (actionExtensions?.onDelete) {
        const ok = await actionExtensions.onDelete([snapshot]);
        if (ok !== false) {
          onClose(snapshot.parent_id ? snapshot : null);
        } else {
          deletedRef.current = false;
        }
        return;
      }
      try {
        await deleteTask.mutateAsync({ task: snapshot, etag: snapshot.etag });
        showToast({
          id: 'tasks-trash',
          message: `Moved ${snapshot.ref} to Trash`,
          action: {
            label: 'Undo',
            run: () => {
              void restoreTaskRequest(snapshot.id, { skipIfMatch: true })
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                  void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
                })
                .catch((undoErr) => {
                  showToast({
                    message: 'Could not restore task',
                    detail: undoErr instanceof Error ? undoErr.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        onClose(snapshot.parent_id ? snapshot : null);
      } catch (err) {
        deletedRef.current = false;
        showToast({
          message: 'Could not delete task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [actionExtensions, deleteTask, onClose, queryClient, queueSerializedAction, userID]);

  const handleKeepAfterEventDeleted = useCallback(() => {
    if (!latestTaskRef.current.follow_event_deleted || latestTaskRef.current.deleted_at) return;
    queueSerializedAction(async () => {
      if (!latestTaskRef.current.follow_event_deleted || latestTaskRef.current.deleted_at) return;
      try {
        const updated = await keepAfterEventDeleted.mutateAsync({
          task: latestTaskRef.current,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        updateCaches(updated);
        showToast({ message: `Kept ${updated.ref}` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          conflictRef.current = true;
          setConflict(true);
          return;
        }
        showToast({
          message: 'Could not keep task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [keepAfterEventDeleted, queueSerializedAction, updateCaches]);

  const focusWaitingInput = useCallback(() => {
    requestAnimationFrame(() => {
      const el = waitingInputRef.current;
      if (!el) return;
      el.scrollIntoView({ block: 'nearest' });
      el.focus();
    });
  }, []);

  const handleSaveWaitingOn = useCallback(
    async (nextWaiting: TaskWaitingOnInput[]) => {
      settleTitleAndFlush();
      const taskID = latestTaskRef.current.id;
      let thrown: unknown = null;
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const updated = await patchTaskRequest(
            taskID,
            latestEtagRef.current,
            { waiting_on: nextWaiting },
            timezone,
          );
          latestEtagRef.current = updated.etag;
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            conflictRef.current = true;
            setConflict(true);
            return;
          }
          thrown = err;
        }
      });
      inFlightRef.current = run;
      await run;
      if (thrown) throw thrown;
    },
    [settleTitleAndFlush, timezone, updateCaches],
  );

  const handleDismissDeletedBlocker = useCallback(
    async (targetID: string) => {
      settleTitleAndFlush();
      const taskID = latestTaskRef.current.id;
      let thrown: unknown = null;
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const updated = await dismissDeletedBlockerRequest(taskID, latestEtagRef.current, targetID);
          latestEtagRef.current = updated.etag;
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            conflictRef.current = true;
            setConflict(true);
            return;
          }
          thrown = err;
        }
      });
      inFlightRef.current = run;
      await run;
      if (thrown) throw thrown;
    },
    [settleTitleAndFlush, updateCaches],
  );

  const dialogActionExtensions = useMemo<TaskActionExtensions>(() => {
    return {
      ...actionExtensions,
      onWaitingOn: () => focusWaitingInput(),
      onArchive: actionExtensions?.onArchive ? () => handleArchiveFromDialog() : undefined,
      onUnarchive: actionExtensions?.onUnarchive ? () => handleUnarchiveFromDialog() : undefined,
      onDelete: () => handleDelete(),
    };
  }, [actionExtensions, focusWaitingInput, handleArchiveFromDialog, handleDelete, handleUnarchiveFromDialog]);

  // Keyboard stepping (ArrowUp/ArrowDown + customized tasks.next/tasks.previous) and task actions while not typing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (paused || menuOpen || pendingDetach || event.defaultPrevented || isTypingTarget(event.target)) return;
      const openDialogs = document.querySelectorAll('dialog[open]');
      if (openDialogs.length > 0 && dialogEl && openDialogs[openDialogs.length - 1] !== dialogEl) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!event.shiftKey && event.key === 'ArrowDown' && next) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(next.ref);
        return;
      }
      if (!event.shiftKey && event.key === 'ArrowUp' && prev) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(prev.ref);
        return;
      }
      const strokes = keyboardStrokes(event, keyboardLayout());
      const match = dialogShortcutMatcher.press(strokes, performance.now());
      if (!match || !('action' in match)) return;
      if (match.action === 'tasks.next' && next) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(next.ref);
      } else if (match.action === 'tasks.previous' && prev) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(prev.ref);
      } else if (match.action === 'tasks.complete') {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        handleToggleCurrentDone(latestTaskRef.current, !Boolean(latestTaskRef.current.completed_at));
      } else if (match.action === 'tasks.waitingOn') {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        focusWaitingInput();
      } else if (match.action === 'tasks.snooze' && actionExtensions?.onSnooze) {
        event.preventDefault();
        queueSerializedAction(() => {
          actionExtensions.onSnooze?.({ ...latestTaskRef.current, etag: latestEtagRef.current });
        });
      } else if (match.action === 'tasks.archive' && actionExtensions?.onArchive) {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        handleArchiveFromDialog();
      } else if (match.action === 'tasks.trash') {
        if (latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        handleDelete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    actionExtensions,
    dialogEl,
    dialogShortcutMatcher,
    focusWaitingInput,
    handleArchiveFromDialog,
    handleDelete,
    handleToggleCurrentDone,
    menuOpen,
    next,
    onNavigateTask,
    paused,
    pendingDetach,
    prev,
    queueSerializedAction,
    settleTitleAndFlush,
  ]);

  const effectiveDueDate = scheduleDraft?.dueDate !== undefined ? scheduleDraft.dueDate : (task.due_date ?? '');
  const effectiveDueTime = scheduleDraft?.dueTime !== undefined ? scheduleDraft.dueTime : (task.due_time ?? '');
  const effectiveReminder = scheduleDraft?.reminder !== undefined
    ? (scheduleDraft.reminder ?? undefined)
    : task.reminder;

  const column = columns.find((c) => c.id === task.column_id);
  const effectiveLinks = linksDraft ?? (task.links ?? []);

  useEffect(() => {
    if (task.deleted_at) return;
    recordRecentItem(userID, {
      kind: 'task',
      id: task.id,
      title: task.title,
      taskRef: task.ref,
      subtitle: column?.name,
    });
  }, [column?.name, task.deleted_at, task.id, task.ref, task.title, userID]);

  // Prune any links already known to be deleted from localStorage Recently opened.
  useEffect(() => {
    for (const link of task.links ?? []) {
      if (link.status === 'deleted') {
        removeRecentItem(userID, link.kind, link.target_id);
      }
    }
  }, [task.links, userID]);

  const handleAddLink = useCallback(
    (candidate: LinkCandidate) => {
      const base = linksDraftRef.current ?? (latestTaskRef.current.links ?? []);
      const key = linkKey(candidate.kind, candidate.targetID);
      if (base.some((l) => linkKey(l.kind, l.target_id) === key)) return;
      const optimistic: TaskLink = {
        kind: candidate.kind,
        target_id: candidate.targetID,
        title: candidate.title,
        status: 'live',
        ...(candidate.taskRef ? { task_ref: candidate.taskRef } : {}),
      };
      const nextDraft = [...base, optimistic];
      linksDraftRef.current = nextDraft;
      setLinksDraft(nextDraft);
      lastAddedLinkRef.current = { kind: candidate.kind, targetID: candidate.targetID };
      queuePatch({ links: toTaskLinkInputs(nextDraft) }, true);
    },
    [queuePatch],
  );

  const handleRemoveLink = useCallback(
    (target: TaskLink) => {
      const base = linksDraftRef.current ?? (latestTaskRef.current.links ?? []);
      const nextDraft = base.filter(
        (l) => !(l.kind === target.kind && l.target_id === target.target_id),
      );
      linksDraftRef.current = nextDraft;
      setLinksDraft(nextDraft);
      lastAddedLinkRef.current = null;
      queuePatch({ links: toTaskLinkInputs(nextDraft) }, true);
    },
    [queuePatch],
  );

  const handleOpenLink = useCallback(
    (link: TaskLink): Promise<void> => {
      if (conflictRef.current || deletedRef.current) return Promise.resolve();
      settleTitleAndFlush();
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const result = await resolveTaskLink.mutateAsync({
            taskID: latestTaskRef.current.id,
            kind: link.kind,
            targetID: link.target_id,
          });
          const resolved = result.link;
          // Healing bumps the task row version server-side; refresh ETag so staying
          // in the dialog (or editing after) never hits a stale-ETag 412 conflict.
          if (result.healed) {
            try {
              const fresh = await getTaskRequest(latestTaskRef.current.id, timezone);
              latestEtagRef.current = fresh.etag;
              savedTitleRef.current = fresh.title;
              updateCaches(fresh);
            } catch {
              // Best-effort ETag refresh; cache invalidation from mutation still runs.
            }
          }
          if (resolved.status === 'deleted') {
            removeRecentItem(userID, resolved.kind, resolved.target_id);
            showToast({ message: 'This linked item was deleted.' });
            return;
          }
          if (resolved.kind === 'task') {
            onNavigateTask(resolved.task_ref || resolved.target_id);
            return;
          }
          const onTasksRoute = pathname === '/tasks' || pathname.startsWith('/tasks/');
          if (!onTasksRoute) {
            onClose(null);
          }
          switch (resolved.kind) {
            case 'email':
              void navigate({ to: '/mail', search: { message: resolved.target_id } });
              break;
            case 'event':
              void navigate({ to: '/calendar', search: { event: resolved.target_id } });
              break;
            case 'note':
              if (resolved.status === 'in_trash') {
                void navigate({ to: '/notes', search: { in: 'deleted' } });
              } else {
                void navigate({ to: '/notes/$noteId', params: { noteId: resolved.target_id }, search: {} });
              }
              break;
            case 'file':
              if (resolved.status === 'in_trash') {
                void navigate({ to: '/drive', search: { view: 'trash' } });
              } else {
                void navigate({ to: '/drive', search: { preview: resolved.target_id } });
              }
              break;
            case 'contact':
              void navigate({ to: '/contacts', search: { contact: resolved.target_id } });
              break;
          }
        } catch (err) {
          showToast({
            message: 'Could not open linked item',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
      });
      inFlightRef.current = run;
      return run;
    },
    [navigate, onClose, onNavigateTask, pathname, resolveTaskLink, settleTitleAndFlush, timezone, updateCaches, userID],
  );
  const activeSubtasks = useMemo(
    () =>
      (task.subtasks ?? []).filter(
        (s) => !s.deleted_at && (task.archived_at ? true : !s.archived_at),
      ),
    [task.archived_at, task.subtasks],
  );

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
          <BaseMenu.Root
            open={menuOpen}
            onOpenChange={(open) => {
              if (open) settleTitleAndFlush();
              setMenuOpen(open);
            }}
          >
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
                  <TaskActionMenuContent
                    task={task}
                    targets={[task]}
                    columns={columns}
                    inDialog
                    portalContainer={dialogEl}
                    onToggleDone={handleToggleCurrentDone}
                    onMoveToColumn={(_targets, col) => handleColumnChange(col.id)}
                    onSetPriority={(_targets, priority) => queuePatch({ priority }, true)}
                    onMakeTask={handleMakeTask}
                    onDelete={handleDelete}
                    menuItems={slots?.menuItems}
                    extensions={dialogActionExtensions}
                  />
                </BaseMenu.Popup>
              </BaseMenu.Positioner>
            </BaseMenu.Portal>
          </BaseMenu.Root>
          <button
            type="button"
            className="icon-button"
            aria-label="Close"
            data-testid="task-dialog-close"
            onClick={() => onClose()}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {task.archived_at && !task.deleted_at && (
        <div className="task-dialog-banner" data-testid="task-dialog-archived-banner">
          <span>This task is archived.</span>
          {actionExtensions?.onUnarchive && (
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-testid="task-dialog-unarchive"
              onClick={handleUnarchiveFromDialog}
            >
              Unarchive
            </button>
          )}
        </div>
      )}

      {task.follow_event_deleted && !task.deleted_at && !task.archived_at && (
        <div
          className="task-dialog-event-deleted"
          role="status"
          data-testid="task-dialog-event-deleted-banner"
        >
          <span>{eventDeletedBannerText(task)}</span>
          <div className="task-dialog-event-deleted-actions">
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-testid="task-dialog-event-deleted-keep"
              disabled={keepAfterEventDeleted.isPending || conflict}
              onClick={handleKeepAfterEventDeleted}
            >
              Keep
            </button>
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-tone="danger"
              data-testid="task-dialog-event-deleted-delete"
              disabled={deleteTask.isPending || conflict}
              onClick={handleDelete}
            >
              Delete
            </button>
          </div>
        </div>
      )}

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
            <TaskCheck
              task={task}
              today={today}
              disabled={pendingToggle || conflict || Boolean(task.archived_at || task.deleted_at)}
              onToggle={handleToggleCurrentDone}
            />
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

          {!task.parent_id && (activeSubtasks.length > 0 || (!task.archived_at && !task.deleted_at)) && (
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
                            settleTitleAndFlush();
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
                disabled={moveTask.isPending || conflict}
                onClick={handleMakeTask}
              >
                Make task
              </button>
            </div>
          )}

          <section className="task-dialog-section" data-testid="task-dialog-links-slot">
            <h3>Links</h3>
            {slots?.links ? (
              slots.links(task)
            ) : (
              <TaskLinksSection
                userID={userID}
                taskID={task.id}
                links={effectiveLinks}
                timezone={timezone}
                disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                onAddLink={handleAddLink}
                onRemoveLink={handleRemoveLink}
                onOpenLink={handleOpenLink}
              />
            )}
          </section>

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
              <TaskDatePickerField
                label="Due date"
                value={effectiveDueDate}
                today={today}
                weekStart={weekStart}
                placeholder="No due date"
                disabled={conflict}
                allowClear={!task.has_recurrence || Boolean(task.follow)}
                testID="task-dialog-due-date"
                clearTestID="task-dialog-due-date-clear"
                portalContainer={dialogEl}
                onChange={(nextDate) => {
                  const applyDueDateChange = (detachFollow: boolean) => {
                    const followPatch = detachFollow ? { follow: { kind: 'none' as const } } : {};
                    if (!nextDate) {
                      delete pendingPatchRef.current.reminder;
                      setScheduleDraft({ dueDate: '', dueTime: '', reminder: null });
                      queuePatch({ ...followPatch, due_date: '', due_time: '' }, true);
                    } else {
                      if (!effectiveDueDate) {
                        delete pendingPatchRef.current.reminder;
                        const def = selectValueToReminderInput(reminderDefaults.date);
                        setScheduleDraft({
                          dueDate: nextDate,
                          dueTime: '',
                          reminder: def.kind === 'none' ? null : def,
                        });
                      } else {
                        setScheduleDraft((prev) => ({ ...prev, dueDate: nextDate }));
                      }
                      queuePatch({ ...followPatch, due_date: nextDate }, true);
                    }
                  };
                  if (task.follow) {
                    setPendingDetach({
                      follow: task.follow,
                      apply: () => applyDueDateChange(true),
                    });
                    return;
                  }
                  applyDueDateChange(false);
                }}
                footer={
                  <>
                    {task.follow && (
                      <span className="task-dialog-follow-summary" data-testid="task-dialog-follow-summary">
                        {formatFollowSummary(task.follow)}
                      </span>
                    )}
                    {task.scheduled_due_date && task.due_date && task.scheduled_due_date !== task.due_date && (
                      <span className="task-dialog-schedule-note" data-testid="task-dialog-scheduled-hint">
                        Scheduled {formatDueDate(task.scheduled_due_date, today)}
                      </span>
                    )}
                  </>
                }
              />
              <TaskQuickTimeField
                key={`due-time-${detachCancelSeq}`}
                label="Due time"
                value={effectiveDueTime}
                timeFormat={timeFormat}
                disabled={!effectiveDueDate || conflict}
                testID="task-dialog-due-time"
                clearTestID="task-dialog-due-time-clear"
                onChange={(nextTime) => {
                  const applyDueTimeChange = (detachFollow: boolean) => {
                    const followPatch = detachFollow ? { follow: { kind: 'none' as const } } : {};
                    const hadTime = Boolean(effectiveDueTime);
                    const willHaveTime = Boolean(nextTime);
                    if (hadTime !== willHaveTime) {
                      delete pendingPatchRef.current.reminder;
                      const def = selectValueToReminderInput(
                        willHaveTime ? reminderDefaults.timed : reminderDefaults.date,
                      );
                      setScheduleDraft((prev) => ({
                        ...prev,
                        dueDate: effectiveDueDate,
                        dueTime: nextTime,
                        reminder: def.kind === 'none' ? null : def,
                      }));
                    } else {
                      setScheduleDraft((prev) => ({ ...prev, dueTime: nextTime }));
                    }
                    queuePatch({ ...followPatch, due_time: nextTime }, true);
                  };
                  if (task.follow) {
                    setPendingDetach({
                      follow: task.follow,
                      apply: () => applyDueTimeChange(true),
                    });
                    return;
                  }
                  applyDueTimeChange(false);
                }}
              />
              <TaskReminderField
                hasDueDate={Boolean(effectiveDueDate)}
                hasDueTime={Boolean(effectiveDueDate && effectiveDueTime)}
                reminder={effectiveReminder}
                defaults={reminderDefaults}
                timeFormat={timeFormat}
                disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                onChange={(nextReminder) => {
                  setScheduleDraft((prev) => ({
                    ...prev,
                    reminder: nextReminder.kind === 'none' ? null : nextReminder,
                  }));
                  queuePatch({ reminder: nextReminder }, true);
                }}
              />
              {task.follow ? (
                <FollowLeadField
                  follow={task.follow}
                  disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                  onChange={(nextDays) => {
                    if (!task.follow) return;
                    const followInput =
                      task.follow.kind === 'birthday'
                        ? {
                            kind: 'birthday' as const,
                            contact_id: task.follow.contact_id,
                            show_days_before: nextDays,
                          }
                        : {
                            kind: 'event' as const,
                            event_id: task.follow.event_id,
                            show_days_before: nextDays,
                          };
                    queuePatch({ follow: followInput }, true);
                  }}
                  footer={
                    task.completed_at && task.return_date && task.return_date > today ? (
                      <div className="task-dialog-upcoming-note" data-testid="task-dialog-upcoming-hint">
                        <span>Back {formatDueDate(task.return_date, today)}</span>
                        <button
                          type="button"
                          className="task-dialog-show-now"
                          data-testid="task-dialog-show-now"
                          disabled={showTaskNow.isPending || conflict}
                          onClick={() => {
                            queueSerializedAction(async () => {
                              try {
                                const updated = await showTaskNow.mutateAsync({
                                  task: latestTaskRef.current,
                                  etag: latestEtagRef.current,
                                });
                                latestEtagRef.current = updated.etag;
                                showToast({ message: `Moved ${task.ref} to Board` });
                              } catch (err) {
                                showToast({
                                  message: 'Could not show task on Board',
                                  detail: err instanceof Error ? err.message : undefined,
                                  tone: 'error',
                                });
                              }
                            });
                          }}
                        >
                          Show now
                        </button>
                      </div>
                    ) : task.start_date && task.start_date > today && !task.completed_at ? (
                      <div className="task-dialog-upcoming-note" data-testid="task-dialog-upcoming-hint">
                        <span>In Upcoming until {formatDueDate(task.start_date, today)}</span>
                        <button
                          type="button"
                          className="task-dialog-show-now"
                          data-testid="task-dialog-show-now"
                          disabled={showTaskNow.isPending || conflict}
                          onClick={() => {
                            queueSerializedAction(async () => {
                              try {
                                const updated = await showTaskNow.mutateAsync({
                                  task: latestTaskRef.current,
                                  etag: latestEtagRef.current,
                                });
                                latestEtagRef.current = updated.etag;
                                showToast({ message: `Moved ${task.ref} to Board` });
                              } catch (err) {
                                showToast({
                                  message: 'Could not show task on Board',
                                  detail: err instanceof Error ? err.message : undefined,
                                  tone: 'error',
                                });
                              }
                            });
                          }}
                        >
                          Show now
                        </button>
                      </div>
                    ) : undefined
                  }
                />
              ) : !task.parent_id && task.has_recurrence && task.recurrence ? (
                <RecurringShowFromField
                  recurrence={task.recurrence}
                  disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                  onChange={(nextRecurrence) => queuePatch({ recurrence: nextRecurrence }, true)}
                  footer={
                    task.completed_at && task.return_date && task.return_date > today ? (
                      <div className="task-dialog-upcoming-note" data-testid="task-dialog-upcoming-hint">
                        <span>Back {formatDueDate(task.return_date, today)}</span>
                        <button
                          type="button"
                          className="task-dialog-show-now"
                          data-testid="task-dialog-show-now"
                          disabled={showTaskNow.isPending || conflict}
                          onClick={() => {
                            queueSerializedAction(async () => {
                              try {
                                const updated = await showTaskNow.mutateAsync({
                                  task: latestTaskRef.current,
                                  etag: latestEtagRef.current,
                                });
                                latestEtagRef.current = updated.etag;
                                showToast({ message: `Moved ${task.ref} to Board` });
                              } catch (err) {
                                showToast({
                                  message: 'Could not show task on Board',
                                  detail: err instanceof Error ? err.message : undefined,
                                  tone: 'error',
                                });
                              }
                            });
                          }}
                        >
                          Show now
                        </button>
                      </div>
                    ) : undefined
                  }
                />
              ) : (
                <TaskDatePickerField
                  label="Show on Board from"
                  value={task.start_date ?? ''}
                  today={today}
                  weekStart={weekStart}
                  placeholder="Immediately"
                  disabled={conflict}
                  testID="task-dialog-start-date"
                  clearTestID="task-dialog-start-date-clear"
                  portalContainer={dialogEl}
                  onChange={(nextStart) => queuePatch({ start_date: nextStart }, true)}
                  footer={
                    task.start_date && task.start_date > today && !task.completed_at ? (
                      <div className="task-dialog-upcoming-note" data-testid="task-dialog-upcoming-hint">
                        <span>In Upcoming until {formatDueDate(task.start_date, today)}</span>
                        <button
                          type="button"
                          className="task-dialog-show-now"
                          data-testid="task-dialog-show-now"
                          disabled={showTaskNow.isPending || conflict}
                          onClick={() => {
                            queueSerializedAction(async () => {
                              try {
                                const updated = await showTaskNow.mutateAsync({
                                  task: latestTaskRef.current,
                                  etag: latestEtagRef.current,
                                });
                                latestEtagRef.current = updated.etag;
                                showToast({ message: `Moved ${task.ref} to Board` });
                              } catch (err) {
                                showToast({
                                  message: 'Could not show task on Board',
                                  detail: err instanceof Error ? err.message : undefined,
                                  tone: 'error',
                                });
                              }
                            });
                          }}
                        >
                          Show now
                        </button>
                      </div>
                    ) : undefined
                  }
                />
              )}
              {!task.parent_id && (
                <>
                  <RecurrencePicker
                    key={`recurrence-${detachCancelSeq}`}
                    recurrence={task.recurrence}
                    hasDueDate={Boolean(task.due_date)}
                    weekStart={weekStart}
                    disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                    stopping={stopRepeating.isPending}
                    onChange={(nextRecurrence) => {
                      if (task.follow) {
                        setPendingDetach({
                          follow: task.follow,
                          apply: () =>
                            queuePatch(
                              { follow: { kind: 'none' }, recurrence: nextRecurrence },
                              true,
                            ),
                        });
                        return;
                      }
                      queuePatch({ recurrence: nextRecurrence }, true);
                    }}
                    onStopRepeating={handleStopRepeating}
                  />
                  {task.follow?.repeating && (
                    <span className="task-dialog-schedule-note" data-testid="task-dialog-follow-repeat-note">
                      {task.follow.kind === 'birthday'
                        ? 'Repeats yearly with birthday'
                        : 'Repeats with event schedule'}
                    </span>
                  )}
                </>
              )}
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
              {slots?.tags ? (
                slots.tags(task)
              ) : (
                <TaskTagEditor
                  userID={userID}
                  tags={task.tags ?? []}
                  disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                  onChange={(nextTags) => queuePatch({ tags: nextTags }, true)}
                />
              )}
            </div>
          </Field>

          <div className="task-field" role="group" aria-labelledby={waitingLabelID}>
            <span id={waitingLabelID} className="task-field-label">Waiting on</span>
            <div data-testid="task-dialog-waiting-slot">
              {slots?.waitingOn ? (
                slots.waitingOn(task)
              ) : (
                <TaskWaitingOnEditor
                  userID={userID}
                  task={task}
                  inputRef={waitingInputRef}
                  disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
                  onSaveWaitingOn={handleSaveWaitingOn}
                  onDismissDeletedBlocker={handleDismissDeletedBlocker}
                />
              )}
            </div>
          </div>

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
        {task.has_recurrence &&
          (slots?.recurrenceHistory ? (
            slots.recurrenceHistory(task)
          ) : (
            <span data-testid="task-dialog-recurrence-history">
              {formatRecurrenceHistory(task.completion_count ?? 0, task.last_completed_at, (iso) =>
                formatFooterDate(iso, timezone),
              )}
            </span>
          ))}
      </footer>

      {pendingDetach && (
        <FollowDetachConfirmDialog
          follow={pendingDetach.follow}
          onCancel={() => {
            setPendingDetach(null);
            setDetachCancelSeq((n) => n + 1);
          }}
          onProceed={() => {
            const action = pendingDetach.apply;
            setPendingDetach(null);
            action();
          }}
        />
      )}
    </div>
  );
}

function FollowLeadField({
  follow,
  disabled = false,
  onChange,
  footer,
}: {
  follow: TaskFollow;
  disabled?: boolean;
  onChange: (days: number) => void;
  footer?: ReactNode;
}) {
  const selectID = useId();
  const currentDays = follow.show_days_before ?? 0;
  const hasCustom =
    currentDays > 0 && !FOLLOW_DIALOG_LEAD_OPTIONS.some((opt) => opt.days === currentDays);

  return (
    <div className="task-field" data-testid="task-follow-lead-field">
      <label className="task-field-label" htmlFor={selectID}>
        Show on Board from
      </label>
      <select
        id={selectID}
        aria-label="Show on Board from"
        data-testid="task-dialog-follow-lead"
        disabled={disabled}
        value={String(currentDays)}
        onChange={(event) => {
          const parsed = Number.parseInt(event.currentTarget.value, 10);
          if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 365) {
            onChange(parsed);
          }
        }}
      >
        {FOLLOW_DIALOG_LEAD_OPTIONS.map((opt) => (
          <option key={opt.days} value={String(opt.days)}>
            {opt.label}
          </option>
        ))}
        {hasCustom && (
          <option value={String(currentDays)}>{formatFollowLead(currentDays)}</option>
        )}
      </select>
      {footer}
    </div>
  );
}

function FollowDetachConfirmDialog({
  follow,
  onCancel,
  onProceed,
}: {
  follow: TaskFollow;
  onCancel: () => void;
  onProceed: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleID = useId();
  const bodyID = useId();
  const prompt = followDetachPrompt(follow);
  const targetKindWord = follow.kind === 'birthday' ? 'birthday' : 'event';

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) el.showModal();
    cancelRef.current?.focus();
    return () => {
      if (el.open) el.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="task-follow-detach-dialog"
      data-testid="task-follow-detach-dialog"
      aria-labelledby={titleID}
      aria-describedby={bodyID}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      onClose={(event) => {
        event.stopPropagation();
      }}
    >
      <h2 id={titleID} className="task-follow-detach-title">
        {prompt}
      </h2>
      <p id={bodyID} className="task-follow-detach-message">
        This task will use your date and won’t move if the {targetKindWord} changes. The {targetKindWord} itself won’t be changed.
      </p>
      <div className="task-follow-detach-actions">
        <button
          ref={cancelRef}
          type="button"
          className="secondary-button"
          data-testid="task-follow-detach-cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          data-testid="task-follow-detach-proceed"
          onClick={onProceed}
        >
          Proceed
        </button>
      </div>
    </dialog>
  );
}

function NewTaskDialogBody({
  userID,
  columnID,
  columns,
  today,
  dialogEl,
  flushRef,
  onCreated,
  onClose,
}: {
  userID: string;
  columnID: string;
  columns: readonly TaskColumn[];
  today: string;
  dialogEl: HTMLDialogElement | null;
  flushRef: MutableRefObject<() => void>;
  onCreated: (ref: string) => void;
  onClose: () => void;
}) {
  const { weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const reminderDefaults: TaskReminderDefaults = {
    timed: prefs?.tasks_default_timed_reminder ?? 'at_time',
    date: prefs?.tasks_default_date_reminder ?? 'none',
    dateTime: prefs?.tasks_date_reminder_time || '09:00',
  };
  const createTask = useCreateTask(userID);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [selectedColID, setSelectedColID] = useState(columnID);
  const [priority, setPriority] = useState<Task['priority']>('none');
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [reminderOverride, setReminderOverride] = useState<TaskReminderInput | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [links, setLinks] = useState<TaskLink[]>([]);
  const committedRef = useRef(false);
  const closedRef = useRef(false);
  const stateRef = useRef({ title, description, selectedColID, priority, dueDate, dueTime, reminderOverride, tags, links });
  stateRef.current = { title, description, selectedColID, priority, dueDate, dueTime, reminderOverride, tags, links };

  const effectiveDraftReminder = useMemo<TaskReminder | undefined>(() => {
    if (!dueDate) return undefined;
    if (reminderOverride) {
      return reminderOverride.kind === 'none' ? undefined : reminderOverride;
    }
    const defInput = selectValueToReminderInput(
      dueTime ? reminderDefaults.timed : reminderDefaults.date,
    );
    return defInput.kind === 'none' ? undefined : defInput;
  }, [dueDate, dueTime, reminderDefaults.date, reminderDefaults.timed, reminderOverride]);

  const commitDraft = useCallback(
    async (navigateAfter: boolean) => {
      if (committedRef.current) return;
      const {
        title: t,
        description: d,
        selectedColID: colID,
        priority: prio,
        dueDate: due,
        dueTime: time,
        reminderOverride: remOverride,
        tags: draftTags,
        links: draftLinks,
      } = stateRef.current;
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
          due_time: due && time ? time : undefined,
          reminder: due && remOverride ? remOverride : undefined,
          tags: draftTags.length > 0 ? draftTags : undefined,
          links: draftLinks.length > 0 ? toTaskLinkInputs(draftLinks) : undefined,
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
          <section className="task-dialog-section" data-testid="task-dialog-links-slot">
            <h3>Links</h3>
            <TaskLinksSection
              userID={userID}
              links={links}
              onAddLink={(candidate) => {
                setLinks((prev) => {
                  const key = linkKey(candidate.kind, candidate.targetID);
                  if (prev.some((l) => linkKey(l.kind, l.target_id) === key)) return prev;
                  return [
                    ...prev,
                    {
                      kind: candidate.kind,
                      target_id: candidate.targetID,
                      title: candidate.title,
                      status: 'live',
                      ...(candidate.taskRef ? { task_ref: candidate.taskRef } : {}),
                    },
                  ];
                });
              }}
              onRemoveLink={(target) => {
                setLinks((prev) =>
                  prev.filter((l) => !(l.kind === target.kind && l.target_id === target.target_id)),
                );
              }}
            />
          </section>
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
          <TaskDatePickerField
            label="Due date"
            value={dueDate}
            today={today}
            weekStart={weekStart}
            placeholder="No due date"
            testID="task-dialog-due-date"
            clearTestID="task-dialog-due-date-clear"
            portalContainer={dialogEl}
            onChange={(nextDate) => {
              if (!nextDate) {
                setDueDate('');
                setDueTime('');
                setReminderOverride(null);
              } else {
                if (!dueDate) setReminderOverride(null);
                setDueDate(nextDate);
              }
            }}
          />
          <TaskQuickTimeField
            label="Due time"
            value={dueTime}
            timeFormat={timeFormat}
            disabled={!dueDate}
            testID="task-dialog-due-time"
            clearTestID="task-dialog-due-time-clear"
            onChange={(nextTime) => {
              if (Boolean(dueTime) !== Boolean(nextTime)) setReminderOverride(null);
              setDueTime(nextTime);
            }}
          />
          <TaskReminderField
            hasDueDate={Boolean(dueDate)}
            hasDueTime={Boolean(dueDate && dueTime)}
            reminder={effectiveDraftReminder}
            defaults={reminderDefaults}
            timeFormat={timeFormat}
            onChange={setReminderOverride}
          />
          <Field label="Priority">
            <select aria-label="Priority" value={priority} onChange={(e) => setPriority(e.target.value as Task['priority'])}>
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>
          <Field label="Tags">
            <TaskTagEditor userID={userID} tags={tags} onChange={setTags} />
          </Field>
        </aside>
      </div>
      <footer className="task-dialog-footer">
        <span>Draft · closes without saving if empty</span>
      </footer>
    </div>
  );
}

function nextMondayISO(todayISO: string): string {
  const [y, m, d] = todayISO.split('-').map(Number);
  if (!y || !m || !d) return addDays(todayISO, 7);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  return addDays(todayISO, toMonday);
}

function TaskDatePickerField({
  label,
  value,
  today,
  weekStart,
  placeholder,
  disabled = false,
  allowClear = true,
  testID,
  clearTestID,
  portalContainer,
  onChange,
  footer,
}: {
  label: string;
  value: string;
  today: string;
  weekStart: WeekStart;
  placeholder: string;
  disabled?: boolean;
  allowClear?: boolean;
  testID: string;
  clearTestID: string;
  portalContainer: HTMLElement | null;
  onChange: (nextDate: string) => void;
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const labelID = useId();
  const valueID = useId();
  const display = value ? formatDueDate(value, today) : placeholder;

  return (
    <div className="task-field">
      <span id={labelID} className="task-field-label">
        {label}
      </span>
      <div className="task-date-control">
        <BasePopover.Root open={open} onOpenChange={setOpen}>
          <BasePopover.Trigger
            type="button"
            className="task-date-trigger"
            data-empty={!value || undefined}
            data-testid={testID}
            aria-labelledby={`${labelID} ${valueID}`}
            disabled={disabled}
          >
            <Calendar size={13} aria-hidden="true" />
            <span id={valueID}>{display}</span>
          </BasePopover.Trigger>
          <BasePopover.Portal container={portalContainer ?? undefined}>
            <BasePopover.Positioner
              className="popover-positioner"
              side="bottom"
              align="end"
              sideOffset={6}
              collisionPadding={8}
            >
              <BasePopover.Popup
                className="popover task-date-popover"
                aria-label={`Choose ${label.toLowerCase()}`}
                data-testid={`${testID}-popover`}
              >
                <div className="task-date-presets">
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(today);
                      setOpen(false);
                    }}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(addDays(today, 1));
                      setOpen(false);
                    }}
                  >
                    Tomorrow
                  </button>
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(nextMondayISO(today));
                      setOpen(false);
                    }}
                  >
                    Next week
                  </button>
                </div>
                <MiniMonth
                  date={value || today}
                  today={today}
                  weekStart={weekStart}
                  onDate={(day) => {
                    onChange(day);
                    setOpen(false);
                  }}
                />
                {value && allowClear && (
                  <button
                    type="button"
                    className="menu-item tasks-due-clear"
                    onClick={() => {
                      onChange('');
                      setOpen(false);
                    }}
                  >
                    Clear date
                  </button>
                )}
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </BasePopover.Portal>
        </BasePopover.Root>
        {value && allowClear && !disabled && (
          <button
            type="button"
            className="task-inline-clear"
            aria-label={`Clear ${label.toLowerCase()}`}
            data-testid={clearTestID}
            onClick={() => onChange('')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {footer}
    </div>
  );
}

function TaskQuickTimeField({
  label,
  value,
  timeFormat,
  disabled = false,
  testID,
  clearTestID,
  onChange,
}: {
  label: string;
  value: string;
  timeFormat: TimeFormat;
  disabled?: boolean;
  testID: string;
  clearTestID: string;
  onChange: (nextHHMM: string) => void;
}) {
  const listID = useId();
  const errorID = useId();
  const options = useMemo(() => startSuggestions(timeFormat), [timeFormat]);
  const optionSet = useMemo(() => new Set(options.map((o) => o.value)), [options]);
  const shown = value ? formatTaskTime(value, timeFormat) : '';
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    lastCommittedRef.current = value;
    setDraft(undefined);
    setError('');
  }, [value]);

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setDraft(undefined);
      setError('');
      if (lastCommittedRef.current !== '') {
        lastCommittedRef.current = '';
        onChange('');
      }
      return;
    }
    const mins = parseClockTime(trimmed);
    if (mins === undefined || mins >= 24 * 60) {
      setDraft(raw);
      setError('Enter a valid time (for example 5pm or 17:00).');
      return;
    }
    const hhmm = minutesToHHMM(mins);
    setDraft(undefined);
    setError('');
    if (hhmm !== lastCommittedRef.current) {
      lastCommittedRef.current = hhmm;
      onChange(hhmm);
    }
  };

  const invalid =
    Boolean(error) ||
    (draft !== undefined &&
      draft.trim() !== '' &&
      ((parseClockTime(draft) ?? 1440) >= 1440));

  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor={`${listID}-input`}>
        {label}
      </label>
      <div className="task-time-input-wrap">
        <input
          id={`${listID}-input`}
          type="text"
          list={listID}
          inputMode="text"
          autoComplete="off"
          enterKeyHint="done"
          placeholder={disabled ? 'Set a due date first' : 'Add time (e.g. 5pm)'}
          aria-label={label}
          aria-describedby={error ? errorID : undefined}
          data-testid={testID}
          disabled={disabled}
          value={draft ?? shown}
          aria-invalid={invalid || undefined}
          onChange={(event) => {
            const nextVal = event.currentTarget.value;
            setDraft(nextVal);
            setError('');
            if (optionSet.has(nextVal)) {
              const mins = parseClockTime(nextVal);
              if (mins !== undefined && mins < 24 * 60) {
                const hhmm = minutesToHHMM(mins);
                setDraft(undefined);
                if (hhmm !== lastCommittedRef.current) {
                  lastCommittedRef.current = hhmm;
                  onChange(hhmm);
                }
              }
            }
          }}
          onBlur={(event) => commit(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit(event.currentTarget.value);
              event.currentTarget.blur();
            } else if (event.key === 'Escape' && (draft !== undefined || error)) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(undefined);
              setError('');
            }
          }}
        />
        {value && !disabled && (
          <button
            type="button"
            className="task-inline-clear"
            aria-label={`Clear ${label.toLowerCase()}`}
            data-testid={clearTestID}
            onClick={() => {
              setDraft(undefined);
              setError('');
              lastCommittedRef.current = '';
              onChange('');
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {error && (
        <p id={errorID} className="inline-error" role="alert" data-testid={`${testID}-error`}>
          {error}
        </p>
      )}
      <datalist id={listID}>
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} />
        ))}
      </datalist>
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

export type TimedReminderPreset = 'at_time' | '5m' | '15m' | '30m' | '60m' | '1d' | 'none';
export type DateReminderPreset = 'none' | 'on_day' | 'day_before';
export type ReminderSelectValue = TimedReminderPreset | DateReminderPreset | 'custom';

export interface TaskReminderDefaults {
  timed: TimedReminderPreset;
  date: DateReminderPreset;
  dateTime: string;
}

const TIMED_REMINDER_PRESETS: readonly { value: TimedReminderPreset; label: string }[] = [
  { value: 'at_time', label: 'At the due time' },
  { value: '5m', label: '5 minutes before' },
  { value: '15m', label: '15 minutes before' },
  { value: '30m', label: '30 minutes before' },
  { value: '60m', label: '60 minutes before' },
  { value: '1d', label: '1 day before' },
  { value: 'none', label: 'No reminder' },
];

export function reminderToSelectValue(
  reminder: TaskReminder | undefined,
  hasDueTime: boolean,
  defaultDateTime = '09:00',
): ReminderSelectValue {
  if (!reminder || reminder.kind === 'none') return 'none';
  if (hasDueTime) {
    switch (reminder.kind) {
      case 'at_time':
        return 'at_time';
      case 'minutes_before':
        switch (reminder.offset_minutes) {
          case 5:
            return '5m';
          case 15:
            return '15m';
          case 30:
            return '30m';
          case 60:
            return '60m';
          default:
            return 'custom';
        }
      case 'days_before':
        return !reminder.offset_minutes || reminder.offset_minutes === 1440 ? '1d' : 'custom';
      default:
        return 'none';
    }
  }
  switch (reminder.kind) {
    case 'on_day':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'on_day';
    case 'day_before':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'day_before';
    default:
      return 'none';
  }
}

export function selectValueToReminderInput(
  value: ReminderSelectValue,
  customReminder?: TaskReminder,
): TaskReminderInput {
  switch (value) {
    case 'at_time':
      return { kind: 'at_time' };
    case '5m':
      return { kind: 'minutes_before', offset_minutes: 5 };
    case '15m':
      return { kind: 'minutes_before', offset_minutes: 15 };
    case '30m':
      return { kind: 'minutes_before', offset_minutes: 30 };
    case '60m':
      return { kind: 'minutes_before', offset_minutes: 60 };
    case '1d':
      return { kind: 'days_before', offset_minutes: 1440 };
    case 'on_day':
      return { kind: 'on_day' };
    case 'day_before':
      return { kind: 'day_before' };
    case 'custom':
      if (customReminder && customReminder.kind !== 'none') {
        return {
          kind: customReminder.kind,
          ...(customReminder.offset_minutes !== undefined ? { offset_minutes: customReminder.offset_minutes } : {}),
          ...(customReminder.time !== undefined ? { time: customReminder.time } : {}),
        };
      }
      return { kind: 'none' };
    case 'none':
    default:
      return { kind: 'none' };
  }
}

function customReminderLabel(reminder: TaskReminder, timeFormat: TimeFormat): string {
  if (reminder.kind === 'on_day' || reminder.kind === 'day_before') {
    const formatted = formatTaskTime(reminder.time || '09:00', timeFormat);
    return reminder.kind === 'on_day' ? `On the day at ${formatted}` : `The day before at ${formatted}`;
  }
  if (reminder.kind === 'days_before') {
    const days = Math.max(1, Math.round((reminder.offset_minutes ?? 1440) / 1440));
    return days === 1 ? '1 day before' : `${days} days before`;
  }
  const mins = reminder.offset_minutes ?? 0;
  return mins === 1 ? '1 minute before' : `${mins} minutes before`;
}

function TaskReminderField({
  hasDueDate,
  hasDueTime,
  reminder,
  defaults,
  timeFormat,
  disabled = false,
  onChange,
}: {
  hasDueDate: boolean;
  hasDueTime: boolean;
  reminder?: TaskReminder;
  defaults: TaskReminderDefaults;
  timeFormat: TimeFormat;
  disabled?: boolean;
  onChange: (nextReminder: TaskReminderInput) => void;
}) {
  const selectID = useId();
  const defaultDateHHMM = defaults.dateTime || '09:00';
  const value = hasDueDate ? reminderToSelectValue(reminder, hasDueTime, defaultDateHHMM) : 'none';
  const defaultDateTimeLabel = formatTaskTime(defaultDateHHMM, timeFormat);

  const dateOptions: readonly { value: DateReminderPreset; label: string }[] = [
    { value: 'none', label: 'No reminder' },
    { value: 'on_day', label: `On the day at ${defaultDateTimeLabel}` },
    { value: 'day_before', label: `The day before at ${defaultDateTimeLabel}` },
  ];

  const defaultValue = hasDueTime ? defaults.timed : defaults.date;
  const activeOptions = hasDueTime ? TIMED_REMINDER_PRESETS : dateOptions;
  const defaultLabel = activeOptions.find((opt) => opt.value === defaultValue)?.label ?? 'No reminder';

  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor={selectID}>
        Reminder
      </label>
      <select
        id={selectID}
        aria-label="Reminder"
        data-testid="task-dialog-reminder"
        data-reminder-mode={hasDueDate ? (hasDueTime ? 'timed' : 'date') : 'none'}
        value={value}
        disabled={!hasDueDate || disabled}
        onChange={(event) => {
          const nextValue = event.currentTarget.value as ReminderSelectValue;
          onChange(selectValueToReminderInput(nextValue, reminder));
        }}
      >
        {!hasDueDate ? (
          <option value="none">No reminder</option>
        ) : (
          <>
            {activeOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.value === defaultValue ? `${opt.label} (Default)` : opt.label}
              </option>
            ))}
            {value === 'custom' && reminder && (
              <option value="custom">{customReminderLabel(reminder, timeFormat)}</option>
            )}
          </>
        )}
      </select>
      <span className="task-dialog-schedule-note" data-testid="task-dialog-reminder-hint">
        {!hasDueDate ? 'Set a due date first' : `Default: ${defaultLabel}`}
      </span>
    </div>
  );
}
