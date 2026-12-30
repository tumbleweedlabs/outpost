import { Platform } from 'react-native';

import {
  defineBackgroundMailSendTask,
  type BackgroundMailSendTaskAdapter,
} from '../../queue/background-mail-send';
import { executeRuntimeBackgroundTask } from '../runtime/background-wake';
import { createMobileWorkspaceRuntime } from '../runtime/create-runtime';
import type {
  CreateMobileWorkspaceRuntimeOptions,
  MobileWorkspaceRuntime,
} from '../runtime/types';
import {
  createLiveBackgroundTaskAdapter,
  createLiveWorkspaceRuntimePorts,
} from './live-adapters';

let liveRuntimeSingleton: MobileWorkspaceRuntime | null = null;
let sharedBackgroundTaskAdapter: BackgroundMailSendTaskAdapter | null = null;

function getSharedLiveBackgroundTaskAdapter(): BackgroundMailSendTaskAdapter {
  if (!sharedBackgroundTaskAdapter) {
    sharedBackgroundTaskAdapter = createLiveBackgroundTaskAdapter();
  }
  return sharedBackgroundTaskAdapter;
}

/**
 * Returns the process-scoped production `MobileWorkspaceRuntime` singleton,
 * creating it lazily on first access with the real Expo/native production ports.
 *
 * Survives React Fast Refresh and `RootProviders` unmount/remount cycles; only
 * calling `dispose()` clears the process singleton reference.
 */
export function getLiveWorkspaceRuntime(
  options?: CreateMobileWorkspaceRuntimeOptions,
): MobileWorkspaceRuntime {
  if (liveRuntimeSingleton) {
    return liveRuntimeSingleton;
  }

  const ports = createLiveWorkspaceRuntimePorts({
    native: {
      backgroundTaskAdapter: getSharedLiveBackgroundTaskAdapter(),
    },
  });
  const created = createMobileWorkspaceRuntime(ports, options);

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
    dispose: async () => {
      if (liveRuntimeSingleton === singleton) {
        liveRuntimeSingleton = null;
      }
      await created.dispose();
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

  if (options.adapter) {
    const adapter = options.adapter;
    defineBackgroundMailSendTask({
      adapter,
      taskName: options.taskName,
      executor: (taskBody) => executeRuntimeBackgroundTask(resolveRuntime(), adapter, taskBody),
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
      executor: (taskBody) => executeRuntimeBackgroundTask(resolveRuntime(), adapter, taskBody),
    });
  } catch {
    // Ignore when native background task modules are unavailable (e.g. Expo Go / web).
  }
}
