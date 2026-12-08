import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/idempotency';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import {
  createNoteRequest, getNoteRequest, renameNoteRequest, saveNoteRequest,
} from './api';
import { noteDraftAccess, readNoteDraft, writeNoteDraft } from './note-recovery';
import {
  createNoteSession,
  type NoteSessionConnectivity,
  type NoteSessionRecoveryStorage,
  type NoteSessionTimers,
  type NoteSessionTransport,
} from './note-session';
import { createNoteSessionRegistry, type NoteSessionLease } from './note-session-registry';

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

export const sharedNoteSessionRegistry = createNoteSessionRegistry((userID, itemID, hooks) =>
  createNoteSession({
    itemID,
    transport: browserTransport,
    recovery: createBrowserRecoveryStorage(userID, itemID),
    timers: browserTimers,
    connectivity: browserConnectivity,
    subscribeRefresh: hooks.subscribeRefresh,
    onListsChanged: hooks.onListsChanged,
    newIdempotencyKey,
  }),
);

export interface UseNoteSessionOptions {
  readOnly?: boolean;
}

export function useNoteSession(userID: string, itemID: string, options: UseNoteSessionOptions = {}) {
  const queryClient = useQueryClient();
  const dispatcher = useWorkspaceEventDispatcher();
  const matchingDispatcher = dispatcher && dispatcher.userID === userID ? dispatcher : null;
  const readOnly = Boolean(options.readOnly);

  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;

  const dispatcherRef = useRef(matchingDispatcher);
  dispatcherRef.current = matchingDispatcher;

  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const entry = sharedNoteSessionRegistry.getOrCreate(userID, itemID);
  const { session } = entry;

  const view = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  const leaseRef = useRef<NoteSessionLease | null>(null);

  useEffect(() => {
    const lease = sharedNoteSessionRegistry.retain(entry, {
      dispatcher: dispatcherRef.current,
      readOnly: readOnlyRef.current,
      onListsChanged: () => {
        void queryClientRef.current.invalidateQueries({ queryKey: ['notes', userID] });
        void queryClientRef.current.invalidateQueries({ queryKey: ['drive', userID] });
      },
    });
    leaseRef.current = lease;
    return () => {
      if (leaseRef.current === lease) leaseRef.current = null;
      lease.release({ flush: !readOnlyRef.current });
    };
  }, [entry, userID]);

  useEffect(() => {
    leaseRef.current?.update({ dispatcher: matchingDispatcher, readOnly });
  }, [matchingDispatcher, readOnly]);

  return {
    ...view,
    getSnapshot: session.getSnapshot,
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
