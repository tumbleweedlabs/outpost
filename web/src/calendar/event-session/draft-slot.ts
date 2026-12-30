/*
 * Zero-dependency leaf Shell draft slot for Calendar events.
 *
 * The Workspace Shell reads this slot for the Navigation Rail draft dot, the
 * browser unload guard, and sign-out / user-switch draft cleanup without
 * pulling in the lazy Calendar chunk or React.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';

export interface CalendarDraftSlotState {
  userID: string | null;
  hasDirtyDraft: boolean;
  setDirty: (userID: string, hasDirtyDraft: boolean) => void;
  clear: (userID?: string) => void;
}

export type CalendarDraftSlotClearListener = (userID?: string) => void;

export type CalendarDraftSlot = StoreApi<CalendarDraftSlotState> & {
  /** Subscribes to explicit `clear(userID?)` invocations (sign-out or user switch). */
  subscribeClear: (listener: CalendarDraftSlotClearListener) => () => void;
};

export function createCalendarDraftSlot(): CalendarDraftSlot {
  const clearListeners = new Set<CalendarDraftSlotClearListener>();

  const store = createStore<CalendarDraftSlotState>((set) => ({
    userID: null,
    hasDirtyDraft: false,
    setDirty: (userID, hasDirtyDraft) =>
      set((state) => {
        if (hasDirtyDraft) {
          if (state.userID === userID && state.hasDirtyDraft) return state;
          return { userID, hasDirtyDraft: true };
        }
        if (state.userID !== userID) return state;
        return { userID: null, hasDirtyDraft: false };
      }),
    clear: (userID) => {
      set((state) => {
        if (userID === undefined) {
          if (state.userID === null && !state.hasDirtyDraft) return state;
          return { userID: null, hasDirtyDraft: false };
        }
        if (state.userID !== userID) return state;
        return { userID: null, hasDirtyDraft: false };
      });
      for (const listener of [...clearListeners]) {
        if (clearListeners.has(listener)) {
          listener(userID);
        }
      }
    },
  }));

  return Object.assign(store, {
    subscribeClear(listener: CalendarDraftSlotClearListener) {
      clearListeners.add(listener);
      return () => {
        clearListeners.delete(listener);
      };
    },
  });
}

export function hasCalendarDraftInSlot(
  state: Pick<CalendarDraftSlotState, 'userID' | 'hasDirtyDraft'>,
  userID: string,
): boolean {
  return state.hasDirtyDraft && state.userID === userID;
}

export const calendarDraftSlot = createCalendarDraftSlot();
