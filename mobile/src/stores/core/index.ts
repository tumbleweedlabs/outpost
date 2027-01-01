import type { CreateAppStoresContext } from '../../core/runtime/app-stores';
import type { CacheStore } from '../../storage/cache-db';
import {
  createDiskFullGuard,
  isDiskFullError,
  runWithDiskFullGuard,
  type DiskFullGuard,
  type DiskFullGuardOptions,
} from '../../storage/disk-full';
import {
  createTombstoneFenceRegistry,
  type CreateTombstoneFenceRegistryOptions,
  type TombstoneFenceRegistry,
} from './tombstone-fence';
import {
  createStoreWriteQueue,
  type CreateStoreWriteQueueOptions,
  type StoreWriteQueue,
} from './write-queue';

export { createDiskFullGuard, isDiskFullError, runWithDiskFullGuard };

export * from './types';
export * from './write-queue';
export * from './tombstone-fence';
export * from './cache-values';
export * from './calendar-fallback';
export * from './local-cursor';
export * from './reconcile-coordinator';

/**
 * Session-scoped store core primitives shared across all per-App stores and the
 * sync-reconciliation coordinator within one `(Instance, User)` workspace bundle.
 */
export interface StoreCoreBundle {
  readonly cache: CacheStore;
  readonly queue: StoreWriteQueue;
  readonly fences: TombstoneFenceRegistry;
  readonly createDiskFullGuard: (options?: DiskFullGuardOptions) => DiskFullGuard;
  readonly onDiskFull?: (error: unknown) => void;
  readonly teardownSignal?: AbortSignal;
}

export interface CreateStoreCoreBundleOptions {
  readonly queue?: Pick<CreateStoreWriteQueueOptions, 'defaultChunkSize' | 'onBackgroundError'>;
  /** Optional observer for non-disk-full errors thrown inside fire-and-forget `schedule` tasks. */
  readonly onBackgroundError?: (error: unknown) => void;
  readonly fences?: CreateTombstoneFenceRegistryOptions;
}

/**
 * Instantiates an isolated `(Instance, User)` store core bundle wired to the
 * session's `CacheStore`, `onDiskFull`, `registerSessionTeardown`, and `teardownSignal`.
 */
export function createStoreCoreBundle(
  ctx: Pick<
    CreateAppStoresContext,
    'storage' | 'createDiskFullGuard' | 'onDiskFull' | 'registerSessionTeardown' | 'teardownSignal'
  >,
  options?: CreateStoreCoreBundleOptions,
): StoreCoreBundle {
  const onBackgroundError = options?.onBackgroundError ?? options?.queue?.onBackgroundError;
  const queue = createStoreWriteQueue({
    cache: ctx.storage.cache,
    onDiskFull: ctx.onDiskFull,
    registerSessionTeardown: ctx.registerSessionTeardown,
    teardownSignal: ctx.teardownSignal,
    defaultChunkSize: options?.queue?.defaultChunkSize,
    onBackgroundError,
  });
  const fences = createTombstoneFenceRegistry(options?.fences);

  return {
    cache: ctx.storage.cache,
    queue,
    fences,
    createDiskFullGuard: ctx.createDiskFullGuard,
    ...(ctx.onDiskFull ? { onDiskFull: ctx.onDiskFull } : {}),
    ...(ctx.teardownSignal ? { teardownSignal: ctx.teardownSignal } : {}),
  };
}
