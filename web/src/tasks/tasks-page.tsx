import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { attachClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useNavigate, useParams } from '@tanstack/react-router';
import {
  Archive,
  ArrowRightLeft,
  Calendar,
  CalendarClock,
  Columns3,
  Flag,
  List,
  MoreHorizontal,
  Plus,
  Sun,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { APIError } from '../api/result';
import type { TimeFormat } from '../calendar/dates';
import { useSelectionController, type SelectionController } from '../components/selection';
import { Dialog } from '../components/ui/dialog';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { showToast } from '../components/ui/toast';
import { useMediaQuery } from '../notes/use-media-query';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { pillars } from '../shell/pillars';
import { PillarLayout, PillarSelectionBar } from '../shell/pillar-frame';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import {
  formatDueDate,
  formatTaskTime,
  getTaskRequest,
  isTaskEffectivelyDone,
  patchTaskRequest,
  restoreTaskRequest,
  unarchiveTaskRequest,
  useArchiveColumnDone,
  useArchiveTask,
  useBulkTasks,
  useCreateTask,
  useCreateTaskColumn,
  useDeleteTask,
  useDeleteTaskColumn,
  useDismissDeletedBlocker,
  useKeepTaskAfterEventDeleted,
  useEmptyTaskTrash,
  useLocalToday,
  useMoveTask,
  usePagedTasksList,
  usePermanentDeleteTask,
  useRestoreTask,
  useShowTaskNow,
  useSnoozeTask,
  useTaskColumns,
  useTaskCounts,
  useTasksCalendarPrefs,
  useTasksList,
  useTaskTags,
  useToggleTaskDone,
  useUnarchiveTask,
  useUpdateTaskColumn,
  type Task,
  type TaskActionExtensions,
  type TaskCardSlots,
  type TaskColumn,
  type TaskDialogSectionSlot,
  type TaskDialogSlots,
  type TaskMenuItemSlot,
  type TaskTagCount,
  type TasksView,
  type TaskWaitingOn,
} from './api';
import {
  ArchiveView,
  groupArchivedTasksByMonth,
  partitionUndoTargets,
  runBatchedRequests,
  TrashView,
} from './archive-trash-views';
import { Card } from './card';
import { TASK_PRIORITY_OPTIONS, TasksContextMenu } from './context-menu';
import {
  announceTaskAction,
  canNestTask,
  cleanupTaskLiveRegion,
  computeHorizontalColumnMove,
  computeVerticalReorder,
  dropLines,
  dropPoint,
  findCardAtPointerY,
  isInNestZone,
  isNoOpDrop,
  isPointerInsideRect,
  isTaskCardDrag,
  isTaskColumnDrag,
  isTaskItemDrag,
  isTaskSubtaskDrag,
  NEST_HOLD_MS,
  optimisticallyMoveTask,
  resolveColumnReorder,
  resolveMoveNeighbor,
  sameDrop,
  type DropSpot,
  type TaskColumnDragData,
} from './drag';
import { focusTaskElement, isTaskKeyOverlayOpen, stepVertical, useTaskKeys } from './keys';
import {
  buildListGroups,
  ListView,
  loadListPrefs,
  saveListPrefs,
  visibleListTasks,
  type ListPrefs,
} from './list-view';
import { TaskQuickAdd, type QuickAddSubmitPayload } from './quick-add';
import { normalizeTag } from './quick-add-parser';
import { TaskSnoozeDialog, TaskSnoozeSubmenu } from './snooze-menu';
import { TaskTagActionDialog } from './tag-picker';
import { orderedBoardTasks, TaskDialogHost } from './task-dialog';
import { TodayView, UpcomingView } from './today-upcoming-views';
import { WaitingOnDialog } from './waiting-picker';
import './tasks.css';

export interface TasksSearch {
  view?: TasksView;
  tags?: string[];
}

const validViews: readonly TasksView[] = ['board', 'list', 'today', 'upcoming', 'archive', 'trash'];

export function validateTasksSearch(search: Record<string, unknown>): TasksSearch {
  const view = validViews.includes(search.view as TasksView) ? (search.view as TasksView) : undefined;
  const rawTags = Array.isArray(search.tags)
    ? search.tags
    : typeof search.tags === 'string'
      ? [search.tags]
      : [];
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const norm = normalizeTag(item);
    if (norm && !tags.includes(norm)) tags.push(norm);
  }
  return {
    ...(view ? { view } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

export interface TasksPageExtensionSlots {
  cardSlots?: TaskCardSlots;
  toolbarSlot?: ReactNode;
  sidebarTagsSlot?: ReactNode;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
  dialogSlots?: TaskDialogSlots;
  dialogSections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
  actionExtensions?: TaskActionExtensions;
}

function columnSlug(column: TaskColumn): string {
  return column.role || column.name.toLowerCase().replace(/\s+/g, '-');
}

function addDaysISO(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function nextMondayISO(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const daysUntilMonday = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
  return addDaysISO(isoDate, daysUntilMonday);
}

const tasksPillar = () => pillars.find((p) => p.path === '/tasks')!;

export function TasksPage({
  userID,
  search,
  extensions,
}: {
  userID: string;
  search: TasksSearch;
  extensions?: TasksPageExtensionSlots;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { taskRef: routeTaskRef } = useParams({ strict: false });
  const isPhone = useMediaQuery('(max-width: 767px)');
  const view: TasksView = search.view ?? 'board';
  const effectiveView: TasksView = isPhone && view === 'board' ? 'list' : view;
  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const today = useLocalToday(userID, timezone);

  const isArchiveOrTrash = effectiveView === 'archive' || effectiveView === 'trash';
  const activeTags = useMemo(
    () => (effectiveView === 'board' || effectiveView === 'list' ? (search.tags ?? []) : []),
    [effectiveView, search.tags],
  );

  const { data: columns = [], isLoading: columnsLoading } = useTaskColumns(userID);
  const { data: taskTags = [] } = useTaskTags(userID);
  const { data: tasks = [], isLoading: tasksLoading } = useTasksList(userID, effectiveView, {
    enabled: !isArchiveOrTrash,
    tags: activeTags,
  });
  const archiveQuery = usePagedTasksList(userID, 'archive', {
    enabled: effectiveView === 'archive',
  });
  const trashQuery = usePagedTasksList(userID, 'trash', {
    enabled: effectiveView === 'trash',
  });
  const archiveTasks = useMemo(
    () => archiveQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [archiveQuery.data],
  );
  const orderedArchiveTasks = useMemo(
    () => groupArchivedTasksByMonth(archiveTasks, timezone).flatMap((g) => g.tasks),
    [archiveTasks, timezone],
  );
  const trashTasks = useMemo(
    () => trashQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashQuery.data],
  );
  const { data: counts } = useTaskCounts(userID);
  const createTask = useCreateTask(userID);
  const toggleDone = useToggleTaskDone(userID);
  const moveTask = useMoveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const archiveTask = useArchiveTask(userID);
  const unarchiveTask = useUnarchiveTask(userID);
  const restoreTask = useRestoreTask(userID);
  const permanentDeleteTask = usePermanentDeleteTask(userID);
  const emptyTaskTrash = useEmptyTaskTrash(userID);
  const archiveColumnDone = useArchiveColumnDone(userID);
  const bulkTasks = useBulkTasks(userID);
  const snoozeTask = useSnoozeTask(userID);
  const showTaskNow = useShowTaskNow(userID);
  const createColumn = useCreateTaskColumn(userID);
  const updateColumn = useUpdateTaskColumn(userID);
  const deleteColumn = useDeleteTaskColumn(userID);
  const dismissDeletedBlocker = useDismissDeletedBlocker(userID);
  const keepAfterEventDeleted = useKeepTaskAfterEventDeleted(userID);

  const [addingColumnID, setAddingColumnID] = useState<string | null>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [deletingColumn, setDeletingColumn] = useState<{ column: TaskColumn; cardCount: number } | null>(null);
  const [snoozeDialog, setSnoozeDialog] = useState<{ task: Task; mode: 'presets' | 'custom' } | null>(null);
  const [tagDialog, setTagDialog] = useState<{ targets: readonly Task[] } | null>(null);
  const [nestDialogTask, setNestDialogTask] = useState<Task | null>(null);
  const [waitingDialogTask, setWaitingDialogTask] = useState<Task | null>(null);
  const [draftColumnID, setDraftColumnID] = useState<string | null>(null);
  const [listDoneOpen, setListDoneOpen] = useState(false);
  const [listPrefs, setListPrefs] = useState<ListPrefs>(() => loadListPrefs(userID));
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const moveInFlightRef = useRef(false);

  useEffect(() => {
    setListPrefs(loadListPrefs(userID));
  }, [userID]);

  useEffect(() => () => cleanupTaskLiveRegion(), []);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || isPhone) return;
    return autoScrollForElements({
      element: el,
      canScroll: ({ source }) => isTaskItemDrag(source.data) || isTaskColumnDrag(source.data),
    });
  }, [isPhone]);

  const handleChangeListPrefs = useCallback(
    (next: ListPrefs) => {
      setListPrefs(next);
      saveListPrefs(userID, next);
    },
    [userID],
  );

  const dialogOpen = Boolean(routeTaskRef) || Boolean(draftColumnID);

  const inboxColumn = useMemo(
    () => columns.find((c) => c.role === 'inbox') ?? columns[0],
    [columns],
  );

  const listGroups = useMemo(
    () => buildListGroups(tasks, columns, { groupBy: listPrefs.groupBy, sortBy: listPrefs.sortBy, today }),
    [columns, listPrefs.groupBy, listPrefs.sortBy, tasks, today],
  );

  const visibleTasks = useMemo(() => {
    if (effectiveView === 'board') {
      return orderedBoardTasks(tasks, columns);
    }
    if (effectiveView === 'list') {
      return visibleListTasks(listGroups, listDoneOpen);
    }
    if (effectiveView === 'today') {
      const overdue = tasks.filter((t) => !isTaskEffectivelyDone(t, today) && t.due_date && t.due_date < today);
      const dueToday = tasks.filter((t) => isTaskEffectivelyDone(t, today) || t.due_date === today);
      return [...overdue, ...dueToday];
    }
    if (effectiveView === 'upcoming') {
      return [...tasks];
    }
    return tasks.filter((t) => !t.parent_id);
  }, [columns, effectiveView, listDoneOpen, listGroups, tasks, today]);

  const keyGroups = useMemo<Task[][]>(() => {
    if (effectiveView === 'board') {
      return columns.map((col) => tasks.filter((t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === col.id));
    }
    return [visibleTasks];
  }, [columns, effectiveView, tasks, visibleTasks]);

  const go = useCallback(
    (patch: TasksSearch) => {
      const nextView = patch.view ?? view;
      const keepTags = nextView === 'board' || nextView === 'list';
      const nextTags = 'tags' in patch ? patch.tags : keepTags ? search.tags : undefined;
      void navigate({
        to: '/tasks',
        search: {
          view: nextView,
          ...(nextTags && nextTags.length > 0 ? { tags: nextTags } : {}),
        },
        replace: true,
      });
    },
    [navigate, search.tags, view],
  );

  const handleToggleSidebarTag = useCallback(
    (tagPath: string, multi: boolean) => {
      const current = search.tags ?? [];
      let next: string[];
      if (multi) {
        next = current.includes(tagPath)
          ? current.filter((t) => t !== tagPath)
          : [...current, tagPath];
      } else {
        next = current.length === 1 && current[0] === tagPath ? [] : [tagPath];
      }
      const nextView = view === 'board' || view === 'list' ? view : 'board';
      go({ view: nextView, tags: next.length > 0 ? next : undefined });
    },
    [go, search.tags, view],
  );

  const handleRemoveTagFilter = useCallback(
    (tagPath: string) => {
      const next = (search.tags ?? []).filter((t) => t !== tagPath);
      go({ tags: next.length > 0 ? next : undefined });
    },
    [go, search.tags],
  );

  const openTask = useCallback(
    (taskOrRef: Task | string) => {
      const ref = typeof taskOrRef === 'string' ? taskOrRef : taskOrRef.ref;
      setDraftColumnID(null);
      void navigate({
        to: '/tasks/$taskRef',
        params: { taskRef: ref },
        search: {
          ...(search.view ? { view: search.view } : {}),
          ...(search.tags && search.tags.length > 0 ? { tags: search.tags } : {}),
        },
        // Replace history when stepping or following links inside an already-open dialog.
        replace: Boolean(routeTaskRef),
      });
    },
    [navigate, routeTaskRef, search.tags, search.view],
  );

  const selection = useSelectionController<Task>({
    items: visibleTasks,
    getKey: (task) => task.id,
    resetKey: effectiveView,
    enabled: !isPhone && !isArchiveOrTrash,
    longPress: false,
    ignoreSelector: '.task-check, .task-subtasks, .task-more, [data-selection-ignore]',
    onPlainSelect: (item) => focusTaskElement(item.id),
    onOpen: openTask,
  });

  const activeID = useMemo(() => {
    if (selection.anchor && selection.selectedIds.has(selection.anchor)) return selection.anchor;
    if (selection.selectedItems.length > 0) return selection.selectedItems[0]!.id;
    const firstSelected = selection.selectedIds.values().next().value;
    return firstSelected ?? null;
  }, [selection.anchor, selection.selectedIds, selection.selectedItems]);

  const activeTask = useMemo(
    () => (activeID ? visibleTasks.find((t) => t.id === activeID) : undefined),
    [activeID, visibleTasks],
  );

  const closeDialog = useCallback(
    (closedTask: Task | null) => {
      setDraftColumnID(null);
      let selectTarget: string | null = null;
      if (closedTask) {
        selectTarget = closedTask.parent_id ?? closedTask.id;
      } else if (activeID) {
        const idx = visibleTasks.findIndex((t) => t.id === activeID);
        if (idx >= 0) {
          selectTarget = visibleTasks[idx + 1]?.id ?? visibleTasks[idx - 1]?.id ?? null;
        }
      }
      if (selectTarget) {
        selection.setSingle(selectTarget);
      } else {
        selection.clear();
      }
      if (routeTaskRef) {
        void navigate({
          to: '/tasks',
          search: {
            ...(search.view ? { view: search.view } : {}),
            ...(search.tags && search.tags.length > 0 ? { tags: search.tags } : {}),
          },
          replace: true,
        });
      }
      if (selectTarget) {
        focusTaskElement(selectTarget);
      }
    },
    [activeID, navigate, routeTaskRef, search.tags, search.view, selection, visibleTasks],
  );

  const focusInboxQuickAdd = useCallback(
    (seed?: CreateActionSeed) => {
      if (isPhone) {
        setDraftColumnID(inboxColumn?.id ?? 'inbox');
        return;
      }
      if (view !== 'board') {
        void navigate({ to: '/tasks', search: { view: 'board' }, replace: true });
      }
      const targetID = inboxColumn?.id ?? 'inbox';
      setAddingColumnID(targetID);
      if (seed?.title) {
        setQuickAddSeed(seed.title);
      }
      requestAnimationFrame(() => {
        quickAddInputRef.current?.focus();
      });
    },
    [inboxColumn?.id, isPhone, navigate, view],
  );

  // Story 7: `+ New` and global `c` inside Tasks focus quick-add at the top of Inbox.
  useEffect(() => registerCreateHandlers({ 'tasks.newTask': focusInboxQuickAdd }), [focusInboxQuickAdd]);

  // Consume cross-Pillar pending create requests (`+ New -> New task` or `create:task ...`).
  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  const clearPendingCreate = useCreateRegistry((s) => s.clearPendingCreate);
  useEffect(() => {
    if (pendingCreate?.action !== 'tasks.newTask') return;
    if (!inboxColumn) return;
    const req = pendingCreate;
    clearPendingCreate(req.id);
    focusInboxQuickAdd(req.seed);
  }, [clearPendingCreate, focusInboxQuickAdd, inboxColumn, pendingCreate]);

  const handleToggleDone = useCallback(
    (task: Task, nextDone: boolean, options?: { keepFocus?: boolean }) => {
      toggleDone.mutate(
        { task, done: nextDone },
        {
          onSuccess: (result) => {
            if (options?.keepFocus) {
              selection.setSingle(task.id);
              focusTaskElement(task.id);
            }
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
            showToast({
              id: 'tasks-check-off',
              message: `Checked off ${task.ref}`,
              detail: details.length > 0 ? details.join(' · ') : undefined,
              action: {
                label: 'Undo',
                run: () => {
                  toggleDone.mutate(
                    {
                      task: result,
                      done: false,
                      restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                      skipIfMatch: true,
                    },
                    {
                      onSuccess: () => {
                        if (options?.keepFocus) {
                          selection.setSingle(task.id);
                          focusTaskElement(task.id);
                        }
                      },
                      onError: (err) => {
                        showToast({
                          message: 'Could not undo check-off',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      },
                    },
                  );
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [selection, today, toggleDone],
  );

  const handleMoveTasks = useCallback(
    (targets: readonly Task[], column: TaskColumn) => {
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({
        task: t,
        prevColumnID: t.column_id,
      }));
      if (targets.length === 1) {
        const target = targets[0]!;
        const prevColID = target.column_id;
        moveTask.mutate(
          { task: target, column_id: column.id },
          {
            onSuccess: (updated) => {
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
                    if (column.role === 'done' && !target.completed_at) {
                      toggleDone.mutate({
                        task: updated,
                        done: false,
                        restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                        skipIfMatch: true,
                      });
                    } else {
                      moveTask.mutate({ task: updated, column_id: prevColID });
                    }
                  },
                },
              });
            },
            onError: (err) => {
              showToast({
                message: 'Could not move task',
                detail: err instanceof Error ? err.message : undefined,
                tone: 'error',
              });
            },
          },
        );
        return;
      }

      bulkTasks.mutate(
        {
          action: 'move',
          task_ids: targets.map((t) => t.id),
          column_id: column.id,
        },
        {
          onSuccess: (result) => {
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
                    if (column.role === 'done' && !orig.completed_at && updated && subCascaded.length > 0) {
                      toUncomplete.push({ updated, cascaded: subCascaded });
                    } else {
                      const bucket = byPrevCol.get(prevColumnID) ?? [];
                      bucket.push(orig.id);
                      byPrevCol.set(prevColumnID, bucket);
                    }
                  }
                  void Promise.all([
                    ...[...byPrevCol.entries()].map(([colID, ids]) =>
                      bulkTasks.mutateAsync({ action: 'move', task_ids: ids, column_id: colID }),
                    ),
                    ...toUncomplete.map(({ updated, cascaded }) =>
                      toggleDone.mutateAsync({
                        task: updated,
                        done: false,
                        restoreSubtaskIDs: cascaded,
                        skipIfMatch: true,
                      }),
                    ),
                  ]).catch((err) => {
                    showToast({
                      message: 'Could not undo move',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  });
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not move tasks',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [bulkTasks, moveTask, toggleDone],
  );

  const handleSetPriority = useCallback(
    (targets: readonly Task[], priority: Task['priority']) => {
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({ id: t.id, prevPriority: t.priority }));
      const label = TASK_PRIORITY_OPTIONS.find((opt) => opt.value === priority)?.label ?? priority;
      bulkTasks.mutate(
        {
          action: 'priority',
          task_ids: targets.map((t) => t.id),
          priority,
        },
        {
          onSuccess: (result) => {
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
                      bulkTasks.mutateAsync({ action: 'priority', task_ids: ids, priority: prevPrio }),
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
          onError: (err) => {
            showToast({
              message: 'Could not update priority',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [bulkTasks],
  );

  const handleSetDueDate = useCallback(
    (targets: readonly Task[], dueDate: string) => {
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({
        id: t.id,
        prevDueDate: t.due_date ?? '',
        prevDueTime: t.due_time ?? '',
      }));
      bulkTasks.mutate(
        {
          action: 'due_date',
          task_ids: targets.map((t) => t.id),
          due_date: dueDate,
        },
        {
          onSuccess: (result) => {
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
                    const entry = byPrev.get(key) ?? { date: item.prevDueDate, time: item.prevDueTime, ids: [] };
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
          onError: (err) => {
            showToast({
              message: 'Could not update due date',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [bulkTasks],
  );

  const handleDropMoveTask = useCallback(
    (
      task: Task,
      destColumn: TaskColumn,
      neighbor: { before_id?: string; after_id?: string },
      options?: { keepFocus?: boolean; announcement?: string },
    ) => {
      const prevColID = task.column_id;
      const wasCompleted = Boolean(task.completed_at);
      const sameColCards = tasks.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === prevColID,
      );
      const prevIndex = sameColCards.findIndex((t) => t.id === task.id);
      const prevBeforeID = prevIndex >= 0 ? sameColCards[prevIndex + 1]?.id : undefined;
      const prevAfterID = prevIndex > 0 ? sameColCards[prevIndex - 1]?.id : undefined;

      // Optimistically apply the new order/column in cached task lists so drops
      // never snap back while waiting for the server refetch (Findings #1, #7).
      moveInFlightRef.current = true;
      const prevCaches = queryClient.getQueriesData<Task[]>({
        queryKey: ['tasks', userID, 'list'],
      });
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) => (prev ? optimisticallyMoveTask(prev, task.id, destColumn, neighbor) : prev),
      );

      moveTask.mutate(
        {
          task,
          column_id: destColumn.id,
          ...(neighbor.before_id ? { before_id: neighbor.before_id } : {}),
          ...(neighbor.after_id ? { after_id: neighbor.after_id } : {}),
        },
        {
          onSettled: () => {
            moveInFlightRef.current = false;
          },
          onSuccess: (updated) => {
            const { cascaded_subtask_ids: _ignored, ...cleanUpdated } = updated;
            queryClient.setQueriesData<Task[]>(
              { queryKey: ['tasks', userID, 'list'] },
              (prev) =>
                prev?.map((item) =>
                  item.id === cleanUpdated.id
                    ? { ...cleanUpdated, subtasks: cleanUpdated.subtasks ?? item.subtasks }
                    : item,
                ),
            );
            if (options?.keepFocus) {
              selection.setSingle(task.id);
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
                  const undoNeighbor = prevBeforeID
                    ? { before_id: prevBeforeID }
                    : prevAfterID
                      ? { after_id: prevAfterID }
                      : {};
                  if (checkedOff) {
                    void (async () => {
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
                        if (options?.keepFocus) {
                          selection.setSingle(task.id);
                          focusTaskElement(task.id);
                        }
                        announceTaskAction(`Undid move of ${task.ref}`);
                      } catch (err) {
                        showToast({
                          message: 'Could not undo move',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      }
                    })();
                    return;
                  }
                  void (async () => {
                    try {
                      const fresh = await getTaskRequest(task.id, timezone);
                      try {
                        await moveTask.mutateAsync({ task: fresh, column_id: prevColID, ...undoNeighbor });
                      } catch {
                        await moveTask.mutateAsync({ task: fresh, column_id: prevColID });
                      }
                      if (options?.keepFocus) {
                        selection.setSingle(task.id);
                        focusTaskElement(task.id);
                      }
                      announceTaskAction(`Undid move of ${task.ref}`);
                    } catch (err) {
                      showToast({
                        message: 'Could not undo move',
                        detail: err instanceof Error ? err.message : undefined,
                        tone: 'error',
                      });
                    }
                  })();
                },
              },
            });
          },
          onError: (err) => {
            for (const [key, data] of prevCaches) {
              queryClient.setQueryData(key, data);
            }
            showToast({
              message: 'Could not move task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [moveTask, queryClient, selection, tasks, timezone, today, toggleDone, userID],
  );

  const handleMakeSubtask = useCallback(
    (source: Task, targetParent: Task) => {
      if (source.parent_id || source.has_recurrence || targetParent.parent_id || source.id === targetParent.id) {
        return;
      }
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
              selection.setSingle(targetParent.id);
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
                    void (async () => {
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
                        selection.setSingle(source.id);
                        announceTaskAction(`Restored ${source.ref} as a top-level task`);
                      } catch (err) {
                        showToast({
                          message: 'Could not undo nesting',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      }
                    })();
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
    [moveTask, selection, tasks, timezone],
  );

  const handlePromoteSubtask = useCallback(
    (
      subtask: Task,
      destColumn?: TaskColumn,
      neighbor?: { before_id?: string; after_id?: string },
    ) => {
      if (!subtask.parent_id) return;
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
            selection.setSingle(subtask.id);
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
                  void (async () => {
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
                    } catch (err) {
                      showToast({
                        message: 'Could not undo promotion',
                        detail: err instanceof Error ? err.message : undefined,
                        tone: 'error',
                      });
                    }
                  })();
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
    [moveTask, selection, tasks, timezone, toggleDone],
  );

  const handleMakeTask = useCallback(
    (subtask: Task) => {
      handlePromoteSubtask(subtask);
    },
    [handlePromoteSubtask],
  );

  const undoArchiveTargets = useCallback(
    async (targets: readonly Pick<Task, 'id' | 'parent_id'>[]) => {
      const { parents, subtasks } = partitionUndoTargets(targets);
      const total = parents.length + subtasks.length;
      if (total === 0) return;
      const parentRes = await runBatchedRequests(
        parents,
        (taskID) => unarchiveTaskRequest(taskID, { skipIfMatch: true }),
      );
      const subRes = await runBatchedRequests(
        subtasks,
        (taskID) => unarchiveTaskRequest(taskID, { skipIfMatch: true }),
      );
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
      const failed = parentRes.failed + subRes.failed;
      if (failed > 0) {
        const firstErr = parentRes.firstError ?? subRes.firstError;
        showToast({
          message:
            total === 1
              ? 'Could not undo archive'
              : `Could not undo archive for ${failed} of ${total} tasks`,
          detail: firstErr instanceof Error ? firstErr.message : undefined,
          tone: 'error',
        });
      }
    },
    [queryClient, userID],
  );

  const undoTrashTargets = useCallback(
    async (targets: readonly Pick<Task, 'id' | 'parent_id' | 'follow_event_deleted'>[]) => {
      const { parents, subtasks } = partitionUndoTargets(targets);
      const total = parents.length + subtasks.length;
      if (total === 0) return;
      const parentRes = await runBatchedRequests(
        parents,
        (taskID) => restoreTaskRequest(taskID, { skipIfMatch: true }),
      );
      const subRes = await runBatchedRequests(
        subtasks,
        (taskID) => restoreTaskRequest(taskID, { skipIfMatch: true }),
      );
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
      if (targets.some((t) => t.follow_event_deleted)) {
        void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
      }
      const failed = parentRes.failed + subRes.failed;
      if (failed > 0) {
        const firstErr = parentRes.firstError ?? subRes.firstError;
        showToast({
          message:
            total === 1
              ? 'Could not restore from Trash'
              : `Could not restore ${failed} of ${total} tasks from Trash`,
          detail: firstErr instanceof Error ? firstErr.message : undefined,
          tone: 'error',
        });
      }
    },
    [queryClient, userID],
  );

  const handleArchiveTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const eligible = targets.filter((t) => !t.archived_at && !t.deleted_at);
      if (eligible.length === 0) return false;
      if (eligible.length > 100) {
        showToast({ message: 'Select up to 100 tasks to archive', tone: 'error' });
        return false;
      }
      if (eligible.length === 1) {
        const target = eligible[0]!;
        try {
          const archived = await archiveTask.mutateAsync({ task: target });
          selection.deselect(target.id);
          showToast({
            id: 'tasks-archive',
            message: `Archived ${target.ref}`,
            action: {
              label: 'Undo',
              run: () => {
                void undoArchiveTargets([archived]);
              },
            },
          });
          return true;
        } catch (err) {
          showToast({
            message: 'Could not archive task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
          return false;
        }
      }

      try {
        const result = await bulkTasks.mutateAsync({
          action: 'archive',
          task_ids: eligible.map((t) => t.id),
        });
        selection.clear();
        const count = result.updated_count;
        if (count === 0) return true;
        const archivedItems = result.tasks ?? eligible;
        showToast({
          id: 'tasks-bulk-archive',
          message: `Archived ${count} ${count === 1 ? 'task' : 'tasks'}`,
          action: {
            label: 'Undo',
            run: () => {
              void undoArchiveTargets(archivedItems);
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not archive tasks',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [archiveTask, bulkTasks, selection, undoArchiveTargets],
  );

  const handleUnarchiveTask = useCallback(
    async (task: Task): Promise<boolean> => {
      try {
        const unarchived = await unarchiveTask.mutateAsync({
          taskID: task.id,
          etag: task.etag,
        });
        showToast({
          id: 'tasks-unarchive',
          message: `Unarchived ${task.ref}`,
          action: {
            label: 'Undo',
            run: () => {
              archiveTask.mutate(
                { task: unarchived, skipIfMatch: true },
                {
                  onError: (err) => {
                    showToast({
                      message: 'Could not undo unarchive',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  },
                },
              );
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not unarchive task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [archiveTask, unarchiveTask],
  );

  const handleDeleteTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const eligible = targets.filter((t) => !t.deleted_at);
      if (eligible.length === 0) return false;
      if (eligible.length > 100) {
        showToast({ message: 'Select up to 100 tasks to delete', tone: 'error' });
        return false;
      }
      if (eligible.length === 1) {
        const target = eligible[0]!;
        try {
          await deleteTask.mutateAsync({ task: target });
          selection.deselect(target.id);
          showToast({
            id: 'tasks-trash',
            message: `Moved ${target.ref} to Trash`,
            action: {
              label: 'Undo',
              run: () => {
                void undoTrashTargets([target]);
              },
            },
          });
          return true;
        } catch (err) {
          showToast({
            message: 'Could not delete task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
          return false;
        }
      }

      try {
        const result = await bulkTasks.mutateAsync({
          action: 'delete',
          task_ids: eligible.map((t) => t.id),
        });
        selection.clear();
        const count = result.updated_count;
        if (count === 0) return true;
        const deletedItems = result.tasks ?? eligible;
        showToast({
          id: 'tasks-bulk-trash',
          message: `Moved ${count} ${count === 1 ? 'task' : 'tasks'} to Trash`,
          action: {
            label: 'Undo',
            run: () => {
              void undoTrashTargets(deletedItems);
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not delete tasks',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [bulkTasks, deleteTask, selection, undoTrashTargets],
  );

  const handleDeleteTask = useCallback(
    (task: Task) => {
      void handleDeleteTasks([task]);
    },
    [handleDeleteTasks],
  );

  const handleRestoreTask = useCallback(
    (task: Task) => {
      restoreTask.mutate(
        { taskID: task.id, etag: task.etag },
        {
          onSuccess: (restored) => {
            const promoted = Boolean(task.parent_id && !restored.parent_id);
            showToast({
              id: 'tasks-restore',
              message: promoted ? `Restored ${task.ref} to Inbox` : `Restored ${task.ref}`,
              action: {
                label: 'Undo',
                run: () => {
                  deleteTask.mutate(
                    { task: restored, skipIfMatch: true },
                    {
                      onError: (err) => {
                        showToast({
                          message: 'Could not undo restore',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      },
                    },
                  );
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not restore task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [deleteTask, restoreTask],
  );

  const handlePermanentDeleteTask = useCallback(
    async (task: Task) => {
      await permanentDeleteTask.mutateAsync({ task });
      showToast({ message: `Deleted ${task.ref} forever` });
    },
    [permanentDeleteTask],
  );

  const handleEmptyTrash = useCallback(async () => {
    const result = await emptyTaskTrash.mutateAsync();
    const count = result.deleted_count;
    showToast({
      message:
        count > 0
          ? `Emptied Trash (${count} ${count === 1 ? 'task' : 'tasks'} deleted)`
          : 'Trash emptied',
    });
  }, [emptyTaskTrash]);

  const handleArchiveAllDone = useCallback(
    (column: TaskColumn) => {
      archiveColumnDone.mutate(column.id, {
        onSuccess: (result) => {
          const ids = result.archived_task_ids ?? [];
          const count = result.archived_count;
          if (count === 0 || ids.length === 0) {
            showToast({ message: 'No finished tasks to archive' });
            return;
          }
          if (ids.some((id) => selection.isSelected(id))) {
            selection.clear();
          }
          showToast({
            id: 'tasks-archive-done',
            message: `Archived ${count} ${count === 1 ? 'task' : 'tasks'}`,
            action: {
              label: 'Undo',
              run: () => {
                void undoArchiveTargets(ids.map((id) => ({ id })));
              },
            },
          });
        },
        onError: (err) => {
          showToast({
            message: 'Could not archive finished tasks',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        },
      });
    },
    [archiveColumnDone, selection, undoArchiveTargets],
  );

  const handleSnoozeTask = useCallback(
    (task: Task, dueDate: string, dueTime?: string) => {
      const prevDueDate = task.due_date ?? '';
      const prevDueTime = task.due_time ?? '';
      snoozeTask.mutate(
        { task, due_date: dueDate, due_time: dueTime },
        {
          onSuccess: (updated) => {
            const labelTime = updated.due_time ? ` ${formatTaskTime(updated.due_time, timeFormat)}` : '';
            showToast({
              id: 'tasks-snooze',
              message: `Snoozed ${task.ref} to ${formatDueDate(dueDate, today)}${labelTime}`,
              action: {
                label: 'Undo',
                run: () => {
                  if (prevDueDate) {
                    snoozeTask.mutate(
                      {
                        task: updated,
                        due_date: prevDueDate,
                        due_time: prevDueTime,
                        skipIfMatch: true,
                      },
                      {
                        onError: (err) => {
                          showToast({
                            message: 'Could not undo snooze',
                            detail: err instanceof Error ? err.message : undefined,
                            tone: 'error',
                          });
                        },
                      },
                    );
                  } else {
                    void patchTaskRequest(updated.id, updated.etag, { due_date: '', due_time: '' })
                      .then(() => queryClient.invalidateQueries({ queryKey: ['tasks', userID] }))
                      .catch((err) => {
                        showToast({
                          message: 'Could not undo snooze',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      });
                  }
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not snooze task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [queryClient, snoozeTask, timeFormat, today, userID],
  );

  const handleShowTaskNow = useCallback(
    (task: Task) => {
      const prevStartDate = task.start_date ?? '';
      const wasCompleted = Boolean(task.completed_at);
      showTaskNow.mutate(
        { task },
        {
          onSuccess: (updated) => {
            showToast({
              id: 'tasks-show-now',
              message: `Moved ${task.ref} to Board`,
              action:
                !wasCompleted && prevStartDate
                  ? {
                      label: 'Undo',
                      run: () => {
                        void patchTaskRequest(updated.id, updated.etag, { start_date: prevStartDate })
                          .then(() => queryClient.invalidateQueries({ queryKey: ['tasks', userID] }))
                          .catch((err) => {
                            showToast({
                              message: 'Could not undo Show now',
                              detail: err instanceof Error ? err.message : undefined,
                              tone: 'error',
                            });
                          });
                      },
                    }
                  : undefined,
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not show task on Board',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [queryClient, showTaskNow, userID],
  );

  const canKeyboardReorderVertical =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' ||
      (effectiveView === 'list' && listPrefs.groupBy === 'column' && listPrefs.sortBy === 'manual'));

  const canKeyboardMoveColumn =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' || (effectiveView === 'list' && listPrefs.groupBy === 'column'));

  const handleKeyboardReorderVertical = useCallback(
    (direction: 'up' | 'down') => {
      if (moveInFlightRef.current || moveTask.isPending || !activeTask || activeTask.parent_id) return;
      const col = columns.find((c) => c.id === activeTask.column_id);
      if (!col) return;
      const colCards = tasks.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === col.id,
      );
      const next = computeVerticalReorder(colCards, activeTask.id, direction);
      if (!next) return;
      handleDropMoveTask(
        activeTask,
        col,
        {
          ...(next.before_id ? { before_id: next.before_id } : {}),
          ...(next.after_id ? { after_id: next.after_id } : {}),
        },
        {
          keepFocus: true,
          announcement: `Moved ${activeTask.ref} ${direction} to position ${next.newIndex + 1} of ${next.total} in ${col.name}`,
        },
      );
    },
    [activeTask, columns, handleDropMoveTask, moveTask.isPending, tasks],
  );

  const handleKeyboardMoveColumn = useCallback(
    (direction: 'left' | 'right') => {
      if (moveInFlightRef.current || moveTask.isPending || !activeTask || activeTask.parent_id) return;
      const destCol = computeHorizontalColumnMove(columns, activeTask.column_id, direction);
      if (!destCol) return;
      handleDropMoveTask(activeTask, destCol, {}, { keepFocus: true });
    },
    [activeTask, columns, handleDropMoveTask, moveTask.isPending],
  );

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
    paused:
      dialogOpen ||
      Boolean(deletingColumn) ||
      Boolean(snoozeDialog) ||
      Boolean(tagDialog) ||
      Boolean(nestDialogTask) ||
      Boolean(waitingDialogTask) ||
      contextMenuOpen ||
      isArchiveOrTrash,
    onSelect: selection.setSingle,
    onOpen: openTask,
    onClearSelection: selection.clear,
    onReorderVertical: handleKeyboardReorderVertical,
    onMoveColumn: handleKeyboardMoveColumn,
  });

  const handleApplyTags = useCallback(
    async (targets: readonly Task[], addTags: string[], removeTags: string[]) => {
      if (targets.length === 0) return;
      const snapshot = targets.map((t) => ({
        id: t.id,
        prevTags: new Set(t.tags ?? []),
      }));
      const result = await bulkTasks.mutateAsync({
        action: 'tag',
        task_ids: targets.map((t) => t.id),
        ...(addTags.length > 0 ? { add_tags: addTags } : {}),
        ...(removeTags.length > 0 ? { remove_tags: removeTags } : {}),
      });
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

  // Customizable Tasks shortcuts from User Settings (Stories 4, 7, 42, 44).
  const allShortcuts = useContext(ShellShortcuts);
  const taskShortcuts = useMemo(
    () => allShortcuts.filter((s) => s.scope === 'Tasks'),
    [allShortcuts],
  );
  const handleDismissDeletedBlocker = useCallback(
    (task: Task, blocker: TaskWaitingOn) => {
      void dismissDeletedBlocker
        .mutateAsync({ task, targetID: blocker.target_id })
        .then(() => {
          showToast({ message: `Dismissed deleted blocker on ${task.ref}` });
        })
        .catch((err) => {
          showToast({
            message: 'Could not dismiss deleted blocker',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        });
    },
    [dismissDeletedBlocker],
  );

  const handleKeepAfterEventDeleted = useCallback(
    (task: Task) => {
      void keepAfterEventDeleted
        .mutateAsync({ task })
        .then(() => {
          showToast({ message: `Kept ${task.ref}` });
        })
        .catch((err) => {
          if (err instanceof APIError && err.status === 412) {
            void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
            void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
            showToast({
              message: `${task.ref} changed elsewhere`,
              detail: 'Refreshed the latest task state.',
              tone: 'error',
            });
            return;
          }
          showToast({
            message: 'Could not keep task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        });
    },
    [keepAfterEventDeleted, queryClient, userID],
  );

  const actionExtensions = useMemo<TaskActionExtensions>(
    () => ({
      onWaitingOn: (task) => setWaitingDialogTask(task),
      renderSnoozeSubmenu: ({ task, portalContainer }) => (
        <TaskSnoozeSubmenu
          task={task}
          today={today}
          timezone={timezone}
          timeFormat={timeFormat}
          portalContainer={portalContainer}
          onSnooze={(dueDate, dueTime) => handleSnoozeTask(task, dueDate, dueTime)}
          onPickDate={() => setSnoozeDialog({ task, mode: 'custom' })}
        />
      ),
      onSnooze: (task) => setSnoozeDialog({ task, mode: 'presets' }),
      onAddTag: (targets) => setTagDialog({ targets }),
      onMakeSubtaskOf: (task) => setNestDialogTask(task),
      onArchive: handleArchiveTasks,
      onUnarchive: handleUnarchiveTask,
      onDelete: handleDeleteTasks,
      ...extensions?.actionExtensions,
    }),
    [
      extensions?.actionExtensions,
      handleArchiveTasks,
      handleDeleteTasks,
      handleSnoozeTask,
      handleUnarchiveTask,
      timeFormat,
      timezone,
      today,
    ],
  );
  useShortcuts(
    useCallback(
      (action) => {
        if (isTaskKeyOverlayOpen()) return;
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
              const openSelected = selection.selectedItems.filter((t) => !t.parent_id && !t.completed_at);
              if (doneCol && openSelected.length > 0) {
                handleMoveTasks(openSelected, doneCol);
              }
              return;
            }
            if (!activeTask) return;
            handleToggleDone(activeTask, !Boolean(activeTask.completed_at), { keepFocus: true });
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
        handleMoveTasks,
        handleToggleDone,
        isArchiveOrTrash,
        keyGroups,
        selection,
      ],
    ),
    dialogOpen ||
      Boolean(deletingColumn) ||
      Boolean(snoozeDialog) ||
      Boolean(tagDialog) ||
      Boolean(nestDialogTask) ||
      Boolean(waitingDialogTask) ||
      contextMenuOpen,
    taskShortcuts,
    'Tasks',
  );

  const handleCreateColumn = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return false;
      try {
        await createColumn.mutateAsync({ name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add column',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createColumn],
  );

  const handleRenameColumn = useCallback(
    async (column: TaskColumn, nextName: string) => {
      const trimmed = nextName.trim();
      if (!trimmed || trimmed === column.name) return true;
      try {
        await updateColumn.mutateAsync({ column, name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not rename column',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [updateColumn],
  );

  const handleReorderColumn = useCallback(
    (column: TaskColumn, direction: 'left' | 'right') => {
      const idx = columns.findIndex((c) => c.id === column.id);
      if (idx < 0) return;
      const target = direction === 'left' ? columns[idx - 1] : columns[idx + 1];
      if (!target) return;
      updateColumn.mutate(
        direction === 'left'
          ? { column, before_id: target.id }
          : { column, after_id: target.id },
        {
          onSuccess: () => {
            announceTaskAction(`Moved column ${column.name} ${direction}`);
          },
          onError: (err) => {
            showToast({
              message: 'Could not reorder column',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [columns, updateColumn],
  );

  const handleDragReorderColumn = useCallback(
    (column: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => {
      updateColumn.mutate(
        {
          column,
          ...(neighbor.before_id ? { before_id: neighbor.before_id } : {}),
          ...(neighbor.after_id ? { after_id: neighbor.after_id } : {}),
        },
        {
          onSuccess: () => {
            announceTaskAction(`Moved column ${column.name}`);
          },
          onError: (err) => {
            showToast({
              message: 'Could not reorder column',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [updateColumn],
  );

  const handleDeleteColumn = useCallback(
    async (column: TaskColumn, transferToColumnID: string) => {
      await deleteColumn.mutateAsync({ column, transferToColumnID });
      setDeletingColumn(null);
      if (addingColumnID === column.id) {
        setAddingColumnID(null);
      }
    },
    [addingColumnID, deleteColumn],
  );

  const handleQuickAdd = useCallback(
    async (columnID: string, payload: QuickAddSubmitPayload) => {
      const trimmed = payload.title.trim();
      if (!trimmed) return false;
      try {
        const created = await createTask.mutateAsync({
          title: trimmed,
          column_id: columnID,
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        selection.setSingle(created.id);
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
    [createTask, selection],
  );

  const mergedDialogSlots = useMemo<TaskDialogSlots | undefined>(() => {
    const base = extensions?.dialogSlots;
    const sections = extensions?.dialogSections ?? base?.sections;
    const menuItems = extensions?.menuItems ?? base?.menuItems;
    if (!base && !sections && !menuItems) return undefined;
    return {
      ...base,
      sections,
      menuItems,
    };
  }, [extensions?.dialogSections, extensions?.dialogSlots, extensions?.menuItems]);

  const mergedColumnMenuExtra = useCallback(
    (column: TaskColumn) => {
      const extra = extensions?.columnMenuExtra?.(column);
      if (column.role !== 'done') return extra;
      const archivableCount = tasks.filter(
        (t) =>
          !t.parent_id &&
          !t.deleted_at &&
          !t.archived_at &&
          t.column_id === column.id &&
          Boolean(t.completed_at) &&
          !t.has_recurrence &&
          !t.return_date,
      ).length;
      return (
        <>
          <MenuSeparator className="menu-separator" />
          <MenuItem
            className="menu-item"
            data-testid="tasks-column-archive-done"
            disabled={archiveColumnDone.isPending || archivableCount === 0}
            onClick={() => handleArchiveAllDone(column)}
          >
            Archive all done
          </MenuItem>
          {extra}
        </>
      );
    },
    [archiveColumnDone.isPending, extensions, handleArchiveAllDone, tasks],
  );

  const sidebar = (
    <nav className="tasks-sidebar" aria-label="Task views" data-testid="tasks-sidebar">
      <SideLink
        icon={Columns3}
        label="Board"
        active={view === 'board' || view === 'list'}
        onClick={() => go({ view: 'board' })}
      />
      <SideLink
        icon={Sun}
        label="Today"
        count={counts?.today_count}
        active={view === 'today'}
        testID="tasks-side-today"
        onClick={() => go({ view: 'today' })}
      />
      <SideLink
        icon={CalendarClock}
        label="Upcoming"
        count={counts?.upcoming_count}
        active={view === 'upcoming'}
        testID="tasks-side-upcoming"
        onClick={() => go({ view: 'upcoming' })}
      />
      <SideLink
        icon={Archive}
        label="Archive"
        active={view === 'archive'}
        testID="tasks-side-archive"
        onClick={() => go({ view: 'archive' })}
      />
      <SideLink
        icon={Trash2}
        label="Trash"
        active={view === 'trash'}
        testID="tasks-side-trash"
        onClick={() => go({ view: 'trash' })}
      />
      <h2 className="tasks-sidebar-heading">Tags</h2>
      {extensions?.sidebarTagsSlot ?? (
        <TasksSidebarTags
          tags={taskTags}
          selectedTags={activeTags}
          onToggleTag={handleToggleSidebarTag}
        />
      )}
    </nav>
  );

  const settingsFooter = (
    <SidebarSettingsLink to="/settings/tasks" label="Tasks settings" testID="tasks-settings-link" />
  );

  const bar = (
    <div className="tasks-bar">
      {activeTags.length > 0 && (
        <div className="tasks-tag-filter-chips" data-testid="tasks-tag-filter-chips">
          {activeTags.map((tag) => (
            <span key={tag} className="task-chip tasks-tag-filter-chip" data-testid={`tasks-tag-chip-${tag}`}>
              <span>#{tag}</span>
              <button
                type="button"
                className="task-chip-remove"
                aria-label={`Remove tag filter #${tag}`}
                data-testid={`tasks-tag-chip-remove-${tag}`}
                onClick={() => handleRemoveTagFilter(tag)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
      {extensions?.toolbarSlot}
      {!isPhone && (view === 'board' || view === 'list') && (
        <div className="tasks-switch" role="radiogroup" aria-label="Layout">
          <button
            type="button"
            role="radio"
            aria-checked={view === 'board'}
            onClick={() => go({ view: 'board' })}
          >
            <Columns3 size={14} aria-hidden="true" /> Columns
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={view === 'list'}
            onClick={() => go({ view: 'list' })}
          >
            <List size={14} aria-hidden="true" /> List
          </button>
        </div>
      )}
    </div>
  );

  const selectionBar = !isPhone && selection.bulkActive ? (
    <TasksBulkBar
      columns={columns}
      today={today}
      selectedTasks={selection.selectedItems}
      busy={bulkTasks.isPending}
      onMove={(col) => handleMoveTasks(selection.selectedItems, col)}
      onSetPriority={(priority) => handleSetPriority(selection.selectedItems, priority)}
      onSetDueDate={(dueDate) => handleSetDueDate(selection.selectedItems, dueDate)}
      onClear={selection.clear}
      actionExtensions={actionExtensions}
    />
  ) : null;

  const effectiveAddingColumnID =
    addingColumnID === 'inbox' ? (inboxColumn?.id ?? null) : addingColumnID;
  const effectiveDraftColumnID =
    draftColumnID === 'inbox' ? (inboxColumn?.id ?? null) : draftColumnID;

  return (
    <PillarLayout
      pillar={tasksPillar()}
      sidebar={sidebar}
      sidebarFooter={settingsFooter}
      bar={bar}
      selectionBar={selectionBar}
    >
      <div ref={surfaceRef} className="work-surface tasks-surface" data-testid="tasks-surface">
        {columnsLoading && columns.length === 0 ? (
          <p className="tasks-empty" role="status">Loading tasks…</p>
        ) : effectiveView === 'board' || effectiveView === 'list' || effectiveView === 'today' || effectiveView === 'upcoming' ? (
          <TasksContextMenu
            tasks={tasks}
            columns={columns}
            selectedTasks={selection.selectedItems}
            selection={selection}
            disabled={isPhone || dialogOpen}
            onOpen={openTask}
            onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
            onMoveToColumn={handleMoveTasks}
            onSetPriority={handleSetPriority}
            onMakeTask={handleMakeTask}
            onDelete={handleDeleteTask}
            menuItems={mergedDialogSlots?.menuItems}
            extensions={actionExtensions}
            onOpenChange={setContextMenuOpen}
          >
            {effectiveView === 'board' ? (
              <Board
                userID={userID}
                columns={columns}
                tasks={tasks}
                today={today}
                timeFormat={timeFormat}
                activeID={activeID}
                selection={selection}
                addingColumnID={effectiveAddingColumnID}
                quickAddSeed={quickAddSeed}
                quickAddInputRef={quickAddInputRef}
                pendingToggle={toggleDone.isPending || dismissDeletedBlocker.isPending || keepAfterEventDeleted.isPending}
                onOpen={openTask}
                onToggleAdd={(colID) => {
                  setQuickAddSeed('');
                  setAddingColumnID((cur) => (cur === colID ? null : colID));
                }}
                onCloseAdd={() => {
                  setQuickAddSeed('');
                  setAddingColumnID(null);
                }}
                onSubmitAdd={handleQuickAdd}
                onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
                onDropMoveTask={handleDropMoveTask}
                onMakeSubtask={handleMakeSubtask}
                onPromoteSubtask={handlePromoteSubtask}
                onCreateColumn={handleCreateColumn}
                onRenameColumn={handleRenameColumn}
                onReorderColumn={handleReorderColumn}
                onDragReorderColumn={handleDragReorderColumn}
                onRequestDeleteColumn={(column, cardCount) => setDeletingColumn({ column, cardCount })}
                onDismissDeletedBlocker={handleDismissDeletedBlocker}
                onKeepAfterEventDeleted={handleKeepAfterEventDeleted}
                onDeleteTask={handleDeleteTask}
                cardSlots={extensions?.cardSlots}
                columnMenuExtra={mergedColumnMenuExtra}
              />
            ) : effectiveView === 'list' ? (
              <ListView
                columns={columns}
                groups={listGroups}
                prefs={listPrefs}
                onChangePrefs={handleChangeListPrefs}
                today={today}
                timeFormat={timeFormat}
                isPhone={isPhone}
                doneOpen={listDoneOpen}
                onToggleDoneOpen={() => setListDoneOpen((open) => !open)}
                activeID={activeID}
                selection={selection}
                pendingToggle={toggleDone.isPending || dismissDeletedBlocker.isPending || keepAfterEventDeleted.isPending}
                onOpen={openTask}
                onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
                onDismissDeletedBlocker={handleDismissDeletedBlocker}
                onKeepAfterEventDeleted={handleKeepAfterEventDeleted}
                onDeleteTask={handleDeleteTask}
                onDropMove={handleDropMoveTask}
              />
            ) : effectiveView === 'today' ? (
              <TodayView
                tasks={tasks}
                today={today}
                timeFormat={timeFormat}
                isPhone={isPhone}
                loading={tasksLoading}
                activeID={activeID}
                selection={selection}
                pendingToggle={toggleDone.isPending || dismissDeletedBlocker.isPending || keepAfterEventDeleted.isPending}
                onOpen={openTask}
                onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
                onDismissDeletedBlocker={handleDismissDeletedBlocker}
                onKeepAfterEventDeleted={handleKeepAfterEventDeleted}
                onDeleteTask={handleDeleteTask}
              />
            ) : (
              <UpcomingView
                tasks={tasks}
                today={today}
                timeFormat={timeFormat}
                isPhone={isPhone}
                loading={tasksLoading}
                activeID={activeID}
                selection={selection}
                pendingToggle={toggleDone.isPending || dismissDeletedBlocker.isPending || keepAfterEventDeleted.isPending}
                pendingShowNow={showTaskNow.isPending}
                onOpen={openTask}
                onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
                onShowNow={handleShowTaskNow}
                onDismissDeletedBlocker={handleDismissDeletedBlocker}
                onKeepAfterEventDeleted={handleKeepAfterEventDeleted}
                onDeleteTask={handleDeleteTask}
              />
            )}
          </TasksContextMenu>
        ) : effectiveView === 'archive' ? (
          <ArchiveView
            tasks={archiveTasks}
            today={today}
            timezone={timezone}
            loading={archiveQuery.isLoading}
            error={archiveQuery.error}
            hasNextPage={Boolean(archiveQuery.hasNextPage)}
            fetchingNextPage={archiveQuery.isFetchingNextPage}
            pendingUnarchive={unarchiveTask.isPending}
            onRetry={() => void archiveQuery.refetch()}
            onLoadMore={() => void archiveQuery.fetchNextPage()}
            onOpen={openTask}
            onUnarchive={(task) => void handleUnarchiveTask(task)}
          />
        ) : (
          <TrashView
            tasks={trashTasks}
            today={today}
            timezone={timezone}
            loading={trashQuery.isLoading}
            error={trashQuery.error}
            hasNextPage={Boolean(trashQuery.hasNextPage)}
            fetchingNextPage={trashQuery.isFetchingNextPage}
            pendingRestore={restoreTask.isPending}
            pendingPermanentDelete={permanentDeleteTask.isPending}
            pendingEmptyTrash={emptyTaskTrash.isPending}
            onRetry={() => void trashQuery.refetch()}
            onLoadMore={() => void trashQuery.fetchNextPage()}
            onRestore={handleRestoreTask}
            onPermanentDelete={handlePermanentDeleteTask}
            onEmptyTrash={handleEmptyTrash}
          />
        )}
      </div>
      <TaskDialogHost
        userID={userID}
        taskRef={routeTaskRef ?? null}
        draftColumnID={effectiveDraftColumnID}
        view={effectiveView}
        listDoneOpen={listDoneOpen}
        today={today}
        columns={columns}
        contextTasks={
          effectiveView === 'archive'
            ? orderedArchiveTasks
            : effectiveView === 'trash'
              ? trashTasks
              : tasks
        }
        pendingToggle={toggleDone.isPending}
        paused={Boolean(snoozeDialog) || Boolean(tagDialog) || Boolean(nestDialogTask) || Boolean(waitingDialogTask)}
        onNavigateTask={openTask}
        onClose={closeDialog}
        onToggleDone={(task, nextDone) => handleToggleDone(task, nextDone)}
        slots={mergedDialogSlots}
        actionExtensions={actionExtensions}
      />
      <Outlet />
      {waitingDialogTask && (
        <WaitingOnDialog
          userID={userID}
          task={waitingDialogTask}
          close={() => setWaitingDialogTask(null)}
        />
      )}
      {nestDialogTask && (
        <MakeSubtaskDialog
          task={nestDialogTask}
          tasks={tasks}
          columns={columns}
          pending={moveTask.isPending}
          onPick={(parent) => {
            handleMakeSubtask(nestDialogTask, parent);
            setNestDialogTask(null);
          }}
          close={() => setNestDialogTask(null)}
        />
      )}
      {tagDialog && (
        <TaskTagActionDialog
          userID={userID}
          targets={tagDialog.targets}
          pending={bulkTasks.isPending}
          onApply={(addTags, removeTags) => handleApplyTags(tagDialog.targets, addTags, removeTags)}
          onClose={() => setTagDialog(null)}
        />
      )}
      {snoozeDialog && (
        <TaskSnoozeDialog
          task={snoozeDialog.task}
          initialMode={snoozeDialog.mode}
          today={today}
          timezone={timezone}
          weekStart={weekStart}
          timeFormat={timeFormat}
          pending={snoozeTask.isPending}
          onSnooze={(dueDate, dueTime) => handleSnoozeTask(snoozeDialog.task, dueDate, dueTime)}
          onClose={() => setSnoozeDialog(null)}
        />
      )}
      {deletingColumn && (
        <DeleteColumnDialog
          column={deletingColumn.column}
          cardCount={deletingColumn.cardCount}
          columns={columns}
          defaultTargetID={inboxColumn?.id ?? ''}
          pending={deleteColumn.isPending}
          onConfirm={(targetID) => handleDeleteColumn(deletingColumn.column, targetID)}
          close={() => setDeletingColumn(null)}
        />
      )}
    </PillarLayout>
  );
}

function TasksBulkBar({
  columns,
  today,
  selectedTasks,
  busy,
  onMove,
  onSetPriority,
  onSetDueDate,
  onClear,
  actionExtensions,
}: {
  columns: readonly TaskColumn[];
  today: string;
  selectedTasks: readonly Task[];
  busy: boolean;
  onMove: (column: TaskColumn) => void;
  onSetPriority: (priority: Task['priority']) => void;
  onSetDueDate: (dueDate: string) => void;
  onClear: () => void;
  actionExtensions?: TaskActionExtensions;
}) {
  const [dueInput, setDueInput] = useState(today);
  const count = selectedTasks.length;
  const overLimit = count > 100;
  const disabled = busy || overLimit || count === 0;
  const canMove = !disabled && selectedTasks.every((t) => !t.parent_id) && columns.length > 0;

  return (
    <PillarSelectionBar count={count} onClear={onClear} testID="tasks-bulk-bar">
      <div className="tasks-bulk-actions" role="toolbar" aria-label="Bulk task actions">
        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Move selected tasks to column"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={!canMove}
              data-testid="tasks-bulk-move"
            >
              <ArrowRightLeft size={14} aria-hidden="true" />
              <span>Move</span>
            </MenuTrigger>
          }
        >
          {columns.map((col) => (
            <MenuItem
              key={col.id}
              className="menu-item"
              onClick={() => onMove(col)}
            >
              {col.name}
            </MenuItem>
          ))}
        </Menu>

        {actionExtensions?.onAddTag && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-tag"
            onClick={() => actionExtensions.onAddTag?.(selectedTasks)}
          >
            <Tag size={14} aria-hidden="true" />
            <span>Tag</span>
          </button>
        )}

        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Set priority for selected tasks"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-priority"
            >
              <Flag size={14} aria-hidden="true" />
              <span>Priority</span>
            </MenuTrigger>
          }
        >
          {TASK_PRIORITY_OPTIONS.map((opt) => (
            <MenuItem
              key={opt.value}
              className="menu-item"
              onClick={() => onSetPriority(opt.value)}
            >
              {opt.label}
            </MenuItem>
          ))}
        </Menu>

        <Popover
          label="Set due date for selected tasks"
          testID="tasks-bulk-due-popover"
          className="tasks-due-popover"
          trigger={
            <button
              type="button"
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-due"
            >
              <Calendar size={14} aria-hidden="true" />
              <span>Due date</span>
            </button>
          }
        >
          {(close) => (
            <div className="tasks-due-popover-body">
              <div className="tasks-due-presets">
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(today);
                    close();
                  }}
                >
                  Today
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(addDaysISO(today, 1));
                    close();
                  }}
                >
                  Tomorrow
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(nextMondayISO(today));
                    close();
                  }}
                >
                  Next week
                </button>
              </div>
              <form
                className="tasks-due-custom"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!dueInput) return;
                  onSetDueDate(dueInput);
                  close();
                }}
              >
                <input
                  type="date"
                  aria-label="Choose due date"
                  data-testid="tasks-bulk-due-input"
                  value={dueInput}
                  onChange={(event) => setDueInput(event.target.value)}
                />
                <button
                  type="submit"
                  className="primary-button"
                  data-testid="tasks-bulk-due-apply"
                  disabled={!dueInput}
                >
                  Apply
                </button>
              </form>
              <button
                type="button"
                className="menu-item tasks-due-clear"
                data-testid="tasks-bulk-due-clear"
                onClick={() => {
                  onSetDueDate('');
                  close();
                }}
              >
                Clear due date
              </button>
            </div>
          )}
        </Popover>

        {actionExtensions?.renderBulkBarExtra?.({
          selectedTasks,
          busy,
          clearSelection: onClear,
        })}

        {actionExtensions?.onArchive && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-archive"
            onClick={() => void actionExtensions.onArchive?.(selectedTasks)}
          >
            <Archive size={14} aria-hidden="true" />
            <span>Archive</span>
          </button>
        )}

        {actionExtensions?.onDelete && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            data-tone="danger"
            disabled={disabled}
            data-testid="tasks-bulk-delete"
            onClick={() => void actionExtensions.onDelete?.(selectedTasks)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Delete</span>
          </button>
        )}

        {overLimit && (
          <span className="tasks-bulk-limit" role="status">
            Select up to 100 tasks
          </span>
        )}
      </div>
    </PillarSelectionBar>
  );
}

function SideLink({
  icon: Icon,
  label,
  count,
  active,
  testID,
  onClick,
}: {
  icon: typeof Sun;
  label: string;
  count?: number;
  active: boolean;
  testID?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tasks-side-link"
      aria-current={active ? 'page' : undefined}
      data-testid={testID}
      onClick={onClick}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
      {count !== undefined && count > 0 && (
        <span className="tasks-side-count" data-testid={testID ? `${testID}-count` : undefined}>
          {count}
        </span>
      )}
    </button>
  );
}

interface TaskTagBranch extends TaskTagCount {
  children: TaskTagBranch[];
}

function buildTaskTagTree(tags: readonly TaskTagCount[]): TaskTagBranch[] {
  const branches = new Map<string, TaskTagBranch>();
  const roots: TaskTagBranch[] = [];
  for (const tag of tags) {
    const branch: TaskTagBranch = { ...tag, children: [] };
    branches.set(tag.path, branch);
    const parentIdx = tag.path.lastIndexOf('/');
    const parent = parentIdx > 0 ? branches.get(tag.path.slice(0, parentIdx)) : undefined;
    (parent?.children ?? roots).push(branch);
  }
  return roots;
}

function TasksSidebarTagBranches({
  items,
  selectedSet,
  depth,
  onToggleTag,
}: {
  items: readonly TaskTagBranch[];
  selectedSet: ReadonlySet<string>;
  depth: number;
  onToggleTag: (path: string, multi: boolean) => void;
}) {
  return (
    <ul className="tasks-tag-tree" data-depth={depth}>
      {items.map((tag) => {
        const active = selectedSet.has(tag.path);
        return (
          <li key={tag.path}>
            <button
              type="button"
              className="tasks-side-link tasks-side-tag"
              data-nested={depth > 0 ? 'true' : undefined}
              data-testid={`tasks-side-tag-${tag.path}`}
              aria-pressed={active}
              onClick={(event) => onToggleTag(tag.path, event.metaKey || event.ctrlKey)}
            >
              <bdi>#{tag.path}</bdi>
              <span className="tasks-side-count">{tag.count}</span>
            </button>
            {tag.children.length > 0 && (
              <TasksSidebarTagBranches
                items={tag.children}
                selectedSet={selectedSet}
                depth={depth + 1}
                onToggleTag={onToggleTag}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TasksSidebarTags({
  tags,
  selectedTags,
  onToggleTag,
}: {
  tags: readonly TaskTagCount[];
  selectedTags: readonly string[];
  onToggleTag: (path: string, multi: boolean) => void;
}) {
  const tree = useMemo(() => buildTaskTagTree(tags), [tags]);
  const selectedSet = useMemo(() => new Set(selectedTags), [selectedTags]);
  if (tree.length === 0) {
    return <p className="tasks-sidebar-empty">No tags yet</p>;
  }
  return (
    <div data-testid="tasks-sidebar-tags">
      <TasksSidebarTagBranches
        items={tree}
        selectedSet={selectedSet}
        depth={0}
        onToggleTag={onToggleTag}
      />
    </div>
  );
}

interface ColumnDropState {
  columnID: string;
  edge: 'left' | 'right';
}

function Board({
  userID,
  columns,
  tasks,
  today,
  timeFormat,
  activeID,
  selection,
  addingColumnID,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  onOpen,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onToggleDone,
  onDropMoveTask,
  onMakeSubtask,
  onPromoteSubtask,
  onCreateColumn,
  onRenameColumn,
  onReorderColumn,
  onDragReorderColumn,
  onRequestDeleteColumn,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  cardSlots,
  columnMenuExtra,
}: {
  userID: string;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  today: string;
  timeFormat: TimeFormat;
  activeID: string | null;
  selection: SelectionController<Task>;
  addingColumnID: string | null;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  onOpen: (task: Task) => void;
  onToggleAdd: (columnID: string) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, payload: QuickAddSubmitPayload) => Promise<boolean>;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
  ) => void;
  onMakeSubtask: (source: Task, targetParent: Task) => void;
  onPromoteSubtask: (
    subtask: Task,
    destColumn?: TaskColumn,
    neighbor?: { before_id?: string; after_id?: string },
  ) => void;
  onCreateColumn: (name: string) => Promise<boolean>;
  onRenameColumn: (column: TaskColumn, name: string) => Promise<boolean>;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onDragReorderColumn: (column: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
}) {
  const [renamingColumnID, setRenamingColumnID] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameSettledRef = useRef(false);
  const renamingColumnRef = useRef<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const [addingColumn, setAddingColumn] = useState(false);
  const [newColumnName, setNewColumnName] = useState('');
  const [creatingColumn, setCreatingColumn] = useState(false);

  // Drag state
  const [draggingCardID, setDraggingCardID] = useState<string | null>(null);
  const [draggingSubtaskID, setDraggingSubtaskID] = useState<string | null>(null);
  const [draggingColumnID, setDraggingColumnID] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropSpot | null>(null);
  const [armedID, setArmedID] = useState<string | null>(null);
  const [colDrop, setColDrop] = useState<ColumnDropState | null>(null);

  const dropRef = useRef<DropSpot | null>(null);
  const armedRef = useRef<string | null>(null);
  const middleRef = useRef<string | null>(null);
  const nestTimerRef = useRef<number | undefined>(undefined);
  const colDropRef = useRef<ColumnDropState | null>(null);

  const tasksByColumn = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const col of columns) map.set(col.id, []);
    for (const task of tasks) {
      if (task.parent_id) continue;
      const bucket = map.get(task.column_id);
      if (bucket) bucket.push(task);
    }
    return map;
  }, [columns, tasks]);

  const taskByID = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) {
      map.set(t.id, t);
      for (const sub of t.subtasks ?? []) {
        map.set(sub.id, sub);
      }
    }
    return map;
  }, [tasks]);

  const latestRef = useRef({
    columns,
    tasksByColumn,
    taskByID,
    onDropMoveTask,
    onMakeSubtask,
    onPromoteSubtask,
    onDragReorderColumn,
  });
  latestRef.current = {
    columns,
    tasksByColumn,
    taskByID,
    onDropMoveTask,
    onMakeSubtask,
    onPromoteSubtask,
    onDragReorderColumn,
  };

  const setDropSynced = useCallback((next: DropSpot | null) => {
    if (sameDrop(dropRef.current, next)) return;
    dropRef.current = next;
    setDrop(next);
  }, []);

  const setColDropSynced = useCallback((next: ColumnDropState | null) => {
    if (colDropRef.current?.columnID === next?.columnID && colDropRef.current?.edge === next?.edge) {
      return;
    }
    colDropRef.current = next;
    setColDrop(next);
  }, []);

  const disarmNest = useCallback(() => {
    if (nestTimerRef.current !== undefined) {
      window.clearTimeout(nestTimerRef.current);
      nestTimerRef.current = undefined;
    }
    middleRef.current = null;
    if (armedRef.current !== null) {
      armedRef.current = null;
      setArmedID(null);
    }
  }, []);

  const armCandidate = useCallback(
    (targetID: string) => {
      if (armedRef.current === targetID || middleRef.current === targetID) return;
      disarmNest();
      middleRef.current = targetID;
      nestTimerRef.current = window.setTimeout(() => {
        nestTimerRef.current = undefined;
        armedRef.current = targetID;
        setArmedID(targetID);
        dropRef.current = null;
        setDrop(null);
      }, NEST_HOLD_MS);
    },
    [disarmNest],
  );

  const resetDrag = useCallback(() => {
    disarmNest();
    dropRef.current = null;
    setDrop(null);
    colDropRef.current = null;
    setColDrop(null);
    setDraggingCardID(null);
    setDraggingSubtaskID(null);
    setDraggingColumnID(null);
  }, [disarmNest]);

  useEffect(() => () => {
    if (nestTimerRef.current !== undefined) {
      window.clearTimeout(nestTimerRef.current);
    }
  }, []);

  useEffect(() => {
    return monitorForElements({
      canMonitor: ({ source }) =>
        (isTaskCardDrag(source.data) && source.data.surface === 'board') ||
        isTaskSubtaskDrag(source.data) ||
        isTaskColumnDrag(source.data),
      onDragStart: ({ source }) => {
        if (isTaskCardDrag(source.data)) {
          setDraggingCardID(source.data.taskID);
        } else if (isTaskSubtaskDrag(source.data)) {
          setDraggingSubtaskID(source.data.taskID);
        } else if (isTaskColumnDrag(source.data)) {
          setDraggingColumnID(source.data.columnID);
        }
      },
      onDropTargetChange: ({ location }) => {
        if (location.current.dropTargets.length === 0) {
          disarmNest();
          setDropSynced(null);
          setColDropSynced(null);
        }
      },
      onDrop: ({ source, location }) => {
        const currentDrop = dropRef.current;
        const currentArmed = armedRef.current;
        const currentColDrop = colDropRef.current;
        resetDrag();

        if (location.current.dropTargets.length === 0) return;

        const {
          columns: curCols,
          tasksByColumn: curByCol,
          taskByID: curByID,
          onDropMoveTask: moveCard,
          onMakeSubtask: nestCard,
          onPromoteSubtask: promoteSub,
          onDragReorderColumn: reorderCol,
        } = latestRef.current;

        if (isTaskColumnDrag(source.data)) {
          let resolvedColDrop = currentColDrop;
          if (!resolvedColDrop) {
            const colTarget = location.current.dropTargets.find(
              (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
            );
            const edge = colTarget ? extractClosestEdge(colTarget.data) : null;
            if (colTarget && (edge === 'left' || edge === 'right')) {
              resolvedColDrop = { columnID: colTarget.data.columnID as string, edge };
            }
          }
          if (!resolvedColDrop) return;
          const sourceCol = curCols.find((c) => c.id === source.data.columnID);
          if (!sourceCol) return;
          const neighbor = resolveColumnReorder(
            curCols,
            source.data.columnID,
            resolvedColDrop.columnID,
            resolvedColDrop.edge,
          );
          if (neighbor) reorderCol(sourceCol, neighbor);
          return;
        }

        if (isTaskCardDrag(source.data)) {
          const dragged = curByID.get(source.data.taskID);
          if (!dragged) return;
          if (currentArmed) {
            const targetParent = curByID.get(currentArmed);
            if (targetParent && canNestTask(source.data, targetParent)) {
              nestCard(dragged, targetParent);
            }
            return;
          }
          let resolvedDrop = currentDrop;
          const colTarget = location.current.dropTargets.find(
            (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
          );
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const targetColID = colTarget.data.columnID as string;
            const before = dropPoint(
              colTarget.element,
              location.current.input.clientY,
              dragged.id,
              '.task-card',
            );
            resolvedDrop = { group: targetColID, before };
          }
          if (!resolvedDrop) return;
          const destCol = curCols.find((c) => c.id === resolvedDrop.group);
          if (!destCol) return;
          const destCards = curByCol.get(destCol.id) ?? [];
          if (isNoOpDrop(destCards, resolvedDrop, destCol.id, dragged.id)) return;
          const neighbor = resolveMoveNeighbor(destCards, resolvedDrop.before, dragged.id);
          moveCard(dragged, destCol, neighbor);
          return;
        }

        if (isTaskSubtaskDrag(source.data)) {
          const subtask = curByID.get(source.data.taskID);
          if (!subtask) return;
          const colTarget = location.current.dropTargets.find(
            (t) => t.data.kind === 'tasks-column' && typeof t.data.columnID === 'string',
          );
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const parentCardEl = colTarget.element.querySelector<HTMLElement>(
              `.task-card[data-task-id="${CSS.escape(source.data.parentID)}"]`,
            );
            if (
              parentCardEl &&
              isPointerInsideRect(
                location.current.input.clientX,
                location.current.input.clientY,
                parentCardEl.getBoundingClientRect(),
              )
            ) {
              // Dropping a Subtask back inside its own parent Card is a no-op (Story 25).
              return;
            }
          }
          let resolvedDrop = currentDrop;
          if (colTarget && colTarget.element instanceof HTMLElement) {
            const targetColID = colTarget.data.columnID as string;
            const before = dropPoint(
              colTarget.element,
              location.current.input.clientY,
              subtask.id,
              '.task-card',
            );
            resolvedDrop = { group: targetColID, before };
          }
          if (!resolvedDrop) return;
          const destCol = curCols.find((c) => c.id === resolvedDrop.group);
          if (!destCol) return;
          const destCards = curByCol.get(destCol.id) ?? [];
          const neighbor = resolveMoveNeighbor(destCards, resolvedDrop.before, subtask.id);
          promoteSub(subtask, destCol, neighbor);
        }
      },
    });
  }, [disarmNest, resetDrag, setColDropSynced, setDropSynced]);

  const firstID = useMemo(() => {
    for (const col of columns) {
      const first = tasksByColumn.get(col.id)?.[0];
      if (first) return first.id;
    }
    return null;
  }, [columns, tasksByColumn]);

  const anySelected = activeID !== null && tasks.some((t) => t.id === activeID);

  const startRename = (column: TaskColumn) => {
    renameSettledRef.current = false;
    renamingColumnRef.current = column.id;
    setRenamingColumnID(column.id);
    setRenameValue(column.name);
  };

  const cancelRename = () => {
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    setRenamingColumnID(null);
    setRenameValue('');
  };

  const commitRename = async (column: TaskColumn) => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    const next = renameValue.trim();
    setRenamingColumnID(null);
    setRenameValue('');
    if (!next || next === column.name) return;
    await onRenameColumn(column, next);
  };

  const activeDraggingItemID = draggingCardID ?? draggingSubtaskID;

  return (
    <div className="tasks-board" data-testid="tasks-board">
      {columns.map((column, index) => {
        const cards = tasksByColumn.get(column.id) ?? [];
        const { lines, end } = dropLines(cards, drop, column.id, activeDraggingItemID);
        return (
          <BoardColumn
            key={column.id}
            userID={userID}
            column={column}
            columns={columns}
            index={index}
            cards={cards}
            taskByID={taskByID}
            today={today}
            timeFormat={timeFormat}
            activeID={activeID}
            anySelected={anySelected}
            firstID={firstID}
            selection={selection}
            renaming={renamingColumnID === column.id}
            renameValue={renameValue}
            renamingColumnRef={renamingColumnRef}
            renameInputRef={renameInputRef}
            adding={addingColumnID === column.id}
            quickAddSeed={quickAddSeed}
            quickAddInputRef={quickAddInputRef}
            pendingToggle={pendingToggle}
            draggingCardID={draggingCardID}
            draggingSubtaskID={draggingSubtaskID}
            draggingColumn={draggingColumnID === column.id}
            armedID={armedID}
            armedRef={armedRef}
            dropLinesMap={lines}
            dropEnd={end}
            colDropEdge={colDrop?.columnID === column.id ? colDrop.edge : null}
            onUpdateDrop={setDropSynced}
            onArmCandidate={armCandidate}
            onDisarmNest={disarmNest}
            onUpdateColDrop={setColDropSynced}
            onStartRename={startRename}
            onChangeRename={setRenameValue}
            onCommitRename={commitRename}
            onCancelRename={cancelRename}
            onToggleAdd={onToggleAdd}
            onCloseAdd={onCloseAdd}
            onSubmitAdd={onSubmitAdd}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onReorderColumn={onReorderColumn}
            onRequestDeleteColumn={onRequestDeleteColumn}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
            cardSlots={cardSlots}
            columnMenuExtra={columnMenuExtra}
          />
        );
      })}
      {addingColumn ? (
        <form
          className="tasks-new-column"
          data-testid="tasks-add-column-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (creatingColumn || !newColumnName.trim()) return;
            setCreatingColumn(true);
            try {
              const ok = await onCreateColumn(newColumnName);
              if (ok) {
                setNewColumnName('');
                setAddingColumn(false);
              }
            } finally {
              setCreatingColumn(false);
            }
          }}
        >
          <input
            type="text"
            autoFocus
            maxLength={120}
            disabled={creatingColumn}
            placeholder="Column name…"
            aria-label="New column name"
            data-testid="tasks-add-column-input"
            value={newColumnName}
            onChange={(event) => setNewColumnName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setNewColumnName('');
                setAddingColumn(false);
              }
            }}
          />
          <div className="tasks-new-column-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={creatingColumn || !newColumnName.trim()}
            >
              Add
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={creatingColumn}
              onClick={() => {
                setNewColumnName('');
                setAddingColumn(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="tasks-add-column"
          data-testid="tasks-add-column"
          onClick={() => setAddingColumn(true)}
        >
          <Plus size={14} aria-hidden="true" /> Column
        </button>
      )}
    </div>
  );
}

function BoardColumn({
  userID,
  column,
  columns,
  index,
  cards,
  taskByID,
  today,
  timeFormat,
  activeID,
  anySelected,
  firstID,
  selection,
  renaming,
  renameValue,
  renamingColumnRef,
  renameInputRef,
  adding,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  draggingCardID,
  draggingSubtaskID,
  draggingColumn,
  armedID,
  armedRef,
  dropLinesMap,
  dropEnd,
  colDropEdge,
  onUpdateDrop,
  onArmCandidate,
  onDisarmNest,
  onUpdateColDrop,
  onStartRename,
  onChangeRename,
  onCommitRename,
  onCancelRename,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onOpen,
  onToggleDone,
  onReorderColumn,
  onRequestDeleteColumn,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  cardSlots,
  columnMenuExtra,
}: {
  userID: string;
  column: TaskColumn;
  columns: readonly TaskColumn[];
  index: number;
  cards: readonly Task[];
  taskByID: ReadonlyMap<string, Task>;
  today: string;
  timeFormat: TimeFormat;
  activeID: string | null;
  anySelected: boolean;
  firstID: string | null;
  selection: SelectionController<Task>;
  renaming: boolean;
  renameValue: string;
  renamingColumnRef: React.RefObject<string | null>;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  adding: boolean;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  draggingCardID: string | null;
  draggingSubtaskID: string | null;
  draggingColumn: boolean;
  armedID: string | null;
  armedRef: React.RefObject<string | null>;
  dropLinesMap: ReadonlyMap<string, 'before' | 'after'>;
  dropEnd: boolean;
  colDropEdge: 'left' | 'right' | null;
  onUpdateDrop: (next: DropSpot | null) => void;
  onArmCandidate: (targetID: string) => void;
  onDisarmNest: () => void;
  onUpdateColDrop: (next: ColumnDropState | null) => void;
  onStartRename: (column: TaskColumn) => void;
  onChangeRename: (val: string) => void;
  onCommitRename: (column: TaskColumn) => Promise<void>;
  onCancelRename: () => void;
  onToggleAdd: (columnID: string) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, payload: QuickAddSubmitPayload) => Promise<boolean>;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
}) {
  const columnRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const cardsRef = useRef<HTMLDivElement | null>(null);
  const slug = columnSlug(column);

  const latestRef = useRef({
    column,
    columns,
    taskByID,
    renaming,
    onUpdateDrop,
    onArmCandidate,
    onDisarmNest,
    onUpdateColDrop,
  });
  latestRef.current = {
    column,
    columns,
    taskByID,
    renaming,
    onUpdateDrop,
    onArmCandidate,
    onDisarmNest,
    onUpdateColDrop,
  };

  useEffect(() => {
    const colEl = columnRef.current;
    const headerEl = headerRef.current;
    if (!colEl || !headerEl || renaming) return;
    return draggable({
      element: colEl,
      dragHandle: headerEl,
      canDrag: () => !latestRef.current.renaming,
      getInitialData: (): TaskColumnDragData => ({
        kind: 'task-column',
        columnID: latestRef.current.column.id,
        columnName: latestRef.current.column.name,
      }),
    });
  }, [renaming]);

  useEffect(() => {
    const colEl = columnRef.current;
    const cardsEl = cardsRef.current;
    if (!colEl || !cardsEl) return;

    const handlePointerMove = (
      sourceData: Record<string | symbol, unknown>,
      selfData: Record<string | symbol, unknown>,
      clientX: number,
      clientY: number,
    ) => {
      const {
        column: curCol,
        columns: curCols,
        taskByID: curByID,
        onUpdateDrop: setNextDrop,
        onArmCandidate: arm,
        onDisarmNest: disarm,
        onUpdateColDrop: setNextColDrop,
      } = latestRef.current;

      if (isTaskColumnDrag(sourceData)) {
        const edge = extractClosestEdge(selfData);
        if (edge === 'left' || edge === 'right') {
          const valid = resolveColumnReorder(curCols, sourceData.columnID, curCol.id, edge);
          setNextColDrop(valid ? { columnID: curCol.id, edge } : null);
        } else {
          setNextColDrop(null);
        }
        return;
      }

      if (isTaskCardDrag(sourceData) && sourceData.surface === 'board') {
        const over = findCardAtPointerY(colEl, clientY, sourceData.taskID);
        if (over) {
          const targetTask = curByID.get(over.id);
          if (targetTask && canNestTask(sourceData, targetTask)) {
            if (armedRef.current === over.id) {
              setNextDrop(null);
              return;
            }
            if (isInNestZone(clientY, over.rect)) {
              arm(over.id);
              const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
              setNextDrop({ group: curCol.id, before });
              return;
            }
          }
        }
        disarm();
        const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
        setNextDrop({ group: curCol.id, before });
        return;
      }

      if (isTaskSubtaskDrag(sourceData)) {
        disarm();
        const parentCardEl = colEl.querySelector<HTMLElement>(
          `.task-card[data-task-id="${CSS.escape(sourceData.parentID)}"]`,
        );
        if (parentCardEl && isPointerInsideRect(clientX, clientY, parentCardEl.getBoundingClientRect())) {
          setNextDrop(null);
          return;
        }
        const before = dropPoint(colEl, clientY, sourceData.taskID, '.task-card');
        setNextDrop({ group: curCol.id, before });
      }
    };

    return combine(
      dropTargetForElements({
        element: colEl,
        canDrop: ({ source }) =>
          (isTaskCardDrag(source.data) && source.data.surface === 'board') ||
          isTaskSubtaskDrag(source.data) ||
          isTaskColumnDrag(source.data),
        getData: ({ input, element, source }) => {
          const base = { kind: 'tasks-column', columnID: latestRef.current.column.id };
          if (isTaskColumnDrag(source.data)) {
            return attachClosestEdge(base, {
              input,
              element,
              allowedEdges: ['left', 'right'],
            });
          }
          return base;
        },
        onDragStart: ({ source, self, location }) => {
          handlePointerMove(source.data, self.data, location.current.input.clientX, location.current.input.clientY);
        },
        onDragEnter: ({ source, self, location }) => {
          handlePointerMove(source.data, self.data, location.current.input.clientX, location.current.input.clientY);
        },
        onDrag: ({ source, self, location }) => {
          handlePointerMove(source.data, self.data, location.current.input.clientX, location.current.input.clientY);
        },
      }),
      autoScrollForElements({
        element: cardsEl,
        canScroll: ({ source }) => isTaskItemDrag(source.data),
      }),
    );
  }, [armedRef]);

  return (
    <section
      ref={columnRef}
      className="tasks-column"
      aria-label={column.name}
      data-column-id={column.id}
      data-column-role={column.role || undefined}
      data-testid={`tasks-column-${slug}`}
      data-column-dragging={draggingColumn ? 'true' : undefined}
      data-col-drop-edge={colDropEdge ?? undefined}
    >
      <header ref={headerRef} className="tasks-column-header" data-testid={`tasks-column-header-${slug}`}>
        {renaming ? (
          <input
            ref={renameInputRef}
            type="text"
            className="tasks-column-rename"
            data-testid="tasks-column-rename-input"
            aria-label={`Rename ${column.name}`}
            maxLength={120}
            autoFocus
            value={renameValue}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => onChangeRename(event.target.value)}
            onBlur={() => {
              void onCommitRename(column);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void onCommitRename(column);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onCancelRename();
              }
            }}
          />
        ) : (
          <h2
            title="Double-click to rename, drag to reorder"
            onDoubleClick={() => onStartRename(column)}
          >
            {column.name}
          </h2>
        )}
        <span className="tasks-column-count" data-testid="tasks-column-count">
          {cards.length}
        </span>
        <button
          type="button"
          className="tasks-column-add"
          aria-label={`Add a task to ${column.name}`}
          onClick={() => onToggleAdd(column.id)}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
        <Menu
          side="bottom"
          align="end"
          sideOffset={4}
          label={`Actions for ${column.name}`}
          finalFocus={() =>
            renamingColumnRef.current === column.id
              ? (renameInputRef.current ?? false)
              : true
          }
          trigger={
            <MenuTrigger
              className="tasks-column-menu-trigger"
              aria-label={`Column actions for ${column.name}`}
              data-testid={`tasks-column-menu-${slug}`}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </MenuTrigger>
          }
        >
          <MenuItem className="menu-item" onClick={() => onStartRename(column)}>
            Rename
          </MenuItem>
          <MenuItem
            className="menu-item"
            disabled={index === 0}
            onClick={() => onReorderColumn(column, 'left')}
          >
            Move left
          </MenuItem>
          <MenuItem
            className="menu-item"
            disabled={index === columns.length - 1}
            onClick={() => onReorderColumn(column, 'right')}
          >
            Move right
          </MenuItem>
          {columnMenuExtra?.(column)}
          {!column.role && (
            <>
              <MenuSeparator className="menu-separator" />
              <MenuItem
                className="menu-item tasks-menu-danger"
                onClick={() => onRequestDeleteColumn(column, cards.length)}
              >
                Delete column…
              </MenuItem>
            </>
          )}
        </Menu>
      </header>
      {adding && (
        <TaskQuickAdd
          userID={userID}
          today={today}
          timeFormat={timeFormat}
          placeholder={`Add a task to ${column.name}…`}
          ariaLabel={`New task in ${column.name}`}
          initialValue={quickAddSeed}
          inputRef={quickAddInputRef}
          onClose={onCloseAdd}
          onSubmit={(payload) => onSubmitAdd(column.id, payload)}
        />
      )}
      <div
        ref={cardsRef}
        className="tasks-column-cards"
        data-drop-end={dropEnd ? 'true' : undefined}
      >
        {cards.map((task) => (
          <Card
            key={task.id}
            task={task}
            today={today}
            timeFormat={timeFormat}
            selected={selection.isSelected(task.id)}
            tabbable={anySelected ? activeID === task.id : task.id === firstID}
            pending={pendingToggle}
            draggableEnabled
            showNestSlot={draggingCardID !== null && draggingCardID !== task.id}
            armed={armedID === task.id}
            dragging={draggingCardID === task.id}
            dropLine={dropLinesMap.get(task.id) ?? null}
            draggingSubtaskID={draggingSubtaskID}
            selectionProps={selection.getItemProps(task)}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
            slots={cardSlots}
          />
        ))}
      </div>
    </section>
  );
}

function MakeSubtaskDialog({
  task,
  tasks,
  columns,
  pending,
  onPick,
  close,
}: {
  task: Task;
  tasks: readonly Task[];
  columns: readonly TaskColumn[];
  pending: boolean;
  onPick: (parent: Task) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxID = useId();
  const optionPrefix = useId();

  const columnNameByID = useMemo(() => {
    const map = new Map<string, string>();
    for (const col of columns) map.set(col.id, col.name);
    return map;
  }, [columns]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderedBoardTasks(tasks, columns).filter((t) => {
      if (t.id === task.id || t.parent_id || t.deleted_at || t.archived_at) return false;
      if (!q) return true;
      const colName = (columnNameByID.get(t.column_id) ?? '').toLowerCase();
      return (
        t.title.toLowerCase().includes(q) ||
        t.ref.toLowerCase().includes(q) ||
        colName.includes(q)
      );
    });
  }, [columnNameByID, columns, query, task.id, tasks]);

  const clampedIdx = candidates.length > 0 ? Math.min(activeIdx, candidates.length - 1) : 0;
  const activeOptionID = candidates[clampedIdx] ? `${optionPrefix}-${candidates[clampedIdx]!.id}` : undefined;
  const subCount = (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at).length;

  return (
    <Dialog
      title={`Make ${task.ref} a subtask of…`}
      testID="tasks-make-subtask-dialog"
      close={() => {
        if (!pending) close();
      }}
      initialFocus={inputRef}
    >
      <div className="tasks-nest-dialog">
        {subCount > 0 && (
          <p className="tasks-nest-note">
            Its {subCount} {subCount === 1 ? 'subtask' : 'subtasks'} will move alongside it under the new parent.
          </p>
        )}
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded={candidates.length > 0}
          aria-controls={listboxID}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionID}
          className="tasks-nest-search"
          placeholder="Search tasks by title or T- number…"
          aria-label="Choose parent task"
          data-testid="tasks-make-subtask-search"
          value={query}
          disabled={pending}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIdx(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIdx((i) => Math.min(i + 1, Math.max(0, candidates.length - 1)));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIdx((i) => Math.max(i - 1, 0));
            } else if (event.key === 'Enter') {
              const chosen = candidates[clampedIdx];
              if (chosen && !pending) {
                event.preventDefault();
                onPick(chosen);
              }
            }
          }}
        />
        {candidates.length === 0 ? (
          <p className="tasks-nest-empty">No matching parent tasks.</p>
        ) : (
          <ul
            id={listboxID}
            className="tasks-nest-list"
            role="listbox"
            aria-label="Parent task candidates"
          >
            {candidates.map((candidate, idx) => (
              <li
                key={candidate.id}
                id={`${optionPrefix}-${candidate.id}`}
                role="option"
                aria-selected={idx === clampedIdx}
                aria-disabled={pending || undefined}
                className="tasks-nest-option"
                data-active={idx === clampedIdx ? 'true' : undefined}
                data-testid={`tasks-make-subtask-option-${candidate.ref}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  if (!pending) onPick(candidate);
                }}
              >
                <span className="tasks-nest-option-ref">{candidate.ref}</span>
                <span className="tasks-nest-option-title">{candidate.title}</span>
                <span className="tasks-nest-option-col">
                  {columnNameByID.get(candidate.column_id) ?? ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

function DeleteColumnDialog({
  column,
  cardCount,
  columns,
  defaultTargetID,
  pending,
  onConfirm,
  close,
}: {
  column: TaskColumn;
  cardCount: number;
  columns: readonly TaskColumn[];
  defaultTargetID: string;
  pending: boolean;
  onConfirm: (transferToColumnID: string) => Promise<void>;
  close: () => void;
}) {
  const destinations = useMemo(
    () => columns.filter((c) => c.id !== column.id),
    [column.id, columns],
  );
  const [transferToID, setTransferToID] = useState(
    destinations.find((c) => c.id === defaultTargetID)?.id ?? destinations[0]?.id ?? '',
  );
  const [error, setError] = useState<string>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const selectID = useId();

  return (
    <Dialog
      title={`Delete “${column.name}”?`}
      testID="tasks-delete-column-dialog"
      close={() => {
        if (!pending) close();
      }}
      initialFocus={cancelRef}
    >
      <form
        className="tasks-delete-column-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || !transferToID) return;
          setError(undefined);
          try {
            await onConfirm(transferToID);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete column.');
          }
        }}
      >
        <p className="tasks-delete-column-copy">
          {cardCount > 0
            ? `Move ${cardCount} ${cardCount === 1 ? 'card' : 'cards'} from “${column.name}” to:`
            : `Choose where any cards belonging to “${column.name}” should move:`}
        </p>
        <div className="tasks-delete-column-field">
          <label htmlFor={selectID}>Destination column</label>
          <select
            id={selectID}
            data-testid="tasks-delete-column-transfer"
            value={transferToID}
            disabled={pending}
            onChange={(event) => setTransferToID(event.target.value)}
          >
            {destinations.map((dest) => (
              <option key={dest.id} value={dest.id}>
                {dest.name}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="confirm-dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="secondary-button"
            disabled={pending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            data-tone="danger"
            disabled={pending || !transferToID}
            aria-busy={pending || undefined}
          >
            Delete column
          </button>
        </div>
      </form>
    </Dialog>
  );
}
