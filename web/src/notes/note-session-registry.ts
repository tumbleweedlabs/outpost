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
import type { NoteRefreshSubscribe } from '../realtime/dispatcher';
import type { NoteDocument, NoteSession } from './note-session';

export interface NoteRefreshSource {
  readonly subscribeNoteRefresh: NoteRefreshSubscribe;
}

export interface NoteSessionConsumer {
  onListsChanged?: () => void;
  dispatcher?: NoteRefreshSource | null;
  readOnly?: boolean;
}

export interface NoteSessionRegistryHooks {
  subscribeRefresh: NoteRefreshSubscribe;
  onListsChanged: () => void;
  /**
   * Registers a callback invoked right before `session.start()` transitions an
   * idle, warm, or preserved-hidden entry from `refCount === 0` to active.
   */
  onBeforeStart?: (callback: () => void) => void;
}

export interface SharedNoteSessionEntry {
  readonly key: string;
  readonly userID: string;
  readonly itemID: string;
  readonly session: NoteSession;
}

export interface NoteSessionReleaseOptions {
  flush?: boolean;
  /**
   * Caller-owned token keeping an already-loaded session warm across React
   * `<Activity mode="hidden">` (even if dirty, conflicted, offline, or large,
   * or if another surface like Workbench opens and closes the same note in the
   * meantime) until released via `releasePreservedHidden(userID, itemID, token)`,
   * evicted, or cleared.
   */
  hiddenHoldToken?: symbol;
}

export interface NoteSessionLease {
  readonly entry: SharedNoteSessionEntry;
  update: (next: NoteSessionConsumer) => void;
  release: (options?: NoteSessionReleaseOptions) => void;
}

export interface NoteSessionSeed {
  readonly initialDoc?: NoteDocument | null;
  readonly queryClient?: import('@tanstack/react-query').QueryClient;
  readonly skipInitialFetchIfFresh?: boolean;
}

export interface NoteSessionRegistry {
  getOrCreate: (userID: string, itemID: string, seed?: NoteSessionSeed) => SharedNoteSessionEntry;
  peek: (userID: string, itemID: string) => SharedNoteSessionEntry | undefined;
  retain: (entry: SharedNoteSessionEntry, consumer?: NoteSessionConsumer) => NoteSessionLease;
  acquire: (userID: string, itemID: string, consumer?: NoteSessionConsumer) => NoteSessionLease;
  refCount: (userID: string, itemID: string) => number;
  has: (userID: string, itemID: string) => boolean;
  releasePreservedHidden: (userID: string, itemID: string, token?: symbol) => void;
  evict: (userID: string, itemID: string) => void;
  evictMatching: (userID: string, predicate: (entry: SharedNoteSessionEntry) => boolean) => void;
  clear: () => void;
}

export function noteSessionKey(userID: string, itemID: string): string {
  return `${userID}\0${itemID}`;
}

interface RefreshBridge {
  subscribe: NoteRefreshSubscribe;
  setDispatcher: (dispatcher: NoteRefreshSource | null) => void;
}

function createRefreshBridge(): RefreshBridge {
  let activeDispatcher: NoteRefreshSource | null = null;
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
  dispatcher?: NoteRefreshSource | null;
  readOnly: boolean;
}

interface InternalEntry extends SharedNoteSessionEntry {
  consumers: Set<ConsumerRecord>;
  hiddenHolds: Set<symbol>;
  refreshBridge: RefreshBridge;
  beforeStart?: () => void;
  lastOnListsChanged?: () => void;
  refCount: number;
  drainToken: number;
  evicted: boolean;
}

const MAX_STAGING_ENTRIES = 8;
const MAX_WARM_ENTRIES = 6;
const MAX_WARM_DOC_CHARS = 1024 * 1024;

export function createNoteSessionRegistry(
  factory: (
    userID: string,
    itemID: string,
    hooks: NoteSessionRegistryHooks,
    seed?: NoteSessionSeed,
  ) => NoteSession,
): NoteSessionRegistry {
  // Active (refCount > 0) and draining entries.
  const entries = new Map<string, InternalEntry>();
  // Bounded staging cache for entries created during render before retain() commits,
  // so aborted renders never leak unboundedly or show up in has().
  const staging = new Map<string, InternalEntry>();
  // Bounded LRU of cleanly loaded, paused sessions kept warm in memory after
  // their last consumer unmounts so switching back to an active note renders
  // immediately without flashing "Opening note..." while still revalidating.
  const warm = new Map<string, InternalEntry>();
  // Sessions kept alive while their consumer stays mounted inside `<Activity mode="hidden">`.
  const preservedHidden = new Map<string, InternalEntry>();

  function parkWarm(entry: InternalEntry) {
    if (entry.evicted) {
      warm.delete(entry.key);
      preservedHidden.delete(entry.key);
      entry.hiddenHolds.clear();
      return;
    }
    const snap = entry.session.getSnapshot();
    if (entry.hiddenHolds.size > 0 && snap.doc) {
      preservedHidden.set(entry.key, entry);
    } else {
      preservedHidden.delete(entry.key);
    }
    if (
      !snap.doc ||
      snap.loading !== 'ready' ||
      snap.problem ||
      entry.session.dirty() ||
      entry.session.pending() ||
      snap.draftContent.length > MAX_WARM_DOC_CHARS
    ) {
      warm.delete(entry.key);
      return;
    }
    warm.delete(entry.key);
    warm.set(entry.key, entry);
    while (warm.size > MAX_WARM_ENTRIES) {
      const oldestKey = warm.keys().next().value;
      if (oldestKey === undefined) break;
      warm.delete(oldestKey);
    }
  }

  function syncConsumers(entry: InternalEntry) {
    let nextDispatcher: NoteRefreshSource | null = null;
    let anyReadOnly = false;
    for (const consumer of entry.consumers) {
      if (!nextDispatcher && consumer.dispatcher) {
        nextDispatcher = consumer.dispatcher;
      }
      if (consumer.readOnly) {
        anyReadOnly = true;
      }
    }
    entry.refreshBridge.setDispatcher(nextDispatcher);
    entry.session.setReadOnly(anyReadOnly);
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

  function getOrCreate(userID: string, itemID: string, seed?: NoteSessionSeed): InternalEntry {
    const key = noteSessionKey(userID, itemID);
    const active = entries.get(key);
    if (active) return active;

    const hidden = preservedHidden.get(key);
    if (hidden) return hidden;

    const cached = warm.get(key);
    if (cached) return cached;

    const staged = staging.get(key);
    if (staged) return staged;

    const refreshBridge = createRefreshBridge();
    const internal: InternalEntry = {
      key,
      userID,
      itemID,
      session: null as unknown as NoteSession,
      consumers: new Set(),
      hiddenHolds: new Set(),
      refreshBridge,
      refCount: 0,
      drainToken: 0,
      evicted: false,
    };

    const session = factory(
      userID,
      itemID,
      {
        subscribeRefresh: refreshBridge.subscribe,
        onListsChanged: () => notifyListsChanged(internal),
        onBeforeStart: (callback) => {
          internal.beforeStart = callback;
        },
      },
      seed,
    );

    Object.assign(internal, { session });
    staging.set(key, internal);
    if (staging.size > MAX_STAGING_ENTRIES) {
      const oldestKey = staging.keys().next().value;
      if (oldestKey !== undefined) staging.delete(oldestKey);
    }
    return internal;
  }

  function peek(userID: string, itemID: string): SharedNoteSessionEntry | undefined {
    const key = noteSessionKey(userID, itemID);
    const active = entries.get(key);
    if (active && !active.evicted) return active;
    const hidden = preservedHidden.get(key);
    if (hidden && !hidden.evicted) return hidden;
    return warm.get(key);
  }

  function retain(
    entry: SharedNoteSessionEntry,
    consumer: NoteSessionConsumer = {},
  ): NoteSessionLease {
    const internal = entry as InternalEntry;
    if (staging.get(internal.key) === internal) {
      staging.delete(internal.key);
    }
    if (preservedHidden.get(internal.key) === internal) {
      preservedHidden.delete(internal.key);
    }
    if (warm.get(internal.key) === internal) {
      warm.delete(internal.key);
    }
    if (!entries.has(internal.key)) {
      entries.set(internal.key, internal);
    }

    const record: ConsumerRecord = {
      onListsChanged: consumer.onListsChanged,
      dispatcher: consumer.dispatcher ?? null,
      readOnly: Boolean(consumer.readOnly),
    };
    if (record.onListsChanged) {
      internal.lastOnListsChanged = record.onListsChanged;
    }

    const startingFromIdle = internal.refCount === 0;
    internal.consumers.add(record);
    internal.refCount += 1;
    internal.drainToken += 1;
    syncConsumers(internal);
    if (startingFromIdle) {
      internal.beforeStart?.();
    }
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
        }
        if ('readOnly' in next) {
          record.readOnly = Boolean(next.readOnly);
        }
        syncConsumers(internal);
      },
      release(options) {
        if (released) return;
        released = true;

        const wasReadOnly = record.readOnly;
        internal.consumers.delete(record);
        internal.refCount = Math.max(0, internal.refCount - 1);
        syncConsumers(internal);

        const shouldFlush = options?.flush !== false && !wasReadOnly;
        const hiddenHoldToken = options?.hiddenHoldToken;
        if (hiddenHoldToken && !internal.evicted) {
          internal.hiddenHolds.add(hiddenHoldToken);
        }
        const canFlush = shouldFlush && hasFlushableWork(internal.session);

        if (internal.refCount > 0) {
          if (canFlush) {
            void internal.session.flushSave().catch(() => undefined);
          }
          return;
        }

        if (canFlush) {
          const myDrainToken = ++internal.drainToken;
          void internal.session
            .flushSave()
            .catch(() => undefined)
            .finally(() => {
              if (internal.refCount === 0 && internal.drainToken === myDrainToken) {
                internal.session.dispose();
                if (entries.get(internal.key) === internal) {
                  entries.delete(internal.key);
                }
                parkWarm(internal);
              }
            });
          return;
        }

        internal.session.dispose();
        if (entries.get(internal.key) === internal) {
          entries.delete(internal.key);
        }
        parkWarm(internal);
      },
    };
  }

  function acquire(
    userID: string,
    itemID: string,
    consumer?: NoteSessionConsumer,
  ): NoteSessionLease {
    return retain(getOrCreate(userID, itemID), consumer);
  }

  function refCount(userID: string, itemID: string): number {
    return entries.get(noteSessionKey(userID, itemID))?.refCount ?? 0;
  }

  function has(userID: string, itemID: string): boolean {
    return entries.has(noteSessionKey(userID, itemID));
  }

  function releasePreservedHidden(userID: string, itemID: string, token?: symbol) {
    const key = noteSessionKey(userID, itemID);
    const active = entries.get(key);
    const hidden = preservedHidden.get(key);
    const target = active ?? hidden;
    if (!target) return;
    if (token !== undefined) {
      target.hiddenHolds.delete(token);
    } else {
      target.hiddenHolds.clear();
    }
    if (target.hiddenHolds.size === 0) {
      preservedHidden.delete(key);
    }
  }

  function evict(userID: string, itemID: string) {
    const key = noteSessionKey(userID, itemID);
    const active = entries.get(key);
    if (active) {
      active.evicted = true;
      active.hiddenHolds.clear();
    }
    const hidden = preservedHidden.get(key);
    if (hidden) hidden.hiddenHolds.clear();
    preservedHidden.delete(key);
    warm.delete(key);
    staging.delete(key);
  }

  function evictMatching(userID: string, predicate: (entry: SharedNoteSessionEntry) => boolean) {
    for (const entry of entries.values()) {
      if (entry.userID === userID && predicate(entry)) {
        entry.evicted = true;
        entry.hiddenHolds.clear();
      }
    }
    for (const [key, entry] of preservedHidden.entries()) {
      if (entry.userID === userID && predicate(entry)) {
        entry.hiddenHolds.clear();
        preservedHidden.delete(key);
      }
    }
    for (const [key, entry] of warm.entries()) {
      if (entry.userID === userID && predicate(entry)) {
        warm.delete(key);
      }
    }
    for (const [key, entry] of staging.entries()) {
      if (entry.userID === userID && predicate(entry)) {
        staging.delete(key);
      }
    }
  }

  function clear() {
    for (const entry of entries.values()) {
      entry.drainToken += 1;
      entry.refCount = 0;
      entry.consumers.clear();
      entry.hiddenHolds.clear();
      entry.refreshBridge.setDispatcher(null);
      entry.session.dispose();
    }
    for (const entry of preservedHidden.values()) {
      entry.hiddenHolds.clear();
    }
    entries.clear();
    staging.clear();
    warm.clear();
    preservedHidden.clear();
  }

  return {
    getOrCreate,
    peek,
    retain,
    acquire,
    refCount,
    has,
    releasePreservedHidden,
    evict,
    evictMatching,
    clear,
  };
}
