import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import type { OutpostAuthStore } from '../../auth/store';
import type { PreFirstPaintAppearanceStore } from '../../auth/wipe';
import type { FilesProviderController } from '../../files-provider/controller';
import type { DurableIntakeStore } from '../../imports/intake-storage';
import type { LocalRemindersControllerHandle } from '../../notifications/local-reminders-seam';
import type { PushManager } from '../../notifications/push-manager';
import type { BackgroundTaskResultCode } from '../../queue/background-mail-send';
import type {
  BackgroundRefreshTrigger,
  PushNewMailWakePayload,
} from '../../queue/background-refresh';
import type { PendingChangesEngine } from '../../queue/engine';
import type { PendingChangesRegistry } from '../../queue/types';
import type { WaitingMailReminderController } from '../../queue/waiting-reminder';
import type { AppLockController } from '../../security/app-lock';
import type { DriveFolderSnapshotPublisher } from '../../share-handoff/drive-folder-snapshot';
import type { AutomaticFileCache } from '../../storage/automatic-file-cache';
import type { DurableDriveStagingStore } from '../../storage/durable-drive-staging';
import type { DurableNotesStagingStore } from '../../storage/durable-notes-staging';
import type { DurableMailStagingStore } from '../../storage/durable-staging';
import type { DurableWave2StagingStore } from '../../storage/durable-wave2-staging';
import type { MobileStorage } from '../../storage/storage';
import type { MobileSyncEngine } from '../../sync/engine';
import type { DogfoodOtaController } from '../../updates/dogfood-ota-controller';
import type {
  AppTooOldDetails,
  AuthSessionState,
  ForegroundAppState,
  InstanceReachabilityState,
  SignedOutReason,
} from '../contracts';
import type { CreateAppStoresFn, MobileAppStores, WorkspaceScope } from './app-stores';
import type { RuntimeDriveTransferManager, UiShellPort } from './ports';

export type {
  AppPreferencesSnapshot,
  AppStoresStorage,
  AuthenticatedHttpTransport,
  CreateAppStoresContext,
  CreateAppStoresFn,
  MobileAppStores,
  SessionTeardownCallback,
  WorkspaceScope,
} from './app-stores';

/**
 * Signed-in scope where `userId` may still be `null` on first sign-in until
 * `/api/v1/me` resolves.
 */
export interface PartialWorkspaceScope {
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly userId: string | null;
}

export type StartupStorageErrorStage = 'boot' | 'open_storage' | 'session_start';

export interface StartupStorageError {
  readonly message: string;
  readonly code?: string;
  readonly stage: StartupStorageErrorStage;
  readonly occurredAt: string;
  readonly attemptCount: number;
}

export interface MobileUserProfile {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly displayName: string;
  readonly isAdmin: boolean;
  readonly photoEtag?: string | null;
  /** Locally cached data URI for offline / cold-start avatar rendering. */
  readonly photoDataUri?: string | null;
}

/**
 * Layer 2 of the 3-layer runtime state boundary.
 * Present across `signed_in_hydrating`, `storage_error`, and `ready` — requires only
 * sign-in/boot and never open SQLite, so online reads and UI stay functional while
 * storage hydrates or under the `storage_error` recovery banner.
 */
export interface SignedInSession {
  readonly scope: PartialWorkspaceScope;
  readonly apiClient: OutpostApiClient;
  readonly apiFetch: typeof fetch;
  /**
   * Refreshes an expired access token on HTTP 401 without exposing
   * `AuthSignOutController` on the public surface (used by `AuthorizedImage`).
   */
  readonly refreshAccessTokenOn401: (staleAccessToken?: string | null) => Promise<string | null>;
  readonly userProfile: MobileUserProfile | null;
  readonly queueRegistry: PendingChangesRegistry;
  readonly intakeStore: DurableIntakeStore;
  readonly driveFolderSnapshotPublisher: DriveFolderSnapshotPublisher;
}

/**
 * Layer 3 of the 3-layer runtime state boundary.
 * Strictly storage-backed signed-in handles, guaranteed non-null iff `phase.kind === 'ready'`.
 */
export interface ActiveWorkspace {
  readonly scope: WorkspaceScope;
  readonly storage: MobileStorage;
  readonly automaticFileCache: AutomaticFileCache;
  readonly driveTransferManager: RuntimeDriveTransferManager;
  readonly mailStagingStore: DurableMailStagingStore;
  readonly wave2StagingStore: DurableWave2StagingStore;
  readonly notesStagingStore: DurableNotesStagingStore;
  readonly driveStagingStore: DurableDriveStagingStore;
  readonly syncEngine: MobileSyncEngine;
  readonly queueEngine: PendingChangesEngine;
  readonly stores: MobileAppStores;
  /** Late-attaching handle wired strictly after `queueEngine.start()`. */
  readonly waitingMailReminder: WaitingMailReminderController | null;
  /** Late-attaching reactive Push Relay controller. */
  readonly pushManager: PushManager | null;
  /** Late-attaching reactive local reminders controller (throwing factory isolated). */
  readonly localReminders: LocalRemindersControllerHandle | null;
}

/**
 * Exhaustive 7-state discriminated Workspace lifecycle phase.
 */
export type WorkspacePhase =
  | { readonly kind: 'booting' }
  | { readonly kind: 'locked_credentials' }
  | { readonly kind: 'signed_out'; readonly reason: SignedOutReason }
  | ({ readonly kind: 'app_too_old'; readonly instanceUrl: string } & AppTooOldDetails)
  | {
      readonly kind: 'signed_in_hydrating';
      readonly scope: PartialWorkspaceScope;
      readonly session: SignedInSession;
    }
  | {
      readonly kind: 'storage_error';
      readonly scope: WorkspaceScope;
      readonly session: SignedInSession;
      readonly error: StartupStorageError;
    }
  | {
      readonly kind: 'ready';
      readonly scope: WorkspaceScope;
      readonly session: SignedInSession;
      readonly workspace: ActiveWorkspace;
    };

/**
 * Layer 1 of the 3-layer runtime state boundary — always present across every phase.
 */
export interface WorkspaceRuntimeSnapshot {
  readonly phase: WorkspacePhase;
  /** `true` once cold-launch splash is released (`phase.kind !== 'booting'`). */
  readonly splashReleased: boolean;
  readonly authState: AuthSessionState;
  readonly authStore: OutpostAuthStore | null;
  readonly reachability: InstanceReachabilityState;
  readonly foregroundState: ForegroundAppState;
  /** Bounded (`<= 10`) startup/storage failure history for Dev Diagnostics. */
  readonly startupStorageErrors: readonly StartupStorageError[];
  readonly retryingStartupStorage: boolean;
  readonly appLock: AppLockController | null;
  readonly dogfoodOta: DogfoodOtaController | null;
  readonly appearanceCache: PreFirstPaintAppearanceStore | null;
  readonly filesProvider: FilesProviderController | null;
  /** Non-null in `signed_in_hydrating`, `storage_error`, and `ready`. */
  readonly signedInSession: SignedInSession | null;
  /** Non-null iff `phase.kind === 'ready'`. */
  readonly activeWorkspace: ActiveWorkspace | null;
}

export interface BackgroundWakeRequest {
  readonly trigger: BackgroundRefreshTrigger;
  readonly pushWake?: PushNewMailWakePayload | null;
  readonly signal?: AbortSignal;
  /**
   * Registers an OS expiration callback immediately at queue time so queued wakes
   * abort cleanly if the OS terminates the background window before they run.
   */
  readonly onRegisterExpiry?: (cancel: () => void) => () => void;
}

export type BackgroundWakeOutcome =
  | 'completed'
  | 'deferred_to_foreground'
  | 'skipped'
  | 'aborted'
  | 'failed';

export interface BackgroundWakeResult {
  readonly resultCode: BackgroundTaskResultCode;
  readonly outcome: BackgroundWakeOutcome;
}

/**
 * Configuration options for `createMobileWorkspaceRuntime(ports, options)`.
 * Intentionally carries zero `enable*` boolean kill-switches or test overrides.
 */
export interface CreateMobileWorkspaceRuntimeOptions {
  /** Cold-launch splash hydration cap in milliseconds (default `1500`). */
  readonly coldLaunchHydrationTimeoutMs?: number;
  /** Initial exponential backoff delay in milliseconds for `/api/v1/me` profile retry (default `2000`). */
  readonly profileRetryInitialDelayMs?: number;
  /** Wave 3 `#1506` per-App read-through stores factory (defaults to `createDefaultMobileAppStores`). */
  readonly createAppStores?: CreateAppStoresFn;
  /** Optional observer notified when a per-run `DiskFullGuard` trips on disk-full cache writes. */
  readonly onDiskFull?: (error: unknown) => void;
  /** Optional pre-constructed foreground `QueryClient` (otherwise created and owned by the runtime). */
  readonly queryClient?: QueryClient;
}

/**
 * Framework-free Mobile Workspace Runtime public interface.
 */
export interface MobileWorkspaceRuntime {
  attachForeground(uiShell: UiShellPort): () => void;
  runBackgroundWake(request: BackgroundWakeRequest): Promise<BackgroundWakeResult>;
  getQueryClient(): QueryClient;
  getSnapshot(): WorkspaceRuntimeSnapshot;
  subscribe(listener: () => void): () => void;
  signOut(): Promise<void>;
  refreshUserProfile(): Promise<boolean>;
  retryCredentialUnlock(): Promise<void>;
  retryStartupStorage(): void;
  dispose(): Promise<void>;
}
