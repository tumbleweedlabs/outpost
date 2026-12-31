/**
 * Zero-dependency canonical disk-full detection and guard helpers shared across
 * `mobile/src/storage/` and `mobile/src/stores/` without import cycles.
 */

const SQLITE_FULL_CODE = 13;
const DISK_FULL_MESSAGE_RE =
  /SQLITE_FULL|SQLiteFullException|database or disk is full|no space left on device|disk quota exceeded|out of space|ENOSPC|EDQUOT/i;
const DISK_FULL_CODES = new Set(['SQLITE_FULL', 'ENOSPC', 'EDQUOT']);

/**
 * Returns `true` when `error` (or any nested `cause`) represents a disk-full
 * or storage-quota failure (`SQLITE_FULL`, `ENOSPC`, `EDQUOT`, iOS
 * `NSFileWriteOutOfSpaceError`, Android `SQLiteFullException`).
 */
export function isDiskFullError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (current !== null && current !== undefined && depth < 8) {
    if (visited.has(current)) {
      return false;
    }
    visited.add(current);
    depth += 1;

    if (typeof current === 'string') {
      if (DISK_FULL_MESSAGE_RE.test(current)) {
        return true;
      }
      return false;
    }

    if (typeof current !== 'object') {
      return false;
    }

    const record = current as {
      readonly code?: unknown;
      readonly errcode?: unknown;
      readonly errno?: unknown;
      readonly name?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };

    if (
      typeof record.errcode === 'number' &&
      Number.isFinite(record.errcode) &&
      (record.errcode & 0xff) === SQLITE_FULL_CODE
    ) {
      return true;
    }

    if (typeof record.code === 'string' && DISK_FULL_CODES.has(record.code.toUpperCase())) {
      return true;
    }
    if (
      typeof record.code === 'number' &&
      (record.code === 640 || record.code === SQLITE_FULL_CODE)
    ) {
      return true;
    }

    if (typeof record.name === 'string' && DISK_FULL_MESSAGE_RE.test(record.name)) {
      return true;
    }

    if (typeof record.message === 'string' && DISK_FULL_MESSAGE_RE.test(record.message)) {
      return true;
    }

    current = record.cause;
  }

  return false;
}

export interface DiskFullGuardOptions {
  readonly onDiskFull?: (error: unknown) => void;
}

export type DiskFullGuardResult<T> =
  | {
      readonly ok: true;
      readonly diskFull: false;
      readonly skipped?: false;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly diskFull: true;
      readonly skipped?: boolean;
      readonly error: unknown;
    };

/**
 * Runs a single cache write operation and converts disk-full errors into a
 * clean non-throwing `{ ok: false, diskFull: true }` outcome so background
 * prefetch stops gracefully without crashing or breaking foreground UX.
 * Non-disk-full errors are rethrown untouched.
 */
export async function runWithDiskFullGuard<T>(
  operation: () => Promise<T>,
  options?: DiskFullGuardOptions,
): Promise<DiskFullGuardResult<T>> {
  try {
    const value = await operation();
    return { ok: true, diskFull: false, value };
  } catch (error) {
    if (isDiskFullError(error)) {
      options?.onDiskFull?.(error);
      return { ok: false, diskFull: true, error };
    }
    throw error;
  }
}

export interface DiskFullGuard {
  /** `true` once any guarded write in this run encountered a disk-full error. */
  isDiskFull(): boolean;
  /** The first disk-full error observed by this guard, or `null`. */
  error(): unknown | null;
  /**
   * Executes `operation()` unless the guard is already tripped, in which case
   * it short-circuits immediately with `{ ok: false, diskFull: true, skipped: true }`.
   */
  run<T>(operation: () => Promise<T>): Promise<DiskFullGuardResult<T>>;
  /** Resets the tripped state for a new prefetch run. */
  reset(): void;
}

/**
 * Creates a stateful disk-full guard shared across a multi-step background
 * prefetch run so the first `SQLITE_FULL` / `ENOSPC` immediately halts all
 * remaining bulk cache writes cleanly.
 */
export function createDiskFullGuard(options?: DiskFullGuardOptions): DiskFullGuard {
  let tripped = false;
  let lastError: unknown = null;

  return {
    isDiskFull: () => tripped,
    error: () => lastError,
    async run<T>(operation: () => Promise<T>): Promise<DiskFullGuardResult<T>> {
      if (tripped) {
        return { ok: false, diskFull: true, skipped: true, error: lastError };
      }
      const result = await runWithDiskFullGuard(operation, {
        onDiskFull: (err) => {
          tripped = true;
          lastError = err;
          options?.onDiskFull?.(err);
        },
      });
      return result;
    },
    reset() {
      tripped = false;
      lastError = null;
    },
  };
}
