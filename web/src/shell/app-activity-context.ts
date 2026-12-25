import { createContext, useContext } from 'react';

export const CORE_APP_IDS = ['mail', 'calendar', 'contacts', 'tasks', 'notes', 'drive'] as const;

export type CoreAppId = (typeof CORE_APP_IDS)[number];

export interface FrozenAppRouteSnapshot {
  app: CoreAppId;
  active: boolean;
  pathname: string;
  searchStr: string;
  params: Readonly<Record<string, string | undefined>>;
  /** Merged validated search params from the leaf match (e.g. includes `line` on `/notes/$noteId`). */
  search: Readonly<Record<string, unknown>>;
  /** Validated search params from the App's own parent route match (e.g. `/notes` without child `line`). */
  appSearch: Readonly<Record<string, unknown>>;
  historyKey: string;
}

export interface PreservedSlotResource {
  /**
   * Optional DOM-attachment predicate checked by `AppActivitySlot` after
   * commits/reveals so keyed children replaced while hidden (whose React effect
   * cleanups already ran on hide) still release their preserved resources right away.
   */
  isAttached?: () => boolean;
  /** Runs when the resource becomes detached or when the App slot itself unmounts. */
  destroy: () => void;
  /** Optional non-persisted `pagehide` hook that stays active even while the slot is hidden. */
  onPageHide?: () => void;
}

export type RegisterSlotResource = (resource: PreservedSlotResource) => () => void;

export const AppActivityContext = createContext<FrozenAppRouteSnapshot | null>(null);

/**
 * Provided outside `<Activity>` by `AppActivitySlot` so resources kept alive
 * across `mode="hidden"` (such as CodeMirror `EditorView` instances, hidden
 * note sessions, and blank-note cleanup) still release cleanly when replaced
 * while hidden, evicted (phone / low-RAM MRU cap), unloaded, or signed out.
 */
export const AppActivitySlotLifecycleContext = createContext<RegisterSlotResource | null>(null);

export function useAppActivityContext(): FrozenAppRouteSnapshot | null {
  return useContext(AppActivityContext);
}

export function useAppActivitySlotLifecycle(): RegisterSlotResource | null {
  return useContext(AppActivitySlotLifecycleContext);
}
