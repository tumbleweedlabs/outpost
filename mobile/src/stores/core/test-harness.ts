import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import {
  DEFAULT_APP_PREFERENCES,
  type AppPreferencesSnapshot,
  type CreateAppStoresContext,
  type SessionTeardownCallback,
  type WorkspaceScope,
} from '../../core/runtime/app-stores';
import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import {
  createStoreCoreBundle,
  type CreateStoreCoreBundleOptions,
  type StoreAppId,
  type StoreCoreBundle,
  type StoreSyncReconcileDelegate,
  type SyncReconcileStoreDelegates,
} from './index';

/**
 * Complete all-6 per-App store reconciliation delegate map where every pillar
 * is explicitly wired (forward-compatible with required `storeDelegates`).
 */
export type StrictSyncReconcileStoreDelegates = Readonly<
  Record<StoreAppId, StoreSyncReconcileDelegate>
>;

/**
 * Builds an all-6 `SyncReconcileStoreDelegates` map for tests, keeping the
 * supplied per-App delegates and filling every unspecified pillar with a
 * throw-on-call guard so accidental cross-pillar changes fail loudly instead
 * of silently falling back or no-oping.
 */
export function createStrictSyncReconcileStoreDelegates(
  overrides: Partial<SyncReconcileStoreDelegates> = {},
): StrictSyncReconcileStoreDelegates {
  const unexpectedDelegate =
    (pillar: StoreAppId): StoreSyncReconcileDelegate =>
    async (change) => {
      throw new Error(
        `Unexpected SyncReconcileCoordinator change for unconfigured pillar "${pillar}": ${change.resource_type}/${change.resource_id} (${change.op})`,
      );
    };

  return {
    mail: overrides.mail ?? unexpectedDelegate('mail'),
    calendar: overrides.calendar ?? unexpectedDelegate('calendar'),
    contacts: overrides.contacts ?? unexpectedDelegate('contacts'),
    tasks: overrides.tasks ?? unexpectedDelegate('tasks'),
    drive: overrides.drive ?? unexpectedDelegate('drive'),
    notes: overrides.notes ?? unexpectedDelegate('notes'),
  };
}

/**
 * Deferred promise helper for deterministic, zero-sleep async coordination in store tests.
 */
export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
  readonly isSettled: () => boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      settled = true;
      resolve(value);
    };
    rejectFn = (reason) => {
      settled = true;
      reject(reason);
    };
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    isSettled: () => settled,
  };
}

/**
 * Flushes pending microtask turns deterministically with zero wall-clock sleeps.
 */
export async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

export interface FaultInjectingSqliteDriverOptions {
  readonly baseDriver?: SqliteDatabaseDriver;
  readonly onTransactionStart?: (txNumber: number) => void;
  readonly onClose?: (dbPath: string) => void;
}

export interface FaultInjectingSqliteDriver {
  readonly driver: SqliteDatabaseDriver;
  getTransactionCount(): number;
  getRunCount(): number;
  resetCounts(): void;
  failNextTransaction(error: unknown): void;
  failOnTransactionNumber(txNumber: number, error: unknown): void;
  failNextRun(error: unknown): void;
  clearFaults(): void;
}

/**
 * Wraps `createNodeSqliteDriver()` with controllable transaction/`run` fault
 * injection and lifecycle hooks for pure-Node store testing.
 */
export function createFaultInjectingSqliteDriver(
  options?: FaultInjectingSqliteDriverOptions,
): FaultInjectingSqliteDriver {
  const baseDriver = options?.baseDriver ?? createNodeSqliteDriver();
  let txCount = 0;
  let runCount = 0;
  let nextTxError: unknown = null;
  let nextRunError: unknown = null;
  const txNumberErrors = new Map<number, unknown>();

  const driver: SqliteDatabaseDriver = {
    async open(filePath: string): Promise<SqliteDatabase> {
      const inner = await baseDriver.open(filePath);
      return {
        path: inner.path,
        exec: (sql) => inner.exec(sql),
        async run(sql, params) {
          runCount += 1;
          if (nextRunError !== null) {
            const err = nextRunError;
            nextRunError = null;
            throw err;
          }
          return inner.run(sql, params);
        },
        getFirst: (sql, params) => inner.getFirst(sql, params),
        getAll: (sql, params) => inner.getAll(sql, params),
        async close() {
          options?.onClose?.(inner.path);
          return inner.close();
        },
        async transaction(fn) {
          txCount += 1;
          const currentTx = txCount;
          options?.onTransactionStart?.(currentTx);

          if (nextTxError !== null) {
            const err = nextTxError;
            nextTxError = null;
            throw err;
          }
          if (txNumberErrors.has(currentTx)) {
            const err = txNumberErrors.get(currentTx);
            txNumberErrors.delete(currentTx);
            throw err;
          }
          return inner.transaction(fn);
        },
      };
    },
    deleteFile: (filePath) => baseDriver.deleteFile(filePath),
    fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
  };

  return {
    driver,
    getTransactionCount: () => txCount,
    getRunCount: () => runCount,
    resetCounts: () => {
      txCount = 0;
      runCount = 0;
    },
    failNextTransaction: (error) => {
      nextTxError = error;
    },
    failOnTransactionNumber: (txNumber, error) => {
      txNumberErrors.set(txNumber, error);
    },
    failNextRun: (error) => {
      nextRunError = error;
    },
    clearFaults: () => {
      nextTxError = null;
      nextRunError = null;
      txNumberErrors.clear();
    },
  };
}

export interface CreateStoreCoreTestContextOptions {
  readonly scope?: Partial<WorkspaceScope>;
  readonly dbFileName?: string;
  readonly now?: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly coreBundleOptions?: CreateStoreCoreBundleOptions;
  readonly onTransactionStart?: (txNumber: number) => void;
}

export interface StoreCoreTestContext {
  readonly tempDir: string;
  readonly dbPath: string;
  readonly scope: WorkspaceScope;
  readonly cache: CacheStore;
  readonly sqlite: FaultInjectingSqliteDriver;
  readonly core: StoreCoreBundle;
  readonly ctx: CreateAppStoresContext;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly diskFullErrors: unknown[];
  readonly events: string[];
  readonly teardownAbortController: AbortController;
  /**
   * Simulates session teardown identically to the runtime: aborts `teardownSignal`,
   * awaits all registered `registerSessionTeardown` callbacks, and closes `cache.db`.
   */
  runSessionTeardown(): Promise<void>;
  /** Closes `cache.db` (if still open) and deletes the temporary test directory. */
  cleanup(): Promise<void>;
}

const defaultUnconfiguredFetch: typeof fetch = async (input) => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`Unexpected network fetch in pure-Node store test: ${url}`);
};

/**
 * Lightweight pure-Node test harness for store-core and per-App store suites.
 * Uses real `node-sqlite-adapter`, a fault-injecting SQLite driver, an in-memory
 * HTTP adapter, and deterministic teardown ordering with zero React or QueryClient.
 */
export async function createStoreCoreTestContext(
  options?: CreateStoreCoreTestContextOptions,
): Promise<StoreCoreTestContext> {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-store-core-'));
  const dbPath = path.join(tempDir, options?.dbFileName ?? 'cache.db');
  const events: string[] = [];
  const diskFullErrors: unknown[] = [];
  const teardownCallbacks = new Set<SessionTeardownCallback>();
  const teardownAbortController = new AbortController();
  let closed = false;

  const sqlite = createFaultInjectingSqliteDriver({
    onTransactionStart: options?.onTransactionStart,
    onClose: () => {
      events.push('storage:close');
    },
  });

  const { store: cache } = await openCacheDatabase({
    dbPath,
    driver: sqlite.driver,
    now: options?.now,
  });

  const scope: WorkspaceScope = {
    instanceUrl: options?.scope?.instanceUrl ?? 'https://outpost.example.test',
    familyId: options?.scope?.familyId ?? 'fam_test',
    userId: options?.scope?.userId ?? 'usr_test',
  };

  const fetchImpl = options?.fetchImpl ?? defaultUnconfiguredFetch;
  const apiClient = createOutpostClient({
    baseUrl: scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'test-access-token' },
    fetch: fetchImpl,
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'test-access-token' },
    fetch: fetchImpl,
  });

  const onDiskFull = (error: unknown) => {
    diskFullErrors.push(error);
  };

  const preferences: AppPreferencesSnapshot = {
    ...DEFAULT_APP_PREFERENCES,
    ...options?.preferences,
  };
  const capabilities: CapabilitySource = options?.capabilities ?? [
    'mail',
    'calendar',
    'contacts',
    'tasks',
    'drive',
    'notes',
  ];

  const ctx: CreateAppStoresContext = {
    scope,
    storage: { cache, durable: null },
    apiClient,
    backgroundApiClient,
    getCapabilities: () => capabilities,
    httpTransport: {
      instanceUrl: scope.instanceUrl,
      getAccessToken: () => 'test-access-token',
      fetchImpl,
      protocolRevision: 1,
    },
    createDiskFullGuard: (guardOptions) =>
      createDiskFullGuard({
        onDiskFull: (error) => {
          guardOptions?.onDiskFull?.(error);
          onDiskFull(error);
        },
      }),
    onDiskFull,
    getPreferences: async () => preferences,
    registerSessionTeardown: (fn) => {
      teardownCallbacks.add(fn);
      return () => {
        teardownCallbacks.delete(fn);
      };
    },
    teardownSignal: teardownAbortController.signal,
  };

  const core = createStoreCoreBundle(ctx, options?.coreBundleOptions);

  async function runSessionTeardown(): Promise<void> {
    events.push('teardown:start');
    if (!teardownAbortController.signal.aborted) {
      teardownAbortController.abort();
    }
    const callbacks = [...teardownCallbacks];
    teardownCallbacks.clear();
    for (const fn of callbacks) {
      await fn();
    }
    events.push('teardown:done');
    if (!closed) {
      closed = true;
      await cache.close();
    }
  }

  async function cleanup(): Promise<void> {
    try {
      if (!closed) {
        closed = true;
        await cache.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  return {
    tempDir,
    dbPath,
    scope,
    cache,
    sqlite,
    core,
    ctx,
    apiClient,
    backgroundApiClient,
    diskFullErrors,
    events,
    teardownAbortController,
    runSessionTeardown,
    cleanup,
  };
}
