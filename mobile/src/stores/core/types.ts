import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import type { CacheOperationPriority, CacheStore } from '../../storage/cache-db';
import type {
  DiskFullGuard,
  DiskFullGuardOptions,
  DiskFullGuardResult,
} from '../../storage/disk-full';
import type { SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';

export type {
  CacheOperationPriority,
  CacheStore,
  DiskFullGuard,
  DiskFullGuardOptions,
  DiskFullGuardResult,
  SessionTeardownCallback,
  SqliteQueryExecutor,
  SqliteTransaction,
};

/** Canonical identifier for the six Outpost mobile Apps sharing read-through stores. */
export const STORE_APP_IDS = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'] as const;

export type StoreAppId = (typeof STORE_APP_IDS)[number];

/**
 * Structural sync change shape matching `SyncChangeItem` and `SearchIndexSyncChange`
 * without importing `mobile/src/sync/`.
 */
export interface StoreSyncChange {
  readonly seq?: number;
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string | null;
  readonly op: 'upsert' | 'delete' | string;
  readonly etag?: string | null;
  readonly changed_at?: string;
}

/** Reason a store write was skipped cleanly without committing to SQLite. */
export type StoreWriteSkipReason = 'aborted' | 'teardown' | 'stale_generation' | 'disk_full';

/** Result of a single guarded store SQLite operation. */
export type StoreWriteOutcome<T = void> =
  | {
      readonly ok: true;
      readonly skipped: false;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly skipped: true;
      readonly reason: StoreWriteSkipReason;
      readonly error?: unknown;
    };

/** Result of a bounded chunked transaction write run through `StoreWriteQueue`. */
export interface StoreChunkedWriteResult {
  readonly ok: boolean;
  readonly processedCount: number;
  readonly chunksCommitted: number;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
}

/** Shared execution options for store fetch-and-cache operations. */
export interface StoreFetchWriteOptions {
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
}
