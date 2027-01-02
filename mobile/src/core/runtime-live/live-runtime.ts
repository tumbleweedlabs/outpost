import { Platform } from 'react-native';

import {
  BACKGROUND_TASK_RESULT,
  defineBackgroundMailSendTask,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
} from '../../queue/background-mail-send';
import { createMobileAppStores } from '../../stores';
import { executeRuntimeBackgroundTask } from '../runtime/background-wake';
import { createMobileWorkspaceRuntime } from '../runtime/create-runtime';
import type { CreateMobileWorkspaceRuntimeOptions, MobileWorkspaceRuntime } from '../runtime/types';
import { createLiveBackgroundTaskAdapter, createLiveWorkspaceRuntimePorts } from './live-adapters';

let liveRuntimeSingleton: MobileWorkspaceRuntime | null = null;
let pendingLiveRuntimeDispose: Promise<void> | null = null;
let sharedBackgroundTaskAdapter: BackgroundMailSendTaskAdapter | null = null;

function getSharedLiveBackgroundTaskAdapter(): BackgroundMailSendTaskAdapter {
  if (!sharedBackgroundTaskAdapter) {
    sharedBackgroundTaskAdapter = createLiveBackgroundTaskAdapter();
  }
  return sharedBackgroundTaskAdapter;
}

/**
 * Waits for any in-flight process-singleton `dispose()` to finish closing SQLite
 * handles so a subsequent runtime or background wake never coexists with a
 * still-disposing `SqliteWriterArbiter`.
 */
export async function waitForLiveWorkspaceRuntimeDisposal(): Promise<void> {
  while (pendingLiveRuntimeDispose) {
    await pendingLiveRuntimeDispose.catch(() => undefined);
  }
}

export interface GetLiveWorkspaceRuntimeInternals {
  /** Optional runtime factory override for deterministic singleton disposal tests. */
  readonly createRuntime?: (
    options?: CreateMobileWorkspaceRuntimeOptions,
  ) => MobileWorkspaceRuntime;
}

/**
 * Returns the process-scoped production `MobileWorkspaceRuntime` singleton,
 * creating it lazily on first access with the real Expo/native production ports.
 *
 * Survives React Fast Refresh and `RootProviders` unmount/remount cycles; keeps
 * the singleton slot occupied until `dispose()` finishes closing SQLite so two
 * live runtimes with separate `SqliteWriterArbiter` instances never coexist.
 */
export function getLiveWorkspaceRuntime(
  options?: CreateMobileWorkspaceRuntimeOptions,
  internals?: GetLiveWorkspaceRuntimeInternals,
): MobileWorkspaceRuntime {
  if (liveRuntimeSingleton) {
    return liveRuntimeSingleton;
  }

  const resolvedOptions: CreateMobileWorkspaceRuntimeOptions = {
    ...options,
    createAppStores: options?.createAppStores ?? createMobileAppStores,
  };

  const created =
    internals?.createRuntime?.(resolvedOptions) ??
    createMobileWorkspaceRuntime(
      createLiveWorkspaceRuntimePorts({
        native: {
          backgroundTaskAdapter: getSharedLiveBackgroundTaskAdapter(),
        },
      }),
      resolvedOptions,
    );

  let ownDisposePromise: Promise<void> | null = null;

  const singleton: MobileWorkspaceRuntime = {
    attachForeground: created.attachForeground,
    runBackgroundWake: created.runBackgroundWake,
    getQueryClient: created.getQueryClient,
    getSnapshot: created.getSnapshot,
    subscribe: created.subscribe,
    signOut: created.signOut,
    refreshUserProfile: created.refreshUserProfile,
    retryCredentialUnlock: created.retryCredentialUnlock,
    retryStartupStorage: created.retryStartupStorage,
    dispose: () => {
      if (ownDisposePromise) {
        return ownDisposePromise;
      }
      const run = Promise.resolve()
        .then(() => created.dispose())
        .finally(() => {
          if (liveRuntimeSingleton === singleton) {
            liveRuntimeSingleton = null;
          }
          if (pendingLiveRuntimeDispose === run) {
            pendingLiveRuntimeDispose = null;
          }
        });
      ownDisposePromise = run;
      pendingLiveRuntimeDispose = run;
      return run;
    },
  };

  liveRuntimeSingleton = singleton;
  return singleton;
}

export interface DefineLiveBackgroundTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly taskName?: string;
  readonly platform?: string;
  readonly getRuntime?: () => Pick<MobileWorkspaceRuntime, 'runBackgroundWake'>;
}

/**
 * Synchronously registers Outpost's native background refresh & mail-send task
 * handler on iOS/Android startup so headless OS wakes (`BGAppRefreshTask`,
 * `BGProcessingTask`, Android `PeriodicWorkRequest`, and visible-push wakes)
 * route straight into `getLiveWorkspaceRuntime().runBackgroundWake(...)`
 * without `queue/` importing `runtime/` and without touching notification
 * permissions or constructing the runtime eagerly at module load time.
 */
export function defineLiveBackgroundTask(options: DefineLiveBackgroundTaskOptions = {}): void {
  const resolveRuntime = options.getRuntime ?? getLiveWorkspaceRuntime;

  const createExecutor =
    (adapter: BackgroundMailSendTaskAdapter) =>
    async (taskBody?: BackgroundTaskExecutionBody): Promise<number> => {
      try {
        if (pendingLiveRuntimeDispose) {
          await waitForLiveWorkspaceRuntimeDisposal();
        }
        const runtime = resolveRuntime();
        return await executeRuntimeBackgroundTask(runtime, adapter, taskBody);
      } catch {
        return BACKGROUND_TASK_RESULT.Failed;
      }
    };

  if (options.adapter) {
    defineBackgroundMailSendTask({
      adapter: options.adapter,
      taskName: options.taskName,
      executor: createExecutor(options.adapter),
    });
    return;
  }

  const platform = options.platform ?? Platform.OS;
  if (platform !== 'ios' && platform !== 'android') {
    return;
  }

  try {
    const adapter = getSharedLiveBackgroundTaskAdapter();
    defineBackgroundMailSendTask({
      adapter,
      taskName: options.taskName,
      executor: createExecutor(adapter),
    });
  } catch {
    // Ignore when native background task modules are unavailable (e.g. Expo Go / web).
  }
}
