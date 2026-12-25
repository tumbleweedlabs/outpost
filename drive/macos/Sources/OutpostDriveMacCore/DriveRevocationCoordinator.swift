import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore

public struct UnconfirmedRevocationDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let reason: String
  public let protocolRevision: Int
  public let recordedAt: String

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case reason
    case protocolRevision = "protocol_revision"
    case recordedAt = "recorded_at"
  }

  public init(
    schemaVersion: Int = UnconfirmedRevocationDocument.supportedSchemaVersion,
    reason: String,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    recordedAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.reason = reason
    self.protocolRevision = protocolRevision
    self.recordedAt = recordedAt
  }
}

public enum DriveAccountReconciliationError: Error, Equatable, LocalizedError, Sendable {
  case differentAccountAlreadySignedIn(existing: OutpostDriveAccountKey)

  public var errorDescription: String? {
    switch self {
    case .differentAccountAlreadySignedIn(let existing):
      return "Already signed in as '\(existing.userId)' on \(existing.instanceUrl). Complete manual sign-out before signing in as a different user."
    }
  }
}

public enum DriveRevocationOutcome: Equatable, Sendable {
  case wiped(reason: String?)
  case locked(
    account: OutpostDriveAccountKey?,
    reason: String?,
    preservedDirtyPath: String?,
    dirtyFileCount: Int
  )
  case tokenStillValid
  case deferredAppTooOld(minProtocolRevision: Int?)
  case deferredTransientError(String)
  case alreadySignedOut
  case failed(String)
}

public struct DriveSignInReconciliation: Equatable, Sendable {
  public let unlockedSameUser: Bool
  public let completedPendingWipe: Bool
  public let wipedDifferentLockedAccount: OutpostDriveAccountKey?
  public let preservedDirtyPath: String?

  public init(
    unlockedSameUser: Bool = false,
    completedPendingWipe: Bool = false,
    wipedDifferentLockedAccount: OutpostDriveAccountKey? = nil,
    preservedDirtyPath: String? = nil
  ) {
    self.unlockedSameUser = unlockedSameUser
    self.completedPendingWipe = completedPendingWipe
    self.wipedDifferentLockedAccount = wipedDifferentLockedAccount
    self.preservedDirtyPath = preservedDirtyPath
  }
}

/// Self-sufficient lock-vs-wipe revocation teardown coordinator usable directly from
/// `Outpost Drive.app`, `outpost-drive` CLI, AND sandboxed `OutpostDriveFileProvider.appex`
/// when the companion menu-bar app is closed (`APPLICATION_EXTENSION_API_ONLY: YES`).
public final class DriveRevocationCoordinator: @unchecked Sendable {
  public let layout: OutpostDriveAppGroupLayout
  public let authStore: OutpostAuthStoreCore
  public let domainController: DriveDomainLifecycleController
  public let controlStateStore: ControlStateStore
  public let statusSnapshotStore: StatusSnapshotStore
  public let diagnosticsSnapshotStore: DiagnosticsSnapshotStore
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let trashHoldStore: TrashHoldStore
  public let conflictResolutionIntentStore: ConflictResolutionIntentStore
  public let shareLinkHandoffStore: ShareLinkHandoffStore
  public let openUIRequestStore: OpenUIRequestStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let fileProviderStateStore: FileProviderStateStore
  public let dirtyFilter: PreservedDirtyDataFilter

  private let teardownLock: CrossProcessAsyncFileLock
  private let unconfirmedRevocationStore: AtomicAppGroupJSONStore<UnconfirmedRevocationDocument>
  private let signOutHoldStore: AtomicAppGroupJSONStore<SignOutDirtyHoldDocument>
  private let refreshQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.revocation-refresh",
    attributes: .concurrent
  )
  private let clock: @Sendable () -> Date

  public init(
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    domainController: DriveDomainLifecycleController,
    controlStateStore: ControlStateStore? = nil,
    statusSnapshotStore: StatusSnapshotStore? = nil,
    diagnosticsSnapshotStore: DiagnosticsSnapshotStore? = nil,
    availableOfflineMarksStore: AvailableOfflineMarksStore? = nil,
    trashHoldStore: TrashHoldStore? = nil,
    conflictResolutionIntentStore: ConflictResolutionIntentStore? = nil,
    shareLinkHandoffStore: ShareLinkHandoffStore? = nil,
    openUIRequestStore: OpenUIRequestStore? = nil,
    conflictHandoffStore: FileProviderConflictHandoffStore? = nil,
    fileProviderStateStore: FileProviderStateStore? = nil,
    dirtyFilter: PreservedDirtyDataFilter? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.layout = layout
    self.authStore = authStore
    self.domainController = domainController
    self.controlStateStore = controlStateStore ?? ControlStateStore(layout: layout)
    self.statusSnapshotStore = statusSnapshotStore ?? StatusSnapshotStore(layout: layout)
    self.diagnosticsSnapshotStore = diagnosticsSnapshotStore ?? DiagnosticsSnapshotStore(layout: layout)
    self.availableOfflineMarksStore = availableOfflineMarksStore ?? AvailableOfflineMarksStore(layout: layout)
    self.trashHoldStore = trashHoldStore ?? TrashHoldStore(layout: layout)
    self.conflictResolutionIntentStore = conflictResolutionIntentStore ?? ConflictResolutionIntentStore(layout: layout)
    self.shareLinkHandoffStore = shareLinkHandoffStore ?? ShareLinkHandoffStore(layout: layout)
    self.openUIRequestStore = openUIRequestStore ?? OpenUIRequestStore(layout: layout)
    self.conflictHandoffStore = conflictHandoffStore ?? FileProviderConflictHandoffStore(
      rootDirectoryURL: layout.fileProviderConflictsDirectoryURL
    )
    self.fileProviderStateStore = fileProviderStateStore ?? FileProviderStateStore(
      rootDirectoryURL: layout.fileProviderStateDirectoryURL
    )
    self.dirtyFilter = dirtyFilter ?? PreservedDirtyDataFilter(layout: layout, clock: clock)
    self.teardownLock = CrossProcessAsyncFileLock(lockFileURL: layout.accountTeardownLockURL)
    self.unconfirmedRevocationStore = AtomicAppGroupJSONStore(
      fileURL: layout.unconfirmedRevocationURL,
      lockFileURL: layout.lockURL(named: "unconfirmed-revocation")
    )
    self.signOutHoldStore = AtomicAppGroupJSONStore(
      fileURL: layout.signOutDirtyHoldURL,
      lockFileURL: layout.lockURL(named: "sign-out-dirty-hold")
    )
    self.clock = clock
  }

  public func pendingUnconfirmedRevocation() -> UnconfirmedRevocationDocument? {
    unconfirmedRevocationStore.read()
  }

  /// Handles an online SSE `event: auth.revoked`:
  /// 1. Persists a durable `UnconfirmedRevocationDocument` and immediately calls
  ///    `disconnect(reason:options:[.temporary])` to pause File Provider callbacks before
  ///    confirming with the server (`supportsSyncingTrash = false` enforced).
  /// 2. Confirms `revocation_action` via `POST /api/v1/oauth/token` off Swift's cooperative pool.
  /// 3. Executes `wipe` or `lock` teardown once confirmed; reconnects & clears the unconfirmed
  ///    marker if the token proved still valid; preserves the unconfirmed marker on transient
  ///    failures or `426 app_too_old` so recovery retries cleanly without wiping.
  public func handleOnlineAuthRevoked(
    reason: String,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    deviceName: String? = nil,
    appVersion: String? = nil
  ) async -> DriveRevocationOutcome {
    do {
      return try await teardownLock.withLock {
        await self.handleOnlineAuthRevokedLocked(
          reason: reason,
          protocolRevision: protocolRevision,
          deviceName: deviceName,
          appVersion: appVersion
        )
      }
    } catch {
      return .failed("Failed to acquire account teardown lock: \(error.localizedDescription)")
    }
  }

  /// Standalone entrypoint callable from `.appex`, `.app`, or CLI to finish any durably
  /// persisted `PendingRevocationMarker` OR retry any `UnconfirmedRevocationDocument`
  /// left behind by a transient network failure or crash mid-teardown.
  public func executePendingRevocationIfNeeded() async -> DriveRevocationOutcome? {
    do {
      return try await teardownLock.withLock {
        await self.executePendingRevocationIfNeededLocked()
      }
    } catch {
      return .failed("Failed to acquire account teardown lock: \(error.localizedDescription)")
    }
  }

  /// Standalone confirmed revocation teardown callable directly from `.appex` when the
  /// companion menu-bar app is closed.
  public func executeConfirmedTeardown(
    action: DriveRevocationAction,
    reason: String?,
    account: OutpostDriveAccountKey? = nil,
    fallbackInstanceUrl: String? = nil,
    knownSyncedSHA256ByRelativePath: [String: String] = [:]
  ) async -> DriveRevocationOutcome {
    do {
      return try await teardownLock.withLock {
        await self.executeConfirmedTeardownLocked(
          action: action,
          reason: reason,
          account: account,
          fallbackInstanceUrl: fallbackInstanceUrl,
          knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
        )
      }
    } catch {
      return .failed("Failed to acquire account teardown lock: \(error.localizedDescription)")
    }
  }

  /// Reconciles any pending revocation marker and account state when `signingInAccount`
  /// completes OAuth sign-in (`user_id` verified via `GET /api/v1/me/capabilities`):
  /// - Rejects switching to a different User while an unlocked account is currently signed in
  ///   (requiring safe manual sign-out first so local edits/state never mix).
  /// - Same `(instance_url, user_id)` unlocks while preserving `Available Offline` marks,
  ///   unresolved conflicts, AND keeping the `preservedDirtyPath` restore pointer persisted
  ///   until explicitly cleared via `clearPreservedDirtyRestorePointer()`.
  /// - Different `(instance_url, user_id)` completely wipes the prior locked account's marks,
  ///   conflicts, and preserved dirty folders before unlocking.
  public func reconcileAccountOnSignIn(
    _ signingInAccount: OutpostDriveAccountKey
  ) async throws -> DriveSignInReconciliation {
    try await teardownLock.withLock {
      var completedPendingWipe = false

      // 1. Drain any unprocessed pending revocation marker first (otherwise OutpostAuthStoreCore
      //    rightly blocks `saveCredentials`).
      switch self.authStore.readPendingRevocationMarkerStatus() {
      case .none:
        break
      case .present(let marker):
        let markerAccount = marker.userId.map {
          OutpostDriveAccountKey(instanceUrl: marker.instanceUrl, userId: $0)
        }
        let outcome = await self.executeConfirmedTeardownLocked(
          action: marker.action,
          reason: marker.message ?? marker.errorCode,
          account: markerAccount,
          fallbackInstanceUrl: marker.instanceUrl
        )
        if case .failed(let detail) = outcome {
          throw AuthStoreError.markerWriteFailed(detail)
        }
        if marker.action == .wipe {
          completedPendingWipe = true
        }
      case .corrupted(let detail):
        throw AuthStoreError.pendingRevocationCorrupted(detail)
      }

      // 2. Check for an unlocked, currently signed-in DIFFERENT account (must sign out first!).
      let existingControl = try self.controlStateStore.loadChecked()
      let isLocked = existingControl?.lockState.isLocked == true
      if !isLocked {
        if let activeAccount = self.captureCurrentAccountKey(), activeAccount != signingInAccount {
          throw DriveAccountReconciliationError.differentAccountAlreadySignedIn(existing: activeAccount)
        }
        // Clear any leftover unconfirmed revocation marker when the same user re-authenticates cleanly.
        try? self.unconfirmedRevocationStore.clear()
        return DriveSignInReconciliation(
          unlockedSameUser: false,
          completedPendingWipe: completedPendingWipe,
          wipedDifferentLockedAccount: nil,
          preservedDirtyPath: existingControl?.lockState.preservedDirtyPath
        )
      }

      // 3. Reconcile locked account: same user unlocks; different user wipes cleanly.
      let lock = existingControl!.lockState
      let lockedAccount: OutpostDriveAccountKey? = {
        guard let inst = lock.instanceUrl, let uid = lock.userId, !inst.isEmpty, !uid.isEmpty else {
          return nil
        }
        return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
      }()

      let now = OutpostISO8601.format(self.clock())
      if let lockedAccount, lockedAccount == signingInAccount {
        // Same `(instance_url, user_id)` -> unlock cleanly, keeping `preservedDirtyPath` +
        // bookmark persisted until the caller finishes restoring them!
        try self.controlStateStore.setLockState(
          DriveAccountLockState(
            isLocked: false,
            instanceUrl: lock.instanceUrl,
            userId: lock.userId,
            reason: nil,
            preservedDirtyPath: lock.preservedDirtyPath,
            preservedDirtyBookmarkBase64: lock.preservedDirtyBookmarkBase64,
            lockedAt: nil
          ),
          now: now
        )
        try? self.unconfirmedRevocationStore.clear()
        return DriveSignInReconciliation(
          unlockedSameUser: true,
          completedPendingWipe: completedPendingWipe,
          wipedDifferentLockedAccount: nil,
          preservedDirtyPath: lock.preservedDirtyPath
        )
      }

      // Different user (or unknown locked identity) -> wipe all locked account state cleanly.
      try self.dirtyFilter.removePreservedFolder(
        atPath: lock.preservedDirtyPath,
        bookmarkBase64: lock.preservedDirtyBookmarkBase64
      )
      try self.removeSignOutHoldFolderIfPresent()
      try self.dirtyFilter.clearAllStagedDirtyFolders()
      try self.clearAllDurableStoresExceptCustomCA()
      try self.controlStateStore.setLockState(DriveAccountLockState(isLocked: false), now: now)
      try? self.unconfirmedRevocationStore.clear()

      return DriveSignInReconciliation(
        unlockedSameUser: false,
        completedPendingWipe: completedPendingWipe,
        wipedDifferentLockedAccount: lockedAccount,
        preservedDirtyPath: nil
      )
    }
  }

  /// Copies all preserved dirty files back into `mountpointURL` after a same-user unlock
  /// or cancelled sign-out, preserving relative paths (and using non-clobbering
  /// `<name> (Restored <YYYY-MM-DD>).<ext>` names on collision).
  ///
  /// Verifies every restored file before clearing the preserved-dirty folder and pointer
  /// in `ControlStateStore`. If any copy or verification fails (or `mountpointURL` is not
  /// yet ready on disk), throws without deleting any preserved files or clearing the pointer.
  @discardableResult
  public func restorePreservedDirtyFiles(
    intoMountpoint mountpointURL: URL
  ) async throws -> PreservedDirtyRestoreResult {
    try await teardownLock.withLock {
      guard let existing = try self.controlStateStore.loadChecked() else {
        return PreservedDirtyRestoreResult(restoredRelativePaths: [], remainingPreservedPath: nil)
      }
      let lock = existing.lockState
      guard !lock.isLocked else {
        throw PreservedDirtyRestoreError.accountLocked
      }
      let hasPointer = (lock.preservedDirtyPath?.isEmpty == false)
        || (lock.preservedDirtyBookmarkBase64?.isEmpty == false)
      guard hasPointer else {
        return PreservedDirtyRestoreResult(restoredRelativePaths: [], remainingPreservedPath: nil)
      }

      let restoredPaths = try self.dirtyFilter.restorePreservedFiles(
        fromPath: lock.preservedDirtyPath,
        bookmarkBase64: lock.preservedDirtyBookmarkBase64,
        intoMountpoint: mountpointURL
      )

      // ONLY remove the preserved-dirty folder and clear the restore pointer after EVERY
      // file has been copied and verified inside the mountpoint!
      try self.dirtyFilter.removePreservedFolder(
        atPath: lock.preservedDirtyPath,
        bookmarkBase64: lock.preservedDirtyBookmarkBase64
      )
      try self.controlStateStore.setLockState(
        DriveAccountLockState(isLocked: false),
        now: OutpostISO8601.format(self.clock())
      )
      if !restoredPaths.isEmpty {
        try? await self.domainController.signalWorkingSet()
      }
      return PreservedDirtyRestoreResult(
        restoredRelativePaths: restoredPaths,
        remainingPreservedPath: nil
      )
    }
  }

  /// Clears the persisted `preservedDirtyPath` restore pointer after the caller has
  /// restored or discarded the preserved dirty files following a same-user unlock.
  public func clearPreservedDirtyRestorePointer(removeFilesOnDisk: Bool = true) async throws {
    try await teardownLock.withLock {
      guard let existing = try self.controlStateStore.loadChecked() else { return }
      let lock = existing.lockState
      guard !lock.isLocked else { return }
      if removeFilesOnDisk {
        try self.dirtyFilter.removePreservedFolder(
          atPath: lock.preservedDirtyPath,
          bookmarkBase64: lock.preservedDirtyBookmarkBase64
        )
      }
      try self.controlStateStore.setLockState(
        DriveAccountLockState(isLocked: false),
        now: OutpostISO8601.format(self.clock())
      )
    }
  }

  /// Explicitly discards a locked account's preserved dirty files, marks, and conflicts.
  public func discardLockedAccount() async throws {
    try await teardownLock.withLock {
      let priorLock = self.controlStateStore.load()?.lockState
      _ = try await self.domainController.removeDomainIfPresent(mode: .removeAll)
      try self.authStore.clearCredentials()
      try self.dirtyFilter.removePreservedFolder(
        atPath: priorLock?.preservedDirtyPath,
        bookmarkBase64: priorLock?.preservedDirtyBookmarkBase64
      )
      try self.removeSignOutHoldFolderIfPresent()
      try self.dirtyFilter.clearAllStagedDirtyFolders()
      try self.clearAllDurableStoresExceptCustomCA()
      try self.unconfirmedRevocationStore.clear()
      try self.authStore.clearPendingRevocationMarker()
    }
  }

  // MARK: - Locked Internals

  private func handleOnlineAuthRevokedLocked(
    reason: String,
    protocolRevision: Int,
    deviceName: String?,
    appVersion: String?
  ) async -> DriveRevocationOutcome {
    // 1. Persist unconfirmed revocation marker BEFORE disconnecting so a crash or transient
    //    network blip recovers automatically on reconnect / relaunch (fail closed on write error).
    let now = OutpostISO8601.format(clock())
    do {
      try unconfirmedRevocationStore.write(
        UnconfirmedRevocationDocument(
          reason: reason,
          protocolRevision: protocolRevision,
          recordedAt: now
        )
      )
    } catch {
      return .failed("Failed to persist unconfirmed revocation marker: \(error.localizedDescription)")
    }

    // 2. Immediately pause File Provider callbacks before network confirmation.
    try? await domainController.disconnectDomain(
      reason: "Verifying sign-in status (\(reason))",
      options: [.temporary]
    )

    let preConfirmAccount = captureCurrentAccountKey()

    // 3. Confirm exact `revocation_action` via POST /api/v1/oauth/token off Swift's cooperative pool.
    let refreshResult = await runBlockingRefresh(
      RefreshOptions(
        force: true,
        protocolRevision: protocolRevision,
        deviceName: deviceName,
        devicePlatform: OutpostClientProfile.drive.defaultDevicePlatform,
        appVersion: appVersion
      )
    )

    switch refreshResult {
    case .revoked(let action):
      let markerAccount = captureAccountKeyFromPendingMarker() ?? preConfirmAccount
      let outcome = await executeConfirmedTeardownLocked(
        action: action,
        reason: reason,
        account: markerAccount
      )
      if case .wiped = outcome {
        try? unconfirmedRevocationStore.clear()
      } else if case .locked = outcome {
        try? unconfirmedRevocationStore.clear()
      }
      return outcome

    case .ok:
      // Server confirmed the refresh token is still valid — reconnect domain & clear marker.
      try? await domainController.reconnectDomain()
      try? unconfirmedRevocationStore.clear()
      return .tokenStillValid

    case .appTooOld(let minRev, _):
      let ts = OutpostISO8601.format(clock())
      try? controlStateStore.setCompatibility(
        DriveCompatibilityState(
          status: .appTooOld,
          clientProtocolRevision: protocolRevision,
          serverMinProtocolRevision: minRev,
          recordedAt: ts
        ),
        now: ts
      )
      // Keep unconfirmedRevocationStore so after updating the app it re-verifies cleanly.
      return .deferredAppTooOld(minProtocolRevision: minRev)

    case .transientError(let message, _, _):
      // Keep unconfirmedRevocationStore so connectivity recovery / launch retries confirmation.
      return .deferredTransientError(message)

    case .noCredentials:
      if case .present(let marker) = authStore.readPendingRevocationMarkerStatus() {
        let markerAccount = marker.userId.map {
          OutpostDriveAccountKey(instanceUrl: marker.instanceUrl, userId: $0)
        }
        let outcome = await executeConfirmedTeardownLocked(
          action: marker.action,
          reason: marker.message ?? marker.errorCode,
          account: markerAccount,
          fallbackInstanceUrl: marker.instanceUrl
        )
        if case .wiped = outcome {
          try? unconfirmedRevocationStore.clear()
        } else if case .locked = outcome {
          try? unconfirmedRevocationStore.clear()
        }
        return outcome
      }
      if let domain = try? await domainController.inspectDomainStatus(),
         domain.identifier == domainController.config.domainIdentifier {
        let outcome = await executeConfirmedTeardownLocked(
          action: .lock,
          reason: reason,
          account: preConfirmAccount
        )
        if case .locked = outcome {
          try? unconfirmedRevocationStore.clear()
        }
        return outcome
      }
      try? unconfirmedRevocationStore.clear()
      return .alreadySignedOut

    case .terminalRejected(_, _, let message):
      let outcome = await executeConfirmedTeardownLocked(
        action: .lock,
        reason: message ?? reason,
        account: preConfirmAccount
      )
      if case .locked = outcome {
        try? unconfirmedRevocationStore.clear()
      }
      return outcome

    case .configurationError(_, let message):
      return .failed(message)
    }
  }

  private func executePendingRevocationIfNeededLocked() async -> DriveRevocationOutcome? {
    switch authStore.readPendingRevocationMarkerStatus() {
    case .none:
      break
    case .present(let marker):
      let account: OutpostDriveAccountKey? = marker.userId.map {
        OutpostDriveAccountKey(instanceUrl: marker.instanceUrl, userId: $0)
      }
      let outcome = await executeConfirmedTeardownLocked(
        action: marker.action,
        reason: marker.message ?? marker.errorCode,
        account: account,
        fallbackInstanceUrl: marker.instanceUrl
      )
      if case .wiped = outcome {
        try? unconfirmedRevocationStore.clear()
      } else if case .locked = outcome {
        try? unconfirmedRevocationStore.clear()
      }
      return outcome
    case .corrupted(let detail):
      let now = OutpostISO8601.format(clock())
      try? controlStateStore.setPaused(true, by: .extension, reason: detail, now: now)
      return .failed(detail)
    }

    // Retry any previously unconfirmed online `auth.revoked` (e.g. after transient network blip).
    if let unconfirmed = unconfirmedRevocationStore.read() {
      return await handleOnlineAuthRevokedLocked(
        reason: unconfirmed.reason,
        protocolRevision: unconfirmed.protocolRevision,
        deviceName: nil,
        appVersion: nil
      )
    }
    return nil
  }

  private func executeConfirmedTeardownLocked(
    action: DriveRevocationAction,
    reason: String?,
    account: OutpostDriveAccountKey?,
    fallbackInstanceUrl: String? = nil,
    knownSyncedSHA256ByRelativePath: [String: String] = [:]
  ) async -> DriveRevocationOutcome {
    let existingLock = controlStateStore.load()?.lockState
    let existingLockedAccount: OutpostDriveAccountKey? = {
      guard let inst = existingLock?.instanceUrl, let uid = existingLock?.userId,
            !inst.isEmpty, !uid.isEmpty else {
        return nil
      }
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }()

    let resolvedAccount = account
      ?? captureAccountKeyFromPendingMarker()
      ?? captureCurrentAccountKey()
      ?? existingLockedAccount
    let resolvedInstanceUrl = resolvedAccount?.instanceUrl
      ?? fallbackInstanceUrl
      ?? captureCurrentInstanceUrl()
      ?? existingLock?.instanceUrl

    // Persist a durable PendingRevocationMarker BEFORE mutating domain/credentials so
    // a crash mid-teardown resumes cleanly with the exact action (never downgrading `.wipe`).
    // Fail closed if persisting the durable marker fails.
    let effectiveAction: DriveRevocationAction
    do {
      effectiveAction = try ensureDurablePendingMarkerBeforeTeardown(
        action: action,
        instanceUrl: resolvedInstanceUrl ?? "https://unknown.invalid",
        userId: resolvedAccount?.userId,
        reason: reason
      )
    } catch {
      return .failed("Failed to persist pending revocation marker: \(error.localizedDescription)")
    }

    switch effectiveAction {
    case .wipe:
      return await performWipeLocked(reason: reason)
    case .lock:
      return await performLockLocked(
        account: resolvedAccount,
        fallbackInstanceUrl: resolvedInstanceUrl,
        reason: reason,
        knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
      )
    }
  }

  private func performWipeLocked(reason: String?) async -> DriveRevocationOutcome {
    let priorLock = controlStateStore.load()?.lockState
    var errors: [String] = []

    // 1. Clear credentials & App Group state BEFORE removing the domain so that even if
    //    macOS terminates `.appex` the instant its sole File Provider domain is removed,
    //    no credentials, marks, conflicts, or dirty data remain on disk. The durable
    //    `PendingRevocationMarker` stays intact until ALL steps (including domain removal) succeed.
    do {
      try authStore.clearCredentials()
    } catch {
      errors.append("credential cleanup failed: \(error.localizedDescription)")
    }

    do {
      try dirtyFilter.removePreservedFolder(
        atPath: priorLock?.preservedDirtyPath,
        bookmarkBase64: priorLock?.preservedDirtyBookmarkBase64
      )
    } catch {
      errors.append("preserved lock folder removal failed: \(error.localizedDescription)")
    }

    do {
      try removeSignOutHoldFolderIfPresent()
    } catch {
      errors.append("sign-out dirty hold folder removal failed: \(error.localizedDescription)")
    }

    do {
      try dirtyFilter.clearAllStagedDirtyFolders()
    } catch {
      errors.append("staged dirty directory cleanup failed: \(error.localizedDescription)")
    }

    do {
      try clearAllDurableStoresExceptCustomCA()
    } catch {
      errors.append("durable store cleanup failed: \(error.localizedDescription)")
    }

    // 2. Remove domain with `.removeAll` (tolerating already-absent domain, propagating real errors).
    do {
      _ = try await domainController.removeDomainIfPresent(mode: .removeAll)
    } catch {
      errors.append("domain removal failed: \(error.localizedDescription)")
    }

    // 3. ONLY clear the PendingRevocationMarker when ALL wipe steps succeeded!
    guard errors.isEmpty else {
      return .failed("Wipe teardown incomplete (will retry): \(errors.joined(separator: "; "))")
    }

    do {
      try unconfirmedRevocationStore.clear()
      try authStore.clearPendingRevocationMarker()
    } catch {
      return .failed("Failed to clear pending revocation marker after wipe: \(error.localizedDescription)")
    }
    // Clear any mid-wipe snapshot that an observer wrote while domain removal was running.
    try? statusSnapshotStore.clear()

    return .wiped(reason: reason)
  }

  private func performLockLocked(
    account: OutpostDriveAccountKey?,
    fallbackInstanceUrl: String?,
    reason: String?,
    knownSyncedSHA256ByRelativePath: [String: String]
  ) async -> DriveRevocationOutcome {
    let existingLock = controlStateStore.load()?.lockState

    // 1. Drop credentials & sign-in marker (fail if Keychain clear fails!).
    do {
      try authStore.clearCredentials()
    } catch {
      return .failed("Failed to clear credentials during lock: \(error.localizedDescription)")
    }

    // 2. Remove domain with `.preserveDirtyUserData` (propagate real errors — NEVER treat errors as nil!).
    let preservedURL: URL?
    do {
      preservedURL = try await domainController.removeDomainIfPresent(mode: .preserveDirtyUserData)
    } catch {
      return .failed("Failed to remove domain with preserveDirtyUserData during lock: \(error.localizedDescription)")
    }

    // 3. Filter clean synced files out of `preservedURL` (fails closed on EPERM/unreadable folder!).
    let filterResult: PreservedDirtyFilterResult
    do {
      filterResult = try dirtyFilter.filterAndStage(
        preservedURL: preservedURL,
        stateStore: fileProviderStateStore,
        knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
      )
    } catch {
      return .failed("Failed to filter preserved dirty files during lock: \(error.localizedDescription)")
    }

    // 4. Merge with any previously preserved dirty folder from an earlier lock so a repeated
    //    lock NEVER overwrites or orphans an earlier preserved folder or loses user identity!
    var mergedDirtyPaths = filterResult.dirtyRelativePaths
    let mergedPreservedPath: String?
    let mergedBookmark: String?

    if let newStagedURL = filterResult.stagedDirectoryURL {
      if let priorPath = existingLock?.preservedDirtyPath, !priorPath.isEmpty {
        do {
          mergedDirtyPaths = try dirtyFilter.mergePreservedFolder(
            fromPath: priorPath,
            bookmarkBase64: existingLock?.preservedDirtyBookmarkBase64,
            into: newStagedURL,
            destinationBookmarkBase64: filterResult.fallbackBookmarkBase64
          )
        } catch {
          return .failed("Failed to merge earlier preserved dirty files during lock: \(error.localizedDescription)")
        }
      }
      mergedPreservedPath = newStagedURL.path
      mergedBookmark = filterResult.fallbackBookmarkBase64
    } else {
      mergedPreservedPath = existingLock?.preservedDirtyPath
      mergedBookmark = existingLock?.preservedDirtyBookmarkBase64
      if let priorPath = existingLock?.preservedDirtyPath, !priorPath.isEmpty,
         let listed = try? dirtyFilter.listStagedRelativePaths(
           atPath: priorPath,
           bookmarkBase64: existingLock?.preservedDirtyBookmarkBase64
         ) {
        mergedDirtyPaths = listed.relativePaths
      }
    }

    let mergedInstanceUrl = account?.instanceUrl ?? fallbackInstanceUrl ?? existingLock?.instanceUrl
    let mergedUserId = account?.userId ?? existingLock?.userId
    let mergedAccount: OutpostDriveAccountKey? = {
      guard let inst = mergedInstanceUrl, let uid = mergedUserId, !inst.isEmpty, !uid.isEmpty else {
        return account
      }
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }()

    let now = OutpostISO8601.format(clock())
    let lockState = DriveAccountLockState(
      isLocked: true,
      instanceUrl: mergedInstanceUrl,
      userId: mergedUserId,
      reason: reason ?? existingLock?.reason,
      preservedDirtyPath: mergedPreservedPath,
      preservedDirtyBookmarkBase64: mergedBookmark,
      lockedAt: existingLock?.lockedAt ?? now
    )

    do {
      clearDisposableFileProviderCachesOnly()
      try? shareLinkHandoffStore.clear()
      try controlStateStore.setLockState(lockState, now: now)
      try? statusSnapshotStore.write(
        DriveStatusSnapshot(
          capturedAt: now,
          account: mergedAccount,
          connectionState: .locked,
          mountpoint: nil,
          sseConnected: false,
          isPaused: controlStateStore.isPaused(),
          pendingChangesCount: mergedDirtyPaths.count + fileProviderStateStore.listPendingMutations().count,
          conflictsCount: conflictHandoffStore.listConflictEnvelopes().count,
          trashHoldsCount: trashHoldStore.allHolds().count,
          availableOfflineCount: availableOfflineMarksStore.allMarks().count,
          lastError: lockState.reason
        )
      )
      try unconfirmedRevocationStore.clear()
      try authStore.clearPendingRevocationMarker()
    } catch {
      return .failed("Failed to persist locked state: \(error.localizedDescription)")
    }

    return .locked(
      account: mergedAccount,
      reason: lockState.reason,
      preservedDirtyPath: mergedPreservedPath,
      dirtyFileCount: mergedDirtyPaths.count
    )
  }

  private func ensureDurablePendingMarkerBeforeTeardown(
    action: DriveRevocationAction,
    instanceUrl: String,
    userId: String?,
    reason: String?
  ) throws -> DriveRevocationAction {
    var effectiveAction = action
    var familyId = "unknown"
    var resolvedUserId = userId
    if case .present(let existing) = authStore.readPendingRevocationMarkerStatus() {
      if existing.action == .wipe {
        effectiveAction = .wipe
      }
      familyId = existing.familyId
      if resolvedUserId == nil {
        resolvedUserId = existing.userId
      }
    } else if case .ok(let creds) = authStore.readCredentials() {
      familyId = creds.familyId
    } else if let fid = authStore.getSignInMarker().familyId {
      familyId = fid
    }

    let marker = PendingRevocationMarker(
      action: effectiveAction,
      instanceUrl: instanceUrl,
      familyId: familyId,
      userId: resolvedUserId,
      errorCode: "revoked",
      message: reason,
      recordedAt: OutpostISO8601.format(clock())
    )
    try authStore.setPendingRevocationMarker(marker)
    return effectiveAction
  }

  private func removeSignOutHoldFolderIfPresent() throws {
    if let hold = signOutHoldStore.read() {
      try dirtyFilter.removePreservedFolder(
        atPath: hold.stagedDirectoryPath,
        bookmarkBase64: hold.fallbackBookmarkBase64
      )
    }
  }

  private func clearAllDurableStoresExceptCustomCA() throws {
    try OutpostDriveDurableStoreCleaner.clearAllDurableStoresExceptCustomCA(
      layout: layout,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      diagnosticsSnapshotStore: diagnosticsSnapshotStore,
      openUIRequestStore: openUIRequestStore,
      signOutHoldStore: signOutHoldStore
    )
  }

  private func clearDisposableFileProviderCachesOnly() {
    let fm = FileManager.default
    for fileURL in [fileProviderStateStore.writeETagsFileURL, fileProviderStateStore.itemCacheFileURL] {
      if fm.fileExists(atPath: fileURL.path) {
        try? fm.removeItem(at: fileURL)
      }
    }
  }

  private func runBlockingRefresh(_ options: RefreshOptions) async -> RefreshResult {
    await withCheckedContinuation { continuation in
      refreshQueue.async {
        let result = self.authStore.refresh(options: options)
        continuation.resume(returning: result)
      }
    }
  }

  private func captureCurrentAccountKey() -> OutpostDriveAccountKey? {
    let marker = authStore.getSignInMarker()
    if marker.signedIn, let inst = marker.instanceUrl, let uid = marker.userId, !inst.isEmpty, !uid.isEmpty {
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }
    return nil
  }

  private func captureCurrentInstanceUrl() -> String? {
    let marker = authStore.getSignInMarker()
    if let inst = marker.instanceUrl, !inst.isEmpty {
      return OutpostDriveAccountKey.normalizeInstanceUrl(inst)
    }
    if case .ok(let creds) = authStore.readCredentials() {
      return OutpostDriveAccountKey.normalizeInstanceUrl(creds.instanceUrl)
    }
    return nil
  }

  private func captureAccountKeyFromPendingMarker() -> OutpostDriveAccountKey? {
    guard let marker = authStore.getPendingRevocationMarker(),
          let uid = marker.userId, !uid.isEmpty else {
      return nil
    }
    return OutpostDriveAccountKey(instanceUrl: marker.instanceUrl, userId: uid)
  }
}

/// Shared throwing cleanup routine used by both `DriveRevocationCoordinator` (`wipe`)
/// and `DriveSignOutCoordinator` (manual sign-out) so EVERY durable Drive store and
/// temporary conflict preview copy is cleared atomically and errors propagate cleanly.
internal enum OutpostDriveDurableStoreCleaner {
  static func clearAllDurableStoresExceptCustomCA(
    layout: OutpostDriveAppGroupLayout,
    availableOfflineMarksStore: AvailableOfflineMarksStore,
    trashHoldStore: TrashHoldStore,
    conflictResolutionIntentStore: ConflictResolutionIntentStore,
    conflictHandoffStore: FileProviderConflictHandoffStore,
    fileProviderStateStore: FileProviderStateStore,
    shareLinkHandoffStore: ShareLinkHandoffStore,
    controlStateStore: ControlStateStore,
    statusSnapshotStore: StatusSnapshotStore,
    diagnosticsSnapshotStore: DiagnosticsSnapshotStore,
    openUIRequestStore: OpenUIRequestStore,
    signOutHoldStore: AtomicAppGroupJSONStore<SignOutDirtyHoldDocument>
  ) throws {
    var firstError: Error?
    func run(_ step: () throws -> Void) {
      do {
        try step()
      } catch {
        if firstError == nil { firstError = error }
      }
    }

    run { try availableOfflineMarksStore.clear() }
    run { try trashHoldStore.clear() }
    run { try conflictResolutionIntentStore.clear() }
    run { try conflictHandoffStore.clearAll() }
    run { try fileProviderStateStore.clearAll() }
    run { try shareLinkHandoffStore.clear() }
    run { try controlStateStore.clear() }
    run { try statusSnapshotStore.clear() }
    run { try diagnosticsSnapshotStore.clear() }
    run { try openUIRequestStore.clear() }
    run { try signOutHoldStore.clear() }
    run { try clearSyncAnchorSnapshots(layout: layout) }
    run { try removeDirectoryAllowingReadOnlyFiles(at: layout.conflictPreviewsDirectoryURL) }

    // Best-effort cleanup of legacy `temporaryDirectory/outpost-drive-conflict-previews`
    // created by older builds outside the App Group container.
    let legacyPreviewsDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-drive-conflict-previews", isDirectory: true)
    try? removeDirectoryAllowingReadOnlyFiles(at: legacyPreviewsDir)

    if let firstError {
      throw firstError
    }
  }

  static func clearSyncAnchorSnapshots(layout: OutpostDriveAppGroupLayout) throws {
    let lock = AppGroupFileLock(lockFileURL: layout.lockURL(named: "sync-anchor-snapshots"))
    try lock.withLock {
      try removeItemIfPresent(at: layout.syncAnchorSnapshotsURL)
    }
  }

  static func removeItemIfPresent(at url: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else { return }
    do {
      try fm.removeItem(at: url)
    } catch let error as NSError
      where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError
    {
      return
    }
  }

  static func removeDirectoryAllowingReadOnlyFiles(at directoryURL: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: directoryURL.path) else { return }
    if let enumerator = fm.enumerator(
      at: directoryURL,
      includingPropertiesForKeys: [.isDirectoryKey],
      options: []
    ) {
      while let entry = enumerator.nextObject() as? URL {
        let isDir = (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
        try? fm.setAttributes([.posixPermissions: isDir ? 0o700 : 0o600], ofItemAtPath: entry.path)
      }
    }
    try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directoryURL.path)
    try removeItemIfPresent(at: directoryURL)
  }
}
