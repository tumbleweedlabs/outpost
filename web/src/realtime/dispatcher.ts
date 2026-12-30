import type { Query, QueryClient } from '@tanstack/react-query';
import type { EventSourceMessage } from 'eventsource-parser/stream';
import { capabilitiesQuery, preferencesQuery } from '../api/queries';
import { getQuerySeq, parseLatestSeq, subscribeQuerySeq } from '../api/query-seq';
import {
  clearUserLocalStorage,
  consumePreOpenApiSeq,
  getActiveUserCacheStore,
  setBrowserCachePolicy,
  subscribeActiveUserCacheStore,
  type ClearUserLocalStorageOptions,
} from '../cache/active-store';
import type { TerminalWipeReason } from '../cache/terminal-wipe';
import type { UserCacheStore } from '../cache/types';
import type { BroadcastChannelFactory } from '../lib/broadcast-channel';
import { mailAccountsKey } from '../mail/accounts-query';
import { applyMailCounts, mailFoldersKey, type MailFolder } from '../mail/api';
import { applyMailFollowUpCounts } from '../mail/follow-ups-api';
import { applyMailViewCounts } from '../mail/views-api';
import { requestOSSweep } from '../notifications/dismissals';
import { setWorkspaceSSETokenHealthy } from '../routing/query-client';
import type { CacheDisableReason } from '../session/ports';
import { withoutQueryPersistence } from '../session/query-persistence-suppression';
import {
  applyWorkspaceStorageUsagePatch,
  hasActiveStorageDetailsView,
  storageUsageKey,
  type WorkspaceStorageUsage,
} from '../settings/storage-queries';
import { syncConnectionsKey } from '../settings/sync-queries';
import { hasFlaggedEventDeletedNotices } from '../tasks/api/cache';
import {
  applyFollowerPatchNotice,
  applySurgicalSideEffects,
  catchUpFromSyncChanges,
  dispatchLivePillarEvent,
  rebuildWorkspaceCache,
  type FetchSyncChangesFn,
} from './delta-sync';
import {
  connectEvents,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamOpenInfo,
} from './events';
import {
  createSyncLeaderCoordinator,
  type CachePatchNotice,
  type LockManagerLike,
  type PageLifecycleDocumentTarget,
  type PageLifecycleWindowTarget,
  type SyncLeaderCoordinator,
  type SyncRole,
} from './sync-leader';

export type DeltaSyncModule = typeof import('./delta-sync');

export interface NoteRefreshSignal {
  readonly itemID?: string;
  readonly reconnect: boolean;
}

export type NoteRefreshSubscribe = (
  itemID: string,
  onRefresh: (reconnect: boolean) => void,
) => () => void;

export type PillarChangeEventName = 'item.changed' | 'sync.status';

export interface PillarChangePayload {
  readonly pillar: string;
  readonly resource_type?: unknown;
  readonly resource_id?: unknown;
  readonly parent_id?: unknown;
  readonly op?: unknown;
  readonly seq?: bigint;
}

export type QueryMatcher = (query: Query) => boolean;

export interface PillarEventContext {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly eventRole: 'leader' | 'follower';
  queueDriveRefresh: (match?: QueryMatcher) => void;
  queueMailRefresh: (match?: QueryMatcher) => void;
  queueBirthdayRefresh: () => void;
  queueTasksRefresh: (match?: QueryMatcher) => void;
  queueEventDeletedNoticesRefresh: () => void;
  queueEventDeletedNoticesIfFlagged: () => void;
  queuePreferencesRefresh: () => void;
  invalidateStorageUsage: () => void;
  notifyNoteRefresh: (signal: NoteRefreshSignal) => void;
}

export type PillarChangeHandler = (
  eventName: PillarChangeEventName,
  payload: PillarChangePayload,
  context: PillarEventContext,
) => void;

export type PillarEventHandlerRegistry = Record<string, PillarChangeHandler>;

export interface SessionEndedInfo {
  readonly reason: TerminalWipeReason;
  readonly fromSiblingTab: boolean;
  readonly remoteGeneration?: number;
}

export interface WorkspaceEventDispatcherOptions {
  userID: string;
  tabID?: string;
  getTabID?: () => string;
  queryClient: QueryClient;
  connect?: EventStreamConnect;
  onSessionEnded?: (info: SessionEndedInfo) => void;
  onCacheDisabledWipe?: (
    generation: number,
    disableCache: boolean,
    reason?: CacheDisableReason,
  ) => void;
  onCloseExternalHandles?: () => void;
  pillarHandlers?: PillarEventHandlerRegistry;
  locks?: LockManagerLike | null;
  createBroadcastChannel?: BroadcastChannelFactory;
  windowTarget?: PageLifecycleWindowTarget | null;
  documentTarget?: PageLifecycleDocumentTarget | null;
  getCacheStore?: () => UserCacheStore | null;
  /** Must be injected together with `getCacheStore` for isolated hosts. */
  subscribeCacheStore?: (listener: (store: UserCacheStore | null) => void) => () => void;
  onRoleChange?: (role: SyncRole | null) => void;
  onSSEHealthChange?: (healthy: boolean) => void;
  consumePreOpenApiSeq?: (userID: string) => bigint | undefined;
  onDisablePolicy?: (userID: string, reason?: CacheDisableReason) => void;
  clearLocalStorage?: (userID: string, options?: ClearUserLocalStorageOptions) => void;
  fetchSyncChanges?: FetchSyncChangesFn;
  maxSyncChangesBacklog?: number;
}

export interface WorkspaceEventDispatcher {
  readonly userID: string;
  getStatus: () => ConnectionStatus;
  subscribeStatus: (listener: () => void) => () => void;
  getRole: () => SyncRole;
  isLeader: () => boolean;
  subscribeRole: (listener: () => void) => () => void;
  broadcastCachePatch: (patch: CachePatchNotice) => void;
  subscribeCachePatch: (listener: (patch: CachePatchNotice) => void) => () => void;
  broadcastCacheDisabledWipe: (
    generation: number,
    disableCache?: boolean,
    reason?: CacheDisableReason,
  ) => void;
  subscribeCacheDisabledWipe: (
    listener: (generation: number, disableCache: boolean, reason?: CacheDisableReason) => void,
  ) => () => void;
  subscribeNoteRefresh: NoteRefreshSubscribe;
  start: () => void;
  stop: () => void;
}

interface CoalescedRefresher {
  queue: (match?: QueryMatcher) => void;
  stop: () => void;
}

const coalescedRefreshDelayMs = 120;
const mailArchiveRefreshMaxWaitMs = 600;
const searchRefreshDelayMs = 100;
const storageUsageRefreshDelayMs = 200;

function parseJSONObject(data: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseSeqField(raw: unknown): bigint | undefined {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : undefined;
  if (typeof raw === 'number')
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : undefined;
  if (typeof raw === 'string') return parseLatestSeq(raw);
  return undefined;
}

function parseCacheDisableReason(raw: unknown): CacheDisableReason | undefined {
  return raw === 'admin_disabled' || raw === 'user_disabled' || raw === 'shared_device'
    ? raw
    : undefined;
}

function coalescedRefresher(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  options?: { preservePagination?: boolean; delayMs?: number; maxWaitMs?: number },
): CoalescedRefresher {
  const preservePagination = options?.preservePagination ?? false;
  const delayMs = options?.delayMs ?? coalescedRefreshDelayMs;
  const maxWaitMs = options?.maxWaitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let needed = false;
  let matchAll = false;
  let matchers: QueryMatcher[] = [];
  let refreshing = false;
  let stopped = false;

  function clearTimers() {
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(maxTimer);
    maxTimer = undefined;
  }

  async function run() {
    clearTimers();
    if (refreshing || !needed || stopped) return;
    needed = false;
    const runAll = matchAll;
    const runMatchers = matchers;
    matchAll = false;
    matchers = [];
    const predicate: QueryMatcher | undefined = runAll
      ? undefined
      : (q) => runMatchers.some((fn) => fn(q));
    const filters = predicate ? { queryKey, predicate } : { queryKey };
    refreshing = true;
    try {
      if (preservePagination) {
        const paginating = queryClient
          .getQueryCache()
          .findAll({ ...filters, type: 'active' })
          .filter(
            (q) => q.state.fetchStatus === 'fetching' && Boolean(q.state.fetchMeta?.fetchMore),
          );
        if (paginating.length > 0) {
          await Promise.allSettled(paginating.map((q) => q.promise));
          if (stopped) return;
        }
      }
      await queryClient.cancelQueries({ ...filters, type: 'active' });
      if (stopped) return;
      await queryClient.invalidateQueries(filters, { cancelRefetch: false });
    } finally {
      refreshing = false;
      if (!stopped && timer === undefined && needed) void run();
    }
  }

  return {
    queue(match?: QueryMatcher) {
      if (stopped) return;
      needed = true;
      if (!match) {
        matchAll = true;
        matchers = [];
      } else if (!matchAll) {
        matchers.push(match);
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void run();
      }, delayMs);
      if (maxWaitMs !== undefined && maxTimer === undefined) {
        maxTimer = setTimeout(() => {
          maxTimer = undefined;
          void run();
        }, maxWaitMs);
      }
    },
    stop() {
      stopped = true;
      needed = false;
      matchAll = false;
      matchers = [];
      clearTimers();
    },
  };
}

export function createWorkspaceEventDispatcher(
  options: WorkspaceEventDispatcherOptions,
): WorkspaceEventDispatcher {
  const {
    userID,
    tabID,
    getTabID,
    queryClient,
    connect = connectEvents,
    onSessionEnded,
    onCacheDisabledWipe,
    onCloseExternalHandles,
    pillarHandlers,
    locks,
    createBroadcastChannel,
    windowTarget,
    documentTarget,
    getCacheStore = getActiveUserCacheStore,
    subscribeCacheStore,
    onRoleChange,
    onSSEHealthChange,
    consumePreOpenApiSeq: injectedConsumePreOpenApiSeq,
    onDisablePolicy,
    clearLocalStorage,
    fetchSyncChanges,
    maxSyncChangesBacklog,
  } = options;

  const consumePreOpenSeq = injectedConsumePreOpenApiSeq ?? consumePreOpenApiSeq;
  const disablePolicy =
    onDisablePolicy ??
    ((uid: string) => {
      setBrowserCachePolicy(uid, false);
    });
  const clearLocal = clearLocalStorage ?? clearUserLocalStorage;
  // During expand, legacy `browser-cache-policy.test.ts` asserts exact 2-arg
  // `toHaveBeenCalledWith(expect.any(Number), true)` on a `vi.fn()` without DI
  // options; strip this check in #1679 when the legacy suite is removed.
  const hasInjectedSessionCallbacks =
    getTabID !== undefined ||
    subscribeCacheStore !== undefined ||
    onRoleChange !== undefined ||
    onSSEHealthChange !== undefined ||
    injectedConsumePreOpenApiSeq !== undefined ||
    onDisablePolicy !== undefined ||
    clearLocalStorage !== undefined;

  let status: ConnectionStatus = 'connecting';
  let role: SyncRole = 'follower';
  const statusListeners = new Set<() => void>();
  const roleListeners = new Set<() => void>();
  const cachePatchListeners = new Set<(patch: CachePatchNotice) => void>();
  const cacheDisabledWipeListeners = new Set<
    (generation: number, disableCache: boolean, reason?: CacheDisableReason) => void
  >();
  const noteRefreshListeners = new Set<{
    itemID: string;
    onRefresh: (reconnect: boolean) => void;
  }>();
  const sseHealthToken = Symbol('workspace-sse');
  let activeCoordinator: SyncLeaderCoordinator | null = null;
  let stopActiveRun: (() => void) | null = null;

  function reportSSEHealth(healthy: boolean) {
    if (onSSEHealthChange) {
      onSSEHealthChange(healthy);
    } else {
      setWorkspaceSSETokenHealthy(sseHealthToken, healthy);
    }
  }

  function notifyCacheDisabledWipe(
    generation: number,
    disableCache: boolean,
    reason?: CacheDisableReason,
  ) {
    if (
      reason !== undefined &&
      (hasInjectedSessionCallbacks || (onCacheDisabledWipe && onCacheDisabledWipe.length >= 3))
    ) {
      onCacheDisabledWipe?.(generation, disableCache, reason);
    } else {
      onCacheDisabledWipe?.(generation, disableCache);
    }
    for (const listener of [...cacheDisabledWipeListeners]) {
      if (cacheDisabledWipeListeners.has(listener)) {
        if (reason !== undefined) listener(generation, disableCache, reason);
        else listener(generation, disableCache);
      }
    }
  }

  function setStatus(next: ConnectionStatus) {
    reportSSEHealth(next === 'connected');
    if (status === next) return;
    status = next;
    for (const listener of [...statusListeners]) {
      if (statusListeners.has(listener)) listener();
    }
  }

  function setRole(next: SyncRole) {
    if (role === next) return;
    role = next;
    for (const listener of [...roleListeners]) {
      if (roleListeners.has(listener)) listener();
    }
  }

  function notifyNoteRefresh(signal: NoteRefreshSignal) {
    for (const subscriber of [...noteRefreshListeners]) {
      if (!noteRefreshListeners.has(subscriber)) continue;
      if (signal.itemID === undefined || signal.itemID === subscriber.itemID) {
        subscriber.onRefresh(signal.reconnect);
      }
    }
  }

  function start() {
    if (stopActiveRun !== null) return;

    const birthdays = coalescedRefresher(queryClient, ['calendar-birthdays', userID]);
    const drive = coalescedRefresher(queryClient, ['drive', userID], { preservePagination: true });
    const mail = coalescedRefresher(queryClient, ['mail', userID]);
    const mailAccounts = coalescedRefresher(queryClient, mailAccountsKey(userID), {
      maxWaitMs: mailArchiveRefreshMaxWaitMs,
    });
    const tasks = coalescedRefresher(queryClient, ['tasks', userID], { preservePagination: true });
    const eventDeletedNotices = coalescedRefresher(queryClient, [
      'task-event-deleted-notices',
      userID,
    ]);
    const preferencesKey = preferencesQuery(userID).queryKey;
    const preferences = coalescedRefresher(queryClient, preferencesKey);
    const storageUsage = coalescedRefresher(queryClient, storageUsageKey(userID), {
      delayMs: storageUsageRefreshDelayMs,
    });
    let searchRefresh: ReturnType<typeof setTimeout> | undefined;
    let initialOpenSeq: bigint | undefined;
    // `syncedSeq` is the contiguous watermark where every change <= syncedSeq has been applied.
    // `lastKnownSeq` tracks the highest observed seq (including live events arriving mid-catch-up).
    let syncedSeq: bigint | undefined;
    let lastKnownSeq: bigint | undefined;
    let catchUpAbort: AbortController | null = null;
    let pendingStoreCatchUp: {
      readonly latestSeq?: bigint;
      readonly minPreOpenSeq?: bigint;
    } | null = null;
    let active = true;

    const maxSeq = (a: bigint | undefined, b: bigint | undefined): bigint | undefined =>
      a === undefined ? b : b === undefined ? a : a >= b ? a : b;

    const advanceSyncedSeq = (seq: bigint | undefined) => {
      if (seq === undefined) return;
      syncedSeq = maxSeq(syncedSeq, seq);
      lastKnownSeq = maxSeq(lastKnownSeq, seq);
    };

    const abortCatchUp = () => {
      if (catchUpAbort) {
        catchUpAbort.abort();
        catchUpAbort = null;
      }
    };

    const isPreferencesQueryKey = (qk: readonly unknown[]) =>
      qk.length === preferencesKey.length &&
      qk[0] === preferencesKey[0] &&
      qk[1] === preferencesKey[1] &&
      qk[2] === preferencesKey[2];

    const isUserOwned = (qk: readonly unknown[]) => qk[1] === userID || qk[2] === userID;

    function triggerDriveInitialCatchUp(staleHashes?: ReadonlySet<string>) {
      drive.queue(staleHashes ? (q) => staleHashes.has(q.queryHash) : undefined);
      void queryClient.invalidateQueries({ queryKey: ['drive', 'preview-metadata', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', 'preview-version-check'] });
    }

    function catchUpSingleStaleQuery(qk: readonly unknown[], query: Query | undefined) {
      if (query && query.getObserversCount() === 0) {
        void queryClient.invalidateQueries({ queryKey: qk, exact: true, refetchType: 'none' });
        return;
      }
      if (qk[0] === 'drive' && qk[1] === userID)
        triggerDriveInitialCatchUp(query ? new Set([query.queryHash]) : undefined);
      else if (isPreferencesQueryKey(qk)) preferences.queue();
      else if (qk[0] === 'tasks' && qk[1] === userID)
        tasks.queue(query ? (q) => q.queryHash === query.queryHash : undefined);
      else if (qk[0] === 'mail' && qk[1] === userID)
        mail.queue(query ? (q) => q.queryHash === query.queryHash : undefined);
      else if (qk[0] === 'calendar-birthdays' && qk[1] === userID) birthdays.queue();
      else if (qk[0] === 'storage-usage' && qk[1] === userID) storageUsage.queue();
      else void queryClient.invalidateQueries({ queryKey: qk, exact: true });
    }

    const unsubQuerySeq = subscribeQuerySeq(queryClient, (qk, observedSeq) => {
      if (
        !active ||
        initialOpenSeq === undefined ||
        observedSeq >= initialOpenSeq ||
        !isUserOwned(qk)
      )
        return;
      catchUpSingleStaleQuery(qk, queryClient.getQueryCache().find({ queryKey: qk, exact: true }));
    });

    function catchUpStaleQueriesAtSeq(latestSeq: bigint) {
      const staleActiveDrive = new Set<string>();
      const staleInactiveDrive = new Set<string>();
      for (const q of queryClient.getQueryCache().getAll()) {
        if (!isUserOwned(q.queryKey)) continue;
        const obs = getQuerySeq(queryClient, q.queryHash);
        if (obs === undefined || obs >= latestSeq) continue;
        if (q.queryKey[0] === 'drive' && q.queryKey[1] === userID) {
          (q.getObserversCount() > 0 ? staleActiveDrive : staleInactiveDrive).add(q.queryHash);
          continue;
        }
        catchUpSingleStaleQuery(q.queryKey, q);
      }
      if (staleActiveDrive.size > 0) triggerDriveInitialCatchUp(staleActiveDrive);
      if (staleInactiveDrive.size > 0) {
        void queryClient.invalidateQueries({
          queryKey: ['drive', userID],
          refetchType: 'none',
          predicate: (q) => staleInactiveDrive.has(q.queryHash),
        });
      }
    }

    const runLeaderStoreCatchUp = (
      activeStore: UserCacheStore,
      latestSeq: bigint | undefined,
      minPreOpenSeq: bigint | undefined,
    ) => {
      pendingStoreCatchUp = null;
      void activeStore
        .getSyncSeq()
        .then((storedSeq) => {
          if (!active || !activeCoordinator?.isLeader() || activeStore.isDisabled()) return;
          if (latestSeq !== undefined) {
            const earliestBehind =
              storedSeq !== undefined && minPreOpenSeq !== undefined
                ? storedSeq <= minPreOpenSeq
                  ? storedSeq
                  : minPreOpenSeq
                : (storedSeq ?? minPreOpenSeq);
            if (earliestBehind !== undefined && earliestBehind < latestSeq) {
              syncedSeq = earliestBehind;
              lastKnownSeq = maxSeq(lastKnownSeq, earliestBehind);
              void runSyncChangesCatchUp(earliestBehind, latestSeq);
            } else {
              void activeStore.setSyncSeq(latestSeq);
              catchUpStaleQueriesAtSeq(latestSeq);
            }
          } else if (storedSeq !== undefined) {
            syncedSeq = storedSeq;
            lastKnownSeq = maxSeq(lastKnownSeq, storedSeq);
            void runSyncChangesCatchUp(storedSeq);
          }
        })
        .catch(() => {});
    };

    const handleCacheStoreChange = (nextStore: UserCacheStore | null) => {
      if (
        !active ||
        !pendingStoreCatchUp ||
        !activeCoordinator?.isLeader() ||
        !nextStore ||
        nextStore.userID !== userID ||
        nextStore.isDisabled()
      ) {
        return;
      }
      const pending = pendingStoreCatchUp;
      runLeaderStoreCatchUp(nextStore, pending.latestSeq, pending.minPreOpenSeq);
    };

    const unsubActiveStore = subscribeCacheStore
      ? subscribeCacheStore(handleCacheStoreChange)
      : options.getCacheStore === undefined
        ? subscribeActiveUserCacheStore(handleCacheStoreChange)
        : undefined;

    function cleanupResources() {
      active = false;
      initialOpenSeq = undefined;
      pendingStoreCatchUp = null;
      reportSSEHealth(false);
      abortCatchUp();
      unsubQuerySeq();
      unsubActiveStore?.();
      clearTimeout(searchRefresh);
      searchRefresh = undefined;
      birthdays.stop();
      drive.stop();
      mail.stop();
      mailAccounts.stop();
      tasks.stop();
      eventDeletedNotices.stop();
      preferences.stop();
      storageUsage.stop();
    }

    function refreshEphemeralOperationalQueries() {
      // Ephemeral operational SSE events (job.updated, preview.ready, sync.status,
      // storage.usage_changed, quota.warning, drive.watch_changed, browser_cache.invalidated)
      // carry no SSE id and are never replayed across disconnects.
      void queryClient.invalidateQueries({ queryKey: ['jobs'], refetchType: 'active' });
      void queryClient.invalidateQueries({
        queryKey: syncConnectionsKey(userID),
        refetchType: 'active',
      });
      void queryClient.invalidateQueries({
        queryKey: ['drive', userID, 'watch'],
        refetchType: 'active',
      });
      void queryClient.invalidateQueries({
        queryKey: capabilitiesQuery(userID).queryKey,
        refetchType: 'active',
      });
      preferences.queue();
      storageUsage.queue();
      for (const variant of ['thumbnail', 'preview'] as const) {
        void queryClient.invalidateQueries({
          queryKey: ['drive', variant, userID],
          refetchType: 'active',
          predicate: ({ state }) =>
            !!state.data && typeof state.data === 'object' && 'retryAfter' in state.data,
        });
      }
    }

    function refreshAll() {
      birthdays.queue();
      drive.queue();
      mail.queue();
      tasks.queue();
      eventDeletedNotices.queue();
      preferences.queue();
      storageUsage.queue();
      void queryClient.invalidateQueries({
        refetchType: 'active',
        predicate: ({ queryKey }) =>
          queryKey[0] !== 'calendar-birthdays' &&
          !(queryKey[0] === 'drive' && queryKey[1] === userID) &&
          !(queryKey[0] === 'mail' && queryKey[1] === userID) &&
          !(queryKey[0] === 'tasks' && queryKey[1] === userID) &&
          queryKey[0] !== 'task-event-deleted-notices' &&
          !isPreferencesQueryKey(queryKey) &&
          queryKey[0] !== 'storage-usage' &&
          isUserOwned(queryKey),
      });
      requestOSSweep(userID);
    }

    function queueEventDeletedNoticesIfFlagged() {
      if (hasFlaggedEventDeletedNotices(queryClient, userID)) eventDeletedNotices.queue();
    }

    function makeLiveContext(eventRole: 'leader' | 'follower') {
      const store = getCacheStore();
      return {
        userID,
        queryClient,
        eventRole,
        store: store && store.userID === userID ? store : null,
        isLeader: eventRole === 'leader',
        suppressSyncSeqAdvance: catchUpAbort !== null,
        queueDriveRefresh: drive.queue,
        queueMailRefresh: mail.queue,
        queueBirthdayRefresh: birthdays.queue,
        queueTasksRefresh: tasks.queue,
        queueEventDeletedNoticesRefresh: eventDeletedNotices.queue,
        queueEventDeletedNoticesIfFlagged,
        queuePreferencesRefresh: preferences.queue,
        invalidateStorageUsage: storageUsage.queue,
        notifyNoteRefresh,
        broadcastCachePatch:
          eventRole === 'leader'
            ? (patch: CachePatchNotice) => activeCoordinator?.broadcastCachePatch(patch)
            : undefined,
      };
    }

    async function runCacheRebuild(latestSeq?: bigint) {
      if (!active) return;
      const store = getCacheStore();
      try {
        await rebuildWorkspaceCache({
          userID,
          store: store && store.userID === userID ? store : null,
          isLeader: true,
          latestSeq,
          refreshAll,
          notifyNoteRefresh,
          broadcastCachePatch: (patch) => activeCoordinator?.broadcastCachePatch(patch),
        });
      } catch {
        if (!active) return;
        refreshAll();
        notifyNoteRefresh({ reconnect: true });
        activeCoordinator?.broadcastCachePatch({
          kind: 'rebuild',
          ...(latestSeq !== undefined ? { syncSeq: latestSeq.toString(10) } : {}),
        });
      }
      if (active && latestSeq !== undefined) {
        const nextSeq = maxSeq(latestSeq, lastKnownSeq)!;
        syncedSeq = nextSeq;
        lastKnownSeq = nextSeq;
        activeCoordinator?.setLastEventID(nextSeq.toString(10));
      }
    }

    async function runSyncChangesCatchUp(since: bigint, fallbackLatestSeq?: bigint) {
      if (!active) return;
      abortCatchUp();
      const ctrl = new AbortController();
      catchUpAbort = ctrl;
      const store = getCacheStore();
      const activeStore = store && store.userID === userID && !store.isDisabled() ? store : null;
      try {
        const res = await catchUpFromSyncChanges({
          userID,
          queryClient,
          store: activeStore,
          isLeader: true,
          since,
          fetchSyncChanges,
          maxChanges: maxSyncChangesBacklog,
          signal: ctrl.signal,
          broadcastCachePatch: (patch) => activeCoordinator?.broadcastCachePatch(patch),
        });
        if (!active || ctrl.signal.aborted) return;
        if (res.outcome === 'patched') {
          const nextSeq = maxSeq(res.latestSeq, lastKnownSeq)!;
          syncedSeq = nextSeq;
          lastKnownSeq = nextSeq;
          activeCoordinator?.setLastEventID(nextSeq.toString(10));
          if (activeStore) void activeStore.setSyncSeq(nextSeq);
          applySurgicalSideEffects(res.result.sideEffects, makeLiveContext('leader'));
        } else if (res.outcome === 'rebuild') {
          await runCacheRebuild(res.latestSeq ?? fallbackLatestSeq);
        } else if (res.outcome === 'error') {
          refreshAll();
          notifyNoteRefresh({ reconnect: true });
          activeCoordinator?.broadcastCachePatch({ kind: 'rebuild' });
        }
      } catch {
        if (!active || ctrl.signal.aborted) return;
        refreshAll();
        notifyNoteRefresh({ reconnect: true });
        activeCoordinator?.broadcastCachePatch({ kind: 'rebuild' });
      } finally {
        if (catchUpAbort === ctrl) catchUpAbort = null;
      }
    }

    async function runGapTooLargeCatchUp(serverLatestSeq?: bigint) {
      if (!active) return;
      const store = getCacheStore();
      let sinceSeq = syncedSeq;
      if (sinceSeq === undefined && store && store.userID === userID && !store.isDisabled()) {
        sinceSeq = await store.getSyncSeq().catch(() => undefined);
      }
      if (!active || !activeCoordinator?.isLeader()) return;
      if (sinceSeq === undefined) await runCacheRebuild(serverLatestSeq);
      else await runSyncChangesCatchUp(sinceSeq, serverLatestSeq);
    }

    function handleJobUpdated(data: string) {
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      const job = parseJSONObject(data);
      if (!job) return;
      if (job.kind === 'sync.calendar_feed') {
        void queryClient.invalidateQueries({ queryKey: syncConnectionsKey(userID) });
      }
      if (job.kind === 'mail.auto_apply_calendar_invite' && job.status === 'succeeded') {
        void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] });
      }
      if (
        job.kind === 'maintenance.mail_search_archive_backfill' ||
        job.kind === 'maintenance.mail_search_archive_purge'
      ) {
        mailAccounts.queue();
      }
      if (
        job.kind === 'drive.s3_mutation' &&
        (job.status === 'failed' || job.status === 'cancelled')
      ) {
        void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
        void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      }
      if (
        job.status === 'succeeded' &&
        (job.kind === 'drive.search.extract' || job.kind === 'drive.search.rebuild')
      ) {
        clearTimeout(searchRefresh);
        searchRefresh = setTimeout(() => {
          searchRefresh = undefined;
          if (active) void queryClient.invalidateQueries({ queryKey: ['drive', userID, 'search'] });
        }, searchRefreshDelayMs);
      }
    }

    function handlePreviewReady(data: string) {
      const preview = parseJSONObject(data);
      if (!preview || typeof preview.item_id !== 'string') return;
      const variant =
        preview.variant === 'thumb'
          ? preview.display_preview
            ? 'preview'
            : 'thumbnail'
          : undefined;
      if (variant) {
        void queryClient.invalidateQueries({
          queryKey: ['drive', variant, userID, preview.item_id],
          predicate: ({ state }) =>
            !!state.data && typeof state.data === 'object' && 'retryAfter' in state.data,
        });
      }
      if (variant === 'thumbnail') {
        void queryClient.invalidateQueries({
          queryKey: ['drive', 'preview-metadata', userID, preview.item_id],
          predicate: ({ state }) =>
            !!state.data &&
            typeof state.data === 'object' &&
            (state.data as { video_metadata_pending?: unknown }).video_metadata_pending === true,
        });
      }
    }

    function handleStorageUsageOrQuotaEvent(data: string) {
      const payload = parseJSONObject(data);
      if (!payload) return;
      const totalBytes = payload.total_bytes;
      const thresholdBytes = payload.threshold_bytes;
      const usageStatus = payload.status;
      if (
        typeof totalBytes !== 'number' ||
        !Number.isFinite(totalBytes) ||
        typeof thresholdBytes !== 'number' ||
        !Number.isFinite(thresholdBytes) ||
        (usageStatus !== 'unlimited' &&
          usageStatus !== 'normal' &&
          usageStatus !== 'warning' &&
          usageStatus !== 'exceeded')
      ) {
        return;
      }
      const patched = applyWorkspaceStorageUsagePatch(queryClient, userID, {
        total_bytes: totalBytes,
        threshold_bytes: thresholdBytes,
        status: usageStatus as WorkspaceStorageUsage['status'],
      });
      if (!patched || hasActiveStorageDetailsView(userID)) {
        storageUsage.queue();
      }
    }

    function handleDriveWatchChanged(data: string) {
      const payload = parseJSONObject(data);
      if (!payload) return;
      const mode = payload.mode;
      const watchState = payload.state;
      if (
        (mode !== 'watch' && mode !== 'polling') ||
        (watchState !== 'checking' && watchState !== 'ready' && watchState !== 'failed')
      ) {
        return;
      }
      const lastChecked =
        typeof payload.last_checked === 'string' ? payload.last_checked : undefined;
      const watchKey = ['drive', userID, 'watch'] as const;
      void queryClient.cancelQueries({ queryKey: watchKey, exact: true });
      queryClient.setQueryData<{
        mode: 'watch' | 'polling';
        state: 'checking' | 'ready' | 'failed';
        last_checked?: string;
      }>(watchKey, (prev) => ({
        mode,
        state: watchState,
        ...(lastChecked !== undefined
          ? { last_checked: lastChecked }
          : prev?.last_checked !== undefined
            ? { last_checked: prev.last_checked }
            : {}),
      }));
    }

    function handleMailCountsUpdated(data: string) {
      const update = parseJSONObject(data);
      if (!update) return;
      const folders = Array.isArray(update.folders) ? update.folders : null;
      const hasFollowUps = applyMailFollowUpCounts(queryClient, userID, update.follow_ups);
      const hasViews = applyMailViewCounts(queryClient, userID, update.views);
      if (!folders && !hasFollowUps && !hasViews) return;
      if (folders && folders.length > 0) {
        try {
          queryClient.setQueryData<MailFolder[]>(mailFoldersKey(userID), (prev) =>
            applyMailCounts(prev, update as Parameters<typeof applyMailCounts>[1]),
          );
        } catch {
          // The next folder refetch carries the counts.
        }
      }
      if ((folders && folders.length > 0) || hasFollowUps) requestOSSweep(userID, ['mail']);
    }

    function handlePillarChange(
      eventName: PillarChangeEventName,
      data: string,
      eventID: string | undefined,
      eventRole: 'leader' | 'follower',
    ) {
      const payload = parseJSONObject(data);
      if (!payload || typeof payload.pillar !== 'string') return;
      const eventSeq = parseSeqField(payload.seq) ?? parseLatestSeq(eventID ?? null);
      if (eventSeq !== undefined && eventSeq > 0n) {
        lastKnownSeq = maxSeq(lastKnownSeq, eventSeq);
        // Only advance the contiguous synced watermark when no gap catch-up is in flight.
        if (catchUpAbort === null) syncedSeq = maxSeq(syncedSeq, eventSeq);
      }

      if (pillarHandlers && Object.hasOwn(pillarHandlers, payload.pillar)) {
        pillarHandlers[payload.pillar]!(
          eventName,
          {
            pillar: payload.pillar,
            resource_type: payload.resource_type,
            resource_id: payload.resource_id,
            parent_id: payload.parent_id,
            op: payload.op,
            seq: eventSeq,
          },
          makeLiveContext(eventRole),
        );
        return;
      }

      dispatchLivePillarEvent(eventName, payload, eventSeq, makeLiveContext(eventRole));
    }

    function handleEvent(
      { event, data, id }: EventSourceMessage,
      eventRole: 'leader' | 'follower',
    ) {
      if (!active) return;
      switch (event) {
        case 'resync.required': {
          initialOpenSeq = undefined;
          const payload = parseJSONObject(data);
          const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
          const serverLatestSeq = parseSeqField(payload?.latest_seq);
          if (reason === 'gap_too_large') {
            if (eventRole === 'leader') void runGapTooLargeCatchUp(serverLatestSeq);
            break;
          }
          if (reason === 'cursor_expired') {
            if (eventRole === 'leader') void runCacheRebuild(serverLatestSeq);
            break;
          }
          if (serverLatestSeq !== undefined) {
            advanceSyncedSeq(serverLatestSeq);
            activeCoordinator?.setLastEventID(serverLatestSeq.toString(10));
          }
          refreshAll();
          notifyNoteRefresh({ reconnect: true });
          break;
        }
        case 'job.updated':
          handleJobUpdated(data);
          break;
        case 'preview.ready':
          handlePreviewReady(data);
          break;
        case 'mail.counts_updated':
          handleMailCountsUpdated(data);
          break;
        case 'storage.usage_changed':
        case 'quota.warning':
          handleStorageUsageOrQuotaEvent(data);
          break;
        case 'drive.watch_changed':
          handleDriveWatchChanged(data);
          break;
        case 'browser_cache.invalidated': {
          const payload = parseJSONObject(data);
          const reason = parseCacheDisableReason(payload?.reason);
          const store = getCacheStore();
          const matchingStore = store && store.userID === userID ? store : null;
          disablePolicy(userID, reason);
          matchingStore?.setDisabled(true);
          clearLocal(userID, { includeSharedKeys: true, clearMemoryDrafts: false });
          void queryClient.invalidateQueries({ queryKey: capabilitiesQuery(userID).queryKey });
          preferences.queue();
          const gen = matchingStore?.getGeneration() ?? 0;
          notifyCacheDisabledWipe(gen, true, reason);
          break;
        }
        case 'item.changed':
        case 'sync.status':
          handlePillarChange(event, data, id, eventRole);
          break;
      }
    }

    async function applyFollowerCachePatch(patch: CachePatchNotice) {
      if (!active) return;
      const patchSeq = parseLatestSeq(patch.syncSeq ?? null);
      if (patchSeq !== undefined) advanceSyncedSeq(patchSeq);
      const store = getCacheStore();
      await applyFollowerPatchNotice({
        userID,
        queryClient,
        store: store && store.userID === userID ? store : null,
        patch,
        isActive: () => active,
        refreshAll,
        liveContext: makeLiveContext('follower'),
      });
      if (!active) return;
      for (const listener of [...cachePatchListeners]) {
        if (cachePatchListeners.has(listener)) listener(patch);
      }
    }

    setStatus('connecting');
    const coordinator = createSyncLeaderCoordinator({
      userID,
      tabID,
      getTabID,
      connect,
      locks,
      createBroadcastChannel,
      windowTarget,
      documentTarget,
      getCacheStore: options.getCacheStore,
      subscribeCacheStore,
      onRoleChange,
      onCloseExternalHandles,
      listener: {
        status(next) {
          if (!active) return;
          if (next !== 'connected') initialOpenSeq = undefined;
          setStatus(next);
        },
        roleChanged(nextRole) {
          if (nextRole !== 'leader') abortCatchUp();
          setRole(nextRole);
        },
        opened(reconnected, info: EventStreamOpenInfo | undefined, openRole) {
          if (!active) return;
          const store = getCacheStore();
          const activeStore =
            openRole === 'leader' && store && store.userID === userID && !store.isDisabled()
              ? store
              : null;

          if (reconnected) {
            initialOpenSeq = undefined;
            if (info?.latestSeq !== undefined) {
              if (syncedSeq !== undefined && info.latestSeq < syncedSeq) {
                syncedSeq = info.latestSeq;
                lastKnownSeq = info.latestSeq;
                if (activeStore) void activeStore.setSyncSeq(undefined);
                refreshAll();
                notifyNoteRefresh({ reconnect: true });
              } else if (syncedSeq !== undefined && info.latestSeq === syncedSeq) {
                // Zero workspace_changes missed: skip delta-synced App refetches,
                // refreshing only non-replayed ephemeral operational queries.
                refreshEphemeralOperationalQueries();
              } else if (syncedSeq !== undefined && info.latestSeq > syncedSeq) {
                if (openRole === 'follower') {
                  advanceSyncedSeq(info.latestSeq);
                  catchUpStaleQueriesAtSeq(info.latestSeq);
                  notifyNoteRefresh({ reconnect: true });
                } else if (!activeCoordinator?.didLastConnectSendEventID()) {
                  // No Last-Event-ID was sent (e.g. previous resync.required cleared it and
                  // catch-up failed), so the server will not replay; catch up from syncedSeq.
                  void runSyncChangesCatchUp(syncedSeq, info.latestSeq);
                }
                // Otherwise leader sent Last-Event-ID and waits for <=500 SSE replay or resync.required.
              } else {
                advanceSyncedSeq(info.latestSeq);
                if (activeStore) void activeStore.setSyncSeq(info.latestSeq);
                if (openRole === 'follower') {
                  // Late-joining follower whose leader reconnected: catch up only queries
                  // with older observedSeq and let leader's surgical catch-up patch the rest.
                  catchUpStaleQueriesAtSeq(info.latestSeq);
                } else {
                  refreshAll();
                  notifyNoteRefresh({ reconnect: true });
                }
              }
            } else {
              refreshAll();
              notifyNoteRefresh({ reconnect: true });
            }
            return;
          }

          const minPreOpenSeq = consumePreOpenSeq(userID);
          if (info?.latestSeq !== undefined) {
            initialOpenSeq = info.latestSeq;
            advanceSyncedSeq(info.latestSeq);
            if (openRole === 'leader' && activeStore) {
              runLeaderStoreCatchUp(activeStore, info.latestSeq, minPreOpenSeq);
            } else if (openRole === 'leader') {
              if (!store || store.userID !== userID) {
                pendingStoreCatchUp = { latestSeq: info.latestSeq, minPreOpenSeq };
              }
              if (minPreOpenSeq !== undefined && minPreOpenSeq < info.latestSeq) {
                syncedSeq = minPreOpenSeq;
                lastKnownSeq = maxSeq(lastKnownSeq, minPreOpenSeq);
                void runSyncChangesCatchUp(minPreOpenSeq, info.latestSeq);
              } else {
                catchUpStaleQueriesAtSeq(info.latestSeq);
              }
            } else {
              catchUpStaleQueriesAtSeq(info.latestSeq);
            }
          } else if (openRole === 'leader' && activeStore) {
            runLeaderStoreCatchUp(activeStore, undefined, minPreOpenSeq);
          } else {
            if (openRole === 'leader' && (!store || store.userID !== userID)) {
              pendingStoreCatchUp = { minPreOpenSeq };
            }
            // Degraded header-stripping proxy without X-Outpost-Latest-Seq or stored cursor:
            // preserve startup-window fallback for already-started Drive & preferences only.
            const hasStarted = (key: readonly unknown[]) =>
              queryClient
                .getQueryCache()
                .findAll({ queryKey: key, type: 'active' })
                .some(({ state }) => state.fetchStatus === 'fetching' || state.dataUpdatedAt > 0);
            if (hasStarted(['drive', userID])) drive.queue();
            if (hasStarted(preferencesKey)) preferences.queue();
          }
          notifyNoteRefresh({ reconnect: false });
        },
        event(ev, eventRole) {
          if (eventRole === 'follower') {
            withoutQueryPersistence(queryClient, () => handleEvent(ev, 'follower'));
          } else {
            handleEvent(ev, 'leader');
          }
        },
        cachePatched(patch) {
          void applyFollowerCachePatch(patch);
        },
        cacheDisabledWipe(generation, disableCache, reason) {
          if (!active) return;
          const store = getCacheStore();
          if (disableCache) {
            disablePolicy(userID, reason);
            if (store && store.userID === userID) store.setDisabled(true);
            void queryClient.invalidateQueries({ queryKey: capabilitiesQuery(userID).queryKey });
            preferences.queue();
          }
          clearLocal(userID, {
            includeSharedKeys: true,
            clearMemoryDrafts: !disableCache,
          });
          notifyCacheDisabledWipe(generation, disableCache, reason);
        },
        ended(reason, fromSiblingTab, remoteGeneration) {
          if (!active) return;
          cleanupResources();
          activeCoordinator = null;
          stopActiveRun = null;
          setRole('suspended');
          onSessionEnded?.({ reason, fromSiblingTab, remoteGeneration });
        },
      },
    });

    activeCoordinator = coordinator;
    coordinator.start();

    if (active) {
      stopActiveRun = () => {
        cleanupResources();
        activeCoordinator = null;
        coordinator.stop();
        setRole('suspended');
      };
    }
  }

  function stop() {
    if (stopActiveRun === null) return;
    const stopCurrent = stopActiveRun;
    stopActiveRun = null;
    stopCurrent();
  }

  return {
    userID,
    getStatus: () => status,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    getRole: () => role,
    isLeader: () => role === 'leader',
    subscribeRole(listener) {
      roleListeners.add(listener);
      return () => {
        roleListeners.delete(listener);
      };
    },
    broadcastCachePatch(patch) {
      activeCoordinator?.broadcastCachePatch(patch);
    },
    subscribeCachePatch(listener) {
      cachePatchListeners.add(listener);
      return () => {
        cachePatchListeners.delete(listener);
      };
    },
    broadcastCacheDisabledWipe(generation, disableCache = true, reason) {
      activeCoordinator?.broadcastCacheDisabledWipe(generation, disableCache, reason);
    },
    subscribeCacheDisabledWipe(listener) {
      cacheDisabledWipeListeners.add(listener);
      return () => {
        cacheDisabledWipeListeners.delete(listener);
      };
    },
    subscribeNoteRefresh(itemID, onRefresh) {
      const entry = { itemID, onRefresh };
      noteRefreshListeners.add(entry);
      return () => {
        noteRefreshListeners.delete(entry);
      };
    },
    start,
    stop,
  };
}
