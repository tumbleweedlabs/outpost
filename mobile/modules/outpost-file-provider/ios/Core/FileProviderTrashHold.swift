import Darwin
import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

/// Frozen-schema-compatible Share Link summary captured from `GET /api/v1/shares` /
/// `POST /api/v1/drive/trash/impact` (wire-identical to `TrashImpactShareLinkSummary`
/// in `OutpostDriveMacCore/TrashHoldStore.swift`).
public struct FileProviderTrashHoldShareLink: Codable, Equatable, Sendable {
  public let shareId: String
  public let label: String?
  public let itemId: String
  public let itemPath: String?
  public let expiresAt: String?

  public enum CodingKeys: String, CodingKey {
    case shareId = "share_id"
    case label
    case itemId = "item_id"
    case itemPath = "item_path"
    case expiresAt = "expires_at"
  }

  public init(
    shareId: String,
    label: String? = nil,
    itemId: String,
    itemPath: String? = nil,
    expiresAt: String? = nil
  ) {
    self.shareId = shareId
    self.label = label
    self.itemId = itemId
    self.itemPath = itemPath
    self.expiresAt = expiresAt
  }
}

/// Wire-identical representation of `TrashImpactHoldRecord` in `trash-holds.json`.
public struct FileProviderTrashHoldRecord: Codable, Equatable, Sendable {
  public static let canonicalKind = "trash_impact_hold"

  public let kind: String
  public let holdId: String
  public let itemId: String
  public let itemKind: FileProviderConflictItemKind
  public let itemName: String
  public let itemPath: String?
  public let expectedWriteEtag: String?
  public let activeShareLinks: [FileProviderTrashHoldShareLink]
  public let affectedShareCount: Int
  public let createdAt: String
  public let updatedAt: String

  public enum CodingKeys: String, CodingKey {
    case kind
    case holdId = "hold_id"
    case itemId = "item_id"
    case itemKind = "item_kind"
    case itemName = "item_name"
    case itemPath = "item_path"
    case expectedWriteEtag = "expected_write_etag"
    case activeShareLinks = "active_share_links"
    case affectedShareCount = "affected_share_count"
    case createdAt = "created_at"
    case updatedAt = "updated_at"
  }

  public init(
    kind: String = FileProviderTrashHoldRecord.canonicalKind,
    holdId: String,
    itemId: String,
    itemKind: FileProviderConflictItemKind,
    itemName: String,
    itemPath: String? = nil,
    expectedWriteEtag: String? = nil,
    activeShareLinks: [FileProviderTrashHoldShareLink],
    affectedShareCount: Int,
    createdAt: String,
    updatedAt: String
  ) {
    self.kind = kind
    self.holdId = holdId
    self.itemId = itemId
    self.itemKind = itemKind
    self.itemName = itemName
    self.itemPath = itemPath
    self.expectedWriteEtag = expectedWriteEtag
    self.activeShareLinks = activeShareLinks
    self.affectedShareCount = affectedShareCount
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }
}

public enum FileProviderTrashHoldConfirmationAction: String, Codable, Equatable, Sendable {
  case confirmTrashAndRevokeShares = "confirm_trash_and_revoke_shares"
  case keepFile = "keep_file"
}

/// Wire-identical representation of `TrashHoldConfirmationIntent` in `trash-holds.json`.
public struct FileProviderTrashHoldConfirmation: Codable, Equatable, Sendable {
  public let intentId: String
  public let holdId: String
  public let itemId: String
  public let action: FileProviderTrashHoldConfirmationAction
  public let expectedWriteEtag: String?
  public let confirmedShareIds: [String]
  public let requestedAt: String
  public let requestedBy: String
  public let consumedAt: String?

  public enum CodingKeys: String, CodingKey {
    case intentId = "intent_id"
    case holdId = "hold_id"
    case itemId = "item_id"
    case action
    case expectedWriteEtag = "expected_write_etag"
    case confirmedShareIds = "confirmed_share_ids"
    case requestedAt = "requested_at"
    case requestedBy = "requested_by"
    case consumedAt = "consumed_at"
  }

  public init(
    intentId: String,
    holdId: String,
    itemId: String,
    action: FileProviderTrashHoldConfirmationAction,
    expectedWriteEtag: String? = nil,
    confirmedShareIds: [String],
    requestedAt: String,
    requestedBy: String,
    consumedAt: String? = nil
  ) {
    self.intentId = intentId
    self.holdId = holdId
    self.itemId = itemId
    self.action = action
    self.expectedWriteEtag = expectedWriteEtag
    self.confirmedShareIds = confirmedShareIds
    self.requestedAt = requestedAt
    self.requestedBy = requestedBy
    self.consumedAt = consumedAt
  }

  public func withConsumedAt(_ timestamp: String) -> FileProviderTrashHoldConfirmation {
    FileProviderTrashHoldConfirmation(
      intentId: intentId,
      holdId: holdId,
      itemId: itemId,
      action: action,
      expectedWriteEtag: expectedWriteEtag,
      confirmedShareIds: confirmedShareIds,
      requestedAt: requestedAt,
      requestedBy: requestedBy,
      consumedAt: timestamp
    )
  }
}

private struct TrashHoldAccountKeyDTO: Codable, Equatable, Sendable {
  let instanceUrl: String
  let userId: String

  enum CodingKeys: String, CodingKey {
    case instanceUrl = "instance_url"
    case userId = "user_id"
  }

  init(instanceUrl: String, userId: String) {
    self.instanceUrl = Self.normalizeInstanceUrl(instanceUrl)
    self.userId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawUrl = try c.decode(String.self, forKey: .instanceUrl)
    let rawUser = try c.decode(String.self, forKey: .userId)
    self.init(instanceUrl: rawUrl, userId: rawUser)
  }

  /// Matches `OutpostDriveAccountKey.normalizeInstanceUrl` in `OutpostDriveMacConfig.swift`
  /// verbatim so account keys in `trash-holds.json` never diverge across processes.
  private static func normalizeInstanceUrl(_ raw: String) -> String {
    var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix("/") {
      trimmed.removeLast()
    }
    guard var components = URLComponents(string: trimmed) else {
      return trimmed
    }
    if let scheme = components.scheme {
      components.scheme = scheme.lowercased()
    }
    if let host = components.host {
      components.host = host.lowercased()
    }
    var normalized = components.string ?? trimmed
    while normalized.hasSuffix("/") {
      normalized.removeLast()
    }
    return normalized
  }
}

private struct TrashHoldDocumentDTO: Codable, Equatable, Sendable {
  static let supportedSchemaVersion = 1

  let schemaVersion: Int
  let account: TrashHoldAccountKeyDTO?
  let updatedAt: String
  let holds: [String: FileProviderTrashHoldRecord]
  let intents: [String: FileProviderTrashHoldConfirmation]

  enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case account
    case updatedAt = "updated_at"
    case holds
    case intents
  }

  init(
    schemaVersion: Int = TrashHoldDocumentDTO.supportedSchemaVersion,
    account: TrashHoldAccountKeyDTO? = nil,
    updatedAt: String,
    holds: [String: FileProviderTrashHoldRecord] = [:],
    intents: [String: FileProviderTrashHoldConfirmation] = [:]
  ) {
    self.schemaVersion = schemaVersion
    self.account = account
    self.updatedAt = updatedAt
    self.holds = holds
    self.intents = intents
  }
}

/// Cross-process coordination seam for `.drive` Share-Link Trash-impact holds and
/// user confirmation records (`trash-holds.json`).
public protocol FileProviderTrashHoldCoordinating: Sendable {
  func activeHold(
    forItemId itemId: String,
    instanceUrl: String,
    userId: String
  ) -> FileProviderTrashHoldRecord?

  func upsertHold(
    _ hold: FileProviderTrashHoldRecord,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws

  func pendingConfirmation(
    forItemId itemId: String,
    holdId: String?,
    expectedWriteEtag: String?,
    activeShareIds: Set<String>,
    instanceUrl: String,
    userId: String
  ) -> FileProviderTrashHoldConfirmation?

  @discardableResult
  func consumeConfirmation(
    itemId: String,
    intentId: String,
    expectedWriteEtag: String?,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws -> FileProviderTrashHoldConfirmation?

  func removeHold(
    forItemId itemId: String,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws
}

/// Atomic, cross-process `flock`-locked App Group store wire-compatible with
/// `OutpostDriveMacCore.TrashHoldStore` (`<container>/outpost-drive/trash-holds.json`
/// and `<container>/outpost-drive/locks/trash-holds.lock`).
public final class FileProviderTrashHoldStore: FileProviderTrashHoldCoordinating, @unchecked Sendable {
  public static let subdirectoryName = "outpost-drive"
  public static let filename = "trash-holds.json"
  public static let lockName = "trash-holds"

  public let rootDirectoryURL: URL
  public let fileURL: URL
  public let lockFileURL: URL
  private let lock: AppGroupFileLock
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(rootDirectoryURL: URL) {
    self.rootDirectoryURL = rootDirectoryURL
    self.fileURL = rootDirectoryURL.appendingPathComponent(Self.filename, isDirectory: false)
    let locksDir = rootDirectoryURL.appendingPathComponent("locks", isDirectory: true)
    self.lockFileURL = locksDir.appendingPathComponent("\(Self.lockName).lock", isDirectory: false)
    self.lock = AppGroupFileLock(lockFileURL: self.lockFileURL)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    self.decoder = JSONDecoder()
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    profile: OutpostClientProfile = .drive,
    fileManager: FileManager = .default
  ) -> FileProviderTrashHoldStore {
    let appGroup = OutpostAppGroupProbe.resolveAppGroupIdentifier(in: bundle, profile: profile)
    let base: URL
    if let appGroup,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      base = groupURL
    } else {
      base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        ?? fileManager.temporaryDirectory
    }
    return FileProviderTrashHoldStore(
      rootDirectoryURL: base.appendingPathComponent(Self.subdirectoryName, isDirectory: true)
    )
  }

  public func activeHold(
    forItemId itemId: String,
    instanceUrl: String,
    userId: String
  ) -> FileProviderTrashHoldRecord? {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    return loadDocument(forAccount: account)?.holds[itemId]
  }

  public func upsertHold(
    _ hold: FileProviderTrashHoldRecord,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    try lock.withLock {
      let existing = try readCheckedUnlocked()
      let accountChanged = existing?.account != nil && existing?.account != account
      var nextHolds = accountChanged ? [:] : (existing?.holds ?? [:])
      var nextIntents = accountChanged ? [:] : (existing?.intents ?? [:])

      nextHolds[hold.itemId] = hold
      if let existingIntent = nextIntents[hold.itemId], existingIntent.holdId != hold.holdId {
        nextIntents.removeValue(forKey: hold.itemId)
      }

      let next = TrashHoldDocumentDTO(
        account: account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      try writeUnlocked(next)
    }
  }

  public func setConfirmationIntent(
    _ intent: FileProviderTrashHoldConfirmation,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    try lock.withLock {
      let existing = try readCheckedUnlocked()
      let accountChanged = existing?.account != nil && existing?.account != account
      let nextHolds = accountChanged ? [:] : (existing?.holds ?? [:])
      var nextIntents = accountChanged ? [:] : (existing?.intents ?? [:])
      nextIntents[intent.itemId] = intent
      let next = TrashHoldDocumentDTO(
        account: account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      try writeUnlocked(next)
    }
  }

  public func pendingConfirmation(
    forItemId itemId: String,
    holdId: String?,
    expectedWriteEtag: String?,
    activeShareIds: Set<String>,
    instanceUrl: String,
    userId: String
  ) -> FileProviderTrashHoldConfirmation? {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    guard let doc = loadDocument(forAccount: account),
          let intent = doc.intents[itemId],
          intent.consumedAt == nil else {
      return nil
    }
    if let holdId, intent.holdId != holdId {
      return nil
    }
    if intent.expectedWriteEtag != expectedWriteEtag {
      return nil
    }
    if !activeShareIds.isEmpty {
      let confirmedSet = Set(intent.confirmedShareIds)
      guard activeShareIds.isSubset(of: confirmedSet) else {
        return nil
      }
    }
    return intent
  }

  @discardableResult
  public func consumeConfirmation(
    itemId: String,
    intentId: String,
    expectedWriteEtag: String?,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws -> FileProviderTrashHoldConfirmation? {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    return try lock.withLock {
      guard let existing = try readCheckedUnlocked(),
            existing.account == account else {
        return nil
      }
      var nextHolds = existing.holds
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.consumedAt == nil,
            current.intentId == intentId,
            current.expectedWriteEtag == expectedWriteEtag else {
        return nil
      }
      let consumed = current.withConsumedAt(now)
      nextIntents.removeValue(forKey: itemId)
      if nextHolds[itemId]?.holdId == current.holdId {
        nextHolds.removeValue(forKey: itemId)
      }
      let next = TrashHoldDocumentDTO(
        account: existing.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      try writeUnlocked(next)
      return consumed
    }
  }

  public func removeHold(
    forItemId itemId: String,
    instanceUrl: String,
    userId: String,
    now: String
  ) throws {
    let account = TrashHoldAccountKeyDTO(instanceUrl: instanceUrl, userId: userId)
    try lock.withLock {
      guard let existing = try readCheckedUnlocked(),
            existing.account == account else {
        return
      }
      var nextHolds = existing.holds
      var nextIntents = existing.intents
      let removedHold = nextHolds.removeValue(forKey: itemId) != nil
      let removedIntent = nextIntents.removeValue(forKey: itemId) != nil
      guard removedHold || removedIntent else {
        return
      }
      let next = TrashHoldDocumentDTO(
        account: existing.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      try writeUnlocked(next)
    }
  }

  public func clear() throws {
    try lock.withLock {
      let fm = FileManager.default
      guard fm.fileExists(atPath: fileURL.path) else { return }
      do {
        try fm.removeItem(at: fileURL)
      } catch let error as NSError
        where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError
      {
        return
      }
      Self.fullSyncDirectory(at: fileURL.deletingLastPathComponent())
    }
  }

  // MARK: - Private Storage Helpers

  private func loadDocument(forAccount account: TrashHoldAccountKeyDTO) -> TrashHoldDocumentDTO? {
    do {
      return try lock.withLock {
        guard let doc = try readCheckedUnlocked(),
              doc.account == account else {
          return nil
        }
        return doc
      }
    } catch {
      return nil
    }
  }

  private func readCheckedUnlocked() throws -> TrashHoldDocumentDTO? {
    let fm = FileManager.default
    guard fm.fileExists(atPath: fileURL.path) else {
      return nil
    }
    let data = try Data(contentsOf: fileURL)
    let doc = try decoder.decode(TrashHoldDocumentDTO.self, from: data)
    guard doc.schemaVersion == TrashHoldDocumentDTO.supportedSchemaVersion else {
      throw FileProviderError.localIOError(
        "Unsupported trash-holds schema_version \(doc.schemaVersion) (expected \(TrashHoldDocumentDTO.supportedSchemaVersion))."
      )
    }
    return doc
  }

  private func writeUnlocked(_ document: TrashHoldDocumentDTO) throws {
    let fm = FileManager.default
    let parentDir = fileURL.deletingLastPathComponent()
    try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
    FileProviderStateStore.excludeFromBackup(parentDir)

    let data = try encoder.encode(document)
    let tmpURL = parentDir.appendingPathComponent(
      ".\(fileURL.lastPathComponent).\(UUID().uuidString.lowercased()).tmp",
      isDirectory: false
    )
    var committed = false
    defer {
      if !committed {
        try? fm.removeItem(at: tmpURL)
      }
    }

    guard fm.createFile(
      atPath: tmpURL.path,
      contents: nil,
      attributes: [.posixPermissions: 0o600]
    ) else {
      throw FileProviderError.localIOError("Could not create temporary trash-holds file.")
    }

    let handle = try FileHandle(forWritingTo: tmpURL)
    do {
      try handle.write(contentsOf: data)
      Self.fullSyncFileDescriptor(handle.fileDescriptor)
      try handle.close()
    } catch {
      try? handle.close()
      throw error
    }
    FileProviderStateStore.excludeFromBackup(tmpURL)

    let rc = Darwin.rename(tmpURL.path, fileURL.path)
    guard rc == 0 else {
      let errCode = errno
      throw FileProviderError.localIOError("Atomic rename of trash-holds.json failed (errno \(errCode)).")
    }
    Self.fullSyncDirectory(at: parentDir)
    FileProviderStateStore.excludeFromBackup(fileURL)
    committed = true
  }

  private static func fullSyncFileDescriptor(_ fd: Int32) {
    if fcntl(fd, F_FULLFSYNC) != 0 {
      _ = Darwin.fsync(fd)
    }
  }

  private static func fullSyncDirectory(at directoryURL: URL) {
    let dirFd = directoryURL.withUnsafeFileSystemRepresentation { pathPtr -> Int32 in
      guard let pathPtr else { return -1 }
      return Darwin.open(pathPtr, O_RDONLY)
    }
    guard dirFd >= 0 else { return }
    defer { _ = Darwin.close(dirFd) }
    fullSyncFileDescriptor(dirFd)
  }
}
