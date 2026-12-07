/*
 * Shared same-tab NoteSession registry keyed by (userID, itemID).
 *
 * When multiple surfaces in the same browser tab display the same Note (for
 * example, Workbench Scratchpad and NoteEditorPane open to Scratchpad.md), they
 * share a single NoteSession instance via reference-counted leases so edits
 * stay live-synced with zero self-inflicted 412 ETag conflicts or IndexedDB
 * recovery key collisions.
 *
 * When a consumer unmounts with pending debounced edits, the registry flushes
 * them before disposing the final reference (keeping the entry registered while
 * draining so an immediate reopen reattaches to the same active session).
 */
import type { NoteRefreshSubscribe, WorkspaceEventDispatcher } from '../realtime/dispatcher';
import type { NoteSession } from './note-session';

export interface NoteSessionConsumer {
  onListsChanged?: () => void;
  dispatcher?: WorkspaceEventDispatcher | null;
}

export interface NoteSessionRegistryHooks {
  subscribeRefresh: NoteRefreshSubscribe;
  onListsChanged: () => void;
}

export interface SharedNoteSessionEntry {
  readonly key: string;
  readonly userID: string;
  readonly itemID: string;
  readonly session: NoteSession;
}

export interface NoteSessionLease {
  readonly entry: SharedNoteSessionEntry;
  update: (next: NoteSessionConsumer) => void;
  release: (options?: { flush?: boolean }) => void;
}

export interface NoteSessionRegistry {
  getOrCreate: (userID: string, itemID: string) => SharedNoteSessionEntry;
  retain: (entry: SharedNoteSessionEntry, consumer?: NoteSessionConsumer) => NoteSessionLease;
  acquire: (userID: string, itemID: string, consumer?: NoteSessionConsumer) => NoteSessionLease;
  refCount: (userID: string, itemID: string) => number;
  has: (userID: string, itemID: string) => boolean;
  clear: () => void;
}

export function noteSessionKey(userID: string, itemID: string): string {
  return `${userID}\0${itemID}`;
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

interface ConsumerRecord {
  onListsChanged?: () => void;
  dispatcher?: WorkspaceEventDispatcher | null;
}

interface InternalEntry extends SharedNoteSessionEntry {
  consumers: Set<ConsumerRecord>;
  refreshBridge: RefreshBridge;
  lastOnListsChanged?: () => void;
  refCount: number;
  drainToken: number;
}

export function createNoteSessionRegistry(
  factory: (userID: string, itemID: string, hooks: NoteSessionRegistryHooks) => NoteSession,
): NoteSessionRegistry {
  const entries = new Map<string, InternalEntry>();

  function syncDispatcher(entry: InternalEntry) {
    let nextDispatcher: WorkspaceEventDispatcher | null = null;
    for (const consumer of entry.consumers) {
      if (consumer.dispatcher) {
        nextDispatcher = consumer.dispatcher;
        break;
      }
    }
    entry.refreshBridge.setDispatcher(nextDispatcher);
  }

  function notifyListsChanged(entry: InternalEntry) {
    const callbacks = new Set<() => void>();
    for (const consumer of entry.consumers) {
      if (consumer.onListsChanged) callbacks.add(consumer.onListsChanged);
    }
    if (callbacks.size === 0 && entry.lastOnListsChanged) {
      callbacks.add(entry.lastOnListsChanged);
    }
    for (const callback of callbacks) {
      callback();
    }
  }

  function hasFlushableWork(session: NoteSession): boolean {
    if (session.pending()) return true;
    if (!session.dirty()) return false;
    const snap = session.getSnapshot();
    return snap.doc !== null && !snap.problem && !snap.offline;
  }

  function getOrCreate(userID: string, itemID: string): InternalEntry {
    const key = noteSessionKey(userID, itemID);
    const existing = entries.get(key);
    if (existing) return existing;

    const refreshBridge = createRefreshBridge();
    const internal: InternalEntry = {
      key,
      userID,
      itemID,
      session: null as unknown as NoteSession,
      consumers: new Set(),
      refreshBridge,
      refCount: 0,
      drainToken: 0,
    };

    const session = factory(userID, itemID, {
      subscribeRefresh: refreshBridge.subscribe,
      onListsChanged: () => notifyListsChanged(internal),
    });

    Object.assign(internal, { session });
    entries.set(key, internal);
    return internal;
  }

  function retain(entry: SharedNoteSessionEntry, consumer: NoteSessionConsumer = {}): NoteSessionLease {
    const internal = entry as InternalEntry;
    if (!entries.has(internal.key)) {
      entries.set(internal.key, internal);
    }

    const record: ConsumerRecord = {
      onListsChanged: consumer.onListsChanged,
      dispatcher: consumer.dispatcher ?? null,
    };
    if (record.onListsChanged) {
      internal.lastOnListsChanged = record.onListsChanged;
    }

    internal.consumers.add(record);
    internal.refCount += 1;
    internal.drainToken += 1;
    syncDispatcher(internal);
    internal.session.start();

    let released = false;

    return {
      entry: internal,
      update(next) {
        if (released) return;
        if ('onListsChanged' in next) {
          record.onListsChanged = next.onListsChanged;
          if (next.onListsChanged) internal.lastOnListsChanged = next.onListsChanged;
        }
        if ('dispatcher' in next) {
          record.dispatcher = next.dispatcher ?? null;
          syncDispatcher(internal);
        }
      },
      release(options) {
        if (released) return;
        released = true;

        internal.consumers.delete(record);
        internal.refCount = Math.max(0, internal.refCount - 1);
        syncDispatcher(internal);

        const shouldFlush = options?.flush !== false;
        const canFlush = shouldFlush && hasFlushableWork(internal.session);

        if (internal.refCount > 0) {
          if (canFlush) {
            void internal.session.flushSave().catch(() => undefined);
          }
          return;
        }

        if (canFlush) {
          const myDrainToken = ++internal.drainToken;
          void internal.session.flushSave()
            .catch(() => undefined)
            .finally(() => {
              if (internal.refCount === 0 && internal.drainToken === myDrainToken) {
                internal.session.dispose();
                if (entries.get(internal.key) === internal) {
                  entries.delete(internal.key);
                }
              }
            });
          return;
        }

        internal.session.dispose();
        if (entries.get(internal.key) === internal) {
          entries.delete(internal.key);
        }
      },
    };
  }

  function acquire(userID: string, itemID: string, consumer?: NoteSessionConsumer): NoteSessionLease {
    return retain(getOrCreate(userID, itemID), consumer);
  }

  function refCount(userID: string, itemID: string): number {
    return entries.get(noteSessionKey(userID, itemID))?.refCount ?? 0;
  }

  function has(userID: string, itemID: string): boolean {
    return entries.has(noteSessionKey(userID, itemID));
  }

  function clear() {
    for (const entry of entries.values()) {
      entry.drainToken += 1;
      entry.refCount = 0;
      entry.consumers.clear();
      entry.refreshBridge.setDispatcher(null);
      entry.session.dispose();
    }
    entries.clear();
  }

  return {
    getOrCreate,
    retain,
    acquire,
    refCount,
    has,
    clear,
  };
}
