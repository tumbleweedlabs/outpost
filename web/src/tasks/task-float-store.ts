/*
 * Lightweight state store, pure helpers, BroadcastChannel bridge, and preference
 * mutation for the workspace-wide floating Task List.
 *
 * Kept free of UI components, CSS, and heavy Tasks modules so the Workspace shell
 * and cross-Pillar callers never pull task-float.tsx, quick-add.tsx, task-dialog.tsx,
 * or tasks.css into the initial bundle.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { useCompose } from '../mail/compose/store';
import { savePreferences } from '../settings/save-preferences';
import type { CreateActionSeed } from '../shell/create-actions';
import type { Task, TaskColumn } from './api';
import type { TaskQuickAddPrefill } from './quick-add';

export type TaskFloatView = 'docked' | 'minimized' | 'expanded';

export type ResolvedFloatSource =
  | { value: 'today'; kind: 'today' }
  | { value: 'upcoming'; kind: 'upcoming' }
  | { value: string; kind: 'column'; columnID: string };

export type TaskFloatPreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  'tasks_float_shown' | 'tasks_float_source'
>;

export type SerializableQuickAddPrefill = TaskQuickAddPrefill;

export function toSerializablePrefill(
  prefill?: TaskQuickAddPrefill | null,
): SerializableQuickAddPrefill | undefined {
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

export type FloatChannelMessage =
  | { type: 'popout-opened'; userID: string }
  | { type: 'popout-closed'; userID: string }
  | { type: 'popout-ping'; userID: string }
  | { type: 'popout-pong'; userID: string }
  | { type: 'focus-quick-add'; userID: string; seed?: string; prefill?: SerializableQuickAddPrefill }
  | { type: 'prefs-updated'; userID: string };

export const FLOAT_CHANNEL_NAME = 'outpost-tasks-float';
export const PHONE_MEDIA_QUERY = '(max-width: 767px)';
export const NARROW_COMPOSE_MEDIA_QUERY = '(max-width: 84.99rem)';

export const floatChannel =
  typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(FLOAT_CHANNEL_NAME);

export function postFloatMessage(message: FloatChannelMessage): void {
  try {
    floatChannel?.postMessage(message);
  } catch {
    // Ignore closed or unavailable BroadcastChannel.
  }
}

export function isPopoutChannelMessage(type: FloatChannelMessage['type']): boolean {
  return (
    type === 'popout-opened' ||
    type === 'popout-pong' ||
    type === 'popout-closed' ||
    type === 'focus-quick-add'
  );
}

let popoutWindowRef: Window | null = null;

export function getPopoutWindow(): Window | null {
  return popoutWindowRef;
}

export function setPopoutWindow(win: Window | null): void {
  popoutWindowRef = win;
}

export function isTasksPath(pathname: string): boolean {
  return pathname === '/tasks' || pathname.startsWith('/tasks/');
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

export interface TaskFloatMountTriggers {
  inTasks: boolean;
  isPhone: boolean;
  shown: boolean;
  popoutOpen: boolean;
  view: TaskFloatView;
  openTaskRef: string | null;
  quickAddRequest: TaskFloatQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  broadcastTriggered: boolean;
  addToTaskPickerOpen: boolean;
}

/**
 * Returns true when any lazy-mount trigger requires loading TaskFloatSurface
 * (which hosts the expanded/docked Task List, TaskDialogHost, phone quick-add,
 * and AddToTaskPickerHost).
 */
export function shouldMountTaskFloatSurface(triggers: TaskFloatMountTriggers): boolean {
  const floatPanelActive =
    !triggers.inTasks &&
    !triggers.isPhone &&
    triggers.shown &&
    !triggers.popoutOpen &&
    (triggers.view === 'docked' || triggers.view === 'expanded');

  return (
    floatPanelActive ||
    triggers.openTaskRef !== null ||
    triggers.quickAddRequest !== null ||
    triggers.phoneQuickAddOpen ||
    triggers.broadcastTriggered ||
    triggers.addToTaskPickerOpen
  );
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
  focusQuickAddRequest: number;
  broadcastTriggered: boolean;
  addToTaskPickerOpen: boolean;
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
  requestFocusQuickAdd: () => void;
  clearFocusQuickAddRequest: (id?: number) => void;
  markBroadcastTriggered: () => void;
  setAddToTaskPickerOpen: (open: boolean) => void;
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
  focusQuickAddRequest: 0,
  broadcastTriggered: false,
  addToTaskPickerOpen: false,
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
    const prevUserID = get().userID;
    const switchingUser = prevUserID !== null && prevUserID !== userID;
    if (switchingUser) {
      setPopoutWindow(null);
      set({
        userID,
        view: resolvedView,
        popoutOpen: false,
        openTaskRef: null,
        shownOverride: null,
        sourceOverride: null,
        focusQuickAddRequest: 0,
        broadcastTriggered: false,
        addToTaskPickerOpen: false,
        quickAddRequest: null,
        phoneQuickAddOpen: false,
        phoneQuickAddSeed: '',
        phoneQuickAddPrefill: null,
      });
      return;
    }
    set({
      userID,
      view: resolvedView,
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
  requestFocusQuickAdd: () => set((state) => ({ focusQuickAddRequest: state.focusQuickAddRequest + 1 })),
  clearFocusQuickAddRequest: (id) =>
    set((state) => {
      if (state.focusQuickAddRequest === 0) return state;
      if (id !== undefined && state.focusQuickAddRequest !== id) return state;
      return { focusQuickAddRequest: 0 };
    }),
  markBroadcastTriggered: () =>
    set((state) => (state.broadcastTriggered ? state : { broadcastTriggered: true })),
  setAddToTaskPickerOpen: (addToTaskPickerOpen) => set({ addToTaskPickerOpen }),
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
  reset: () => {
    setPopoutWindow(null);
    set({
      userID: null,
      view: 'minimized',
      popoutOpen: false,
      openTaskRef: null,
      shownOverride: null,
      sourceOverride: null,
      toggleRequest: 0,
      focusQuickAddRequest: 0,
      broadcastTriggered: false,
      addToTaskPickerOpen: false,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      phoneQuickAddSeed: '',
      phoneQuickAddPrefill: null,
    });
  },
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

export function useSaveFloatPreferences(userID: string, onError?: (err: unknown) => void) {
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
      onError?.(err);
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        useTaskFloatStore.getState().setShownOverride(null);
        useTaskFloatStore.getState().setSourceOverride(null);
      }
    },
  });
}
