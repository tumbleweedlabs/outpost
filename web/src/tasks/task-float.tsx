/*
 * Workspace-wide floating Task List, Header toggle, phone + quick-add capture,
 * and /tasks/float pop-out window (ADR-0029, Spec #575 Stories 5–6, 8, 54–58, 89).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import {
  ExternalLink,
  Hourglass,
  ListTodo,
  Maximize2,
  Minimize2,
  Minus,
  Repeat,
  SquareKanban,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { create } from 'zustand';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { applyAppearance } from '../appearance/use-appearance';
import { Tip } from '../components/ui/icon-button';
import { showToast, ToastHost } from '../components/ui/toast';
import { useCompose } from '../mail/compose/store';
import { useMediaQuery } from '../notes/use-media-query';
import { useWorkspaceEvents, WorkspaceEventsProvider } from '../realtime/use-workspace-events';
import { savePreferences } from '../settings/save-preferences';
import type { CreateActionSeed } from '../shell/create-actions';
import type { HeaderSlotProps } from '../shell/header-slots';
import { configuredShortcuts, shortcutBinding } from '../shortcuts/registry';
import {
  effectiveShowDate,
  formatDueDate,
  isTaskEffectivelyDone,
  patchTaskRequest,
  restoreTaskRequest,
  taskCountsQuery,
  unarchiveTaskRequest,
  useArchiveTask,
  useBulkTasks,
  useCreateTask,
  useDeleteTask,
  useLocalToday,
  useSnoozeTask,
  useTaskColumns,
  useTasksCalendarPrefs,
  useTasksList,
  useTasksTimezone,
  useToggleTaskDone,
  useUnarchiveTask,
  type Task,
  type TaskActionExtensions,
  type TaskColumn,
  type TasksView,
} from './api';
import { AddToTaskPickerHost, closeAddToExistingTaskPicker } from './add-to-tasks';
import { DueChip, TaskCheck } from './card';
import {
  TaskQuickAdd,
  type QuickAddSubmitPayload,
  type TaskQuickAddPrefill,
} from './quick-add';
import { TaskSnoozeDialog, TaskSnoozeSubmenu } from './snooze-menu';
import { TaskTagActionDialog } from './tag-picker';
import { TaskDialogHost } from './task-dialog';
import './tasks.css';
import './task-float.css';

export type TaskFloatView = 'docked' | 'minimized' | 'expanded';

export type ResolvedFloatSource =
  | { value: 'today'; kind: 'today' }
  | { value: 'upcoming'; kind: 'upcoming' }
  | { value: string; kind: 'column'; columnID: string };

type TaskFloatPreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  'tasks_float_shown' | 'tasks_float_source'
>;

type SerializableQuickAddPrefill = TaskQuickAddPrefill;

function toSerializablePrefill(prefill?: TaskQuickAddPrefill | null): SerializableQuickAddPrefill | undefined {
  if (!prefill) return undefined;
  const serializableChips = prefill.extraChips
    ?.filter((chip) => !chip.render)
    .map((chip) => ({
      id: chip.id,
      label: chip.label,
      ...(chip.ariaLabel ? { ariaLabel: chip.ariaLabel } : {}),
      ...(chip.removable !== undefined ? { removable: chip.removable } : {}),
      ...(chip.options?.length ? { options: chip.options.map((opt) => ({ ...opt })) } : {}),
      ...(chip.defaultOptionValue !== undefined ? { defaultOptionValue: chip.defaultOptionValue } : {}),
      ...(chip.createExtras ? { createExtras: chip.createExtras } : {}),
      ...(chip.omitCreateExtras?.length ? { omitCreateExtras: [...chip.omitCreateExtras] } : {}),
    }));
  return {
    ...(prefill.title !== undefined ? { title: prefill.title } : {}),
    ...(prefill.links?.length ? { links: [...prefill.links] } : {}),
    ...(prefill.waitingOn?.length ? { waitingOn: [...prefill.waitingOn] } : {}),
    ...(prefill.dueDate ? { dueDate: prefill.dueDate } : {}),
    ...(prefill.dueTime ? { dueTime: prefill.dueTime } : {}),
    ...(serializableChips?.length ? { extraChips: serializableChips } : {}),
    ...(prefill.createExtras ? { createExtras: prefill.createExtras } : {}),
  };
}

type FloatChannelMessage =
  | { type: 'popout-opened'; userID: string }
  | { type: 'popout-closed'; userID: string }
  | { type: 'popout-ping'; userID: string }
  | { type: 'popout-pong'; userID: string }
  | { type: 'focus-quick-add'; userID: string; seed?: string; prefill?: SerializableQuickAddPrefill }
  | { type: 'prefs-updated'; userID: string };

const FLOAT_CHANNEL_NAME = 'outpost-tasks-float';
const PHONE_MEDIA_QUERY = '(max-width: 767px)';
const NARROW_COMPOSE_MEDIA_QUERY = '(max-width: 74.99rem)';
const FLASH_DURATION_MS = 5000;

const floatChannel =
  typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(FLOAT_CHANNEL_NAME);

function postFloatMessage(message: FloatChannelMessage) {
  try {
    floatChannel?.postMessage(message);
  } catch {
    // Ignore closed or unavailable BroadcastChannel.
  }
}

export function isTasksPath(pathname: string): boolean {
  return pathname === '/tasks' || pathname.startsWith('/tasks/');
}

export function useInTasks(): boolean {
  return useLocation({ select: (location) => isTasksPath(location.pathname) });
}

export function taskFloatStorageKey(userID: string): string {
  return `outpost:tasks-float-view:${userID}`;
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : null;
  } catch {
    return null;
  }
}

export function readStoredFloatView(userID: string, storage: Storage | null = defaultStorage()): TaskFloatView {
  if (!userID || !storage) return 'minimized';
  try {
    const raw = storage.getItem(taskFloatStorageKey(userID));
    if (raw === 'docked' || raw === 'minimized' || raw === 'expanded') return raw;
  } catch {
    // Fall back to default when storage is blocked.
  }
  return 'minimized';
}

export function writeStoredFloatView(
  userID: string,
  view: TaskFloatView,
  storage: Storage | null = defaultStorage(),
): void {
  if (!userID || !storage) return;
  try {
    storage.setItem(taskFloatStorageKey(userID), view);
  } catch {
    // Ignore quota or storage-blocked errors.
  }
}

export function resolveFloatSource(
  rawSource: string | undefined,
  columns: readonly TaskColumn[],
): ResolvedFloatSource {
  const raw = rawSource || 'today';
  if (raw === 'today') return { value: 'today', kind: 'today' };
  if (raw === 'upcoming') return { value: 'upcoming', kind: 'upcoming' };
  const inboxColumn = columns.find((col) => col.role === 'inbox');
  if (raw === 'inbox' || (inboxColumn && raw === inboxColumn.id)) {
    return {
      value: 'inbox',
      kind: 'column',
      columnID: inboxColumn?.id ?? 'inbox',
    };
  }
  const match = columns.find((col) => col.id === raw);
  if (match) {
    return { value: match.id, kind: 'column', columnID: match.id };
  }
  return { value: 'today', kind: 'today' };
}

export function shouldShowAddedToInboxFlash(
  source: ResolvedFloatSource,
  created: Task,
  today: string,
): boolean {
  if (source.kind === 'column' && source.value === 'inbox') return false;
  if (source.kind === 'today' && created.due_date && created.due_date <= today) return false;
  return true;
}

export function nextToggleOutcome(
  currentlyShown: boolean,
  currentView: TaskFloatView,
): { nextShown: boolean; nextView: TaskFloatView; focusQuickAdd: boolean } {
  if (!currentlyShown || currentView === 'minimized') {
    return { nextShown: true, nextView: 'docked', focusQuickAdd: true };
  }
  return { nextShown: false, nextView: 'docked', focusQuickAdd: false };
}

function isTaskBlocked(task: Task): boolean {
  return Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;
}

function isPhoneViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(PHONE_MEDIA_QUERY).matches;
}

let nextRequestSeq = 0;

export interface TaskFloatQuickAddRequest {
  id: number;
  seed?: string;
  prefill?: TaskQuickAddPrefill;
}

interface TaskFloatStoreState {
  userID: string | null;
  view: TaskFloatView;
  popoutOpen: boolean;
  openTaskRef: string | null;
  shownOverride: boolean | null;
  sourceOverride: string | null;
  toggleRequest: number;
  quickAddRequest: TaskFloatQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  phoneQuickAddSeed: string;
  phoneQuickAddPrefill: TaskQuickAddPrefill | null;
  hydrateUser: (userID: string, storage?: Storage | null) => void;
  setView: (view: TaskFloatView, userID?: string | null, storage?: Storage | null) => void;
  expand: (userID?: string | null, storage?: Storage | null) => void;
  setPopoutOpen: (open: boolean) => void;
  setOpenTaskRef: (ref: string | null) => void;
  setShownOverride: (shown: boolean | null) => void;
  setSourceOverride: (source: string | null) => void;
  requestToggle: () => void;
  requestQuickAdd: (seed?: CreateActionSeed | TaskQuickAddPrefill, phone?: boolean) => void;
  clearQuickAddRequest: (id?: number) => void;
  closePhoneQuickAdd: () => void;
  reset: () => void;
}

function normalizeQuickAddPrefill(seed?: CreateActionSeed | TaskQuickAddPrefill): TaskQuickAddPrefill | undefined {
  if (!seed) return undefined;
  const candidate = seed as TaskQuickAddPrefill;
  if (
    candidate.links?.length ||
    candidate.waitingOn?.length ||
    candidate.dueDate ||
    candidate.dueTime ||
    candidate.extraChips?.length ||
    candidate.createExtras
  ) {
    return candidate;
  }
  if (candidate.title !== undefined) {
    return { title: candidate.title };
  }
  return undefined;
}

export const useTaskFloatStore = create<TaskFloatStoreState>((set, get) => ({
  userID: null,
  view: 'minimized',
  popoutOpen: false,
  openTaskRef: null,
  shownOverride: null,
  sourceOverride: null,
  toggleRequest: 0,
  quickAddRequest: null,
  phoneQuickAddOpen: false,
  phoneQuickAddSeed: '',
  phoneQuickAddPrefill: null,
  hydrateUser: (userID, storage = defaultStorage()) => {
    const view = readStoredFloatView(userID, storage);
    const compose = useCompose.getState();
    const resolvedView =
      view === 'expanded' && compose.session !== null && compose.view === 'expanded'
        ? 'docked'
        : view;
    if (resolvedView !== view) writeStoredFloatView(userID, resolvedView, storage);
    set({
      userID,
      view: resolvedView,
      popoutOpen: false,
      openTaskRef: null,
      shownOverride: null,
      sourceOverride: null,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      phoneQuickAddSeed: '',
      phoneQuickAddPrefill: null,
    });
  },
  setView: (view, userID, storage = defaultStorage()) => {
    const effectiveUser = userID ?? get().userID;
    if (effectiveUser) writeStoredFloatView(effectiveUser, view, storage);
    set({ view });
  },
  expand: (userID, storage = defaultStorage()) => {
    const compose = useCompose.getState();
    if (compose.session !== null && compose.view !== 'minimized') {
      compose.setView('minimized');
    }
    const effectiveUser = userID ?? get().userID;
    if (effectiveUser) writeStoredFloatView(effectiveUser, 'expanded', storage);
    set({ view: 'expanded' });
  },
  setPopoutOpen: (popoutOpen) => set({ popoutOpen }),
  setOpenTaskRef: (openTaskRef) => set({ openTaskRef }),
  setShownOverride: (shownOverride) => set({ shownOverride }),
  setSourceOverride: (sourceOverride) => set({ sourceOverride }),
  requestToggle: () => set((state) => ({ toggleRequest: state.toggleRequest + 1 })),
  requestQuickAdd: (seed, phone) => {
    const isPhone = phone ?? isPhoneViewport();
    const id = ++nextRequestSeq;
    const prefill = normalizeQuickAddPrefill(seed);
    if (isPhone) {
      set({
        phoneQuickAddOpen: true,
        phoneQuickAddSeed: prefill?.title ?? '',
        phoneQuickAddPrefill: prefill ?? null,
      });
      return;
    }
    set({
      quickAddRequest: { id, seed: prefill?.title, prefill },
    });
  },
  clearQuickAddRequest: (id) =>
    set((state) => {
      if (!state.quickAddRequest) return state;
      if (id !== undefined && state.quickAddRequest.id !== id) return state;
      return { quickAddRequest: null };
    }),
  closePhoneQuickAdd: () => set({ phoneQuickAddOpen: false, phoneQuickAddSeed: '', phoneQuickAddPrefill: null }),
  reset: () =>
    set({
      userID: null,
      view: 'minimized',
      popoutOpen: false,
      openTaskRef: null,
      shownOverride: null,
      sourceOverride: null,
      toggleRequest: 0,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      phoneQuickAddSeed: '',
      phoneQuickAddPrefill: null,
    }),
}));

// Mutual exclusion: expanding the Mail composer steps an expanded Task List back to docked.
useCompose.subscribe((state, prev) => {
  if (state.view === 'expanded' && prev.view !== 'expanded') {
    const float = useTaskFloatStore.getState();
    if (float.view === 'expanded') {
      float.setView('docked');
    }
  }
});

/** Triggered by the `]` shortcut and the Workspace Header Task List toggle button. */
export function requestToggleTaskList(): void {
  useTaskFloatStore.getState().requestToggle();
}

/**
 * Opens the Task dialog over the current Pillar without navigating away.
 */
export function openTaskDialog(taskRef: string): void {
  useTaskFloatStore.getState().setOpenTaskRef(taskRef);
}

/**
 * Triggered by `+ New` -> New task, `create:task ...`, or cross-Pillar
 * "Add to Tasks -> New task" outside the Tasks Pillar.
 * On desktop opens (and unhides if needed) the floating Task List focused on quick-add;
 * on phone (< 768px) opens the phone quick-add dialog over the current Pillar.
 */
export function requestTaskFloatQuickAdd(seed?: CreateActionSeed | TaskQuickAddPrefill): void {
  useTaskFloatStore.getState().requestQuickAdd(seed);
}

function useSaveFloatPreferences(userID: string) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const mutationKey = ['settings', 'tasks-float', userID];

  return useMutation({
    mutationKey,
    scope: { id: ['settings', 'tasks', userID].join(':') },
    mutationFn: async (body: TaskFloatPreferencePatch) => {
      const patchOnce = async () => {
        const current =
          queryClient.getQueryData(options.queryKey) ?? (await queryClient.ensureQueryData(options));
        return apiClient.PATCH('/api/v1/me/preferences', {
          body,
          params: { header: { 'If-Match': current.etag } },
        });
      };
      let res = await patchOnce();
      if (res.response.status === 412) {
        await queryClient.fetchQuery({ ...options, staleTime: 0 });
        res = await patchOnce();
      }
      return savePreferences(
        queryClient,
        userID,
        res,
        'Task List preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => {
      postFloatMessage({ type: 'prefs-updated', userID });
    },
    onError: (err) => {
      showToast({
        message: 'Could not save Task List setting',
        detail: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        useTaskFloatStore.getState().setShownOverride(null);
        useTaskFloatStore.getState().setSourceOverride(null);
      }
    },
  });
}

function useTaskFloatActions(userID: string, today: string) {
  const toggleDone = useToggleTaskDone(userID);
  const archiveTask = useArchiveTask(userID);
  const unarchiveTask = useUnarchiveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const snoozeTask = useSnoozeTask(userID);
  const bulkTasks = useBulkTasks(userID);
  const queryClient = useQueryClient();

  const [snoozeDialog, setSnoozeDialog] = useState<{ task: Task; mode: 'presets' | 'custom' } | null>(null);
  const [tagDialog, setTagDialog] = useState<{ targets: readonly Task[] } | null>(null);

  const handleToggleDone = useCallback(
    (task: Task, nextDone: boolean) => {
      toggleDone.mutate(
        { task, done: nextDone },
        {
          onSuccess: (result) => {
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
    [today, toggleDone],
  );

  const handleArchiveTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const target = targets[0];
      if (!target) return false;
      try {
        const archived = await archiveTask.mutateAsync({ task: target, skipIfMatch: true });
        showToast({
          id: 'tasks-archive',
          message: `Archived ${target.ref}`,
          action: {
            label: 'Undo',
            run: () => {
              void unarchiveTaskRequest(archived.id, { skipIfMatch: true })
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                  void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
                  if (target.follow_event_deleted) {
                    void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
                  }
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not undo archive',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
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
    },
    [archiveTask, queryClient, userID],
  );

  const handleUnarchiveTask = useCallback(
    async (task: Task): Promise<boolean> => {
      try {
        await unarchiveTask.mutateAsync({ taskID: task.id, etag: task.etag });
        showToast({ message: `Unarchived ${task.ref}` });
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
    [unarchiveTask],
  );

  const handleDeleteTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const target = targets[0];
      if (!target) return false;
      try {
        await deleteTask.mutateAsync({ task: target, skipIfMatch: true });
        showToast({
          id: 'tasks-delete',
          message: `Moved ${target.ref} to Trash`,
          action: {
            label: 'Undo',
            run: () => {
              void restoreTaskRequest(target.id, { skipIfMatch: true })
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                  void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
                  if (target.follow_event_deleted) {
                    void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
                  }
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not restore task',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not move task to Trash',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [deleteTask, queryClient, userID],
  );

  const handleSnoozeTask = useCallback(
    async (task: Task, dueDate: string, dueTime?: string): Promise<boolean> => {
      const prevDueDate = task.due_date ?? '';
      const prevDueTime = task.due_time ?? '';
      try {
        const updated = await snoozeTask.mutateAsync({
          task,
          due_date: dueDate,
          due_time: dueTime,
        });
        showToast({
          id: 'tasks-snooze',
          message: `Snoozed ${task.ref} to ${formatDueDate(dueDate, today)}`,
          action: {
            label: 'Undo',
            run: () => {
              void patchTaskRequest(updated.id, updated.etag, {
                due_date: prevDueDate,
                due_time: prevDueTime,
              })
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not undo snooze',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not snooze task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [queryClient, snoozeTask, today, userID],
  );

  const handleApplyTags = useCallback(
    async (targets: readonly Task[], addTags: string[], removeTags: string[]) => {
      if (targets.length === 0 || (addTags.length === 0 && removeTags.length === 0)) return;
      const targetIDs = targets.map((t) => t.id);
      try {
        await bulkTasks.mutateAsync({
          action: 'tag',
          task_ids: targetIDs,
          ...(addTags.length > 0 ? { add_tags: addTags } : {}),
          ...(removeTags.length > 0 ? { remove_tags: removeTags } : {}),
        });
      } catch (err) {
        showToast({
          message: 'Could not update tags',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    },
    [bulkTasks],
  );

  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);

  const actionExtensions = useMemo<TaskActionExtensions>(
    () => ({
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
      onArchive: handleArchiveTasks,
      onUnarchive: handleUnarchiveTask,
      onDelete: handleDeleteTasks,
    }),
    [
      handleArchiveTasks,
      handleDeleteTasks,
      handleSnoozeTask,
      handleUnarchiveTask,
      timeFormat,
      timezone,
      today,
    ],
  );

  return {
    toggleDone,
    snoozeTask,
    bulkTasks,
    handleToggleDone,
    handleSnoozeTask,
    handleApplyTags,
    snoozeDialog,
    setSnoozeDialog,
    tagDialog,
    setTagDialog,
    actionExtensions,
    timezone,
    weekStart,
    timeFormat,
  };
}

/**
 * Workspace Header toggle button (checklist icon with today count) between
 * `+ New` and Notification Bell. Hidden inside `/tasks` and on phones (< 768px).
 */
export function TaskListToggle({ user, shortcuts }: HeaderSlotProps) {
  const inTasks = useInTasks();
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const timezone = useTasksTimezone(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const shownOverride = useTaskFloatStore((s) => s.shownOverride);
  const view = useTaskFloatStore((s) => s.view);
  const { data: counts } = useQuery({
    ...taskCountsQuery(user.id, timezone),
    enabled: !inTasks && !isPhone,
  });

  if (inTasks) return null;

  const shown = shownOverride ?? prefs?.tasks_float_shown ?? true;
  const pressed = shown && view !== 'minimized';
  const count = counts?.today_count ?? 0;
  const binding = shortcutBinding('shell.toggleTaskList', shortcuts);
  const countLabel = count > 99 ? '99+' : String(count);
  const ariaLabel = count > 0 ? `Task List, ${count} due today` : 'Task List';

  return (
    <Tip side="bottom" label="Task List" shortcut={binding}>
      <button
        type="button"
        className="task-list-toggle"
        data-testid="task-list-toggle"
        aria-pressed={pressed}
        aria-label={ariaLabel}
        onClick={() => requestToggleTaskList()}
      >
        <span className="task-list-toggle-circle" aria-hidden="true">
          <ListTodo size={16} strokeWidth={1.6} aria-hidden="true" />
          {count > 0 && (
            <span className="task-list-toggle-count" data-testid="task-list-toggle-count">
              {countLabel}
            </span>
          )}
        </span>
      </button>
    </Tip>
  );
}

interface FloatRowProps {
  task: Task;
  today: string;
  timeFormat: '12h' | '24h';
  expanded: boolean;
  upcoming: boolean;
  columnName?: string;
  pendingToggle: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}

function FloatRow({
  task,
  today,
  timeFormat,
  expanded,
  upcoming,
  columnName,
  pendingToggle,
  onOpen,
  onToggleDone,
}: FloatRowProps) {
  const done = isTaskEffectivelyDone(task, today);
  const showDate = upcoming ? effectiveShowDate(task) : undefined;
  const blocked = isTaskBlocked(task);

  return (
    <li
      className="task-float-row"
      data-task-id={task.id}
      data-task-ref={task.ref}
      data-testid={`task-float-row-${task.ref}`}
      data-done={done || undefined}
    >
      <TaskCheck task={task} today={today} disabled={pendingToggle} onToggle={onToggleDone} />
      <button
        type="button"
        className="task-float-row-button"
        data-testid={`task-float-open-${task.ref}`}
        onClick={() => onOpen(task)}
      >
        <span className="task-float-title">
          {task.title}
          {task.parent_title && (
            <span className="task-float-parent"> · {task.parent_title}</span>
          )}
        </span>
        {blocked && (
          <Hourglass
            size={12}
            className="task-float-meta-icon"
            aria-label="Blocked"
            data-testid={`task-float-blocked-${task.ref}`}
          />
        )}
        {task.has_recurrence && (
          <Repeat
            size={12}
            className="task-float-meta-icon"
            aria-label="Repeats"
            data-testid={`task-float-repeat-${task.ref}`}
          />
        )}
        {expanded && columnName && (
          <span className="task-float-column" data-testid={`task-float-col-${task.ref}`}>
            {columnName}
          </span>
        )}
        {upcoming && showDate ? (
          <span className="task-due" data-testid={`task-float-shows-${task.ref}`}>
            Shows {formatDueDate(showDate, today)}
          </span>
        ) : (
          <DueChip task={task} today={today} timeFormat={timeFormat} />
        )}
      </button>
    </li>
  );
}

interface TaskPhoneQuickAddDialogProps {
  userID: string;
  open: boolean;
  seed: string;
  prefill: TaskQuickAddPrefill | null;
  today: string;
  timeFormat: '12h' | '24h';
  inboxColumnID?: string;
  onClose: () => void;
  onOpenTask: (ref: string) => void;
}

function TaskPhoneQuickAddDialog({
  userID,
  open,
  seed,
  prefill,
  today,
  timeFormat,
  inboxColumnID,
  onClose,
  onOpenTask,
}: TaskPhoneQuickAddDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const headingID = useId();
  const pressedOutsideRef = useRef(false);
  const createTask = useCreateTask(userID);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSubmit = useCallback(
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
        onClose();
        showToast({
          id: 'tasks-phone-quick-add',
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
    [createTask, inboxColumnID, onClose, onOpenTask],
  );

  const isOutside = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };

  return (
    <dialog
      ref={dialogRef}
      className="task-phone-quick-add-dialog"
      data-testid="task-phone-quick-add"
      aria-labelledby={headingID}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = isOutside(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        if (pressedOutsideRef.current && isOutside(event, event.currentTarget)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {open && (
        <>
          <div className="task-phone-quick-add-head">
            <h2 id={headingID}>New task</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="task-phone-quick-add-body">
            <TaskQuickAdd
              userID={userID}
              today={today}
              timeFormat={timeFormat}
              placeholder="Add to Inbox… try fri or #home"
              ariaLabel="Add a task to Inbox"
              initialValue={seed}
              prefill={prefill}
              autoFocus
              inputRef={inputRef}
              testID="task-phone-quick-add-input"
              onSubmit={handleSubmit}
              onClose={onClose}
            />
            <div className="task-phone-quick-add-footer">
              <p className="task-phone-quick-add-hint">Adds to Inbox</p>
              <button
                type="button"
                className="primary-button"
                data-testid="task-phone-quick-add-submit"
                disabled={createTask.isPending}
                onClick={() => {
                  const form = inputRef.current?.form;
                  form?.requestSubmit();
                }}
              >
                Add task
              </button>
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}

interface TaskFloatSurfaceProps {
  userID: string;
  mode: 'in-tab' | 'window';
}

function TaskFloatSurface({ userID, mode }: TaskFloatSurfaceProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useLocation({ select: (location) => location.pathname });
  const inTasks = isTasksPath(pathname);
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const isNarrowForCompose = useMediaQuery(NARROW_COMPOSE_MEDIA_QUERY);

  const view = useTaskFloatStore((s) => s.view);
  const setView = useTaskFloatStore((s) => s.setView);
  const expandStore = useTaskFloatStore((s) => s.expand);
  const popoutOpen = useTaskFloatStore((s) => s.popoutOpen);
  const setPopoutOpen = useTaskFloatStore((s) => s.setPopoutOpen);
  const openTaskRef = useTaskFloatStore((s) => s.openTaskRef);
  const setOpenTaskRef = useTaskFloatStore((s) => s.setOpenTaskRef);
  const shownOverride = useTaskFloatStore((s) => s.shownOverride);
  const setShownOverride = useTaskFloatStore((s) => s.setShownOverride);
  const sourceOverride = useTaskFloatStore((s) => s.sourceOverride);
  const setSourceOverride = useTaskFloatStore((s) => s.setSourceOverride);
  const toggleRequest = useTaskFloatStore((s) => s.toggleRequest);
  const quickAddRequest = useTaskFloatStore((s) => s.quickAddRequest);
  const clearQuickAddRequest = useTaskFloatStore((s) => s.clearQuickAddRequest);
  const phoneQuickAddOpen = useTaskFloatStore((s) => s.phoneQuickAddOpen);
  const phoneQuickAddSeed = useTaskFloatStore((s) => s.phoneQuickAddSeed);
  const phoneQuickAddPrefill = useTaskFloatStore((s) => s.phoneQuickAddPrefill);
  const closePhoneQuickAdd = useTaskFloatStore((s) => s.closePhoneQuickAdd);

  const composeSession = useCompose((s) => s.session);
  const composeView = useCompose((s) => s.view);

  const { data: prefs } = useQuery(preferencesQuery(userID));
  const savePrefs = useSaveFloatPreferences(userID);
  const today = useLocalToday(userID, useTasksTimezone(userID));
  const {
    toggleDone,
    snoozeTask,
    bulkTasks,
    handleToggleDone,
    handleSnoozeTask,
    handleApplyTags,
    snoozeDialog,
    setSnoozeDialog,
    tagDialog,
    setTagDialog,
    actionExtensions,
    timezone,
    weekStart,
    timeFormat,
  } = useTaskFloatActions(userID, today);

  const createTask = useCreateTask(userID);

  const rootRef = useRef<HTMLElement>(null);
  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<Window | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);

  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [quickAddPrefill, setQuickAddPrefill] = useState<TaskQuickAddPrefill | null>(null);
  const [quickAddKey, setQuickAddKey] = useState(0);
  const [flash, setFlash] = useState<{ ref: string; title: string } | null>(null);

  // Close overlays opened from the floating Task List when the route changes (e.g. clicking a [[note]] link or navigating to /tasks).
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (mode !== 'in-tab') return;
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    if (useTaskFloatStore.getState().openTaskRef !== null) {
      setOpenTaskRef(null);
    }
    if (useTaskFloatStore.getState().phoneQuickAddOpen) {
      closePhoneQuickAdd();
    }
    closeAddToExistingTaskPicker();
    setSnoozeDialog(null);
    setTagDialog(null);
  }, [closePhoneQuickAdd, mode, pathname, setOpenTaskRef, setSnoozeDialog, setTagDialog]);

  // Hydrate per-device localStorage view state when user mounts or changes.
  useEffect(() => {
    if (mode === 'in-tab') {
      useTaskFloatStore.getState().hydrateUser(userID);
    }
    return () => {
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, [mode, userID]);

  const focusQuickAdd = useCallback(() => {
    const existing =
      quickAddInputRef.current ??
      rootRef.current?.querySelector<HTMLInputElement>('.tasks-quick-add input');
    if (existing && existing.isConnected) {
      existing.focus();
      return;
    }
    requestAnimationFrame(() => {
      const input =
        quickAddInputRef.current ??
        rootRef.current?.querySelector<HTMLInputElement>('.tasks-quick-add input');
      input?.focus();
    });
  }, []);

  // Cross-tab BroadcastChannel sync with /tasks/float pop-out window.
  useEffect(() => {
    if (!floatChannel) return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const msg = event.data as Partial<FloatChannelMessage> | null;
      if (!msg || typeof msg !== 'object' || msg.userID !== userID) return;
      if (msg.type === 'prefs-updated') {
        void queryClient.invalidateQueries({ queryKey: preferencesQuery(userID).queryKey });
        return;
      }
      if (mode === 'in-tab') {
        if (msg.type === 'popout-opened' || msg.type === 'popout-pong') {
          setPopoutOpen(true);
        } else if (msg.type === 'popout-closed') {
          popupRef.current = null;
          setPopoutOpen(false);
        }
      } else if (mode === 'window') {
        if (msg.type === 'popout-ping') {
          postFloatMessage({ type: 'popout-pong', userID });
        } else if (msg.type === 'focus-quick-add') {
          window.focus();
          if (msg.prefill) {
            setQuickAddPrefill(msg.prefill);
            setQuickAddSeed(msg.prefill.title ?? '');
            setQuickAddKey((k) => k + 1);
          } else if (typeof msg.seed === 'string') {
            setQuickAddPrefill(null);
            setQuickAddSeed(msg.seed);
            setQuickAddKey((k) => k + 1);
          }
          focusQuickAdd();
        }
      }
    };
    floatChannel.addEventListener('message', onMessage);
    if (mode === 'in-tab') {
      postFloatMessage({ type: 'popout-ping', userID });
    }
    return () => {
      floatChannel.removeEventListener('message', onMessage);
    };
  }, [focusQuickAdd, mode, queryClient, setPopoutOpen, userID]);

  const shown = mode === 'window' ? true : (shownOverride ?? prefs?.tasks_float_shown ?? true);
  const rawSource = sourceOverride ?? prefs?.tasks_float_source ?? 'today';

  const composeDockedOpen =
    mode === 'in-tab' &&
    composeSession !== null &&
    composeSession.placement === 'docked' &&
    composeView === 'docked';

  const autoFolded = mode === 'in-tab' && isNarrowForCompose && composeDockedOpen && view === 'docked';
  const effectiveView: TaskFloatView | 'window' =
    mode === 'window' ? 'window' : autoFolded ? 'minimized' : view;
  const isVisible =
    mode === 'window' || (!inTasks && !isPhone && shown && !popoutOpen);
  const isCollapsed = effectiveView === 'minimized';

  const columnsQuery = useTaskColumns(userID);
  const columns = useMemo(() => columnsQuery.data ?? [], [columnsQuery.data]);
  const inboxColumn = useMemo(() => columns.find((col) => col.role === 'inbox'), [columns]);
  const resolvedSource = useMemo(() => resolveFloatSource(rawSource, columns), [columns, rawSource]);

  const countsQuery = useQuery({
    ...taskCountsQuery(userID, timezone),
    enabled: mode === 'window' || (!inTasks && !isPhone),
  });
  const todayCount = countsQuery.data?.today_count ?? 0;

  const listViewToFetch: TasksView =
    resolvedSource.kind === 'today'
      ? 'today'
      : resolvedSource.kind === 'upcoming'
        ? 'upcoming'
        : 'board';

  const tasksQuery = useTasksList(userID, listViewToFetch, {
    enabled: isVisible && !isCollapsed,
  });

  const rows = useMemo(() => {
    const items = tasksQuery.data ?? [];
    if (resolvedSource.kind === 'column') {
      return items.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === resolvedSource.columnID,
      );
    }
    return items;
  }, [resolvedSource, tasksQuery.data]);

  const columnNameByID = useMemo(() => {
    const map = new Map<string, string>();
    for (const col of columns) map.set(col.id, col.name);
    return map;
  }, [columns]);

  // Clear any transient quick-add seed when collapsed or hidden so remounting never resurrects stale text.
  useEffect(() => {
    if (!isVisible || isCollapsed) {
      setQuickAddSeed('');
      setQuickAddPrefill(null);
    }
  }, [isCollapsed, isVisible]);

  // Move focus into the expanded sheet when entering expanded state so keyboard users stay inside the modal sheet.
  const prevEffectiveViewRef = useRef(effectiveView);
  useEffect(() => {
    const prev = prevEffectiveViewRef.current;
    prevEffectiveViewRef.current = effectiveView;
    if (isVisible && effectiveView === 'expanded' && prev !== 'expanded' && !openTaskRef) {
      focusQuickAdd();
    }
  }, [effectiveView, focusQuickAdd, isVisible, openTaskRef]);

  const persistShown = useCallback(
    (nextShown: boolean) => {
      setShownOverride(nextShown);
      savePrefs.mutate({ tasks_float_shown: nextShown });
    },
    [savePrefs, setShownOverride],
  );

  const persistSource = useCallback(
    (nextSource: string) => {
      setSourceOverride(nextSource);
      savePrefs.mutate({ tasks_float_source: nextSource });
    },
    [savePrefs, setSourceOverride],
  );

  // Handle `]` shortcut and Workspace Header toggle requests.
  const lastToggleRef = useRef(toggleRequest);
  useEffect(() => {
    if (mode !== 'in-tab') return;
    if (toggleRequest === lastToggleRef.current) return;
    lastToggleRef.current = toggleRequest;
    if (inTasks || isPhone) return;

    if (popoutOpen) {
      if (popupRef.current?.closed) {
        popupRef.current = null;
        setPopoutOpen(false);
      } else {
        postFloatMessage({ type: 'focus-quick-add', userID });
        popupRef.current?.focus();
        return;
      }
    }

    const currentShown = useTaskFloatStore.getState().shownOverride ?? prefs?.tasks_float_shown ?? true;
    const currentView = useTaskFloatStore.getState().view;
    const outcome = nextToggleOutcome(currentShown, currentView);

    if (outcome.nextView !== currentView) {
      setView(outcome.nextView, userID);
    }
    if (outcome.nextShown !== currentShown) {
      persistShown(outcome.nextShown);
    }
    if (outcome.focusQuickAdd) {
      if (isNarrowForCompose && composeDockedOpen) {
        useCompose.getState().setView('minimized');
      }
      focusQuickAdd();
    }
  }, [
    composeDockedOpen,
    focusQuickAdd,
    inTasks,
    isNarrowForCompose,
    isPhone,
    mode,
    persistShown,
    popoutOpen,
    prefs?.tasks_float_shown,
    setPopoutOpen,
    setView,
    toggleRequest,
    userID,
  ]);

  // Handle `+ New` -> New task and `create:task ...` outside `/tasks`.
  useEffect(() => {
    if (mode !== 'in-tab' || !quickAddRequest) return;
    if (inTasks) {
      clearQuickAddRequest(quickAddRequest.id);
      return;
    }
    const req = quickAddRequest;
    clearQuickAddRequest(req.id);

    if (popoutOpen) {
      if (popupRef.current?.closed) {
        popupRef.current = null;
        setPopoutOpen(false);
      } else {
        postFloatMessage({
          type: 'focus-quick-add',
          userID,
          seed: req.seed,
          prefill: toSerializablePrefill(req.prefill),
        });
        popupRef.current?.focus();
        return;
      }
    }

    const currentShown = useTaskFloatStore.getState().shownOverride ?? prefs?.tasks_float_shown ?? true;
    if (!currentShown) {
      persistShown(true);
    }
    const currentView = useTaskFloatStore.getState().view;
    if (currentView === 'minimized') {
      setView('docked', userID);
    }
    if (isNarrowForCompose && composeDockedOpen) {
      useCompose.getState().setView('minimized');
    }
    if (req.prefill) {
      setQuickAddPrefill(req.prefill);
      setQuickAddSeed(req.prefill.title ?? '');
      setQuickAddKey((k) => k + 1);
    } else if (req.seed) {
      setQuickAddPrefill(null);
      setQuickAddSeed(req.seed);
      setQuickAddKey((k) => k + 1);
    }
    focusQuickAdd();
  }, [
    clearQuickAddRequest,
    composeDockedOpen,
    focusQuickAdd,
    inTasks,
    isNarrowForCompose,
    mode,
    persistShown,
    popoutOpen,
    prefs?.tasks_float_shown,
    quickAddRequest,
    setPopoutOpen,
    setView,
    userID,
  ]);

  // Esc step-back while expanded even if focus moved outside the sheet (e.g. clicking backdrop/body).
  const handleStepBack = useCallback(() => {
    if (openTaskRef) return;
    if (effectiveView === 'expanded') {
      setView('docked', userID);
      focusQuickAdd();
      return;
    }
    if (mode === 'in-tab') {
      document.getElementById('workspace-main')?.focus();
    }
  }, [effectiveView, focusQuickAdd, mode, openTaskRef, setView, userID]);

  useEffect(() => {
    if (!isVisible || effectiveView !== 'expanded' || openTaskRef) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      handleStepBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveView, handleStepBack, isVisible, openTaskRef]);

  const handlePopOut = useCallback(() => {
    const popup = window.open('/tasks/float', 'outpost-tasks-float', 'popup,width=420,height=640');
    if (!popup) {
      showToast({
        message: 'Your browser blocked the new window. Allow pop-ups for Outpost and try again.',
        tone: 'error',
      });
      return;
    }
    popupRef.current = popup;
    setPopoutOpen(true);
    try {
      popup.addEventListener('beforeunload', () => {
        if (popupRef.current === popup) popupRef.current = null;
        setPopoutOpen(false);
      });
    } catch {
      // BroadcastChannel handles closing if cross-context listener fails.
    }
  }, [setPopoutOpen]);

  const handleOpenBoard = useCallback(() => {
    if (mode === 'window') {
      if (window.opener && !window.opener.closed) {
        try {
          window.opener.location.href = '/tasks';
          window.opener.focus();
          return;
        } catch {
          // Fall through to opening in a tab.
        }
      }
      window.open('/tasks', '_blank');
      return;
    }
    void navigate({ to: '/tasks' });
  }, [mode, navigate]);

  const handleQuickAddSubmit = useCallback(
    async (payload: QuickAddSubmitPayload): Promise<boolean> => {
      try {
        const created = await createTask.mutateAsync({
          ...payload.createExtras,
          title: payload.title,
          ...(inboxColumn ? { column_id: inboxColumn.id } : {}),
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.waitingOn.length > 0 ? { waiting_on: payload.waitingOn } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        setQuickAddSeed('');
        setQuickAddPrefill(null);
        if (shouldShowAddedToInboxFlash(resolvedSource, created, today)) {
          setFlash({ ref: created.ref, title: created.title });
          if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
          flashTimerRef.current = window.setTimeout(() => {
            setFlash(null);
            flashTimerRef.current = undefined;
          }, FLASH_DURATION_MS);
        }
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
    [createTask, inboxColumn, resolvedSource, today],
  );

  const handleRestoreFromBar = useCallback(() => {
    if (isNarrowForCompose && composeDockedOpen) {
      useCompose.getState().setView('minimized');
    }
    setView('docked', userID);
    focusQuickAdd();
  }, [composeDockedOpen, focusQuickAdd, isNarrowForCompose, setView, userID]);

  const handleContainerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (openTaskRef) return;
      if (event.key === 'Tab' && effectiveView === 'expanded') {
        const root = rootRef.current;
        if (!root) return;
        const focusables = [
          ...root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !root.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      handleStepBack();
    },
    [effectiveView, handleStepBack, openTaskRef],
  );

  const dialogView: TasksView =
    resolvedSource.kind === 'today'
      ? 'today'
      : resolvedSource.kind === 'upcoming'
        ? 'upcoming'
        : 'board';

  return (
    <>
      {isVisible && effectiveView === 'expanded' && (
        <div
          className="task-float-backdrop"
          data-testid="task-float-backdrop"
          aria-hidden="true"
          onClick={() => setView('docked', userID)}
        />
      )}

      {isVisible && (
        <section
          ref={rootRef}
          className="task-float"
          data-testid="task-float"
          data-view={effectiveView}
          data-folded={autoFolded ? 'true' : undefined}
          role={effectiveView === 'expanded' ? 'dialog' : undefined}
          aria-modal={effectiveView === 'expanded' ? 'true' : undefined}
          aria-label="Task List"
          onKeyDown={handleContainerKeyDown}
        >
          <header className="task-float-header">
            {isCollapsed ? (
              <button
                type="button"
                className="task-float-bar"
                data-testid="task-float-bar"
                onClick={handleRestoreFromBar}
              >
                <ListTodo size={14} className="task-float-header-icon" aria-hidden="true" />
                <span className="task-float-bar-label">
                  Tasks · {todayCount} today
                </span>
              </button>
            ) : (
              <>
                <ListTodo size={14} className="task-float-header-icon" aria-hidden="true" />
                <select
                  className="task-float-source"
                  data-testid="task-float-source"
                  aria-label="What the Task List shows"
                  value={resolvedSource.value}
                  onChange={(event) => persistSource(event.currentTarget.value)}
                >
                  <option value="today">Today · {todayCount}</option>
                  <option value="upcoming">Upcoming</option>
                  <optgroup label="Columns">
                    {columns.length === 0 ? (
                      <option value="inbox">Inbox</option>
                    ) : (
                      <>
                        {!inboxColumn && <option value="inbox">Inbox</option>}
                        {columns.map((column) => (
                          <option
                            key={column.id}
                            value={column.role === 'inbox' ? 'inbox' : column.id}
                          >
                            {column.name}
                          </option>
                        ))}
                      </>
                    )}
                  </optgroup>
                </select>
              </>
            )}

            <div className="task-float-actions">
              {mode === 'in-tab' && !autoFolded && (
                <>
                  {!isCollapsed && (
                    <Tip side="top" label="Minimize">
                      <button
                        type="button"
                        className="icon-button"
                        data-testid="task-float-minimize"
                        aria-label="Minimize"
                        onClick={() => setView('minimized', userID)}
                      >
                        <Minus size={14} aria-hidden="true" />
                      </button>
                    </Tip>
                  )}
                  {effectiveView === 'expanded' ? (
                    <Tip side="top" label="Shrink">
                      <button
                        type="button"
                        className="icon-button"
                        data-testid="task-float-shrink"
                        aria-label="Shrink"
                        onClick={() => setView('docked', userID)}
                      >
                        <Minimize2 size={14} aria-hidden="true" />
                      </button>
                    </Tip>
                  ) : (
                    <Tip side="top" label="Expand">
                      <button
                        type="button"
                        className="icon-button"
                        data-testid="task-float-expand"
                        aria-label="Expand"
                        onClick={() => expandStore(userID)}
                      >
                        <Maximize2 size={14} aria-hidden="true" />
                      </button>
                    </Tip>
                  )}
                  <Tip side="top" label="Pop out">
                    <button
                      type="button"
                      className="icon-button"
                      data-testid="task-float-popout"
                      aria-label="Pop out"
                      onClick={handlePopOut}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                    </button>
                  </Tip>
                </>
              )}

              {!autoFolded && (
                <Tip side={mode === 'window' ? 'bottom' : 'top'} label="Open Board">
                  <button
                    type="button"
                    className="icon-button"
                    data-testid="task-float-open-board"
                    aria-label="Open Board"
                    onClick={handleOpenBoard}
                  >
                    <SquareKanban size={14} aria-hidden="true" />
                  </button>
                </Tip>
              )}

              {mode === 'in-tab' ? (
                <Tip side="top" label="Hide Task List">
                  <button
                    type="button"
                    className="icon-button"
                    data-testid="task-float-hide"
                    aria-label="Hide Task List"
                    onClick={() => persistShown(false)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </Tip>
              ) : (
                <Tip side="bottom" label="Close window">
                  <button
                    type="button"
                    className="icon-button"
                    data-testid="task-float-close-window"
                    aria-label="Close window"
                    onClick={() => {
                      postFloatMessage({ type: 'popout-closed', userID });
                      window.close();
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </Tip>
              )}
            </div>
          </header>

          {!isCollapsed && (
            <div className="task-float-body" data-testid="task-float-body">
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
                testID="task-float-quick-add"
                className="task-float-quick-add"
                onSubmit={handleQuickAddSubmit}
                onPrefillConsumed={() => setQuickAddPrefill(null)}
                onClose={handleStepBack}
              />

              {flash && (
                <button
                  type="button"
                  className="task-float-flash"
                  data-testid="task-float-flash"
                  onClick={() => {
                    const targetRef = flash.ref;
                    setFlash(null);
                    if (flashTimerRef.current !== undefined) {
                      window.clearTimeout(flashTimerRef.current);
                      flashTimerRef.current = undefined;
                    }
                    setOpenTaskRef(targetRef);
                  }}
                >
                  Added to Inbox · {flash.ref}
                </button>
              )}

              <ul className="task-float-rows" data-testid="task-float-rows">
                {rows.map((task) => (
                  <FloatRow
                    key={task.id}
                    task={task}
                    today={today}
                    timeFormat={timeFormat}
                    expanded={effectiveView === 'expanded'}
                    upcoming={resolvedSource.kind === 'upcoming'}
                    columnName={columnNameByID.get(task.column_id)}
                    pendingToggle={toggleDone.isPending}
                    onOpen={(clicked) => setOpenTaskRef(clicked.ref)}
                    onToggleDone={handleToggleDone}
                  />
                ))}
                {!tasksQuery.isLoading && rows.length === 0 && (
                  <li className="task-float-empty" data-testid="task-float-empty">
                    Nothing here. Enjoy it.
                  </li>
                )}
              </ul>
            </div>
          )}
        </section>
      )}

      {mode === 'in-tab' && !inTasks && (
        <>
          <TaskPhoneQuickAddDialog
            userID={userID}
            open={phoneQuickAddOpen}
            seed={phoneQuickAddSeed}
            prefill={phoneQuickAddPrefill}
            today={today}
            timeFormat={timeFormat}
            inboxColumnID={inboxColumn?.id}
            onClose={closePhoneQuickAdd}
            onOpenTask={(ref) => setOpenTaskRef(ref)}
          />
          <AddToTaskPickerHost userID={userID} />
        </>
      )}

      {(mode === 'window' || !inTasks) && (
        <>
          <TaskDialogHost
            userID={userID}
            taskRef={openTaskRef}
            view={dialogView}
            today={today}
            columns={columns}
            contextTasks={rows}
            pendingToggle={toggleDone.isPending}
            paused={Boolean(snoozeDialog) || Boolean(tagDialog)}
            onNavigateTask={(nextRef) => setOpenTaskRef(nextRef)}
            onClose={() => setOpenTaskRef(null)}
            onToggleDone={handleToggleDone}
            actionExtensions={actionExtensions}
          />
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
        </>
      )}
    </>
  );
}

/** Mounted once in WorkspaceChrome to host the floating Task List, phone + quick-add, and TaskDialogHost. */
export function TaskFloat({ userID }: { userID: string }) {
  return <TaskFloatSurface userID={userID} mode="in-tab" />;
}

/** Standalone popped-out Task List window served at `/tasks/float`. */
export function TaskFloatWindow({ userID }: { userID: string }) {
  const { dispatcher } = useWorkspaceEvents(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const shortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts), [prefs?.shortcuts]);

  useEffect(() => {
    if (prefs) applyAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs]);

  useEffect(() => {
    document.title = 'Task List | Outpost';
    postFloatMessage({ type: 'popout-opened', userID });
    const onUnload = () => postFloatMessage({ type: 'popout-closed', userID });
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      postFloatMessage({ type: 'popout-closed', userID });
    };
  }, [userID]);

  return (
    <WorkspaceEventsProvider value={dispatcher}>
      <TaskFloatSurface userID={userID} mode="window" />
      <ToastHost shortcuts={shortcuts} />
    </WorkspaceEventsProvider>
  );
}
