import type { EventSourceMessage } from 'eventsource-parser/stream';
import {
  AUTH_BROADCAST_CHANNEL,
  closeExternalHandles,
  getActiveUserCacheStore,
  getLocalTabID,
  setSyncLeaderRole,
  subscribeActiveUserCacheStore,
  syncBroadcastChannelName,
  syncLeaderLockName,
} from '../cache/active-store';
import type {
  CacheDisabledWipeBroadcast,
  TerminalWipeBroadcast,
  TerminalWipeReason,
} from '../cache/terminal-wipe';
import { SIGN_OUT_WIPE_TIMEOUT_MS, type CacheApp, type UserCacheStore } from '../cache/types';
import {
  defaultCreateBroadcastChannel,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../lib/broadcast-channel';
import type { CacheDisableReason } from '../session/ports';
import {
  connectEvents,
  parseLatestSeq,
  startEventStream,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamOpenInfo,
  type StreamEndReason,
} from './events';

export type SyncRole = 'leader' | 'follower' | 'suspended';

export interface SerializedSyncChange {
  readonly seq: string;
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string;
  readonly op: 'upsert' | 'delete';
}

export interface CachePatchNotice {
  readonly app?: CacheApp;
  readonly queryKeys?: ReadonlyArray<readonly unknown[]>;
  readonly queryHashes?: readonly string[];
  readonly removedQueryKeys?: ReadonlyArray<readonly unknown[]>;
  readonly recordKeys?: readonly string[];
  readonly changes?: readonly SerializedSyncChange[];
  readonly syncSeq?: string;
  readonly kind?: 'delta' | 'warmup' | 'invalidate' | 'rebuild';
}

export type SyncChannelMessage =
  | { readonly type: 'follower.hello'; readonly tabID: string }
  | {
      readonly type: 'leader.state';
      readonly tabID: string;
      readonly status: ConnectionStatus;
      readonly latestSeq?: string;
      readonly lastEventID?: string;
    }
  | { readonly type: 'sse.status'; readonly tabID: string; readonly status: ConnectionStatus }
  | {
      readonly type: 'sse.opened';
      readonly tabID: string;
      readonly reconnected: boolean;
      readonly latestSeq?: string;
    }
  | { readonly type: 'sse.event'; readonly tabID: string; readonly event: EventSourceMessage }
  | { readonly type: 'cache.patched'; readonly tabID: string; readonly patch: CachePatchNotice }
  | CacheDisabledWipeBroadcast
  | TerminalWipeBroadcast;

export interface LockLike {
  readonly name: string;
  readonly mode: LockMode;
}
export interface LockManagerLike {
  request<T = unknown>(
    name: string,
    options: LockOptions,
    callback: (lock: LockLike | null) => Promise<T> | T,
  ): Promise<T>;
}
export interface PageTransitionEventLike {
  readonly persisted?: boolean;
}
export interface PageLifecycleWindowTarget {
  addEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: PageTransitionEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: PageTransitionEventLike) => void,
  ): void;
}
export interface PageLifecycleDocumentTarget {
  addEventListener(type: 'freeze' | 'resume', listener: () => void): void;
  removeEventListener(type: 'freeze' | 'resume', listener: () => void): void;
}

export interface SyncCoordinatorListener {
  status: (status: ConnectionStatus) => void;
  opened: (
    reconnected: boolean,
    info: EventStreamOpenInfo | undefined,
    role: 'leader' | 'follower',
  ) => void;
  event: (event: EventSourceMessage, role: 'leader' | 'follower') => void;
  cachePatched?: (patch: CachePatchNotice) => void;
  cacheDisabledWipe?: (
    generation: number,
    disableCache: boolean,
    reason?: CacheDisableReason,
  ) => void;
  ended: (reason: TerminalWipeReason, fromSiblingTab: boolean, remoteGeneration?: number) => void;
  roleChanged?: (role: SyncRole) => void;
}

export interface SyncLeaderCoordinatorOptions {
  readonly userID: string;
  readonly tabID?: string;
  readonly getTabID?: () => string;
  readonly connect?: EventStreamConnect;
  readonly locks?: LockManagerLike | null;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly windowTarget?: PageLifecycleWindowTarget | null;
  readonly documentTarget?: PageLifecycleDocumentTarget | null;
  readonly getCacheStore?: () => UserCacheStore | null;
  /** Must be injected together with `getCacheStore` for isolated hosts. */
  readonly subscribeCacheStore?: (listener: (store: UserCacheStore | null) => void) => () => void;
  readonly onRoleChange?: (role: SyncRole | null) => void;
  readonly onCloseExternalHandles?: () => void;
  readonly resumeMetaTimeoutMs?: number;
  readonly listener: SyncCoordinatorListener;
}

export interface SyncLeaderCoordinator {
  readonly userID: string;
  readonly tabID: string;
  readonly lockName: string;
  readonly channelName: string;
  start(): void;
  stop(): void;
  getRole(): SyncRole;
  isLeader(): boolean;
  getLastEventID(): string | undefined;
  setLastEventID(id: string | undefined): void;
  didLastConnectSendEventID(): boolean;
  broadcastCachePatch(patch: CachePatchNotice): void;
  broadcastCacheDisabledWipe(
    generation: number,
    disableCache?: boolean,
    reason?: CacheDisableReason,
  ): void;
}

const isNumericId = (v: string | undefined): v is string => Boolean(v && /^\d+$/u.test(v));
const safeTry = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* ignore */
  }
};

export function createSyncLeaderCoordinator(
  options: SyncLeaderCoordinatorOptions,
): SyncLeaderCoordinator {
  const {
    userID,
    listener,
    connect = connectEvents,
    createBroadcastChannel = defaultCreateBroadcastChannel,
    getCacheStore = getActiveUserCacheStore,
    onCloseExternalHandles,
    resumeMetaTimeoutMs = SIGN_OUT_WIPE_TIMEOUT_MS,
  } = options;

  const resolveTabID = () => options.getTabID?.() ?? options.tabID ?? getLocalTabID();
  const lockName = syncLeaderLockName(userID);
  const channelName = syncBroadcastChannelName(userID);
  const locks =
    options.locks !== undefined
      ? options.locks
      : typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.locks
        ? (navigator.locks as LockManagerLike)
        : null;
  const win =
    options.windowTarget !== undefined
      ? options.windowTarget
      : typeof window !== 'undefined'
        ? (window as unknown as PageLifecycleWindowTarget)
        : null;
  const doc =
    options.documentTarget !== undefined
      ? options.documentTarget
      : typeof document !== 'undefined'
        ? (document as unknown as PageLifecycleDocumentTarget)
        : null;
  const manageGlobalRole =
    options.onRoleChange === undefined &&
    options.tabID === undefined &&
    options.getTabID === undefined &&
    options.getCacheStore === undefined &&
    options.subscribeCacheStore === undefined;

  let started = false;
  let stopped = false;
  let suspended = false;
  let role: SyncRole = 'follower';
  let epoch = 0;
  let leaderStatus: ConnectionStatus = 'connecting';
  let leaderLatestSeq: string | undefined;
  const lastEventIDRef: { current: string | undefined } = { current: undefined };
  let lastConnectSentEventID = false;
  let hasOpenedOnce = false;
  let needsResumeCatchUp = false;
  let hasPreSuspendSnapshot = false;
  let preSuspendTerminalGen = 0;
  let preSuspendCacheDisabledGen = 0;

  let syncCh: BroadcastChannelLike | null = null;
  let authCh: BroadcastChannelLike | null = null;
  let stopStream: (() => void) | null = null;
  let releaseLock: (() => void) | null = null;
  let pendingAbort: AbortController | null = null;
  let unsubStoreWipe: (() => void) | null = null;
  let unsubActiveStore: (() => void) | null = null;

  const stale = (e: number) => stopped || suspended || e !== epoch;

  const notifyRole = (next: SyncRole | null) => {
    if (options.onRoleChange) {
      options.onRoleChange(next);
    } else if (manageGlobalRole) {
      setSyncLeaderRole(userID, next);
    }
  };

  const setRole = (next: SyncRole) => {
    notifyRole(next);
    if (role === next) return;
    role = next;
    listener.roleChanged?.(next);
  };

  const postSync = (msg: SyncChannelMessage) => {
    if (syncCh) safeTry(() => syncCh!.postMessage(msg));
  };

  const trackEventID = (ev: EventSourceMessage) => {
    if (ev.event === 'resync.required') lastEventIDRef.current = undefined;
    else if (isNumericId(ev.id)) lastEventIDRef.current = ev.id;
  };

  const releaseResources = () => {
    if (pendingAbort) {
      pendingAbort.abort();
      pendingAbort = null;
    }
    if (stopStream) {
      const s = stopStream;
      stopStream = null;
      s();
    }
    if (releaseLock) {
      const r = releaseLock;
      releaseLock = null;
      r();
    }
  };

  const closeChannels = () => {
    for (const ch of [syncCh, authCh]) {
      if (!ch) continue;
      ch.onmessage = null;
      safeTry(() => ch.close());
    }
    syncCh = authCh = null;
  };

  const teardownAll = () => {
    epoch += 1;
    doc?.removeEventListener('freeze', onSuspend);
    doc?.removeEventListener('resume', onResume);
    win?.removeEventListener('pagehide', onSuspend);
    win?.removeEventListener('pageshow', onPageShow);
    unsubActiveStore?.();
    unsubStoreWipe?.();
    unsubActiveStore = unsubStoreWipe = null;
    releaseResources();
    closeChannels();
    setRole('suspended');
    notifyRole(null);
  };

  const terminate = (
    reason: TerminalWipeReason,
    fromSiblingTab: boolean,
    remoteGeneration?: number,
  ) => {
    if (stopped) return;
    stopped = true;
    teardownAll();
    listener.status('closed');
    listener.ended(reason, fromSiblingTab, remoteGeneration);
  };

  const onMessage = (raw: unknown) => {
    if (stopped || suspended || typeof raw !== 'object' || raw === null) return;
    const msg = raw as SyncChannelMessage;
    const currentTabID = resolveTabID();
    if (typeof msg.type !== 'string' || ('tabID' in msg && msg.tabID === currentTabID)) return;

    if (msg.type === 'follower.hello') {
      if (role === 'leader') {
        postSync({
          type: 'leader.state',
          tabID: currentTabID,
          status: leaderStatus,
          latestSeq: leaderLatestSeq,
          lastEventID: lastEventIDRef.current,
        });
      }
      return;
    }
    if (msg.type === 'cache.disabled_wipe') {
      if (msg.userID === userID) {
        if (msg.reason !== undefined) {
          listener.cacheDisabledWipe?.(msg.generation, msg.disableCache ?? true, msg.reason);
        } else {
          listener.cacheDisabledWipe?.(msg.generation, msg.disableCache ?? true);
        }
      }
      return;
    }
    if (msg.type === 'auth.terminal_wipe') {
      if (msg.userID === userID) terminate(msg.reason, true, msg.generation);
      return;
    }
    if (role !== 'follower') return;

    if (msg.type === 'leader.state') {
      const prevId = lastEventIDRef.current;
      const prevSeq = leaderLatestSeq;
      const nextId = isNumericId(msg.lastEventID)
        ? msg.lastEventID
        : isNumericId(msg.latestSeq)
          ? msg.latestSeq
          : undefined;
      if (nextId !== undefined) lastEventIDRef.current = nextId;
      if (msg.latestSeq !== undefined) leaderLatestSeq = msg.latestSeq;
      if (msg.status === 'connected' || msg.latestSeq !== undefined || nextId !== undefined)
        hasOpenedOnce = true;
      listener.status(msg.status);
      if (needsResumeCatchUp) {
        needsResumeCatchUp = false;
        if (
          prevId === undefined ||
          nextId !== prevId ||
          (msg.latestSeq !== undefined && msg.latestSeq !== prevSeq)
        ) {
          const seq = parseLatestSeq(msg.latestSeq ?? null);
          listener.opened(true, seq !== undefined ? { latestSeq: seq } : undefined, 'follower');
        }
      }
    } else if (msg.type === 'sse.status') {
      listener.status(msg.status);
    } else if (msg.type === 'sse.opened') {
      hasOpenedOnce = true;
      needsResumeCatchUp = false;
      if (msg.latestSeq !== undefined) {
        leaderLatestSeq = msg.latestSeq;
        if (!lastEventIDRef.current && isNumericId(msg.latestSeq))
          lastEventIDRef.current = msg.latestSeq;
      }
      listener.status('connected');
      const seq = parseLatestSeq(msg.latestSeq ?? null);
      listener.opened(
        msg.reconnected,
        seq !== undefined ? { latestSeq: seq } : undefined,
        'follower',
      );
    } else if (msg.type === 'sse.event') {
      trackEventID(msg.event);
      listener.event(msg.event, 'follower');
    } else if (msg.type === 'cache.patched') {
      listener.cachePatched?.(msg.patch);
    }
  };

  const openChannels = () => {
    if (!syncCh && (syncCh = createBroadcastChannel(channelName)))
      syncCh.onmessage = (e) => onMessage(e.data);
    if (!authCh && (authCh = createBroadcastChannel(AUTH_BROADCAST_CHANNEL)))
      authCh.onmessage = (e) => onMessage(e.data);
  };

  const attachStoreWipe = (nextStore?: UserCacheStore | null) => {
    unsubStoreWipe?.();
    unsubStoreWipe = null;
    const store = nextStore !== undefined ? nextStore : getCacheStore();
    if (store?.userID !== userID) return;
    if (suspended) {
      store.close();
      return;
    }
    unsubStoreWipe = store.subscribeTerminalWipe((gen) => terminate('sibling_wipe', true, gen));
  };

  const startLeader = (e: number) => {
    if (stale(e)) return;
    setRole('leader');
    const reconnectOnOpen = hasOpenedOnce || needsResumeCatchUp;
    needsResumeCatchUp = false;
    leaderStatus = reconnectOnOpen ? 'reconnecting' : 'connecting';
    listener.status(leaderStatus);
    postSync({ type: 'sse.status', tabID: resolveTabID(), status: leaderStatus });

    const wrappedConnect: EventStreamConnect = (connection) => {
      lastConnectSentEventID = Boolean(connection.lastEventID);
      return connect(connection);
    };

    stopStream = startEventStream(
      wrappedConnect,
      {
        status(next) {
          if (stale(e)) return;
          leaderStatus = next;
          postSync({ type: 'sse.status', tabID: resolveTabID(), status: next });
          listener.status(next);
        },
        opened(reconnected, info) {
          if (stale(e)) return;
          hasOpenedOnce = true;
          leaderStatus = 'connected';
          leaderLatestSeq = info?.latestSeq !== undefined ? info.latestSeq.toString(10) : undefined;
          if (!lastEventIDRef.current && leaderLatestSeq) lastEventIDRef.current = leaderLatestSeq;
          postSync({
            type: 'sse.opened',
            tabID: resolveTabID(),
            reconnected,
            latestSeq: leaderLatestSeq,
          });
          listener.opened(reconnected, info, 'leader');
        },
        event(ev) {
          if (stale(e)) return;
          trackEventID(ev);
          postSync({ type: 'sse.event', tabID: resolveTabID(), event: ev });
          listener.event(ev, 'leader');
        },
        ended(reason?: StreamEndReason) {
          if (!stale(e)) terminate(reason ?? 'stream_auth_error', false);
        },
      },
      {
        initialLastEventID: lastEventIDRef.current,
        initialReconnected: reconnectOnOpen,
        lastEventIDRef,
      },
    );
  };

  const enterElection = () => {
    if (stopped || suspended) return;
    const e = (epoch += 1);
    attachStoreWipe();
    if (!locks) {
      startLeader(e);
      return;
    }

    setRole('follower');
    const abort = new AbortController();
    pendingAbort = abort;
    void locks
      .request(lockName, { mode: 'exclusive', signal: abort.signal }, (lock) => {
        if (pendingAbort === abort) pendingAbort = null;
        if (!lock || stale(e)) return;
        return new Promise<void>((res) => {
          releaseLock = res;
          startLeader(e);
        });
      })
      .catch((err) => {
        if (pendingAbort === abort) pendingAbort = null;
        const isAbort =
          typeof err === 'object' &&
          err !== null &&
          (err as { name?: unknown }).name === 'AbortError';
        if (!stale(e) && !isAbort) startLeader(e);
      });
    postSync({ type: 'follower.hello', tabID: resolveTabID() });
  };

  const onSuspend = () => {
    if (stopped || suspended) return;
    suspended = true;
    epoch += 1;
    hasPreSuspendSnapshot = false;
    const store = getCacheStore();
    if (store?.userID === userID) {
      const s = store.getStats();
      if (s.generationSynced) {
        hasPreSuspendSnapshot = true;
        preSuspendTerminalGen = s.terminalWipeGeneration;
        preSuspendCacheDisabledGen = s.cacheDisabledGeneration;
      }
      store.close();
    }
    if (manageGlobalRole) closeExternalHandles();
    if (onCloseExternalHandles) safeTry(onCloseExternalHandles);
    releaseResources();
    closeChannels();
    setRole('suspended');
  };

  const onResume = () => {
    if (stopped || !suspended) return;
    suspended = false;
    needsResumeCatchUp = true;
    const e = (epoch += 1);
    openChannels();

    const store = getCacheStore();
    if (hasPreSuspendSnapshot && store?.userID === userID) {
      void new Promise<Awaited<ReturnType<UserCacheStore['readPersistedMeta']>> | null>((res) => {
        let done = false;
        const fin = (v: Awaited<ReturnType<UserCacheStore['readPersistedMeta']>> | null) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          res(v);
        };
        const t = setTimeout(() => fin(null), Math.max(0, resumeMetaTimeoutMs));
        void store.readPersistedMeta().then(fin, () => fin(null));
      }).then((meta) => {
        if (stale(e)) return;
        if (meta && meta.terminalWipeGeneration > preSuspendTerminalGen) {
          terminate('bfcache_terminal_wipe', true, meta.terminalWipeGeneration);
          return;
        }
        if (meta && meta.cacheDisabledGeneration > preSuspendCacheDisabledGen) {
          listener.cacheDisabledWipe?.(meta.cacheDisabledGeneration, true);
        }
        enterElection();
      });
      return;
    }
    enterElection();
  };

  const onPageShow = (ev: PageTransitionEventLike) => {
    if (ev?.persisted || suspended) onResume();
  };

  return {
    userID,
    get tabID() {
      return resolveTabID();
    },
    lockName,
    channelName,
    start() {
      if (started || stopped) return;
      started = true;
      doc?.addEventListener('freeze', onSuspend);
      doc?.addEventListener('resume', onResume);
      win?.addEventListener('pagehide', onSuspend);
      win?.addEventListener('pageshow', onPageShow);
      if (options.subscribeCacheStore) {
        unsubActiveStore = options.subscribeCacheStore(attachStoreWipe);
      } else if (options.getCacheStore === undefined) {
        unsubActiveStore = subscribeActiveUserCacheStore(attachStoreWipe);
      }
      openChannels();
      enterElection();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      teardownAll();
    },
    getRole: () => role,
    isLeader: () => role === 'leader',
    getLastEventID: () => lastEventIDRef.current,
    setLastEventID(id) {
      if (id === undefined) lastEventIDRef.current = undefined;
      else if (isNumericId(id)) lastEventIDRef.current = id;
    },
    didLastConnectSendEventID: () => lastConnectSentEventID,
    broadcastCachePatch(patch) {
      if (!stopped && !suspended && role === 'leader')
        postSync({ type: 'cache.patched', tabID: resolveTabID(), patch });
    },
    broadcastCacheDisabledWipe(generation, disableCache = true, reason) {
      if (!stopped && !suspended)
        postSync({
          type: 'cache.disabled_wipe',
          tabID: resolveTabID(),
          userID,
          generation,
          disableCache,
          ...(reason !== undefined ? { reason } : {}),
        });
    },
  };
}
