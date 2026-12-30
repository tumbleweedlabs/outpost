import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { withoutQueryPersistence } from '../session/query-persistence-suppression';

/**
 * Pure cache transform applied to each tracked query matching an optimistic
 * transaction's prefixes. Return `data` unchanged (by reference) when a query
 * is unaffected.
 */
export type OptimisticTransform = (queryKey: QueryKey, data: unknown) => unknown;

export interface OptimisticBeginOptions {
  /** Query key prefixes whose cached entries may be read or patched. */
  readonly prefixes: readonly QueryKey[];
  /** Pure transform representing this mutation's optimistic effect. */
  readonly apply: OptimisticTransform;
  /** Cancel in-flight refetches of already-cached queries under `prefixes` (default: true). */
  readonly cancel?: boolean;
}

export interface OptimisticCommitOptions {
  /**
   * Optional server-confirmed transform to bake into the base snapshot instead
   * of replaying the optimistic `apply` transform.
   */
  readonly confirmedApply?: OptimisticTransform;
  /**
   * Additional query keys to ensure exist in the confirmed base snapshot
   * (for example, a server-assigned detail entry) before settling.
   */
  readonly confirmedEntries?: ReadonlyArray<{
    readonly queryKey: QueryKey;
    readonly data: unknown;
  }>;
  /**
   * Optional reconciliation callback (such as `invalidateQueries`) deferred
   * until all active optimistic transactions in this scope have settled.
   */
  readonly onIdle?: () => unknown;
}

export interface OptimisticRollbackOptions {
  /**
   * Optional reconciliation callback (such as conflict refetch) deferred until
   * all active optimistic transactions in this scope have settled.
   */
  readonly onIdle?: () => unknown;
}

export interface OptimisticTransaction {
  readonly id: number;
  commit: (options?: OptimisticCommitOptions) => void;
  rollback: (options?: OptimisticRollbackOptions) => void;
}

export interface OptimisticScope {
  begin: (options: OptimisticBeginOptions) => OptimisticTransaction;
  /**
   * Serializes async work sharing any key in `keys` in exact start order so
   * rapid successive mutations on the same entity (star/unstar, pin/unpin,
   * Contact Group ETag updates) reach the server in user order while still
   * allowing the caller to apply optimistic UI immediately beforehand.
   */
  serialize: <T>(keys: string | readonly string[], run: () => Promise<T>) => Promise<T>;
  activeCount: () => number;
}

interface QueueTx {
  readonly id: number;
  readonly prefixes: readonly QueryKey[];
  state: 'pending' | 'committed';
  effectiveApply: OptimisticTransform;
  confirmedEntries?: ReadonlyArray<{ readonly queryKey: QueryKey; readonly data: unknown }>;
}

interface TrackedEntry {
  readonly queryKey: QueryKey;
  readonly initialData: unknown;
  baseData: unknown;
  lastWritten: unknown;
}

function queryExists(queryClient: QueryClient, queryKey: QueryKey): boolean {
  return queryClient.getQueryCache().find({ queryKey, exact: true }) !== undefined;
}

function createOptimisticScope(queryClient: QueryClient): OptimisticScope {
  let nextTxID = 1;
  const queue: QueueTx[] = [];
  const tracked = new Map<string, TrackedEntry>();
  const cancelledQueries = new Map<string, QueryKey>();
  const idleCallbacks: Array<() => unknown> = [];
  const keyChains = new Map<string, Promise<unknown>>();
  let hadConfirmedCommit = false;
  let hadAnyQueryAtStart = false;

  function isCacheWiped(): boolean {
    if (tracked.size > 0) {
      let anyAlive = false;
      for (const entry of tracked.values()) {
        if (queryExists(queryClient, entry.queryKey)) {
          anyAlive = true;
          break;
        }
      }
      if (!anyAlive) return true;
    }
    return hadAnyQueryAtStart && queryClient.getQueryCache().getAll().length === 0;
  }

  function rebaseTrackedEntries() {
    for (const entry of tracked.values()) {
      if (!queryExists(queryClient, entry.queryKey)) continue;
      const live = queryClient.getQueryData(entry.queryKey);
      if (!Object.is(live, entry.lastWritten)) {
        // An external update (autosave, SSE patch, refetch, or pagination page)
        // wrote fresher data while this transaction was in flight: rebase onto it
        // instead of reverting to a stale pre-transaction snapshot.
        entry.baseData = live;
        entry.lastWritten = live;
      }
    }
  }

  function captureAffectedQueries(prefixes: readonly QueryKey[], transform: OptimisticTransform) {
    for (const prefix of prefixes) {
      for (const [queryKey, currentData] of queryClient.getQueriesData({ queryKey: prefix })) {
        if (currentData === undefined) continue;
        const hash = hashKey(queryKey);
        if (tracked.has(hash)) continue;
        // Only track queries that this transform actually changes so unrelated
        // queries under the same prefix (e.g., an open note doc during a pin)
        // are never snapshotted or overwritten.
        const probe = transform(queryKey, currentData);
        if (!Object.is(probe, currentData)) {
          tracked.set(hash, {
            queryKey,
            initialData: currentData,
            baseData: currentData,
            lastWritten: currentData,
          });
        }
      }
    }
  }

  function cancelFetchingCachedQueries(prefixes: readonly QueryKey[]) {
    for (const prefix of prefixes) {
      const fetching = queryClient.getQueryCache().findAll({
        queryKey: prefix,
        predicate: (q) => q.state.fetchStatus === 'fetching' && q.state.data !== undefined,
      });
      for (const query of fetching) {
        cancelledQueries.set(query.queryHash, query.queryKey);
        void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
      }
    }
  }

  function applyQueueToCache(suppressPersistence: boolean) {
    if (isCacheWiped()) return;
    rebaseTrackedEntries();
    const write = () => {
      for (const entry of tracked.values()) {
        if (!queryExists(queryClient, entry.queryKey)) continue;
        let next = entry.baseData;
        for (const item of queue) {
          next = item.effectiveApply(entry.queryKey, next);
        }
        const current = queryClient.getQueryData(entry.queryKey);
        const changedFromInitial = !Object.is(entry.initialData, next);
        if (!Object.is(current, next) || (!suppressPersistence && changedFromInitial)) {
          entry.lastWritten = queryClient.setQueryData(entry.queryKey, next);
        } else {
          entry.lastWritten = current;
        }
      }
    };
    if (suppressPersistence) {
      withoutQueryPersistence(queryClient, write);
    } else {
      write();
    }
  }

  function foldCommittedHead() {
    if (isCacheWiped()) {
      while (queue.length > 0 && queue[0]!.state === 'committed') {
        queue.shift();
      }
      return;
    }
    rebaseTrackedEntries();
    while (queue.length > 0 && queue[0]!.state === 'committed') {
      const head = queue.shift()!;
      for (const entry of tracked.values()) {
        entry.baseData = head.effectiveApply(entry.queryKey, entry.baseData);
      }
      if (head.confirmedEntries) {
        for (const confirmed of head.confirmedEntries) {
          const hash = hashKey(confirmed.queryKey);
          const existing = tracked.get(hash);
          const hasRemainingPending = queue.some((item) => item.state === 'pending');
          if (!queryExists(queryClient, confirmed.queryKey)) {
            if (hasRemainingPending) {
              withoutQueryPersistence(queryClient, () => {
                queryClient.setQueryData(confirmed.queryKey, confirmed.data);
              });
            } else {
              queryClient.setQueryData(confirmed.queryKey, confirmed.data);
            }
          }
          tracked.set(hash, {
            queryKey: confirmed.queryKey,
            initialData: existing ? existing.initialData : undefined,
            baseData: confirmed.data,
            lastWritten: queryClient.getQueryData(confirmed.queryKey),
          });
        }
      }
    }
  }

  function hasPendingTx(): boolean {
    return queue.some((item) => item.state === 'pending');
  }

  function finishIfIdle() {
    if (hasPendingTx()) return;
    foldCommittedHead();
    const wiped = isCacheWiped();
    const persistConfirmed = hadConfirmedCommit;
    if (!wiped) {
      applyQueueToCache(!persistConfirmed);
    }
    const cancelledToRestart = [...cancelledQueries.values()];
    const callbacks = idleCallbacks.splice(0, idleCallbacks.length);
    tracked.clear();
    cancelledQueries.clear();
    hadConfirmedCommit = false;
    hadAnyQueryAtStart = false;

    if (wiped) return;

    for (const queryKey of cancelledToRestart) {
      if (queryExists(queryClient, queryKey)) {
        void queryClient.invalidateQueries({ queryKey, exact: true });
      }
    }
    for (const cb of callbacks) {
      try {
        void cb();
      } catch {
        // Reconciliation callbacks are best-effort.
      }
    }
  }

  function begin(options: OptimisticBeginOptions): OptimisticTransaction {
    const id = nextTxID++;
    if (queue.length === 0) {
      hadAnyQueryAtStart = queryClient.getQueryCache().getAll().length > 0;
    }
    if (options.cancel !== false) {
      cancelFetchingCachedQueries(options.prefixes);
    }
    rebaseTrackedEntries();
    captureAffectedQueries(options.prefixes, options.apply);
    const tx: QueueTx = {
      id,
      prefixes: options.prefixes,
      state: 'pending',
      effectiveApply: options.apply,
    };
    queue.push(tx);
    // Never persist unconfirmed optimistic state to IndexedDB.
    applyQueueToCache(true);

    let settled = false;

    return {
      id,
      commit(commitOptions?: OptimisticCommitOptions) {
        if (settled) return;
        settled = true;
        tx.state = 'committed';
        if (commitOptions?.confirmedApply) {
          tx.effectiveApply = commitOptions.confirmedApply;
          if (!isCacheWiped()) {
            captureAffectedQueries(tx.prefixes, commitOptions.confirmedApply);
          }
        }
        tx.confirmedEntries = commitOptions?.confirmedEntries;
        hadConfirmedCommit = true;
        if (commitOptions?.onIdle) idleCallbacks.push(commitOptions.onIdle);

        foldCommittedHead();

        if (hasPendingTx()) {
          applyQueueToCache(true);
        } else {
          finishIfIdle();
        }
      },
      rollback(rollbackOptions?: OptimisticRollbackOptions) {
        if (settled) return;
        settled = true;
        const idx = queue.findIndex((entry) => entry.id === id);
        if (idx >= 0) queue.splice(idx, 1);

        if (rollbackOptions?.onIdle) idleCallbacks.push(rollbackOptions.onIdle);

        foldCommittedHead();

        if (hasPendingTx()) {
          applyQueueToCache(true);
        } else {
          finishIfIdle();
        }
      },
    };
  }

  function serialize<T>(keys: string | readonly string[], run: () => Promise<T>): Promise<T> {
    const uniqueKeys = [...new Set(typeof keys === 'string' ? [keys] : keys)].sort();
    if (uniqueKeys.length === 0) return run();

    const predecessors = uniqueKeys
      .map((key) => keyChains.get(key))
      .filter((p): p is Promise<unknown> => p !== undefined);

    const invoke = (): Promise<T> => {
      try {
        return Promise.resolve(run());
      } catch (err) {
        return Promise.reject(err);
      }
    };

    const next = predecessors.length > 0 ? Promise.allSettled(predecessors).then(invoke) : invoke();

    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    for (const key of uniqueKeys) {
      keyChains.set(key, tail);
      void tail.finally(() => {
        if (keyChains.get(key) === tail) keyChains.delete(key);
      });
    }
    return next;
  }

  return {
    begin,
    serialize,
    activeCount: () => queue.filter((item) => item.state === 'pending').length,
  };
}

const scopesByClient = new WeakMap<QueryClient, Map<string, OptimisticScope>>();

/**
 * Returns the concurrency-safe optimistic transaction scope for `(queryClient, scopeKey)`.
 * Mutations that touch overlapping query prefixes share a scope so concurrent
 * mutations compose cleanly, preserve start order on out-of-order confirmations,
 * rebase onto external cache updates (SSE/autosave), and never clobber a newer
 * or already-confirmed mutation when an older one fails.
 */
export function getOptimisticScope(queryClient: QueryClient, scopeKey: string): OptimisticScope {
  let scopes = scopesByClient.get(queryClient);
  if (!scopes) {
    scopes = new Map();
    scopesByClient.set(queryClient, scopes);
  }
  let scope = scopes.get(scopeKey);
  if (!scope) {
    scope = createOptimisticScope(queryClient);
    scopes.set(scopeKey, scope);
  }
  return scope;
}

export function driveNotesOptimisticScope(
  queryClient: QueryClient,
  userID: string,
): OptimisticScope {
  return getOptimisticScope(queryClient, `drive-notes:${userID}`);
}

export function contactsOptimisticScope(queryClient: QueryClient, userID: string): OptimisticScope {
  return getOptimisticScope(queryClient, `contacts:${userID}`);
}

const toastTokens = new Map<string, number>();

/** Claims a monotonic token for a shared undo toast slot (e.g., `drive-undo`). */
export function claimSharedToastToken(toastID: string): number {
  const next = (toastTokens.get(toastID) ?? 0) + 1;
  toastTokens.set(toastID, next);
  return next;
}

/** Returns true only if `token` is still the latest owner of `toastID`. */
export function isLatestSharedToastToken(toastID: string, token: number): boolean {
  return toastTokens.get(toastID) === token;
}
