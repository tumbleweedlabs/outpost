import { createOutpostClient, parseProblemDetails } from '@outpost/api-client';
import { QueryClient, type QueryKey } from '@tanstack/react-query';

import { mergeCapabilities, type CapabilitySource } from '../../auth/capabilities';
import { createAuthStore, type OutpostAuthStore } from '../../auth/store';
import { createFileWipeInProgressMarkerStore, createSessionMetadataStore } from '../../auth/wipe';
import type { LocalRemindersControllerHandle } from '../../notifications/local-reminders-seam';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_RESULT,
  BACKGROUND_TASK_STATUS,
  DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
  DEFAULT_BACKGROUND_PROCESSING_INTERVAL_MINUTES,
  runPushNewMailBackgroundWake,
  runUnifiedBackgroundRefresh,
  unregisterBackgroundMailSendTask,
  type BackgroundAuthSession,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
  type BackgroundTaskExpirationEvent,
  type BackgroundTaskRegisterOptions,
  type BackgroundTaskResultCode,
  type RunPushNewMailBackgroundWakeResult,
} from '../../queue/background-mail-send';
import {
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  UNKNOWN_BACKGROUND_REFRESH_CONDITIONS,
  isSafeBackgroundReplay,
  parseBackgroundRefreshTrigger,
  parsePushNewMailWakePayload,
  type BackgroundRefreshConditions,
  type BackgroundRefreshResult,
  type BackgroundRefreshTrigger,
  type BackgroundReplayGate,
  type PushNewMailWakePayload,
} from '../../queue/background-refresh';
import { registerCalendarReplayRules } from '../../queue/calendar-replay-rules';
import { registerContactsReplayRules } from '../../queue/contacts-replay-rules';
import { registerDriveReplayRules } from '../../queue/drive-replay-rules';
import { createPendingChangesEngine, type PendingChangesEngine } from '../../queue/engine';
import { registerMailReplayRules } from '../../queue/mail-replay-rules';
import { registerNoteReplayRules } from '../../queue/notes-replay-rules';
import { createPendingChangesRegistry } from '../../queue/registry';
import { registerTaskReplayRules } from '../../queue/tasks-replay-rules';
import type { WaitingMailReminderController } from '../../queue/waiting-reminder';
import { createDiskFullGuard } from '../../storage/bulk-cache';
import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { openDurableDatabase, type DurableStore } from '../../storage/durable-db';
import {
  createDurableNotesStagingStore,
  type DurableNotesStagingStore,
} from '../../storage/durable-notes-staging';
import {
  createDurableMailStagingStore,
  type DurableMailStagingStore,
} from '../../storage/durable-staging';
import { createDurableWave2StagingStore } from '../../storage/durable-wave2-staging';
import { buildStorageLayout } from '../../storage/paths';
import { hydrateQueryClientFromCache, persistQueryToCache } from '../../storage/query-persistence';
import type { MobileStorage } from '../../storage/storage';
import { runBackgroundReadPrefetch } from '../../sync/background-prefetch';
import { runDeltaCatchUp } from '../../sync/catch-up';
import type { MobileSyncEngine } from '../../sync/engine';
import type { SyncPillarInvalidationRegistry } from '../../sync/invalidation';
import type { InstanceHealthProbe, InstanceReachabilityTracker } from '../../sync/reachability';
import type { SyncClock } from '../../sync/types';
import { UNKNOWN_DEVICE_POWER_STATE } from '../../sync/warmup-coordinator';
import type { AppTooOldDetails, TerminalWipeEvent, TerminalWipeReason } from '../contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  normalizeInstanceUrl,
  parseAppTooOldResponse,
  type HostHttpScheduler,
} from '../http';
import type {
  CreateAppStoresContext,
  CreateAppStoresFn,
  MobileAppStores,
  SessionTeardownCallback,
  WorkspaceScope,
} from './app-stores';
import { cancelAllDeviceReminders } from './helpers';
import type { LocalPlatformPort, MobileWorkspaceRuntimePorts } from './ports';
import { readPreferencesFromCache } from './session-lifecycle';
import type {
  ColdHeadlessWakeContext,
  LiveSessionArbiterHandle,
  LiveSessionWakeContext,
} from './sqlite-writer-arbiter';
import type { BackgroundWakeRequest, BackgroundWakeResult, MobileWorkspaceRuntime } from './types';

function buildWipeEvent(
  baseUrl: string,
  authSession: BackgroundAuthSession,
  reason: TerminalWipeReason,
): TerminalWipeEvent {
  const familyId =
    authSession.state.status === 'signed_in' ? authSession.state.familyId : undefined;
  return {
    reason,
    instanceUrl: baseUrl,
    ...(familyId ? { familyId } : {}),
  };
}

/**
 * Reads network and battery/power conditions strictly through `LocalPlatformPort`
 * with zero direct Expo imports.
 */
export async function readRuntimeBackgroundConditions(
  platform: Pick<LocalPlatformPort, 'network' | 'readPowerState' | 'readBackgroundConditions'>,
): Promise<BackgroundRefreshConditions> {
  if (platform.readBackgroundConditions) {
    try {
      return await platform.readBackgroundConditions();
    } catch {
      return UNKNOWN_BACKGROUND_REFRESH_CONDITIONS;
    }
  }
  const [net, power] = await Promise.all([
    Promise.resolve(platform.network.getState()).catch(() => null),
    Promise.resolve(platform.readPowerState()).catch(() => UNKNOWN_DEVICE_POWER_STATE),
  ]);
  const networkConnected =
    net && typeof net.isConnected === 'boolean'
      ? net.isConnected && net.isInternetReachable !== false
      : null;
  return {
    networkConnected,
    batteryLevel: power.batteryLevel,
    charging: power.charging,
    lowPowerMode: power.lowPowerMode,
  };
}

/**
 * Scopes an OS background task expiration event to the matching trigger or
 * push reference so unrelated task expirations never abort an active wake.
 */
export function matchesBackgroundExpirationEvent(
  event: BackgroundTaskExpirationEvent | undefined,
  trigger: BackgroundRefreshTrigger,
  pushWake: PushNewMailWakePayload | null,
): boolean {
  const expiredRef =
    typeof event?.reference === 'string' && event.reference.trim().length > 0
      ? event.reference.trim()
      : null;
  if (expiredRef) {
    return Boolean(pushWake && pushWake.reference === expiredRef);
  }
  const expiredTrigger = parseBackgroundRefreshTrigger(event);
  return expiredTrigger === 'unknown' || trigger === 'unknown' || expiredTrigger === trigger;
}

/**
 * Routes one native background-task invocation directly into
 * `runtime.runBackgroundWake(...)`, attaching a trigger/reference-scoped OS
 * expiration listener at queue time with zero module-level ambient globals.
 */
export async function executeRuntimeBackgroundTask(
  runtime: Pick<MobileWorkspaceRuntime, 'runBackgroundWake'>,
  adapter: Pick<BackgroundMailSendTaskAdapter, 'addExpirationListener'>,
  taskBody?: BackgroundTaskExecutionBody,
): Promise<BackgroundTaskResultCode> {
  const trigger = parseBackgroundRefreshTrigger(taskBody?.data);
  const pushWake = parsePushNewMailWakePayload(taskBody?.data);
  const request: BackgroundWakeRequest = {
    trigger,
    pushWake,
    ...(adapter.addExpirationListener
      ? {
          onRegisterExpiry: (cancel: () => void) => {
            const sub = adapter.addExpirationListener?.((event) => {
              if (matchesBackgroundExpirationEvent(event, trigger, pushWake)) {
                cancel();
              }
            });
            return () => {
              sub?.remove();
            };
          },
        }
      : {}),
  };
  const result = await runtime.runBackgroundWake(request);
  return result.resultCode;
}

export interface RegisterRuntimeBackgroundTaskOptions {
  readonly adapter: BackgroundMailSendTaskAdapter;
  readonly taskName?: string;
  readonly minimumIntervalMinutes?: number;
  readonly processingIntervalMinutes?: number;
  readonly processingRequiresExternalPower?: boolean;
  readonly defineExecutor?: (body?: BackgroundTaskExecutionBody) => Promise<number>;
  readonly signal?: AbortSignal;
}

/**
 * Idempotently registers Outpost's native background refresh task. Re-registers
 * automatically whenever any schedule option changes.
 */
export async function registerRuntimeBackgroundTask(
  options: RegisterRuntimeBackgroundTaskOptions,
): Promise<boolean> {
  const { adapter, signal } = options;
  if (signal?.aborted) {
    return false;
  }
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;
  const minimumInterval = Math.max(
    DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    Math.floor(
      options.minimumIntervalMinutes ?? DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    ),
  );
  const processingInterval = Math.max(
    DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    Math.floor(options.processingIntervalMinutes ?? DEFAULT_BACKGROUND_PROCESSING_INTERVAL_MINUTES),
  );
  const processingRequiresExternalPower = options.processingRequiresExternalPower ?? true;

  if (options.defineExecutor && !adapter.isTaskDefined(taskName)) {
    adapter.defineTask(taskName, options.defineExecutor);
  }

  const status = await adapter.getStatusAsync();
  if (signal?.aborted || status !== BACKGROUND_TASK_STATUS.Available) {
    return false;
  }

  const nextOptions: BackgroundTaskRegisterOptions = {
    minimumInterval,
    processingInterval,
    processingRequiresExternalPower,
  };

  if (await adapter.isTaskRegisteredAsync(taskName)) {
    if (signal?.aborted) {
      return false;
    }
    if (typeof adapter.getTaskOptionsAsync === 'function') {
      const existing = await adapter.getTaskOptionsAsync(taskName).catch(() => null);
      if (signal?.aborted) {
        return false;
      }
      if (
        existing &&
        existing.minimumInterval === nextOptions.minimumInterval &&
        existing.processingInterval === nextOptions.processingInterval &&
        existing.processingRequiresExternalPower === nextOptions.processingRequiresExternalPower
      ) {
        return true;
      }
      await adapter.registerTaskAsync(taskName, nextOptions);
    }
    return true;
  }

  if (signal?.aborted) {
    return false;
  }
  await adapter.registerTaskAsync(taskName, nextOptions);
  return true;
}

function mapBackgroundRefreshToWakeResult(result: BackgroundRefreshResult): BackgroundWakeResult {
  if (result.skippedReason === 'foreground_active') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Success,
      outcome: 'deferred_to_foreground',
    };
  }
  if (result.skippedReason === 'aborted') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Failed,
      outcome: 'aborted',
    };
  }
  if (result.skippedReason === 'transient_auth_error') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Failed,
      outcome: 'failed',
    };
  }
  if (result.skippedReason !== null) {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Success,
      outcome: 'skipped',
    };
  }
  return result.taskResult === 'success'
    ? { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' }
    : { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'failed' };
}

function mapPushWakeToWakeResult(result: RunPushNewMailBackgroundWakeResult): BackgroundWakeResult {
  if (result.skippedReason === 'foreground_active') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Success,
      outcome: 'deferred_to_foreground',
    };
  }
  if (result.skippedReason === 'aborted') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Failed,
      outcome: 'aborted',
    };
  }
  if (result.skippedReason === 'transient_auth_error') {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Failed,
      outcome: 'failed',
    };
  }
  if (result.skippedReason !== null) {
    return {
      resultCode: BACKGROUND_TASK_RESULT.Success,
      outcome: 'skipped',
    };
  }
  return result.taskResult === 'success'
    ? { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' }
    : { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'failed' };
}

async function fetchHeadlessCapabilities(options: {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly kind: 'ok'; readonly capabilities: readonly string[] }
  | { readonly kind: 'app_too_old'; readonly details: AppTooOldDetails }
  | { readonly kind: 'auth_revoked' }
> {
  const { baseUrl, accessToken, protocolRevision, fetchImpl, signal } = options;
  const commonHeaders: Record<string, string> = {
    Accept: 'application/json',
    [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
  };

  try {
    const [metaRes, userCapsRes] = await Promise.all([
      fetchImpl(`${baseUrl}/api/v1/meta`, {
        method: 'GET',
        headers: commonHeaders,
        signal,
        cache: 'no-store',
      }).catch(() => null),
      fetchImpl(`${baseUrl}/api/v1/me/capabilities`, {
        method: 'GET',
        headers: {
          ...commonHeaders,
          Authorization: `Bearer ${accessToken}`,
        },
        signal,
        cache: 'no-store',
      }).catch(() => null),
    ]);

    if (metaRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(metaRes) };
    }
    if (userCapsRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(userCapsRes) };
    }
    if (userCapsRes?.status === 401) {
      const body: unknown = await userCapsRes
        .clone()
        .json()
        .catch(() => null);
      const problem = parseProblemDetails(body);
      if (problem?.code === 'auth.revoked') {
        return { kind: 'auth_revoked' };
      }
    }

    let metaCaps: readonly string[] | null = null;
    if (metaRes?.ok) {
      const parsed = (await metaRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        metaCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    let userCaps: readonly string[] | null = null;
    if (userCapsRes?.ok) {
      const parsed = (await userCapsRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        userCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    return { kind: 'ok', capabilities: mergeCapabilities(metaCaps, userCaps) };
  } catch {
    return { kind: 'ok', capabilities: [] };
  }
}

async function drainStoreTeardowns(callbacks: Set<SessionTeardownCallback>): Promise<void> {
  while (callbacks.size > 0) {
    const batch = [...callbacks];
    callbacks.clear();
    for (const fn of batch) {
      try {
        await fn();
      } catch {
        // Best-effort teardown so remaining callbacks and SQLite close still execute.
      }
    }
  }
}

async function waitForNotesIdleOrAbort(
  notesStore: MobileAppStores['notes'],
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      notesStore.waitForIdle().then(resolve, reject);
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Replays only safe, non-sending Pending Changes from a cold headless wakeup
 * (strictly `cache.db`-optional, operating solely on `durable.db`).
 */
async function flushSafePendingChangesHeadless(options: {
  readonly instanceUrl: string;
  readonly durableStore: DurableStore;
  readonly mailStagingStore: DurableMailStagingStore;
  readonly authSession: BackgroundAuthSession;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
  readonly clock: SyncClock;
  readonly signal: AbortSignal;
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
}): Promise<void> {
  const accessToken = await options.authSession.getAccessToken();
  if (!accessToken || options.signal.aborted) {
    return;
  }

  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const fetched = await fetchHeadlessCapabilities({
    baseUrl,
    accessToken,
    protocolRevision: options.protocolRevision,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  if (fetched.kind === 'auth_revoked') {
    await options.onTerminalAuthRejection?.(
      buildWipeEvent(baseUrl, options.authSession, 'auth_revoked'),
    );
    return;
  }
  if (fetched.kind !== 'ok' || fetched.capabilities.length === 0) {
    return;
  }

  const capabilities = fetched.capabilities;

  const getCapabilities = () => capabilities;
  const registry = createPendingChangesRegistry();
  const background = () => 'background' as const;
  const nowIso = () => options.clock.nowIso();
  const wave2StagingStore = createDurableWave2StagingStore({
    durableStore: options.durableStore,
    now: nowIso,
  });
  const unregister = [
    registerMailReplayRules(registry, {
      durableStore: options.durableStore,
      stagingStore: options.mailStagingStore,
      getCapabilities,
      getAppState: background,
    }),
    registerCalendarReplayRules(registry, {
      stagingStore: wave2StagingStore,
      getCapabilities,
      getAppState: background,
    }),
    registerTaskReplayRules(registry, {
      stagingStore: wave2StagingStore,
      durableStore: options.durableStore,
      getCapabilities,
    }),
    // Headless background wakeups intentionally pass `notesStore: null` because
    // this path never opens `cache.db`. Any Notes mutations replayed here
    // converge local SQLite state via the subsequent periodic read prefetch or
    // the next foreground delta sync.
    registerNoteReplayRules(registry, {
      stagingStore: createDurableNotesStagingStore({
        durableStore: options.durableStore,
        now: nowIso,
      }),
      durableStore: options.durableStore,
      notesStore: null,
    }),
    // Headless background wakeups intentionally omit `cacheStore` and `driveStore`
    // because this path never opens `cache.db`. Any Drive mutations replayed here
    // converge local SQLite state via the subsequent periodic read prefetch or the
    // next foreground delta sync.
    registerDriveReplayRules(registry, {
      durableStore: options.durableStore,
      getCapabilities,
    }),
    registerContactsReplayRules(registry),
  ];

  const engine = createPendingChangesEngine({
    instanceUrl: options.instanceUrl,
    durableStore: options.durableStore,
    registry,
    authSession: {
      get state() {
        return options.authSession.state;
      },
      getAccessToken: () => options.authSession.getAccessToken(),
      refreshSession: (refreshOptions) => options.authSession.refreshSession(refreshOptions),
      signOut: async () => undefined,
    },
    fetchImpl: options.fetchImpl,
    clock: options.clock,
    protocolRevision: options.protocolRevision,
    replayFilter: isSafeBackgroundReplay,
    onTerminalAuthRejection: options.onTerminalAuthRejection,
  });

  const onAbort = () => {
    void engine.stop();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await engine.start();
    if (!options.signal.aborted) {
      await engine.flush();
    }
  } finally {
    options.signal.removeEventListener('abort', onAbort);
    await engine.stop();
    for (const off of unregister) {
      off();
    }
  }
}

function createHeadlessAuthAwareFetch(options: {
  readonly baseUrl: string;
  readonly authSession: BackgroundAuthSession;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
  readonly signal: AbortSignal;
  readonly onTerminalAuthRejection: (event: TerminalWipeEvent) => Promise<void>;
}): typeof fetch {
  const { baseUrl, authSession, fetchImpl, protocolRevision, signal, onTerminalAuthRejection } =
    options;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const baseReq = new Request(input, init);
    const headers = new Headers(baseReq.headers);
    headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    const firstReq = new Request(baseReq, { headers });
    const retryTemplate = firstReq.clone();
    let retried = false;

    try {
      const firstRes = await fetchImpl(firstReq);
      if (firstRes.status !== 401 || signal.aborted) {
        return firstRes;
      }

      const firstBody: unknown = await firstRes
        .clone()
        .json()
        .catch(() => null);
      const problem = parseProblemDetails(firstBody);
      if (problem?.code === 'auth.revoked') {
        await onTerminalAuthRejection(buildWipeEvent(baseUrl, authSession, 'auth_revoked'));
        return firstRes;
      }

      const staleAccessToken = (await authSession.getAccessToken()) ?? undefined;
      const refreshed = await authSession.refreshSession({
        force: true,
        staleAccessToken,
        lockTimeoutMs: BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
      });
      if (refreshed.status === 'ok') {
        void firstRes.body?.cancel().catch(() => undefined);
        retried = true;
        const retryHeaders = new Headers(retryTemplate.headers);
        retryHeaders.set('Authorization', `Bearer ${refreshed.accessToken}`);
        return fetchImpl(new Request(retryTemplate, { headers: retryHeaders }));
      }
      if (refreshed.status === 'terminal_rejected') {
        await onTerminalAuthRejection(buildWipeEvent(baseUrl, authSession, refreshed.reason));
      }
      return firstRes;
    } finally {
      if (!retried && retryTemplate.body && !retryTemplate.bodyUsed) {
        void retryTemplate.body.cancel().catch(() => undefined);
      }
    }
  };
}

export interface RunColdHeadlessBackgroundWakeOptions {
  readonly wakeCtx: ColdHeadlessWakeContext;
  readonly ports: MobileWorkspaceRuntimePorts;
  readonly protocolRevision: number;
  readonly createAppStores: CreateAppStoresFn;
  readonly onDiskFull?: (error: unknown) => void;
  readonly isRuntimeDisposed: () => boolean;
}

/**
 * Executes a cold headless background wake under `SqliteWriterArbiter`'s
 * single-writer lease without running full foreground boot (`ADR-0036`, `#1651`):
 * - Skips cleanly on wipe-in-progress marker, unavailable/unreadable credentials,
 *   mismatched session metadata, or missing `durable.db` (or missing `cache.db`
 *   for `push_new_mail`).
 * - Keeps mail-send and safe `pending_flush` `cache.db`-optional.
 * - Never runs general delta catch-up (preserving the saved `sync_cursor`).
 * - Opens `cache.db` only for `read_prefetch` / `push_new_mail`, creating a
 *   short-lived local `QueryClient`, invoking shared `createAppStores(ctx)` with
 *   headless `cache.db` `getPreferences`, and draining `registerSessionTeardown`
 *   strictly before closing `cache.db`.
 * - Handles terminal auth rejection (`invalid_grant`, `auth.revoked`)
 *   deadlock-free: writes the durable wipe marker, cancels waiting-mail & local
 *   reminders, unregisters background tasks, and releases the arbiter lease
 *   without deleting SQLite files inline.
 */
export async function runColdHeadlessBackgroundWake(
  options: RunColdHeadlessBackgroundWakeOptions,
): Promise<BackgroundWakeResult> {
  const { wakeCtx, ports, protocolRevision, createAppStores, onDiskFull, isRuntimeDisposed } =
    options;
  const { transport, platform, native } = ports;
  const { clock, filesystem, sqliteDriver, textFileStore, binaryFileStore } = platform;
  const { request, passKind, signal } = wakeCtx;

  const isAborted = (): boolean => isRuntimeDisposed() || signal.aborted;
  const checkEarlyExit = (): BackgroundWakeResult | null => {
    if (isAborted()) {
      return { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' };
    }
    if (wakeCtx.isForeground()) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'deferred_to_foreground' };
    }
    return null;
  };

  try {
    const early0 = checkEarlyExit();
    if (early0) {
      return early0;
    }
    if (native.isAuthBridgeAvailable && !native.isAuthBridgeAvailable()) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }

    const roots = await platform.resolveStorageRoots();
    const early1 = checkEarlyExit();
    if (early1) {
      return early1;
    }

    // Guardrail 1: never open SQLite while a durable terminal wipe marker exists.
    const markerStore = createFileWipeInProgressMarkerStore(roots, textFileStore);
    if ((await markerStore.read()) !== null) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }
    const early2 = checkEarlyExit();
    if (early2) {
      return early2;
    }

    // Guardrail 2: confirm signed-in marker and readable Keychain/Keystore credentials.
    const signInMarker = await native.authBridge.getSignInMarker();
    if (!signInMarker.signedIn) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }
    const creds = await native.authBridge.readCredentials();
    if (creds.status !== 'ok') {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }
    const early3 = checkEarlyExit();
    if (early3) {
      return early3;
    }

    // Guardrail 3: confirm session metadata matches active credentials.
    const sessionMeta = await createSessionMetadataStore(roots, textFileStore).read();
    if (
      !sessionMeta ||
      sessionMeta.instanceUrl !== creds.record.instanceUrl ||
      sessionMeta.familyId !== creds.record.familyId
    ) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }

    const baseUrl = normalizeInstanceUrl(creds.record.instanceUrl);
    const scope: WorkspaceScope = {
      instanceUrl: creds.record.instanceUrl,
      familyId: creds.record.familyId,
      userId: sessionMeta.userId,
    };
    const layout = buildStorageLayout(roots, {
      instanceUrl: scope.instanceUrl,
      userId: scope.userId,
    });

    const early4 = checkEarlyExit();
    if (early4) {
      return early4;
    }

    // Deadlock-free terminal rejection handler: writes wipe marker, cancels waiting-mail
    // & local reminders, unregisters background tasks, and reports rejection to the
    // arbiter WITHOUT deleting SQLite files inline.
    let terminalRejectionHandled = false;
    const handleHeadlessTerminalRejection = async (event: TerminalWipeEvent): Promise<void> => {
      if (terminalRejectionHandled) {
        return;
      }
      terminalRejectionHandled = true;
      await markerStore.write(event);
      await cancelAllDeviceReminders(native.notificationsAdapter);
      await unregisterBackgroundMailSendTask({ adapter: native.backgroundTaskAdapter }).catch(
        () => undefined,
      );
      wakeCtx.reportTerminalRejection({ event });
    };

    const createHeadlessAuthStore = async (): Promise<OutpostAuthStore> => {
      const store = createAuthStore({
        bridge: native.authBridge,
        fetchImpl: transport.fetchImpl,
        now: () => clock.now(),
        protocolRevision,
        deviceMetadata: native.getDeviceMetadata,
        enableFreshInstallCheck: false,
        onBeforeClearCredentials: async (event) => {
          await markerStore.write(event);
        },
        onTerminalWipe: handleHeadlessTerminalRejection,
      });
      await store.initialize();
      store.setDefaultLockTimeout?.(() => BACKGROUND_REFRESH_LOCK_TIMEOUT_MS);
      return store;
    };

    const initializeHeadlessCacheStores = (params: {
      readonly cacheStore: CacheStore;
      readonly durableStore: DurableStore | null;
      readonly apiClient: ReturnType<typeof createOutpostClient>;
      readonly capabilities: CapabilitySource;
      readonly getAccessToken: () => Promise<string | null | undefined>;
      readonly fetchImpl: typeof fetch;
      readonly teardownCallbacks: Set<SessionTeardownCallback>;
      readonly teardownSignal: AbortSignal;
    }): MobileAppStores => {
      const appStoresCtx: CreateAppStoresContext = {
        scope,
        storage: {
          cache: params.cacheStore,
          durable: params.durableStore,
        },
        apiClient: params.apiClient,
        backgroundApiClient: params.apiClient,
        getCapabilities: () => params.capabilities,
        httpTransport: {
          instanceUrl: scope.instanceUrl,
          getAccessToken: params.getAccessToken,
          fetchImpl: params.fetchImpl,
          protocolRevision,
        },
        createDiskFullGuard: (guardOptions) =>
          createDiskFullGuard({
            onDiskFull: (error) => {
              guardOptions?.onDiskFull?.(error);
              onDiskFull?.(error);
            },
          }),
        ...(onDiskFull ? { onDiskFull } : {}),
        getPreferences: () => readPreferencesFromCache(params.cacheStore),
        registerSessionTeardown: (fn) => {
          params.teardownCallbacks.add(fn);
          return () => {
            params.teardownCallbacks.delete(fn);
          };
        },
        teardownSignal: params.teardownSignal,
      };
      return createAppStores(appStoresCtx);
    };

    // -------------------------------------------------------------------------
    // Branch A: Cold headless `push_new_mail` visible-push warm
    // -------------------------------------------------------------------------
    if (passKind === 'push_new_mail') {
      const pushWake = request.pushWake;
      if (!pushWake) {
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
      }
      if (!(await filesystem.exists(layout.cacheDbPath))) {
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
      }
      const earlyPush = checkEarlyExit();
      if (earlyPush) {
        return earlyPush;
      }

      const authStore = await createHeadlessAuthStore();
      const earlyAfterAuth = checkEarlyExit();
      if (earlyAfterAuth) {
        return earlyAfterAuth;
      }

      const pass = await runPushNewMailBackgroundWake({
        wake: pushWake,
        authSession: authStore,
        isForeground: () => wakeCtx.isForeground(),
        readConditions: () => readRuntimeBackgroundConditions(platform),
        signal,
        onTerminalAuthRejection: async (reason) => {
          await handleHeadlessTerminalRejection(buildWipeEvent(baseUrl, authStore, reason));
        },
        runWake: async (stepCtx) => {
          if (isAborted()) {
            return 'failed';
          }
          if (stepCtx.isForeground()) {
            return 'success';
          }

          const { store: cacheStore } = await openCacheDatabase({
            dbPath: layout.cacheDbPath,
            driver: sqliteDriver,
            now: () => clock.nowIso(),
            onBeforeRebuildReopen: () => filesystem.clearDirContents(layout.automaticCacheDir),
          });
          const localQueryClient = new QueryClient({
            defaultOptions: { queries: { retry: false, gcTime: Infinity } },
          });
          const storeTeardowns = new Set<SessionTeardownCallback>();
          const headlessTeardownController = new AbortController();
          const onStepAbort = () => headlessTeardownController.abort();
          if (stepCtx.signal.aborted) {
            headlessTeardownController.abort();
          } else {
            stepCtx.signal.addEventListener('abort', onStepAbort, { once: true });
          }

          try {
            if (isAborted()) {
              return 'failed';
            }
            if (stepCtx.isForeground()) {
              return 'success';
            }

            const authAwareFetch = createHeadlessAuthAwareFetch({
              baseUrl,
              authSession: stepCtx.authSession,
              fetchImpl: transport.fetchImpl,
              protocolRevision,
              signal: stepCtx.signal,
              onTerminalAuthRejection: handleHeadlessTerminalRejection,
            });
            const apiClient = createOutpostClient({
              baseUrl,
              auth: {
                mode: 'bearer',
                getAccessToken: () => stepCtx.authSession.getAccessToken(),
              },
              fetch: authAwareFetch,
            });

            await hydrateQueryClientFromCache(localQueryClient, cacheStore, {
              nowMs: () => clock.now(),
            });

            const cachedQueryCaps = localQueryClient.getQueryData<readonly string[]>([
              'me',
              'capabilities',
            ]);
            const authStateSnapshot = authStore.getState();
            const authCaps =
              authStateSnapshot.status === 'signed_in' ? authStateSnapshot.capabilities : [];
            const capabilities = mergeCapabilities(authCaps, cachedQueryCaps ?? []);

            const stores = initializeHeadlessCacheStores({
              cacheStore,
              durableStore: null,
              apiClient,
              capabilities,
              getAccessToken: () => Promise.resolve(stepCtx.authSession.getAccessToken()),
              fetchImpl: authAwareFetch,
              teardownCallbacks: storeTeardowns,
              teardownSignal: headlessTeardownController.signal,
            });

            const prefs = await readPreferencesFromCache(cacheStore);
            if (isAborted()) {
              return 'failed';
            }
            if (stepCtx.isForeground()) {
              return 'success';
            }

            const persistKey = async (queryKey: QueryKey) => {
              await persistQueryToCache(localQueryClient, cacheStore, queryKey, {
                nowMs: clock.now(),
              });
            };
            const diskFullGuard = createDiskFullGuard({ onDiskFull });

            if (!transport.runVisiblePushWarmPrefetch) {
              return 'success';
            }

            const outcome = await transport.runVisiblePushWarmPrefetch({
              eventType: stepCtx.wake.eventType,
              reference: stepCtx.wake.reference,
              apiClient,
              cacheStore,
              stores,
              queryClient: localQueryClient,
              instanceUrl: baseUrl,
              getAccessToken: () => stepCtx.authSession.getAccessToken(),
              fetchImpl: authAwareFetch,
              protocolRevision,
              capabilities,
              timezone: prefs.calendar_timezone,
              isGrouped: prefs.mail_conversation_grouping,
              signal: stepCtx.signal,
              now: () => clock.now(),
              diskFullGuard,
              isForeground: stepCtx.isForeground,
              onPersistQueryKey: persistKey,
              reconcileHeadlessPillarDelta: true,
            });

            if (terminalRejectionHandled || outcome.status === 'terminal_rejected') {
              if (!terminalRejectionHandled) {
                await handleHeadlessTerminalRejection(
                  buildWipeEvent(baseUrl, authStore, 'auth_revoked'),
                );
              }
              return 'success';
            }
            if (
              outcome.status === 'completed' ||
              outcome.status === 'deferred_foreground' ||
              outcome.status === 'not_found' ||
              outcome.status === 'signed_out' ||
              outcome.status === 'app_too_old' ||
              outcome.status === 'disk_full'
            ) {
              return 'success';
            }
            return 'failed';
          } finally {
            stepCtx.signal.removeEventListener('abort', onStepAbort);
            headlessTeardownController.abort();
            await drainStoreTeardowns(storeTeardowns);
            localQueryClient.clear();
            await cacheStore.close().catch(() => undefined);
          }
        },
      });

      if (terminalRejectionHandled && pass.skippedReason === null) {
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
      }
      return mapPushWakeToWakeResult(pass);
    }

    // -------------------------------------------------------------------------
    // Branch B: Cold headless periodic wake (short / full)
    // -------------------------------------------------------------------------
    // Guardrail 4: durable.db must already exist (never create a new DB on cold wake).
    if (!(await filesystem.exists(layout.durableDbPath))) {
      return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
    }
    const earlyPeriodic = checkEarlyExit();
    if (earlyPeriodic) {
      return earlyPeriodic;
    }

    const durableStore = await openDurableDatabase({
      dbPath: layout.durableDbPath,
      driver: sqliteDriver,
      now: () => clock.nowIso(),
    });

    try {
      const earlyAfterDurable = checkEarlyExit();
      if (earlyAfterDurable) {
        return earlyAfterDurable;
      }

      const stagingStore = createDurableMailStagingStore({
        durableStore,
        binaryFiles: binaryFileStore,
        pendingUploadsDir: layout.pendingUploadsDir,
        durableFilesDir: layout.durableFilesDir,
        automaticCacheDir: layout.automaticCacheDir,
        now: () => clock.nowIso(),
      });

      const authStore = await createHeadlessAuthStore();
      const earlyAfterAuth = checkEarlyExit();
      if (earlyAfterAuth) {
        return earlyAfterAuth;
      }

      // Cold headless wakes intentionally OMIT `delta_catch_up` so the saved
      // `sync_cursor` never advances past changes live foreground handlers did not see.
      const pass = await runUnifiedBackgroundRefresh({
        trigger: request.trigger,
        isForeground: () => wakeCtx.isForeground(),
        readConditions: () => readRuntimeBackgroundConditions(platform),
        signal,
        mailSendOptions: {
          instanceUrl: scope.instanceUrl,
          durableStore,
          stagingStore,
          authSession: authStore,
          fetchImpl: transport.fetchImpl,
          clock,
          protocolRevision,
          notificationsAdapter: native.notificationsAdapter,
          onTerminalAuthRejection: handleHeadlessTerminalRejection,
        },
        extraSteps: {
          pending_flush: async (stepCtx) => {
            if (terminalRejectionHandled || isAborted() || wakeCtx.isForeground()) {
              return;
            }
            await flushSafePendingChangesHeadless({
              instanceUrl: scope.instanceUrl,
              durableStore,
              mailStagingStore: stagingStore,
              authSession: stepCtx.authSession,
              fetchImpl: transport.fetchImpl,
              protocolRevision,
              clock,
              signal: stepCtx.signal,
              onTerminalAuthRejection: handleHeadlessTerminalRejection,
            });
          },
          read_prefetch: async (stepCtx) => {
            if (
              terminalRejectionHandled ||
              isAborted() ||
              wakeCtx.isForeground() ||
              !(await filesystem.exists(layout.cacheDbPath))
            ) {
              return;
            }

            const accessToken = await stepCtx.authSession.getAccessToken();
            if (!accessToken || isAborted() || wakeCtx.isForeground()) {
              return;
            }

            const fetchedCaps = await fetchHeadlessCapabilities({
              baseUrl,
              accessToken,
              protocolRevision,
              fetchImpl: transport.fetchImpl,
              signal: stepCtx.signal,
            });
            if (fetchedCaps.kind === 'auth_revoked') {
              await handleHeadlessTerminalRejection(
                buildWipeEvent(baseUrl, authStore, 'auth_revoked'),
              );
              return;
            }
            if (fetchedCaps.kind !== 'ok' || isAborted() || wakeCtx.isForeground()) {
              return;
            }

            const authStateSnapshot = authStore.getState();
            const authCaps =
              authStateSnapshot.status === 'signed_in' ? authStateSnapshot.capabilities : [];
            const capabilities = mergeCapabilities(authCaps, fetchedCaps.capabilities);

            const { store: cacheStore } = await openCacheDatabase({
              dbPath: layout.cacheDbPath,
              driver: sqliteDriver,
              now: () => clock.nowIso(),
              onBeforeRebuildReopen: () => filesystem.clearDirContents(layout.automaticCacheDir),
            });
            const localQueryClient = new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: Infinity } },
            });
            const storeTeardowns = new Set<SessionTeardownCallback>();
            const headlessTeardownController = new AbortController();
            const onStepAbort = () => headlessTeardownController.abort();
            if (stepCtx.signal.aborted) {
              headlessTeardownController.abort();
            } else {
              stepCtx.signal.addEventListener('abort', onStepAbort, { once: true });
            }

            try {
              if (isAborted() || wakeCtx.isForeground()) {
                return;
              }

              const authAwareFetch = createHeadlessAuthAwareFetch({
                baseUrl,
                authSession: stepCtx.authSession,
                fetchImpl: transport.fetchImpl,
                protocolRevision,
                signal: stepCtx.signal,
                onTerminalAuthRejection: handleHeadlessTerminalRejection,
              });
              const apiClient = createOutpostClient({
                baseUrl,
                auth: {
                  mode: 'bearer',
                  getAccessToken: () => stepCtx.authSession.getAccessToken(),
                },
                fetch: authAwareFetch,
              });

              await hydrateQueryClientFromCache(localQueryClient, cacheStore, {
                nowMs: () => clock.now(),
              });

              const stores = initializeHeadlessCacheStores({
                cacheStore,
                durableStore,
                apiClient,
                capabilities,
                getAccessToken: () => Promise.resolve(stepCtx.authSession.getAccessToken()),
                fetchImpl: authAwareFetch,
                teardownCallbacks: storeTeardowns,
                teardownSignal: headlessTeardownController.signal,
              });

              if (isAborted() || wakeCtx.isForeground()) {
                return;
              }

              const diskFullGuard = createDiskFullGuard({ onDiskFull });
              const persistKey = async (queryKey: QueryKey) => {
                await persistQueryToCache(localQueryClient, cacheStore, queryKey, {
                  nowMs: clock.now(),
                });
              };

              const bindings = transport.createBackgroundReadPrefetchSteps
                ? await transport.createBackgroundReadPrefetchSteps({
                    instanceUrl: baseUrl,
                    apiClient,
                    cacheStore,
                    stores,
                    queryClient: localQueryClient,
                    queueEngine: null,
                    notesStagingStore: null,
                    capabilities,
                    getAccessToken: () => stepCtx.authSession.getAccessToken(),
                    fetchImpl: authAwareFetch,
                    protocolRevision,
                    budget: stepCtx.budget,
                    diskFullGuard,
                    onPersistQueryKey: persistKey,
                  })
                : {};

              if (isAborted() || wakeCtx.isForeground()) {
                return;
              }

              const prefetchResult = await runBackgroundReadPrefetch({
                queryClient: localQueryClient,
                signal: stepCtx.signal,
                now: () => clock.now(),
                budget: stepCtx.budget,
                diskFullGuard,
                prefetchCalendar: bindings.prefetchCalendar,
                prefetchContacts: bindings.prefetchContacts,
                prefetchTasks: bindings.prefetchTasks,
                prefetchDrive: bindings.prefetchDrive,
                prefetchNotes: bindings.prefetchNotes,
                prefetchMail: bindings.prefetchMail,
                fetcherFor: bindings.fetcherFor,
                onRefreshed: persistKey,
                waitForNotesText: async () => {
                  await waitForNotesIdleOrAbort(stores.notes, stepCtx.signal);
                },
              });

              if (prefetchResult.stoppedOnDiskFull || terminalRejectionHandled) {
                return;
              }
              if (prefetchResult.failedKeys.length > 0 && !stepCtx.signal.aborted) {
                throw new Error(
                  `Background prefetch could not refresh ${prefetchResult.failedKeys.length} item(s).`,
                );
              }
            } finally {
              stepCtx.signal.removeEventListener('abort', onStepAbort);
              headlessTeardownController.abort();
              await drainStoreTeardowns(storeTeardowns);
              localQueryClient.clear();
              await cacheStore.close().catch(() => undefined);
            }
          },
        },
      });

      if (terminalRejectionHandled && pass.skippedReason === null) {
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
      }
      return mapBackgroundRefreshToWakeResult(pass);
    } finally {
      await durableStore.close().catch(() => undefined);
    }
  } catch {
    return isAborted()
      ? { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' }
      : { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'failed' };
  }
}

export interface CreateLiveSessionArbiterHandleOptions {
  readonly scope: WorkspaceScope;
  readonly storage: MobileStorage;
  readonly stores: MobileAppStores;
  readonly mailStagingStore: DurableMailStagingStore;
  readonly notesStagingStore: DurableNotesStagingStore;
  readonly queueEngine: PendingChangesEngine;
  readonly syncEngine: MobileSyncEngine;
  readonly syncInvalidationRegistry: SyncPillarInvalidationRegistry;
  readonly backgroundGate: BackgroundReplayGate;
  readonly queryClient: QueryClient;
  readonly authStore: OutpostAuthStore;
  readonly engineAuthSession: BackgroundAuthSession & { readonly signOut: () => Promise<void> };
  readonly reachability: InstanceReachabilityTracker;
  readonly httpScheduler: HostHttpScheduler;
  readonly healthProbe: InstanceHealthProbe;
  readonly ports: MobileWorkspaceRuntimePorts;
  readonly protocolRevision: number;
  readonly onDiskFull?: (error: unknown) => void;
  readonly getCapabilities: () => readonly string[];
  readonly getWaitingMailReminder: () => WaitingMailReminderController | null;
  readonly getLocalReminders: () => LocalRemindersControllerHandle | null;
  readonly handleTerminalRejection: (event: TerminalWipeEvent) => void;
  readonly isDisposed: () => boolean;
  readonly teardownSignal: AbortSignal;
}

/**
 * Builds a live-wake-scoped authenticated `fetch` wrapper that routes 401 refresh
 * through `engineAuthSession` (which aborts immediately when `teardownSignal`
 * fires during terminal wipe) and invokes `handleTerminalRejection` without
 * awaiting the wipe, preventing live-session `read_prefetch` / `push_new_mail`
 * from ever deadlocking against `arbiter.waitForLiveSessionWakeIdle()`.
 */
function createLiveWakeAuthAwareFetch(options: {
  readonly baseUrl: string;
  readonly engineAuthSession: BackgroundAuthSession;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
  readonly signal: AbortSignal;
  readonly onAppTooOld: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection: (event: TerminalWipeEvent) => void;
}): typeof fetch {
  const {
    baseUrl,
    engineAuthSession,
    fetchImpl,
    protocolRevision,
    signal,
    onAppTooOld,
    onTerminalAuthRejection,
  } = options;

  const fetchWithLinkedSignal = async (
    request: Request,
    callerSignal?: AbortSignal | null,
  ): Promise<Response> => {
    if (signal.aborted) {
      const err = new Error('Background wake aborted');
      err.name = 'AbortError';
      throw err;
    }
    const reqController = new AbortController();
    const onWakeAbort = () => reqController.abort();
    const onCallerAbort = () => reqController.abort();
    signal.addEventListener('abort', onWakeAbort, { once: true });
    if (callerSignal) {
      if (callerSignal.aborted) {
        reqController.abort();
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    try {
      return await fetchImpl(new Request(request, { signal: reqController.signal }));
    } finally {
      signal.removeEventListener('abort', onWakeAbort);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const baseReq = new Request(input, init);
    const callerSignal =
      init?.signal ??
      (typeof input !== 'string' && !(input instanceof URL) ? input.signal : undefined);
    const headers = new Headers(baseReq.headers);
    headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    const firstReq = new Request(baseReq, { headers });
    const retryTemplate = firstReq.clone();
    let retried = false;

    try {
      const firstRes = await fetchWithLinkedSignal(firstReq, callerSignal);
      if (firstRes.status === 426) {
        onAppTooOld(await parseAppTooOldResponse(firstRes.clone()));
        return firstRes;
      }
      if (firstRes.status !== 401 || signal.aborted) {
        return firstRes;
      }

      const firstBody: unknown = await firstRes
        .clone()
        .json()
        .catch(() => null);
      const problem = parseProblemDetails(firstBody);
      if (problem?.code === 'auth.revoked') {
        onTerminalAuthRejection(buildWipeEvent(baseUrl, engineAuthSession, 'auth_revoked'));
        return firstRes;
      }

      const staleAccessToken = (await engineAuthSession.getAccessToken()) ?? undefined;
      if (signal.aborted) {
        return firstRes;
      }
      const refreshed = await engineAuthSession.refreshSession({
        force: true,
        staleAccessToken,
        lockTimeoutMs: BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
      });
      if (signal.aborted) {
        return firstRes;
      }
      if (refreshed.status === 'ok') {
        void firstRes.body?.cancel().catch(() => undefined);
        retried = true;
        const retryHeaders = new Headers(retryTemplate.headers);
        retryHeaders.set('Authorization', `Bearer ${refreshed.accessToken}`);
        const retryRes = await fetchWithLinkedSignal(
          new Request(retryTemplate, { headers: retryHeaders }),
          callerSignal,
        );
        if (retryRes.status === 426) {
          onAppTooOld(await parseAppTooOldResponse(retryRes.clone()));
        }
        return retryRes;
      }
      if (refreshed.status === 'app_too_old') {
        onAppTooOld(refreshed);
        return firstRes;
      }
      if (refreshed.status === 'terminal_rejected') {
        onTerminalAuthRejection(buildWipeEvent(baseUrl, engineAuthSession, refreshed.reason));
      }
      return firstRes;
    } finally {
      if (!retried && retryTemplate.body && !retryTemplate.bodyUsed) {
        void retryTemplate.body.cancel().catch(() => undefined);
      }
    }
  };
}

/**
 * Builds the `LiveSessionArbiterHandle` registered on `SqliteWriterArbiter`
 * while a foreground signed-in session is open in memory:
 * - Foreground deferral gently kicks `MobileSyncEngine` only if idle/disconnected.
 * - Backgrounded reuse runs unified periodic refresh (`delta_catch_up`,
 *   `pending_flush`, `mail_send`, `read_prefetch`) or `push_new_mail` warming
 *   directly against the open `MobileStorage` + foreground `QueryClient`,
 *   refreshes `PendingChangesEngine` snapshots on queue mutation, and enforces
 *   the 3-second auth-refresh lock timeout + `BackgroundReplayGate`.
 */
export function createLiveSessionArbiterHandle(
  options: CreateLiveSessionArbiterHandleOptions,
): LiveSessionArbiterHandle {
  const {
    scope,
    storage,
    stores,
    mailStagingStore,
    notesStagingStore,
    queueEngine,
    syncEngine,
    syncInvalidationRegistry,
    backgroundGate,
    queryClient,
    authStore,
    engineAuthSession,
    reachability,
    httpScheduler,
    healthProbe,
    ports,
    protocolRevision,
    onDiskFull,
    getCapabilities,
    getWaitingMailReminder,
    getLocalReminders,
    handleTerminalRejection,
    isDisposed,
    teardownSignal,
  } = options;
  const { transport, platform, native } = ports;
  const { clock } = platform;
  const baseUrl = normalizeInstanceUrl(scope.instanceUrl);

  const nudgeIdleSyncEngine = (): void => {
    if (isDisposed()) {
      return;
    }
    const sseState = syncEngine.getSnapshot().sseState;
    if (sseState !== 'connected' && sseState !== 'catching_up' && sseState !== 'connecting') {
      syncEngine.triggerSyncNow();
    }
  };

  const runLiveDeltaCatchUp = (
    signal: AbortSignal,
    refreshSession: BackgroundAuthSession['refreshSession'],
  ) =>
    runDeltaCatchUp({
      instanceUrl: scope.instanceUrl,
      cacheStore: storage.cache,
      stores,
      queryClient,
      authSession: {
        ...engineAuthSession,
        refreshSession,
      },
      fetchImpl: transport.fetchImpl,
      scheduler: httpScheduler,
      protocolRevision,
      signal,
      clock,
      nowIso: () => clock.nowIso(),
      reachability,
      invalidationRegistry: syncInvalidationRegistry,
      onTimeoutProbe: () => healthProbe.probe(),
      onRebuildCache: () => storage.rebuildCache(),
      onAppTooOld: (details) => {
        authStore.markAppTooOld(details);
      },
      onTerminalAuthRejection: handleTerminalRejection,
    });

  return {
    onDeferToForeground: nudgeIdleSyncEngine,

    runWake: async (wakeCtx: LiveSessionWakeContext): Promise<BackgroundWakeResult> => {
      if (isDisposed() || teardownSignal.aborted || wakeCtx.signal.aborted) {
        return { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' };
      }

      const linkedController = new AbortController();
      const onWakeAbort = () => linkedController.abort();
      const onTeardownAbort = () => linkedController.abort();
      wakeCtx.signal.addEventListener('abort', onWakeAbort, { once: true });
      teardownSignal.addEventListener('abort', onTeardownAbort, { once: true });

      const isForegroundNow = (): boolean => wakeCtx.isForeground();
      const wakeApiFetch = createLiveWakeAuthAwareFetch({
        baseUrl,
        engineAuthSession,
        fetchImpl: transport.fetchImpl,
        protocolRevision,
        signal: linkedController.signal,
        onAppTooOld: (details) => {
          authStore.markAppTooOld(details);
        },
        onTerminalAuthRejection: handleTerminalRejection,
      });
      const wakeApiClient = createOutpostClient({
        baseUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: () => engineAuthSession.getAccessToken(),
        },
        fetch: wakeApiFetch,
      });

      backgroundGate.begin();
      authStore.setDefaultLockTimeout?.(() =>
        backgroundGate.isActive() ? BACKGROUND_REFRESH_LOCK_TIMEOUT_MS : undefined,
      );

      try {
        if (wakeCtx.passKind === 'push_new_mail') {
          const pushWake = wakeCtx.request.pushWake;
          if (!pushWake) {
            return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'skipped' };
          }

          const wakeOutcome = await runPushNewMailBackgroundWake({
            wake: pushWake,
            authSession: engineAuthSession,
            isForeground: isForegroundNow,
            onDeferToForeground: nudgeIdleSyncEngine,
            readConditions: () => readRuntimeBackgroundConditions(platform),
            signal: linkedController.signal,
            onAppTooOld: (details) => {
              authStore.markAppTooOld(details);
            },
            onTerminalAuthRejection: (reason) => {
              handleTerminalRejection(buildWipeEvent(baseUrl, engineAuthSession, reason));
            },
            runWake: async (stepCtx) => {
              if (isDisposed() || stepCtx.signal.aborted) {
                return 'failed';
              }
              if (stepCtx.isForeground()) {
                return 'success';
              }
              const diskFullGuard = createDiskFullGuard({ onDiskFull });
              if (!transport.runVisiblePushWarmPrefetch) {
                const deltaRes = await runLiveDeltaCatchUp(
                  stepCtx.signal,
                  stepCtx.authSession.refreshSession,
                );
                return deltaRes.status === 'error' ? 'failed' : 'success';
              }
              const prefs = await readPreferencesFromCache(storage.cache);
              const outcome = await transport.runVisiblePushWarmPrefetch({
                eventType: stepCtx.wake.eventType,
                reference: stepCtx.wake.reference,
                apiClient: wakeApiClient,
                cacheStore: storage.cache,
                stores,
                queryClient,
                instanceUrl: scope.instanceUrl,
                getAccessToken: () => engineAuthSession.getAccessToken(),
                fetchImpl: wakeApiFetch,
                protocolRevision,
                capabilities: getCapabilities(),
                timezone: prefs.calendar_timezone,
                isGrouped: prefs.mail_conversation_grouping,
                signal: stepCtx.signal,
                now: () => clock.now(),
                diskFullGuard,
                isForeground: stepCtx.isForeground,
                onAppTooOld: (details) => {
                  authStore.markAppTooOld(details);
                },
                runDeltaCatchUp: () =>
                  runLiveDeltaCatchUp(stepCtx.signal, stepCtx.authSession.refreshSession),
              });
              if (
                outcome.status === 'completed' ||
                outcome.status === 'deferred_foreground' ||
                outcome.status === 'not_found' ||
                outcome.status === 'terminal_rejected' ||
                outcome.status === 'signed_out' ||
                outcome.status === 'app_too_old' ||
                outcome.status === 'disk_full'
              ) {
                return 'success';
              }
              return 'failed';
            },
          });

          return mapPushWakeToWakeResult(wakeOutcome);
        }

        const refreshResult = await runUnifiedBackgroundRefresh({
          trigger: wakeCtx.request.trigger,
          isForeground: isForegroundNow,
          onDeferToForeground: nudgeIdleSyncEngine,
          readConditions: () => readRuntimeBackgroundConditions(platform),
          signal: linkedController.signal,
          mailSendOptions: {
            instanceUrl: scope.instanceUrl,
            durableStore: storage.durable,
            stagingStore: mailStagingStore,
            authSession: engineAuthSession,
            getCapabilities,
            fetchImpl: transport.fetchImpl,
            clock,
            protocolRevision,
            reminderController: getWaitingMailReminder(),
            notificationsAdapter: native.notificationsAdapter,
            onAppTooOld: (details) => {
              authStore.markAppTooOld(details);
            },
            onTerminalAuthRejection: handleTerminalRejection,
            onQueueMutated: async () => {
              if (!isDisposed()) {
                await queueEngine.refreshSnapshot().catch(() => undefined);
              }
            },
          },
          extraSteps: {
            delta_catch_up: async (stepCtx) => {
              const result = await runLiveDeltaCatchUp(
                stepCtx.signal,
                stepCtx.authSession.refreshSession,
              );
              if (result.status === 'error') {
                throw new Error('Background catch-up failed');
              }
            },
            pending_flush: async (stepCtx) => {
              const flushing = backgroundGate.track(queueEngine.flush());
              await new Promise<void>((resolve, reject) => {
                if (stepCtx.signal.aborted) {
                  resolve();
                  return;
                }
                const onAbort = () => resolve();
                stepCtx.signal.addEventListener('abort', onAbort, { once: true });
                flushing.then(
                  () => {
                    stepCtx.signal.removeEventListener('abort', onAbort);
                    resolve();
                  },
                  (error: unknown) => {
                    stepCtx.signal.removeEventListener('abort', onAbort);
                    reject(error instanceof Error ? error : new Error(String(error)));
                  },
                );
              });
            },
            read_prefetch: async (stepCtx) => {
              if (isDisposed() || stepCtx.signal.aborted) {
                return;
              }
              const diskFullGuard = createDiskFullGuard({ onDiskFull });
              const capabilities = getCapabilities();
              const bindings = transport.createBackgroundReadPrefetchSteps
                ? await transport.createBackgroundReadPrefetchSteps({
                    instanceUrl: scope.instanceUrl,
                    apiClient: wakeApiClient,
                    cacheStore: storage.cache,
                    stores,
                    queryClient,
                    queueEngine,
                    notesStagingStore,
                    capabilities,
                    getAccessToken: () => engineAuthSession.getAccessToken(),
                    fetchImpl: wakeApiFetch,
                    protocolRevision,
                    budget: stepCtx.budget,
                    diskFullGuard,
                  })
                : {};

              const scratchpadMod = transport.loadScratchpadSession
                ? await Promise.resolve(transport.loadScratchpadSession()).catch(() => null)
                : null;
              const refreshScratchpad = scratchpadMod
                ? async () => {
                    await scratchpadMod
                      .getSharedScratchpadSession({
                        engine: queueEngine,
                        stagingStore: notesStagingStore,
                        transport: scratchpadMod.createApiScratchpadTransport(wakeApiClient),
                        cache: stores.notes.createScratchpadOfflineCache(),
                      })
                      .refresh({ throwOnError: true });
                  }
                : undefined;

              const result = await runBackgroundReadPrefetch({
                queryClient,
                signal: stepCtx.signal,
                now: () => clock.now(),
                budget: stepCtx.budget,
                diskFullGuard,
                prefetchCalendar: bindings.prefetchCalendar,
                prefetchContacts: bindings.prefetchContacts,
                prefetchTasks: bindings.prefetchTasks,
                prefetchDrive: bindings.prefetchDrive,
                prefetchNotes: bindings.prefetchNotes,
                prefetchMail: bindings.prefetchMail,
                fetcherFor: bindings.fetcherFor,
                refreshScratchpad,
                waitForNotesText: async () => {
                  await waitForNotesIdleOrAbort(stores.notes, stepCtx.signal);
                },
              });

              await getLocalReminders()
                ?.refresh({ signal: stepCtx.signal, reason: 'background_refresh' })
                .catch(() => undefined);

              if (result.stoppedOnDiskFull) {
                return;
              }
              if (result.failedKeys.length > 0 && !stepCtx.signal.aborted) {
                throw new Error(
                  `Background prefetch could not refresh ${result.failedKeys.length} item(s).`,
                );
              }
            },
          },
        });

        return mapBackgroundRefreshToWakeResult(refreshResult);
      } finally {
        backgroundGate.end();
        authStore.setDefaultLockTimeout?.(null);
        wakeCtx.signal.removeEventListener('abort', onWakeAbort);
        teardownSignal.removeEventListener('abort', onTeardownAbort);
      }
    },
  };
}
