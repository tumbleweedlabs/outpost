import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import React, {
  createContext,
  use,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import type { OutpostAuthStore } from '../auth/store';
import type { PreFirstPaintAppearanceStore } from '../auth/wipe';
import type { FilesProviderController } from '../files-provider/controller';
import type { DurableIntakeStore } from '../imports/intake-storage';
import type { PendingChangesEngine } from '../queue/engine';
import type { PendingChangesRegistry } from '../queue/types';
import type { DriveTransferManager } from '../screens/drive/drive-transfer-manager';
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
import type {
  AuthSessionProvider,
  AuthSessionState,
  CoreRuntimeContextValue,
  ForegroundAppState,
  ForegroundLifecycleContextValue,
  ForegroundLifecycleListener,
  InstanceReachabilityState,
  OfflineIndicatorRenderer,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
} from './contracts';
import {
  CoreRuntimeContext,
  MobileRuntimeContext,
  MobileRuntimeProvider,
  type MobileRuntimeContextValue,
} from './mobile-runtime-context';
import { EMPTY_MOBILE_APP_STORES, type WorkspaceScope } from './runtime/app-stores';
import { createMobileQueryClient } from './runtime/helpers';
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
import { createTerminalWipeCoordinator } from './runtime/wipe-coordinator';

export type {
  ActiveWorkspace,
  BackgroundWakeOutcome,
  BackgroundWakeRequest,
  BackgroundWakeResult,
  CreateMobileWorkspaceRuntimeOptions,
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

const DEFAULT_RENDER_OFFLINE_INDICATOR: OfflineIndicatorRenderer = () => null;

const WorkspaceRuntimeContext = createContext<MobileWorkspaceRuntime | null>(null);

export interface WorkspaceRuntimeProviderProps {
  readonly runtime: MobileWorkspaceRuntime;
  readonly children: React.ReactNode;
  /**
   * Temporary expand-contract shim prop: lets `RootProviders` pass its
   * offline-indicator renderer into the bridged legacy `CoreRuntimeContext`
   * until the final contract ticket deletes legacy contexts.
   */
  readonly renderOfflineIndicator?: OfflineIndicatorRenderer;
  /**
   * Temporary expand-contract shim prop: overrides the final wipe callback on
   * the bridged legacy `useTerminalWipe()` coordinator (defaults to `runtime.signOut()`).
   */
  readonly onTerminalWipe?: TerminalWipeCallback;
}

/**
 * Temporary expand-contract bridge inside `WorkspaceRuntimeProvider` that feeds
 * legacy `useCoreRuntime`, `useMobileRuntime`, and the 6 legacy convenience hooks
 * from the new `MobileWorkspaceRuntime` without forcing `WorkspaceRuntimeProvider`
 * children that use `useWorkspaceSelector` to re-render on unrelated snapshot updates.
 */
function LegacyRuntimeShimBridge({
  runtime,
  renderOfflineIndicator,
  onTerminalWipe,
  children,
}: WorkspaceRuntimeProviderProps) {
  const snapshot = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );

  const wipeCoordinator = useMemo(
    () =>
      createTerminalWipeCoordinator({
        onTerminalWipe: () => runtime.signOut(),
      }),
    [runtime],
  );

  useEffect(() => {
    wipeCoordinator.setOnTerminalWipe(onTerminalWipe ?? (() => runtime.signOut()));
  }, [wipeCoordinator, onTerminalWipe, runtime]);

  const terminalWipe = useMemo<TerminalWipeCoordinator>(
    () => ({
      triggerWipe: wipeCoordinator.triggerWipe,
      registerParticipant: wipeCoordinator.registerParticipant,
    }),
    [wipeCoordinator],
  );

  const subscribeForeground = useCallback(
    (listener: ForegroundLifecycleListener) => {
      let lastState = runtime.getSnapshot().foregroundState;
      return runtime.subscribe(() => {
        const nextState = runtime.getSnapshot().foregroundState;
        if (nextState === lastState) {
          return;
        }
        lastState = nextState;
        listener(nextState);
      });
    },
    [runtime],
  );

  const foregroundLifecycle = useMemo<ForegroundLifecycleContextValue>(
    () => ({
      state: snapshot.foregroundState,
      isForeground: snapshot.foregroundState === 'foreground',
      subscribe: subscribeForeground,
    }),
    [snapshot.foregroundState, subscribeForeground],
  );

  const authSession = useMemo<AuthSessionProvider>(
    () => ({
      state: snapshot.authState,
      getAccessToken: () => snapshot.authStore?.getAccessToken() ?? null,
      refreshSession: async () => {
        if (snapshot.authStore) {
          return snapshot.authStore.refreshSession();
        }
        if (snapshot.signedInSession) {
          const refreshed = await snapshot.signedInSession.refreshAccessTokenOn401();
          if (refreshed) {
            return {
              status: 'ok',
              accessToken: refreshed,
              accessExpiresAt: '',
            };
          }
        }
        return {
          status: 'transient_error',
          error: new Error('AuthSessionProvider is not configured'),
        };
      },
      signOut: () => runtime.signOut(),
    }),
    [runtime, snapshot.authState, snapshot.authStore, snapshot.signedInSession],
  );

  const effectiveRenderOfflineIndicator =
    renderOfflineIndicator ?? DEFAULT_RENDER_OFFLINE_INDICATOR;

  const coreRuntimeValue = useMemo<CoreRuntimeContextValue>(
    () => ({
      authSession,
      apiClient: snapshot.signedInSession?.apiClient ?? null,
      terminalWipe,
      foregroundLifecycle,
      reachability: snapshot.reachability,
      renderOfflineIndicator: effectiveRenderOfflineIndicator,
    }),
    [
      authSession,
      snapshot.signedInSession?.apiClient,
      terminalWipe,
      foregroundLifecycle,
      snapshot.reachability,
      effectiveRenderOfflineIndicator,
    ],
  );

  const mobileRuntimeValue = useMemo<MobileRuntimeContextValue>(() => {
    const session = snapshot.signedInSession;
    const workspace = snapshot.activeWorkspace;
    const startupStorageError =
      snapshot.phase.kind === 'storage_error' ? snapshot.phase.error : null;

    return {
      ready: snapshot.splashReleased,
      credentialsTemporarilyUnavailable: snapshot.phase.kind === 'locked_credentials',
      authStore: snapshot.authStore,
      signOutController: null,
      apiFetch: session?.apiFetch ?? null,
      httpScheduler: null,
      storage: workspace?.storage ?? null,
      automaticFileCache: workspace?.automaticFileCache ?? null,
      notesHydrator: null,
      driveTransferManager:
        (workspace?.driveTransferManager as unknown as DriveTransferManager | null) ?? null,
      mailStagingStore: workspace?.mailStagingStore ?? null,
      wave2StagingStore: workspace?.wave2StagingStore ?? null,
      notesStagingStore: workspace?.notesStagingStore ?? null,
      driveStagingStore: workspace?.driveStagingStore ?? null,
      syncEngine: workspace?.syncEngine ?? null,
      queueEngine: workspace?.queueEngine ?? null,
      queueRegistry: session?.queueRegistry ?? null,
      waitingMailReminder: workspace?.waitingMailReminder ?? null,
      pushManager: workspace?.pushManager ?? null,
      tapRouter: null,
      externalIntentCoordinator: null,
      intakeStore: session?.intakeStore ?? null,
      driveFolderSnapshotPublisher: session?.driveFolderSnapshotPublisher ?? null,
      shareHandoffIngestor: null,
      filesProvider: snapshot.filesProvider,
      appLock: snapshot.appLock,
      dogfoodOta: snapshot.dogfoodOta,
      localReminders: workspace?.localReminders ?? null,
      appearanceCache: snapshot.appearanceCache,
      userProfile: session?.userProfile ?? null,
      refreshUserProfile: runtime.refreshUserProfile,
      retryCredentialUnlock: runtime.retryCredentialUnlock,
      startupStorageError,
      startupStorageErrors: snapshot.startupStorageErrors,
      retryingStartupStorage: snapshot.retryingStartupStorage,
      retryStartupStorage: runtime.retryStartupStorage,
    };
  }, [runtime, snapshot]);

  return (
    <CoreRuntimeContext.Provider value={coreRuntimeValue}>
      <MobileRuntimeProvider value={mobileRuntimeValue}>{children}</MobileRuntimeProvider>
    </CoreRuntimeContext.Provider>
  );
}

export function WorkspaceRuntimeProvider({
  runtime,
  renderOfflineIndicator,
  onTerminalWipe,
  children,
}: WorkspaceRuntimeProviderProps) {
  return (
    <WorkspaceRuntimeContext.Provider value={runtime}>
      <LegacyRuntimeShimBridge
        runtime={runtime}
        renderOfflineIndicator={renderOfflineIndicator}
        onTerminalWipe={onTerminalWipe}
      >
        {children}
      </LegacyRuntimeShimBridge>
    </WorkspaceRuntimeContext.Provider>
  );
}

const LEGACY_ADAPTER_NULL_KEY = {};
const legacyAdapterCache = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, MobileWorkspaceRuntime>>
>();

function hasLegacyWorkspaceHandles(mobileRuntime: MobileRuntimeContextValue | null): boolean {
  if (!mobileRuntime) {
    return false;
  }
  return Boolean(
    mobileRuntime.storage ||
    mobileRuntime.automaticFileCache ||
    mobileRuntime.driveTransferManager ||
    mobileRuntime.mailStagingStore ||
    mobileRuntime.wave2StagingStore ||
    mobileRuntime.notesStagingStore ||
    mobileRuntime.driveStagingStore ||
    mobileRuntime.syncEngine ||
    mobileRuntime.queueEngine ||
    mobileRuntime.waitingMailReminder ||
    mobileRuntime.pushManager ||
    mobileRuntime.localReminders,
  );
}

function hasLegacySessionHandles(mobileRuntime: MobileRuntimeContextValue | null): boolean {
  if (!mobileRuntime) {
    return false;
  }
  return Boolean(
    mobileRuntime.apiFetch ||
    mobileRuntime.signOutController ||
    mobileRuntime.userProfile ||
    mobileRuntime.queueRegistry ||
    mobileRuntime.intakeStore ||
    mobileRuntime.driveFolderSnapshotPublisher ||
    mobileRuntime.startupStorageError,
  );
}

function buildAdaptedLegacyRuntime(
  coreRuntime: CoreRuntimeContextValue | null,
  mobileRuntime: MobileRuntimeContextValue | null,
  queryClient: QueryClient | null,
): MobileWorkspaceRuntime {
  const workspaceHandlesPresent = hasLegacyWorkspaceHandles(mobileRuntime);
  const sessionHandlesPresent = hasLegacySessionHandles(mobileRuntime);

  let authState: AuthSessionState;
  if (coreRuntime?.authSession.state) {
    authState = coreRuntime.authSession.state;
  } else if (mobileRuntime?.authStore) {
    authState = mobileRuntime.authStore.getState();
  } else if (mobileRuntime?.credentialsTemporarilyUnavailable) {
    authState = { status: 'loading' };
  } else if (workspaceHandlesPresent || sessionHandlesPresent) {
    authState = {
      status: 'signed_in',
      instanceUrl: DEFAULT_STATIC_SCOPE.instanceUrl,
      familyId: 'legacy-shim',
      ...(mobileRuntime?.userProfile
        ? {
            userId: mobileRuntime.userProfile.id,
            isAdmin: mobileRuntime.userProfile.isAdmin,
          }
        : {}),
      protocolStatus: 'compatible',
      capabilities: [],
    };
  } else if (mobileRuntime && !mobileRuntime.ready) {
    authState = { status: 'loading' };
  } else {
    authState = { status: 'signed_out', reason: 'initial' };
  }

  const buildSession = (scope: PartialWorkspaceScope): SignedInSession => ({
    scope,
    apiClient: coreRuntime?.apiClient ?? (null as unknown as OutpostApiClient),
    apiFetch: mobileRuntime?.apiFetch ?? globalThis.fetch,
    refreshAccessTokenOn401: async (staleAccessToken?: string | null): Promise<string | null> => {
      if (mobileRuntime?.signOutController) {
        try {
          const outcome = await mobileRuntime.signOutController.handleApiAuthFailure(
            { origin: 'api', status: 401 },
            { staleAccessToken: staleAccessToken ?? null },
          );
          return outcome.action === 'retry_with_token' ? outcome.accessToken : null;
        } catch {
          return null;
        }
      }
      if (coreRuntime?.authSession.refreshSession) {
        try {
          const result = await coreRuntime.authSession.refreshSession();
          return result.status === 'ok' ? result.accessToken : null;
        } catch {
          return null;
        }
      }
      return null;
    },
    userProfile: mobileRuntime?.userProfile ?? null,
    queueRegistry: mobileRuntime?.queueRegistry ?? (null as unknown as PendingChangesRegistry),
    intakeStore: mobileRuntime?.intakeStore ?? (null as unknown as DurableIntakeStore),
    driveFolderSnapshotPublisher:
      mobileRuntime?.driveFolderSnapshotPublisher ??
      (null as unknown as DriveFolderSnapshotPublisher),
  });

  const buildWorkspace = (scope: WorkspaceScope): ActiveWorkspace => ({
    scope,
    storage: mobileRuntime?.storage ?? (null as unknown as MobileStorage),
    automaticFileCache:
      mobileRuntime?.automaticFileCache ?? (null as unknown as AutomaticFileCache),
    driveTransferManager:
      (mobileRuntime?.driveTransferManager as unknown as RuntimeDriveTransferManager | null) ??
      (null as unknown as RuntimeDriveTransferManager),
    mailStagingStore:
      mobileRuntime?.mailStagingStore ?? (null as unknown as DurableMailStagingStore),
    wave2StagingStore:
      mobileRuntime?.wave2StagingStore ?? (null as unknown as DurableWave2StagingStore),
    notesStagingStore:
      mobileRuntime?.notesStagingStore ?? (null as unknown as DurableNotesStagingStore),
    driveStagingStore:
      mobileRuntime?.driveStagingStore ?? (null as unknown as DurableDriveStagingStore),
    syncEngine: mobileRuntime?.syncEngine ?? (null as unknown as MobileSyncEngine),
    queueEngine: mobileRuntime?.queueEngine ?? (null as unknown as PendingChangesEngine),
    stores: EMPTY_MOBILE_APP_STORES,
    waitingMailReminder: mobileRuntime?.waitingMailReminder ?? null,
    pushManager: mobileRuntime?.pushManager ?? null,
    localReminders: mobileRuntime?.localReminders ?? null,
  });

  let phase: WorkspacePhase;
  if (mobileRuntime?.credentialsTemporarilyUnavailable) {
    phase = { kind: 'locked_credentials' };
  } else if (mobileRuntime && !mobileRuntime.ready && !mobileRuntime.startupStorageError) {
    phase = { kind: 'booting' };
  } else if (authState.status === 'signed_out') {
    phase = { kind: 'signed_out', reason: authState.reason };
  } else if (authState.status === 'app_too_old') {
    phase = {
      kind: 'app_too_old',
      instanceUrl: authState.instanceUrl,
      ...(authState.minMobileProtocolRevision !== undefined
        ? { minMobileProtocolRevision: authState.minMobileProtocolRevision }
        : {}),
      ...(authState.serverVersion !== undefined ? { serverVersion: authState.serverVersion } : {}),
    };
  } else if (authState.status === 'loading') {
    phase = { kind: 'booting' };
  } else {
    const partialScope: PartialWorkspaceScope = {
      instanceUrl: authState.instanceUrl,
      familyId: authState.familyId,
      userId: authState.userId ?? mobileRuntime?.userProfile?.id ?? null,
    };
    const resolvedScope: WorkspaceScope = {
      instanceUrl: partialScope.instanceUrl,
      familyId: partialScope.familyId,
      userId: partialScope.userId ?? 'legacy-user',
    };
    const session = buildSession(partialScope);
    if (mobileRuntime?.startupStorageError) {
      phase = {
        kind: 'storage_error',
        scope: resolvedScope,
        session,
        error: mobileRuntime.startupStorageError,
      };
    } else if (workspaceHandlesPresent) {
      phase = {
        kind: 'ready',
        scope: resolvedScope,
        session,
        workspace: buildWorkspace(resolvedScope),
      };
    } else {
      phase = {
        kind: 'signed_in_hydrating',
        scope: partialScope,
        session,
      };
    }
  }

  const startupStorageErrors =
    mobileRuntime?.startupStorageErrors ??
    (mobileRuntime?.startupStorageError
      ? [mobileRuntime.startupStorageError]
      : EMPTY_STARTUP_STORAGE_ERRORS);

  const snapshot: WorkspaceRuntimeSnapshot = {
    phase,
    splashReleased: phase.kind !== 'booting',
    authState,
    authStore: mobileRuntime?.authStore ?? null,
    reachability: coreRuntime?.reachability ?? DEFAULT_REACHABILITY,
    foregroundState: coreRuntime?.foregroundLifecycle.state ?? 'foreground',
    startupStorageErrors,
    retryingStartupStorage: mobileRuntime?.retryingStartupStorage ?? false,
    appLock: mobileRuntime?.appLock ?? null,
    dogfoodOta: mobileRuntime?.dogfoodOta ?? null,
    appearanceCache: mobileRuntime?.appearanceCache ?? null,
    filesProvider: mobileRuntime?.filesProvider ?? null,
    signedInSession: projectSignedInSession(phase),
    activeWorkspace: projectActiveWorkspace(phase),
  };

  let ownedQueryClient: QueryClient | null = queryClient;

  return {
    attachForeground: () => () => undefined,
    runBackgroundWake: async () => ({ resultCode: 1, outcome: 'skipped' }),
    getQueryClient: () => {
      if (!ownedQueryClient) {
        ownedQueryClient = createMobileQueryClient();
      }
      return ownedQueryClient;
    },
    getSnapshot: () => snapshot,
    subscribe: NOOP_SUBSCRIBE,
    signOut: async () => {
      if (coreRuntime?.authSession.signOut) {
        await coreRuntime.authSession.signOut();
        return;
      }
      if (mobileRuntime?.signOutController) {
        await mobileRuntime.signOutController.signOut();
      }
    },
    refreshUserProfile: () =>
      mobileRuntime?.refreshUserProfile
        ? mobileRuntime.refreshUserProfile()
        : Promise.resolve(false),
    retryCredentialUnlock: () =>
      mobileRuntime?.retryCredentialUnlock
        ? mobileRuntime.retryCredentialUnlock()
        : Promise.resolve(),
    retryStartupStorage: () => {
      mobileRuntime?.retryStartupStorage?.();
    },
    dispose: async () => undefined,
  };
}

function getAdaptedLegacyRuntime(
  coreRuntime: CoreRuntimeContextValue | null,
  mobileRuntime: MobileRuntimeContextValue | null,
  queryClient: QueryClient | null,
): MobileWorkspaceRuntime | null {
  if (!coreRuntime && !mobileRuntime) {
    return null;
  }

  const coreKey = coreRuntime ?? LEGACY_ADAPTER_NULL_KEY;
  const mobileKey = mobileRuntime ?? LEGACY_ADAPTER_NULL_KEY;
  const queryKey = queryClient ?? LEGACY_ADAPTER_NULL_KEY;

  let byMobile = legacyAdapterCache.get(coreKey);
  if (!byMobile) {
    byMobile = new WeakMap();
    legacyAdapterCache.set(coreKey, byMobile);
  }
  let byQuery = byMobile.get(mobileKey);
  if (!byQuery) {
    byQuery = new WeakMap();
    byMobile.set(mobileKey, byQuery);
  }

  const cached = byQuery.get(queryKey);
  if (cached) {
    return cached;
  }

  const created = buildAdaptedLegacyRuntime(coreRuntime, mobileRuntime, queryClient);
  byQuery.set(queryKey, created);
  return created;
}

export function useOptionalWorkspaceRuntime(): MobileWorkspaceRuntime | null {
  const directRuntime = useContext(WorkspaceRuntimeContext);
  if (directRuntime) {
    return directRuntime;
  }
  const coreRuntime = use(CoreRuntimeContext);
  const mobileRuntime = use(MobileRuntimeContext);
  const queryClient = use(QueryClientContext) ?? null;
  return getAdaptedLegacyRuntime(coreRuntime, mobileRuntime, queryClient);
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
    if (cache.hasValue && cache.runtime === runtime && isEqual(cache.value as T, nextValue)) {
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
  return useOptionalWorkspaceSelector(selectSignedInSession);
}

export function useSignedInSession(): SignedInSession {
  const session = useWorkspaceSelector(selectSignedInSession);
  if (!session) {
    throw new Error('useSignedInSession requires a signed-in Workspace session');
  }
  return session;
}

export function useOptionalActiveWorkspace(): ActiveWorkspace | null {
  return useOptionalWorkspaceSelector(selectActiveWorkspace);
}

export function useActiveWorkspace(): ActiveWorkspace {
  const workspace = useWorkspaceSelector(selectActiveWorkspace);
  if (!workspace) {
    throw new Error('useActiveWorkspace requires a ready ActiveWorkspace');
  }
  return workspace;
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
  setSnapshot(
    next: WorkspaceRuntimeSnapshot | ((prev: WorkspaceRuntimeSnapshot) => WorkspaceRuntimeSnapshot),
  ): void;
}

function projectSignedInSession(phase: WorkspacePhase): SignedInSession | null {
  switch (phase.kind) {
    case 'signed_in_hydrating':
    case 'storage_error':
    case 'ready':
      return phase.session;
    default:
      return null;
  }
}

function projectActiveWorkspace(phase: WorkspacePhase): ActiveWorkspace | null {
  return phase.kind === 'ready' ? phase.workspace : null;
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
    stores: partial.stores ?? EMPTY_MOBILE_APP_STORES,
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

function resolveInitialStaticPhase(options: CreateStaticWorkspaceRuntimeOptions): WorkspacePhase {
  if (options.phase) {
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

/**
 * Inert, zero-SQLite, zero-timer, zero-OS-listener `MobileWorkspaceRuntime`
 * for lightweight component tests and static `RootProviders` test-prop mode.
 */
export function createStaticWorkspaceRuntime(
  options: CreateStaticWorkspaceRuntimeOptions = {},
): StaticWorkspaceRuntime {
  const initialPhase = resolveInitialStaticPhase(options);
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
    setSnapshot: (next) => {
      const resolved = typeof next === 'function' ? next(snapshot) : next;
      if (Object.is(resolved, snapshot)) {
        return;
      }
      snapshot = resolved;
      notify();
    },
  };
}
