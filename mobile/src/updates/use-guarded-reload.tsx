import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useOptionalMobileRuntime } from '../core/mobile-runtime-context';
import { useOptionalCoreRuntime } from '../core/root-providers';
import type { AppLockController } from '../security/app-lock';
import { useAppLockOverlayActive } from '../security/app-lock-overlay-context';
import { ConfirmSheet, showToast } from '../surfaces';
import { useTheme } from '../theme';
import {
  sharedDirtyDraftRegistry,
  type DirtyDraftRegistry,
  type DirtyDraftSummaryItem,
} from './dirty-draft-registry';
import type { DogfoodOtaController } from './dogfood-ota-controller';
import {
  confirmGuardedUpdateReload,
  formatDirtyDraftsConfirmCopy,
  prepareGuardedUpdateReload,
  type GuardedReloadResult,
  type ReloadSafetyGates,
} from './guarded-reload';
import { useDogfoodOtaSnapshot } from './use-dogfood-ota';

export interface UseReloadSafetyGatesOptions {
  readonly appLockController?: AppLockController | null;
  /** Optional explicit override for tests or callers outside `AppLockGate`. */
  readonly appLockOverlayActive?: boolean;
  /** Optional explicit override for tests or callers outside `RootProviders`. */
  readonly isAuthenticated?: boolean;
}

export interface ReloadSafetyGatesState {
  readonly appLockOverlayActive: boolean;
  readonly isAuthenticated: boolean;
  /** Live synchronous gate predicates safe to call after async awaits. */
  readonly gates: ReloadSafetyGates;
}

const NOOP_SUBSCRIBE = () => () => undefined;

/**
 * Combines reactive React context (`useAppLockOverlayActive`, `CoreRuntime.authSession`,
 * `MobileRuntime`) with live external store snapshots (`appLock.getSnapshot()`,
 * `authStore.getState()`) so both render-time gating AND post-await race guards
 * observe App Lock or sign-out transitions immediately on the exact same tick.
 */
export function useReloadSafetyGates(
  options: UseReloadSafetyGatesOptions = {},
): ReloadSafetyGatesState {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const contextAppLockOverlayActive = useAppLockOverlayActive();

  const appLockController =
    options.appLockController !== undefined
      ? options.appLockController
      : (mobileRuntime?.appLock ?? null);

  const subscribeAppLock = useCallback(
    (listener: () => void) =>
      appLockController ? appLockController.subscribe(listener) : NOOP_SUBSCRIBE(),
    [appLockController],
  );
  const getAppLockLockedOrShield = useCallback(() => {
    if (!appLockController) {
      return false;
    }
    const snap = appLockController.getSnapshot();
    return Boolean(snap.enabled && (snap.locked || snap.shieldVisible));
  }, [appLockController]);

  const controllerLockOverlayActive = useSyncExternalStore(
    subscribeAppLock,
    getAppLockLockedOrShield,
    getAppLockLockedOrShield,
  );

  const authStore = mobileRuntime?.authStore ?? null;
  const subscribeAuthStore = useCallback(
    (listener: () => void) => (authStore ? authStore.subscribe(listener) : NOOP_SUBSCRIBE()),
    [authStore],
  );
  const getAuthStoreSignedIn = useCallback(
    () => (authStore ? authStore.getState().status === 'signed_in' : true),
    [authStore],
  );
  const authStoreSignedIn = useSyncExternalStore(
    subscribeAuthStore,
    getAuthStoreSignedIn,
    getAuthStoreSignedIn,
  );

  const appLockOverlayActive =
    options.appLockOverlayActive !== undefined
      ? options.appLockOverlayActive
      : contextAppLockOverlayActive || controllerLockOverlayActive;

  const contextIsAuthenticated =
    coreRuntime?.authSession.state.status === 'signed_in' &&
    (!mobileRuntime || (mobileRuntime.ready && !mobileRuntime.credentialsTemporarilyUnavailable));

  const isAuthenticated =
    options.isAuthenticated !== undefined
      ? options.isAuthenticated
      : contextIsAuthenticated && authStoreSignedIn;

  const liveRef = useRef({
    explicitAppLockOverlayActive: options.appLockOverlayActive,
    explicitIsAuthenticated: options.isAuthenticated,
    contextAppLockOverlayActive,
    contextIsAuthenticated,
    appLockController,
    mobileRuntime,
  });

  useLayoutEffect(() => {
    liveRef.current = {
      explicitAppLockOverlayActive: options.appLockOverlayActive,
      explicitIsAuthenticated: options.isAuthenticated,
      contextAppLockOverlayActive,
      contextIsAuthenticated,
      appLockController,
      mobileRuntime,
    };
  });

  const gates = useMemo<ReloadSafetyGates>(
    () => ({
      isAppLockOverlayActive: () => {
        const current = liveRef.current;
        if (current.explicitAppLockOverlayActive !== undefined) {
          return current.explicitAppLockOverlayActive;
        }
        if (current.contextAppLockOverlayActive) {
          return true;
        }
        const snap = current.appLockController?.getSnapshot();
        return Boolean(snap && snap.enabled && (snap.locked || snap.shieldVisible));
      },
      isAuthenticated: () => {
        const current = liveRef.current;
        if (current.explicitIsAuthenticated !== undefined) {
          return current.explicitIsAuthenticated;
        }
        if (!current.contextIsAuthenticated) {
          return false;
        }
        if (
          current.mobileRuntime &&
          (!current.mobileRuntime.ready || current.mobileRuntime.credentialsTemporarilyUnavailable)
        ) {
          return false;
        }
        const store = current.mobileRuntime?.authStore;
        if (store && store.getState().status !== 'signed_in') {
          return false;
        }
        return true;
      },
    }),
    [],
  );

  return {
    appLockOverlayActive,
    isAuthenticated,
    gates,
  };
}

export interface GuardedReloadConfirmSheetProps {
  readonly visible: boolean;
  readonly dirtyDrafts: readonly DirtyDraftSummaryItem[];
  readonly busy: boolean;
  readonly onConfirm: () => void | Promise<void>;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Shared ADR-0038 `ConfirmSheet` surfaced whenever one or more active editors
 * still have unsaved changes after async pre-reload flushing.
 */
export function GuardedReloadConfirmSheet({
  visible,
  dirtyDrafts,
  busy,
  onConfirm,
  onDismiss,
  testID = 'dogfood-ota-reload-confirm',
}: GuardedReloadConfirmSheetProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const copy = useMemo(() => formatDirtyDraftsConfirmCopy(dirtyDrafts), [dirtyDrafts]);

  return (
    <ConfirmSheet
      visible={visible && dirtyDrafts.length > 0}
      title={copy.title}
      message={copy.message}
      confirmLabel={copy.confirmLabel}
      cancelLabel={copy.cancelLabel}
      destructive
      busy={busy}
      onConfirm={onConfirm}
      onDismiss={onDismiss}
      backdropAccessibilityLabel="Keep editing"
      testID={testID}
    >
      {dirtyDrafts.length > 1 ? (
        <View style={[styles.draftList, { gap: spacing.xs }]}>
          {dirtyDrafts.map((item) => (
            <View key={item.dedupeKey} style={[styles.draftRow, { gap: spacing.xs }]}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>•</Text>
              <Text
                style={[typography.caption, styles.draftText, { color: colors.textSecondary }]}
              >
                {item.reason ? `${item.label} — ${item.reason}` : item.label}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </ConfirmSheet>
  );
}

export interface UseGuardedUpdateReloadOptions extends UseReloadSafetyGatesOptions {
  readonly controller?: DogfoodOtaController | null;
  readonly registry?: DirtyDraftRegistry;
  readonly confirmTestID?: string;
  /**
   * When `true` (banner-initiated reloads), dismissing the banner mid-flush
   * cancels the pending reload. Defaults to `false` so Settings can still apply
   * an update after the top banner was dismissed.
   */
  readonly abortIfBannerDismissed?: boolean;
}

export interface UseGuardedUpdateReloadHandle {
  /** True while async editor flushing or `Updates.reloadAsync()` is running. */
  readonly busy: boolean;
  /** True specifically while pre-reload editor flushes are running. */
  readonly isFlushing: boolean;
  readonly appLockOverlayActive: boolean;
  readonly isAuthenticated: boolean;
  readonly requestReload: () => Promise<GuardedReloadResult>;
  readonly confirmSheetProps: GuardedReloadConfirmSheetProps;
}

/**
 * Single shared guarded reload hook used by BOTH the dogfood `"Update ready"`
 * banner (#1565) and User Settings' `"Reload to apply update"` button (#1566).
 */
export function useGuardedUpdateReload(
  options: UseGuardedUpdateReloadOptions = {},
): UseGuardedUpdateReloadHandle {
  const mobileRuntime = useOptionalMobileRuntime();
  const controller =
    options.controller !== undefined ? options.controller : (mobileRuntime?.dogfoodOta ?? null);
  const registry = options.registry ?? sharedDirtyDraftRegistry;
  const confirmTestID = options.confirmTestID ?? 'dogfood-ota-reload-confirm';
  const abortIfBannerDismissed = options.abortIfBannerDismissed ?? false;

  const otaSnapshot = useDogfoodOtaSnapshot(controller);
  const { appLockOverlayActive, isAuthenticated, gates } = useReloadSafetyGates(options);
  const [busy, setBusy] = useState(false);
  const [isFlushing, setIsFlushing] = useState(false);
  const [pendingDirtyDrafts, setPendingDirtyDrafts] = useState<readonly DirtyDraftSummaryItem[]>(
    [],
  );
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isReloadStillValid = Boolean(
    otaSnapshot &&
      otaSnapshot.enabled &&
      otaSnapshot.status === 'ready' &&
      (!abortIfBannerDismissed || !otaSnapshot.isDismissed),
  );

  // Immediately clear any open confirmation prompt if App Lock activates, auth drops,
  // the controller leaves `ready`, or a banner-initiated reload is dismissed.
  // Render-time state reset avoids cascading effects and ensures a stale sheet never re-opens.
  if (
    (appLockOverlayActive || !isAuthenticated || !isReloadStillValid) &&
    pendingDirtyDrafts.length > 0
  ) {
    setPendingDirtyDrafts([]);
  }

  const requestReload = useCallback(async (): Promise<GuardedReloadResult> => {
    if (busyRef.current) {
      return { status: 'not_ready' };
    }
    busyRef.current = true;
    setBusy(true);
    setIsFlushing(true);
    try {
      const result = await prepareGuardedUpdateReload({
        controller,
        registry,
        gates,
        abortIfBannerDismissed,
      });
      if (!mountedRef.current) {
        return result;
      }
      if (result.status === 'needs_confirmation') {
        setPendingDirtyDrafts(result.dirtyDrafts);
      } else if (result.status === 'failed') {
        showToast({ message: result.message, tone: 'error' });
      }
      return result;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setIsFlushing(false);
        setBusy(false);
      }
    }
  }, [abortIfBannerDismissed, controller, gates, registry]);

  const handleConfirmDiscard = useCallback(async () => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await confirmGuardedUpdateReload({
        controller,
        gates,
        abortIfBannerDismissed,
      });
      if (!mountedRef.current) {
        return;
      }
      setPendingDirtyDrafts([]);
      if (result.status === 'failed') {
        showToast({ message: result.message, tone: 'error' });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [abortIfBannerDismissed, controller, gates]);

  const handleDismissConfirm = useCallback(() => {
    if (busyRef.current) {
      return;
    }
    setPendingDirtyDrafts([]);
  }, []);

  const confirmSheetProps = useMemo<GuardedReloadConfirmSheetProps>(
    () => ({
      visible:
        pendingDirtyDrafts.length > 0 &&
        !appLockOverlayActive &&
        isAuthenticated &&
        isReloadStillValid,
      dirtyDrafts: pendingDirtyDrafts,
      busy,
      onConfirm: handleConfirmDiscard,
      onDismiss: handleDismissConfirm,
      testID: confirmTestID,
    }),
    [
      appLockOverlayActive,
      busy,
      confirmTestID,
      handleConfirmDiscard,
      handleDismissConfirm,
      isAuthenticated,
      isReloadStillValid,
      pendingDirtyDrafts,
    ],
  );

  return {
    busy,
    isFlushing,
    appLockOverlayActive,
    isAuthenticated,
    requestReload,
    confirmSheetProps,
  };
}

const styles = StyleSheet.create({
  draftList: {
    width: '100%',
  },
  draftRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  draftText: {
    flex: 1,
    minWidth: 0,
  },
});
