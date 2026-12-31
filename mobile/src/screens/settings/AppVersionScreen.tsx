import * as Application from 'expo-application';
import * as Clipboard from 'expo-clipboard';
import { Copy, RefreshCw, RotateCw } from 'lucide-react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useOptionalWorkspaceSelector, type WorkspaceRuntimeSnapshot } from '@/core';
import {
  InlineNoticeBanner,
  showToast,
  SurfaceCard,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';
import {
  GuardedReloadConfirmSheet,
  useDogfoodOtaSnapshot,
  useGuardedUpdateReload,
  type DirtyDraftRegistry,
  type DogfoodOtaController,
  type DogfoodOtaSnapshot,
} from '@/updates';

export interface NativeAppVersionMetadata {
  readonly marketingVersion: string | null;
  readonly buildNumber: string | null;
}

export interface AppVersionScreenProps {
  /** Optional explicit OTA controller override (defaults to `WorkspaceRuntimeSnapshot.dogfoodOta`). */
  readonly dogfoodOtaController?: DogfoodOtaController | null;
  /** Optional explicit dirty-draft registry override for guarded reload tests. */
  readonly dirtyDraftRegistry?: DirtyDraftRegistry;
}

const SHORT_SHA_LENGTH = 7;
const SHORT_UPDATE_ID_LENGTH = 8;
const FINGERPRINT_PREFIX_LENGTH = 12;

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Reads marketing version and build number strictly from native app metadata
 * (`expo-application`), never from hardcoded config strings.
 */
export function readNativeAppVersionMetadata(): NativeAppVersionMetadata {
  return {
    marketingVersion: normalizeNonEmpty(Application.nativeApplicationVersion),
    buildNumber: normalizeNonEmpty(Application.nativeBuildVersion),
  };
}

/**
 * Formats a compact version subtitle suitable for the tablet Settings navigation row.
 */
export function formatAppVersionSummary(metadata: NativeAppVersionMetadata): string {
  if (metadata.marketingVersion && metadata.buildNumber) {
    return `${metadata.marketingVersion} (${metadata.buildNumber})`;
  }
  if (metadata.marketingVersion) {
    return metadata.marketingVersion;
  }
  if (metadata.buildNumber) {
    return `Build ${metadata.buildNumber}`;
  }
  return 'Version & build';
}

export function formatShortGitSha(sha: string | null | undefined): string | null {
  const normalized = normalizeNonEmpty(sha);
  if (!normalized) {
    return null;
  }
  return normalized.slice(0, SHORT_SHA_LENGTH).toLowerCase();
}

export function formatShortUpdateId(updateId: string | null | undefined): string | null {
  const normalized = normalizeNonEmpty(updateId);
  if (!normalized) {
    return null;
  }
  if (normalized.length <= SHORT_UPDATE_ID_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, SHORT_UPDATE_ID_LENGTH)}…`;
}

export function formatRuntimeFingerprintPrefix(
  runtimeVersion: string | null | undefined,
): string | null {
  const normalized = normalizeNonEmpty(runtimeVersion);
  if (!normalized) {
    return null;
  }
  return normalized.slice(0, FINGERPRINT_PREFIX_LENGTH);
}

interface DogfoodOtaDetailsProps {
  readonly controller: DogfoodOtaController;
  readonly snapshot: DogfoodOtaSnapshot;
  readonly dirtyDraftRegistry?: DirtyDraftRegistry;
}

/**
 * Mounted ONLY when `snapshot.enabled === true` (compile-time dogfood OTA builds).
 * Keeps public store builds completely free of OTA hooks, controls, and confirmation sheets.
 */
function DogfoodOtaDetails({ controller, snapshot, dirtyDraftRegistry }: DogfoodOtaDetailsProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [manualUpToDate, setManualUpToDate] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const guardedReload = useGuardedUpdateReload({
    controller,
    registry: dirtyDraftRegistry,
    confirmTestID: 'settings-app-version-reload-confirm',
  });

  const nativeShaLabel = formatShortGitSha(snapshot.nativeGitSha) ?? 'Unavailable';
  const liveShaLabel = snapshot.isEmbeddedLaunch
    ? 'Matches native'
    : (formatShortGitSha(snapshot.liveGitSha) ?? 'Unavailable');
  const copyableUpdateId =
    !snapshot.isEmbeddedLaunch && snapshot.activeUpdateId ? snapshot.activeUpdateId : null;
  const updateIdDisplay = copyableUpdateId
    ? (formatShortUpdateId(copyableUpdateId) ?? copyableUpdateId)
    : 'Embedded';
  const fingerprintPrefix =
    formatRuntimeFingerprintPrefix(snapshot.runtimeVersion) ?? 'Unavailable';

  const isChecking = snapshot.status === 'checking';
  const isDownloading = snapshot.status === 'downloading';
  const isBusyChecking = isChecking || isDownloading;
  const isUpdateReady = snapshot.status === 'ready';

  const pendingShortSha = formatShortGitSha(snapshot.pendingGitSha);
  const readySummary = snapshot.isRollbackPending
    ? 'Rollback to embedded build ready to apply'
    : pendingShortSha
      ? `Update ready (${pendingShortSha})`
      : 'Update ready to apply';

  const handleCopyUpdateId = useCallback(async () => {
    if (!copyableUpdateId) {
      return;
    }
    try {
      await Clipboard.setStringAsync(copyableUpdateId);
      showToast({ message: 'Update ID copied' });
    } catch {
      showToast({ message: 'Could not copy update ID', tone: 'error' });
    }
  }, [copyableUpdateId]);

  const handleCheckForUpdate = useCallback(async () => {
    if (isBusyChecking || guardedReload.busy) {
      return;
    }
    setManualUpToDate(false);
    const outcome = await controller.checkForUpdate({ force: true });
    if (!mountedRef.current) {
      return;
    }
    setManualUpToDate(outcome.kind === 'up_to_date');
  }, [controller, guardedReload.busy, isBusyChecking]);

  const dividerStyle = {
    borderTopColor: colors.borderHairline,
    paddingTop: spacing.sm,
  };

  return (
    <>
      <View style={[styles.metaRow, styles.rowDivider, dividerStyle]}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Native commit</Text>
        <Text
          testID="settings-app-version-native-sha"
          accessibilityLabel={
            snapshot.nativeGitSha
              ? `Native commit ${snapshot.nativeGitSha}`
              : 'Native commit unavailable'
          }
          style={[typography.mono, styles.tabular, { color: colors.textSecondary }]}
        >
          {nativeShaLabel}
        </Text>
      </View>

      <View style={[styles.metaRow, styles.rowDivider, dividerStyle]}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Live OTA commit</Text>
        <Text
          testID="settings-app-version-live-sha"
          accessibilityLabel={
            snapshot.isEmbeddedLaunch
              ? 'Live OTA commit matches native build'
              : snapshot.liveGitSha
                ? `Live OTA commit ${snapshot.liveGitSha}`
                : 'Live OTA commit unavailable'
          }
          style={[
            snapshot.isEmbeddedLaunch ? typography.secondary : typography.mono,
            styles.tabular,
            { color: colors.textSecondary },
          ]}
        >
          {liveShaLabel}
        </Text>
      </View>

      <View style={[styles.metaRow, styles.rowDivider, dividerStyle]}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Update ID</Text>
        <View style={[styles.valueWithAction, { gap: spacing.xs }]}>
          <Text
            testID="settings-app-version-update-id"
            style={[
              copyableUpdateId ? typography.mono : typography.secondary,
              styles.tabular,
              { color: colors.textSecondary },
            ]}
          >
            {updateIdDisplay}
          </Text>
          {copyableUpdateId ? (
            <Pressable
              testID="settings-app-version-copy-update-id"
              onPress={() => void handleCopyUpdateId()}
              accessibilityRole="button"
              accessibilityLabel="Copy update ID"
              style={({ pressed }) => [
                styles.inlineButton,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <Copy size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText }]}>Copy</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={[styles.metaRow, styles.rowDivider, dividerStyle]}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          Runtime fingerprint
        </Text>
        <Text
          testID="settings-app-version-fingerprint"
          accessibilityLabel={
            snapshot.runtimeVersion
              ? `Runtime fingerprint ${snapshot.runtimeVersion}`
              : 'Runtime fingerprint unavailable'
          }
          style={[typography.mono, styles.tabular, { color: colors.textSecondary }]}
        >
          {fingerprintPrefix}
        </Text>
      </View>

      <View style={[styles.controlsBlock, styles.rowDivider, dividerStyle, { gap: spacing.sm }]}>
        {snapshot.isEmergencyLaunch ? (
          <InlineNoticeBanner
            testID="settings-app-version-emergency-launch"
            tone="warning"
            compact
            message={
              snapshot.emergencyLaunchReason
                ? `Rolled back to embedded build after launch error: ${snapshot.emergencyLaunchReason}`
                : 'Rolled back to embedded build after a previous launch error.'
            }
          />
        ) : null}

        {snapshot.lastError ? (
          <InlineNoticeBanner
            testID="settings-app-version-error"
            tone="error"
            compact
            message={snapshot.lastError}
          />
        ) : null}

        {isUpdateReady ? (
          <Text
            testID="settings-app-version-check-status"
            style={[typography.caption, { color: colors.accentText }]}
          >
            {readySummary}
          </Text>
        ) : manualUpToDate && !snapshot.lastError && !isBusyChecking ? (
          <Text
            testID="settings-app-version-check-status"
            style={[typography.caption, { color: colors.textSecondary }]}
          >
            Up to date
          </Text>
        ) : null}

        <Pressable
          testID="settings-app-version-check-update"
          onPress={() => void handleCheckForUpdate()}
          disabled={isBusyChecking || guardedReload.busy}
          accessibilityRole="button"
          accessibilityLabel="Check for update"
          accessibilityState={{
            disabled: isBusyChecking || guardedReload.busy,
            busy: isBusyChecking,
          }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderStrong,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              opacity: isBusyChecking || guardedReload.busy ? 0.55 : 1,
            },
          ]}
        >
          {isBusyChecking ? (
            <ActivityIndicator size="small" color={colors.textPrimary} />
          ) : (
            <RefreshCw size={15} color={colors.textPrimary} strokeWidth={1.9} />
          )}
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {isDownloading
              ? 'Downloading update…'
              : isChecking
                ? 'Checking for update…'
                : 'Check for update'}
          </Text>
        </Pressable>

        {isUpdateReady ? (
          <Pressable
            testID="settings-app-version-reload-update"
            onPress={() => void guardedReload.requestReload()}
            disabled={guardedReload.busy}
            accessibilityRole="button"
            accessibilityLabel="Reload to apply update"
            accessibilityState={{ disabled: guardedReload.busy, busy: guardedReload.busy }}
            style={({ pressed }) => [
              styles.actionButton,
              {
                borderRadius: radii.sm,
                borderColor: colors.accent,
                backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                opacity: guardedReload.busy ? 0.6 : 1,
              },
            ]}
          >
            {guardedReload.busy ? (
              <ActivityIndicator size="small" color={colors.accentText} />
            ) : (
              <RotateCw size={15} color={colors.accentText} strokeWidth={1.9} />
            )}
            <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
              {guardedReload.isFlushing
                ? 'Saving changes before reload…'
                : guardedReload.busy
                  ? 'Reloading…'
                  : 'Reload to apply update'}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <GuardedReloadConfirmSheet {...guardedReload.confirmSheetProps} />
    </>
  );
}

const selectDogfoodOta = (snapshot: WorkspaceRuntimeSnapshot) => snapshot.dogfoodOta;

/**
 * User Settings -> App version (#1566):
 * - Always reads marketing version and build number from native app metadata (`expo-application`).
 * - Public store builds (`updates.enabled: false`) show version and build number only.
 * - OTA-enabled dogfood builds additionally show distinct native vs live OTA commit SHAs,
 *   copyable active update ID (or "Embedded"), runtime fingerprint prefix, manual update check,
 *   and shared guarded reload controls.
 */
export function AppVersionScreen({
  dogfoodOtaController: explicitController,
  dirtyDraftRegistry,
}: AppVersionScreenProps = {}) {
  const runtimeDogfoodOta = useOptionalWorkspaceSelector(selectDogfoodOta);
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const controller =
    explicitController !== undefined ? explicitController : (runtimeDogfoodOta ?? null);
  const otaSnapshot = useDogfoodOtaSnapshot(controller);
  const isDogfoodOtaEnabled = Boolean(controller && otaSnapshot?.enabled);
  const nativeMetadata = readNativeAppVersionMetadata();

  return (
    <WorkSurface testID="app-version-screen">
      <ScrollView
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <SurfaceSection title="App version" grouped testID="settings-app-version-section">
          <SurfaceCard isLast>
            <View style={[styles.stack, { gap: spacing.sm }]}>
              <View style={styles.metaRow}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Version</Text>
                <Text
                  testID="settings-app-version-marketing"
                  style={[typography.mono, styles.tabular, { color: colors.textSecondary }]}
                >
                  {nativeMetadata.marketingVersion ?? 'Unavailable'}
                </Text>
              </View>

              <View
                style={[
                  styles.metaRow,
                  styles.rowDivider,
                  { borderTopColor: colors.borderHairline, paddingTop: spacing.sm },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Build</Text>
                <Text
                  testID="settings-app-version-build"
                  style={[typography.mono, styles.tabular, { color: colors.textSecondary }]}
                >
                  {nativeMetadata.buildNumber ?? 'Unavailable'}
                </Text>
              </View>

              {isDogfoodOtaEnabled && controller && otaSnapshot ? (
                <DogfoodOtaDetails
                  controller={controller}
                  snapshot={otaSnapshot}
                  dirtyDraftRegistry={dirtyDraftRegistry}
                />
              ) : null}
            </View>
          </SurfaceCard>
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  stack: {
    width: '100%',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  rowDivider: {
    borderTopWidth: 1,
  },
  valueWithAction: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  inlineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 30,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  controlsBlock: {
    width: '100%',
  },
  actionButton: {
    minHeight: 42,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
});
