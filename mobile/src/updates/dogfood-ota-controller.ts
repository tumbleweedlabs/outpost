import * as Updates from 'expo-updates';

import {
  createNativeOutpostBuildProvenanceBridge,
  type BuildChannel,
  type OutpostBuildProvenanceBridge,
} from '../../modules/outpost-build-provenance/src';
import type { ForegroundAppState, ForegroundLifecycleSource } from '../core/contracts';

export const DEFAULT_DOGFOOD_OTA_RESUME_COOLDOWN_MS = 5 * 60 * 1000;

export type DogfoodOtaStatus = 'idle' | 'checking' | 'downloading' | 'ready' | 'error';

export type DogfoodOtaCheckOutcome =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'disposed' }
  | { readonly kind: 'throttled'; readonly nextAllowedAtMs: number }
  | { readonly kind: 'up_to_date' }
  | {
      readonly kind: 'ready';
      readonly updateId: string | null;
      readonly liveGitSha: string | null;
      readonly isRollback: boolean;
    }
  | {
      readonly kind: 'error';
      readonly message: string;
      readonly stage: 'check' | 'download';
    };

export interface DogfoodOtaSnapshot {
  readonly enabled: boolean;
  readonly status: DogfoodOtaStatus;
  readonly activeUpdateId: string | null;
  readonly isEmbeddedLaunch: boolean;
  readonly runtimeVersion: string | null;
  readonly nativeGitSha: string | null;
  readonly buildChannel: BuildChannel | null;
  readonly liveGitSha: string | null;
  readonly pendingUpdateId: string | null;
  readonly pendingGitSha: string | null;
  readonly isRollbackPending: boolean;
  readonly isDismissed: boolean;
  readonly lastCheckedAtMs: number | null;
  readonly lastError: string | null;
  readonly isEmergencyLaunch: boolean;
  readonly emergencyLaunchReason: string | null;
}

export interface DogfoodOtaUpdatesAdapter {
  readonly isEnabled: boolean;
  readonly updateId: string | null;
  readonly runtimeVersion: string | null;
  readonly isEmbeddedLaunch: boolean;
  readonly isEmergencyLaunch: boolean;
  readonly emergencyLaunchReason: string | null;
  readonly manifest: Record<string, unknown> | null | undefined;
  checkForUpdateAsync(): Promise<Updates.UpdateCheckResult>;
  fetchUpdateAsync(): Promise<Updates.UpdateFetchResult>;
  reloadAsync(): Promise<void>;
}

export interface CheckForUpdateOptions {
  /**
   * When `true` (default for explicit calls such as Settings "Check for update"),
   * bypasses the foreground-resume cooldown. Automatic foreground-resume checks
   * pass `force: false`.
   */
  readonly force?: boolean;
}

export interface DogfoodOtaController {
  getSnapshot(): DogfoodOtaSnapshot;
  subscribe(listener: () => void): () => void;
  start(): void;
  dispose(): void;
  checkForUpdate(options?: CheckForUpdateOptions): Promise<DogfoodOtaCheckOutcome>;
  dismissPendingUpdate(): void;
  /**
   * Triggers `Updates.reloadAsync()` for a downloaded pending update.
   *
   * Low-level primitive: UI callers (#1565 update banner, #1566 User Settings)
   * MUST go through the shared guarded reload helper (editor dirty-draft check
   * plus post-flush AppLock/AuthGate verification) rather than calling this directly.
   */
  reloadToApplyUpdate(): Promise<boolean>;
}

export interface DogfoodOtaControllerOptions {
  /** Override `__DEV__` detection (defaults to global `__DEV__`). */
  readonly isDev?: boolean;
  /**
   * Override compile-time dogfood OTA enablement check. Still requires
   * `!isDev`, `nativeBuildChannel === 'dogfood'`, and `updates.isEnabled === true`
   * to become active.
   */
  readonly compileTimeEnabled?: boolean;
  /** Injectable `expo-updates` adapter (defaults to real `expo-updates`). */
  readonly updates?: DogfoodOtaUpdatesAdapter;
  /** Injectable immutable native build provenance bridge. */
  readonly provenanceBridge?: OutpostBuildProvenanceBridge;
  /** Injectable foreground/background lifecycle event source. */
  readonly foregroundLifecycle?: ForegroundLifecycleSource | null;
  /** Minimum interval (ms) between automatic foreground-resume checks (default 5 min). */
  readonly resumeCheckCooldownMs?: number;
  /** Injectable monotonic/wall clock returning ms (defaults to `Date.now`). */
  readonly now?: () => number;
}

export function createExpoUpdatesAdapter(): DogfoodOtaUpdatesAdapter {
  return {
    get isEnabled() {
      return Boolean(Updates.isEnabled);
    },
    get updateId() {
      return typeof Updates.updateId === 'string' && Updates.updateId.trim().length > 0
        ? Updates.updateId.trim().toLowerCase()
        : null;
    },
    get runtimeVersion() {
      return typeof Updates.runtimeVersion === 'string' && Updates.runtimeVersion.trim().length > 0
        ? Updates.runtimeVersion.trim()
        : null;
    },
    get isEmbeddedLaunch() {
      return Boolean(Updates.isEmbeddedLaunch);
    },
    get isEmergencyLaunch() {
      return Boolean(Updates.isEmergencyLaunch);
    },
    get emergencyLaunchReason() {
      return typeof Updates.emergencyLaunchReason === 'string' &&
        Updates.emergencyLaunchReason.trim().length > 0
        ? Updates.emergencyLaunchReason.trim()
        : null;
    },
    get manifest() {
      return Updates.manifest as Record<string, unknown> | null | undefined;
    },
    checkForUpdateAsync: () => Updates.checkForUpdateAsync(),
    fetchUpdateAsync: () => Updates.fetchUpdateAsync(),
    reloadAsync: () => Updates.reloadAsync(),
  };
}

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function normalizeNonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeGitSha(value: unknown): string | null {
  const trimmed = normalizeNonEmpty(value);
  return trimmed && GIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function normalizeUpdateId(value: unknown): string | null {
  const trimmed = normalizeNonEmpty(value);
  return trimmed ? trimmed.toLowerCase() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Extracts a validated git commit SHA from an Expo Updates Protocol v1 manifest.
 * Checks canonical `extra.expoClient.extra.outpostBuild.gitSha` first, then
 * `extra.outpostBuild.gitSha`, then direct `extra.gitSha`.
 */
export function extractGitShaFromManifest(manifest: unknown): string | null {
  const root = asRecord(manifest);
  if (!root) {
    return null;
  }
  const extra = asRecord(root.extra);
  if (!extra) {
    return null;
  }
  const expoClient = asRecord(extra.expoClient);
  const expoClientExtra = asRecord(expoClient?.extra);
  const expoClientBuild = asRecord(expoClientExtra?.outpostBuild);
  const canonicalSha = normalizeGitSha(expoClientBuild?.gitSha);
  if (canonicalSha) {
    return canonicalSha;
  }

  const directBuild = asRecord(extra.outpostBuild);
  const directBuildSha = normalizeGitSha(directBuild?.gitSha);
  if (directBuildSha) {
    return directBuildSha;
  }

  return normalizeGitSha(extra.gitSha);
}

export function extractUpdateIdFromManifest(manifest: unknown): string | null {
  const root = asRecord(manifest);
  if (!root) {
    return null;
  }
  return normalizeUpdateId(root.id);
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim();
  }
  return 'Update check failed';
}

function resolveEnabled(options: {
  readonly isDev: boolean;
  readonly compileTimeEnabled: boolean | undefined;
  readonly nativeBuildChannel: BuildChannel | null;
  readonly updatesEnabled: boolean;
}): boolean {
  if (options.isDev) {
    return false;
  }
  if (options.compileTimeEnabled === false) {
    return false;
  }
  if (options.nativeBuildChannel !== 'dogfood') {
    return false;
  }
  return options.updatesEnabled;
}

export function createDogfoodOtaController(
  options: DogfoodOtaControllerOptions = {},
): DogfoodOtaController {
  const isDev =
    options.isDev !== undefined ? options.isDev : typeof __DEV__ === 'boolean' ? __DEV__ : false;
  const provenanceBridge = options.provenanceBridge ?? createNativeOutpostBuildProvenanceBridge();
  const nativeProvenance = provenanceBridge.getNativeBuildProvenance();

  const shouldInspectUpdates =
    !isDev && options.compileTimeEnabled !== false && nativeProvenance.buildChannel === 'dogfood';
  const updates = shouldInspectUpdates ? (options.updates ?? createExpoUpdatesAdapter()) : null;
  const enabled = resolveEnabled({
    isDev,
    compileTimeEnabled: options.compileTimeEnabled,
    nativeBuildChannel: nativeProvenance.buildChannel,
    updatesEnabled: updates ? Boolean(updates.isEnabled) : false,
  });

  const isEmbeddedLaunch = enabled && updates ? Boolean(updates.isEmbeddedLaunch) : true;
  const activeUpdateId =
    enabled && updates && !isEmbeddedLaunch
      ? (normalizeUpdateId(updates.updateId) ?? extractUpdateIdFromManifest(updates.manifest))
      : null;
  const liveGitSha =
    enabled && updates && !isEmbeddedLaunch ? extractGitShaFromManifest(updates.manifest) : null;
  const runtimeVersion = enabled && updates ? normalizeNonEmpty(updates.runtimeVersion) : null;
  const isEmergencyLaunch = enabled && updates ? Boolean(updates.isEmergencyLaunch) : false;
  const emergencyLaunchReason =
    enabled && updates ? normalizeNonEmpty(updates.emergencyLaunchReason) : null;

  const cooldownMs =
    typeof options.resumeCheckCooldownMs === 'number' &&
    Number.isFinite(options.resumeCheckCooldownMs) &&
    options.resumeCheckCooldownMs >= 0
      ? options.resumeCheckCooldownMs
      : DEFAULT_DOGFOOD_OTA_RESUME_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const foregroundLifecycle = options.foregroundLifecycle ?? null;

  let snapshot: DogfoodOtaSnapshot = {
    enabled,
    status: 'idle',
    activeUpdateId,
    isEmbeddedLaunch,
    runtimeVersion,
    nativeGitSha: nativeProvenance.nativeGitSha,
    buildChannel: nativeProvenance.buildChannel,
    liveGitSha,
    pendingUpdateId: null,
    pendingGitSha: null,
    isRollbackPending: false,
    isDismissed: false,
    lastCheckedAtMs: null,
    lastError: null,
    isEmergencyLaunch,
    emergencyLaunchReason,
  };

  const listeners = new Set<() => void>();
  let started = false;
  let disposed = false;
  let unsubscribeForeground: (() => void) | null = null;
  let lastAppState: ForegroundAppState | null = null;
  let inFlightCheck: Promise<DogfoodOtaCheckOutcome> | null = null;
  let isReloading = false;
  let hasPendingUpdate = false;
  let dismissedPendingKey: string | null = null;

  function pendingDismissKey(updateId: string | null, isRollback: boolean): string {
    return isRollback ? 'rollback' : (updateId ?? 'pending');
  }

  function emitSnapshot(patch: Partial<DogfoodOtaSnapshot>): void {
    if (disposed) {
      return;
    }
    const next: DogfoodOtaSnapshot = { ...snapshot, ...patch };
    let changed = false;
    for (const key of Object.keys(patch) as (keyof DogfoodOtaSnapshot)[]) {
      if (!Object.is(snapshot[key], next[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) {
      return;
    }
    snapshot = next;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  async function runCheck(force: boolean): Promise<DogfoodOtaCheckOutcome> {
    if (disposed) {
      return { kind: 'disposed' };
    }
    if (!enabled || !updates) {
      return { kind: 'disabled' };
    }
    if (inFlightCheck) {
      return inFlightCheck;
    }
    const currentMs = now();
    if (!force && snapshot.lastCheckedAtMs !== null && cooldownMs > 0) {
      const elapsedMs = currentMs - snapshot.lastCheckedAtMs;
      if (elapsedMs >= 0 && elapsedMs < cooldownMs) {
        return {
          kind: 'throttled',
          nextAllowedAtMs: snapshot.lastCheckedAtMs + cooldownMs,
        };
      }
    }

    let resolveOuter!: (outcome: DogfoodOtaCheckOutcome) => void;
    const promise = new Promise<DogfoodOtaCheckOutcome>((resolve) => {
      resolveOuter = resolve;
    });
    // Assign inFlightCheck BEFORE emitting the 'checking' snapshot so any
    // synchronous subscriber re-entry coalesces onto this exact promise.
    inFlightCheck = promise;

    void (async (): Promise<DogfoodOtaCheckOutcome> => {
      if (!hasPendingUpdate) {
        emitSnapshot({ status: 'checking', lastError: null });
      } else {
        emitSnapshot({ lastError: null });
      }

      let checkResult: Updates.UpdateCheckResult;
      try {
        checkResult = await updates.checkForUpdateAsync();
      } catch (error) {
        if (disposed) {
          return { kind: 'disposed' };
        }
        const message = normalizeErrorMessage(error);
        const checkedAtMs = now();
        emitSnapshot({
          status: hasPendingUpdate ? 'ready' : 'error',
          lastCheckedAtMs: checkedAtMs,
          lastError: message,
        });
        return { kind: 'error', stage: 'check', message };
      }

      if (disposed) {
        return { kind: 'disposed' };
      }

      const wantsRollback = Boolean(checkResult.isRollBackToEmbedded);
      const wantsDownload = Boolean(checkResult.isAvailable) || wantsRollback;

      if (!wantsDownload) {
        const checkedAtMs = now();
        emitSnapshot({
          status: hasPendingUpdate ? 'ready' : 'idle',
          lastCheckedAtMs: checkedAtMs,
        });
        return hasPendingUpdate
          ? {
              kind: 'ready',
              updateId: snapshot.pendingUpdateId,
              liveGitSha: snapshot.pendingGitSha,
              isRollback: snapshot.isRollbackPending,
            }
          : { kind: 'up_to_date' };
      }

      const candidateUpdateId = wantsRollback
        ? null
        : extractUpdateIdFromManifest(checkResult.manifest);
      const alreadyDownloadedSameUpdate =
        hasPendingUpdate &&
        ((wantsRollback && snapshot.isRollbackPending) ||
          (!wantsRollback &&
            !snapshot.isRollbackPending &&
            candidateUpdateId !== null &&
            candidateUpdateId === snapshot.pendingUpdateId));

      if (alreadyDownloadedSameUpdate) {
        const checkedAtMs = now();
        emitSnapshot({
          status: 'ready',
          lastCheckedAtMs: checkedAtMs,
        });
        return {
          kind: 'ready',
          updateId: snapshot.pendingUpdateId,
          liveGitSha: snapshot.pendingGitSha,
          isRollback: snapshot.isRollbackPending,
        };
      }

      emitSnapshot({ status: 'downloading', lastError: null });
      let fetchResult: Updates.UpdateFetchResult;
      try {
        fetchResult = await updates.fetchUpdateAsync();
      } catch (error) {
        if (disposed) {
          return { kind: 'disposed' };
        }
        const message = normalizeErrorMessage(error);
        const checkedAtMs = now();
        emitSnapshot({
          status: hasPendingUpdate ? 'ready' : 'error',
          lastCheckedAtMs: checkedAtMs,
          lastError: message,
        });
        return { kind: 'error', stage: 'download', message };
      }

      if (disposed) {
        return { kind: 'disposed' };
      }

      const checkedAtMs = now();
      const fetchedRollback = Boolean(fetchResult.isRollBackToEmbedded);
      if (fetchResult.isNew || fetchedRollback) {
        const nextPendingUpdateId = fetchedRollback
          ? null
          : (extractUpdateIdFromManifest(fetchResult.manifest) ?? candidateUpdateId);
        const nextPendingGitSha = fetchedRollback
          ? null
          : (extractGitShaFromManifest(fetchResult.manifest) ??
              extractGitShaFromManifest(checkResult.manifest));
        const nextDismissKey = pendingDismissKey(nextPendingUpdateId, fetchedRollback);
        const stillDismissed = dismissedPendingKey === nextDismissKey;
        hasPendingUpdate = true;
        emitSnapshot({
          status: 'ready',
          pendingUpdateId: nextPendingUpdateId,
          pendingGitSha: nextPendingGitSha,
          isRollbackPending: fetchedRollback,
          isDismissed: stillDismissed,
          lastCheckedAtMs: checkedAtMs,
          lastError: null,
        });
        return {
          kind: 'ready',
          updateId: nextPendingUpdateId,
          liveGitSha: nextPendingGitSha,
          isRollback: fetchedRollback,
        };
      }

      emitSnapshot({
        status: hasPendingUpdate ? 'ready' : 'idle',
        lastCheckedAtMs: checkedAtMs,
      });
      return hasPendingUpdate
        ? {
            kind: 'ready',
            updateId: snapshot.pendingUpdateId,
            liveGitSha: snapshot.pendingGitSha,
            isRollback: snapshot.isRollbackPending,
          }
        : { kind: 'up_to_date' };
    })()
      .finally(() => {
        if (inFlightCheck === promise) {
          inFlightCheck = null;
        }
      })
      .then(resolveOuter);

    return promise;
  }

  function dismissPendingUpdate(): void {
    if (disposed || !hasPendingUpdate) {
      return;
    }
    dismissedPendingKey = pendingDismissKey(
      snapshot.pendingUpdateId,
      snapshot.isRollbackPending,
    );
    emitSnapshot({ isDismissed: true });
  }

  async function reloadToApplyUpdate(): Promise<boolean> {
    if (disposed || !enabled || !updates || !hasPendingUpdate || isReloading) {
      return false;
    }
    isReloading = true;
    try {
      emitSnapshot({ lastError: null });
      await updates.reloadAsync();
      // Keep `isReloading` latched on resolution: per expo-updates docs,
      // `reloadAsync()` resolves immediately before the native JS runtime
      // relaunches on the main thread, so a second tap must not double-reload.
      return true;
    } catch (error) {
      isReloading = false;
      if (!disposed) {
        emitSnapshot({
          status: 'ready',
          lastError: normalizeErrorMessage(error),
        });
      }
      return false;
    }
  }

  function start(): void {
    if (disposed || started || !enabled || !updates) {
      return;
    }
    started = true;
    if (foregroundLifecycle) {
      lastAppState = foregroundLifecycle.getState();
      unsubscribeForeground = foregroundLifecycle.subscribe((nextState) => {
        const prevState = lastAppState;
        lastAppState = nextState;
        if (prevState !== 'foreground' && nextState === 'foreground') {
          void runCheck(false);
        }
      });
      if (lastAppState === 'foreground') {
        void runCheck(false);
      }
    } else {
      lastAppState = 'foreground';
      void runCheck(false);
    }
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    if (unsubscribeForeground) {
      unsubscribeForeground();
      unsubscribeForeground = null;
    }
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      if (disposed) {
        return () => undefined;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    dispose,
    checkForUpdate: (checkOptions) => runCheck(checkOptions?.force ?? true),
    dismissPendingUpdate,
    reloadToApplyUpdate,
  };
}
