import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import { createUserCacheStore } from '../cache/idb-store';
import {
  attachQueryPersistence,
  flushQueryCacheToStore,
  hydrateActiveApp,
  hydrateRemainingAppsInBackground,
} from '../cache/query-persistence';
import {
  performCacheDisabledWipe,
  performTerminalWipe,
  wipeAllCachedUsersOnColdUnauthorized,
  wipeDisabledCacheIfPresent,
} from '../cache/terminal-wipe';
import { createFakeIndexedDB, type FakeIDBController } from '../cache/test-idb';
import type { StorageEstimateLike, UserCacheStore, WipeCacheOptions } from '../cache/types';
import { createWarmupScheduler } from '../cache/warmup';
import type { CoreWarmupApp, NetworkConnectionLike } from '../cache/warmup-types';
import { createWorkspaceEventDispatcher } from '../realtime/dispatcher';
import type { PageTransitionEventLike } from '../realtime/sync-leader';
import {
  createFakeBroadcastHub,
  createFakeLockManager,
  createFakeStreamTransport,
} from '../realtime/test-sync-env';
import {
  createWorkspaceSessionHost,
  getWorkspaceSessionHostBridge,
  workspaceSessionHost,
} from './host';
import type {
  BrowserLifecycleEventMap,
  BrowserLifecycleEventType,
  BrowserPlatformPort,
  DispatcherRuntimeModule,
  OpenWorkspaceSessionOptions,
  RuntimeEnginePort,
  SessionRuntimeModule,
  StorageLike,
  SyncRole,
  SyncTransportPort,
  WarmupRuntimeModule,
  WorkspaceSession,
  WorkspaceSessionHost,
} from './ports';

const MiB = 1024 * 1024;

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

export interface MemoryStorage extends StorageLike {
  clear(): void;
  snapshot(): Record<string, string>;
}

export function createMemoryStorage(): MemoryStorage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

export interface FakeBrowserPlatformOptions {
  readonly idb?: FakeIDBController | null;
  readonly locks?: ReturnType<typeof createFakeLockManager> | null;
  readonly hub?: ReturnType<typeof createFakeBroadcastHub> | null;
  readonly storage?: StorageLike | null;
  readonly initialNowMs?: number;
  readonly initialHidden?: boolean;
  readonly networkConnection?: NetworkConnectionLike;
  readonly estimateStorage?: () => Promise<StorageEstimateLike>;
  readonly listDatabaseNames?: () => Promise<readonly string[] | null>;
  readonly tabIDPrefix?: string;
}

export interface FakeBrowserPlatform {
  readonly port: BrowserPlatformPort;
  readonly idb: FakeIDBController | null;
  readonly storage: StorageLike | null;
  setNow(ms: number): void;
  advanceNow(deltaMs: number): void;
  fireFreeze(): void;
  fireResume(): void;
  firePageHide(persisted?: boolean): void;
  firePageShow(persisted?: boolean): void;
  fireVisibilityChange(hidden?: boolean): void;
  fireOnline(): void;
  activeLifecycleListenerCount(): number;
  registeredLifecycleTypes(): readonly BrowserLifecycleEventType[];
}

export function createFakeBrowserPlatform(
  options: FakeBrowserPlatformOptions = {},
): FakeBrowserPlatform {
  const idb = options.idb !== undefined ? options.idb : createFakeIndexedDB();
  const locks = options.locks !== undefined ? options.locks : createFakeLockManager();
  const hub = options.hub !== undefined ? options.hub : createFakeBroadcastHub();
  const storage = options.storage !== undefined ? options.storage : createMemoryStorage();
  const tabIDPrefix = options.tabIDPrefix ?? 'tab';

  let nowMs = options.initialNowMs ?? 1_700_000_000_000;
  let hidden = options.initialHidden ?? false;
  let uuidCounter = 0;
  let frameCounter = 0;
  const frameTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const listeners = new Map<
    BrowserLifecycleEventType,
    Set<BrowserLifecycleEventMap[BrowserLifecycleEventType]>
  >();
  const registeredTypes: BrowserLifecycleEventType[] = [];

  const port: BrowserPlatformPort = {
    get indexedDB() {
      return idb ? idb.factory : null;
    },
    async listDatabaseNames() {
      if (options.listDatabaseNames) return options.listDatabaseNames();
      return idb ? idb.listDatabases() : null;
    },
    async estimateStorage() {
      if (options.estimateStorage) return options.estimateStorage();
      return { quota: 10 * 1024 * MiB };
    },
    get locks() {
      return locks ? locks.manager : null;
    },
    createBroadcastChannel: hub ? hub.createChannel : () => null,
    get localStorage() {
      return storage;
    },
    now: () => nowMs,
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    requestAnimationFrame(cb) {
      const id = ++frameCounter;
      const timer = globalThis.setTimeout(() => {
        frameTimers.delete(id);
        cb(nowMs);
      }, 0);
      frameTimers.set(id, timer);
      return id;
    },
    cancelAnimationFrame(id) {
      const timer = frameTimers.get(id);
      if (timer !== undefined) {
        frameTimers.delete(id);
        globalThis.clearTimeout(timer);
      }
    },
    requestIdleCallback(cb) {
      const id = ++frameCounter;
      const timer = globalThis.setTimeout(() => {
        frameTimers.delete(id);
        cb({ didTimeout: false, timeRemaining: () => 50 });
      }, 0);
      frameTimers.set(id, timer);
      return id;
    },
    cancelIdleCallback(id) {
      const timer = frameTimers.get(id);
      if (timer !== undefined) {
        frameTimers.delete(id);
        globalThis.clearTimeout(timer);
      }
    },
    randomUUID() {
      uuidCounter += 1;
      return `${tabIDPrefix}-${uuidCounter}`;
    },
    isDocumentHidden: () => hidden,
    getNetworkConnection: () => options.networkConnection,
    subscribeLifecycle(type, listener) {
      registeredTypes.push(type);
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener as BrowserLifecycleEventMap[BrowserLifecycleEventType]);
      return () => {
        set?.delete(listener as BrowserLifecycleEventMap[BrowserLifecycleEventType]);
      };
    },
  };

  function emitNoArg(type: 'freeze' | 'resume' | 'visibilitychange' | 'online') {
    for (const fn of [...(listeners.get(type) ?? [])]) {
      (fn as () => void)();
    }
  }

  function emitPageTransition(type: 'pagehide' | 'pageshow', persisted: boolean) {
    for (const fn of [...(listeners.get(type) ?? [])]) {
      (fn as (ev: PageTransitionEventLike) => void)({ persisted });
    }
  }

  return {
    port,
    idb,
    storage,
    setNow(ms) {
      nowMs = ms;
    },
    advanceNow(deltaMs) {
      nowMs += deltaMs;
    },
    fireFreeze: () => emitNoArg('freeze'),
    fireResume: () => emitNoArg('resume'),
    firePageHide: (persisted = true) => emitPageTransition('pagehide', persisted),
    firePageShow: (persisted = true) => emitPageTransition('pageshow', persisted),
    fireVisibilityChange(nextHidden) {
      if (nextHidden !== undefined) hidden = nextHidden;
      emitNoArg('visibilitychange');
    },
    fireOnline: () => emitNoArg('online'),
    activeLifecycleListenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    registeredLifecycleTypes: () => [...registeredTypes],
  };
}

export interface ControllableRuntimeEngineOptions {
  readonly loadRuntime?: () => Promise<SessionRuntimeModule>;
  readonly loadDispatcher?: () => Promise<DispatcherRuntimeModule>;
  readonly loadWarmup?: () => Promise<WarmupRuntimeModule>;
  readonly indexedDB?: IDBFactory | null;
  readonly estimateStorage?: () => Promise<StorageEstimateLike>;
  readonly now?: () => number;
}

export interface ControllableRuntimeEngine {
  readonly port: RuntimeEnginePort;
  readonly module: SessionRuntimeModule;
  loadRuntimeCalls: number;
  loadDispatcherCalls: number;
  loadWarmupCalls: number;
  flushQueryCacheCalls: number;
  warmupStartCount: number;
  warmupStopCount: number;
  readonly warmupNavigations: Array<CoreWarmupApp | null>;
  setLoadRuntime(fn: (() => Promise<SessionRuntimeModule>) | null): void;
  setLoadDispatcher(fn: (() => Promise<DispatcherRuntimeModule>) | null): void;
  setLoadWarmup(fn: (() => Promise<WarmupRuntimeModule>) | null): void;
}

export function createControllableRuntimeEngine(
  options: ControllableRuntimeEngineOptions = {},
): ControllableRuntimeEngine {
  let loadRuntimeOverride = options.loadRuntime ?? null;
  let loadDispatcherOverride = options.loadDispatcher ?? null;
  let loadWarmupOverride = options.loadWarmup ?? null;

  const state: ControllableRuntimeEngine = {
    port: null as unknown as RuntimeEnginePort,
    module: null as unknown as SessionRuntimeModule,
    loadRuntimeCalls: 0,
    loadDispatcherCalls: 0,
    loadWarmupCalls: 0,
    flushQueryCacheCalls: 0,
    warmupStartCount: 0,
    warmupStopCount: 0,
    warmupNavigations: [],
    setLoadRuntime(fn) {
      loadRuntimeOverride = fn;
    },
    setLoadDispatcher(fn) {
      loadDispatcherOverride = fn;
    },
    setLoadWarmup(fn) {
      loadWarmupOverride = fn;
    },
  };

  const defaultDispatcherLoader = async (): Promise<DispatcherRuntimeModule> => {
    state.loadDispatcherCalls += 1;
    if (loadDispatcherOverride) return loadDispatcherOverride();
    return { createWorkspaceEventDispatcher };
  };

  const defaultWarmupLoader = async (): Promise<WarmupRuntimeModule> => {
    state.loadWarmupCalls += 1;
    if (loadWarmupOverride) return loadWarmupOverride();
    return {
      createWarmupScheduler(warmupOpts) {
        const inner = createWarmupScheduler(warmupOpts);
        return {
          ...inner,
          start() {
            state.warmupStartCount += 1;
            inner.start();
          },
          stop() {
            state.warmupStopCount += 1;
            inner.stop();
          },
          notifyNavigation(nextApp) {
            state.warmupNavigations.push(nextApp);
            inner.notifyNavigation(nextApp);
          },
        };
      },
    };
  };

  const runtimeModule: SessionRuntimeModule = {
    createUserCacheStore(storeOpts) {
      return createUserCacheStore({
        indexedDB: options.indexedDB,
        estimateStorage: options.estimateStorage,
        now: options.now,
        ...storeOpts,
      });
    },
    async wipeUserCacheStore(
      userID: string,
      wipeOpts?: WipeCacheOptions & {
        readonly indexedDB?: IDBFactory | null;
        readonly estimateStorage?: () => Promise<StorageEstimateLike>;
        readonly now?: () => number;
      },
    ): Promise<number> {
      const store = createUserCacheStore({
        userID,
        indexedDB: wipeOpts?.indexedDB ?? options.indexedDB,
        estimateStorage: wipeOpts?.estimateStorage ?? options.estimateStorage,
        now: wipeOpts?.now ?? options.now,
      });
      try {
        return await store.wipe(wipeOpts);
      } finally {
        store.close();
      }
    },
    hydrateActiveApp,
    hydrateRemainingAppsInBackground,
    attachQueryPersistence,
    flushQueryCacheToStore(queryClient, store, flushOpts) {
      state.flushQueryCacheCalls += 1;
      return flushQueryCacheToStore(queryClient, store, flushOpts);
    },
    performTerminalWipe,
    performCacheDisabledWipe,
    wipeDisabledCacheIfPresent,
    wipeAllCachedUsersOnColdUnauthorized,
    loadDispatcher: defaultDispatcherLoader,
    loadWarmup: defaultWarmupLoader,
  };

  const port: RuntimeEnginePort = {
    loadRuntime() {
      state.loadRuntimeCalls += 1;
      if (loadRuntimeOverride) return loadRuntimeOverride();
      return Promise.resolve(runtimeModule);
    },
    loadDispatcher: defaultDispatcherLoader,
    loadWarmup: defaultWarmupLoader,
  };

  (state as { port: RuntimeEnginePort }).port = port;
  (state as { module: SessionRuntimeModule }).module = runtimeModule;
  return state;
}

export function createHostApiClient(host: WorkspaceSessionHost, customFetch: typeof fetch) {
  class BrowserLikeRequest extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const absolute = rawUrl.startsWith('/') ? `https://outpost.example.test${rawUrl}` : rawUrl;
      super(absolute, init);
    }
  }
  const client = createOutpostClient({
    cache: 'no-store',
    fetch: customFetch,
    Request: BrowserLikeRequest,
  });
  client.use(host.createHttpMiddleware());
  return client;
}

export interface FakeHostTabOptions {
  readonly initialTabID?: string;
  readonly wipeTimeoutMs?: number;
  readonly etagLookupTimeoutMs?: number;
  readonly locks?: ReturnType<typeof createFakeLockManager> | null;
  readonly hub?: ReturnType<typeof createFakeBroadcastHub> | null;
  readonly storage?: StorageLike | null;
  readonly listDatabaseNames?: () => Promise<readonly string[] | null>;
  readonly loadRuntime?: () => Promise<SessionRuntimeModule>;
  readonly loadDispatcher?: () => Promise<DispatcherRuntimeModule>;
  readonly loadWarmup?: () => Promise<WarmupRuntimeModule>;
  readonly initialNowMs?: number;
}

export interface FakeHostTab {
  readonly host: WorkspaceSessionHost;
  readonly platform: FakeBrowserPlatform;
  readonly runtime: ControllableRuntimeEngine;
  readonly stream: ReturnType<typeof createFakeStreamTransport>;
  readonly queryClient: QueryClient;
  readonly transport: SyncTransportPort;
  openSession(
    opts: Omit<OpenWorkspaceSessionOptions, 'transport'> & {
      readonly transport?: Partial<SyncTransportPort>;
    },
  ): WorkspaceSession;
}

export function createFakeMultiHostEnv(options?: {
  readonly asyncBroadcast?: boolean;
  readonly initialNowMs?: number;
}) {
  const idb = createFakeIndexedDB();
  const locks = createFakeLockManager();
  const hub = createFakeBroadcastHub({ async: options?.asyncBroadcast ?? false });
  const storage = createMemoryStorage();
  const tabs: FakeHostTab[] = [];
  let tabCounter = 0;

  function createTab(tabOpts: FakeHostTabOptions = {}): FakeHostTab {
    tabCounter += 1;
    const tabPrefix = `tab${tabCounter}`;
    const platform = createFakeBrowserPlatform({
      idb,
      locks: tabOpts.locks !== undefined ? tabOpts.locks : locks,
      hub: tabOpts.hub !== undefined ? tabOpts.hub : hub,
      storage: tabOpts.storage !== undefined ? tabOpts.storage : storage,
      listDatabaseNames: tabOpts.listDatabaseNames,
      initialNowMs: tabOpts.initialNowMs ?? options?.initialNowMs,
      tabIDPrefix: tabPrefix,
    });
    const runtime = createControllableRuntimeEngine({
      loadRuntime: tabOpts.loadRuntime,
      loadDispatcher: tabOpts.loadDispatcher,
      loadWarmup: tabOpts.loadWarmup,
      indexedDB: platform.port.indexedDB,
      estimateStorage: () => platform.port.estimateStorage(),
      now: () => platform.port.now(),
    });
    const host = createWorkspaceSessionHost({
      platform: platform.port,
      runtimeEngine: runtime.port,
      initialTabID: tabOpts.initialTabID,
      wipeTimeoutMs: tabOpts.wipeTimeoutMs,
      etagLookupTimeoutMs: tabOpts.etagLookupTimeoutMs,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const stream = createFakeStreamTransport();
    const transport: SyncTransportPort = {
      queryClient,
      connectEvents: stream.connect,
      createWarmupTasks: () => [],
    };
    const tab: FakeHostTab = {
      host,
      platform,
      runtime,
      stream,
      queryClient,
      transport,
      openSession(openOpts) {
        return host.openSession({
          ...openOpts,
          transport: {
            ...transport,
            ...openOpts.transport,
          },
        });
      },
    };
    tabs.push(tab);
    return tab;
  }

  function cleanup() {
    for (const tab of tabs) {
      tab.host.resetForTesting();
      tab.queryClient.clear();
    }
    tabs.length = 0;
  }

  return {
    idb,
    locks,
    hub,
    storage,
    createTab,
    cleanup,
  };
}

export interface BindProductionSessionForTestOptions {
  readonly userID: string;
  readonly store?: UserCacheStore;
  readonly role?: SyncRole;
  readonly queryClient?: QueryClient;
  readonly isSharedDevice?: boolean;
}

/**
 * Production-host test helper with store/role binding and deterministic
 * teardown for downstream leaf optimistic tests (Calendar, Tasks, Mail, Notes).
 */
export function bindProductionSessionForTest(options: BindProductionSessionForTestOptions) {
  const { userID, role = 'leader', isSharedDevice = false } = options;
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const ownedStore = !options.store;
  const store =
    options.store ??
    createUserCacheStore({
      userID,
      indexedDB: createFakeIndexedDB().factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

  const bridge = getWorkspaceSessionHostBridge(workspaceSessionHost);
  bridge.bindActiveStore(store);
  bridge.setSyncLeaderRole(userID, role);

  const session = workspaceSessionHost.openSession({
    userID,
    isSharedDevice,
    transport: {
      queryClient,
      createWarmupTasks: () => [],
    },
  });

  return {
    session,
    store,
    queryClient,
    setRole(nextRole: SyncRole) {
      bridge.setSyncLeaderRole(userID, nextRole);
    },
    cleanup() {
      session.dispose();
      bridge.clearActiveStore(userID);
      bridge.setSyncLeaderRole(userID, null);
      if (ownedStore) store.close();
      workspaceSessionHost.resetForTesting();
    },
  };
}
