import { RefreshCw } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, View } from 'react-native';

import { useOptionalMobileRuntime } from '../core/mobile-runtime-context';
import type { AppLockController } from '../security/app-lock';
import { HairlineDivider, InlineNoticeBanner } from '../surfaces';
import { useTheme } from '../theme';
import type { DirtyDraftRegistry } from './dirty-draft-registry';
import type { DogfoodOtaController } from './dogfood-ota-controller';
import { useDogfoodOtaSnapshot } from './use-dogfood-ota';
import {
  GuardedReloadConfirmSheet,
  useGuardedUpdateReload,
  useReloadSafetyGates,
} from './use-guarded-reload';

export interface DogfoodOtaBannerGateOptions {
  readonly controller?: DogfoodOtaController | null;
  readonly appLockController?: AppLockController | null;
  readonly appLockOverlayActive?: boolean;
  readonly isAuthenticated?: boolean;
}

/**
 * Returns `true` only when the dogfood update banner should actually occupy
 * `AppShell`'s `topBanner` slot — keeping `hasTopBanner = false` on public
 * builds, idle/checking/downloading states, dismissed updates, AuthGate screens,
 * and whenever App Lock's privacy shield or lock screen is active.
 */
export function useShouldShowDogfoodOtaUpdateBanner(
  options: DogfoodOtaBannerGateOptions = {},
): boolean {
  const mobileRuntime = useOptionalMobileRuntime();
  const controller =
    options.controller !== undefined ? options.controller : (mobileRuntime?.dogfoodOta ?? null);
  const snapshot = useDogfoodOtaSnapshot(controller);
  const { appLockOverlayActive, isAuthenticated } = useReloadSafetyGates(options);

  if (!snapshot || !snapshot.enabled || snapshot.status !== 'ready' || snapshot.isDismissed) {
    return false;
  }
  return isAuthenticated && !appLockOverlayActive;
}

export interface DogfoodOtaUpdateBannerProps extends DogfoodOtaBannerGateOptions {
  readonly registry?: DirtyDraftRegistry;
  readonly testID?: string;
  readonly confirmTestID?: string;
}

/**
 * Subtle, dismissible dogfood `"Update ready — Tap to reload"` banner built
 * strictly on shared mobile UI primitives (`InlineNoticeBanner`, `HairlineDivider`,
 * and `ConfirmSheet` via `GuardedReloadConfirmSheet`; ADR-0038).
 *
 * - Never renders or reloads over App Lock (`useAppLockOverlayActive()`) or AuthGate.
 * - Obeys Outpost's `'phone' | 'flat'` `effectiveSurface` and Light/Dark theme tokens.
 * - Flushes active editors and confirms before discarding unsaved edits.
 */
export function DogfoodOtaUpdateBanner({
  controller: explicitController,
  registry,
  appLockController,
  appLockOverlayActive: explicitAppLockOverlayActive,
  isAuthenticated: explicitIsAuthenticated,
  testID = 'dogfood-ota-update-banner',
  confirmTestID = 'dogfood-ota-reload-confirm',
}: DogfoodOtaUpdateBannerProps) {
  const mobileRuntime = useOptionalMobileRuntime();
  const controller =
    explicitController !== undefined ? explicitController : (mobileRuntime?.dogfoodOta ?? null);
  const snapshot = useDogfoodOtaSnapshot(controller);
  const { theme, effectiveSurface } = useTheme();
  const { colors, spacing, surfaceMetrics } = theme;

  const guardedReload = useGuardedUpdateReload({
    controller,
    registry,
    appLockController,
    appLockOverlayActive: explicitAppLockOverlayActive,
    isAuthenticated: explicitIsAuthenticated,
    confirmTestID,
    abortIfBannerDismissed: true,
  });

  const shouldRenderBanner = Boolean(
    snapshot &&
      snapshot.enabled &&
      snapshot.status === 'ready' &&
      !snapshot.isDismissed &&
      guardedReload.isAuthenticated &&
      !guardedReload.appLockOverlayActive,
  );

  if (!shouldRenderBanner || !controller) {
    return null;
  }

  const isFlat = effectiveSurface === 'flat';
  const bannerMessage = guardedReload.isFlushing
    ? 'Saving changes before reload…'
    : guardedReload.busy
      ? 'Reloading…'
      : 'Update ready — Tap to reload';

  return (
    <View
      testID={`${testID}-container`}
      style={[
        styles.wrapper,
        {
          backgroundColor: colors.bgChrome,
        },
      ]}
    >
      <View
        style={{
          paddingHorizontal: isFlat ? surfaceMetrics.contentPaddingHorizontal : spacing.sm,
          paddingVertical: spacing.xs,
        }}
      >
        <InlineNoticeBanner
          testID={testID}
          tone="info"
          compact
          icon={RefreshCw}
          message={bannerMessage}
          onPress={() => void guardedReload.requestReload()}
          disabled={guardedReload.busy}
          pressAccessibilityLabel={bannerMessage}
          onDismiss={() => controller.dismissPendingUpdate()}
          dismissAccessibilityLabel="Dismiss update notice"
        />
      </View>
      <HairlineDivider />
      <GuardedReloadConfirmSheet {...guardedReload.confirmSheetProps} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
  },
});
