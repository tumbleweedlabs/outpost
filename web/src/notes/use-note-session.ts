import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/idempotency';
import type { NoteRefreshSubscribe, WorkspaceEventDispatcher } from '../realtime/dispatcher';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import {
  createNoteRequest, getNoteRequest, renameNoteRequest, saveNoteRequest,
} from './api';
import { noteDraftAccess, readNoteDraft, writeNoteDraft } from './note-recovery';
import {
  createNoteSession,
  type NoteSession,
  type NoteSessionConnectivity,
  type NoteSessionRecoveryStorage,
  type NoteSessionTimers,
  type NoteSessionTransport,
} from './note-session';

const browserTransport: NoteSessionTransport = {
  getNote: getNoteRequest,
  saveNote: saveNoteRequest,
  renameNote: renameNoteRequest,
  createNote: createNoteRequest,
};

const browserTimers: NoteSessionTimers = {
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
};

const browserConnectivity: NoteSessionConnectivity = {
  subscribe({ onOnline, onOffline, onHidden }) {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onHidden();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  },
};

function createBrowserRecoveryStorage(userID: string, itemID: string): NoteSessionRecoveryStorage {
  let draftAccess: ReturnType<typeof noteDraftAccess> | null = null;

  function accessDraft() {
    draftAccess ??= noteDraftAccess(userID, itemID).catch((error: unknown) => {
      draftAccess = null;
      throw error;
    });
    return draftAccess;
  }

  return {
    readDraft: () => accessDraft().then(readNoteDraft),
    writeDraft: (entry) => accessDraft().then((access) => writeNoteDraft(access, entry)),
  };
}

interface RefreshBridge {
  subscribe: NoteRefreshSubscribe;
  setDispatcher: (dispatcher: WorkspaceEventDispatcher | null) => void;
}

function createRefreshBridge(): RefreshBridge {
  let activeDispatcher: WorkspaceEventDispatcher | null = null;
  let activeSubscription: { itemID: string; onRefresh: (reconnect: boolean) => void } | null = null;
  let unsubscribeCurrent: (() => void) | null = null;

  function sync() {
    unsubscribeCurrent?.();
    unsubscribeCurrent = null;
    if (activeDispatcher && activeSubscription) {
      unsubscribeCurrent = activeDispatcher.subscribeNoteRefresh(
        activeSubscription.itemID,
        activeSubscription.onRefresh,
      );
    }
  }

  return {
    subscribe(targetItemID, onRefresh) {
      const entry = { itemID: targetItemID, onRefresh };
      activeSubscription = entry;
      sync();
      return () => {
        if (activeSubscription === entry) {
          activeSubscription = null;
          sync();
        }
      };
    },
    setDispatcher(dispatcher) {
      if (activeDispatcher === dispatcher) return;
      activeDispatcher = dispatcher;
      sync();
    },
  };
}

export function useNoteSession(userID: string, itemID: string) {
  const queryClient = useQueryClient();
  const dispatcher = useWorkspaceEventDispatcher();
  const matchingDispatcher = dispatcher && dispatcher.userID === userID ? dispatcher : null;

  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;

  const sessionRef = useRef<{
    key: string;
    session: NoteSession;
    refreshBridge: RefreshBridge;
  } | null>(null);

  const key = `${userID}\0${itemID}`;
  if (sessionRef.current === null || sessionRef.current.key !== key) {
    const refreshBridge = createRefreshBridge();
    refreshBridge.setDispatcher(matchingDispatcher);
    const session = createNoteSession({
      itemID,
      transport: browserTransport,
      recovery: createBrowserRecoveryStorage(userID, itemID),
      timers: browserTimers,
      connectivity: browserConnectivity,
      subscribeRefresh: refreshBridge.subscribe,
      onListsChanged: () => {
        void queryClientRef.current.invalidateQueries({ queryKey: ['notes', userID] });
        void queryClientRef.current.invalidateQueries({ queryKey: ['drive', userID] });
      },
      newIdempotencyKey,
    });
    sessionRef.current = { key, session, refreshBridge };
  }

  const { session, refreshBridge } = sessionRef.current;

  const view = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  useEffect(() => {
    refreshBridge.setDispatcher(matchingDispatcher);
  }, [matchingDispatcher, refreshBridge]);

  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);

  return {
    ...view,
    dirty: session.dirty,
    draft: session.draft,
    onChange: session.onChange,
    flushSave: session.flushSave,
    rename: session.rename,
    reloadLatest: session.reloadLatest,
    createRecovery: session.createRecovery,
    discard: session.discard,
    refresh: session.refresh,
    overwrite: session.overwrite,
    pending: session.pending,
  };
}
