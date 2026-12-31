import { QueryClient } from '@tanstack/react-query';

import type { AuthSignOutController } from '../../auth/signout';
import { LOCAL_REMINDER_ID_PREFIX } from '../../notifications/local-reminders-seam';
import {
  cancelAllWaitingMailReminders,
  type WaitingReminderNotificationsAdapter,
} from '../../queue/waiting-reminder';
import {
  ANDROID_NO_BACKUP_DIRNAME,
  HANDOFF_ROOT_NAMESPACE,
  INTAKE_ROOT_NAMESPACE,
  SHARED_METADATA_NAMESPACE,
  SHARED_TRANSFER_STAGING_NAMESPACE,
  joinStoragePath,
  resolveStorageNamespaceRoots,
  type StorageRootPaths,
} from '../../storage/paths';
import { isDeltaSyncedQueryKey } from '../../sync/invalidation';
import {
  classifyReachabilityFailure,
  type InstanceReachabilityTracker,
} from '../../sync/reachability';
import type { SyncClock, SyncTimerHandle } from '../../sync/types';
import { notifyAuthorizedImageAuthRefreshed } from '../authorized-image-cache';
import type {
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
} from '../contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  attachResponseSlotLease,
  extractAndStripPriorityHeader,
  isAbortError,
  parseAppTooOldResponse,
  type HostHttpScheduler,
  type HostScheduleMeta,
  type HostSlotLease,
  type HttpRequestPriority,
} from '../http';

import type {
  ActiveWorkspace,
  SignedInSession,
  StartupStorageError,
  StartupStorageErrorStage,
  WorkspacePhase,
} from './types';

export const DEFAULT_API_REQUEST_TIMEOUT_MS = 8_000;

/**
 * Raised `gcTime` for the default mobile `QueryClient` so persisted Calendar,
 * Tasks, Notes, Drive, Mail, and Contacts snapshots stay hydrated in memory
 * offline instead of being garbage-collected after TanStack Query's 5-minute
 * default (Spec #1132 / Ticket #1141).
 */
export const OFFLINE_PERSISTED_QUERY_GC_TIME_MS = 24 * 60 * 60 * 1000;

/**
 * Fail-safe ceiling (ms) for holding the native splash screen while local
 * storage opens and compact first-frame query snapshots hydrate on signed-in
 * cold launch (ADR-0036 / #1313). Storage errors still fall through immediately
 * to `StorageStartupErrorBanner` without waiting for this cap.
 */
export const COLD_LAUNCH_HYDRATION_TIMEOUT_MS = 1_500;

/**
 * Delta-backed default `staleTime` for mobile TanStack Query entries (#1406 / ADR-0040).
 * Paired with `refetchOnWindowFocus: false` so `MobileSyncEngine` delta catch-up
 * (`/api/v1/sync/changes`) is the sole foreground-resume trigger — returning to the
 * foreground with zero server changes fires zero duplicate App query refetches.
 */
export const DELTA_BACKED_QUERY_STALE_TIME_MS = 5 * 60_000;

export function formatStartupStorageError(
  error: unknown,
  stage: StartupStorageErrorStage,
  attemptCount: number,
): StartupStorageError {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown local storage startup error';
  const message = rawMessage.trim() || 'Unknown local storage startup error';

  let code: string | undefined;
  if (error && typeof error === 'object' && 'code' in error) {
    const rawCode = (error as { readonly code?: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim()) {
      code = rawCode.trim();
    }
  }
  if (!code && error instanceof Error && error.name && error.name !== 'Error') {
    code = error.name;
  }

  return {
    message,
    ...(code ? { code } : {}),
    stage,
    occurredAt: new Date().toISOString(),
    attemptCount,
  };
}

export function resolveNativeTransferStorageDirs(
  roots: StorageRootPaths,
  platform: string,
): string[] {
  const base = roots.persistentBaseDir.replace(/\/+$/, '');
  const slashIdx = base.lastIndexOf('/');
  const parent = slashIdx > 0 ? base.slice(0, slashIdx) : null;
  const dirs = new Set<string>();
  // Android fallback (filesDir) + generic persistent root
  dirs.add(joinStoragePath(base, SHARED_TRANSFER_STAGING_NAMESPACE));
  dirs.add(joinStoragePath(base, 'outpost-offline'));
  if (parent) {
    if (platform === 'ios') {
      // iOS TransferPaths.swift uses Library/Application Support/{outpost-transfers,outpost-offline}
      dirs.add(
        joinStoragePath(
          parent,
          'Library',
          'Application Support',
          SHARED_TRANSFER_STAGING_NAMESPACE,
        ),
      );
      dirs.add(joinStoragePath(parent, 'Library', 'Application Support', 'outpost-offline'));
    } else if (platform === 'android') {
      // Android TransferPaths.kt / OutpostAuthStoreProvider use noBackupFilesDir for transfers,
      // offline files, durable Share hand-off, durable intake, and non-auth shared metadata (never cacheDir).
      dirs.add(
        joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, SHARED_TRANSFER_STAGING_NAMESPACE),
      );
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, 'outpost-offline'));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, HANDOFF_ROOT_NAMESPACE));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, INTAKE_ROOT_NAMESPACE));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, SHARED_METADATA_NAMESPACE));
    }
  }
  // Shared App Group (iOS) / no_backup (Android) extension transfer staging, hand-off, intake, and metadata.
  if (platform === 'android' && roots.handoffBaseDir?.trim()) {
    dirs.add(joinStoragePath(roots.handoffBaseDir, 'outpost-offline'));
  }
  const namespaces = resolveStorageNamespaceRoots(roots);
  if (namespaces.sharedTransferStagingDir) {
    dirs.add(namespaces.sharedTransferStagingDir);
  }
  if (namespaces.sharedMetadataDir) {
    dirs.add(namespaces.sharedMetadataDir);
  }
  if (namespaces.handoffNamespaceDir) {
    dirs.add(namespaces.handoffNamespaceDir);
  }
  if (namespaces.intakeNamespaceDir) {
    dirs.add(namespaces.intakeNamespaceDir);
  }
  return [...dirs];
}

export interface ForegroundLifecycleBridge {
  readonly getSnapshot: () => ForegroundAppState;
  readonly setOnBeforeNotify: (
    nextHandler: ((next: ForegroundAppState) => void) | undefined,
  ) => void;
  readonly subscribe: (listener: ForegroundLifecycleListener) => () => void;
}

export function createForegroundLifecycleBridge(
  source: ForegroundLifecycleSource,
  initialOnBeforeNotify?: (next: ForegroundAppState) => void,
): ForegroundLifecycleBridge {
  const subscribers = new Set<ForegroundLifecycleListener>();
  let unsubscribeSource: (() => void) | null = null;
  let lastEmitted = source.getState();
  let onBeforeNotify = initialOnBeforeNotify;

  const ensureSubscribed = () => {
    if (unsubscribeSource) {
      return;
    }
    lastEmitted = source.getState();
    unsubscribeSource = source.subscribe((next) => {
      if (next === lastEmitted) {
        return;
      }
      lastEmitted = next;
      onBeforeNotify?.(next);
      for (const listener of [...subscribers]) {
        listener(next);
      }
    });
  };

  return {
    getSnapshot: () => source.getState(),
    setOnBeforeNotify: (nextHandler: ((next: ForegroundAppState) => void) | undefined) => {
      onBeforeNotify = nextHandler;
    },
    subscribe: (listener: ForegroundLifecycleListener) => {
      subscribers.add(listener);
      ensureSubscribed();
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0 && unsubscribeSource) {
          unsubscribeSource();
          unsubscribeSource = null;
        }
      };
    },
  };
}

function parseBearerTokenFromHeader(headerValue: string | null): string | null {
  if (!headerValue) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match?.[1]?.trim() || null;
}

export interface CreateRuntimeApiFetchOptions {
  readonly baseFetch: typeof fetch;
  readonly protocolRevision: number;
  readonly reachability: InstanceReachabilityTracker;
  readonly signOutController: AuthSignOutController;
  readonly scheduler?: HostHttpScheduler;
  readonly defaultPriority?: HttpRequestPriority;
  /**
   * Lightweight high-priority health probe invoked on foreground request
   * timeouts so pool-starved or slow-endpoint timeouts verify actual Instance
   * reachability instead of falsely latching `onlineManager` offline.
   */
  readonly probeHealth?: () => void | Promise<unknown>;
  readonly requestTimeoutMs?: number;
  readonly clock?: Pick<SyncClock, 'setTimeout' | 'clearTimeout'>;
}

export function createRuntimeApiFetch(options: CreateRuntimeApiFetchOptions): typeof fetch {
  const {
    baseFetch,
    protocolRevision,
    reachability,
    signOutController,
    scheduler,
    defaultPriority = 'foreground',
    probeHealth,
    requestTimeoutMs = DEFAULT_API_REQUEST_TIMEOUT_MS,
    clock,
  } = options;

  const scheduleTimeout = (cb: () => void, ms: number): SyncTimerHandle =>
    clock ? clock.setTimeout(cb, ms) : (setTimeout(cb, ms) as unknown as SyncTimerHandle);
  const cancelTimeout = (handle: SyncTimerHandle): void => {
    if (clock) {
      clock.clearTimeout(handle);
    } else {
      clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
    }
  };

  const fetchWithTimeout = async (
    request: Request,
    outerSignal: AbortSignal | null | undefined,
    priority: HttpRequestPriority,
  ): Promise<Response> => {
    const executeAttempt = async (
      meta?: HostScheduleMeta,
      lease?: HostSlotLease,
    ): Promise<Response> => {
      const reqController = new AbortController();
      let timedOut = false;
      const onOuterAbort = () => reqController.abort();
      if (outerSignal?.aborted) {
        reqController.abort();
      } else {
        outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timeoutId =
        requestTimeoutMs > 0 && !reqController.signal.aborted
          ? scheduleTimeout(() => {
              timedOut = true;
              reqController.abort();
            }, requestTimeoutMs)
          : null;

      try {
        const timedReq = new Request(request, { signal: reqController.signal });
        const response = await baseFetch(timedReq);
        if (lease) {
          return attachResponseSlotLease(response, lease, { method: request.method });
        }
        return response;
      } catch (error) {
        lease?.release();
        if (outerSignal?.aborted || (!timedOut && isAbortError(error))) {
          throw error;
        }
        const effectiveError = timedOut ? new Error('Request timed out') : error;
        // Background hydration traffic must never directly flip the app offline.
        if (priority !== 'background') {
          if (timedOut) {
            if (reachability.getOsNetworkConnected() === false) {
              reachability.recordFailure('network_offline');
            } else if (probeHealth) {
              void Promise.resolve(probeHealth()).catch(() => undefined);
            } else if (!meta || (!meta.waitedInQueue && meta.activeOnHost <= 1)) {
              const reason =
                classifyReachabilityFailure({
                  error: effectiveError,
                  osNetworkConnected: reachability.getOsNetworkConnected(),
                }) ?? 'instance_unreachable';
              reachability.recordFailure(reason);
            }
          } else {
            const reason = classifyReachabilityFailure({
              error: effectiveError,
              osNetworkConnected: reachability.getOsNetworkConnected(),
            });
            if (reason) {
              reachability.recordFailure(reason);
            }
          }
        }
        throw effectiveError;
      } finally {
        if (timeoutId !== null) {
          cancelTimeout(timeoutId);
        }
        outerSignal?.removeEventListener('abort', onOuterAbort);
      }
    };

    if (scheduler) {
      const lease = await scheduler.acquire(request.url, { priority, signal: outerSignal });
      return executeAttempt(lease.meta, lease);
    }
    return executeAttempt();
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const prepared = extractAndStripPriorityHeader(input, init, defaultPriority);
    const baseReq = new Request(prepared.input, prepared.init);
    const headers = new Headers(baseReq.headers);
    if (!headers.has(MOBILE_PROTOCOL_HEADER)) {
      headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    }
    const outerSignal =
      prepared.init?.signal ??
      (typeof prepared.input !== 'string' && !(prepared.input instanceof URL)
        ? prepared.input.signal
        : baseReq.signal);
    const firstReq = new Request(baseReq, { headers });
    const retryTemplate = firstReq.clone();
    let retried = false;

    try {
      const response = await fetchWithTimeout(firstReq, outerSignal, prepared.priority);

      if (response.status === 426) {
        reachability.recordSuccess();
        const details = await parseAppTooOldResponse(response);
        await signOutController.handleApiAuthFailure({
          origin: 'api',
          status: 426,
          errorCode: 'app_too_old',
          ...details,
        });
        return response;
      }

      if (response.status === 401) {
        reachability.recordSuccess();
        const staleAccessToken = parseBearerTokenFromHeader(firstReq.headers.get('Authorization'));
        const outcome = await signOutController.handleApiAuthFailure(
          { origin: 'api', status: 401 },
          { staleAccessToken },
        );
        if (outcome.action === 'retry_with_token') {
          notifyAuthorizedImageAuthRefreshed();
          // Cancel the discarded 401 response body first so its per-host slot
          // releases immediately before acquiring a slot for the retry.
          void response.body?.cancel().catch(() => undefined);
          retried = true;
          const retryHeaders = new Headers(retryTemplate.headers);
          retryHeaders.set('Authorization', `Bearer ${outcome.accessToken}`);
          const retryReq = new Request(retryTemplate, { headers: retryHeaders });
          const retryResp = await fetchWithTimeout(retryReq, outerSignal, prepared.priority);
          if (retryResp.status === 426) {
            const details = await parseAppTooOldResponse(retryResp);
            await signOutController.handleApiAuthFailure({
              origin: 'api',
              status: 426,
              errorCode: 'app_too_old',
              ...details,
            });
          } else if (retryResp.status >= 500) {
            if (prepared.priority !== 'background') {
              reachability.recordFailure('server_error');
            }
          } else {
            reachability.recordSuccess();
          }
          return retryResp;
        }
        return response;
      }

      if (response.status >= 500) {
        if (prepared.priority !== 'background') {
          reachability.recordFailure('server_error');
        }
      } else {
        reachability.recordSuccess();
      }

      return response;
    } finally {
      if (!retried && retryTemplate.body && !retryTemplate.bodyUsed) {
        void retryTemplate.body.cancel().catch(() => undefined);
      }
    }
  };
}

/** Creates the default mobile `QueryClient` with storm-free foreground-resume defaults. */
export function createMobileQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
        staleTime: (query) =>
          isDeltaSyncedQueryKey(query.queryKey) ? DELTA_BACKED_QUERY_STALE_TIME_MS : 0,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/** Projects the active `SignedInSession` (if any) from a `WorkspacePhase`. */
export function projectSignedInSession(phase: WorkspacePhase): SignedInSession | null {
  switch (phase.kind) {
    case 'signed_in_hydrating':
    case 'storage_error':
    case 'ready':
      return phase.session;
    default:
      return null;
  }
}

/** Projects the active `ActiveWorkspace` (only when `phase.kind === 'ready'`). */
export function projectActiveWorkspace(phase: WorkspacePhase): ActiveWorkspace | null {
  return phase.kind === 'ready' ? phase.workspace : null;
}

/** Awaits `promise` (swallowing rejections) bounded by a deterministic `SyncClock` timeout. */
export async function awaitWithClockTimeout(
  promise: Promise<unknown>,
  clock: Pick<SyncClock, 'setTimeout' | 'clearTimeout'>,
  timeoutMs: number,
): Promise<void> {
  let timer: SyncTimerHandle | null = null;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = clock.setTimeout(() => {
          timer = null;
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Cancels all scheduled Outpost local reminder notifications (`LOCAL_REMINDER_ID_PREFIX`)
 * and waiting-mail reminder notifications via the device notifications adapter.
 */
export async function cancelAllDeviceReminders(
  notificationsAdapter: WaitingReminderNotificationsAdapter,
): Promise<void> {
  if (notificationsAdapter.getAllScheduledNotificationsAsync) {
    const scheduled = await notificationsAdapter
      .getAllScheduledNotificationsAsync()
      .catch(() => []);
    const localReminderIds = scheduled
      .filter((item) => item.identifier.startsWith(LOCAL_REMINDER_ID_PREFIX))
      .map((item) => item.identifier);
    await Promise.allSettled(
      localReminderIds.map((id) => notificationsAdapter.cancelScheduledNotificationAsync(id)),
    );
  }
  await cancelAllWaitingMailReminders(notificationsAdapter).catch(() => undefined);
}
