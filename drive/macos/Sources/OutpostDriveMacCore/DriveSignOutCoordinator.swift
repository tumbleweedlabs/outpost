import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore

public struct DriveSignOutPreflight: Equatable, Sendable {
  /// Count reported by `enumeratorForPendingItems()` — strictly a display hint, never
  /// trusted as authoritative proof that zero dirty files exist.
  public let enumeratorPendingHintCount: Int
  public let queuedMutationsCount: Int
  public let inFlightTransfersCount: Int
  public let conflictsCount: Int
  public let trashHoldsCount: Int
  /// Count of preserved dirty files already on disk (from a locked account or pending restore).
  public let preservedDirtyFilesCount: Int

  public var hasBlockingWork: Bool {
    enumeratorPendingHintCount > 0 ||
      queuedMutationsCount > 0 ||
      inFlightTransfersCount > 0 ||
      conflictsCount > 0 ||
      trashHoldsCount > 0 ||
      preservedDirtyFilesCount > 0
  }

  public init(
    enumeratorPendingHintCount: Int,
    queuedMutationsCount: Int,
    inFlightTransfersCount: Int,
    conflictsCount: Int,
    trashHoldsCount: Int,
    preservedDirtyFilesCount: Int = 0
  ) {
    self.enumeratorPendingHintCount = enumeratorPendingHintCount
    self.queuedMutationsCount = queuedMutationsCount
    self.inFlightTransfersCount = inFlightTransfersCount
    self.conflictsCount = conflictsCount
    self.trashHoldsCount = trashHoldsCount
    self.preservedDirtyFilesCount = preservedDirtyFilesCount
  }
}

public struct SignOutDirtyHoldDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let holdId: String
  public let stagedDirectoryPath: String?
  public let fallbackBookmarkBase64: String?
  public let dirtyRelativePaths: [String]
  public let conflictsCount: Int
  public let queuedMutationPayloadsCount: Int
  public let createdAt: String

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case holdId = "hold_id"
    case stagedDirectoryPath = "staged_directory_path"
    case fallbackBookmarkBase64 = "fallback_bookmark_base64"
    case dirtyRelativePaths = "dirty_relative_paths"
    case conflictsCount = "conflicts_count"
    case queuedMutationPayloadsCount = "queued_mutation_payloads_count"
    case createdAt = "created_at"
  }

  public init(
    schemaVersion: Int = SignOutDirtyHoldDocument.supportedSchemaVersion,
    holdId: String,
    stagedDirectoryPath: String?,
    fallbackBookmarkBase64: String? = nil,
    dirtyRelativePaths: [String],
    conflictsCount: Int,
    queuedMutationPayloadsCount: Int = 0,
    createdAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.holdId = holdId
    self.stagedDirectoryPath = stagedDirectoryPath
    self.fallbackBookmarkBase64 = fallbackBookmarkBase64
    self.dirtyRelativePaths = dirtyRelativePaths
    self.conflictsCount = conflictsCount
    self.queuedMutationPayloadsCount = queuedMutationPayloadsCount
    self.createdAt = createdAt
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.schemaVersion = try container.decode(Int.self, forKey: .schemaVersion)
    self.holdId = try container.decode(String.self, forKey: .holdId)
    self.stagedDirectoryPath = try container.decodeIfPresent(String.self, forKey: .stagedDirectoryPath)
    self.fallbackBookmarkBase64 = try container.decodeIfPresent(String.self, forKey: .fallbackBookmarkBase64)
    self.dirtyRelativePaths = try container.decode([String].self, forKey: .dirtyRelativePaths)
    self.conflictsCount = try container.decode(Int.self, forKey: .conflictsCount)
    self.queuedMutationPayloadsCount = try container.decodeIfPresent(Int.self, forKey: .queuedMutationPayloadsCount) ?? 0
    self.createdAt = try container.decode(String.self, forKey: .createdAt)
  }
}

public enum DriveSignOutMode: Equatable, Sendable {
  /// Standard interactive sign-out:
  /// - Runs preflight (unless `bypassPreflight == true`) to offer *Wait to sync*.
  /// - Always detaches with `.preserveDirtyUserData` + dirty-file filter.
  /// - Holds discovered dirty files / unresolved conflicts / locked edits for Export or
  ///   Discard before revoking the OAuth token or clearing local state.
  case interactive(bypassPreflight: Bool = false)
  /// Explicit user choice: *Export unsent copies & sign out*.
  /// Requires an explicit `destinationDirectoryURL` (chosen via Save/Open panel in the
  /// sandboxed `.app` or resolved explicitly by the CLI so backups are never hidden inside
  /// a sandboxed container).
  case exportAndSignOut(destinationDirectoryURL: URL)
  /// Explicit user choice: *Discard & sign out*.
  /// Detaches with `.removeAll`, revokes OAuth token, and wipes all credentials and local state.
  case discard
}

public enum DriveSignOutDirtyHoldDecision: Equatable, Sendable {
  case export(destinationDirectoryURL: URL)
  case discard
}

public enum DriveSignOutResult: Equatable, Sendable {
  /// Pre-check detected pending/in-flight/conflict/preserved work; caller should offer
  /// *Wait to sync*, *Export unsent copies & sign out*, or *Discard & sign out*.
  case blockedPendingWork(DriveSignOutPreflight)
  /// Domain was detached with `.preserveDirtyUserData` and genuinely dirty files, queued
  /// uploads, or unresolved conflicts were discovered. Token revocation & cleanup are HELD
  /// until the user chooses Export or Discard via `completeDirtyHold(decision:)`.
  case dirtyFilesRequireDecision(SignOutDirtyHoldDocument)
  /// Manual sign-out finished cleanly (OAuth token revocation attempted, Keychain + App Group cleared).
  case completed(exportedBackupURL: URL?, revokedOnServer: Bool)
}

public enum DriveSignOutError: Error, Equatable, LocalizedError, Sendable {
  case noPendingDirtyHold
  case exportFailed(String)
  case signOutLocked(String)
  case keychainAccessUnavailable(code: String, message: String)

  public var errorDescription: String? {
    switch self {
    case .noPendingDirtyHold:
      return "No pending sign-out dirty-file hold exists to complete."
    case .exportFailed(let detail):
      return "Failed to export unsaved Drive files before sign-out: \(detail)"
    case .signOutLocked(let detail):
      return "Could not acquire cross-process sign-out lock: \(detail)"
    case .keychainAccessUnavailable(let code, let message):
      return "Cannot access Data Protection Keychain (\(code)) to revoke/clear credentials: \(message)"
    }
  }
}

/// One canonical, cross-process-locked manual sign-out routine shared by `Outpost Drive.app`
/// and the `outpost-drive` CLI so concurrent sign-out, revocation, and token refresh can
/// never race or deadlock.
public final class DriveSignOutCoordinator: @unchecked Sendable {
  public let layout: OutpostDriveAppGroupLayout
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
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

  private let dirtyHoldStore: AtomicAppGroupJSONStore<SignOutDirtyHoldDocument>
  private let teardownLock: CrossProcessAsyncFileLock
  /// Dedicated concurrent queue strictly for `OutpostAuthStoreCore.lock` revocation/cleanup
  /// (completely separate from `CrossProcessAsyncFileLock`'s flock queue -> zero deadlock!).
  private let authStoreQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.sign-out-auth-store",
    attributes: .concurrent
  )
  private let inFlightTransfersProvider: @Sendable () -> Int
  private let revokeHttpClientOverride: AuthHttpClient?
  private let clock: @Sendable () -> Date

  public init(
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore? = nil,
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
    inFlightTransfersProvider: @escaping @Sendable () -> Int = { 0 },
    revokeHttpClientOverride: AuthHttpClient? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.layout = layout
    self.authStore = authStore
    self.customCAStore = customCAStore ?? OutpostDriveCustomCAStore(layout: layout)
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
    self.dirtyHoldStore = AtomicAppGroupJSONStore(
      fileURL: layout.signOutDirtyHoldURL,
      lockFileURL: layout.lockURL(named: "sign-out-dirty-hold")
    )
    self.teardownLock = CrossProcessAsyncFileLock(lockFileURL: layout.accountTeardownLockURL)
    self.inFlightTransfersProvider = inFlightTransfersProvider
    self.revokeHttpClientOverride = revokeHttpClientOverride
    self.clock = clock
  }

  /// Helper for non-sandboxed CLI callers to build `~/Outpost Drive (Unsaved Backup)`.
  /// Sandboxed UI callers should pass a user-selected directory from `NSOpenPanel`.
  public static func defaultCLIUnsavedBackupURL(
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
  ) -> URL {
    homeDirectory.appendingPathComponent("Outpost Drive (Unsaved Backup)", isDirectory: true)
  }

  public func pendingDirtyHold() throws -> SignOutDirtyHoldDocument? {
    try dirtyHoldStore.readChecked()
  }

  /// Pre-checks pending mutations, in-flight transfers, unresolved conflicts, active Trash holds,
  /// any previously preserved locked/pending-restore dirty files, and `enumeratorForPendingItems()`
  /// (treated strictly as a display hint).
  public func preflightSignOut() async -> DriveSignOutPreflight {
    let hintCount = (try? await domainController.pendingItemsHintCount()) ?? 0
    let queuedCount = fileProviderStateStore.listPendingMutations().count
    let snapshotTransfers = statusSnapshotStore.load()?.transfers
    let snapshotInFlight = (snapshotTransfers?.activeUploads ?? 0) + (snapshotTransfers?.activeDownloads ?? 0)
    let inFlightCount = max(inFlightTransfersProvider(), snapshotInFlight)
    let conflictsCount = conflictHandoffStore.listConflictEnvelopes().count
    let trashHoldsCount = trashHoldStore.allHolds().count

    var preservedCount = 0
    if let lock = controlStateStore.load()?.lockState,
       let listed = try? dirtyFilter.listStagedRelativePaths(
         atPath: lock.preservedDirtyPath,
         bookmarkBase64: lock.preservedDirtyBookmarkBase64
       ) {
      preservedCount = listed.relativePaths.count
    }

    return DriveSignOutPreflight(
      enumeratorPendingHintCount: hintCount,
      queuedMutationsCount: queuedCount,
      inFlightTransfersCount: inFlightCount,
      conflictsCount: conflictsCount,
      trashHoldsCount: trashHoldsCount,
      preservedDirtyFilesCount: preservedCount
    )
  }

  /// Executes manual sign-out serialized behind the shared cross-process account-teardown lock
  /// AND `OutpostAuthStoreCore.lock` during token revocation + credential cleanup.
  public func signOut(
    mode: DriveSignOutMode = .interactive(),
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    knownSyncedSHA256ByRelativePath: [String: String] = [:]
  ) async throws -> DriveSignOutResult {
    try await teardownLock.withLock {
      // Fail closed if the existing hold file is corrupted!
      if let existingHold = try self.dirtyHoldStore.readChecked() {
        switch mode {
        case .interactive:
          return .dirtyFilesRequireDecision(existingHold)
        case .exportAndSignOut(let dest):
          return try await self.finishDirtyHoldLocked(
            hold: existingHold,
            decision: .export(destinationDirectoryURL: dest),
            protocolRevision: protocolRevision
          )
        case .discard:
          return try await self.finishDirtyHoldLocked(
            hold: existingHold,
            decision: .discard,
            protocolRevision: protocolRevision
          )
        }
      }

      // Verify Keychain access BEFORE detaching the domain so bare CLI (`-34018`) fails
      // early and hands off to the profile-backed helper/app instead of detaching without
      // revoking or clearing stored credentials!
      try await self.verifyCredentialAccessBeforeDetach()

      switch mode {
      case .discard:
        _ = try await self.domainController.removeDomainIfPresent(mode: .removeAll)
        let revoked = try await self.revokeAndClearEverythingLocked(protocolRevision: protocolRevision)
        return .completed(exportedBackupURL: nil, revokedOnServer: revoked)

      case .interactive(let bypassPreflight):
        if !bypassPreflight {
          let preflight = await self.preflightSignOut()
          if preflight.hasBlockingWork {
            return .blockedPendingWork(preflight)
          }
        }
        // ALWAYS detach with `.preserveDirtyUserData` + dirty-file filter even if
        // `enumeratorForPendingItems()` reported 0 (it is strictly a display hint).
        // Propagate real `removeDomain` errors — NEVER swallow into `nil`!
        let hold = try await self.detachAndCollectDirtyHoldLocked(
          knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
        )
        if let hold {
          try self.dirtyHoldStore.write(hold)
          return .dirtyFilesRequireDecision(hold)
        }
        let revoked = try await self.revokeAndClearEverythingLocked(protocolRevision: protocolRevision)
        return .completed(exportedBackupURL: nil, revokedOnServer: revoked)

      case .exportAndSignOut(let destinationDirectoryURL):
        let hold = try await self.detachAndCollectDirtyHoldLocked(
          knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
        )
        if let hold {
          try self.dirtyHoldStore.write(hold)
          return try await self.finishDirtyHoldLocked(
            hold: hold,
            decision: .export(destinationDirectoryURL: destinationDirectoryURL),
            protocolRevision: protocolRevision
          )
        }
        let revoked = try await self.revokeAndClearEverythingLocked(protocolRevision: protocolRevision)
        return .completed(exportedBackupURL: nil, revokedOnServer: revoked)
      }
    }
  }

  /// Completes a held manual sign-out after the user chooses Export or Discard.
  public func completeDirtyHold(
    decision: DriveSignOutDirtyHoldDecision,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision
  ) async throws -> DriveSignOutResult {
    try await teardownLock.withLock {
      guard let hold = try self.dirtyHoldStore.readChecked() else {
        throw DriveSignOutError.noPendingDirtyHold
      }
      try await self.verifyCredentialAccessBeforeDetach()
      return try await self.finishDirtyHoldLocked(
        hold: hold,
        decision: decision,
        protocolRevision: protocolRevision
      )
    }
  }

  /// Cancels a pending dirty-file sign-out hold and re-registers the domain (`supportsSyncingTrash = false`)
  /// if the user decides to stay signed in. Re-registers FIRST so a failure keeps the hold
  /// intact, and preserves the staged dirty folder pointer in `ControlStateStore` so edits
  /// are never orphaned!
  public func cancelDirtyHoldAndReconnect() async throws {
    try await teardownLock.withLock {
      guard let hold = try self.dirtyHoldStore.readChecked() else {
        _ = try await self.domainController.registerDomain()
        return
      }
      // 1. Re-register domain FIRST before mutating or clearing hold state.
      _ = try await self.domainController.registerDomain()

      // 2. Preserve staged dirty folder pointer in ControlStateStore so edits are not orphaned!
      if let stagedPath = hold.stagedDirectoryPath, !stagedPath.isEmpty {
        let existingLock = self.controlStateStore.load()?.lockState
        try self.controlStateStore.setLockState(
          DriveAccountLockState(
            isLocked: existingLock?.isLocked ?? false,
            instanceUrl: existingLock?.instanceUrl,
            userId: existingLock?.userId,
            reason: existingLock?.reason,
            preservedDirtyPath: stagedPath,
            preservedDirtyBookmarkBase64: hold.fallbackBookmarkBase64,
            lockedAt: existingLock?.lockedAt
          ),
          now: OutpostISO8601.format(self.clock())
        )
      }

      // 3. Clear sign-out hold only AFTER domain registration and pointer handoff succeeded.
      try self.dirtyHoldStore.clear()
    }
  }

  // MARK: - Private Helpers

  private func verifyCredentialAccessBeforeDetach() async throws {
    let readResult: CredentialReadResult = await withCheckedContinuation { continuation in
      authStoreQueue.async {
        let result = self.authStore.readCredentials()
        continuation.resume(returning: result)
      }
    }
    switch readResult {
    case .ok, .empty:
      return
    case .configurationError(let code, let message):
      throw DriveSignOutError.keychainAccessUnavailable(code: code, message: message)
    case .temporarilyUnavailable(let code, let message):
      throw DriveSignOutError.keychainAccessUnavailable(code: code, message: message)
    case .unreadable(let code, let message):
      throw DriveSignOutError.keychainAccessUnavailable(code: code, message: message)
    }
  }

  /// Detaches the domain with `.preserveDirtyUserData`, runs the strict dirty-file filter,
  /// and also checks for any previously preserved locked/pending-restore files, conflicts,
  /// or staged offline mutation payloads. Returns `nil` only when ZERO unsaved work exists.
  private func detachAndCollectDirtyHoldLocked(
    knownSyncedSHA256ByRelativePath: [String: String]
  ) async throws -> SignOutDirtyHoldDocument? {
    // Propagate real errors from `removeDomainIfPresent` — never swallow into `nil`!
    let preservedURL = try await domainController.removeDomainIfPresent(mode: .preserveDirtyUserData)
    let filterResult = try dirtyFilter.filterAndStage(
      preservedURL: preservedURL,
      stateStore: fileProviderStateStore,
      knownSyncedSHA256ByRelativePath: knownSyncedSHA256ByRelativePath
    )

    let conflictsCount = conflictHandoffStore.listConflictEnvelopes().count
    let queuedPayloadsCount = countExistingPendingMutationPayloads()

    // Also inspect any previously preserved folder from a locked account / prior cancel!
    var stagedPath = filterResult.stagedDirectoryURL?.path
    var bookmark = filterResult.fallbackBookmarkBase64
    var dirtyPaths = filterResult.dirtyRelativePaths

    if let existingLock = controlStateStore.load()?.lockState,
       let listed = try dirtyFilter.listStagedRelativePaths(
         atPath: existingLock.preservedDirtyPath,
         bookmarkBase64: existingLock.preservedDirtyBookmarkBase64
       ),
       !listed.relativePaths.isEmpty {
      if stagedPath == nil {
        stagedPath = listed.resolvedURL.path
        bookmark = existingLock.preservedDirtyBookmarkBase64
        dirtyPaths = listed.relativePaths
      } else if let targetDir = filterResult.stagedDirectoryURL,
                listed.resolvedURL.standardizedFileURL.path != targetDir.standardizedFileURL.path {
        // Merge previously preserved files into the newly staged directory so one hold covers all!
        let merged = try mergePreservedFolder(
          from: listed.resolvedURL,
          relativePaths: listed.relativePaths,
          into: targetDir
        )
        dirtyPaths = Array(Set(dirtyPaths + merged)).sorted()
      }
    }

    guard !dirtyPaths.isEmpty || conflictsCount > 0 || queuedPayloadsCount > 0 else {
      return nil
    }

    return SignOutDirtyHoldDocument(
      holdId: UUID().uuidString.lowercased(),
      stagedDirectoryPath: stagedPath,
      fallbackBookmarkBase64: bookmark,
      dirtyRelativePaths: dirtyPaths,
      conflictsCount: conflictsCount,
      queuedMutationPayloadsCount: queuedPayloadsCount,
      createdAt: OutpostISO8601.format(clock())
    )
  }

  private func mergePreservedFolder(
    from sourceRoot: URL,
    relativePaths: [String],
    into destinationRoot: URL
  ) throws -> [String] {
    let fm = FileManager.default
    let started = dirtyFilter.securityAccessor.startAccessing(sourceRoot)
    defer {
      if started {
        dirtyFilter.securityAccessor.stopAccessing(sourceRoot)
      }
    }
    var added: [String] = []
    for relPath in relativePaths {
      let src = sourceRoot.appendingPathComponent(relPath, isDirectory: false)
      guard fm.fileExists(atPath: src.path) else { continue }
      var targetRel = relPath
      var dst = destinationRoot.appendingPathComponent(targetRel, isDirectory: false)
      if fm.fileExists(atPath: dst.path) {
        targetRel = "Previously Preserved/\(relPath)"
        dst = destinationRoot.appendingPathComponent(targetRel, isDirectory: false)
      }
      try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: dst.path) {
        try fm.removeItem(at: dst)
      }
      try fm.copyItem(at: src, to: dst)
      added.append(targetRel)
    }
    return added
  }

  private func countExistingPendingMutationPayloads() -> Int {
    let fm = FileManager.default
    return fileProviderStateStore.listPendingMutations().filter { mutation in
      let payloadURL = fileProviderStateStore.pendingSavePayloadURL(id: mutation.id)
      return fm.fileExists(atPath: payloadURL.path)
    }.count
  }

  private func finishDirtyHoldLocked(
    hold: SignOutDirtyHoldDocument,
    decision: DriveSignOutDirtyHoldDecision,
    protocolRevision: Int
  ) async throws -> DriveSignOutResult {
    var exportedURL: URL?
    switch decision {
    case .export(let destination):
      exportedURL = try exportDirtyHoldStrict(hold: hold, destinationRoot: destination)
    case .discard:
      exportedURL = nil
    }

    // Export succeeded and was verified (or user explicitly chose Discard) -> safe to revoke & wipe!
    try dirtyFilter.removePreservedFolder(
      atPath: hold.stagedDirectoryPath,
      bookmarkBase64: hold.fallbackBookmarkBase64
    )
    let revoked = try await revokeAndClearEverythingLocked(protocolRevision: protocolRevision)
    return .completed(exportedBackupURL: exportedURL, revokedOnServer: revoked)
  }

  /// Exports EVERY staged dirty file, unresolved conflict local copy, and queued offline
  /// upload payload, resolving `fallbackBookmarkBase64` when present and failing strictly
  /// if ANY expected file is missing or fails size verification (never deleting originals on failure!).
  private func exportDirtyHoldStrict(
    hold: SignOutDirtyHoldDocument,
    destinationRoot: URL
  ) throws -> URL {
    let fm = FileManager.default
    let exportDir = resolveNonClobberingExportDirectory(baseURL: destinationRoot)

    do {
      try fm.createDirectory(at: exportDir, withIntermediateDirectories: true)

      if !hold.dirtyRelativePaths.isEmpty {
        let sourceRoot: URL
        if let bookmarkBase64 = hold.fallbackBookmarkBase64,
           let bookmarkData = Data(base64Encoded: bookmarkBase64),
           let bookmarkedURL = dirtyFilter.securityAccessor.resolveBookmarkData(bookmarkData) {
          sourceRoot = bookmarkedURL
        } else if let stagedPath = hold.stagedDirectoryPath, !stagedPath.isEmpty {
          sourceRoot = URL(fileURLWithPath: stagedPath, isDirectory: true)
        } else {
          throw DriveSignOutError.exportFailed("Dirty hold lists files but has no staged directory or bookmark.")
        }

        let started = dirtyFilter.securityAccessor.startAccessing(sourceRoot)
        defer {
          if started {
            dirtyFilter.securityAccessor.stopAccessing(sourceRoot)
          }
        }

        for relPath in hold.dirtyRelativePaths {
          let src = sourceRoot.appendingPathComponent(relPath, isDirectory: false)
          guard fm.fileExists(atPath: src.path) else {
            throw DriveSignOutError.exportFailed("Expected staged file '\(relPath)' is missing at '\(src.path)'.")
          }
          let dst = exportDir.appendingPathComponent(relPath, isDirectory: false)
          try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
          if fm.fileExists(atPath: dst.path) {
            try fm.removeItem(at: dst)
          }
          try fm.copyItem(at: src, to: dst)
          try verifyCopiedFile(source: src, destination: dst)
        }
      }

      // Export staged local conflict payloads.
      let conflicts = conflictHandoffStore.listConflictEnvelopes()
      for conflict in conflicts {
        guard let rel = conflict.localVersion.relativePath else { continue }
        let src = conflictHandoffStore.rootDirectoryURL.appendingPathComponent(rel, isDirectory: false)
        guard fm.fileExists(atPath: src.path) else {
          throw DriveSignOutError.exportFailed("Missing staged conflict payload '\(rel)' for conflict '\(conflict.conflictId)'.")
        }
        let conflictDestDir = exportDir.appendingPathComponent("Unresolved Conflicts", isDirectory: true)
        try fm.createDirectory(at: conflictDestDir, withIntermediateDirectories: true)
        let dst = conflictDestDir.appendingPathComponent("\(conflict.conflictId)-\(conflict.itemName)", isDirectory: false)
        if fm.fileExists(atPath: dst.path) {
          try fm.removeItem(at: dst)
        }
        try fm.copyItem(at: src, to: dst)
        try verifyCopiedFile(source: src, destination: dst)
      }

      // Export any staged offline mutation `.bin` payloads so queued uploads are guaranteed saved.
      for mutation in fileProviderStateStore.listPendingMutations() {
        let payloadURL = fileProviderStateStore.pendingSavePayloadURL(id: mutation.id)
        guard fm.fileExists(atPath: payloadURL.path) else { continue }
        let pendingDir = exportDir.appendingPathComponent("Pending Uploads", isDirectory: true)
        try fm.createDirectory(at: pendingDir, withIntermediateDirectories: true)
        let safeName = mutation.name.isEmpty ? mutation.id : mutation.name.replacingOccurrences(of: "/", with: "_")
        let dst = pendingDir.appendingPathComponent("\(mutation.id)-\(safeName)", isDirectory: false)
        if fm.fileExists(atPath: dst.path) {
          try fm.removeItem(at: dst)
        }
        try fm.copyItem(at: payloadURL, to: dst)
        try verifyCopiedFile(source: payloadURL, destination: dst)
      }

      return exportDir
    } catch let err as DriveSignOutError {
      throw err
    } catch {
      throw DriveSignOutError.exportFailed(error.localizedDescription)
    }
  }

  private func verifyCopiedFile(source: URL, destination: URL) throws {
    let fm = FileManager.default
    let srcAttrs = try fm.attributesOfItem(atPath: source.path)
    let dstAttrs = try fm.attributesOfItem(atPath: destination.path)
    let srcType = srcAttrs[.type] as? FileAttributeType
    let dstType = dstAttrs[.type] as? FileAttributeType
    if srcType == .typeSymbolicLink {
      guard dstType == .typeSymbolicLink else {
        throw DriveSignOutError.exportFailed("Copied symlink verification failed for '\(destination.lastPathComponent)'.")
      }
      return
    }
    let srcSize = (srcAttrs[.size] as? NSNumber)?.int64Value ?? -1
    let dstSize = (dstAttrs[.size] as? NSNumber)?.int64Value ?? -2
    guard srcSize == dstSize else {
      throw DriveSignOutError.exportFailed(
        "Size mismatch verifying exported file '\(destination.lastPathComponent)' (expected \(srcSize), got \(dstSize))."
      )
    }
  }

  private func resolveNonClobberingExportDirectory(baseURL: URL) -> URL {
    let fm = FileManager.default
    if !fm.fileExists(atPath: baseURL.path) {
      return baseURL
    }
    if let contents = try? fm.contentsOfDirectory(atPath: baseURL.path), contents.isEmpty {
      return baseURL
    }
    let ts = OutpostISO8601.format(clock())
      .replacingOccurrences(of: ":", with: "-")
      .replacingOccurrences(of: ".", with: "-")
    let parent = baseURL.deletingLastPathComponent()
    let name = baseURL.lastPathComponent
    return parent.appendingPathComponent("\(name) \(ts)", isDirectory: true)
  }

  /// Holds `OutpostAuthStoreCore.lock` across token revocation and credential/state wipe so
  /// a concurrent token refresh in `.appex` or `.app` can NEVER race and re-persist rotated
  /// tokens after manual sign-out. Propagates Keychain clear failures instead of hiding them.
  private func revokeAndClearEverythingLocked(protocolRevision: Int) async throws -> Bool {
    let customCAFactory = try? customCAStore.makeSessionFactory()
    let httpClient: AuthHttpClient = revokeHttpClientOverride
      ?? customCAFactory.map { URLSessionAuthHttpClient(sessionFactory: $0) }
      ?? authStore.httpClient

    let revokedOnServer: Bool = try await withCheckedThrowingContinuation { continuation in
      authStoreQueue.async {
        do {
          let revoked = try self.authStore.lock.withLock { () -> Bool in
            var serverRevoked = false
            switch self.authStore.credentialStorage.read() {
            case .ok(let record):
              if let revokeURL = try? DriveOAuthService.resolveEndpointURL(
                instanceUrl: record.instanceUrl,
                path: "/api/v1/oauth/revoke"
              ) {
                let response = try? httpClient.postForm(
                  url: revokeURL,
                  headers: [
                    OutpostClientProfile.drive.protocolHeaderName: String(protocolRevision),
                  ],
                  formFields: [
                    ("client_id", OutpostClientProfile.drive.clientId),
                    ("token", record.refreshToken),
                  ]
                )
                if let response, (200...299).contains(response.statusCode) {
                  serverRevoked = true
                }
              }
            case .empty:
              break
            case .configurationError(let code, let message),
                 .temporarilyUnavailable(let code, let message),
                 .unreadable(let code, let message):
              throw DriveSignOutError.keychainAccessUnavailable(code: code, message: message)
            }

            // Propagate credential clear errors — never silently clear sign-in marker while
            // the refresh token remains in Keychain!
            try self.authStore.credentialStorage.clear()
            try self.authStore.signInMarkerStorage.clear()
            try self.authStore.sharedMetadataStorage.clearAll()
            try self.authStore.pendingRevocationStorage.clear()
            return serverRevoked
          }
          continuation.resume(returning: revoked)
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }

    // Clear all remaining App Group state (preserving custom CA cert config).
    // Attempt EVERY cleanup step and propagate the first error so manual sign-out
    // NEVER reports success if local Drive state failed to delete.
    let priorLock = controlStateStore.load()?.lockState
    var firstCleanupError: Error?
    func runCleanup(_ step: () throws -> Void) {
      do {
        try step()
      } catch {
        if firstCleanupError == nil { firstCleanupError = error }
      }
    }

    if let priorLock {
      runCleanup {
        try dirtyFilter.removePreservedFolder(
          atPath: priorLock.preservedDirtyPath,
          bookmarkBase64: priorLock.preservedDirtyBookmarkBase64
        )
      }
    }
    runCleanup { try dirtyFilter.clearAllStagedDirtyFolders() }
    runCleanup {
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
        signOutHoldStore: dirtyHoldStore
      )
    }
    runCleanup {
      try OutpostDriveDurableStoreCleaner.removeItemIfPresent(at: layout.unconfirmedRevocationURL)
    }

    if let firstCleanupError {
      throw firstCleanupError
    }

    return revokedOnServer
  }
}
