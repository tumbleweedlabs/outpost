import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import {
  DEFAULT_FTS_WRITE_CHUNK_SIZE,
  serializeCacheFtsWrite,
  type CacheOperationPriority,
  type CacheStore,
} from '../../storage/cache-db';
import { runWithDiskFullGuard, type DiskFullGuard } from '../../storage/disk-full';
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
}

export interface StoreWriteChunkedOptions<TItem> extends StoreWriteChunkedBaseOptions<TItem> {
  /** Logical lane for per-lane FIFO serialization (defaults to `'default'`). */
  readonly laneKey?: string;
}

/**
 * Execution scope handed to `enqueue` / `schedule` / `scheduleOrAwait` callbacks.
 * Already owns the FIFO lane lock (and optional FTS lane lock) so multi-step
 * callbacks can run multiple bounded transactions without deadlocking their lane.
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
  /** Enqueues a multi-step async task serialized FIFO on `laneKey`. */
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
   * Cancels all queued unstarted operations immediately and awaits every active
   * transaction to finish strictly before `storage.close()`.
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
  const activePromises = new Set<Promise<void>>();
  let tearingDown = Boolean(teardownSignal?.aborted);
  let teardownPromise: Promise<void> | null = null;
  let unregisterSessionTeardown: (() => void) | null = null;

  function isTeardownActive(): boolean {
    return tearingDown || Boolean(teardownSignal?.aborted);
  }

  function evaluateSkipReason(
    expectedGeneration: number,
    signal: AbortSignal | undefined,
    diskFullGuard: DiskFullGuard | undefined,
  ): { readonly reason: StoreWriteSkipReason; readonly error?: unknown } | null {
    if (isTeardownActive()) {
      return { reason: 'teardown' };
    }
    if (signal?.aborted) {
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
    const res = await runWithDiskFullGuard(operation, { onDiskFull });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    return { ok: true, value: res.value };
  }

  async function maybeWrapFtsLane<T>(
    useFtsLane: boolean,
    alreadyInFtsLane: boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!useFtsLane || alreadyInFtsLane) {
      return operation();
    }
    return serializeCacheFtsWrite(cache, operation);
  }

  async function executeSingleCacheOp<T>(
    kind: 'transaction' | 'database',
    fn: (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
    opOptions: StoreWriteBaseOptions,
    expectedGeneration: number,
    alreadyInFtsLane: boolean,
  ): Promise<StoreWriteOutcome<T>> {
    const preSkip = evaluateSkipReason(
      expectedGeneration,
      opOptions.signal,
      opOptions.diskFullGuard,
    );
    if (preSkip) {
      return skippedOutcome<T>(preSkip.reason, preSkip.error);
    }

    const priority: CacheOperationPriority = opOptions.priority ?? 'background';

    const execute = async (): Promise<StoreWriteOutcome<T>> => {
      const innerPreSkip = evaluateSkipReason(
        expectedGeneration,
        opOptions.signal,
        opOptions.diskFullGuard,
      );
      if (innerPreSkip) {
        return skippedOutcome<T>(innerPreSkip.reason, innerPreSkip.error);
      }

      let callbackSkip: { readonly reason: StoreWriteSkipReason; readonly error?: unknown } | null =
        null;
      let resultValue: T | undefined;

      const guarded = await runGuardedDiskFull(async () => {
        if (kind === 'transaction') {
          await cache.withTransaction(
            async (tx) => {
              // Validate generation, teardown, abort, and disk-full strictly INSIDE the tx callback.
              const txSkip = evaluateSkipReason(
                expectedGeneration,
                opOptions.signal,
                opOptions.diskFullGuard,
              );
              if (txSkip) {
                callbackSkip = txSkip;
                return;
              }
              resultValue = await fn(tx);
            },
            { priority },
          );
        } else {
          await cache.withDatabase(
            async (db) => {
              // Validate generation, teardown, abort, and disk-full strictly INSIDE the db callback.
              const dbSkip = evaluateSkipReason(
                expectedGeneration,
                opOptions.signal,
                opOptions.diskFullGuard,
              );
              if (dbSkip) {
                callbackSkip = dbSkip;
                return;
              }
              resultValue = await fn(db);
            },
            { priority },
          );
        }
      }, opOptions.diskFullGuard);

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
    };

    return maybeWrapFtsLane(Boolean(opOptions.useFtsLane), alreadyInFtsLane, execute);
  }

  async function executeChunkedWrite<TItem>(
    chunkOptions: StoreWriteChunkedBaseOptions<TItem>,
    expectedGeneration: number,
    alreadyInFtsLane: boolean,
  ): Promise<StoreChunkedWriteResult> {
    const preSkip = evaluateSkipReason(
      expectedGeneration,
      chunkOptions.signal,
      chunkOptions.diskFullGuard,
    );
    if (preSkip) {
      return {
        ok: false,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: preSkip.reason,
        ...(preSkip.error !== undefined ? { error: preSkip.error } : {}),
      };
    }

    const { items, writeChunk } = chunkOptions;
    if (items.length === 0) {
      return {
        ok: true,
        processedCount: 0,
        chunksCommitted: 0,
        stoppedReason: null,
      };
    }

    const chunkSize = normalizeChunkSize(chunkOptions.chunkSize, defaultChunkSize);
    const chunkCount = Math.ceil(items.length / chunkSize);
    const priority: CacheOperationPriority = chunkOptions.priority ?? 'background';

    const executeLoop = async (): Promise<StoreChunkedWriteResult> => {
      let processedCount = 0;
      let chunksCommitted = 0;

      for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
        if (chunkIndex > 0) {
          // Yield between bounded chunks so normal-priority foreground reads interleave cleanly.
          await Promise.resolve();
        }

        const beforeChunkSkip = evaluateSkipReason(
          expectedGeneration,
          chunkOptions.signal,
          chunkOptions.diskFullGuard,
        );
        if (beforeChunkSkip) {
          return {
            ok: false,
            processedCount,
            chunksCommitted,
            stoppedReason: beforeChunkSkip.reason,
            ...(beforeChunkSkip.error !== undefined ? { error: beforeChunkSkip.error } : {}),
          };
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

        let callbackSkip: {
          readonly reason: StoreWriteSkipReason;
          readonly error?: unknown;
        } | null = null;

        const guarded = await runGuardedDiskFull(async () => {
          await cache.withTransaction(
            async (tx) => {
              const txSkip = evaluateSkipReason(
                expectedGeneration,
                chunkOptions.signal,
                chunkOptions.diskFullGuard,
              );
              if (txSkip) {
                callbackSkip = txSkip;
                return;
              }
              await writeChunk(tx, chunk, meta);
            },
            { priority },
          );
        }, chunkOptions.diskFullGuard);

        if (!guarded.ok) {
          return {
            ok: false,
            processedCount,
            chunksCommitted,
            stoppedReason: 'disk_full',
            error: guarded.error,
          };
        }
        if (callbackSkip !== null) {
          const skip = callbackSkip as {
            readonly reason: StoreWriteSkipReason;
            readonly error?: unknown;
          };
          return {
            ok: false,
            processedCount,
            chunksCommitted,
            stoppedReason: skip.reason,
            ...(skip.error !== undefined ? { error: skip.error } : {}),
          };
        }

        chunksCommitted += 1;
        processedCount += chunk.length;
      }

      return {
        ok: true,
        processedCount,
        chunksCommitted,
        stoppedReason: null,
      };
    };

    return maybeWrapFtsLane(Boolean(chunkOptions.useFtsLane), alreadyInFtsLane, executeLoop);
  }

  function createLaneScope(
    baseExpectedGeneration: number,
    baseOptions: StoreWriteBaseOptions | undefined,
    inFtsLane: boolean,
  ): StoreWriteLaneScope {
    const mergeBaseOptions = (inner?: StoreWriteBaseOptions): StoreWriteBaseOptions => ({
      priority: inner?.priority ?? baseOptions?.priority,
      expectedGeneration: inner?.expectedGeneration ?? baseExpectedGeneration,
      signal: inner?.signal ?? baseOptions?.signal,
      diskFullGuard: inner?.diskFullGuard ?? baseOptions?.diskFullGuard,
      useFtsLane: inner?.useFtsLane ?? baseOptions?.useFtsLane,
    });

    return {
      expectedGeneration: baseExpectedGeneration,
      isCancelled: () =>
        evaluateSkipReason(
          baseExpectedGeneration,
          baseOptions?.signal,
          baseOptions?.diskFullGuard,
        ) !== null,
      getSkipReason: () =>
        evaluateSkipReason(baseExpectedGeneration, baseOptions?.signal, baseOptions?.diskFullGuard)
          ?.reason ?? null,
      runTransaction: (fn, innerOptions) => {
        const merged = mergeBaseOptions(innerOptions);
        return executeSingleCacheOp(
          'transaction',
          fn as (
            executor: SqliteTransaction | SqliteQueryExecutor,
          ) => Promise<typeof fn extends (...args: never[]) => Promise<infer R> ? R : never>,
          merged,
          merged.expectedGeneration ?? baseExpectedGeneration,
          inFtsLane,
        );
      },
      runDatabase: (fn, innerOptions) => {
        const merged = mergeBaseOptions(innerOptions);
        return executeSingleCacheOp(
          'database',
          fn as (
            executor: SqliteTransaction | SqliteQueryExecutor,
          ) => Promise<typeof fn extends (...args: never[]) => Promise<infer R> ? R : never>,
          merged,
          merged.expectedGeneration ?? baseExpectedGeneration,
          inFtsLane,
        );
      },
      runChunked: (chunkOptions) => {
        const merged: StoreWriteChunkedBaseOptions<
          typeof chunkOptions extends StoreWriteChunkedBaseOptions<infer TItem> ? TItem : never
        > = {
          ...chunkOptions,
          priority: chunkOptions.priority ?? baseOptions?.priority,
          expectedGeneration: chunkOptions.expectedGeneration ?? baseExpectedGeneration,
          signal: chunkOptions.signal ?? baseOptions?.signal,
          diskFullGuard: chunkOptions.diskFullGuard ?? baseOptions?.diskFullGuard,
          useFtsLane: chunkOptions.useFtsLane ?? baseOptions?.useFtsLane,
        };
        return executeChunkedWrite(
          merged,
          merged.expectedGeneration ?? baseExpectedGeneration,
          inFtsLane,
        );
      },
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

    let activePromise: Promise<void> | undefined;
    activePromise = next.run().finally(() => {
      lane.running = false;
      if (activePromise) {
        activePromises.delete(activePromise);
      }
      pumpLane(laneKey, lane);
    });

    activePromises.add(activePromise);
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
  }

  function enqueueOnLane<TResult>(
    laneKey: string,
    expectedGeneration: number,
    opOptions: StoreWriteBaseOptions | undefined,
    runner: () => Promise<TResult>,
    onSkipped: (reason: StoreWriteSkipReason, error?: unknown) => TResult,
  ): Promise<TResult> {
    const immediateSkip = evaluateSkipReason(
      expectedGeneration,
      opOptions?.signal,
      opOptions?.diskFullGuard,
    );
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
          opOptions?.signal,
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

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      opOptions,
      async () =>
        maybeWrapFtsLane(useFtsLane, false, async () => {
          const innerSkip = evaluateSkipReason(
            expectedGeneration,
            opOptions?.signal,
            opOptions?.diskFullGuard,
          );
          if (innerSkip) {
            return skippedOutcome<T>(innerSkip.reason, innerSkip.error);
          }
          const scope = createLaneScope(expectedGeneration, opOptions, useFtsLane);
          const guarded = await runGuardedDiskFull(() => task(scope), opOptions?.diskFullGuard);
          if (!guarded.ok) {
            return skippedOutcome<T>('disk_full', guarded.error);
          }
          return { ok: true, skipped: false, value: guarded.value };
        }),
      (reason, error) => skippedOutcome<T>(reason, error),
    );
  }

  function runTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    opOptions?: StoreWriteQueueOperationOptions,
  ): Promise<StoreWriteOutcome<T>> {
    const expectedGeneration = opOptions?.expectedGeneration ?? cache.getRebuildGeneration();
    const laneKey = opOptions?.laneKey ?? DEFAULT_LANE_KEY;
    const baseOptions: StoreWriteBaseOptions = opOptions ?? {};

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      baseOptions,
      () =>
        executeSingleCacheOp(
          'transaction',
          fn as (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
          baseOptions,
          expectedGeneration,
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
    const baseOptions: StoreWriteBaseOptions = opOptions ?? {};

    return enqueueOnLane<StoreWriteOutcome<T>>(
      laneKey,
      expectedGeneration,
      baseOptions,
      () =>
        executeSingleCacheOp(
          'database',
          fn as (executor: SqliteTransaction | SqliteQueryExecutor) => Promise<T>,
          baseOptions,
          expectedGeneration,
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

    return enqueueOnLane<StoreChunkedWriteResult>(
      laneKey,
      expectedGeneration,
      chunkOptions,
      () => executeChunkedWrite(chunkOptions, expectedGeneration, false),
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
    while (activePromises.size > 0 || getPendingCount() > 0) {
      const waitList: Promise<void>[] = [...activePromises];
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
      while (activePromises.size > 0) {
        await Promise.allSettled([...activePromises]);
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
    activeCount: () => activePromises.size,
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
