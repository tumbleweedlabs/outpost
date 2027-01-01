import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import {
  DEFAULT_FTS_WRITE_CHUNK_SIZE,
  serializeCacheFtsWrite,
  type CacheOperationPriority,
  type CacheStore,
} from '../../storage/cache-db';
import {
  isDiskFullError,
  runWithDiskFullGuard,
  type DiskFullGuard,
  type DiskFullGuardResult,
} from '../../storage/disk-full';
import type { SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import type { StoreChunkedWriteResult, StoreWriteOutcome, StoreWriteSkipReason } from './types';

export const DEFAULT_STORE_WRITE_CHUNK_SIZE = DEFAULT_FTS_WRITE_CHUNK_SIZE;

const DEFAULT_LANE_KEY = 'default';

export interface CreateStoreWriteQueueOptions {
  readonly cache: CacheStore;
  /**
   * Session-level disk-full observer used for stateless writes (when no per-run
   * `DiskFullGuard` is supplied). Never latches the session.
   */
  readonly onDiskFull?: (error: unknown) => void;
  /** Registers teardown drain strictly before `storage.close()` and wipe file deletion. */
  readonly registerSessionTeardown?: (fn: SessionTeardownCallback) => () => void;
  /** Optional signal aborted as soon as session teardown starts. */
  readonly teardownSignal?: AbortSignal;
  /** Default chunk size for `runChunked` (defaults to `25`). */
  readonly defaultChunkSize?: number;
  /** Optional observer for non-disk-full errors thrown inside fire-and-forget `schedule` tasks. */
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface StoreWriteBaseOptions {
  /** SQLite queue priority on `CacheStore` (defaults to `'background'`). */
  readonly priority?: CacheOperationPriority;
  /**
   * Expected `cache.getRebuildGeneration()` captured before starting a fetch or
   * write. Checked before SQLite entry and **inside** every `withTransaction` /
   * `withDatabase` callback. Defaults to the current generation at enqueue time.
   */
  readonly expectedGeneration?: number;
  /** Optional per-operation abort signal. */
  readonly signal?: AbortSignal;
  /**
   * Optional per-run `DiskFullGuard`. When omitted, writes use stateless
   * `runWithDiskFullGuard` forwarding to `onDiskFull` so transient disk-full
   * errors never permanently disable subsequent session writes.
   */
  readonly diskFullGuard?: DiskFullGuard;
  /**
   * When `true`, executes inside the shared `serializeCacheFtsWrite(cache, ...)`
   * lane so FTS5 writes interoperate safely with legacy `search-index.ts` writers.
   */
  readonly useFtsLane?: boolean;
}

export interface StoreWriteQueueOperationOptions extends StoreWriteBaseOptions {
  /** Logical lane for per-lane FIFO serialization (defaults to `'default'`). */
  readonly laneKey?: string;
}

export interface StoreWriteChunkMeta {
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly isFirstChunk: boolean;
  readonly isLastChunk: boolean;
}

export interface StoreWriteChunkedBaseOptions<TItem> extends StoreWriteBaseOptions {
  /** Maximum items written per SQLite transaction chunk (defaults to `25`). */
  readonly chunkSize?: number;
  /** Items to write across bounded chunked transactions. */
  readonly items: readonly TItem[];
  /** Transaction callback invoked per chunk after inside-tx generation validation. */
  readonly writeChunk: (
    tx: SqliteTransaction,
    chunk: readonly TItem[],
    meta: StoreWriteChunkMeta,
  ) => Promise<void>;
  /**
   * Optional callback invoked immediately after a chunk transaction commits
   * (and strictly before the next chunk starts). Never invoked when a chunk is
   * skipped, throws, or rolls back on commit.
   */
  readonly onChunkCommitted?: (
    chunk: readonly TItem[],
    meta: StoreWriteChunkMeta,
  ) => void | Promise<void>;
}

export interface StoreWriteChunkedOptions<TItem> extends StoreWriteChunkedBaseOptions<TItem> {
  /** Logical lane for per-lane FIFO serialization (defaults to `'default'`). */
  readonly laneKey?: string;
}

/**
 * Execution scope handed to `enqueue` / `schedule` / `scheduleOrAwait` callbacks.
 * Already owns the FIFO lane lock (and optional FTS lane lock) so multi-step
 * callbacks can run multiple bounded transactions without deadlocking their lane.
 *
 * IMPORTANT:
 * - Callers MUST inspect the `StoreWriteOutcome` / `StoreChunkedWriteResult`
 *   returned by `scope.runTransaction`, `scope.runDatabase`, and `scope.runChunked`
 *   when checking whether a step skipped (`stale_generation`, `teardown`,
 *   `aborted`, `disk_full`), because `enqueue` wraps whatever value the callback
 *   returns in `{ ok: true, value }`.
 * - Do NOT re-enter the same `laneKey` via `queue.enqueue` / `queue.run*` from
 *   inside a scope callback, and when `useFtsLane: true` do NOT invoke legacy
 *   `serializeCacheFtsWrite` helpers directly from inside the callback (both
 *   would deadlock their respective serialized lanes).
 */
export interface StoreWriteLaneScope {
  readonly expectedGeneration: number;
  isCancelled(): boolean;
  getSkipReason(): StoreWriteSkipReason | null;
  runTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    options?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>>;
  runDatabase<T>(
    fn: (db: SqliteQueryExecutor) => Promise<T>,
    options?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>>;
  runChunked<TItem>(options: StoreWriteChunkedBaseOptions<TItem>): Promise<StoreChunkedWriteResult>;
}

export interface StoreWriteQueue {
  /** Captures the current `cache.getRebuildGeneration()` before starting a network fetch. */
  captureGeneration(): number;
  /** `true` once session teardown has started (via `teardown()` or `teardownSignal`). */
  isTearingDown(): boolean;
  /** Number of unstarted operations currently waiting in per-lane FIFO queues. */
  pendingCount(): number;
  /** Number of operations currently executing across all lanes. */
  activeCount(): number;
  /** Runs one guarded `cache.withTransaction` operation on `laneKey`. */
  runTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    options?: StoreWriteQueueOperationOptions,
  ): Promise<StoreWriteOutcome<T>>;
  /** Runs one guarded `cache.withDatabase` operation on `laneKey`. */
  runDatabase<T>(
    fn: (db: SqliteQueryExecutor) => Promise<T>,
    options?: StoreWriteQueueOperationOptions,
  ): Promise<StoreWriteOutcome<T>>;
  /** Runs bounded chunked transactions yielding between chunks so normal UI reads interleave. */
  runChunked<TItem>(options: StoreWriteChunkedOptions<TItem>): Promise<StoreChunkedWriteResult>;
  /**
   * Enqueues a multi-step async task serialized FIFO on `laneKey`.
   * Inspect `StoreWriteOutcome` returned by `scope.run*` calls inside `task` to
   * detect per-step skips (`stale_generation`, `teardown`, `aborted`, `disk_full`).
   */
  enqueue<T>(
    laneKey: string,
    task: (scope: StoreWriteLaneScope) => Promise<T>,
    options?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>>;
  /**
   * Fire-and-forget foreground background scheduling on `laneKey`.
   * Still cancelled if unstarted on teardown, drained if active, and catches
   * errors cleanly without unhandled promise rejections.
   */
  schedule(
    laneKey: string,
    task: (scope: StoreWriteLaneScope) => Promise<unknown>,
    options?: StoreWriteBaseOptions,
  ): void;
  /**
   * Schedules on `laneKey` either fire-and-forget (`background === true`) or
   * awaited (`background` falsy).
   */
  scheduleOrAwait(
    laneKey: string,
    background: true,
    task: (scope: StoreWriteLaneScope) => Promise<unknown>,
    options?: StoreWriteBaseOptions,
  ): void;
  scheduleOrAwait<T>(
    laneKey: string,
    background: boolean | undefined,
    task: (scope: StoreWriteLaneScope) => Promise<T>,
    options?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>> | void;
  /** Awaits all currently queued and active operations to settle without cancelling them. */
  drain(): Promise<void>;
  /**
   * Cancels all queued unstarted operations (and unowned FTS-lane waiters)
   * immediately and awaits every active SQLite/task operation to finish
   * strictly before `storage.close()`.
   */
  teardown(): Promise<void>;
}

interface PendingLaneEntry {
  readonly run: () => Promise<void>;
  readonly cancel: (reason: StoreWriteSkipReason) => void;
  readonly settled: Promise<void>;
  cleanupSignal?: () => void;
}

interface LaneState {
  running: boolean;
  readonly pending: PendingLaneEntry[];
}

interface ResolvedGuardOptions {
  readonly priority: CacheOperationPriority;
  readonly expectedGeneration: number;
  readonly signals: readonly AbortSignal[];
  readonly diskFullGuard: DiskFullGuard | undefined;
  readonly useFtsLane: boolean;
}

function normalizeChunkSize(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function skippedOutcome<T>(reason: StoreWriteSkipReason, error?: unknown): StoreWriteOutcome<T> {
  return error !== undefined
    ? { ok: false, skipped: true, reason, error }
    : { ok: false, skipped: true, reason };
}

function collectSignals(outer?: AbortSignal, inner?: AbortSignal): readonly AbortSignal[] {
  const result: AbortSignal[] = [];
  if (outer) {
    result.push(outer);
  }
  if (inner && inner !== outer) {
    result.push(inner);
  }
  return result;
}

function isAnySignalAborted(signals: readonly AbortSignal[]): boolean {
  for (const sig of signals) {
    if (sig.aborted) {
      return true;
    }
  }
  return false;
}

/**
 * Composes an outer and inner `DiskFullGuard` so execution skips if EITHER is
 * tripped and any disk-full error trips BOTH guards.
 */
function composeDiskFullGuards(
  outer: DiskFullGuard | undefined,
  inner: DiskFullGuard | undefined,
): DiskFullGuard | undefined {
  if (!outer) {
    return inner;
  }
  if (!inner || inner === outer) {
    return outer;
  }

  return {
    isDiskFull: () => outer.isDiskFull() || inner.isDiskFull(),
    error: () => (outer.isDiskFull() ? outer.error() : inner.error()),
    async run<T>(operation: () => Promise<T>): Promise<DiskFullGuardResult<T>> {
      if (outer.isDiskFull()) {
        return { ok: false, diskFull: true, skipped: true, error: outer.error() };
      }
      if (inner.isDiskFull()) {
        return { ok: false, diskFull: true, skipped: true, error: inner.error() };
      }
      const outerRes = await outer.run(async () => {
        const innerRes = await inner.run(operation);
        if (!innerRes.ok) {
          // Rethrow so `outer` also latches on the same disk-full error.
          throw innerRes.error;
        }
        return innerRes.value;
      });
      return outerRes;
    },
    reset() {
      outer.reset();
      inner.reset();
    },
  };
}

/**
 * Creates a session-scoped store write queue with per-lane FIFO serialization,
 * bounded chunked transaction execution, inside-transaction `expectedGeneration`
 * validation, teardown cancel & drain, shared FTS5 lane interop, and stateless
 * or per-run `DiskFullGuard` support.
 */
export function createStoreWriteQueue(options: CreateStoreWriteQueueOptions): StoreWriteQueue {
  const { cache, onDiskFull, teardownSignal, onBackgroundError } = options;
  const defaultChunkSize = normalizeChunkSize(
    options.defaultChunkSize,
    DEFAULT_STORE_WRITE_CHUNK_SIZE,
  );

  const lanes = new Map<string, LaneState>();
  /** Operations currently executing (tracked for `drain()`). */
  const runningLanePromises = new Set<Promise<void>>();
  /**
   * Operations actually active inside SQLite or user callbacks (excluding
   * unstarted waits on external `serializeCacheFtsWrite` holders), strictly
   * awaited by `teardown()` before `storage.close()`.
   */
  const activeExecutionPromises = new Set<Promise<void>>();
  /** Cancel hooks for operations blocked waiting on an unowned FTS lane holder. */
  const pendingFtsWaiters = new Set<() => void>();
  /** Deduplicates session-level `onDiskFull` callbacks per error object instance. */
  const notifiedDiskFullErrors = new WeakSet<object>();

  let tearingDown = Boolean(teardownSignal?.aborted);
  let teardownPromise: Promise<void> | null = null;
  let unregisterSessionTeardown: (() => void) | null = null;

  function notifyDiskFullOnce(error: unknown): void {
    if (!onDiskFull) {
      return;
    }
    if (error !== null && typeof error === 'object') {
      if (notifiedDiskFullErrors.has(error)) {
        return;
      }
      notifiedDiskFullErrors.add(error);
    }
    onDiskFull(error);
  }

  function isTeardownActive(): boolean {
    return tearingDown || Boolean(teardownSignal?.aborted);
  }

  function evaluateSkipReason(
    expectedGeneration: number,
    signals: readonly AbortSignal[],
    diskFullGuard: DiskFullGuard | undefined,
  ): { readonly reason: StoreWriteSkipReason; readonly error?: unknown } | null {
    if (isTeardownActive()) {
      return { reason: 'teardown' };
    }
    if (isAnySignalAborted(signals)) {
      return { reason: 'aborted' };
    }
    if (cache.getRebuildGeneration() !== expectedGeneration) {
      return { reason: 'stale_generation' };
    }
    if (diskFullGuard?.isDiskFull()) {
      return { reason: 'disk_full', error: diskFullGuard.error() };
    }
    return null;
  }

  function trackActiveExecution<T>(operation: () => Promise<T>): Promise<T> {
    const promise = operation();
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    activeExecutionPromises.add(settled);
    void settled.finally(() => {
      activeExecutionPromises.delete(settled);
    });
    return promise;
  }

  async function runGuardedDiskFull<T>(
    operation: () => Promise<T>,
    diskFullGuard: DiskFullGuard | undefined,
  ): Promise<
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
  > {
    if (diskFullGuard) {
      const res = await diskFullGuard.run(operation);
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      return { ok: true, value: res.value };
    }
    const res = await runWithDiskFullGuard(operation, { onDiskFull: notifyDiskFullOnce });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    return { ok: true, value: res.value };
  }

  /**
   * Executes `operation` inside `serializeCacheFtsWrite` when `useFtsLane` is
   * requested and not already acquired. If session teardown starts while waiting
   * behind an external legacy FTS writer, resolves immediately with
   * `onCancelled('teardown')` and turns the deferred FTS slot into a no-op so
   * sign-out teardown never stalls on an unowned writer.
   */
  function runWithOptionalFtsLane<T>(
    useFtsLane: boolean,
    alreadyInFtsLane: boolean,
    operation: () => Promise<T>,
    onCancelled: (reason: StoreWriteSkipReason) => T,
  ): Promise<T> {
    if (!useFtsLane || alreadyInFtsLane) {
      return trackActiveExecution(operation);
    }

    if (isTeardownActive()) {
      return Promise.resolve(onCancelled('teardown'));
    }

    let settled = false;
    let cancelledBeforeSlot = false;
    let resolveOuter!: (value: T) => void;
    let rejectOuter!: (reason?: unknown) => void;

    const outerPromise = new Promise<T>((resolve, reject) => {
      resolveOuter = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      rejectOuter = (reason) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(reason);
      };
    });

    const cancelWaiter = () => {
      cancelledBeforeSlot = true;
      pendingFtsWaiters.delete(cancelWaiter);
      resolveOuter(onCancelled('teardown'));
    };

    pendingFtsWaiters.add(cancelWaiter);

    void serializeCacheFtsWrite(cache, async () => {
      pendingFtsWaiters.delete(cancelWaiter);
      if (cancelledBeforeSlot || isTeardownActive()) {
        resolveOuter(onCancelled('teardown'));
        return;
      }
      try {
        const result = await trackActiveExecution(operation);
        resolveOuter(result);
      } catch (error) {
        rejectOuter(error);
      }
    });

    return outerPromise;
  }

  /**
   * Shared single-transaction / single-database runner used by `runTransaction`,
   * `runDatabase`, and each bounded chunk of `runChunked`.
   */
  async function executeGuardedCacheCallback<T>(
    kind: 'transaction' | 'database',
    fn: (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
    resolved: ResolvedGuardOptions,
  ): Promise<StoreWriteOutcome<T>> {
    const preSkip = evaluateSkipReason(
      resolved.expectedGeneration,
      resolved.signals,
      resolved.diskFullGuard,
    );
    if (preSkip) {
      return skippedOutcome<T>(preSkip.reason, preSkip.error);
    }

    let callbackSkip: { readonly reason: StoreWriteSkipReason; readonly error?: unknown } | null =
      null;
    let resultValue: T | undefined;

    const guarded = await runGuardedDiskFull(async () => {
      const guardedBody = async (executor: SqliteTransaction | SqliteQueryExecutor) => {
        // Validate generation, teardown, abort, and disk-full strictly INSIDE the SQLite callback.
        const innerSkip = evaluateSkipReason(
          resolved.expectedGeneration,
          resolved.signals,
          resolved.diskFullGuard,
        );
        if (innerSkip) {
          callbackSkip = innerSkip;
          return;
        }
        resultValue = await fn(executor);
      };

      if (kind === 'transaction') {
        await cache.withTransaction(guardedBody, { priority: resolved.priority });
      } else {
        await cache.withDatabase(guardedBody, { priority: resolved.priority });
      }
    }, resolved.diskFullGuard);

    if (!guarded.ok) {
      return skippedOutcome<T>('disk_full', guarded.error);
    }
    if (callbackSkip !== null) {
      const skip = callbackSkip as {
        readonly reason: StoreWriteSkipReason;
        readonly error?: unknown;
      };
      return skippedOutcome<T>(skip.reason, skip.error);
    }
    return { ok: true, skipped: false, value: resultValue as T };
  }

  function executeSingleCacheOp<T>(
    kind: 'transaction' | 'database',
    fn: (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
    resolved: ResolvedGuardOptions,
    alreadyInFtsLane: boolean,
  ): Promise<StoreWriteOutcome<T>> {
    const preSkip = evaluateSkipReason(
      resolved.expectedGeneration,
      resolved.signals,
      resolved.diskFullGuard,
    );
    if (preSkip) {
      return Promise.resolve(skippedOutcome<T>(preSkip.reason, preSkip.error));
    }

    return runWithOptionalFtsLane(
      resolved.useFtsLane,
      alreadyInFtsLane,
      () => executeGuardedCacheCallback(kind, fn, resolved),
      (reason) => skippedOutcome<T>(reason),
    );
  }

  function executeChunkedWrite<TItem>(
    chunkOptions: StoreWriteChunkedBaseOptions<TItem>,
    resolved: ResolvedGuardOptions,
    alreadyInFtsLane: boolean,
  ): Promise<StoreChunkedWriteResult> {
    const preSkip = evaluateSkipReason(
      resolved.expectedGeneration,
      resolved.signals,
      resolved.diskFullGuard,
    );
    if (preSkip) {
      return Promise.resolve({
        ok: false,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: preSkip.reason,
        ...(preSkip.error !== undefined ? { error: preSkip.error } : {}),
      });
    }

    const { items, writeChunk } = chunkOptions;
    if (items.length === 0) {
      return Promise.resolve({
        ok: true,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: null,
      });
    }

    const chunkSize = normalizeChunkSize(chunkOptions.chunkSize, defaultChunkSize);
    const chunkCount = Math.ceil(items.length / chunkSize);

    return runWithOptionalFtsLane(
      resolved.useFtsLane,
      alreadyInFtsLane,
      async (): Promise<StoreChunkedWriteResult> => {
        let processedCount = 0;
        let chunksCommitted = 0;

        for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
          if (chunkIndex > 0) {
            // Yield between bounded chunks so normal-priority foreground reads interleave cleanly.
            await Promise.resolve();
          }

          const start = chunkIndex * chunkSize;
          const end = Math.min(items.length, start + chunkSize);
          const chunk = items.slice(start, end);
          const meta: StoreWriteChunkMeta = {
            chunkIndex,
            chunkCount,
            isFirstChunk: chunkIndex === 0,
            isLastChunk: chunkIndex === chunkCount - 1,
          };

          const outcome = await executeGuardedCacheCallback(
            'transaction',
            (tx) => writeChunk(tx as SqliteTransaction, chunk, meta),
            resolved,
          );

          if (!outcome.ok) {
            return {
              ok: false,
              processedCount,
              chunksCommitted,
              stoppedReason: outcome.reason,
              ...(outcome.error !== undefined ? { error: outcome.error } : {}),
            };
          }

          chunksCommitted += 1;
          processedCount += chunk.length;
          await chunkOptions.onChunkCommitted?.(chunk, meta);
        }

        return {
          ok: true,
          processedCount,
          chunksCommitted,
          stoppedReason: null,
        };
      },
      (reason) => ({
        ok: false,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: reason,
      }),
    );
  }

  function createLaneScope(
    baseExpectedGeneration: number,
    baseOptions: StoreWriteBaseOptions | undefined,
    inFtsLane: boolean,
  ): StoreWriteLaneScope {
    const baseSignals = collectSignals(baseOptions?.signal);

    const resolveInnerOptions = (inner?: StoreWriteBaseOptions): ResolvedGuardOptions => ({
      priority: inner?.priority ?? baseOptions?.priority ?? 'background',
      expectedGeneration: inner?.expectedGeneration ?? baseExpectedGeneration,
      signals: collectSignals(baseOptions?.signal, inner?.signal),
      diskFullGuard: composeDiskFullGuards(baseOptions?.diskFullGuard, inner?.diskFullGuard),
      useFtsLane: Boolean(inner?.useFtsLane ?? baseOptions?.useFtsLane),
    });

    return {
      expectedGeneration: baseExpectedGeneration,
      isCancelled: () =>
        evaluateSkipReason(baseExpectedGeneration, baseSignals, baseOptions?.diskFullGuard) !==
        null,
      getSkipReason: () =>
        evaluateSkipReason(baseExpectedGeneration, baseSignals, baseOptions?.diskFullGuard)
          ?.reason ?? null,
      runTransaction: (fn, innerOptions) =>
        executeSingleCacheOp(
          'transaction',
          fn as (
            executor: SqliteTransaction | SqliteQueryExecutor,
          ) => Promise<typeof fn extends (...args: never[]) => Promise<infer R> ? R : never>,
          resolveInnerOptions(innerOptions),
          inFtsLane,
        ),
      runDatabase: (fn, innerOptions) =>
        executeSingleCacheOp(
          'database',
          fn as (
            executor: SqliteTransaction | SqliteQueryExecutor,
          ) => Promise<typeof fn extends (...args: never[]) => Promise<infer R> ? R : never>,
          resolveInnerOptions(innerOptions),
          inFtsLane,
        ),
      runChunked: (chunkOptions) =>
        executeChunkedWrite(chunkOptions, resolveInnerOptions(chunkOptions), inFtsLane),
    };
  }

  function getOrCreateLane(laneKey: string): LaneState {
    let lane = lanes.get(laneKey);
    if (!lane) {
      lane = { running: false, pending: [] };
      lanes.set(laneKey, lane);
    }
    return lane;
  }

  function pumpLane(laneKey: string, lane: LaneState): void {
    if (lane.running) {
      return;
    }
    const next = lane.pending.shift();
    if (!next) {
      if (lane.pending.length === 0) {
        lanes.delete(laneKey);
      }
      return;
    }
    next.cleanupSignal?.();
    lane.running = true;

    let lanePromise: Promise<void> | undefined;
    lanePromise = next.run().finally(() => {
      lane.running = false;
      if (lanePromise) {
        runningLanePromises.delete(lanePromise);
      }
      pumpLane(laneKey, lane);
    });

    runningLanePromises.add(lanePromise);
  }

  function cancelAllPendingEntries(reason: StoreWriteSkipReason): void {
    for (const [laneKey, lane] of [...lanes.entries()]) {
      const cancelled = lane.pending.splice(0, lane.pending.length);
      for (const entry of cancelled) {
        entry.cleanupSignal?.();
        entry.cancel(reason);
      }
      if (!lane.running && lane.pending.length === 0) {
        lanes.delete(laneKey);
      }
    }
    for (const cancelWaiter of [...pendingFtsWaiters]) {
      cancelWaiter();
    }
  }

  function enqueueOnLane<TResult>(
    laneKey: string,
    expectedGeneration: number,
    opOptions: StoreWriteBaseOptions | undefined,
    runner: () => Promise<TResult>,
    onSkipped: (reason: StoreWriteSkipReason, error?: unknown) => TResult,
  ): Promise<TResult> {
    const signals = collectSignals(opOptions?.signal);
    const immediateSkip = evaluateSkipReason(expectedGeneration, signals, opOptions?.diskFullGuard);
    if (immediateSkip) {
      return Promise.resolve(onSkipped(immediateSkip.reason, immediateSkip.error));
    }

    const normalizedLaneKey = laneKey.trim() || DEFAULT_LANE_KEY;
    const lane = getOrCreateLane(normalizedLaneKey);

    let resolveOuter!: (value: TResult) => void;
    let rejectOuter!: (reason?: unknown) => void;
    let resolved = false;

    const outerPromise = new Promise<TResult>((resolve, reject) => {
      resolveOuter = (value) => {
        if (resolved) {
          return;
        }
        resolved = true;
        resolve(value);
      };
      rejectOuter = (reason) => {
        if (resolved) {
          return;
        }
        resolved = true;
        reject(reason);
      };
    });

    const settled = outerPromise.then(
      () => undefined,
      () => undefined,
    );

    const entry: PendingLaneEntry = {
      settled,
      cancel: (reason) => {
        resolveOuter(onSkipped(reason));
      },
      run: async () => {
        const preRunSkip = evaluateSkipReason(
          expectedGeneration,
          signals,
          opOptions?.diskFullGuard,
        );
        if (preRunSkip) {
          resolveOuter(onSkipped(preRunSkip.reason, preRunSkip.error));
          return;
        }
        try {
          const result = await runner();
          resolveOuter(result);
        } catch (error) {
          rejectOuter(error);
        }
      },
    };

    const signal = opOptions?.signal;
    if (signal) {
      const onAbort = () => {
        const idx = lane.pending.indexOf(entry);
        if (idx >= 0) {
          lane.pending.splice(idx, 1);
          entry.cleanupSignal?.();
          entry.cancel('aborted');
          if (!lane.running && lane.pending.length === 0) {
            lanes.delete(normalizedLaneKey);
          }
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.cleanupSignal = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    lane.pending.push(entry);
    pumpLane(normalizedLaneKey, lane);
    return outerPromise;
  }

  function enqueue<T>(
    laneKey: string,
    task: (scope: StoreWriteLaneScope) => Promise<T>,
    opOptions?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>> {
    const expectedGeneration = opOptions?.expectedGeneration ?? cache.getRebuildGeneration();
    const useFtsLane = Boolean(opOptions?.useFtsLane);
    const signals = collectSignals(opOptions?.signal);

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      opOptions,
      () =>
        runWithOptionalFtsLane(
          useFtsLane,
          false,
          async (): Promise<StoreWriteOutcome<T>> => {
            const innerSkip = evaluateSkipReason(
              expectedGeneration,
              signals,
              opOptions?.diskFullGuard,
            );
            if (innerSkip) {
              return skippedOutcome<T>(innerSkip.reason, innerSkip.error);
            }
            const scope = createLaneScope(expectedGeneration, opOptions, useFtsLane);
            try {
              const value = await task(scope);
              return { ok: true, skipped: false, value };
            } catch (error) {
              if (isDiskFullError(error)) {
                if (opOptions?.diskFullGuard) {
                  // Only trip the guard if an inner `scope.run*` hasn't already tripped it,
                  // preventing duplicate `onDiskFull` callbacks when tasks rethrow disk-full errors.
                  if (!opOptions.diskFullGuard.isDiskFull()) {
                    await opOptions.diskFullGuard.run(async () => {
                      throw error;
                    });
                  }
                } else {
                  notifyDiskFullOnce(error);
                }
                return skippedOutcome<T>('disk_full', error);
              }
              throw error;
            }
          },
          (reason) => skippedOutcome<T>(reason),
        ),
      (reason, error) => skippedOutcome<T>(reason, error),
    );
  }

  function resolveTopLevelOptions(
    opOptions: StoreWriteBaseOptions | undefined,
    expectedGeneration: number,
  ): ResolvedGuardOptions {
    return {
      priority: opOptions?.priority ?? 'background',
      expectedGeneration,
      signals: collectSignals(opOptions?.signal),
      diskFullGuard: opOptions?.diskFullGuard,
      useFtsLane: Boolean(opOptions?.useFtsLane),
    };
  }

  function runTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    opOptions?: StoreWriteQueueOperationOptions,
  ): Promise<StoreWriteOutcome<T>> {
    const expectedGeneration = opOptions?.expectedGeneration ?? cache.getRebuildGeneration();
    const laneKey = opOptions?.laneKey ?? DEFAULT_LANE_KEY;
    const resolved = resolveTopLevelOptions(opOptions, expectedGeneration);

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      opOptions,
      () =>
        executeSingleCacheOp(
          'transaction',
          fn as (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
          resolved,
          false,
        ),
      (reason, error) => skippedOutcome<T>(reason, error),
    );
  }

  function runDatabase<T>(
    fn: (db: SqliteQueryExecutor) => Promise<T>,
    opOptions?: StoreWriteQueueOperationOptions,
  ): Promise<StoreWriteOutcome<T>> {
    const expectedGeneration = opOptions?.expectedGeneration ?? cache.getRebuildGeneration();
    const laneKey = opOptions?.laneKey ?? DEFAULT_LANE_KEY;
    const resolved = resolveTopLevelOptions(opOptions, expectedGeneration);

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      opOptions,
      () =>
        executeSingleCacheOp(
          'database',
          fn as (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
          resolved,
          false,
        ),
      (reason, error) => skippedOutcome<T>(reason, error),
    );
  }

  function runChunked<TItem>(
    chunkOptions: StoreWriteChunkedOptions<TItem>,
  ): Promise<StoreChunkedWriteResult> {
    const expectedGeneration = chunkOptions.expectedGeneration ?? cache.getRebuildGeneration();
    const laneKey = chunkOptions.laneKey ?? DEFAULT_LANE_KEY;
    const resolved = resolveTopLevelOptions(chunkOptions, expectedGeneration);

    return enqueueOnLane<StoreChunkedWriteResult>(
      laneKey,
      expectedGeneration,
      chunkOptions,
      () => executeChunkedWrite(chunkOptions, resolved, false),
      (reason, error) => ({
        ok: false,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: reason,
        ...(error !== undefined ? { error } : {}),
      }),
    );
  }

  function schedule(
    laneKey: string,
    task: (scope: StoreWriteLaneScope) => Promise<unknown>,
    opOptions?: StoreWriteBaseOptions,
  ): void {
    const queued = enqueue(laneKey, task, opOptions);
    void queued.catch((error) => {
      onBackgroundError?.(error);
    });
  }

  function scheduleOrAwait(
    laneKey: string,
    background: true,
    task: (scope: StoreWriteLaneScope) => Promise<unknown>,
    opOptions?: StoreWriteBaseOptions,
  ): void;
  function scheduleOrAwait<T>(
    laneKey: string,
    background: boolean | undefined,
    task: (scope: StoreWriteLaneScope) => Promise<T>,
    opOptions?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>> | void;
  function scheduleOrAwait<T>(
    laneKey: string,
    background: boolean | undefined,
    task: (scope: StoreWriteLaneScope) => Promise<T>,
    opOptions?: StoreWriteBaseOptions,
  ): Promise<StoreWriteOutcome<T>> | void {
    if (background) {
      schedule(laneKey, task, opOptions);
      return;
    }
    return enqueue(laneKey, task, opOptions);
  }

  function getPendingCount(): number {
    let count = 0;
    for (const lane of lanes.values()) {
      count += lane.pending.length;
    }
    return count;
  }

  async function drain(): Promise<void> {
    while (
      runningLanePromises.size > 0 ||
      activeExecutionPromises.size > 0 ||
      getPendingCount() > 0
    ) {
      const waitList: Promise<void>[] = [...runningLanePromises, ...activeExecutionPromises];
      for (const lane of lanes.values()) {
        for (const entry of lane.pending) {
          waitList.push(entry.settled);
        }
      }
      if (waitList.length === 0) {
        break;
      }
      await Promise.allSettled(waitList);
    }
  }

  const onTeardownSignalAbort = () => {
    tearingDown = true;
    cancelAllPendingEntries('teardown');
  };

  if (teardownSignal && !teardownSignal.aborted) {
    teardownSignal.addEventListener('abort', onTeardownSignalAbort, { once: true });
  }

  function teardown(): Promise<void> {
    if (teardownPromise) {
      return teardownPromise;
    }
    tearingDown = true;
    if (teardownSignal) {
      teardownSignal.removeEventListener('abort', onTeardownSignalAbort);
    }
    if (unregisterSessionTeardown) {
      const unregister = unregisterSessionTeardown;
      unregisterSessionTeardown = null;
      unregister();
    }
    cancelAllPendingEntries('teardown');

    teardownPromise = (async () => {
      while (activeExecutionPromises.size > 0) {
        await Promise.allSettled([...activeExecutionPromises]);
      }
    })();

    return teardownPromise;
  }

  if (options.registerSessionTeardown) {
    unregisterSessionTeardown = options.registerSessionTeardown(() => teardown());
  }

  return {
    captureGeneration: () => cache.getRebuildGeneration(),
    isTearingDown: () => isTeardownActive(),
    pendingCount: getPendingCount,
    activeCount: () => activeExecutionPromises.size,
    runTransaction,
    runDatabase,
    runChunked,
    enqueue,
    schedule,
    scheduleOrAwait,
    drain,
    teardown,
  };
}
