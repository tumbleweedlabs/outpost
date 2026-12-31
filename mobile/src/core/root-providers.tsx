import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClientProvider,
  focusManager,
  onlineManager,
  type QueryClient,
} from '@tanstack/react-query';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Appearance, Platform } from 'react-native';

import { syncAppIconForTheme, useIsAppIconSyncDeferred } from '../../modules/outpost-app-icon/src';
import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
} from '../../modules/outpost-push/src';
import { AuthStoreProvider, type OutpostAuthStore } from '../auth';
import { BottomChromeInsetProvider } from '../layout';
import { createOfflineIndicatorRenderer } from '../navigation/offline-indicator';
import {
  ForegroundPushBannerHost,
  OsBadgeSyncBridge,
  type NotificationTapRouter,
} from '../notifications';
import type { StorageRootPaths } from '../storage';
import { ToastHost } from '../surfaces';
import {
  ThemeProvider,
  useTheme,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '../theme';
import { useDesktopSurfaceSync } from '../theme/desktop-surface-sync';
import type {
  AuthSessionProvider,
  AuthSessionState,
  ForegroundLifecycleSource,
  InstanceReachabilityState,
  OfflineIndicatorRenderer,
} from './contracts';
import {
  createForegroundLifecycleBridge,
  resolveNativeTransferStorageDirs as resolveNativeTransferStorageDirsPure,
} from './runtime/helpers';
import type { UiShellThemeAppearance } from './runtime/ports';
import type { MobileWorkspaceRuntime } from './runtime/types';
import {
  createLiveForegroundLifecycleSource,
  createLiveUiShellPort,
} from './runtime-live/live-adapters';
import { defineLiveBackgroundTask, getLiveWorkspaceRuntime } from './runtime-live/live-runtime';
import {
  WorkspaceRuntimeProvider,
  createStaticWorkspaceRuntime,
  resolveStaticWorkspacePhase,
  useOptionalActiveWorkspace,
  useOptionalWorkspaceSelector,
} from './runtime-react';
import { StorageStartupErrorBanner } from './StorageStartupErrorBanner';

export {
  COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
  DELTA_BACKED_QUERY_STALE_TIME_MS,
  OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
  createMobileQueryClient,
  createRuntimeApiFetch,
  type CreateRuntimeApiFetchOptions,
} from './runtime/helpers';
export { createLiveForegroundLifecycleSource as createReactNativeForegroundLifecycleSource } from './runtime-live/live-adapters';

export function resolveNativeTransferStorageDirs(
  roots: StorageRootPaths,
  platform: string = Platform.OS,
): string[] {
  return resolveNativeTransferStorageDirsPure(roots, platform);
}

const DEFAULT_REACHABILITY: InstanceReachabilityState = {
  status: 'unknown',
  lastReachableAt: null,
  reason: null,
};
const DEFAULT_RENDER_OFFLINE_INDICATOR: OfflineIndicatorRenderer = () => null;
const DEFAULT_FOREGROUND_SOURCE = createLiveForegroundLifecycleSource();

const OfflineIndicatorRendererContext = createContext<OfflineIndicatorRenderer | null>(null);

// Register Outpost's native background refresh & mail-send task synchronously at
// startup on iOS/Android so cold headless wakes route into `getLiveWorkspaceRuntime()`.
if (typeof process?.env?.JEST_WORKER_ID === 'undefined') {
  defineLiveBackgroundTask();
}

function isOutpostAuthStore(provider: AuthSessionProvider): provider is OutpostAuthStore {
  return (
    typeof (provider as Partial<OutpostAuthStore>).getState === 'function' &&
    typeof (provider as Partial<OutpostAuthStore>).subscribe === 'function'
  );
}

function createStaticAuthStoreAdapter(
  authSession: AuthSessionProvider | undefined,
): OutpostAuthStore | null {
  if (!authSession) return null;
  if (isOutpostAuthStore(authSession)) return authSession;
  return {
    get state() {
      return authSession.state;
    },
    getAccessToken: () => authSession.getAccessToken(),
    refreshSession: () => authSession.refreshSession(),
    signOut: () => authSession.signOut(),
    getState: () => authSession.state,
    subscribe: () => () => undefined,
    initialize: async () => authSession.state,
    isCredentialsTemporarilyUnavailable: () => false,
    getLastFreshInstallResult: () => null,
    readStoredCredentials: async () => ({ status: 'empty' }),
    getSignInMarker: async () =>
      authSession.state.status === 'signed_in'
        ? {
            signedIn: true,
            instanceUrl: authSession.state.instanceUrl,
            familyId: authSession.state.familyId,
            ...(authSession.state.userId ? { userId: authSession.state.userId } : {}),
          }
        : { signedIn: false },
    setSignedInCredentials: async () => undefined,
    updateSessionMetadata: () => undefined,
    markAppTooOld: () => undefined,
    handleExternalRevocation: async () => undefined,
    clearLocalCredentials: async () => undefined,
    clearAccessTokenCache: () => undefined,
  };
}

function buildStaticRuntimeInput(
  authSession: AuthSessionProvider | undefined,
  apiClient: OutpostApiClient | null | undefined,
) {
  const authState: AuthSessionState = authSession?.state ?? {
    status: 'signed_out',
    reason: 'initial',
  };
  const signedInSession =
    authState.status === 'signed_in'
      ? {
          apiClient: apiClient ?? (null as unknown as OutpostApiClient),
          refreshAccessTokenOn401: async () => {
            const result = await authSession?.refreshSession();
            return result?.status === 'ok' ? result.accessToken : null;
          },
        }
      : undefined;
  return { authState, signedInSession };
}

interface ThemeBridgeHandle {
  apply(patch: UiShellThemeAppearance): void;
  reset(): void;
}

function NativeAppearanceSyncBridge() {
  const { mode } = useTheme();
  useEffect(() => {
    if (typeof Appearance?.setColorScheme !== 'function') return;
    try {
      Appearance.setColorScheme(mode === 'system' ? 'auto' : mode);
    } catch {
      // Ignore where native Appearance overrides are unavailable.
    }
  }, [mode]);
  return null;
}

function ThemeControllerBridge({
  bridgeRef,
  pendingThemeRef,
  ready,
  isForeground,
}: {
  readonly bridgeRef: React.MutableRefObject<ThemeBridgeHandle | null>;
  readonly pendingThemeRef: React.MutableRefObject<UiShellThemeAppearance | null>;
  readonly ready: boolean;
  readonly isForeground: boolean;
}) {
  const { paletteId, setPaletteId, setMode, setSyncWithAccount } = useTheme();
  const { setDesktopSurface } = useDesktopSurfaceSync();
  const isAppIconSyncDeferred = useIsAppIconSyncDeferred();
  const baselinePaletteRef = useRef<PaletteId>(paletteId);
  const initializedRef = useRef(false);

  useEffect(() => {
    const handle: ThemeBridgeHandle = {
      apply(patch) {
        baselinePaletteRef.current = patch.paletteId;
        setPaletteId(patch.paletteId);
        setMode(patch.mode);
        if (patch.desktopSurface !== undefined) {
          setDesktopSurface(patch.desktopSurface as SurfaceStyle);
        }
        if (patch.syncWithAccount !== undefined) setSyncWithAccount(patch.syncWithAccount);
      },
      reset() {
        baselinePaletteRef.current = 'graphite';
        setPaletteId('graphite');
        setMode('system');
        setDesktopSurface('flat');
        setSyncWithAccount(true);
      },
    };
    bridgeRef.current = handle;
    if (pendingThemeRef.current) {
      const pending = pendingThemeRef.current;
      pendingThemeRef.current = null;
      handle.apply(pending);
    }
    return () => {
      bridgeRef.current = null;
    };
  }, [bridgeRef, pendingThemeRef, setDesktopSurface, setMode, setPaletteId, setSyncWithAccount]);

  useEffect(() => {
    if (!ready || !initializedRef.current) {
      if (ready) initializedRef.current = true;
      baselinePaletteRef.current = paletteId;
      return;
    }
    if (!isForeground || isAppIconSyncDeferred || paletteId === baselinePaletteRef.current) return;
    baselinePaletteRef.current = paletteId;
    void syncAppIconForTheme(paletteId, 'system');
  }, [ready, isForeground, isAppIconSyncDeferred, paletteId]);

  return null;
}

export interface RootProvidersProps {
  readonly children: React.ReactNode;
  readonly runtime?: MobileWorkspaceRuntime;
  readonly enableLiveRuntime?: boolean;
  readonly pushBridge?: OutpostPushBridge | null;
  readonly queryClient?: QueryClient;
  readonly authSession?: AuthSessionProvider;
  readonly apiClient?: OutpostApiClient | null;
  readonly foregroundLifecycleSource?: ForegroundLifecycleSource;
  readonly reachability?: InstanceReachabilityState;
  readonly renderOfflineIndicator?: OfflineIndicatorRenderer;
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
}

/** Thin React shell adapter over `MobileWorkspaceRuntime` + `UiShellPort`. */
export function RootProviders({
  children,
  runtime: providedRuntime,
  enableLiveRuntime = false,
  pushBridge: providedPushBridge,
  queryClient: providedQueryClient,
  authSession: providedAuthSession,
  apiClient: providedApiClient,
  foregroundLifecycleSource = DEFAULT_FOREGROUND_SOURCE,
  reachability: providedReachability,
  renderOfflineIndicator: providedRenderOfflineIndicator,
  initialPaletteId,
  initialMode,
}: RootProvidersProps) {
  const isLiveMode = enableLiveRuntime || providedRuntime !== undefined;
  const themeBridgeRef = useRef<ThemeBridgeHandle | null>(null);
  const pendingThemeRef = useRef<UiShellThemeAppearance | null>(null);
  const [boundTapRouter, setBoundTapRouter] = useState<NotificationTapRouter | null>(null);

  const foregroundBridge = useMemo(
    () => (isLiveMode ? null : createForegroundLifecycleBridge(foregroundLifecycleSource)),
    [isLiveMode, foregroundLifecycleSource],
  );

  const staticAuthStore = useMemo(
    () => (isLiveMode ? null : createStaticAuthStoreAdapter(providedAuthSession)),
    [isLiveMode, providedAuthSession],
  );

  const staticRuntime = useMemo(() => {
    if (isLiveMode) return null;
    const { authState, signedInSession } = buildStaticRuntimeInput(
      providedAuthSession,
      providedApiClient,
    );
    const rt = createStaticWorkspaceRuntime({
      authState,
      authStore: staticAuthStore,
      signedInSession,
      reachability: providedReachability ?? DEFAULT_REACHABILITY,
      foregroundState: foregroundBridge?.getSnapshot() ?? 'foreground',
      queryClient: providedQueryClient,
      signOut: async () => {
        await rt.getSnapshot().authStore?.signOut();
      },
    });
    return rt;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLiveMode]);

  useEffect(() => {
    if (!staticRuntime || !foregroundBridge) return;
    const syncStaticProps = () => {
      const { authState, signedInSession } = buildStaticRuntimeInput(
        providedAuthSession,
        providedApiClient,
      );
      staticRuntime.setSnapshot({
        phase: resolveStaticWorkspacePhase({ authState, signedInSession }),
        authState,
        authStore: staticAuthStore,
        reachability: providedReachability ?? DEFAULT_REACHABILITY,
        foregroundState: foregroundBridge.getSnapshot(),
      });
    };
    syncStaticProps();
    return foregroundBridge.subscribe(syncStaticProps);
  }, [
    staticRuntime,
    foregroundBridge,
    providedAuthSession,
    staticAuthStore,
    providedApiClient,
    providedReachability,
  ]);

  useEffect(() => {
    if (!staticRuntime || providedQueryClient) return;
    return () => staticRuntime.getQueryClient().clear();
  }, [staticRuntime, providedQueryClient]);

  const activeRuntime = isLiveMode
    ? (providedRuntime ?? getLiveWorkspaceRuntime())
    : staticRuntime!;
  const snapshot = useSyncExternalStore(
    activeRuntime.subscribe,
    activeRuntime.getSnapshot,
    activeRuntime.getSnapshot,
  );
  const queryClient = providedQueryClient ?? activeRuntime.getQueryClient();

  const appLock = isLiveMode ? snapshot.appLock : null;
  const subscribeAppLock = useCallback(
    (listener: () => void) => (appLock ? appLock.subscribe(listener) : () => undefined),
    [appLock],
  );
  const getAppLockOverlayActive = useCallback(() => {
    const lockSnap = appLock?.getSnapshot();
    return Boolean(lockSnap?.enabled && (lockSnap.locked || lockSnap.shieldVisible));
  }, [appLock]);
  const appLockOverlayActive = useSyncExternalStore(
    subscribeAppLock,
    getAppLockOverlayActive,
    getAppLockOverlayActive,
  );

  // Fast Refresh safe: unmount calls ONLY `detach()`, leaving runtime & QueryClient intact.
  useEffect(() => {
    if (!isLiveMode) return;
    const uiShell = createLiveUiShellPort({
      applyTheme(appearance) {
        if (themeBridgeRef.current) themeBridgeRef.current.apply(appearance);
        else pendingThemeRef.current = appearance;
      },
      resetTheme() {
        pendingThemeRef.current = null;
        themeBridgeRef.current?.reset();
      },
      onBindTapRouter: setBoundTapRouter,
    });
    return activeRuntime.attachForeground(uiShell);
  }, [isLiveMode, activeRuntime]);

  const effectivePushBridge = useMemo<OutpostPushBridge | null>(() => {
    if (!isLiveMode) return null;
    return providedPushBridge !== undefined ? providedPushBridge : createNativeOutpostPushBridge();
  }, [isLiveMode, providedPushBridge]);

  useEffect(() => {
    focusManager.setFocused(snapshot.foregroundState === 'foreground');
  }, [snapshot.foregroundState]);

  useEffect(() => {
    onlineManager.setOnline(snapshot.reachability.status !== 'offline');
  }, [snapshot.reachability.status]);

  const workspace = snapshot.activeWorkspace;
  const startupStorageError = snapshot.phase.kind === 'storage_error' ? snapshot.phase.error : null;

  const effectiveRenderOfflineIndicator = useMemo<OfflineIndicatorRenderer>(() => {
    if (providedRenderOfflineIndicator) return providedRenderOfflineIndicator;
    if (!isLiveMode) return DEFAULT_RENDER_OFFLINE_INDICATOR;
    const base = createOfflineIndicatorRenderer({
      onRetry: workspace?.syncEngine ? () => workspace.syncEngine.triggerSyncNow() : undefined,
      queueEngine: workspace?.queueEngine ?? null,
      stagingStore: workspace?.wave2StagingStore ?? null,
      notesStagingStore: workspace?.notesStagingStore ?? null,
      driveStagingStore: workspace?.driveStagingStore ?? null,
    });
    if (!startupStorageError) return base;
    return function renderOfflineIndicatorWithStartupError(state) {
      return (
        <>
          <StorageStartupErrorBanner
            error={startupStorageError}
            retrying={snapshot.retryingStartupStorage}
            onRetry={activeRuntime.retryStartupStorage}
          />
          {base(state)}
        </>
      );
    };
  }, [
    providedRenderOfflineIndicator,
    isLiveMode,
    workspace,
    startupStorageError,
    snapshot.retryingStartupStorage,
    activeRuntime.retryStartupStorage,
  ]);

  const isSignedIn = snapshot.authState.status === 'signed_in';
  const content = snapshot.authStore ? (
    <AuthStoreProvider store={snapshot.authStore}>{children}</AuthStoreProvider>
  ) : (
    children
  );

  return (
    <QueryClientProvider client={queryClient}>
      <WorkspaceRuntimeProvider runtime={activeRuntime}>
        <OfflineIndicatorRendererContext.Provider value={effectiveRenderOfflineIndicator}>
          <ThemeProvider initialPaletteId={initialPaletteId} initialMode={initialMode}>
            <BottomChromeInsetProvider>
              <NativeAppearanceSyncBridge />
              {isLiveMode ? (
                <ThemeControllerBridge
                  bridgeRef={themeBridgeRef}
                  pendingThemeRef={pendingThemeRef}
                  ready={snapshot.splashReleased}
                  isForeground={snapshot.foregroundState === 'foreground'}
                />
              ) : null}
              {isLiveMode && snapshot.splashReleased ? (
                <OsBadgeSyncBridge
                  pushBridge={effectivePushBridge ?? undefined}
                  enabled={isSignedIn}
                />
              ) : null}
              {content}
              {isLiveMode ? (
                <ForegroundPushBannerHost
                  pushBridge={effectivePushBridge}
                  tapRouter={boundTapRouter}
                  pushManager={workspace?.pushManager ?? null}
                  enabled={isSignedIn && !appLockOverlayActive}
                />
              ) : null}
              <ToastHost />
            </BottomChromeInsetProvider>
          </ThemeProvider>
        </OfflineIndicatorRendererContext.Provider>
      </WorkspaceRuntimeProvider>
    </QueryClientProvider>
  );
}

export function useOfflineIndicatorSlot(): React.ReactNode {
  const renderOfflineIndicator = useContext(OfflineIndicatorRendererContext);
  const reachability = useOptionalWorkspaceSelector((s) => s.reachability);
  const workspace = useOptionalActiveWorkspace();
  const queueEngine = workspace?.queueEngine ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getStuckCount = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot().counts.stuck : 0),
    [queueEngine],
  );
  useSyncExternalStore(subscribe, getStuckCount, getStuckCount);
  return renderOfflineIndicator && reachability ? renderOfflineIndicator(reachability) : null;
}
