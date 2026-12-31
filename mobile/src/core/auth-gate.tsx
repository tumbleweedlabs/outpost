import { Lock } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalAuthStore } from '../auth';
import { AppTooOldScreen } from '../screens/auth/CompatibilityBlockScreen';
import { SignInFlowScreen } from '../screens/auth/SignInFlowScreen';
import { UnreadableCredentialsScreen } from '../screens/auth/UnreadableCredentialsScreen';
import { useTheme } from '../theme';
import type { AuthSessionState } from './contracts';
import { useWorkspaceRuntime, useWorkspaceSelector } from './runtime-react';

export interface AuthGateProps {
  readonly children: React.ReactNode;
  /** Optional element rendered while startup wipe recovery & auth bootstrap run. */
  readonly loadingFallback?: React.ReactNode;
}

function CredentialsLockedScreen({ onRetry }: { readonly onRetry: () => void }) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  return (
    <View
      testID="auth-temporarily-unavailable-screen"
      style={[
        styles.lockedRoot,
        { backgroundColor: colors.bgCanvas, paddingHorizontal: spacing.lg, gap: spacing.md },
      ]}
    >
      <Lock size={24} color={colors.textSecondary} strokeWidth={1.85} />
      <Text style={[typography.heading, { color: colors.textPrimary, textAlign: 'center' }]}>
        Unlock your device to continue
      </Text>
      <Text style={[typography.secondary, { color: colors.textSecondary, textAlign: 'center' }]}>
        Your saved Outpost sign-in is protected while the device is locked. Unlock your device and
        try again — your local data is untouched.
      </Text>
      <Pressable
        testID="auth-retry-unlock-button"
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel="Try again"
        style={({ pressed }) => [
          styles.retryButton,
          {
            borderColor: colors.borderStrong,
            backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
          },
        ]}
      >
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Try again</Text>
      </Pressable>
    </View>
  );
}

/**
 * Root authentication & compatibility route gate (#1047, ADR-0036, ADR-0037):
 * - `loading` / bootstrapping -> `loadingFallback` (splash screen stays up)
 * - `temporarily_unavailable` (locked before first unlock) -> `CredentialsLockedScreen` (never replaces valid sign-in)
 * - `signed_out` (`unreadable_credentials`) -> `UnreadableCredentialsScreen` -> `SignInFlowScreen`
 * - `signed_out` (all other reasons) -> `SignInFlowScreen`
 * - `app_too_old` -> `AppTooOldScreen` (preserving local data untouched!)
 * - `signed_in` -> main six-App shell (`children`)
 */
export function AuthGate({ children, loadingFallback = null }: AuthGateProps) {
  const runtime = useWorkspaceRuntime();
  const splashReleased = useWorkspaceSelector((s) => s.splashReleased);
  const phaseKind = useWorkspaceSelector((s) => s.phase.kind);
  const state = useWorkspaceSelector((s) => s.authState);
  const runtimeAuthStore = useWorkspaceSelector((s) => s.authStore);
  const contextAuthStore = useOptionalAuthStore();
  const authStore = runtimeAuthStore ?? contextAuthStore;

  const [acknowledgedState, setAcknowledgedState] = useState<AuthSessionState | null>(null);

  const isUnreadable = state.status === 'signed_out' && state.reason === 'unreadable_credentials';
  const acknowledgedUnreadable = isUnreadable && acknowledgedState === state;

  if (!splashReleased) {
    return <>{loadingFallback}</>;
  }

  if (phaseKind === 'locked_credentials') {
    return (
      <CredentialsLockedScreen
        onRetry={() => {
          void runtime.retryCredentialUnlock();
        }}
      />
    );
  }

  if (state.status === 'loading') {
    return <>{loadingFallback}</>;
  }

  if (state.status === 'app_too_old') {
    return (
      <AppTooOldScreen
        instanceUrl={state.instanceUrl || undefined}
        serverVersion={state.serverVersion}
        minMobileProtocolRevision={state.minMobileProtocolRevision}
        onRetry={() => {
          if (authStore) {
            void authStore.refreshSession({ force: true });
          }
        }}
      />
    );
  }

  if (state.status === 'signed_out') {
    if (isUnreadable && !acknowledgedUnreadable) {
      return (
        <UnreadableCredentialsScreen
          onSignInAgain={() => {
            setAcknowledgedState(state);
          }}
        />
      );
    }
    return <SignInFlowScreen store={authStore} />;
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  lockedRoot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryButton: {
    minHeight: 42,
    paddingHorizontal: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
