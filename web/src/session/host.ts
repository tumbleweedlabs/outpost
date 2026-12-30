import { hashKey } from '@tanstack/react-query';
import type { Middleware } from 'openapi-fetch';
import { extractRequestPath } from '../api/request-path';
import { createConditionalETagMiddleware } from '../cache/etag-middleware';
import type {
  CacheDisabledWipeBroadcast,
  TerminalWipeBroadcast,
  TerminalWipeInFlightMap,
  TerminalWipeReason,
  TerminalWipeResult,
} from '../cache/terminal-wipe';
import {
  CACHE_DB_PREFIX,
  ETAG_LOOKUP_TIMEOUT_MS,
  HYDRATION_GATE_TIMEOUT_MS,
  SIGN_OUT_WIPE_TIMEOUT_MS,
  type CacheApp,
  type CacheRecord,
  type CacheRecordInput,
  type QuerySnapshot,
  type UserCacheStore,
} from '../cache/types';
import type { WarmupScheduler } from '../cache/warmup';
import type { CoreWarmupApp, WarmupDispatcherLike } from '../cache/warmup-types';
import type { BroadcastChannelFactory } from '../lib/broadcast-channel';
import type { WorkspaceEventDispatcher } from '../realtime/dispatcher';
import type { ConnectionStatus } from '../realtime/events';
import type {
  PageLifecycleDocumentTarget,
  PageLifecycleWindowTarget,
  PageTransitionEventLike,
} from '../realtime/sync-leader';
import { browserPlatformAdapter } from './browser-platform-adapter';
import { isQueryPersistenceSuppressed } from './query-persistence-suppression';
import type {
  BrowserPlatformPort,
  CacheDisableReason,
  CacheRecordRef,
  CacheRevision,
  ClearDeviceCacheOptions,
  CreateWorkspaceSessionHostOptions,
  OpenWorkspaceSessionOptions,
  RuntimeEnginePort,
  SessionPolicyInput,
  SessionRuntimeModule,
  SessionSnapshot,
  StorageLike,
  StorageParticipant,
  SyncRole,
  TerminateSessionOptions,
  WorkspaceSession,
  WorkspaceSessionCache,
  WorkspaceSessionHost,
} from './ports';

export const AUTH_BROADCAST_CHANNEL = 'outpost:auth';
export const NOTE_RECOVERY_DB_NAME = 'outpost-note-recovery';
export const syncBroadcastChannelName = (userID: string) => `outpost:sync:${userID}`;
export const syncLeaderLockName = (userID: string) => `outpost:sync-leader:${userID}`;

const EXCLUDED_AUTH_PATH_RE =
  /^\/api\/v1\/(?:auth\/(?:login(?:\/totp)?|setup|register|logout|oidc(?:\/|$)|password-reset(?:\/|$)|reset(?:\/|$)|mobile-pairing(?:\/|$))|public(?:\/|$)|meta(?:\/|$))/;

const NON_TERMINAL_401_CODES = new Set([
  'invalid_credentials',
  'invalid_mfa_code',
  'invalid_mfa_challenge',
  'invalid_pairing_code',
  'oidc_invalid_identity',
  'share_locked',
]);

const SHARED_STORAGE_KEYS = new Set([
  'outpost.emoji.recents.v1',
  'outpost.emoji.skinTone.v1',
  'outpost.notes.split',
  'outpost.contacts.split',
  'outpost.shell',
]);

const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;

export interface ClearUserLocalStorageOptions {
  /** Also remove shared browser-wide layout/emoji keys (default true). Set false on personal-device sign-out. */
  readonly includeSharedKeys?: boolean;
  /** Also clear in-memory note recovery drafts (default false; true on sign-out and manual cache clear). */
  readonly clearMemoryDrafts?: boolean;
}

export function isUserIdentifyingStorageKey(
  key: string,
  userID: string,
  includeSharedKeys = true,
): boolean {
  if (
    Boolean(userID) &&
    (key.endsWith(`.${userID}`) || key.endsWith(`:${userID}`)) &&
    (key.startsWith('outpost.') || key.startsWith('outpost:'))
  ) {
    return true;
  }
  if (!includeSharedKeys) return false;
  return SHARED_STORAGE_KEYS.has(key) || key.startsWith('outpost.mail.split.');
}

function isExcludedUnauthorizedPath(path: string): boolean {
  return !path.startsWith('/api/v1/') || EXCLUDED_AUTH_PATH_RE.test(path);
}

async function isNonTerminalCredential401(response: Response): Promise<boolean> {
  const ct = response.headers.get('Content-Type')?.toLowerCase() ?? '';
  if (!ct.includes('json')) return false;
  try {
    const body = (await response.clone().json()) as { code?: unknown } | null;
    return typeof body?.code === 'string' && NON_TERMINAL_401_CODES.has(body.code);
  } catch {
    return false;
  }
}

function clearStorageKeys(
  storage: StorageLike | null,
  userID: string,
  includeSharedKeys: boolean,
): void {
  if (!storage) return;
  try {
    for (let i = storage.length - 1; i >= 0; i -= 1) {
      const k = storage.key(i);
      if (k !== null && isUserIdentifyingStorageKey(k, userID, includeSharedKeys)) {
        storage.removeItem(k);
      }
    }
  } catch {
    /* ignore */
  }
}

function postBroadcastOnce(
  factory: BroadcastChannelFactory,
  channelName: string,
  payload: TerminalWipeBroadcast | CacheDisabledWipeBroadcast,
): void {
  const ch = factory(channelName);
  if (!ch) return;
  try {
    ch.postMessage(payload);
  } catch {
    /* ignore */
  } finally {
    try {
      ch.close();
    } catch {
      /* ignore */
    }
  }
}

function createLifecycleTargets(platform: BrowserPlatformPort): {
  windowTarget: PageLifecycleWindowTarget;
  documentTarget: PageLifecycleDocumentTarget;
} {
  const winUnsubs = new Map<string, Map<(ev: PageTransitionEventLike) => void, () => void>>();
  const docUnsubs = new Map<string, Map<() => void, () => void>>();

  return {
    windowTarget: {
      addEventListener(type, listener) {
        let map = winUnsubs.get(type);
        if (!map) {
          map = new Map();
          winUnsubs.set(type, map);
        }
        if (map.has(listener)) return;
        map.set(listener, platform.subscribeLifecycle(type, listener));
      },
      removeEventListener(type, listener) {
        const map = winUnsubs.get(type);
        const unsub = map?.get(listener);
        if (!unsub) return;
        map!.delete(listener);
        unsub();
      },
    },
    documentTarget: {
      addEventListener(type, listener) {
        let map = docUnsubs.get(type);
        if (!map) {
          map = new Map();
          docUnsubs.set(type, map);
        }
        if (map.has(listener)) return;
        map.set(listener, platform.subscribeLifecycle(type, listener));
      },
      removeEventListener(type, listener) {
        const map = docUnsubs.get(type);
        const unsub = map?.get(listener);
        if (!unsub) return;
        map!.delete(listener);
        unsub();
      },
    },
  };
}

/**
 * Internal bridge shared with legacy `cache/active-store.ts` (deleted in #1679)
 * and `session/test-helpers.ts` so old and new callers observe one live state.
 */
export interface WorkspaceSessionHostBridge {
  setBrowserCachePolicy(userID: string, allowed: boolean): void;
  clearBrowserCachePolicy(userID?: string): void;
  clearUserLocalStorage(userID: string, options?: ClearUserLocalStorageOptions): void;
  observePreOpenApiSeq(userID: string, seq: bigint): void;
  consumePreOpenApiSeq(userID: string): bigint | undefined;
  closeExternalHandles(): void;
  getActiveStore(): UserCacheStore | null;
  bindActiveStore(store: UserCacheStore | null): void;
  clearActiveStore(userID?: string): void;
  subscribeActiveStore(listener: (store: UserCacheStore | null) => void): () => void;
  setSyncLeaderRole(userID: string, role: SyncRole | null): void;
  isSyncLeaderForUser(userID: string): boolean;
  registerSessionWipeTrigger(
    userID: string,
    trigger: (reason: string) => Promise<void>,
  ): () => void;
  setSSETokenHealthy(token: symbol, healthy: boolean): void;
}

const hostBridges = new WeakMap<WorkspaceSessionHost, WorkspaceSessionHostBridge>();

export function getWorkspaceSessionHostBridge(
  host: WorkspaceSessionHost,
): WorkspaceSessionHostBridge {
  const bridge = hostBridges.get(host);
  if (!bridge) {
    throw new Error('Unknown WorkspaceSessionHost instance');
  }
  return bridge;
}

const defaultRuntimeEngine: RuntimeEnginePort = {
  loadRuntime: () => import('./runtime'),
};

interface DisableFence {
  readonly reason: CacheDisableReason;
  readonly capsUpdatedAt: number;
  readonly prefsUpdatedAt: number;
}

function isStrongerFence(current: CacheDisableReason, incoming: CacheDisableReason): boolean {
  if (current === 'shared_device') return true;
  if (current === 'admin_disabled' && incoming === 'user_disabled') return true;
  return false;
}

/**
 * Creates an isolated tab-scoped `WorkspaceSessionHost` owning tab identity,
 * server clock offset, SSE health, storage participants, unified HTTP
 * middleware, declarative cache policy fencing, and bounded terminal wipes.
 */
export function createWorkspaceSessionHost(
  options: CreateWorkspaceSessionHostOptions = {},
): WorkspaceSessionHost {
  const platform = options.platform ?? browserPlatformAdapter;
  const runtimeEngine = options.runtimeEngine ?? defaultRuntimeEngine;
  const defaultWipeTimeoutMs = options.wipeTimeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
  const etagLookupTimeoutMs = options.etagLookupTimeoutMs ?? ETAG_LOOKUP_TIMEOUT_MS;

  let tabID = options.initialTabID || platform.randomUUID();
  let serverClockOffsetMs = 0;
  const healthySSETokens = new Set<symbol>();
  const participants = new Set<StorageParticipant>();
  const sessionsByUser = new Map<string, WorkspaceSession>();
  const sessionPolicySync = new Map<string, (allowed: boolean) => void>();
  const sessionRoleSync = new Map<string, (role: SyncRole | null) => void>();
  let activeSessionUserID: string | null = null;
  const inFlightWipesByUser: TerminalWipeInFlightMap = new Map();
  const hydratedUsers = new Set<string>();
  const preOpenMinSeqByUser = new Map<string, bigint>();

  let activeStore: UserCacheStore | null = null;
  const storeListeners = new Set<(store: UserCacheStore | null) => void>();
  const syncRoleByUser = new Map<string, SyncRole>();
  const browserCacheAllowedByUser = new Map<string, boolean>();
  let activePolicyUserID: string | null = null;
  const externalSessionWipeTriggers = new Map<string, (reason: string) => Promise<void>>();

  function getTabID(): string {
    return tabID;
  }

  function rotateTabID(nextTabID?: string): string {
    tabID = nextTabID && nextTabID.length > 0 ? nextTabID : platform.randomUUID();
    return tabID;
  }

  function observeServerDate(rawDate: string | null | undefined, nowMs?: number): void {
    if (!rawDate) return;
    const parsed = Date.parse(rawDate);
    if (Number.isFinite(parsed)) {
      serverClockOffsetMs = parsed - (nowMs ?? platform.now());
    }
  }

  function getServerClockOffsetMs(): number {
    return serverClockOffsetMs;
  }

  function isSSEHealthy(): boolean {
    return healthySSETokens.size > 0;
  }

  function setSSETokenHealthy(token: symbol, healthy: boolean): void {
    if (healthy) healthySSETokens.add(token);
    else healthySSETokens.delete(token);
  }

  function bindActiveStore(store: UserCacheStore | null): void {
    if (activeStore === store) return;
    activeStore = store;
    for (const listener of [...storeListeners]) {
      if (storeListeners.has(listener)) listener(store);
    }
  }

  function clearActiveStore(userID?: string): void {
    if (userID !== undefined && activeStore?.userID !== userID) return;
    bindActiveStore(null);
  }

  function subscribeActiveStore(listener: (store: UserCacheStore | null) => void): () => void {
    storeListeners.add(listener);
    return () => {
      storeListeners.delete(listener);
    };
  }

  function setSyncLeaderRole(userID: string, role: SyncRole | null): void {
    if (role === null) syncRoleByUser.delete(userID);
    else syncRoleByUser.set(userID, role);
    sessionRoleSync.get(userID)?.(role);
  }

  function isSyncLeaderForUser(userID: string): boolean {
    const role = syncRoleByUser.get(userID);
    return role === undefined || role === 'leader';
  }

  function setBrowserCachePolicy(userID: string, allowed: boolean): void {
    activePolicyUserID = userID;
    browserCacheAllowedByUser.set(userID, allowed);
    sessionPolicySync.get(userID)?.(allowed);
  }

  function clearBrowserCachePolicy(userID?: string): void {
    if (userID === undefined) {
      browserCacheAllowedByUser.clear();
      activePolicyUserID = null;
    } else {
      browserCacheAllowedByUser.delete(userID);
      if (activePolicyUserID === userID) activePolicyUserID = null;
    }
  }

  function isPersistentBrowserStorageAllowed(userID?: string): boolean {
    if (userID !== undefined && userID !== '') {
      const explicit = browserCacheAllowedByUser.get(userID);
      if (explicit !== undefined) return explicit;
      if (activeStore?.userID === userID && activeStore.isDisabled()) return false;
      return true;
    }
    const activeUID = activeSessionUserID ?? activePolicyUserID;
    if (activeUID !== null) {
      const explicit = browserCacheAllowedByUser.get(activeUID);
      if (explicit !== undefined) return explicit;
    }
    if (activeStore?.isDisabled()) return false;
    return true;
  }

  function observePreOpenApiSeq(userID: string, seq: bigint): void {
    const prev = preOpenMinSeqByUser.get(userID);
    if (prev === undefined || seq < prev) preOpenMinSeqByUser.set(userID, seq);
  }

  function consumePreOpenApiSeq(userID: string): bigint | undefined {
    const seq = preOpenMinSeqByUser.get(userID);
    preOpenMinSeqByUser.delete(userID);
    return seq;
  }

  function registerStorageParticipant(participant: StorageParticipant): () => void {
    participants.add(participant);
    return () => {
      participants.delete(participant);
    };
  }

  function hasPersistentParticipants(): boolean {
    for (const p of participants) {
      if (typeof p.clearPersistent === 'function') return true;
    }
    return false;
  }

  function clearLocalAndMemoryParticipants(
    userID: string,
    opts?: ClearUserLocalStorageOptions,
  ): void {
    const includeSharedKeys = opts?.includeSharedKeys ?? true;
    const clearMemoryDrafts = opts?.clearMemoryDrafts ?? false;
    clearStorageKeys(platform.localStorage, userID, includeSharedKeys);
    for (const participant of [...participants]) {
      if (!participants.has(participant) || !participant.clearMemory) continue;
      try {
        participant.clearMemory(userID, { includeSharedKeys, clearMemoryDrafts });
      } catch {
        /* ignore */
      }
    }
  }

  function closeParticipantHandles(): void {
    for (const participant of [...participants]) {
      if (!participants.has(participant) || !participant.closeHandles) continue;
      try {
        participant.closeHandles();
      } catch {
        /* ignore */
      }
    }
  }

  async function clearPersistentParticipants(
    userID: string,
    opts: { readonly skipIfAbsent: boolean },
  ): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    for (const participant of [...participants]) {
      if (!participants.has(participant) || !participant.clearPersistent) continue;
      try {
        const res = participant.clearPersistent(userID, opts);
        if (res && typeof (res as Promise<void>).then === 'function') {
          tasks.push((res as Promise<void>).catch(() => undefined));
        }
      } catch {
        /* ignore */
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function raceRuntime(timeoutMs: number): Promise<SessionRuntimeModule | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (rt: SessionRuntimeModule | null) => {
        if (settled) return;
        settled = true;
        platform.clearTimeout(timer);
        resolve(rt);
      };
      const timer = platform.setTimeout(() => finish(null), Math.max(0, timeoutMs));
      void runtimeEngine.loadRuntime().then(finish, () => finish(null));
    });
  }

  function getSession(userID?: string): WorkspaceSession | null {
    if (userID !== undefined && userID !== '') {
      return sessionsByUser.get(userID) ?? null;
    }
    if (activeSessionUserID !== null) {
      return sessionsByUser.get(activeSessionUserID) ?? null;
    }
    return null;
  }

  async function terminateUser(
    userID: string,
    reason: TerminalWipeReason,
    opts?: TerminateSessionOptions,
  ): Promise<boolean> {
    const session = sessionsByUser.get(userID);
    if (session) {
      await session.terminate(reason, opts);
      return true;
    }
    const trigger = externalSessionWipeTriggers.get(userID);
    if (trigger) {
      await trigger(reason);
      return true;
    }
    return false;
  }

  async function wipeOnColdUnauthorized(): Promise<string[]> {
    let names: readonly string[] | null = null;
    try {
      names = await platform.listDatabaseNames();
    } catch {
      return [];
    }
    if (!names) return [];
    const hasOutpostDB = names.some(
      (name) => name === NOTE_RECOVERY_DB_NAME || name.startsWith(CACHE_DB_PREFIX),
    );
    if (!hasOutpostDB) return [];

    let rt: SessionRuntimeModule;
    try {
      rt = await runtimeEngine.loadRuntime();
    } catch {
      return [];
    }

    return rt.wipeAllCachedUsersOnColdUnauthorized({
      indexedDB: platform.indexedDB,
      listDatabaseNames: async () => names,
      wipePersistentStore: (uid) =>
        rt.wipeUserCacheStore(uid, {
          terminal: true,
          indexedDB: platform.indexedDB,
          estimateStorage: () => platform.estimateStorage(),
          now: () => platform.now(),
        }),
      createBroadcastChannel: platform.createBroadcastChannel,
      timeoutMs: defaultWipeTimeoutMs,
      getTabID,
      getStore: (uid) => (activeStore?.userID === uid ? activeStore : null),
      clearLocalStorage: (uid, opts) => clearLocalAndMemoryParticipants(uid, opts),
      closeExternalHandles: closeParticipantHandles,
      isPersistentStorageAllowed: (uid) => isPersistentBrowserStorageAllowed(uid),
      clearActiveStore: (uid) => clearActiveStore(uid),
      inFlightByUser: inFlightWipesByUser,
    });
  }

  function createHttpMiddleware(): Middleware {
    const etagMiddleware = createConditionalETagMiddleware({
      getStore: () => activeStore,
      getActiveUserID: () =>
        activeSessionUserID ?? activePolicyUserID ?? activeStore?.userID ?? null,
      isLeader: (userID) => isSyncLeaderForUser(userID),
      onObserveLatestSeq: (userID, seq) => observePreOpenApiSeq(userID, seq),
      lookupTimeoutMs: etagLookupTimeoutMs,
    });

    return {
      onRequest(params) {
        return etagMiddleware.onRequest?.(params);
      },

      async onResponse(params) {
        const { request, response } = params;
        // Observe server Date header unconditionally before any GET-only or 401 early return.
        observeServerDate(response.headers.get('Date'));

        if (response.status === 401) {
          void etagMiddleware.onError?.({
            ...params,
            error: new Error('Unauthorized'),
          } as Parameters<NonNullable<Middleware['onError']>>[0]);

          const path = extractRequestPath(request.url);
          if (isExcludedUnauthorizedPath(path)) return undefined;
          if (await isNonTerminalCredential401(response)) return undefined;

          const activeSession = getSession();
          if (activeSession) {
            void activeSession.terminate('http_401').catch(() => undefined);
          } else if (activePolicyUserID && externalSessionWipeTriggers.has(activePolicyUserID)) {
            void terminateUser(activePolicyUserID, 'http_401').catch(() => undefined);
          } else {
            void wipeOnColdUnauthorized().catch(() => undefined);
          }
          return undefined;
        }

        return etagMiddleware.onResponse?.(params);
      },

      onError(params) {
        return etagMiddleware.onError?.(params);
      },
    };
  }

  function openSession(openOpts: OpenWorkspaceSessionOptions): WorkspaceSession {
    const {
      userID,
      initialActiveApp = null,
      isSharedDevice = false,
      transport,
      hydrationTimeoutMs = HYDRATION_GATE_TIMEOUT_MS,
      onLocalCleanup,
      onEndSession,
    } = openOpts;

    const existing = sessionsByUser.get(userID);
    if (existing) existing.dispose();

    const sessionToken = Symbol(`workspace-session:${userID}`);
    const sseHealthToken = Symbol(`workspace-sse:${userID}`);

    let disposed = false;
    let started = false;
    let sharedDeviceLocked = isSharedDevice;
    let activeApp: CoreWarmupApp | null = initialActiveApp;
    let lastNavKey: string | undefined;

    let store: UserCacheStore | null = activeStore?.userID === userID ? activeStore : null;
    let loadedRuntime: SessionRuntimeModule | null = null;
    let dispatcher: WorkspaceEventDispatcher | null = null;
    let warmup: WarmupScheduler | null = null;
    let warmupLoadFailed = false;
    let warmupBootCleanup: (() => void) | null = null;
    let warmupOnlineUnsub: (() => void) | null = null;

    let runController: AbortController | null = null;
    let detachPersistence: (() => void) | null = null;
    let detachPreLeaderTracker: (() => void) | null = null;
    let hasUnpersistedPreLeaderQueries = false;
    let unsubDispatcherStatus: (() => void) | null = null;
    let unsubDispatcherRole: (() => void) | null = null;
    let hydrationGateTimer: ReturnType<typeof setTimeout> | null = null;
    let runtimeRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let dispatcherRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let onlineUnsub: (() => void) | null = null;

    let cacheWiped = false;
    let cacheWasOn = false;
    let pendingDisableWipe: Promise<unknown> | null = null;
    let disableFence: DisableFence | null = null;
    let latestPolicy: SessionPolicyInput | null = null;
    let latestPolicyUpdatedAt = { capsUpdatedAt: 0, prefsUpdatedAt: 0 };
    let userReenableRequested = false;
    let reenableSeq = 0;

    activeSessionUserID = userID;

    if (isSharedDevice) {
      browserCacheAllowedByUser.set(userID, false);
      activePolicyUserID = userID;
      if (store) store.setDisabled(true);
    }

    let storageAllowed = !sharedDeviceLocked && (browserCacheAllowedByUser.get(userID) ?? true);
    let role: SyncRole = syncRoleByUser.get(userID) ?? 'follower';
    let connectionStatus: ConnectionStatus = 'connecting';

    const subscribers = new Set<() => void>();
    const roleListeners = new Set<() => void>();
    const noteRefreshListeners = new Set<{
      itemID: string;
      onRefresh: (reconnect: boolean) => void;
      unsubDispatcher?: () => void;
    }>();

    function getSessionStore(): UserCacheStore | null {
      if (store && store.userID === userID) return store;
      if (activeStore && activeStore.userID === userID) return activeStore;
      return null;
    }

    function computeInstantHydrationReady(): boolean {
      if (
        activeApp === null ||
        hydratedUsers.has(userID) ||
        !storageAllowed ||
        !isPersistentBrowserStorageAllowed(userID)
      ) {
        return true;
      }
      const existingStore = getSessionStore();
      if (existingStore) {
        if (existingStore.isDisabled()) return true;
        if (existingStore.getMode() === 'ram-only' && existingStore.getStats().entryCount === 0) {
          return true;
        }
      }
      return platform.indexedDB === null;
    }

    let hydrationReady = computeInstantHydrationReady();

    let snapshot: SessionSnapshot = {
      hydrationReady,
      connectionStatus,
      role,
      storageAllowed,
    };

    function emitSnapshot() {
      if (
        snapshot.hydrationReady === hydrationReady &&
        snapshot.connectionStatus === connectionStatus &&
        snapshot.role === role &&
        snapshot.storageAllowed === storageAllowed
      ) {
        return;
      }
      snapshot = { hydrationReady, connectionStatus, role, storageAllowed };
      for (const listener of [...subscribers]) {
        if (subscribers.has(listener)) listener();
      }
    }

    function setHydrationReady(next: boolean) {
      if (hydrationReady === next) return;
      hydrationReady = next;
      emitSnapshot();
    }

    function setConnectionStatus(next: ConnectionStatus) {
      if (connectionStatus === next) return;
      connectionStatus = next;
      emitSnapshot();
    }

    function setRoleState(next: SyncRole) {
      if (role === next) return;
      const wasLeader = role === 'leader';
      role = next;
      emitSnapshot();
      for (const listener of [...roleListeners]) {
        if (roleListeners.has(listener)) listener();
      }
      if (
        !wasLeader &&
        next === 'leader' &&
        hasUnpersistedPreLeaderQueries &&
        started &&
        !disposed &&
        storageAllowed
      ) {
        const currentStore = getSessionStore();
        if (loadedRuntime && currentStore && !currentStore.isDisabled()) {
          hasUnpersistedPreLeaderQueries = false;
          loadedRuntime.flushQueryCacheToStore(transport.queryClient, currentStore, {
            isLeader: () => isLeader(),
          });
        }
      }
    }

    function setStorageAllowedState(allowed: boolean) {
      if (disposed) return;
      const next = sharedDeviceLocked ? false : allowed;
      activePolicyUserID = userID;
      browserCacheAllowedByUser.set(userID, next);
      const currentStore = getSessionStore();
      if (!next && currentStore) currentStore.setDisabled(true);
      if (storageAllowed === next) return;
      storageAllowed = next;
      emitSnapshot();
    }

    function isLeader(): boolean {
      return role === 'leader';
    }

    function clearHydrationTimer() {
      if (hydrationGateTimer !== null) {
        platform.clearTimeout(hydrationGateTimer);
        hydrationGateTimer = null;
      }
    }

    function clearRetryTimers() {
      if (runtimeRetryTimer !== null) {
        platform.clearTimeout(runtimeRetryTimer);
        runtimeRetryTimer = null;
      }
      if (dispatcherRetryTimer !== null) {
        platform.clearTimeout(dispatcherRetryTimer);
        dispatcherRetryTimer = null;
      }
      onlineUnsub?.();
      onlineUnsub = null;
      warmupOnlineUnsub?.();
      warmupOnlineUnsub = null;
    }

    function stopWarmup() {
      warmupOnlineUnsub?.();
      warmupOnlineUnsub = null;
      warmupBootCleanup?.();
      warmupBootCleanup = null;
      warmup?.stop();
      warmup = null;
    }

    function stopRuntimeSubsystems() {
      runController?.abort();
      runController = null;
      clearHydrationTimer();
      clearRetryTimers();
      stopWarmup();
      detachPersistence?.();
      detachPersistence = null;
      detachPreLeaderTracker?.();
      detachPreLeaderTracker = null;
      unsubDispatcherStatus?.();
      unsubDispatcherStatus = null;
      unsubDispatcherRole?.();
      unsubDispatcherRole = null;
      for (const sub of noteRefreshListeners) {
        sub.unsubDispatcher?.();
        sub.unsubDispatcher = undefined;
      }
      if (dispatcher) {
        const d = dispatcher;
        dispatcher = null;
        d.stop();
      }
      setSSETokenHealthy(sseHealthToken, false);
    }

    function releaseHydrationGate(signal?: AbortSignal) {
      clearHydrationTimer();
      if (signal?.aborted || disposed) return;
      hydratedUsers.add(userID);
      setHydrationReady(true);
      if (started && storageAllowed) scheduleWarmupBoot();
    }

    function scheduleWarmupBoot() {
      if (disposed || !started || !storageAllowed || !hydrationReady || !loadedRuntime) return;
      if (warmup || warmupBootCleanup) return;
      const rt = loadedRuntime;
      const signal = runController?.signal;
      let cancelled = false;
      let booted = false;
      let rafId: number | null = null;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let visUnsub: (() => void) | null = null;

      const cleanupTimers = () => {
        visUnsub?.();
        visUnsub = null;
        if (rafId !== null && platform.cancelAnimationFrame) {
          platform.cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (timerId !== null) {
          platform.clearTimeout(timerId);
          timerId = null;
        }
      };

      const myCleanup = () => {
        cancelled = true;
        cleanupTimers();
      };

      const boot = () => {
        if (booted || cancelled || disposed || !started || !storageAllowed || signal?.aborted) {
          return;
        }
        booted = true;
        cleanupTimers();
        warmupOnlineUnsub?.();
        warmupOnlineUnsub = null;
        warmupLoadFailed = false;
        const loadWarmup = runtimeEngine.loadWarmup ?? rt.loadWarmup;
        void loadWarmup()
          .then(({ createWarmupScheduler }) => {
            if (warmupBootCleanup === myCleanup) warmupBootCleanup = null;
            if (cancelled || disposed || !started || !storageAllowed || signal?.aborted) return;
            const warmupDispatcher: WarmupDispatcherLike = {
              isLeader: () => isLeader(),
              subscribeRole: (listener) => {
                roleListeners.add(listener);
                return () => {
                  roleListeners.delete(listener);
                };
              },
              broadcastCachePatch: (patch) => dispatcher?.broadcastCachePatch(patch),
            };
            const scheduler = createWarmupScheduler({
              userID,
              queryClient: transport.queryClient,
              activeApp,
              dispatcher: warmupDispatcher,
              getStore: () => getSessionStore(),
              getCapabilities: () => latestPolicy?.capabilities,
              getPreferences: () => latestPolicy?.preferences,
              isLeader: () => isLeader(),
              subscribeRole: warmupDispatcher.subscribeRole,
              navigator: {
                get connection() {
                  return platform.getNetworkConnection();
                },
              },
              window: {
                requestAnimationFrame: platform.requestAnimationFrame,
                cancelAnimationFrame: platform.cancelAnimationFrame,
                requestIdleCallback: platform.requestIdleCallback,
                cancelIdleCallback: platform.cancelIdleCallback,
                setTimeout: (cb, ms) => platform.setTimeout(cb, ms),
                clearTimeout: (id) => platform.clearTimeout(id),
              },
              document: {
                get hidden() {
                  return platform.isDocumentHidden();
                },
              },
              now: () => new Date(platform.now()),
              ...(transport.createWarmupTasks ? { createTasks: transport.createWarmupTasks } : {}),
            });
            warmup = scheduler;
            scheduler.start();
          })
          .catch(() => {
            if (warmupBootCleanup === myCleanup) warmupBootCleanup = null;
            if (cancelled || disposed || !started) return;
            warmupLoadFailed = true;
            warmupOnlineUnsub?.();
            warmupOnlineUnsub = platform.subscribeLifecycle('online', () => {
              warmupOnlineUnsub?.();
              warmupOnlineUnsub = null;
              if (!disposed && started && storageAllowed && warmupLoadFailed && !signal?.aborted) {
                warmupLoadFailed = false;
                scheduleWarmupBoot();
              }
            });
          });
      };

      if (!platform.isDocumentHidden() && platform.requestAnimationFrame) {
        rafId = platform.requestAnimationFrame(boot);
        visUnsub = platform.subscribeLifecycle('visibilitychange', () => {
          if (platform.isDocumentHidden() && !booted) {
            cleanupTimers();
            timerId = platform.setTimeout(boot, 0);
          }
        });
      } else {
        timerId = platform.setTimeout(boot, 0);
      }

      warmupBootCleanup = myCleanup;
    }

    function restartWarmup() {
      stopWarmup();
      if (started && !disposed && storageAllowed && hydrationReady && loadedRuntime) {
        scheduleWarmupBoot();
      }
    }

    function trackPendingDisableWipe(p: Promise<unknown>) {
      pendingDisableWipe = p;
      void p.finally(() => {
        if (pendingDisableWipe === p) {
          pendingDisableWipe = null;
        }
        if (!disposed && latestPolicy) {
          evaluatePolicy(latestPolicy);
        }
      });
    }

    async function runCacheDisabledWipeInternal(
      opts: ClearDeviceCacheOptions,
    ): Promise<TerminalWipeResult> {
      const disableCache = opts.disableCache;
      const reason = opts.reason;
      const timeoutMs = opts.timeoutMs ?? defaultWipeTimeoutMs;
      hydratedUsers.delete(userID);
      if (disableCache) {
        setStorageAllowedState(false);
        getSessionStore()?.setDisabled(true);
      }
      clearLocalAndMemoryParticipants(userID, {
        includeSharedKeys: true,
        clearMemoryDrafts: !disableCache,
      });

      const currentStore = getSessionStore();
      const startedAt = platform.now();
      const rt = loadedRuntime ?? (await raceRuntime(timeoutMs));
      if (!rt) {
        await clearPersistentParticipants(userID, { skipIfAbsent: true });
        postBroadcastOnce(platform.createBroadcastChannel, syncBroadcastChannelName(userID), {
          type: 'cache.disabled_wipe',
          tabID: getTabID(),
          userID,
          generation: currentStore?.getGeneration() ?? 0,
          disableCache,
          ...(reason !== undefined ? { reason } : {}),
        });
        return { generation: currentStore?.getGeneration() ?? 0, timedOut: true };
      }

      const remainingMs = Math.max(0, timeoutMs - Math.max(0, platform.now() - startedAt));
      const useParticipantPersistent = hasPersistentParticipants();
      return rt.performCacheDisabledWipe({
        userID,
        getTabID,
        store: currentStore,
        timeoutMs: remainingMs,
        disableCache,
        reason,
        indexedDB: platform.indexedDB,
        createBroadcastChannel: platform.createBroadcastChannel,
        clearLocalStorage: () => {},
        onDisablePolicy: (_uid, r) => {
          setStorageAllowedState(false);
          if (r) latchDisableFence(r);
        },
        ...(useParticipantPersistent
          ? {
              clearNoteDrafts: (uid) => clearPersistentParticipants(uid, { skipIfAbsent: true }),
            }
          : {}),
        wipePersistentStore: (uid) =>
          rt.wipeUserCacheStore(uid, {
            terminal: false,
            disableCache,
            indexedDB: platform.indexedDB,
            estimateStorage: () => platform.estimateStorage(),
            now: () => platform.now(),
          }),
      });
    }

    async function syncDisabledOnDisk(
      transitionedOff: boolean,
      reason: CacheDisableReason,
    ): Promise<void> {
      hydratedUsers.delete(userID);
      setStorageAllowedState(false);
      clearLocalAndMemoryParticipants(userID, {
        includeSharedKeys: true,
        clearMemoryDrafts: false,
      });
      const currentStore = getSessionStore();
      if (currentStore) currentStore.setDisabled(true);

      await clearPersistentParticipants(userID, { skipIfAbsent: true });

      const userDbName = `${CACHE_DB_PREFIX}${encodeURIComponent(userID)}`;
      if (!transitionedOff) {
        let names: readonly string[] | null = null;
        try {
          names = await platform.listDatabaseNames();
        } catch {
          return;
        }
        if (
          !names ||
          !names.some((name) => name === userDbName || name === NOTE_RECOVERY_DB_NAME)
        ) {
          return;
        }
      }

      const rt = loadedRuntime ?? (await raceRuntime(defaultWipeTimeoutMs));
      if (!rt) return;
      const useParticipantPersistent = hasPersistentParticipants();
      await rt.wipeDisabledCacheIfPresent({
        userID,
        transitionedOff,
        reason,
        store: currentStore,
        getTabID,
        indexedDB: platform.indexedDB,
        createBroadcastChannel: platform.createBroadcastChannel,
        clearLocalStorage: () => {},
        onDisablePolicy: () => setStorageAllowedState(false),
        ...(useParticipantPersistent
          ? {
              clearNoteDrafts: (uid) => clearPersistentParticipants(uid, { skipIfAbsent: true }),
            }
          : {}),
        wipePersistentStore: (uid) =>
          rt.wipeUserCacheStore(uid, {
            terminal: false,
            disableCache: true,
            indexedDB: platform.indexedDB,
            estimateStorage: () => platform.estimateStorage(),
            now: () => platform.now(),
          }),
      });
    }

    function latchDisableFence(reason: CacheDisableReason) {
      const nextReason =
        disableFence && isStrongerFence(disableFence.reason, reason) ? disableFence.reason : reason;
      disableFence = {
        reason: nextReason,
        capsUpdatedAt: Math.max(
          disableFence?.capsUpdatedAt ?? 0,
          latestPolicyUpdatedAt.capsUpdatedAt,
        ),
        prefsUpdatedAt: Math.max(
          disableFence?.prefsUpdatedAt ?? 0,
          latestPolicyUpdatedAt.prefsUpdatedAt,
        ),
      };
    }

    async function completeReenable(wasOff: boolean): Promise<void> {
      cacheWiped = false;
      cacheWasOn = true;
      setStorageAllowedState(true);
      const currentStore = getSessionStore();
      if (currentStore && currentStore.isDisabled()) {
        currentStore.setDisabled(false);
      }
      if (!wasOff) return;
      const seq = (reenableSeq += 1);
      if (currentStore) {
        try {
          const rt = loadedRuntime ?? (await raceRuntime(defaultWipeTimeoutMs));
          if (
            !rt ||
            disposed ||
            seq !== reenableSeq ||
            !storageAllowed ||
            currentStore.isDisabled()
          )
            return;
          await currentStore.flush();
          if (disposed || seq !== reenableSeq || !storageAllowed || currentStore.isDisabled())
            return;
          await currentStore.refreshAccounting();
          if (disposed || seq !== reenableSeq || !storageAllowed || currentStore.isDisabled())
            return;
          rt.flushQueryCacheToStore(transport.queryClient, currentStore, {
            isLeader: () => isLeader(),
          });
        } catch {
          /* ignore */
        }
      }
      if (!disposed && seq === reenableSeq && storageAllowed) {
        restartWarmup();
      }
    }

    function evaluatePolicy(policy: SessionPolicyInput) {
      if (disposed) return;
      latestPolicy = policy;
      latestPolicyUpdatedAt = {
        capsUpdatedAt: policy.capsUpdatedAt,
        prefsUpdatedAt: policy.prefsUpdatedAt,
      };

      if (policy.isSharedDevice) sharedDeviceLocked = true;
      const effectiveSharedDevice = sharedDeviceLocked || policy.isSharedDevice;
      const adminDisabled = policy.capabilities?.features.browser_cache === false;
      const userDisabled =
        policy.preferences?.browser_cache_enabled === false ||
        policy.preferences?.browser_cache_effective === false;
      const cacheOff = effectiveSharedDevice || adminDisabled || userDisabled;

      if (cacheOff) {
        const offReason: CacheDisableReason = effectiveSharedDevice
          ? 'shared_device'
          : adminDisabled
            ? 'admin_disabled'
            : 'user_disabled';
        userReenableRequested = false;
        disableFence = null;
        reenableSeq += 1;
        setStorageAllowedState(false);
        const currentStore = getSessionStore();
        if (currentStore) currentStore.setDisabled(true);
        if (!cacheWiped) {
          cacheWiped = true;
          const transitioned = cacheWasOn;
          cacheWasOn = false;
          trackPendingDisableWipe(
            syncDisabledOnDisk(transitioned, offReason).catch(() => undefined),
          );
        }
        return;
      }

      const adminAllows =
        policy.capabilities !== undefined && policy.capabilities.features.browser_cache !== false;
      const prefsConfirmOn =
        policy.preferences !== undefined &&
        policy.preferences.browser_cache_enabled !== false &&
        policy.preferences.browser_cache_effective !== false;
      if (!adminAllows || !prefsConfirmOn) return;

      if (disableFence) {
        const cleared =
          disableFence.reason === 'user_disabled'
            ? policy.prefsUpdatedAt > disableFence.prefsUpdatedAt
            : policy.capsUpdatedAt > disableFence.capsUpdatedAt &&
              policy.prefsUpdatedAt > disableFence.prefsUpdatedAt;
        if (!cleared) return;
        disableFence = null;
      }

      if (pendingDisableWipe) {
        // `trackPendingDisableWipe` re-invokes `evaluatePolicy(latestPolicy)` on settle.
        return;
      }

      const currentStore = getSessionStore();
      const wasOff = cacheWiped || Boolean(currentStore && currentStore.isDisabled());
      void completeReenable(wasOff);
    }

    function handleCacheDisabledWipe(
      generation: number,
      disableCache: boolean,
      reason?: CacheDisableReason,
    ) {
      if (disposed) return;
      // When reason is omitted (e.g. persisted IDB `cacheDisabledGeneration` on
      // bfcache resume), treat conservatively as an `'admin_disabled'` fence.
      const effectiveReason: CacheDisableReason = reason ?? 'admin_disabled';
      const currentStore = getSessionStore();
      const alreadyWipedBySibling =
        generation > 0 && (currentStore === null || generation > currentStore.getGeneration());

      if (disableCache) {
        cacheWiped = true;
        cacheWasOn = false;
        userReenableRequested = false;
        reenableSeq += 1;
        latchDisableFence(effectiveReason);
        setStorageAllowedState(false);
        if (currentStore) currentStore.setDisabled(true);
      }
      clearLocalAndMemoryParticipants(userID, {
        includeSharedKeys: true,
        clearMemoryDrafts: !disableCache,
      });

      if (disableCache && isLeader() && !alreadyWipedBySibling) {
        const wipeP = runCacheDisabledWipeInternal({
          disableCache: true,
          reason: effectiveReason,
        }).catch(() => undefined);
        trackPendingDisableWipe(wipeP);
      }
    }

    if (isSharedDevice) {
      cacheWiped = true;
      trackPendingDisableWipe(syncDisabledOnDisk(false, 'shared_device').catch(() => undefined));
    }

    function bootDispatcher(rt: SessionRuntimeModule, signal: AbortSignal, attempt = 0) {
      if (signal.aborted || disposed || !started) return;
      const loadDispatcher = runtimeEngine.loadDispatcher ?? rt.loadDispatcher;
      void loadDispatcher()
        .then(({ createWorkspaceEventDispatcher }) => {
          if (signal.aborted || disposed || !started) return;
          const { windowTarget, documentTarget } = createLifecycleTargets(platform);
          const nextDispatcher = createWorkspaceEventDispatcher({
            userID,
            getTabID,
            queryClient: transport.queryClient,
            connect: transport.connectEvents,
            fetchSyncChanges: transport.fetchSyncChanges,
            locks: platform.locks,
            createBroadcastChannel: platform.createBroadcastChannel,
            windowTarget,
            documentTarget,
            getCacheStore: () => getSessionStore(),
            subscribeCacheStore: (listener) => subscribeActiveStore(listener),
            onRoleChange: (nextRole) => {
              setSyncLeaderRole(userID, nextRole);
              if (nextRole !== null) setRoleState(nextRole);
            },
            onSSEHealthChange: (healthy) => setSSETokenHealthy(sseHealthToken, healthy),
            consumePreOpenApiSeq: (uid) => consumePreOpenApiSeq(uid),
            onDisablePolicy: (_uid, reason) => {
              const effectiveReason: CacheDisableReason = reason ?? 'admin_disabled';
              latchDisableFence(effectiveReason);
              setStorageAllowedState(false);
            },
            clearLocalStorage: (uid, opts) => clearLocalAndMemoryParticipants(uid, opts),
            onCloseExternalHandles: closeParticipantHandles,
            onSessionEnded: ({ reason, fromSiblingTab, remoteGeneration }) => {
              void terminate(reason, { fromSiblingTab, remoteGeneration });
            },
            onCacheDisabledWipe: (generation, disableCache, reason) => {
              handleCacheDisabledWipe(generation, disableCache, reason);
            },
          });

          dispatcher = nextDispatcher;
          unsubDispatcherStatus = nextDispatcher.subscribeStatus(() => {
            setConnectionStatus(nextDispatcher.getStatus());
          });
          unsubDispatcherRole = nextDispatcher.subscribeRole(() => {
            setRoleState(nextDispatcher.getRole());
          });
          for (const sub of noteRefreshListeners) {
            sub.unsubDispatcher?.();
            sub.unsubDispatcher = nextDispatcher.subscribeNoteRefresh(sub.itemID, sub.onRefresh);
          }
          setConnectionStatus(nextDispatcher.getStatus());
          setRoleState(nextDispatcher.getRole());
          nextDispatcher.start();
        })
        .catch(() => {
          if (signal.aborted || disposed || !started) return;
          releaseHydrationGate(signal);
          setConnectionStatus('reconnecting');
          const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
          const retryNow = () => {
            if (dispatcherRetryTimer !== null) {
              platform.clearTimeout(dispatcherRetryTimer);
              dispatcherRetryTimer = null;
            }
            onlineUnsub?.();
            onlineUnsub = null;
            bootDispatcher(rt, signal, attempt + 1);
          };
          dispatcherRetryTimer = platform.setTimeout(retryNow, delay);
          onlineUnsub?.();
          onlineUnsub = platform.subscribeLifecycle('online', () => {
            if (!signal.aborted && started && !disposed) {
              if (dispatcherRetryTimer !== null) {
                platform.clearTimeout(dispatcherRetryTimer);
                dispatcherRetryTimer = null;
              }
              onlineUnsub?.();
              onlineUnsub = null;
              bootDispatcher(rt, signal, 0);
            }
          });
        });
    }

    function bootRuntime(signal: AbortSignal, instant: boolean, startedAt: number, attempt = 0) {
      if (signal.aborted || disposed || !started) return;
      void runtimeEngine
        .loadRuntime()
        .then(async (rt) => {
          if (signal.aborted || disposed || !started) return;
          loadedRuntime = rt;
          const disabledByPolicy = !storageAllowed || !isPersistentBrowserStorageAllowed(userID);
          if (!store || store.userID !== userID) {
            store = rt.createUserCacheStore({
              userID,
              indexedDB: platform.indexedDB,
              estimateStorage: () => platform.estimateStorage(),
              now: () => platform.now(),
              disabled: disabledByPolicy,
            });
          }
          if (disabledByPolicy) store.setDisabled(true);
          bindActiveStore(store);

          detachPersistence = rt.attachQueryPersistence(transport.queryClient, store, {
            isLeader: () => isLeader(),
          });

          if (hasUnpersistedPreLeaderQueries && isLeader() && !store.isDisabled()) {
            hasUnpersistedPreLeaderQueries = false;
            rt.flushQueryCacheToStore(transport.queryClient, store, {
              isLeader: () => isLeader(),
            });
          }

          // Stage 2a: load realtime dispatcher in parallel with active-App hydration.
          bootDispatcher(rt, signal);

          const scheduleBg = (excludeApp: CacheApp | null) => {
            if (signal.aborted || disposed || !store || store.isDisabled()) return;
            const targetStore = store;
            const run = () => {
              if (!signal.aborted && !disposed && !targetStore.isDisabled()) {
                void rt.hydrateRemainingAppsInBackground({
                  store: targetStore,
                  queryClient: transport.queryClient,
                  excludeApp,
                  signal,
                });
              }
            };
            if (platform.requestIdleCallback && platform.cancelIdleCallback) {
              const id = platform.requestIdleCallback(run, { timeout: 1500 });
              signal.addEventListener('abort', () => platform.cancelIdleCallback!(id), {
                once: true,
              });
            } else {
              const id = platform.setTimeout(run, 0);
              signal.addEventListener('abort', () => platform.clearTimeout(id), { once: true });
            }
          };

          const hydratedApp = activeApp;
          if (!instant && hydratedApp !== null && !store.isDisabled()) {
            const remainingMs = Math.max(
              0,
              hydrationTimeoutMs - Math.max(0, platform.now() - startedAt),
            );
            await rt.hydrateActiveApp({
              store,
              queryClient: transport.queryClient,
              app: hydratedApp,
              timeoutMs: remainingMs,
              signal,
            });
            releaseHydrationGate(signal);
            scheduleBg(hydratedApp);
          } else {
            releaseHydrationGate(signal);
            if (!store.isDisabled() && store.getMode() === 'idb') {
              scheduleBg(null);
            }
          }
        })
        .catch(() => {
          if (signal.aborted || disposed || !started) return;
          releaseHydrationGate(signal);
          setConnectionStatus('reconnecting');
          const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
          const retryNow = () => {
            if (runtimeRetryTimer !== null) {
              platform.clearTimeout(runtimeRetryTimer);
              runtimeRetryTimer = null;
            }
            onlineUnsub?.();
            onlineUnsub = null;
            bootRuntime(signal, true, platform.now(), attempt + 1);
          };
          runtimeRetryTimer = platform.setTimeout(retryNow, delay);
          onlineUnsub?.();
          onlineUnsub = platform.subscribeLifecycle('online', () => {
            if (!signal.aborted && started && !disposed) {
              if (runtimeRetryTimer !== null) {
                platform.clearTimeout(runtimeRetryTimer);
                runtimeRetryTimer = null;
              }
              onlineUnsub?.();
              onlineUnsub = null;
              bootRuntime(signal, true, platform.now(), 0);
            }
          });
        });
    }

    function terminate(
      reason: TerminalWipeReason,
      opts?: TerminateSessionOptions,
    ): Promise<TerminalWipeResult> {
      const existingWipe = inFlightWipesByUser.get(userID);
      if (existingWipe) return existingWipe;

      // Evaluate includeSharedKeys BEFORE tearing down session policy state!
      const includeSharedKeys = !isPersistentBrowserStorageAllowed(userID);
      const timeoutMs = opts?.timeoutMs ?? defaultWipeTimeoutMs;
      const fromSiblingTab = opts?.fromSiblingTab ?? false;
      const remoteGeneration = opts?.remoteGeneration;
      const skipEndSession = opts?.skipEndSession ?? false;
      const keepSyncRunning = opts?.keepSyncRunning ?? false;

      const existingStore = getSessionStore();
      hydratedUsers.delete(userID);
      store = null;
      clearActiveStore(userID);
      clearLocalAndMemoryParticipants(userID, { includeSharedKeys, clearMemoryDrafts: true });

      if (!keepSyncRunning) {
        started = false;
        stopRuntimeSubsystems();
        setConnectionStatus('closed');
      }
      try {
        onLocalCleanup?.();
      } catch {
        /* ignore */
      }

      const run = (async (): Promise<TerminalWipeResult> => {
        const startedAt = platform.now();
        const rt = loadedRuntime ?? (await raceRuntime(timeoutMs));
        if (rt) {
          const remainingMs = Math.max(0, timeoutMs - Math.max(0, platform.now() - startedAt));
          const useParticipantPersistent = hasPersistentParticipants();
          let storeForWipe = existingStore;
          let skipPersistentStoreWipe = false;
          if (
            sharedDeviceLocked &&
            (!existingStore || !existingStore.getStats().generationSynced)
          ) {
            const names = await platform.listDatabaseNames().catch(() => null);
            const userDbName = `${CACHE_DB_PREFIX}${encodeURIComponent(userID)}`;
            if (names && !names.includes(userDbName)) {
              storeForWipe = null;
              skipPersistentStoreWipe = true;
            }
          }
          const res = await rt.performTerminalWipe({
            userID,
            reason,
            getTabID,
            store: storeForWipe,
            timeoutMs: remainingMs,
            fromSiblingTab,
            remoteGeneration,
            ...(useParticipantPersistent
              ? {
                  clearNoteDrafts: (uid) =>
                    clearPersistentParticipants(uid, { skipIfAbsent: includeSharedKeys }),
                }
              : {}),
            onLocalCleanup: undefined,
            onEndSession: skipEndSession ? undefined : onEndSession,
            wipePersistentStore: async (uid) => {
              if (skipPersistentStoreWipe) return 0;
              return rt.wipeUserCacheStore(uid, {
                terminal: true,
                indexedDB: platform.indexedDB,
                estimateStorage: () => platform.estimateStorage(),
                now: () => platform.now(),
              });
            },
            createBroadcastChannel: platform.createBroadcastChannel,
            // Pass a fresh map so performTerminalWipe never deadlocks on host's
            // inFlightWipesByUser and never touches its legacy global map.
            inFlightByUser: new Map(),
            clearLocalStorage: () => {},
            closeExternalHandles: closeParticipantHandles,
            isPersistentStorageAllowed: () => !includeSharedKeys,
            clearActiveStore: (uid) => clearActiveStore(uid),
            indexedDB: platform.indexedDB,
          });
          existingStore?.close();
          return res;
        }

        // Full hung-chunk fallback when runtimeEngine hangs or rejects.
        const matchingStore = existingStore?.userID === userID ? existingStore : null;
        if (fromSiblingTab) {
          matchingStore?.markTerminallyWiped(remoteGeneration);
        } else {
          void matchingStore?.wipe({ terminal: true }).catch(() => undefined);
          void clearPersistentParticipants(userID, { skipIfAbsent: includeSharedKeys });
          const payload: TerminalWipeBroadcast = {
            type: 'auth.terminal_wipe',
            tabID: getTabID(),
            userID,
            reason,
          };
          postBroadcastOnce(
            platform.createBroadcastChannel,
            syncBroadcastChannelName(userID),
            payload,
          );
          postBroadcastOnce(platform.createBroadcastChannel, AUTH_BROADCAST_CHANNEL, payload);
        }
        closeParticipantHandles();
        if (!skipEndSession && onEndSession) {
          await onEndSession();
        }
        return { timedOut: true };
      })();

      inFlightWipesByUser.set(userID, run);
      void run.finally(() => {
        if (inFlightWipesByUser.get(userID) === run) {
          inFlightWipesByUser.delete(userID);
        }
      });
      return run;
    }

    const cache: WorkspaceSessionCache = {
      async putRecords(inputs: readonly CacheRecordInput[]): Promise<void> {
        if (inputs.length === 0 || !isLeader()) return;
        const s = getSessionStore();
        if (!s || s.isDisabled()) return;
        await s.open().catch(() => undefined);
        if (!isLeader() || s.isDisabled()) return;
        await s.putRecords(inputs, s.getGeneration()).catch(() => undefined);
      },

      async deleteRecords(refs: readonly CacheRecordRef[]): Promise<void> {
        if (refs.length === 0 || !isLeader()) return;
        const s = getSessionStore();
        if (!s || s.isDisabled()) return;
        await s.open().catch(() => undefined);
        if (!isLeader() || s.isDisabled()) return;
        const gen = s.getGeneration();
        await Promise.all(
          refs.map((ref) =>
            s.deleteRecord(ref.app, ref.entityType, ref.id, gen).catch(() => undefined),
          ),
        );
      },

      async evictSnapshot(queryKey: readonly unknown[]): Promise<void> {
        const s = getSessionStore();
        if (!s || s.isDisabled()) return;
        await s.open().catch(() => undefined);
        if (s.isDisabled()) return;
        await s.deleteSnapshot(hashKey(queryKey), s.getGeneration()).catch(() => undefined);
      },

      async evictSnapshots(
        app: CacheApp,
        prefixes: ReadonlyArray<readonly unknown[]>,
      ): Promise<void> {
        if (prefixes.length === 0) return;
        const s = getSessionStore();
        if (!s || s.isDisabled()) return;
        await s.open().catch(() => undefined);
        if (s.isDisabled()) return;
        const gen = s.getGeneration();
        const snaps = await s.listSnapshots(app).catch(() => [] as QuerySnapshot[]);
        if (s.isDisabled() || s.getGeneration() !== gen) return;
        await Promise.all(
          snaps
            .filter((snap) =>
              prefixes.some(
                (prefix) =>
                  snap.queryKey.length >= prefix.length &&
                  prefix.every((seg, idx) => snap.queryKey[idx] === seg),
              ),
            )
            .map((snap) => s.deleteSnapshot(snap.queryHash, gen).catch(() => undefined)),
        );
      },

      async getRevision(): Promise<CacheRevision | null> {
        const s = getSessionStore();
        if (!s || s.isDisabled()) return null;
        await s.open().catch(() => undefined);
        if (s.isDisabled()) return null;
        const stats = s.getStats();
        return {
          sessionToken,
          generation: stats.generation,
          syncSeq: stats.syncSeq,
          entryCount: stats.entryCount,
          totalBytes: stats.totalBytes,
        };
      },

      async listRecords<T = unknown>(
        app: CacheApp,
        entityType?: string,
      ): Promise<CacheRecord<T>[]> {
        const s = getSessionStore();
        if (!s || s.isDisabled()) return [];
        return s.listRecords<T>(app, entityType).catch(() => [] as CacheRecord<T>[]);
      },

      async listSnapshots(app?: CacheApp): Promise<QuerySnapshot[]> {
        const s = getSessionStore();
        if (!s || s.isDisabled()) return [];
        return s.listSnapshots(app).catch(() => [] as QuerySnapshot[]);
      },
    };

    const session: WorkspaceSession = {
      userID,
      cache,
      getSnapshot: () => snapshot,
      subscribe(listener) {
        subscribers.add(listener);
        return () => {
          subscribers.delete(listener);
        };
      },
      getRole: () => role,
      isLeader,
      getConnectionStatus: () => connectionStatus,
      isStorageAllowed: () => storageAllowed,

      start() {
        if (disposed || started) return;
        started = true;
        const ctrl = new AbortController();
        runController = ctrl;

        if (
          transport.queryClient
            .getQueryCache()
            .getAll()
            .some((q) => q.state.status === 'success' && q.state.data != null)
        ) {
          hasUnpersistedPreLeaderQueries = true;
        }
        detachPreLeaderTracker = transport.queryClient.getQueryCache().subscribe((event) => {
          if (
            event.type === 'updated' &&
            event.action.type === 'success' &&
            event.query.state.data != null &&
            !isQueryPersistenceSuppressed(transport.queryClient) &&
            (!isLeader() || !loadedRuntime)
          ) {
            hasUnpersistedPreLeaderQueries = true;
          }
        });

        const instant = computeInstantHydrationReady();
        if (instant) {
          releaseHydrationGate(ctrl.signal);
        } else {
          hydrationGateTimer = platform.setTimeout(
            () => releaseHydrationGate(ctrl.signal),
            Math.max(0, hydrationTimeoutMs),
          );
        }

        const startedAt = platform.now();
        bootRuntime(ctrl.signal, instant, startedAt);
      },

      stop() {
        if (!started) return;
        started = false;
        stopRuntimeSubsystems();
      },

      dispose() {
        if (disposed) return;
        disposed = true;
        started = false;
        reenableSeq += 1;
        stopRuntimeSubsystems();
        if (store) {
          store.close();
          store = null;
        }
        clearActiveStore(userID);
        if (sessionsByUser.get(userID) === session) {
          sessionsByUser.delete(userID);
        }
        sessionPolicySync.delete(userID);
        sessionRoleSync.delete(userID);
        if (activeSessionUserID === userID) activeSessionUserID = null;
        clearBrowserCachePolicy(userID);
        syncRoleByUser.delete(userID);
        subscribers.clear();
        roleListeners.clear();
        noteRefreshListeners.clear();
      },

      syncPolicy(policy: SessionPolicyInput) {
        evaluatePolicy(policy);
      },

      async setUserCachePreference(enabled: boolean): Promise<void> {
        if (disposed) return;
        if (!enabled) {
          userReenableRequested = false;
          cacheWiped = true;
          cacheWasOn = false;
          reenableSeq += 1;
          latchDisableFence('user_disabled');
          setStorageAllowedState(false);
          const wipeP = runCacheDisabledWipeInternal({
            disableCache: true,
            reason: 'user_disabled',
          });
          trackPendingDisableWipe(wipeP);
          await wipeP;
          return;
        }

        const isBlockedFromUserReenable = () =>
          sharedDeviceLocked ||
          latestPolicy?.capabilities?.features.browser_cache === false ||
          (disableFence !== null && disableFence.reason !== 'user_disabled');

        if (isBlockedFromUserReenable()) {
          return;
        }
        userReenableRequested = true;
        const inFlight = pendingDisableWipe;
        if (inFlight) {
          await inFlight.catch(() => undefined);
        }
        if (disposed || !userReenableRequested || isBlockedFromUserReenable()) {
          return;
        }
        disableFence = null;
        const currentStore = getSessionStore();
        const wasOff = cacheWiped || Boolean(currentStore && currentStore.isDisabled());
        await completeReenable(wasOff);
      },

      clearDeviceCache(clearOpts: ClearDeviceCacheOptions): Promise<TerminalWipeResult> {
        if (clearOpts.disableCache) {
          cacheWiped = true;
          cacheWasOn = false;
          userReenableRequested = false;
          reenableSeq += 1;
          latchDisableFence(clearOpts.reason ?? 'admin_disabled');
        }
        const wipeP = runCacheDisabledWipeInternal(clearOpts);
        if (clearOpts.disableCache) {
          trackPendingDisableWipe(wipeP);
        }
        return wipeP;
      },

      notifyNavigation(nextApp: CoreWarmupApp | null, navKey?: string) {
        const effectiveNavKey = navKey ?? `${nextApp ?? ''}`;
        const prevApp = activeApp;
        activeApp = nextApp;
        if (lastNavKey === undefined) {
          lastNavKey = effectiveNavKey;
          if (nextApp === prevApp) return;
        } else if (lastNavKey === effectiveNavKey) {
          return;
        } else {
          lastNavKey = effectiveNavKey;
        }
        if (warmup) {
          warmup.notifyNavigation(nextApp);
        } else if (warmupLoadFailed && started && storageAllowed) {
          warmupOnlineUnsub?.();
          warmupOnlineUnsub = null;
          warmupLoadFailed = false;
          scheduleWarmupBoot();
        }
      },

      subscribeNoteRefresh(itemID, onRefresh) {
        const entry: {
          itemID: string;
          onRefresh: (reconnect: boolean) => void;
          unsubDispatcher?: () => void;
        } = { itemID, onRefresh };
        entry.unsubDispatcher = dispatcher?.subscribeNoteRefresh(itemID, onRefresh);
        noteRefreshListeners.add(entry);
        return () => {
          noteRefreshListeners.delete(entry);
          entry.unsubDispatcher?.();
          entry.unsubDispatcher = undefined;
        };
      },

      terminate,
    };

    sessionsByUser.set(userID, session);
    sessionPolicySync.set(userID, (allowed) => {
      const next = sharedDeviceLocked ? false : allowed;
      if (storageAllowed === next) return;
      storageAllowed = next;
      emitSnapshot();
    });
    sessionRoleSync.set(userID, (nextRole) => {
      if (nextRole !== null) setRoleState(nextRole);
    });

    return session;
  }

  function resetForTesting(): void {
    for (const session of [...sessionsByUser.values()]) {
      session.dispose();
    }
    sessionsByUser.clear();
    sessionPolicySync.clear();
    sessionRoleSync.clear();
    activeSessionUserID = null;
    inFlightWipesByUser.clear();
    hydratedUsers.clear();
    preOpenMinSeqByUser.clear();
    healthySSETokens.clear();
    externalSessionWipeTriggers.clear();
    syncRoleByUser.clear();
    browserCacheAllowedByUser.clear();
    activePolicyUserID = null;
    activeStore = null;
    storeListeners.clear();
    serverClockOffsetMs = 0;
    tabID = options.initialTabID || platform.randomUUID();
  }

  const host: WorkspaceSessionHost = {
    getTabID,
    rotateTabID,
    observeServerDate,
    getServerClockOffsetMs,
    isSSEHealthy,
    registerStorageParticipant,
    createHttpMiddleware,
    wipeOnColdUnauthorized,
    openSession,
    getSession,
    terminateUser,
    isPersistentBrowserStorageAllowed,
    resetForTesting,
  };

  hostBridges.set(host, {
    setBrowserCachePolicy,
    clearBrowserCachePolicy,
    clearUserLocalStorage: clearLocalAndMemoryParticipants,
    observePreOpenApiSeq,
    consumePreOpenApiSeq,
    closeExternalHandles: closeParticipantHandles,
    getActiveStore: () => activeStore,
    bindActiveStore,
    clearActiveStore,
    subscribeActiveStore,
    setSyncLeaderRole,
    isSyncLeaderForUser,
    registerSessionWipeTrigger(userID, trigger) {
      externalSessionWipeTriggers.set(userID, trigger);
      return () => {
        if (externalSessionWipeTriggers.get(userID) === trigger) {
          externalSessionWipeTriggers.delete(userID);
        }
      };
    },
    setSSETokenHealthy,
  });

  return host;
}

export const workspaceSessionHost: WorkspaceSessionHost = createWorkspaceSessionHost();

export function isPersistentBrowserStorageAllowed(userID?: string): boolean {
  return workspaceSessionHost.isPersistentBrowserStorageAllowed(userID);
}

export function terminateUser(
  userID: string,
  reason: TerminalWipeReason,
  options?: TerminateSessionOptions,
): Promise<boolean> {
  return workspaceSessionHost.terminateUser(userID, reason, options);
}

export function resetForTesting(): void {
  workspaceSessionHost.resetForTesting();
}
