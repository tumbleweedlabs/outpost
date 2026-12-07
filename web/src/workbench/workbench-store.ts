/*
 * Lightweight state store, width persistence helpers, and cross-pillar trigger
 * API for the collapsible right-edge Workbench drawer.
 *
 * Kept free of UI components, CSS, and heavy Pillar modules so the Workspace
 * shell and cross-pillar callers never pull workbench-drawer.tsx, MiniMonth,
 * Tasks UI, CodeMirror, or drag-and-drop into the initial bundle.
 */
import { create } from 'zustand';
import { readStoredSplitSize, writeStoredSplitSize } from '../components/ui/split-pane-math';
import type { CreateActionSeed } from '../shell/create-actions';
import type { TaskQuickAddPrefill } from '../tasks/quick-add';

export type WorkbenchTab = 'tasks' | 'scratchpad';

export const WORKBENCH_PHONE_MEDIA_QUERY = '(max-width: 767px)';
export const WORKBENCH_DEFAULT_WIDTH = 360;
export const WORKBENCH_MIN_WIDTH = 300;
export const WORKBENCH_MAX_WIDTH = 560;
export const WORKBENCH_MAX_VIEWPORT_RATIO = 0.5;
export const WORKBENCH_DRAWER_ID = 'workbench-drawer';

export interface WorkbenchWidthBounds {
  min: number;
  max: number;
}

export interface WorkbenchQuickAddRequest {
  id: number;
  seed?: string;
  prefill?: TaskQuickAddPrefill;
}

export interface WorkbenchMountTriggers {
  isPhone: boolean;
  open: boolean;
  openTaskRef: string | null;
  quickAddRequest: WorkbenchQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  addToTaskPickerOpen: boolean;
}

export function isTasksPath(pathname: string): boolean {
  return pathname === '/tasks' || pathname.startsWith('/tasks/');
}

/**
 * On desktop `/tasks`, the Tasks tab is hidden and Scratchpad is shown directly
 * so two task lists never appear side-by-side, while remembering the user's
 * preferred tab for all other Pillars.
 */
export function effectiveWorkbenchTab(preferredTab: WorkbenchTab, pathname: string): WorkbenchTab {
  return isTasksPath(pathname) ? 'scratchpad' : preferredTab;
}

export function workbenchWidthStorageKey(userID: string): string {
  return `outpost:workbench-width:${userID}`;
}

export function workbenchWidthBounds(viewportWidth: number): WorkbenchWidthBounds {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const min = WORKBENCH_MIN_WIDTH;
  const viewportCap = Math.floor(safeViewport * WORKBENCH_MAX_VIEWPORT_RATIO);
  const max = Math.max(min, Math.min(WORKBENCH_MAX_WIDTH, viewportCap));
  return { min, max };
}

export function clampWorkbenchWidth(width: number, viewportWidth: number): number {
  const { min, max } = workbenchWidthBounds(viewportWidth);
  if (!Number.isFinite(width)) return Math.min(Math.max(WORKBENCH_DEFAULT_WIDTH, min), max);
  return Math.min(Math.max(Math.round(width), min), max);
}

function currentViewportWidth(): number {
  if (typeof window === 'undefined' || !Number.isFinite(window.innerWidth) || window.innerWidth <= 0) {
    return 1440;
  }
  return window.innerWidth;
}

function isPhoneViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(WORKBENCH_PHONE_MEDIA_QUERY).matches;
}

/**
 * Moves focus out of Workbench before it closes (whether via Ctrl+], Esc, or
 * the close button) so unmounting the drawer never drops focus onto `<body>`.
 */
export function restoreFocusFromWorkbench(): void {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (!active || typeof active.closest !== 'function' || !active.closest('[data-workbench]')) {
    return;
  }
  const toggle = document.querySelector<HTMLElement>('[data-testid="workbench-toggle"]');
  if (toggle && toggle.checkVisibility?.() !== false) {
    toggle.focus({ preventScroll: true });
  } else {
    document.getElementById('workspace-main')?.focus({ preventScroll: true });
  }
}

export function readStoredWorkbenchWidth(
  userID: string,
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  if (!userID) return WORKBENCH_DEFAULT_WIDTH;
  const stored = readStoredSplitSize(workbenchWidthStorageKey(userID), storage);
  if (stored === null) return WORKBENCH_DEFAULT_WIDTH;
  return Math.min(Math.max(Math.round(stored), WORKBENCH_MIN_WIDTH), WORKBENCH_MAX_WIDTH);
}

export function writeStoredWorkbenchWidth(
  userID: string,
  width: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  if (!userID) return;
  writeStoredSplitSize(workbenchWidthStorageKey(userID), width, storage);
}

/**
 * Returns true when any trigger requires loading the lazy Workbench drawer
 * chunk (which renders the drawer, Mini Calendar, tab panels, and cross-pillar
 * Task dialog/picker hosts).
 */
export function shouldMountWorkbenchDrawer(triggers: WorkbenchMountTriggers): boolean {
  return (
    (!triggers.isPhone && triggers.open) ||
    triggers.openTaskRef !== null ||
    triggers.quickAddRequest !== null ||
    triggers.phoneQuickAddOpen ||
    triggers.addToTaskPickerOpen
  );
}

let nextRequestSeq = 0;

function normalizeQuickAddPrefill(
  seed?: CreateActionSeed | TaskQuickAddPrefill,
): TaskQuickAddPrefill | undefined {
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

export interface SetWorkbenchWidthOptions {
  persist?: boolean;
  viewportWidth?: number;
  userID?: string | null;
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null;
}

interface WorkbenchStoreState {
  userID: string | null;
  open: boolean;
  activeTab: WorkbenchTab;
  width: number;
  openTaskRef: string | null;
  addToTaskPickerOpen: boolean;
  quickAddRequest: WorkbenchQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  phoneQuickAddSeed: string;
  phoneQuickAddPrefill: TaskQuickAddPrefill | null;
  hydrateUser: (userID: string, storage?: Pick<Storage, 'getItem'> | null) => void;
  setOpen: (open: boolean) => void;
  openWorkbench: (tab?: WorkbenchTab) => void;
  closeWorkbench: () => void;
  toggle: (phone?: boolean) => void;
  setActiveTab: (tab: WorkbenchTab) => void;
  setWidth: (width: number, options?: SetWorkbenchWidthOptions) => void;
  resetWidth: (options?: Pick<SetWorkbenchWidthOptions, 'userID' | 'storage'>) => void;
  setOpenTaskRef: (ref: string | null) => void;
  setAddToTaskPickerOpen: (open: boolean) => void;
  requestQuickAdd: (seed?: CreateActionSeed | TaskQuickAddPrefill, phone?: boolean) => void;
  clearQuickAddRequest: (id?: number) => void;
  closePhoneQuickAdd: () => void;
  reset: (forUserID?: string) => void;
}

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => ({
  userID: null,
  open: false,
  activeTab: 'tasks',
  width: WORKBENCH_DEFAULT_WIDTH,
  openTaskRef: null,
  addToTaskPickerOpen: false,
  quickAddRequest: null,
  phoneQuickAddOpen: false,
  phoneQuickAddSeed: '',
  phoneQuickAddPrefill: null,
  hydrateUser: (userID, storage) => {
    const storedWidth = readStoredWorkbenchWidth(userID, storage);
    const prevUserID = get().userID;
    const switchingUser = prevUserID !== null && prevUserID !== userID;
    if (switchingUser) {
      set({
        userID,
        open: false,
        activeTab: 'tasks',
        width: storedWidth,
        openTaskRef: null,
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
      width: storedWidth,
    });
  },
  setOpen: (open) => {
    if (!open && get().open) restoreFocusFromWorkbench();
    set({ open });
  },
  openWorkbench: (tab) =>
    set((state) => ({
      open: true,
      activeTab: tab ?? state.activeTab,
    })),
  closeWorkbench: () => {
    if (get().open) restoreFocusFromWorkbench();
    set({ open: false });
  },
  toggle: (phone) => {
    const isPhone = phone ?? isPhoneViewport();
    if (isPhone) return;
    const nextOpen = !get().open;
    if (!nextOpen) restoreFocusFromWorkbench();
    set({ open: nextOpen });
  },
  setActiveTab: (activeTab) => set({ activeTab }),
  setWidth: (width, options) => {
    const viewport = options?.viewportWidth ?? currentViewportWidth();
    const clamped = clampWorkbenchWidth(width, viewport);
    if (options?.persist) {
      const effectiveUser = options.userID ?? get().userID;
      if (effectiveUser) {
        writeStoredWorkbenchWidth(effectiveUser, clamped, options.storage);
      }
    }
    set({ width: clamped });
  },
  resetWidth: (options) => {
    const effectiveUser = options?.userID ?? get().userID;
    if (effectiveUser) {
      writeStoredWorkbenchWidth(effectiveUser, null, options?.storage);
    }
    set({ width: WORKBENCH_DEFAULT_WIDTH });
  },
  setOpenTaskRef: (openTaskRef) => set({ openTaskRef }),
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
      open: true,
      activeTab: 'tasks',
      quickAddRequest: { id, seed: prefill?.title, prefill },
    });
  },
  clearQuickAddRequest: (id) =>
    set((state) => {
      if (!state.quickAddRequest) return state;
      if (id !== undefined && state.quickAddRequest.id !== id) return state;
      return { quickAddRequest: null };
    }),
  closePhoneQuickAdd: () =>
    set({
      phoneQuickAddOpen: false,
      phoneQuickAddSeed: '',
      phoneQuickAddPrefill: null,
    }),
  reset: (forUserID) => {
    // When switching directly from user A to user B in one render, React runs
    // user B's layout effect (hydrateUser) before user A's passive cleanup.
    // Ignoring a stale cleanup for user A preserves user B's hydrated width.
    if (forUserID !== undefined && get().userID !== forUserID) return;
    set({
      userID: null,
      open: false,
      activeTab: 'tasks',
      width: WORKBENCH_DEFAULT_WIDTH,
      openTaskRef: null,
      addToTaskPickerOpen: false,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      phoneQuickAddSeed: '',
      phoneQuickAddPrefill: null,
    });
  },
}));

/** Toggles Workbench open/closed on desktop (no-op on phone `<768px`). */
export function requestToggleWorkbench(): void {
  useWorkbenchStore.getState().toggle();
}

/** Opens the Task dialog over the current Pillar without navigating away. */
export function openTaskDialog(taskRef: string): void {
  useWorkbenchStore.getState().setOpenTaskRef(taskRef);
}

/**
 * Triggered by `+ New -> New task`, `create:task ...`, or cross-pillar
 * "Add to Tasks -> New task". Opens Workbench on the Tasks tab on desktop,
 * or opens the phone quick-add dialog on `<768px`.
 */
export function requestWorkbenchQuickAdd(seed?: CreateActionSeed | TaskQuickAddPrefill): void {
  useWorkbenchStore.getState().requestQuickAdd(seed);
}

/** Opens or closes the cross-pillar "Add to a task…" picker host. */
export function setAddToTaskPickerOpen(open: boolean): void {
  useWorkbenchStore.getState().setAddToTaskPickerOpen(open);
}
