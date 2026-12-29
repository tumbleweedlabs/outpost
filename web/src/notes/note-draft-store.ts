/*
 * Shell-level indicator state for unsaved or failed-save Notes edits.
 *
 * Leaving Notes flush-saves quietly before navigation finishes; while edits are
 * pending save, offline, conflicted, or failed to save, this store signals the
 * Navigation Rail to show the subtle draft indicator dot on Notes.
 */
import { create } from 'zustand';

export interface NotesDraftState {
  userID: string;
  itemID: string;
  dirty: boolean;
}

interface NotesDraftStore {
  active: NotesDraftState | null;
  setActive: (userID: string, itemID: string, dirty: boolean) => void;
  clearItem: (userID: string, itemID: string) => void;
  clear: (userID?: string) => void;
}

export function hasNotesDraftForUser(active: NotesDraftState | null, userID: string): boolean {
  return Boolean(active && active.userID === userID && active.dirty);
}

export const useNotesDraft = create<NotesDraftStore>((set) => ({
  active: null,
  setActive: (userID, itemID, dirty) =>
    set((state) => {
      if (!dirty) {
        if (state.active?.userID === userID && state.active.itemID === itemID) {
          return { active: null };
        }
        return state;
      }
      if (state.active?.userID === userID && state.active.itemID === itemID && state.active.dirty) {
        return state;
      }
      return { active: { userID, itemID, dirty: true } };
    }),
  clearItem: (userID, itemID) =>
    set((state) => {
      if (state.active?.userID === userID && state.active.itemID === itemID) {
        return { active: null };
      }
      return state;
    }),
  clear: (userID) =>
    set((state) => {
      if (!state.active) return state;
      if (userID !== undefined && state.active.userID !== userID) return state;
      return { active: null };
    }),
}));
