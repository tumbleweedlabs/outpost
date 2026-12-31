import type { CacheOperationPriority, CacheStore } from '../../storage/cache-db';
import { runWithDiskFullGuard, type DiskFullGuard } from '../../storage/disk-full';
import type { SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import type { StoreWriteOutcome } from './types';
import type { StoreWriteQueue } from './write-queue';

/**
 * Canonical JSON envelope stored in `cache.db`'s `cache_values` table.
 */
export interface CacheValueEnvelope<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly data: T;
  readonly cachedAt: string;
  readonly meta?: TMeta;
}

export interface ReadCacheValueEnvelopeResult<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly value: T;
  readonly cachedAt: string | null;
  readonly meta: TMeta | null;
  /** `true` when the row was read via legacy-unboxed or custom-legacy fallback. */
  readonly legacy: boolean;
}

export interface ReadCacheValueEnvelopeOptions<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  /** Optional runtime guard validating the decoded value (envelope `data` or legacy value). */
  readonly validate?: (value: unknown) => value is T;
  /**
   * Optional legacy decoder for pre-envelope rows that used app-specific wrapper
   * keys (for example `{ items, timezone, cachedAt }` or `{ books, cachedAt }`).
   * Return `undefined` if the value does not match the legacy format.
   */
  readonly fromLegacy?: (raw: unknown) =>
    | {
        readonly value: T;
        readonly cachedAt?: string | null;
        readonly meta?: TMeta | null;
      }
    | undefined;
}

/** Direct-cache write options (no `StoreWriteQueue`). */
export interface WriteCacheValueEnvelopeDirectOptions<
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly queue?: undefined;
  readonly meta?: TMeta;
  readonly now?: string;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onDiskFull?: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

/** Queue-backed write options with rebuild-generation validation and teardown draining. */
export interface WriteCacheValueEnvelopeQueuedOptions<
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly queue: StoreWriteQueue;
  readonly meta?: TMeta;
  readonly now?: string;
  readonly laneKey?: string;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export type WriteCacheValueEnvelopeOptions<
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> = WriteCacheValueEnvelopeDirectOptions<TMeta> | WriteCacheValueEnvelopeQueuedOptions<TMeta>;

/** Direct-cache delete options (no `StoreWriteQueue`). */
export interface DeleteCacheValueDirectOptions {
  readonly queue?: undefined;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onDiskFull?: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

/** Queue-backed delete options with rebuild-generation validation and teardown draining. */
export interface DeleteCacheValueQueuedOptions {
  readonly queue: StoreWriteQueue;
  readonly laneKey?: string;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export type DeleteCacheValueOptions = DeleteCacheValueDirectOptions | DeleteCacheValueQueuedOptions;

interface RawCacheValueRow {
  readonly value_json: string;
  readonly [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertEnvelopeValueDefined(key: string, value: unknown): void {
  if (value === undefined) {
    throw new Error(`Cache value envelope for key "${key}" cannot store undefined`);
  }
}

/**
 * Decodes a `cache_values` JSON payload, supporting the standard `{ data, cachedAt, meta? }`
 * envelope as well as legacy-unboxed rows and optional custom legacy wrappers.
 */
export function parseCacheValueEnvelope<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  raw: unknown,
  options?: ReadCacheValueEnvelopeOptions<T, TMeta>,
): ReadCacheValueEnvelopeResult<T, TMeta> | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const matchesEnvelopeShape =
    isPlainRecord(raw) && 'data' in raw && typeof raw.cachedAt === 'string';
  if (matchesEnvelopeShape) {
    const candidate = raw.data;
    if (!options?.validate || options.validate(candidate)) {
      const meta = isPlainRecord(raw.meta) ? (raw.meta as TMeta) : null;
      return {
        value: candidate as T,
        cachedAt: raw.cachedAt as string,
        meta,
        legacy: false,
      };
    }
    // Envelope matched shape but failed `validate(raw.data)`: try only `fromLegacy`
    // and never fall through to validate the wrapper object itself as a legacy value.
    if (options?.fromLegacy) {
      const decoded = options.fromLegacy(raw);
      if (decoded !== undefined && options.validate(decoded.value)) {
        return {
          value: decoded.value,
          cachedAt: decoded.cachedAt ?? null,
          meta: decoded.meta ?? null,
          legacy: true,
        };
      }
    }
    return null;
  }

  if (options?.fromLegacy) {
    const decoded = options.fromLegacy(raw);
    if (decoded !== undefined) {
      if (!options.validate || options.validate(decoded.value)) {
        return {
          value: decoded.value,
          cachedAt: decoded.cachedAt ?? null,
          meta: decoded.meta ?? null,
          legacy: true,
        };
      }
      return null;
    }
  }

  if (options?.validate) {
    if (!options.validate(raw)) {
      return null;
    }
    return {
      value: raw,
      cachedAt: null,
      meta: null,
      legacy: true,
    };
  }

  return {
    value: raw as T,
    cachedAt: null,
    meta: null,
    legacy: true,
  };
}

/**
 * Reads and decodes a `cache_values` row inside an open `SqliteQueryExecutor`.
 */
export async function readCacheValueEnvelopeTx<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  db: SqliteQueryExecutor,
  key: string,
  options?: ReadCacheValueEnvelopeOptions<T, TMeta>,
): Promise<ReadCacheValueEnvelopeResult<T, TMeta> | null> {
  const row = await db.getFirst<RawCacheValueRow>(
    'SELECT value_json FROM cache_values WHERE key = ?',
    [key],
  );
  if (!row) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return null;
  }
  return parseCacheValueEnvelope<T, TMeta>(parsed, options);
}

/**
 * Reads and decodes a `cache_values` row from `CacheStore`, returning `null`
 * when missing, unreadable, or rejected by `validate`.
 */
export async function readCacheValueEnvelope<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  cache: CacheStore,
  key: string,
  options?: ReadCacheValueEnvelopeOptions<T, TMeta>,
): Promise<ReadCacheValueEnvelopeResult<T, TMeta> | null> {
  const raw = await cache.getValue<unknown>(key).catch(() => null);
  return parseCacheValueEnvelope<T, TMeta>(raw, options);
}

/**
 * Convenience reader returning just the unwrapped value from `cache_values`
 * (envelope or legacy-unboxed fallback), or `null` when absent.
 */
export async function readCacheValue<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  cache: CacheStore,
  key: string,
  options?: ReadCacheValueEnvelopeOptions<T, TMeta>,
): Promise<T | null> {
  const envelope = await readCacheValueEnvelope<T, TMeta>(cache, key, options);
  return envelope ? envelope.value : null;
}

/**
 * Writes a `cache_values` JSON envelope inside an existing `SqliteTransaction`.
 */
export async function writeCacheValueEnvelopeTx<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  tx: SqliteTransaction,
  key: string,
  value: T,
  options?: { readonly meta?: TMeta; readonly now?: string },
): Promise<void> {
  assertEnvelopeValueDefined(key, value);
  const timestamp = options?.now ?? new Date().toISOString();
  const envelope: CacheValueEnvelope<T, TMeta> =
    options?.meta !== undefined
      ? { data: value, cachedAt: timestamp, meta: options.meta }
      : { data: value, cachedAt: timestamp };
  const serialized = JSON.stringify(envelope);
  if (serialized === undefined) {
    throw new Error(`Cache value envelope for key "${key}" is not JSON-serializable`);
  }
  await tx.run(
    `INSERT INTO cache_values (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
    [key, serialized, timestamp],
  );
}

/**
 * Writes a disk-full-guarded JSON envelope into `cache_values`. When `queue` is
 * supplied, executes inside `queue.runTransaction` for rebuild-generation safety
 * and teardown draining.
 */
export async function writeCacheValueEnvelope<
  T,
  TMeta extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(
  cache: CacheStore,
  key: string,
  value: T,
  options?: WriteCacheValueEnvelopeOptions<TMeta>,
): Promise<StoreWriteOutcome<void>> {
  assertEnvelopeValueDefined(key, value);
  const timestamp = options?.now ?? new Date().toISOString();

  if (options?.queue) {
    return options.queue.runTransaction(
      async (tx) => {
        await writeCacheValueEnvelopeTx(tx, key, value, {
          meta: options.meta,
          now: timestamp,
        });
      },
      {
        laneKey: options.laneKey ?? `cache_values:${key}`,
        expectedGeneration: options.expectedGeneration,
        priority: options.priority,
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
      },
    );
  }

  if (options?.signal?.aborted) {
    return { ok: false, skipped: true, reason: 'aborted' };
  }

  const envelope: CacheValueEnvelope<T, TMeta> =
    options?.meta !== undefined
      ? { data: value, cachedAt: timestamp, meta: options.meta }
      : { data: value, cachedAt: timestamp };

  const writeOp = () => cache.setValue(key, envelope, timestamp);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(writeOp);
    if (!res.ok) {
      return { ok: false, skipped: true, reason: 'disk_full', error: res.error };
    }
    return { ok: true, skipped: false, value: undefined };
  }

  const res = await runWithDiskFullGuard(writeOp, { onDiskFull: options?.onDiskFull });
  if (!res.ok) {
    return { ok: false, skipped: true, reason: 'disk_full', error: res.error };
  }
  return { ok: true, skipped: false, value: undefined };
}

/**
 * Deletes a `cache_values` key inside an existing `SqliteTransaction`.
 */
export async function deleteCacheValueTx(tx: SqliteTransaction, key: string): Promise<void> {
  await tx.run('DELETE FROM cache_values WHERE key = ?', [key]);
}

/**
 * Deletes a `cache_values` key with disk-full guarding (and optional `StoreWriteQueue`).
 */
export async function deleteCacheValue(
  cache: CacheStore,
  key: string,
  options?: DeleteCacheValueOptions,
): Promise<StoreWriteOutcome<void>> {
  if (options?.queue) {
    return options.queue.runTransaction((tx) => deleteCacheValueTx(tx, key), {
      laneKey: options.laneKey ?? `cache_values:${key}`,
      expectedGeneration: options.expectedGeneration,
      priority: options.priority,
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    });
  }

  if (options?.signal?.aborted) {
    return { ok: false, skipped: true, reason: 'aborted' };
  }

  const deleteOp = () => cache.deleteValue(key);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(deleteOp);
    if (!res.ok) {
      return { ok: false, skipped: true, reason: 'disk_full', error: res.error };
    }
    return { ok: true, skipped: false, value: undefined };
  }

  const res = await runWithDiskFullGuard(deleteOp, { onDiskFull: options?.onDiskFull });
  if (!res.ok) {
    return { ok: false, skipped: true, reason: 'disk_full', error: res.error };
  }
  return { ok: true, skipped: false, value: undefined };
}
