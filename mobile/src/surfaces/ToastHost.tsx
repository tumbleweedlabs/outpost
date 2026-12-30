import { CircleAlert, X } from 'lucide-react-native';
import { useContext, useEffect, useId, useLayoutEffect, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import {
  resolveBottomChromeClearance,
  useBottomChromeInset,
  useRegisteredBottomChromeInset,
} from '../layout';
import { useTheme } from '../theme';
import { shadowTokenToStyle } from './shadows';
import {
  closeToast,
  consumeToastAnnouncement,
  finalizeToastExit,
  getToastStoreSnapshot,
  pauseToastTimer,
  registerToastHost,
  resumeToastTimer,
  subscribeToasts,
  triggerToastAction,
  type ToastEntry,
} from './toast-store';

/** Vertical breathing room (in pt/dp) between bottom chrome and the toast stack. */
export const TOAST_BOTTOM_GAP = 12;

/** Critically damped enter spring (Fluid Interfaces, honoring system Reduce Motion). */
export const TOAST_ENTER_SPRING_CONFIG = {
  damping: 26,
  stiffness: 340,
  mass: 0.85,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

/** Critically damped exit spring (Fluid Interfaces, honoring system Reduce Motion). */
export const TOAST_EXIT_SPRING_CONFIG = {
  damping: 30,
  stiffness: 420,
  mass: 0.8,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

export interface ToastHostProps {
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  /** Gap above bottom chrome / safe area in pt/dp (default `12`). */
  readonly bottomGap?: number;
  /**
   * Internal flag used by native `<Modal>` sheet hosts (`SwipeDismissSheet`) so
   * toasts temporarily render inside the topmost open modal window instead of
   * behind it.
   */
  readonly modalOverlay?: boolean;
  /** Root container testID (default `'toast-host'`). */
  readonly testID?: string;
}

interface ToastCardProps {
  readonly toast: ToastEntry;
  readonly reduceMotionMode: ReduceMotion;
}

function ToastCard({ toast, reduceMotionMode }: ToastCardProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography, shadows } = theme;
  const { id, closing, revision, stackIndex } = toast;
  const isFlatSurface = effectiveSurface === 'flat';
  const cardRadius = isFlatSurface ? radii.sm : radii.lg;
  const buttonRadius = isFlatSurface ? radii.xs : radii.sm;
  const resolvedActions =
    toast.actions && toast.actions.length > 0 ? toast.actions : toast.action ? [toast.action] : [];
  const isMultiAction = resolvedActions.length > 1;
  const singleAction = resolvedActions.length === 1 ? resolvedActions[0] : undefined;

  const progress = useSharedValue(0);
  const depth = useSharedValue(stackIndex > 0 ? 1 : 0);

  // Resume a paused timer if the card unmounts mid-touch (e.g. pushed into
  // overflow or transferred across a modal host boundary).
  useEffect(() => {
    return () => {
      resumeToastTimer(id);
    };
  }, [id]);

  // Smoothly ease carousel depth (Slot 0 foreground <-> Slot 1 recessed) without
  // touching the enter/exit spring progress.
  useEffect(() => {
    if (closing) {
      return;
    }
    const targetDepth = stackIndex > 0 ? 1 : 0;
    if (depth.value === targetDepth) {
      return;
    }
    depth.value = withTiming(targetDepth, {
      duration: 180,
      reduceMotion: reduceMotionMode,
    });
  }, [closing, depth, reduceMotionMode, stackIndex]);

  // Depend strictly on primitive lifecycle fields so adding/closing a sibling
  // toast never cancels or restarts this card's spring animation.
  useEffect(() => {
    if (!closing) {
      progress.value = withSpring(1, {
        ...TOAST_ENTER_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      });
      return () => {
        cancelAnimation(progress);
      };
    }

    progress.value = withSpring(
      0,
      {
        ...TOAST_EXIT_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      },
      (finished) => {
        if (finished) {
          scheduleOnRN(finalizeToastExit, id, revision);
        }
      },
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [progress, reduceMotionMode, id, closing, revision]);

  const animatedStyle = useAnimatedStyle(() => {
    const depthScale = 1 - depth.value * 0.035;
    const depthOpacity = 1 - depth.value * 0.08;
    return {
      opacity: progress.value * depthOpacity,
      transform: [
        { translateY: (1 - progress.value) * 14 },
        { scale: (0.96 + progress.value * 0.04) * depthScale },
      ],
    };
  });

  const elevationStyle = shadowTokenToStyle(shadows.shadowOverlay);
  const titleParts = toast.titleParts;

  const textBlock = (
    <View style={styles.textColumn}>
      {titleParts ? (
        <View
          accessible
          accessibilityLabel={toast.message}
          testID="toast-message"
          style={styles.structuredTitleRow}
        >
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.titleAffix, { color: colors.textPrimary }]}
          >
            {titleParts.prefix}
          </Text>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[typography.secondary, styles.titleTruncate, { color: colors.textPrimary }]}
          >
            {titleParts.truncate}
          </Text>
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.titleAffix, { color: colors.textPrimary }]}
          >
            {titleParts.suffix}
          </Text>
        </View>
      ) : (
        <Text
          testID="toast-message"
          numberOfLines={3}
          style={[typography.secondary, styles.messageText, { color: colors.textPrimary }]}
        >
          {toast.message}
        </Text>
      )}

      {toast.detail ? (
        <Text
          testID="toast-detail"
          numberOfLines={2}
          style={[typography.caption, styles.detailText, { color: colors.textSecondary }]}
        >
          {toast.detail}
        </Text>
      ) : null}
    </View>
  );

  const errorIcon =
    toast.tone === 'error' ? (
      <CircleAlert testID="toast-error-icon" size={17} color={colors.statusErr} strokeWidth={2} />
    ) : null;

  const dismissButton = (
    <Pressable
      testID="toast-dismiss"
      accessibilityRole="button"
      accessibilityLabel="Dismiss notice"
      hitSlop={8}
      onPress={() => closeToast(id)}
      style={({ pressed }) => [
        styles.dismissButton,
        {
          borderRadius: buttonRadius,
          backgroundColor: pressed ? colors.bgHover : 'transparent',
        },
      ]}
    >
      <X size={15} color={colors.textMuted} strokeWidth={2} />
    </Pressable>
  );

  return (
    <Animated.View
      testID="toast-item"
      pointerEvents={closing ? 'none' : 'auto'}
      accessibilityLiveRegion={toast.priority === 'high' ? 'assertive' : 'polite'}
      onTouchStart={() => pauseToastTimer(id)}
      onTouchEnd={() => resumeToastTimer(id)}
      onTouchCancel={() => resumeToastTimer(id)}
      style={[
        styles.card,
        isMultiAction ? styles.cardStacked : styles.cardInline,
        elevationStyle,
        {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderStrong,
          borderRadius: cardRadius,
          paddingVertical: spacing.sm,
          paddingLeft: spacing.md,
          paddingRight: isMultiAction ? spacing.sm : spacing.xs + 2,
          gap: spacing.sm,
          zIndex: stackIndex === 0 ? 3 : 2,
        },
        animatedStyle,
      ]}
    >
      {isMultiAction ? (
        <>
          <View style={[styles.headerRow, { gap: spacing.sm }]}>
            {errorIcon}
            {textBlock}
            {dismissButton}
          </View>
          <View testID="toast-actions" style={[styles.actionsRow, { gap: spacing.sm }]}>
            {resolvedActions.map((act, index) => {
              const isSecondary = act.tone === 'secondary';
              const actionTestId = act.id ? `toast-action-${act.id}` : `toast-action-${index}`;
              return (
                <Pressable
                  key={`${actionTestId}-${index}`}
                  testID={actionTestId}
                  accessibilityRole="button"
                  accessibilityLabel={act.label}
                  accessibilityState={{ disabled: toast.actionPending }}
                  disabled={toast.actionPending}
                  hitSlop={4}
                  onPress={() => triggerToastAction(id, index)}
                  style={({ pressed }) => [
                    styles.multiActionButton,
                    {
                      borderRadius: buttonRadius,
                      opacity: toast.actionPending ? 0.5 : 1,
                      backgroundColor:
                        pressed && !toast.actionPending
                          ? colors.bgHover
                          : isSecondary
                            ? 'transparent'
                            : colors.accentSoft,
                      borderColor: isSecondary ? colors.borderHairline : 'transparent',
                      borderWidth: isSecondary ? 1 : 0,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.secondary,
                      styles.actionLabel,
                      {
                        color: isSecondary ? colors.textSecondary : colors.accentText,
                      },
                    ]}
                  >
                    {act.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </>
      ) : (
        <>
          {errorIcon}
          {textBlock}
          {singleAction ? (
            <Pressable
              testID="toast-action"
              accessibilityRole="button"
              accessibilityLabel={singleAction.label}
              onPress={() => triggerToastAction(id, 0)}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[typography.secondary, styles.actionLabel, { color: colors.accentText }]}
              >
                {singleAction.label}
              </Text>
            </Pressable>
          ) : null}
          {dismissButton}
        </>
      )}
    </Animated.View>
  );
}

/**
 * Single global toast host for mobile (ADR-0038).
 *
 * Mounted once in `RootProviders`, renders imperative `showToast()` notices with
 * critically damped springs (respecting Reduced Motion), automatically clears
 * `BottomTabBar`, minimized composer bar, and `BulkActionBar` via
 * `BottomChromeInsetProvider`, and coordinates with `SwipeDismissSheet`'s modal
 * overlay host so toasts remain visible above native `<Modal>` sheets.
 */
export function ToastHost({
  reduceMotion,
  bottomGap = TOAST_BOTTOM_GAP,
  modalOverlay = false,
  testID = 'toast-host',
}: ToastHostProps) {
  const hostId = useId();
  const { theme, effectiveSurface } = useTheme();
  const insets = useContext(SafeAreaInsetsContext);
  const ancestorInset = useBottomChromeInset();
  const registeredInset = useRegisteredBottomChromeInset();
  const { toasts, overflowCount, activeHostId } = useSyncExternalStore(
    subscribeToasts,
    getToastStoreSnapshot,
    getToastStoreSnapshot,
  );

  useLayoutEffect(() => registerToastHost(hostId, { modalOverlay }), [hostId, modalOverlay]);

  // Announce every active toast once per `(id, revision)` on iOS (oldest to newest),
  // including toasts created in a burst that start queued in overflow.
  useEffect(() => {
    if (activeHostId !== hostId || Platform.OS !== 'ios') {
      return;
    }
    if (typeof AccessibilityInfo.announceForAccessibility !== 'function') {
      return;
    }
    for (let i = toasts.length - 1; i >= 0; i -= 1) {
      const toast = toasts[i]!;
      if (toast.closing || !consumeToastAnnouncement(toast.id, toast.revision)) {
        continue;
      }
      const resolvedActions =
        toast.actions && toast.actions.length > 0
          ? toast.actions
          : toast.action
            ? [toast.action]
            : [];
      const actionLabelsSummary =
        resolvedActions.length > 1
          ? `Actions: ${resolvedActions.map((act) => act.label).join(', ')}`
          : null;
      const announcement = [toast.message, toast.detail ?? null, actionLabelsSummary]
        .filter(Boolean)
        .join('. ');
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [activeHostId, hostId, toasts]);

  const visibleToasts = toasts.filter((toast) => !toast.limited);
  if (visibleToasts.length === 0 || activeHostId !== hostId) {
    return null;
  }

  // Inside a native <Modal> window, underlying shell tab/bulk bars are covered by
  // the modal backdrop, so clear only the modal window's own safe area + gap.
  const safeAreaBottom = insets?.bottom ?? 0;
  const bottomOffset = modalOverlay
    ? Math.max(0, safeAreaBottom) + Math.max(0, bottomGap)
    : resolveBottomChromeClearance({
        ancestorInset,
        registeredInset,
        safeAreaBottom,
        gap: bottomGap,
      });

  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;
  const peekRadius = effectiveSurface === 'flat' ? theme.radii.sm : theme.radii.lg;
  const peekElevationStyle = shadowTokenToStyle(theme.shadows.shadowOverlay);

  return (
    <View
      testID={testID}
      pointerEvents="box-none"
      style={[
        styles.host,
        {
          bottom: bottomOffset,
          paddingHorizontal: theme.spacing.md,
          gap: 6,
        },
      ]}
    >
      {visibleToasts.map((toast) => (
        <ToastCard key={toast.id} toast={toast} reduceMotionMode={reduceMotionMode} />
      ))}
      {overflowCount > 0 ? (
        <View
          testID="toast-stack-peek"
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[
            styles.stackPeek,
            peekElevationStyle,
            {
              backgroundColor: theme.colors.bgElevated,
              borderColor: theme.colors.borderStrong,
              borderRadius: peekRadius,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 990,
    flexDirection: 'column-reverse',
    alignItems: 'center',
  },
  stackPeek: {
    width: '91%',
    maxWidth: 382,
    height: 14,
    marginBottom: -14,
    borderWidth: 1,
    opacity: 0.72,
    zIndex: 1,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    minHeight: 44,
    borderWidth: 1,
  },
  cardInline: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  cardStacked: {
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  multiActionButton: {
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  textColumn: {
    flex: 1,
    minWidth: 0,
  },
  structuredTitleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    minWidth: 0,
  },
  titleAffix: {
    flexShrink: 0,
    fontWeight: '500',
  },
  titleTruncate: {
    flexShrink: 1,
    minWidth: 0,
    fontWeight: '500',
  },
  messageText: {
    fontWeight: '500',
  },
  detailText: {
    marginTop: 2,
  },
  actionButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  actionLabel: {
    fontWeight: '600',
  },
  dismissButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});
