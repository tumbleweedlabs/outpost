/*
 * Per-User lazy Web Calendar Event Session store (`zustand/vanilla`).
 *
 * Preserves dirty drafts in memory across Calendar view unmounts and Pillar
 * switches, keeps the leaf Shell draft slot (`draft-slot.ts`) in sync, and
 * subscribes to the slot so clearing the slot on sign-out or user switch
 * immediately clears the session's preserved draft contents as well.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import { calendarDraftSlot, type CalendarDraftSlot } from './draft-slot';
import { createInitialSessionState, hasDirtyDraft, reduceCalendarEventSession } from './machine';
import type {
  CalendarEventSessionState,
  CalendarSessionCommand,
  CalendarSessionIntent,
  CalendarSessionReadContext,
  CalendarSessionRuntimeDeps,
} from './types';

export interface CalendarEventSessionStoreState {
  session: CalendarEventSessionState;
  dispatch: (command: CalendarSessionCommand) => CalendarSessionIntent[];
  reset: () => void;
}

export type CalendarEventSessionStore = StoreApi<CalendarEventSessionStoreState> & {
  /** Unsubscribes this store from the bound Shell draft slot. */
  dispose: () => void;
};

export interface CalendarEventSessionStoreOptions extends CalendarSessionRuntimeDeps {
  draftSlot?: CalendarDraftSlot;
}

export function createCalendarEventSessionStore(
  userID: string,
  initialContext: CalendarSessionReadContext,
  options: CalendarEventSessionStoreOptions = {},
): CalendarEventSessionStore {
  const slot = options.draftSlot ?? calendarDraftSlot;
  const runtimeDeps: CalendarSessionRuntimeDeps = {
    now: options.now,
    newRetryKey: options.newRetryKey,
  };

  let syncingSlot = false;

  const syncSlotForSession = (session: CalendarEventSessionState) => {
    const dirty = hasDirtyDraft(session);
    syncingSlot = true;
    try {
      slot.getState().setDirty(userID, dirty);
    } finally {
      syncingSlot = false;
    }
  };

  const store = createStore<CalendarEventSessionStoreState>((set, get) => ({
    session: createInitialSessionState(userID, initialContext),
    dispatch: (command) => {
      const current = get().session;
      const { state: next, intents } = reduceCalendarEventSession(current, command, runtimeDeps);
      if (next !== current) {
        set({ session: next });
        syncSlotForSession(next);
      }
      return intents;
    },
    reset: () => {
      const current = get().session;
      const { state: cleared } = reduceCalendarEventSession(
        current,
        { type: 'clearForUser' },
        runtimeDeps,
      );
      set({ session: cleared });
      syncSlotForSession(cleared);
    },
  }));

  const clearSilently = () => {
    const current = store.getState().session;
    if (
      current.active.kind === 'idle' &&
      current.preservedDraft === null &&
      current.replacePrompt === null &&
      current.pendingOp === null &&
      Object.keys(current.retryKeys).length === 0
    ) {
      return;
    }
    const { state: cleared } = reduceCalendarEventSession(
      current,
      { type: 'clearForUser' },
      runtimeDeps,
    );
    store.setState({ session: cleared });
  };

  const unsubClear = slot.subscribeClear((clearedUserID) => {
    if (clearedUserID === undefined || clearedUserID === userID) {
      clearSilently();
    }
  });

  const unsubSlot = slot.subscribe((next, prev) => {
    if (syncingSlot) return;
    if (prev.userID === userID && next.userID === null && !next.hasDirtyDraft) {
      clearSilently();
    }
  });

  return Object.assign(store, {
    dispose() {
      unsubClear();
      unsubSlot();
    },
  });
}

export interface CalendarEventSessionRegistry {
  getStore: (
    userID: string,
    initialContext: CalendarSessionReadContext,
  ) => CalendarEventSessionStore;
  peekStore: (userID: string) => CalendarEventSessionStore | undefined;
  clearUser: (userID: string) => void;
  clearAll: () => void;
}

export function createCalendarEventSessionRegistry(
  options: CalendarEventSessionStoreOptions = {},
): CalendarEventSessionRegistry {
  const slot = options.draftSlot ?? calendarDraftSlot;
  const stores = new Map<string, CalendarEventSessionStore>();

  return {
    getStore(userID, initialContext) {
      const existing = stores.get(userID);
      if (existing) return existing;
      const created = createCalendarEventSessionStore(userID, initialContext, {
        ...options,
        draftSlot: slot,
      });
      stores.set(userID, created);
      return created;
    },
    peekStore(userID) {
      return stores.get(userID);
    },
    clearUser(userID) {
      const existing = stores.get(userID);
      if (existing) {
        existing.getState().reset();
        existing.dispose();
        stores.delete(userID);
      } else {
        slot.getState().clear(userID);
      }
    },
    clearAll() {
      for (const store of stores.values()) {
        store.dispose();
      }
      stores.clear();
      slot.getState().clear();
    },
  };
}

const defaultSessionRegistry = createCalendarEventSessionRegistry();

export function getCalendarEventSessionStore(
  userID: string,
  initialContext: CalendarSessionReadContext,
): CalendarEventSessionStore {
  return defaultSessionRegistry.getStore(userID, initialContext);
}

export function peekCalendarEventSessionStore(
  userID: string,
): CalendarEventSessionStore | undefined {
  return defaultSessionRegistry.peekStore(userID);
}

export function clearCalendarEventSessions(userID?: string): void {
  if (userID !== undefined) {
    defaultSessionRegistry.clearUser(userID);
  } else {
    defaultSessionRegistry.clearAll();
  }
}
