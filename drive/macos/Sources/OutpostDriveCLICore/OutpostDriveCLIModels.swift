import Foundation
import OutpostDriveMacCore

// MARK: - Stable `--json` Machine Schemas (Wave 1 Parity)

public struct CLIStatusJSON: Codable, Equatable, Sendable {
  public let version: String
  public let capturedAt: String
  public let account: OutpostDriveAccountKey?
  public let connectionState: DriveConnectionState
  public let mountpoint: String?
  public let mounted: Bool
  public let sseConnected: Bool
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
  public let updateStatus: DriveUpdateStatus?
  public let lastSyncAt: String?
  public let lastError: String?

  public enum CodingKeys: String, CodingKey {
    case version
    case capturedAt = "captured_at"
    case account
    case connectionState = "connection_state"
    case mountpoint
    case mounted
    case sseConnected = "sse_connected"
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
    case updateStatus = "update_status"
    case lastSyncAt = "last_sync_at"
    case lastError = "last_error"
  }

  public init(
    version: String,
    snapshot: DriveStatusSnapshot,
    updateStatus: DriveUpdateStatus? = nil
  ) {
    self.version = version
    self.capturedAt = snapshot.capturedAt
    self.account = snapshot.account
    self.connectionState = snapshot.connectionState
    self.mountpoint = snapshot.mountpoint
    self.mounted = snapshot.mountpoint != nil && snapshot.connectionState != .signedOut && snapshot.connectionState != .locked
    self.sseConnected = snapshot.sseConnected
    self.isPaused = snapshot.isPaused
    self.pendingChangesCount = snapshot.pendingChangesCount
    self.conflictsCount = snapshot.conflictsCount
    self.trashHoldsCount = snapshot.trashHoldsCount
    self.materializedBytes = snapshot.materializedBytes
    self.availableOfflineBytes = snapshot.availableOfflineBytes
    self.availableOfflineCount = snapshot.availableOfflineCount
    self.transfers = snapshot.transfers
    self.compatibility = snapshot.compatibility
    self.updateNotice = snapshot.updateNotice ?? updateStatus?.asDriveUpdateNotice()
    self.updateStatus = updateStatus
    self.lastSyncAt = snapshot.lastSyncAt
    self.lastError = snapshot.lastError
  }
}

public struct CLIStatusWatchFrameJSON: Codable, Equatable, Sendable {
  public let seq: UInt64
  public let event: String
  public let version: String
  public let capturedAt: String
  public let account: OutpostDriveAccountKey?
  public let connectionState: DriveConnectionState
  public let mountpoint: String?
  public let mounted: Bool
  public let sseConnected: Bool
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
    case seq
    case event
    case version
    case capturedAt = "captured_at"
    case account
    case connectionState = "connection_state"
    case mountpoint
    case mounted
    case sseConnected = "sse_connected"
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

  public init(seq: UInt64, event: String, status: CLIStatusJSON) {
    self.seq = seq
    self.event = event
    self.version = status.version
    self.capturedAt = status.capturedAt
    self.account = status.account
    self.connectionState = status.connectionState
    self.mountpoint = status.mountpoint
    self.mounted = status.mounted
    self.sseConnected = status.sseConnected
    self.isPaused = status.isPaused
    self.pendingChangesCount = status.pendingChangesCount
    self.conflictsCount = status.conflictsCount
    self.trashHoldsCount = status.trashHoldsCount
    self.materializedBytes = status.materializedBytes
    self.availableOfflineBytes = status.availableOfflineBytes
    self.availableOfflineCount = status.availableOfflineCount
    self.transfers = status.transfers
    self.compatibility = status.compatibility
    self.updateNotice = status.updateNotice
    self.lastSyncAt = status.lastSyncAt
    self.lastError = status.lastError
  }
}

public struct CLICacheStatusJSON: Codable, Equatable, Sendable {
  public let capturedAt: String
  public let osManagedApfs: Bool
  public let materializedBytes: Int64
  public let materializedItemCount: Int
  public let availableOfflineBytes: Int64
  public let availableOfflineItemCount: Int
  public let availableOfflineMarkCount: Int
  public let autoCachedBytes: Int64
  public let autoCachedItemCount: Int
  public let pendingItemsHintCount: Int
  public let pendingItemsMaximumSizeReached: Bool
  public let uploadProgress: DriveTransferDirectionProgress
  public let downloadProgress: DriveTransferDirectionProgress
  public let transfers: DriveTransferSummary
  public let availableOfflineMarksCorrupted: Bool

  public enum CodingKeys: String, CodingKey {
    case capturedAt = "captured_at"
    case osManagedApfs = "os_managed_apfs"
    case materializedBytes = "materialized_bytes"
    case materializedItemCount = "materialized_item_count"
    case availableOfflineBytes = "available_offline_bytes"
    case availableOfflineItemCount = "available_offline_item_count"
    case availableOfflineMarkCount = "available_offline_mark_count"
    case autoCachedBytes = "auto_cached_bytes"
    case autoCachedItemCount = "auto_cached_item_count"
    case pendingItemsHintCount = "pending_items_hint_count"
    case pendingItemsMaximumSizeReached = "pending_items_maximum_size_reached"
    case uploadProgress = "upload_progress"
    case downloadProgress = "download_progress"
    case transfers
    case availableOfflineMarksCorrupted = "available_offline_marks_corrupted"
  }

  public init(snapshot: DriveCacheStatusSnapshot) {
    self.capturedAt = snapshot.capturedAt
    self.osManagedApfs = true
    self.materializedBytes = snapshot.materializedBytes
    self.materializedItemCount = snapshot.materializedItemCount
    self.availableOfflineBytes = snapshot.availableOfflineBytes
    self.availableOfflineItemCount = snapshot.availableOfflineItemCount
    self.availableOfflineMarkCount = snapshot.availableOfflineMarkCount
    self.autoCachedBytes = snapshot.autoCachedBytes
    self.autoCachedItemCount = snapshot.autoCachedItemCount
    self.pendingItemsHintCount = snapshot.pendingItemsHintCount
    self.pendingItemsMaximumSizeReached = snapshot.pendingItemsMaximumSizeReached
    self.uploadProgress = snapshot.uploadProgress
    self.downloadProgress = snapshot.downloadProgress
    self.transfers = snapshot.transfers
    self.availableOfflineMarksCorrupted = snapshot.availableOfflineMarksCorrupted
  }
}

public struct CLIOfflineListJSON: Codable, Equatable, Sendable {
  public let items: [AvailableOfflineMark]

  public init(items: [AvailableOfflineMark]) {
    self.items = items
  }
}

public struct CLIOfflineMarkJSON: Codable, Equatable, Sendable {
  public let items: [AvailableOfflineMark]

  public init(items: [AvailableOfflineMark]) {
    self.items = items
  }
}

public struct CLIFreeUpSpaceJSON: Codable, Equatable, Sendable {
  public let scope: String
  public let paths: [String]
  public let freedBytes: Int64
  public let unmarkedOffline: Int
  public let evictedItemIds: [String]
  public let skippedAvailableOfflineItemIds: [String]
  public let failures: [DriveEvictionItemFailure]

  public enum CodingKeys: String, CodingKey {
    case scope
    case paths
    case freedBytes = "freed_bytes"
    case unmarkedOffline = "unmarked_offline"
    case evictedItemIds = "evicted_item_ids"
    case skippedAvailableOfflineItemIds = "skipped_available_offline_item_ids"
    case failures
  }

  public init(
    scope: String,
    paths: [String],
    freedBytes: Int64,
    unmarkedOffline: Int,
    evictedItemIds: [String],
    skippedAvailableOfflineItemIds: [String] = [],
    failures: [DriveEvictionItemFailure] = []
  ) {
    self.scope = scope
    self.paths = paths
    self.freedBytes = freedBytes
    self.unmarkedOffline = unmarkedOffline
    self.evictedItemIds = evictedItemIds
    self.skippedAvailableOfflineItemIds = skippedAvailableOfflineItemIds
    self.failures = failures
  }
}

public struct CLISyncControlJSON: Codable, Equatable, Sendable {
  public let command: String
  public let paused: Bool
  public let revocationProtectionActive: Bool
  public let signaledContainers: [String]
  public let stabilized: Bool
  public let completedAt: String?
  public let message: String

  public enum CodingKeys: String, CodingKey {
    case command
    case paused
    case revocationProtectionActive = "revocation_protection_active"
    case signaledContainers = "signaled_containers"
    case stabilized
    case completedAt = "completed_at"
    case message
  }

  public init(
    command: String,
    paused: Bool,
    revocationProtectionActive: Bool = true,
    signaledContainers: [String] = [],
    stabilized: Bool = false,
    completedAt: String? = nil,
    message: String
  ) {
    self.command = command
    self.paused = paused
    self.revocationProtectionActive = revocationProtectionActive
    self.signaledContainers = signaledContainers
    self.stabilized = stabilized
    self.completedAt = completedAt
    self.message = message
  }
}

public struct CLIOpenUIJSON: Codable, Equatable, Sendable {
  public let tab: OpenUITab
  public let requestId: String
  public let wakeURL: String
  public let launchedApp: Bool

  public enum CodingKeys: String, CodingKey {
    case tab
    case requestId = "request_id"
    case wakeURL = "wake_url"
    case launchedApp = "launched_app"
  }

  public init(result: DriveOpenUIResult) {
    self.tab = result.request.tab
    self.requestId = result.request.requestId
    self.wakeURL = result.wakeURL.absoluteString
    self.launchedApp = result.launchedApp
  }
}

public struct CLIConflictItemJSON: Codable, Equatable, Sendable {
  public let id: String
  public let kind: String
  public let itemId: String
  public let itemKind: DriveItemKind
  public let itemName: String
  public let itemPath: String?
  public let createdAt: String
  public let allowedActions: [DriveUnifiedResolutionAction]
  public let syncConflict: DriveSyncConflictSummary?
  public let trashImpactHold: TrashImpactHoldRecord?

  public enum CodingKeys: String, CodingKey {
    case id
    case kind
    case itemId = "item_id"
    case itemKind = "item_kind"
    case itemName = "item_name"
    case itemPath = "item_path"
    case createdAt = "created_at"
    case allowedActions = "allowed_actions"
    case syncConflict = "sync_conflict"
    case trashImpactHold = "trash_impact_hold"
  }

  public init(item: DriveUnifiedConflictItem) {
    self.id = item.id
    self.itemId = item.itemId
    self.itemName = item.itemName
    self.itemPath = item.itemPath
    self.createdAt = item.createdAt
    self.allowedActions = item.allowedActions
    switch item {
    case .syncConflict(let summary):
      self.kind = summary.conflictKind.rawValue
      self.itemKind = summary.itemKind
      self.syncConflict = summary
      self.trashImpactHold = nil
    case .trashImpactHold(let hold):
      self.kind = TrashImpactHoldRecord.canonicalKind
      self.itemKind = hold.itemKind
      self.syncConflict = nil
      self.trashImpactHold = hold
    }
  }
}

public struct CLIConflictsListJSON: Codable, Equatable, Sendable {
  public let conflicts: [CLIConflictItemJSON]

  public init(items: [DriveUnifiedConflictItem]) {
    self.conflicts = items.map(CLIConflictItemJSON.init(item:))
  }
}

public struct CLIConflictOpenJSON: Codable, Equatable, Sendable {
  public let id: String
  public let side: ConflictOpenSide
  public let path: String
  public let opened: Bool

  public init(id: String, side: ConflictOpenSide, path: String, opened: Bool) {
    self.id = id
    self.side = side
    self.path = path
    self.opened = opened
  }
}

public struct CLIConflictResolveJSON: Codable, Equatable, Sendable {
  public let action: DriveUnifiedResolutionAction
  public let resolvedCount: Int
  public let resolved: [DriveConflictResolutionResult]
  public let failed: [DriveConflictResolutionFailure]

  public enum CodingKeys: String, CodingKey {
    case action
    case resolvedCount = "resolved_count"
    case resolved
    case failed
  }

  public init(
    action: DriveUnifiedResolutionAction,
    resolved: [DriveConflictResolutionResult],
    failed: [DriveConflictResolutionFailure] = []
  ) {
    self.action = action
    self.resolvedCount = resolved.count
    self.resolved = resolved
    self.failed = failed
  }
}

public struct CLIShareCreateJSON: Codable, Equatable, Sendable {
  public let share: DriveShareLink
  public let copyableURL: String?
  public let copied: Bool

  public enum CodingKeys: String, CodingKey {
    case share
    case copyableURL = "copyable_url"
    case copied
  }

  public init(share: DriveShareLink, copyableURL: String?, copied: Bool) {
    self.share = share
    self.copyableURL = copyableURL
    self.copied = copied
  }
}

public struct CLIShareListJSON: Codable, Equatable, Sendable {
  public let lifecycle: DriveShareLinkLifecycle
  public let shares: [DriveShareLink]

  public init(lifecycle: DriveShareLinkLifecycle, shares: [DriveShareLink]) {
    self.lifecycle = lifecycle
    self.shares = shares
  }
}

public struct CLIShareRevokeJSON: Codable, Equatable, Sendable {
  public let shareId: String
  public let revoked: Bool

  public enum CodingKeys: String, CodingKey {
    case shareId = "share_id"
    case revoked
  }

  public init(shareId: String, revoked: Bool = true) {
    self.shareId = shareId
    self.revoked = revoked
  }
}

/// Machine-readable JSON output for `outpost-drive login --json`.
/// Deliberately omits all OAuth access/refresh tokens.
public struct CLILoginJSON: Codable, Equatable, Sendable {
  public let signedIn: Bool
  public let instanceUrl: String
  public let userId: String
  public let familyId: String
  public let scope: String
  public let mountpoint: String?
  public let unlockedPreviousAccount: Bool
  public let preservedDirtyPath: String?
  public let restoredFiles: [String]?

  public enum CodingKeys: String, CodingKey {
    case signedIn = "signed_in"
    case instanceUrl = "instance_url"
    case userId = "user_id"
    case familyId = "family_id"
    case scope
    case mountpoint
    case unlockedPreviousAccount = "unlocked_previous_account"
    case preservedDirtyPath = "preserved_dirty_path"
    case restoredFiles = "restored_files"
  }

  public init(
    signedIn: Bool,
    instanceUrl: String,
    userId: String,
    familyId: String,
    scope: String,
    mountpoint: String?,
    unlockedPreviousAccount: Bool,
    preservedDirtyPath: String?,
    restoredFiles: [String]? = nil
  ) {
    self.signedIn = signedIn
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.familyId = familyId
    self.scope = scope
    self.mountpoint = mountpoint
    self.unlockedPreviousAccount = unlockedPreviousAccount
    self.preservedDirtyPath = preservedDirtyPath
    self.restoredFiles = restoredFiles
  }
}

public struct CLILogoutJSON: Codable, Equatable, Sendable {
  public let signedOut: Bool
  public let unmounted: Bool
  public let tokenRevoked: Bool
  public let exportedDir: String?

  public enum CodingKeys: String, CodingKey {
    case signedOut = "signed_out"
    case unmounted
    case tokenRevoked = "token_revoked"
    case exportedDir = "exported_dir"
  }

  public init(
    signedOut: Bool,
    unmounted: Bool,
    tokenRevoked: Bool,
    exportedDir: String?
  ) {
    self.signedOut = signedOut
    self.unmounted = unmounted
    self.tokenRevoked = tokenRevoked
    self.exportedDir = exportedDir
  }
}
