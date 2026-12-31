import type { OutpostApiClient } from '@outpost/api-client';
import React, { createContext, useContext, useEffect, useRef } from 'react';

import type {
  AuthSignOutController,
  OutpostAuthStore,
  PreFirstPaintAppearanceStore,
} from '../auth';
import type { FilesProviderController } from '../files-provider';
import type { DurableIntakeStore } from '../imports/intake-storage';
import type { ExternalIntentCoordinator } from '../navigation/external-intent-coordinator';
import type {
  LocalRemindersControllerHandle,
  NotificationTapRouter,
  PushManager,
} from '../notifications';
import type {
  PendingChangesEngine,
  PendingChangesRegistry,
  WaitingMailReminderController,
} from '../queue';
import type {
  AutomaticFileCache,
  DurableDriveStagingStore,
  DurableMailStagingStore,
  DurableNotesStagingStore,
  DurableWave2StagingStore,
  MobileStorage,
  OfflineNotesHydrator,
} from '../storage';
import type { DriveTransferManager } from '../screens/drive/drive-transfer-manager';
import type { AppLockController } from '../security/app-lock';
import type { DriveFolderSnapshotPublisher, ShareHandoffIngestor } from '../share-handoff';
import type { MobileSyncEngine } from '../sync';
import type { DogfoodOtaController } from '../updates';
import type {
  AuthSessionProvider,
  CoreRuntimeContextValue,
  ForegroundLifecycleContextValue,
  InstanceReachabilityState,
  TerminalWipeCoordinator,
} from './contracts';
import type { HostHttpScheduler } from './http';
import type {
  MobileUserProfile,
  StartupStorageError,
  StartupStorageErrorStage,
} from './runtime/types';

export type { MobileUserProfile, StartupStorageError, StartupStorageErrorStage };

export interface MobileRuntimeContextValue {
  readonly ready: boolean;
  readonly credentialsTemporarilyUnavailable: boolean;
  readonly authStore: OutpostAuthStore | null;
  readonly signOutController: AuthSignOutController | null;
  /**
   * Authenticated, refresh-capable, scheduler-backed foreground `fetch`
   * (`createRuntimeApiFetch`) shared by API calls and `AuthorizedImage`.
   */
  readonly apiFetch?: typeof fetch | null;
  /** Shared per-host HTTP concurrency limiter (`#1204`). */
  readonly httpScheduler?: HostHttpScheduler | null;
  readonly storage: MobileStorage | null;
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly notesHydrator?: OfflineNotesHydrator | null;
  readonly driveTransferManager?: DriveTransferManager | null;
  readonly mailStagingStore?: DurableMailStagingStore | null;
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly driveStagingStore?: DurableDriveStagingStore | null;
  readonly syncEngine: MobileSyncEngine | null;
  readonly queueEngine: PendingChangesEngine | null;
  readonly queueRegistry: PendingChangesRegistry | null;
  readonly waitingMailReminder?: WaitingMailReminderController | null;
  readonly pushManager?: PushManager | null;
  readonly tapRouter?: NotificationTapRouter | null;
  readonly externalIntentCoordinator?: ExternalIntentCoordinator | null;
  readonly intakeStore?: DurableIntakeStore | null;
  readonly driveFolderSnapshotPublisher?: DriveFolderSnapshotPublisher | null;
  readonly shareHandoffIngestor?: ShareHandoffIngestor | null;
  readonly filesProvider?: FilesProviderController | null;
  readonly appLock?: AppLockController | null;
  readonly dogfoodOta?: DogfoodOtaController | null;
  readonly localReminders?: LocalRemindersControllerHandle | null;
  readonly appearanceCache: PreFirstPaintAppearanceStore | null;
  readonly userProfile: MobileUserProfile | null;
  readonly refreshUserProfile: () => Promise<boolean>;
  readonly retryCredentialUnlock: () => Promise<void>;
  /** Active signed-in startup/storage failure (null once local storage opens cleanly). */
  readonly startupStorageError?: StartupStorageError | null;
  /** Recorded startup/storage failures for the current session, surfaced in Dev Diagnostics. */
  readonly startupStorageErrors?: readonly StartupStorageError[];
  /** True while a manual Retry of signed-in storage startup is in progress. */
  readonly retryingStartupStorage?: boolean;
  /** Retries opening local storage and starting the signed-in session (#1308). */
  readonly retryStartupStorage?: () => void;
}

export const CoreRuntimeContext = createContext<CoreRuntimeContextValue | null>(null);

export const MobileRuntimeContext = createContext<MobileRuntimeContextValue | null>(null);

/**
 * Tracks an explicit legacy `<MobileRuntimeProvider>` mount separately from
 * `<WorkspaceRuntimeProvider>`'s internal shim bridge so hooks inside
 * `<WorkspaceRuntimeProvider>` detect nested legacy test overrides without
 * subscribing to the bridge's per-snapshot updates.
 */
export const LegacyMobileOverrideContext = createContext<MobileRuntimeContextValue | null>(null);

export interface MobileRuntimeProviderProps {
  readonly value: MobileRuntimeContextValue;
  readonly children: React.ReactNode;
}

export function MobileRuntimeProvider({ value, children }: MobileRuntimeProviderProps) {
  return (
    <MobileRuntimeContext.Provider value={value}>
      <LegacyMobileOverrideContext.Provider value={value}>
        {children}
      </LegacyMobileOverrideContext.Provider>
    </MobileRuntimeContext.Provider>
  );
}

export function useOptionalMobileRuntime(): MobileRuntimeContextValue | null {
  return useContext(MobileRuntimeContext);
}

export function useMobileRuntime(): MobileRuntimeContextValue {
  const ctx = useContext(MobileRuntimeContext);
  if (!ctx) {
    throw new Error('useMobileRuntime must be used within MobileRuntimeProvider');
  }
  return ctx;
}

export function useCoreRuntime(): CoreRuntimeContextValue {
  const ctx = useContext(CoreRuntimeContext);
  if (!ctx) {
    throw new Error('useCoreRuntime must be used within RootProviders');
  }
  return ctx;
}

export function useOptionalCoreRuntime(): CoreRuntimeContextValue | null {
  return useContext(CoreRuntimeContext);
}

export function useAuthSession(): AuthSessionProvider {
  return useCoreRuntime().authSession;
}

export function useOutpostApiClient(): OutpostApiClient | null {
  return useCoreRuntime().apiClient;
}

export function useTerminalWipe(): TerminalWipeCoordinator {
  return useCoreRuntime().terminalWipe;
}

export function useForegroundLifecycle(): ForegroundLifecycleContextValue {
  return useCoreRuntime().foregroundLifecycle;
}

export function useForegroundEffect(handlers: {
  readonly onForeground?: () => void;
  readonly onBackground?: () => void;
}): void {
  const { subscribe } = useForegroundLifecycle();
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    return subscribe((next) => {
      if (next === 'foreground') {
        handlersRef.current.onForeground?.();
      } else {
        handlersRef.current.onBackground?.();
      }
    });
  }, [subscribe]);
}

export function useInstanceReachability(): InstanceReachabilityState {
  return useCoreRuntime().reachability;
}
