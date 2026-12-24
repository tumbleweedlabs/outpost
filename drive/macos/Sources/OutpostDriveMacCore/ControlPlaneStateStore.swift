import Foundation
import OutpostAuthStoreCore

public struct DriveSyncPauseState: Codable, Equatable, Sendable {
  public let isPaused: Bool
  public let pausedAt: String?
  public let pausedBy: DriveActionActor?
  public let reason: String?

  public enum CodingKeys: String, CodingKey {
    case isPaused = "is_paused"
    case pausedAt = "paused_at"
    case pausedBy = "paused_by"
    case reason
  }

  public init(
    isPaused: Bool = false,
    pausedAt: String? = nil,
    pausedBy: DriveActionActor? = nil,
    reason: String? = nil
  ) {
    self.isPaused = isPaused
    self.pausedAt = pausedAt
    self.pausedBy = pausedBy
    self.reason = reason
  }
}

public enum DriveCompatibilityStatus: String, Codable, Equatable, Sendable {
  case ok
  case updateSoon = "update_soon"
  case appTooOld = "app_too_old"
}

public struct DriveCompatibilityState: Codable, Equatable, Sendable {
  public let status: DriveCompatibilityStatus
  public let clientProtocolRevision: Int
  public let serverMinProtocolRevision: Int?
  public let serverWarnProtocolRevision: Int?
  public let message: String?
  public let recordedAt: String

  public enum CodingKeys: String, CodingKey {
    case status
    case clientProtocolRevision = "client_protocol_revision"
    case serverMinProtocolRevision = "server_min_protocol_revision"
    case serverWarnProtocolRevision = "server_warn_protocol_revision"
    case message
    case recordedAt = "recorded_at"
  }

  public init(
    status: DriveCompatibilityStatus,
    clientProtocolRevision: Int,
    serverMinProtocolRevision: Int? = nil,
    serverWarnProtocolRevision: Int? = nil,
    message: String? = nil,
    recordedAt: String
  ) {
    self.status = status
    self.clientProtocolRevision = clientProtocolRevision
    self.serverMinProtocolRevision = serverMinProtocolRevision
    self.serverWarnProtocolRevision = serverWarnProtocolRevision
    self.message = message
    self.recordedAt = recordedAt
  }
}

public struct DriveAccountLockState: Codable, Equatable, Sendable {
  public let isLocked: Bool
  public let instanceUrl: String?
  public let userId: String?
  public let reason: String?
  public let preservedDirtyPath: String?
  /// Optional base64-encoded security-scoped bookmark for accessing the preserved
  /// dirty folder from the sandboxed companion app across restarts (`drive/macos/README.md`).
  public let preservedDirtyBookmarkBase64: String?
  public let lockedAt: String?

  public enum CodingKeys: String, CodingKey {
    case isLocked = "is_locked"
    case instanceUrl = "instance_url"
    case userId = "user_id"
    case reason
    case preservedDirtyPath = "preserved_dirty_path"
    case preservedDirtyBookmarkBase64 = "preserved_dirty_bookmark_base64"
    case lockedAt = "locked_at"
  }

  public init(
    isLocked: Bool = false,
    instanceUrl: String? = nil,
    userId: String? = nil,
    reason: String? = nil,
    preservedDirtyPath: String? = nil,
    preservedDirtyBookmarkBase64: String? = nil,
    lockedAt: String? = nil
  ) {
    self.isLocked = isLocked
    self.instanceUrl = instanceUrl.map(OutpostDriveAccountKey.normalizeInstanceUrl)
    self.userId = userId
    self.reason = reason
    self.preservedDirtyPath = preservedDirtyPath
    self.preservedDirtyBookmarkBase64 = preservedDirtyBookmarkBase64
    self.lockedAt = lockedAt
  }
}

public struct ControlStateDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let updatedAt: String
  public let pauseState: DriveSyncPauseState
  public let compatibilityState: DriveCompatibilityState?
  public let lockState: DriveAccountLockState

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case updatedAt = "updated_at"
    case pauseState = "pause_state"
    case compatibilityState = "compatibility_state"
    case lockState = "lock_state"
  }

  public init(
    schemaVersion: Int = ControlStateDocument.supportedSchemaVersion,
    updatedAt: String,
    pauseState: DriveSyncPauseState = DriveSyncPauseState(),
    compatibilityState: DriveCompatibilityState? = nil,
    lockState: DriveAccountLockState = DriveAccountLockState()
  ) {
    self.schemaVersion = schemaVersion
    self.updatedAt = updatedAt
    self.pauseState = pauseState
    self.compatibilityState = compatibilityState
    self.lockState = lockState
  }
}

/// Cross-process atomic store for shared pause/resume, compatibility, and account-lock state.
public final class ControlStateStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<ControlStateDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.controlStateURL,
      lockFileURL: layout.lockURL(named: "control-state")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<ControlStateDocument> {
    storage.readStatus()
  }

  public func load() -> ControlStateDocument? {
    storage.read()
  }

  public func loadChecked() throws -> ControlStateDocument? {
    try storage.readChecked()
  }

  /// Fails closed: returns `true` if the control-state file is corrupted or carries
  /// an unsupported schema version so sync never proceeds blindly on unreadable state.
  public func isPaused() -> Bool {
    switch storage.readStatus() {
    case .missing:
      return false
    case .present(let doc):
      return doc.pauseState.isPaused
    case .corrupted:
      return true
    }
  }

  /// Fails closed: returns `true` if the control-state file is corrupted or carries
  /// an unsupported schema version so a locked account never resumes silently.
  public func isLocked() -> Bool {
    switch storage.readStatus() {
    case .missing:
      return false
    case .present(let doc):
      return doc.lockState.isLocked
    case .corrupted:
      return true
    }
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func setPaused(
    _ paused: Bool,
    by actor: DriveActionActor,
    reason: String? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let pauseState = DriveSyncPauseState(
        isPaused: paused,
        pausedAt: paused ? now : nil,
        pausedBy: paused ? actor : nil,
        reason: paused ? reason : nil
      )
      let next = ControlStateDocument(
        updatedAt: now,
        pauseState: pauseState,
        compatibilityState: existing?.compatibilityState,
        lockState: existing?.lockState ?? DriveAccountLockState()
      )
      return (next, ())
    }
  }

  public func setCompatibility(
    _ compatibility: DriveCompatibilityState?,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let next = ControlStateDocument(
        updatedAt: now,
        pauseState: existing?.pauseState ?? DriveSyncPauseState(),
        compatibilityState: compatibility,
        lockState: existing?.lockState ?? DriveAccountLockState()
      )
      return (next, ())
    }
  }

  /// Atomically updates `compatibilityState` and lifts any automatic `.compatibility` pause
  /// (strictly preserving explicit user/app/cli/finder/extension pauses) once `426 app_too_old`
  /// has resolved.
  ///
  /// Returns `true` when an `.appTooOld` state or `.compatibility` pause was cleared so callers
  /// can signal `NSFileProviderError(.cannotSynchronize)` resolved and refresh `.workingSet`.
  @discardableResult
  public func resolveCompatibilityIfNeeded(
    nextCompatibility: DriveCompatibilityState? = nil,
    protocolRevision: Int = OutpostClientProfile.driveProtocolRevision,
    now: String = OutpostISO8601.format()
  ) throws -> Bool {
    try storage.updateIfNeeded { existing in
      let hadAppTooOld = existing?.compatibilityState?.status == .appTooOld
      let hadCompatPause = existing?.pauseState.isPaused == true
        && existing?.pauseState.pausedBy == .compatibility

      let resolvedCompatibility: DriveCompatibilityState?
      if let nextCompatibility {
        resolvedCompatibility = nextCompatibility
      } else if hadAppTooOld {
        resolvedCompatibility = DriveCompatibilityState(
          status: .ok,
          clientProtocolRevision: protocolRevision,
          recordedAt: now
        )
      } else {
        resolvedCompatibility = existing?.compatibilityState
      }

      let compatibilityChanged = resolvedCompatibility != existing?.compatibilityState
      guard hadAppTooOld || hadCompatPause || compatibilityChanged else {
        return (nil, false)
      }

      let nextPauseState: DriveSyncPauseState
      if hadCompatPause {
        nextPauseState = DriveSyncPauseState(
          isPaused: false,
          pausedAt: nil,
          pausedBy: nil,
          reason: nil
        )
      } else {
        nextPauseState = existing?.pauseState ?? DriveSyncPauseState()
      }

      let next = ControlStateDocument(
        updatedAt: now,
        pauseState: nextPauseState,
        compatibilityState: resolvedCompatibility,
        lockState: existing?.lockState ?? DriveAccountLockState()
      )
      return (next, hadAppTooOld || hadCompatPause)
    }
  }

  public func setLockState(
    _ lockState: DriveAccountLockState,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let next = ControlStateDocument(
        updatedAt: now,
        pauseState: existing?.pauseState ?? DriveSyncPauseState(),
        compatibilityState: existing?.compatibilityState,
        lockState: lockState
      )
      return (next, ())
    }
  }

  public func clear() throws {
    try storage.clear()
  }
}

public enum DriveConnectionState: String, Codable, Equatable, Sendable {
  case signedOut = "signed_out"
  case connecting
  case synced
  case syncing
  case offline
  case paused
  case conflict
  case locked
  case appTooOld = "app_too_old"
  case error
}

public struct DriveTransferSummary: Codable, Equatable, Sendable {
  public let activeUploads: Int
  public let activeDownloads: Int
  public let completedBytes: Int64
  public let totalBytes: Int64

  public enum CodingKeys: String, CodingKey {
    case activeUploads = "active_uploads"
    case activeDownloads = "active_downloads"
    case completedBytes = "completed_bytes"
    case totalBytes = "total_bytes"
  }

  public init(
    activeUploads: Int = 0,
    activeDownloads: Int = 0,
    completedBytes: Int64 = 0,
    totalBytes: Int64 = 0
  ) {
    self.activeUploads = activeUploads
    self.activeDownloads = activeDownloads
    self.completedBytes = completedBytes
    self.totalBytes = totalBytes
  }
}

public struct DriveUpdateNotice: Codable, Equatable, Sendable {
  public let latestVersion: String
  public let releaseUrl: String
  public let checkedAt: String

  public enum CodingKeys: String, CodingKey {
    case latestVersion = "latest_version"
    case releaseUrl = "release_url"
    case checkedAt = "checked_at"
  }

  public init(latestVersion: String, releaseUrl: String, checkedAt: String) {
    self.latestVersion = latestVersion
    self.releaseUrl = releaseUrl
    self.checkedAt = checkedAt
  }
}

public struct DriveStatusSnapshot: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let capturedAt: String
  public let account: OutpostDriveAccountKey?
  public let connectionState: DriveConnectionState
  public let mountpoint: String?
  public let sseConnected: Bool
  /// PID of the companion app process currently owning the live SSE connection (nil when disconnected).
  public let sseOwnerPid: Int32?
  public let isPaused: Bool
  public let pendingChangesCount: Int
  public let conflictsCount: Int
  public let trashHoldsCount: Int
  public let materializedBytes: Int64
  public let availableOfflineBytes: Int64
  public let availableOfflineCount: Int
  public let transfers: DriveTransferSummary
  public let compatibility: DriveCompatibilityState?
  public let updateNotice: DriveUpdateNotice?
  public let lastSyncAt: String?
  public let lastError: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case capturedAt = "captured_at"
    case account
    case connectionState = "connection_state"
    case mountpoint
    case sseConnected = "sse_connected"
    case sseOwnerPid = "sse_owner_pid"
    case isPaused = "is_paused"
    case pendingChangesCount = "pending_changes_count"
    case conflictsCount = "conflicts_count"
    case trashHoldsCount = "trash_holds_count"
    case materializedBytes = "materialized_bytes"
    case availableOfflineBytes = "available_offline_bytes"
    case availableOfflineCount = "available_offline_count"
    case transfers
    case compatibility
    case updateNotice = "update_notice"
    case lastSyncAt = "last_sync_at"
    case lastError = "last_error"
  }

  public init(
    schemaVersion: Int = DriveStatusSnapshot.supportedSchemaVersion,
    capturedAt: String,
    account: OutpostDriveAccountKey? = nil,
    connectionState: DriveConnectionState,
    mountpoint: String? = nil,
    sseConnected: Bool = false,
    sseOwnerPid: Int32? = nil,
    isPaused: Bool = false,
    pendingChangesCount: Int = 0,
    conflictsCount: Int = 0,
    trashHoldsCount: Int = 0,
    materializedBytes: Int64 = 0,
    availableOfflineBytes: Int64 = 0,
    availableOfflineCount: Int = 0,
    transfers: DriveTransferSummary = DriveTransferSummary(),
    compatibility: DriveCompatibilityState? = nil,
    updateNotice: DriveUpdateNotice? = nil,
    lastSyncAt: String? = nil,
    lastError: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.capturedAt = capturedAt
    self.account = account
    self.connectionState = connectionState
    self.mountpoint = mountpoint
    self.sseConnected = sseConnected
    self.sseOwnerPid = sseOwnerPid
    self.isPaused = isPaused
    self.pendingChangesCount = pendingChangesCount
    self.conflictsCount = conflictsCount
    self.trashHoldsCount = trashHoldsCount
    self.materializedBytes = materializedBytes
    self.availableOfflineBytes = availableOfflineBytes
    self.availableOfflineCount = availableOfflineCount
    self.transfers = transfers
    self.compatibility = compatibility
    self.updateNotice = updateNotice
    self.lastSyncAt = lastSyncAt
    self.lastError = lastError
  }
}

public final class StatusSnapshotStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<DriveStatusSnapshot>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.statusSnapshotURL,
      lockFileURL: layout.lockURL(named: "status-snapshot")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<DriveStatusSnapshot> {
    storage.readStatus()
  }

  public func load() -> DriveStatusSnapshot? {
    storage.read()
  }

  public func write(_ snapshot: DriveStatusSnapshot) throws {
    try storage.write(snapshot)
  }

  public func clear() throws {
    try storage.clear()
  }
}

public enum DiagnosticCheckStatus: String, Codable, Equatable, Sendable {
  case pass
  case warn
  case fail
  case skipped
}

public struct DiagnosticCheckItem: Codable, Equatable, Sendable {
  public let name: String
  public let status: DiagnosticCheckStatus
  public let code: String?
  public let message: String

  public init(
    name: String,
    status: DiagnosticCheckStatus,
    code: String? = nil,
    message: String
  ) {
    self.name = name
    self.status = status
    self.code = code
    self.message = message
  }
}

public struct DriveDiagnosticsReport: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let capturedAt: String
  public let appVersion: String
  public let appGroupId: String
  public let keychainAccessGroup: String
  public let domainIdentifier: String
  public let supportsSyncingTrash: Bool?
  public let checks: [DiagnosticCheckItem]
  public let overallOk: Bool

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case capturedAt = "captured_at"
    case appVersion = "app_version"
    case appGroupId = "app_group_id"
    case keychainAccessGroup = "keychain_access_group"
    case domainIdentifier = "domain_identifier"
    case supportsSyncingTrash = "supports_syncing_trash"
    case checks
    case overallOk = "overall_ok"
  }

  public init(
    schemaVersion: Int = DriveDiagnosticsReport.supportedSchemaVersion,
    capturedAt: String,
    appVersion: String,
    appGroupId: String,
    keychainAccessGroup: String,
    domainIdentifier: String,
    supportsSyncingTrash: Bool? = nil,
    checks: [DiagnosticCheckItem],
    overallOk: Bool
  ) {
    self.schemaVersion = schemaVersion
    self.capturedAt = capturedAt
    self.appVersion = appVersion
    self.appGroupId = appGroupId
    self.keychainAccessGroup = keychainAccessGroup
    self.domainIdentifier = domainIdentifier
    self.supportsSyncingTrash = supportsSyncingTrash
    self.checks = checks
    self.overallOk = overallOk
  }
}

public final class DiagnosticsSnapshotStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<DriveDiagnosticsReport>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.diagnosticsSnapshotURL,
      lockFileURL: layout.lockURL(named: "diagnostics-snapshot")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<DriveDiagnosticsReport> {
    storage.readStatus()
  }

  public func load() -> DriveDiagnosticsReport? {
    storage.read()
  }

  public func write(_ report: DriveDiagnosticsReport) throws {
    try storage.write(report)
  }

  public func clear() throws {
    try storage.clear()
  }
}

public struct OpenUIRequest: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let requestId: String
  public let tab: OpenUITab
  public let itemId: String?
  public let requestedAt: String
  public let consumedAt: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case requestId = "request_id"
    case tab
    case itemId = "item_id"
    case requestedAt = "requested_at"
    case consumedAt = "consumed_at"
  }

  public init(
    schemaVersion: Int = OpenUIRequest.supportedSchemaVersion,
    requestId: String,
    tab: OpenUITab,
    itemId: String? = nil,
    requestedAt: String,
    consumedAt: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.requestId = requestId
    self.tab = tab
    self.itemId = itemId
    self.requestedAt = requestedAt
    self.consumedAt = consumedAt
  }

  public func withConsumedAt(_ timestamp: String) -> OpenUIRequest {
    OpenUIRequest(
      schemaVersion: schemaVersion,
      requestId: requestId,
      tab: tab,
      itemId: itemId,
      requestedAt: requestedAt,
      consumedAt: timestamp
    )
  }
}

public final class OpenUIRequestStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<OpenUIRequest>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.openUIRequestURL,
      lockFileURL: layout.lockURL(named: "open-ui-request")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<OpenUIRequest> {
    storage.readStatus()
  }

  public func load() -> OpenUIRequest? {
    storage.read()
  }

  public func writeRequest(_ request: OpenUIRequest) throws {
    try storage.write(request)
  }

  @discardableResult
  public func consumeIfPending(now: String = OutpostISO8601.format()) throws -> OpenUIRequest? {
    try storage.updateIfNeeded { existing in
      guard let current = existing, current.consumedAt == nil else {
        return (nil, nil)
      }
      let consumed = current.withConsumedAt(now)
      return (consumed, consumed)
    }
  }

  public func clear() throws {
    try storage.clear()
  }
}
