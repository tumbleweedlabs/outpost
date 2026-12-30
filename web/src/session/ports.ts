import type { QueryClient } from '@tanstack/react-query';
import type { Middleware } from 'openapi-fetch';
import type { HydrateActiveAppOptions, HydrateActiveAppResult } from '../cache/query-persistence';
import type {
  ColdUnauthorizedWipeOptions,
  PerformCacheDisabledWipeOptions,
  PerformTerminalWipeOptions,
  TerminalWipeReason,
  TerminalWipeResult,
} from '../cache/terminal-wipe';
import type {
  CacheApp,
  CacheRecord,
  CacheRecordInput,
  QuerySnapshot,
  StorageEstimateLike,
  UserCacheStore,
  UserCacheStoreOptions,
  WipeCacheOptions,
} from '../cache/types';
import type { WarmupScheduler, WarmupSchedulerOptions } from '../cache/warmup';
import type {
  CapabilitiesData,
  CoreWarmupApp,
  NetworkConnectionLike,
  PreferencesData,
  WarmupTask,
} from '../cache/warmup-types';
import type { BroadcastChannelFactory } from '../lib/broadcast-channel';
import type { FetchSyncChangesFn } from '../realtime/delta-sync';
import type {
  NoteRefreshSubscribe,
  WorkspaceEventDispatcher,
  WorkspaceEventDispatcherOptions,
} from '../realtime/dispatcher';
import type { ConnectionStatus, EventStreamConnect } from '../realtime/events';
import type { LockManagerLike, PageTransitionEventLike } from '../realtime/sync-leader';

export type SyncRole = 'leader' | 'follower' | 'suspended';

export type CacheDisableReason = 'admin_disabled' | 'user_disabled' | 'shared_device';

export interface SessionSnapshot {
  readonly hydrationReady: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly role: SyncRole;
  readonly storageAllowed: boolean;
}

export interface CacheRevision {
  readonly sessionToken: symbol;
  readonly generation: number;
  readonly syncSeq: bigint | undefined;
  readonly entryCount: number;
  readonly totalBytes: number;
}

export interface CacheRecordRef {
  readonly app: CacheApp;
  readonly entityType: string;
  readonly id: string;
}

export interface WorkspaceSessionCache {
  // Leader-only writes (optimistic Calendar/Tasks sync); no-op on followers or disabled/stale stores.
  putRecords(inputs: readonly CacheRecordInput[]): Promise<void>;
  deleteRecords(refs: readonly CacheRecordRef[]): Promise<void>;
  // All non-disabled tabs including followers (Mail View & Note recovery snapshot eviction).
  evictSnapshot(queryKey: readonly unknown[]): Promise<void>;
  evictSnapshots(app: CacheApp, prefixes: ReadonlyArray<readonly unknown[]>): Promise<void>;
  // Read & memoization surface (Unified Search local-search engine).
  getRevision(): Promise<CacheRevision | null>;
  listRecords<T = unknown>(app: CacheApp, entityType?: string): Promise<CacheRecord<T>[]>;
  listSnapshots(app?: CacheApp): Promise<QuerySnapshot[]>;
}

export interface TerminateSessionOptions {
  readonly fromSiblingTab?: boolean;
  readonly remoteGeneration?: number;
  readonly skipEndSession?: boolean;
  readonly keepSyncRunning?: boolean;
  readonly timeoutMs?: number;
}

export interface ClearDeviceCacheOptions {
  readonly disableCache: boolean;
  readonly reason?: CacheDisableReason;
  readonly timeoutMs?: number;
}

export interface SessionPolicyInput {
  readonly isSharedDevice: boolean;
  readonly capabilities?: CapabilitiesData;
  readonly capsUpdatedAt: number;
  readonly preferences?: PreferencesData;
  readonly prefsUpdatedAt: number;
}

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BrowserLifecycleEventMap {
  readonly freeze: () => void;
  readonly resume: () => void;
  readonly pagehide: (event: PageTransitionEventLike) => void;
  readonly pageshow: (event: PageTransitionEventLike) => void;
  readonly visibilitychange: () => void;
  readonly online: () => void;
}

export type BrowserLifecycleEventType = keyof BrowserLifecycleEventMap;

/**
 * Driven port abstracting browser platform primitives for IndexedDB, Web Locks,
 * BroadcastChannel, localStorage, timers/scheduling, network hints, and
 * bfcache-safe lifecycle events (strictly excluding `unload`).
 */
export interface BrowserPlatformPort {
  readonly indexedDB: IDBFactory | null;
  listDatabaseNames(): Promise<readonly string[] | null>;
  estimateStorage(): Promise<StorageEstimateLike>;
  readonly locks: LockManagerLike | null;
  readonly createBroadcastChannel: BroadcastChannelFactory;
  readonly localStorage: StorageLike | null;
  now(): number;
  setTimeout(callback: () => void, ms?: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  readonly requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  readonly cancelAnimationFrame?: (id: number) => void;
  readonly requestIdleCallback?: (
    callback: IdleRequestCallback,
    options?: IdleRequestOptions,
  ) => number;
  readonly cancelIdleCallback?: (id: number) => void;
  randomUUID(): string;
  isDocumentHidden(): boolean;
  getNetworkConnection(): NetworkConnectionLike | undefined;
  subscribeLifecycle<K extends BrowserLifecycleEventType>(
    type: K,
    listener: BrowserLifecycleEventMap[K],
  ): () => void;
}

export type WarmupTaskFactory = (options: {
  readonly userID: string;
  readonly queryClient: QueryClient;
}) => readonly WarmupTask[];

/**
 * Driven port for per-session real-time transport, delta catch-up, background
 * warm-up task creation, and TanStack Query state.
 */
export interface SyncTransportPort {
  readonly queryClient: QueryClient;
  readonly connectEvents?: EventStreamConnect;
  readonly fetchSyncChanges?: FetchSyncChangesFn;
  readonly createWarmupTasks?: WarmupTaskFactory;
}

export interface DispatcherRuntimeModule {
  readonly createWorkspaceEventDispatcher: (
    options: WorkspaceEventDispatcherOptions,
  ) => WorkspaceEventDispatcher;
}

export interface WarmupRuntimeModule {
  readonly createWarmupScheduler: (options: WarmupSchedulerOptions) => WarmupScheduler;
}

export interface SessionRuntimeModule {
  readonly createUserCacheStore: (options: UserCacheStoreOptions) => UserCacheStore;
  readonly wipeUserCacheStore: (
    userID: string,
    options?: WipeCacheOptions & {
      readonly indexedDB?: IDBFactory | null;
      readonly estimateStorage?: () => Promise<StorageEstimateLike>;
      readonly now?: () => number;
    },
  ) => Promise<number>;
  readonly hydrateActiveApp: (options: HydrateActiveAppOptions) => Promise<HydrateActiveAppResult>;
  readonly hydrateRemainingAppsInBackground: (options: {
    readonly store: UserCacheStore;
    readonly queryClient: QueryClient;
    readonly excludeApp?: CacheApp | null;
    readonly signal?: AbortSignal;
  }) => Promise<number>;
  readonly attachQueryPersistence: (
    queryClient: QueryClient,
    store: UserCacheStore,
    options?: { readonly isLeader?: () => boolean },
  ) => () => void;
  readonly flushQueryCacheToStore: (
    queryClient: QueryClient,
    store: UserCacheStore,
    options?: { readonly isLeader?: () => boolean },
  ) => number;
  readonly performTerminalWipe: (
    options: PerformTerminalWipeOptions,
  ) => Promise<TerminalWipeResult>;
  readonly performCacheDisabledWipe: (
    options: PerformCacheDisabledWipeOptions,
  ) => Promise<TerminalWipeResult>;
  readonly wipeDisabledCacheIfPresent: (
    options: Omit<PerformCacheDisabledWipeOptions, 'disableCache'> & {
      readonly transitionedOff: boolean;
      readonly indexedDB?: IDBFactory | null;
    },
  ) => Promise<void>;
  readonly wipeAllCachedUsersOnColdUnauthorized: (
    options: ColdUnauthorizedWipeOptions,
  ) => Promise<string[]>;
  readonly loadDispatcher: () => Promise<DispatcherRuntimeModule>;
  readonly loadWarmup: () => Promise<WarmupRuntimeModule>;
}

/**
 * Driven port isolating the single external lazy-load seam (`session/runtime`)
 * plus injectable inner lazy loaders for `realtime/dispatcher` and `cache/warmup`.
 */
export interface RuntimeEnginePort {
  loadRuntime(): Promise<SessionRuntimeModule>;
  /** When set, overrides the `loadDispatcher` loader returned by `loadRuntime()`. */
  readonly loadDispatcher?: () => Promise<DispatcherRuntimeModule>;
  /** When set, overrides the `loadWarmup` loader returned by `loadRuntime()`. */
  readonly loadWarmup?: () => Promise<WarmupRuntimeModule>;
}

export interface StorageParticipantMemoryClearOptions {
  readonly includeSharedKeys: boolean;
  readonly clearMemoryDrafts: boolean;
}

export interface ClearUserLocalStorageOptions {
  /** Also remove shared browser-wide layout/emoji keys (default true). Set false on personal-device sign-out. */
  readonly includeSharedKeys?: boolean;
  /** Also clear in-memory note recovery drafts (default false; true on sign-out and manual cache clear). */
  readonly clearMemoryDrafts?: boolean;
}

export interface StorageParticipantPersistentClearOptions {
  readonly skipIfAbsent: boolean;
}

/**
 * Driven outbound cleanup and handle-teardown seam registered by secondary
 * storage owners (Note recovery, recent items, recent searches).
 */
export interface StorageParticipant {
  closeHandles?(): void;
  clearMemory?(userID: string, options: StorageParticipantMemoryClearOptions): void;
  clearPersistent?(
    userID: string,
    options: StorageParticipantPersistentClearOptions,
  ): Promise<void> | void;
}

export interface CreateWorkspaceSessionHostOptions {
  readonly platform?: BrowserPlatformPort;
  readonly runtimeEngine?: RuntimeEnginePort;
  readonly initialTabID?: string;
  readonly wipeTimeoutMs?: number;
  readonly etagLookupTimeoutMs?: number;
}

export interface OpenWorkspaceSessionOptions {
  readonly userID: string;
  readonly initialActiveApp?: CoreWarmupApp | null;
  readonly isSharedDevice?: boolean;
  readonly transport: SyncTransportPort;
  readonly hydrationTimeoutMs?: number;
  readonly onLocalCleanup?: () => void;
  readonly onEndSession?: () => Promise<void> | void;
}

/**
 * Per-User cache, sync, policy, and terminal-wipe lifecycle controller.
 */
export interface WorkspaceSession {
  readonly userID: string;
  readonly cache: WorkspaceSessionCache;
  getSnapshot(): SessionSnapshot;
  subscribe(listener: () => void): () => void;
  getRole(): SyncRole;
  isLeader(): boolean;
  getConnectionStatus(): ConnectionStatus;
  isStorageAllowed(): boolean;
  start(): void;
  stop(): void;
  dispose(): void;
  syncPolicy(policy: SessionPolicyInput): void;
  setUserCachePreference(enabled: boolean): Promise<void>;
  clearDeviceCache(options: ClearDeviceCacheOptions): Promise<TerminalWipeResult>;
  notifyNavigation(activeApp: CoreWarmupApp | null, navKey?: string): void;
  readonly subscribeNoteRefresh: NoteRefreshSubscribe;
  terminate(
    reason: TerminalWipeReason,
    options?: TerminateSessionOptions,
  ): Promise<TerminalWipeResult>;
}

/**
 * Tab-scoped session kernel owning tab identity, server clock skew, live SSE
 * health, storage participants, unified HTTP middleware, and per-User sessions.
 */
export interface WorkspaceSessionHost {
  getTabID(): string;
  rotateTabID(nextTabID?: string): string;
  observeServerDate(rawDate: string | null | undefined, nowMs?: number): void;
  getServerClockOffsetMs(): number;
  isSSEHealthy(): boolean;
  registerStorageParticipant(participant: StorageParticipant): () => void;
  createHttpMiddleware(): Middleware;
  wipeOnColdUnauthorized(): Promise<string[]>;
  openSession(options: OpenWorkspaceSessionOptions): WorkspaceSession;
  getSession(userID?: string): WorkspaceSession | null;
  terminateUser(
    userID: string,
    reason: TerminalWipeReason,
    options?: TerminateSessionOptions,
  ): Promise<boolean>;
  isPersistentBrowserStorageAllowed(userID?: string): boolean;
  resetForTesting(): void;
}
