import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import React, { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';

import type { OutpostAuthStore } from '../auth/store';
import type { PreFirstPaintAppearanceStore } from '../auth/wipe';
import type { FilesProviderController } from '../files-provider/controller';
import type { DurableIntakeStore } from '../imports/intake-storage';
import type { PendingChangesEngine } from '../queue/engine';
import type { PendingChangesRegistry } from '../queue/types';
import type { AppLockController } from '../security/app-lock';
import type { DriveFolderSnapshotPublisher } from '../share-handoff/drive-folder-snapshot';
import type { AutomaticFileCache } from '../storage/automatic-file-cache';
import type { DurableDriveStagingStore } from '../storage/durable-drive-staging';
import type { DurableNotesStagingStore } from '../storage/durable-notes-staging';
import type { DurableMailStagingStore } from '../storage/durable-staging';
import type { DurableWave2StagingStore } from '../storage/durable-wave2-staging';
import type { MobileStorage } from '../storage/storage';
import type { MobileSyncEngine } from '../sync/engine';
import type { DogfoodOtaController } from '../updates/dogfood-ota-controller';
import type { AuthSessionState, ForegroundAppState, InstanceReachabilityState } from './contracts';
import type { MobileAppStores, WorkspaceScope } from './runtime/app-stores';
import {
  createMobileQueryClient,
  projectActiveWorkspace,
  projectSignedInSession,
} from './runtime/helpers';
import type { RuntimeDriveTransferManager, UiShellPort } from './runtime/ports';
import type {
  ActiveWorkspace,
  BackgroundWakeRequest,
  BackgroundWakeResult,
  MobileWorkspaceRuntime,
  PartialWorkspaceScope,
  SignedInSession,
  StartupStorageError,
  WorkspacePhase,
  WorkspaceRuntimeSnapshot,
} from './runtime/types';

export type {
  ActiveWorkspace,
  BackgroundWakeOutcome,
  BackgroundWakeRequest,
  BackgroundWakeResult,
  CreateMobileWorkspaceRuntimeOptions,
  MobileAppStores,
  MobileUserProfile,
  MobileWorkspaceRuntime,
  PartialWorkspaceScope,
  SignedInSession,
  StartupStorageError,
  StartupStorageErrorStage,
  WorkspacePhase,
  WorkspaceRuntimeSnapshot,
  WorkspaceScope,
} from './runtime/types';

const DEFAULT_REACHABILITY: InstanceReachabilityState = Object.freeze({
  status: 'unknown',
  lastReachableAt: null,
  reason: null,
});

const DEFAULT_STATIC_SCOPE: WorkspaceScope = Object.freeze({
  instanceUrl: 'https://outpost.local',
  familyId: 'static-family',
  userId: 'static-user',
});

const EMPTY_STARTUP_STORAGE_ERRORS: readonly StartupStorageError[] = Object.freeze([]);

const WorkspaceRuntimeContext = createContext<MobileWorkspaceRuntime | null>(null);

export interface WorkspaceRuntimeProviderProps {
  readonly runtime: MobileWorkspaceRuntime;
  readonly children: React.ReactNode;
}

export function WorkspaceRuntimeProvider({ runtime, children }: WorkspaceRuntimeProviderProps) {
  return (
    <WorkspaceRuntimeContext.Provider value={runtime}>{children}</WorkspaceRuntimeContext.Provider>
  );
}

export function useOptionalWorkspaceRuntime(): MobileWorkspaceRuntime | null {
  return useContext(WorkspaceRuntimeContext);
}

export function useWorkspaceRuntime(): MobileWorkspaceRuntime {
  const runtime = useOptionalWorkspaceRuntime();
  if (!runtime) {
    throw new Error('useWorkspaceRuntime must be used within WorkspaceRuntimeProvider');
  }
  return runtime;
}

const NOOP_SUBSCRIBE =
  (_listener: () => void): (() => void) =>
  () =>
    undefined;

const selectSignedInSession = (snapshot: WorkspaceRuntimeSnapshot): SignedInSession | null =>
  snapshot.signedInSession;

const selectActiveWorkspace = (snapshot: WorkspaceRuntimeSnapshot): ActiveWorkspace | null =>
  snapshot.activeWorkspace;

const selectMobileAppStores = (snapshot: WorkspaceRuntimeSnapshot): MobileAppStores | null =>
  snapshot.phase.kind === 'ready' ? (snapshot.phase.workspace.stores ?? null) : null;

function arePartialScopesEqual(a: PartialWorkspaceScope, b: PartialWorkspaceScope): boolean {
  return (
    a === b ||
    (a.instanceUrl === b.instanceUrl && a.familyId === b.familyId && a.userId === b.userId)
  );
}

function areSignedInSessionsEqual(a: SignedInSession | null, b: SignedInSession | null): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    arePartialScopesEqual(a.scope, b.scope) &&
    a.apiClient === b.apiClient &&
    a.apiFetch === b.apiFetch &&
    a.refreshAccessTokenOn401 === b.refreshAccessTokenOn401 &&
    a.userProfile === b.userProfile &&
    a.queueRegistry === b.queueRegistry &&
    a.intakeStore === b.intakeStore &&
    a.driveFolderSnapshotPublisher === b.driveFolderSnapshotPublisher
  );
}

function areActiveWorkspacesEqual(a: ActiveWorkspace | null, b: ActiveWorkspace | null): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    arePartialScopesEqual(a.scope, b.scope) &&
    a.storage === b.storage &&
    a.automaticFileCache === b.automaticFileCache &&
    a.driveTransferManager === b.driveTransferManager &&
    a.mailStagingStore === b.mailStagingStore &&
    a.wave2StagingStore === b.wave2StagingStore &&
    a.notesStagingStore === b.notesStagingStore &&
    a.driveStagingStore === b.driveStagingStore &&
    a.syncEngine === b.syncEngine &&
    a.queueEngine === b.queueEngine &&
    a.stores === b.stores &&
    a.waitingMailReminder === b.waitingMailReminder &&
    a.pushManager === b.pushManager &&
    a.localReminders === b.localReminders
  );
}

interface SelectorCache<T> {
  hasValue: boolean;
  runtime: MobileWorkspaceRuntime | null;
  snapshot: WorkspaceRuntimeSnapshot | null;
  selector: ((snapshot: WorkspaceRuntimeSnapshot) => T) | null;
  value: T | null;
}

function useSelectorWithRuntime<T>(
  runtime: MobileWorkspaceRuntime | null,
  selector: (snapshot: WorkspaceRuntimeSnapshot) => T,
  isEqual: (a: T, b: T) => boolean,
): T | null {
  const cacheRef = useRef<SelectorCache<T>>({
    hasValue: false,
    runtime: null,
    snapshot: null,
    selector: null,
    value: null,
  });

  const subscribe = useCallback(
    (listener: () => void) => (runtime ? runtime.subscribe(listener) : NOOP_SUBSCRIBE(listener)),
    [runtime],
  );

  const getSelection = useCallback((): T | null => {
    const cache = cacheRef.current;
    if (!runtime) {
      cache.hasValue = false;
      cache.runtime = null;
      cache.snapshot = null;
      cache.selector = null;
      cache.value = null;
      return null;
    }

    const nextSnapshot = runtime.getSnapshot();
    if (
      cache.hasValue &&
      cache.runtime === runtime &&
      Object.is(cache.snapshot, nextSnapshot) &&
      cache.selector === selector
    ) {
      return cache.value;
    }

    const nextValue = selector(nextSnapshot);
    if (cache.hasValue && isEqual(cache.value as T, nextValue)) {
      cache.runtime = runtime;
      cache.snapshot = nextSnapshot;
      cache.selector = selector;
      return cache.value;
    }

    cache.hasValue = true;
    cache.runtime = runtime;
    cache.snapshot = nextSnapshot;
    cache.selector = selector;
    cache.value = nextValue;
    return nextValue;
  }, [runtime, selector, isEqual]);

  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

export function useOptionalWorkspaceSelector<T>(
  selector: (snapshot: WorkspaceRuntimeSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T | null {
  const runtime = useOptionalWorkspaceRuntime();
  return useSelectorWithRuntime(runtime, selector, isEqual);
}

export function useWorkspaceSelector<T>(
  selector: (snapshot: WorkspaceRuntimeSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const runtime = useWorkspaceRuntime();
  return useSelectorWithRuntime(runtime, selector, isEqual) as T;
}

export function useOptionalSignedInSession(): SignedInSession | null {
  return useOptionalWorkspaceSelector(selectSignedInSession, areSignedInSessionsEqual);
}

export function useSignedInSession(): SignedInSession {
  const session = useWorkspaceSelector(selectSignedInSession, areSignedInSessionsEqual);
  if (!session) {
    throw new Error('useSignedInSession requires a signed-in Workspace session');
  }
  return session;
}

export function useOptionalActiveWorkspace(): ActiveWorkspace | null {
  return useOptionalWorkspaceSelector(selectActiveWorkspace, areActiveWorkspacesEqual);
}

export function useActiveWorkspace(): ActiveWorkspace {
  const workspace = useWorkspaceSelector(selectActiveWorkspace, areActiveWorkspacesEqual);
  if (!workspace) {
    throw new Error('useActiveWorkspace requires a ready ActiveWorkspace');
  }
  return workspace;
}

export function useOptionalMobileAppStores(): MobileAppStores | null {
  return useOptionalWorkspaceSelector(selectMobileAppStores, Object.is);
}

export function useMobileAppStores(): MobileAppStores {
  const stores = useWorkspaceSelector(selectMobileAppStores, Object.is);
  if (!stores) {
    throw new Error('useMobileAppStores requires a ready ActiveWorkspace');
  }
  return stores;
}

export interface CreateStaticWorkspaceRuntimeOptions {
  readonly phase?: WorkspacePhase;
  readonly splashReleased?: boolean;
  readonly authState?: AuthSessionState;
  readonly authStore?: OutpostAuthStore | null;
  readonly reachability?: InstanceReachabilityState;
  readonly foregroundState?: ForegroundAppState;
  readonly startupStorageErrors?: readonly StartupStorageError[];
  readonly retryingStartupStorage?: boolean;
  readonly appLock?: AppLockController | null;
  readonly dogfoodOta?: DogfoodOtaController | null;
  readonly appearanceCache?: PreFirstPaintAppearanceStore | null;
  readonly filesProvider?: FilesProviderController | null;
  readonly signedInSession?: Partial<SignedInSession> | null;
  readonly activeWorkspace?: Partial<ActiveWorkspace> | null;
  readonly queryClient?: QueryClient;
  readonly signOut?: () => Promise<void>;
  readonly refreshUserProfile?: () => Promise<boolean>;
  readonly retryCredentialUnlock?: () => Promise<void>;
  readonly retryStartupStorage?: () => void;
  readonly attachForeground?: (uiShell: UiShellPort) => () => void;
  readonly runBackgroundWake?: (request: BackgroundWakeRequest) => Promise<BackgroundWakeResult>;
  readonly dispose?: () => Promise<void>;
}

export interface StaticWorkspaceRuntime extends MobileWorkspaceRuntime {
  setPhase(phase: WorkspacePhase): void;
  setSnapshot(
    next:
      | Partial<WorkspaceRuntimeSnapshot>
      | ((prev: WorkspaceRuntimeSnapshot) => WorkspaceRuntimeSnapshot),
  ): void;
}

function buildStaticSignedInSession(
  partial: Partial<SignedInSession>,
  fallbackScope: PartialWorkspaceScope,
): SignedInSession {
  return {
    scope: partial.scope ?? fallbackScope,
    apiClient: partial.apiClient ?? (null as unknown as OutpostApiClient),
    apiFetch: partial.apiFetch ?? globalThis.fetch,
    refreshAccessTokenOn401: partial.refreshAccessTokenOn401 ?? (async () => null),
    userProfile: partial.userProfile ?? null,
    queueRegistry: partial.queueRegistry ?? (null as unknown as PendingChangesRegistry),
    intakeStore: partial.intakeStore ?? (null as unknown as DurableIntakeStore),
    driveFolderSnapshotPublisher:
      partial.driveFolderSnapshotPublisher ?? (null as unknown as DriveFolderSnapshotPublisher),
  };
}

function buildStaticActiveWorkspace(
  partial: Partial<ActiveWorkspace>,
  fallbackScope: WorkspaceScope,
): ActiveWorkspace {
  return {
    scope: partial.scope ?? fallbackScope,
    storage: partial.storage ?? (null as unknown as MobileStorage),
    automaticFileCache: partial.automaticFileCache ?? (null as unknown as AutomaticFileCache),
    driveTransferManager:
      partial.driveTransferManager ?? (null as unknown as RuntimeDriveTransferManager),
    mailStagingStore: partial.mailStagingStore ?? (null as unknown as DurableMailStagingStore),
    wave2StagingStore: partial.wave2StagingStore ?? (null as unknown as DurableWave2StagingStore),
    notesStagingStore: partial.notesStagingStore ?? (null as unknown as DurableNotesStagingStore),
    driveStagingStore: partial.driveStagingStore ?? (null as unknown as DurableDriveStagingStore),
    syncEngine: partial.syncEngine ?? (null as unknown as MobileSyncEngine),
    queueEngine: partial.queueEngine ?? (null as unknown as PendingChangesEngine),
    stores: partial.stores ?? (null as unknown as MobileAppStores),
    waitingMailReminder: partial.waitingMailReminder ?? null,
    pushManager: partial.pushManager ?? null,
    localReminders: partial.localReminders ?? null,
  };
}

function deriveAuthStateFromPhase(phase: WorkspacePhase): AuthSessionState {
  switch (phase.kind) {
    case 'booting':
    case 'locked_credentials':
      return { status: 'loading' };
    case 'signed_out':
      return { status: 'signed_out', reason: phase.reason };
    case 'app_too_old':
      return {
        status: 'app_too_old',
        instanceUrl: phase.instanceUrl,
        ...(phase.minMobileProtocolRevision !== undefined
          ? { minMobileProtocolRevision: phase.minMobileProtocolRevision }
          : {}),
        ...(phase.serverVersion !== undefined ? { serverVersion: phase.serverVersion } : {}),
      };
    case 'signed_in_hydrating':
    case 'storage_error':
    case 'ready':
      return {
        status: 'signed_in',
        instanceUrl: phase.scope.instanceUrl,
        familyId: phase.scope.familyId,
        ...(phase.scope.userId ? { userId: phase.scope.userId } : {}),
        ...(phase.session.userProfile ? { isAdmin: phase.session.userProfile.isAdmin } : {}),
        protocolStatus: 'compatible',
        capabilities: [],
      };
  }
}

export function resolveStaticWorkspacePhase(
  options: CreateStaticWorkspaceRuntimeOptions,
): WorkspacePhase {
  if (options.phase) {
    if (options.activeWorkspace !== undefined) {
      throw new Error(
        'createStaticWorkspaceRuntime: cannot pass `activeWorkspace` alongside an explicit `phase`',
      );
    }
    if (options.signedInSession !== undefined) {
      throw new Error(
        'createStaticWorkspaceRuntime: cannot pass `signedInSession` alongside an explicit `phase`',
      );
    }
    return options.phase;
  }

  const authScope: PartialWorkspaceScope | null =
    options.authState?.status === 'signed_in'
      ? {
          instanceUrl: options.authState.instanceUrl,
          familyId: options.authState.familyId,
          userId: options.authState.userId ?? null,
        }
      : null;

  const partialScope: PartialWorkspaceScope =
    options.activeWorkspace?.scope ??
    options.signedInSession?.scope ??
    authScope ??
    DEFAULT_STATIC_SCOPE;

  const resolvedScope: WorkspaceScope = {
    instanceUrl: partialScope.instanceUrl,
    familyId: partialScope.familyId,
    userId: partialScope.userId ?? DEFAULT_STATIC_SCOPE.userId,
  };

  if (options.activeWorkspace) {
    const workspace = buildStaticActiveWorkspace(options.activeWorkspace, resolvedScope);
    const session = buildStaticSignedInSession(options.signedInSession ?? {}, workspace.scope);
    return {
      kind: 'ready',
      scope: workspace.scope,
      session,
      workspace,
    };
  }

  if (options.signedInSession) {
    const session = buildStaticSignedInSession(options.signedInSession, partialScope);
    return {
      kind: 'signed_in_hydrating',
      scope: session.scope,
      session,
    };
  }

  if (options.authState) {
    switch (options.authState.status) {
      case 'loading':
        return { kind: 'booting' };
      case 'signed_out':
        return { kind: 'signed_out', reason: options.authState.reason };
      case 'app_too_old':
        return {
          kind: 'app_too_old',
          instanceUrl: options.authState.instanceUrl,
          ...(options.authState.minMobileProtocolRevision !== undefined
            ? { minMobileProtocolRevision: options.authState.minMobileProtocolRevision }
            : {}),
          ...(options.authState.serverVersion !== undefined
            ? { serverVersion: options.authState.serverVersion }
            : {}),
        };
      case 'signed_in': {
        const session = buildStaticSignedInSession({}, partialScope);
        return {
          kind: 'signed_in_hydrating',
          scope: session.scope,
          session,
        };
      }
    }
  }

  return { kind: 'signed_out', reason: 'initial' };
}

function normalizeStaticSnapshotTransition(
  prev: WorkspaceRuntimeSnapshot,
  candidate: WorkspaceRuntimeSnapshot,
  explicitAuthState: boolean,
): WorkspaceRuntimeSnapshot {
  const phaseChanged = candidate.phase !== prev.phase;
  const nextPhase = candidate.phase;
  const nextAuthState =
    phaseChanged && !explicitAuthState ? deriveAuthStateFromPhase(nextPhase) : candidate.authState;
  const nextErrors =
    phaseChanged &&
    nextPhase.kind === 'storage_error' &&
    candidate.startupStorageErrors === prev.startupStorageErrors &&
    !candidate.startupStorageErrors.includes(nextPhase.error)
      ? [...candidate.startupStorageErrors, nextPhase.error].slice(-10)
      : candidate.startupStorageErrors;

  return {
    ...candidate,
    splashReleased: nextPhase.kind !== 'booting',
    authState: nextAuthState,
    startupStorageErrors: nextErrors,
    signedInSession: projectSignedInSession(nextPhase),
    activeWorkspace: projectActiveWorkspace(nextPhase),
  };
}

/**
 * Inert, zero-SQLite, zero-timer, zero-OS-listener `MobileWorkspaceRuntime`
 * for lightweight component tests and static `RootProviders` test-prop mode.
 */
export function createStaticWorkspaceRuntime(
  options: CreateStaticWorkspaceRuntimeOptions = {},
): StaticWorkspaceRuntime {
  const initialPhase = resolveStaticWorkspacePhase(options);
  const initialAuthState = options.authState ?? deriveAuthStateFromPhase(initialPhase);
  const initialErrors =
    options.startupStorageErrors ??
    (initialPhase.kind === 'storage_error' ? [initialPhase.error] : EMPTY_STARTUP_STORAGE_ERRORS);

  let snapshot: WorkspaceRuntimeSnapshot = {
    phase: initialPhase,
    splashReleased: options.splashReleased ?? initialPhase.kind !== 'booting',
    authState: initialAuthState,
    authStore: options.authStore ?? null,
    reachability: options.reachability ?? DEFAULT_REACHABILITY,
    foregroundState: options.foregroundState ?? 'foreground',
    startupStorageErrors: initialErrors,
    retryingStartupStorage: options.retryingStartupStorage ?? false,
    appLock: options.appLock ?? null,
    dogfoodOta: options.dogfoodOta ?? null,
    appearanceCache: options.appearanceCache ?? null,
    filesProvider: options.filesProvider ?? null,
    signedInSession: projectSignedInSession(initialPhase),
    activeWorkspace: projectActiveWorkspace(initialPhase),
  };

  let ownedQueryClient: QueryClient | null = options.queryClient ?? null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) {
        continue;
      }
      try {
        listener();
      } catch {
        // Isolate throwing subscribers.
      }
    }
  };

  const applySnapshot = (next: WorkspaceRuntimeSnapshot, explicitAuthState: boolean) => {
    if (Object.is(next, snapshot)) {
      return;
    }
    const normalized = normalizeStaticSnapshotTransition(snapshot, next, explicitAuthState);
    snapshot = normalized;
    notify();
  };

  return {
    attachForeground: options.attachForeground ?? (() => () => undefined),
    runBackgroundWake:
      options.runBackgroundWake ??
      (async () => ({
        resultCode: 1,
        outcome: 'skipped',
      })),
    getQueryClient: () => {
      if (!ownedQueryClient) {
        ownedQueryClient = createMobileQueryClient();
      }
      return ownedQueryClient;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signOut: options.signOut ?? (async () => undefined),
    refreshUserProfile: options.refreshUserProfile ?? (async () => true),
    retryCredentialUnlock: options.retryCredentialUnlock ?? (async () => undefined),
    retryStartupStorage: options.retryStartupStorage ?? (() => undefined),
    dispose: options.dispose ?? (async () => undefined),
    setPhase: (phase) => {
      applySnapshot({ ...snapshot, phase }, false);
    },
    setSnapshot: (next) => {
      if (typeof next === 'function') {
        const resolved = next(snapshot);
        applySnapshot(resolved, resolved.authState !== snapshot.authState);
        return;
      }
      applySnapshot({ ...snapshot, ...next }, next.authState !== undefined);
    },
  };
}
