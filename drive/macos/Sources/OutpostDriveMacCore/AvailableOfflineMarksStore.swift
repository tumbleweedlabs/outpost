import Foundation

public enum DriveItemKind: String, Codable, Equatable, Sendable {
  case file
  case folder
}

public enum DriveActionActor: String, Codable, Equatable, Sendable {
  case app
  case cli
  case finder
  case `extension`
  case compatibility
}

/// Durable `Available Offline` mark written by the companion app / CLI and read by
/// the File Provider extension (`contentPolicy`) and global Free Up Space.
public struct AvailableOfflineMark: Codable, Equatable, Sendable {
  public let itemId: String
  public let itemKind: DriveItemKind
  public let itemName: String
  public let relativePath: String
  public let markedAt: String
  public let markedBy: DriveActionActor

  public enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case itemKind = "item_kind"
    case itemName = "item_name"
    case relativePath = "relative_path"
    case markedAt = "marked_at"
    case markedBy = "marked_by"
  }

  public init(
    itemId: String,
    itemKind: DriveItemKind,
    itemName: String,
    relativePath: String,
    markedAt: String,
    markedBy: DriveActionActor = .app
  ) {
    self.itemId = itemId
    self.itemKind = itemKind
    self.itemName = itemName
    self.relativePath = relativePath
    self.markedAt = markedAt
    self.markedBy = markedBy
  }
}

public struct AvailableOfflineMarksDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let account: OutpostDriveAccountKey?
  public let updatedAt: String
  public let marks: [String: AvailableOfflineMark]

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case account
    case updatedAt = "updated_at"
    case marks
  }

  public init(
    schemaVersion: Int = AvailableOfflineMarksDocument.supportedSchemaVersion,
    account: OutpostDriveAccountKey? = nil,
    updatedAt: String,
    marks: [String: AvailableOfflineMark] = [:]
  ) {
    self.schemaVersion = schemaVersion
    self.account = account
    self.updatedAt = updatedAt
    self.marks = marks
  }
}

/// Cross-process atomic store for durable `Available Offline` marks.
///
/// Eviction callers (e.g., global Free Up Space) should use the `*Checked` throwing
/// APIs so a corrupt or newer-schema marks file never causes marked files to be evicted.
public final class AvailableOfflineMarksStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<AvailableOfflineMarksDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.availableOfflineMarksURL,
      lockFileURL: layout.lockURL(named: "available-offline-marks")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<AvailableOfflineMarksDocument> {
    storage.readStatus()
  }

  public func load(forAccount account: OutpostDriveAccountKey? = nil) -> AvailableOfflineMarksDocument? {
    guard let doc = storage.read() else { return nil }
    if let account, doc.account != account {
      return nil
    }
    return doc
  }

  public func loadChecked(forAccount account: OutpostDriveAccountKey? = nil) throws -> AvailableOfflineMarksDocument? {
    guard let doc = try storage.readChecked() else { return nil }
    if let account, doc.account != account {
      return nil
    }
    return doc
  }

  public func allMarks(forAccount account: OutpostDriveAccountKey? = nil) -> [AvailableOfflineMark] {
    guard let doc = load(forAccount: account) else { return [] }
    return doc.marks.values.sorted {
      if $0.relativePath != $1.relativePath {
        return $0.relativePath < $1.relativePath
      }
      return $0.itemId < $1.itemId
    }
  }

  public func mark(itemId: String, forAccount account: OutpostDriveAccountKey? = nil) -> AvailableOfflineMark? {
    load(forAccount: account)?.marks[itemId]
  }

  public func isMarked(itemId: String, forAccount account: OutpostDriveAccountKey? = nil) -> Bool {
    mark(itemId: itemId, forAccount: account) != nil
  }

  /// Throwing variant for eviction decisions: throws on corrupt/unreadable files
  /// instead of returning `false`.
  public func isMarkedChecked(itemId: String, forAccount account: OutpostDriveAccountKey? = nil) throws -> Bool {
    try loadChecked(forAccount: account)?.marks[itemId] != nil
  }

  /// Returns `true` if `itemId` itself is marked or any ancestor folder in
  /// `ancestorItemIds` is marked `Available Offline`.
  public func isCoveredByMark(
    itemId: String,
    ancestorItemIds: [String],
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> Bool {
    guard let marks = load(forAccount: account)?.marks else { return false }
    if marks[itemId] != nil {
      return true
    }
    return ancestorItemIds.contains { ancestorId in
      marks[ancestorId]?.itemKind == .folder
    }
  }

  /// Throwing variant for global Free Up Space: throws on corrupt/unreadable files
  /// so protected items are never evicted accidentally.
  public func isCoveredByMarkChecked(
    itemId: String,
    ancestorItemIds: [String],
    forAccount account: OutpostDriveAccountKey? = nil
  ) throws -> Bool {
    guard let marks = try loadChecked(forAccount: account)?.marks else { return false }
    if marks[itemId] != nil {
      return true
    }
    return ancestorItemIds.contains { ancestorId in
      marks[ancestorId]?.itemKind == .folder
    }
  }

  public func setMark(
    _ mark: AvailableOfflineMark,
    account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let accountChanged = account != nil && existing?.account != nil && existing?.account != account
      var nextMarks = accountChanged ? [:] : (existing?.marks ?? [:])
      nextMarks[mark.itemId] = mark
      let next = AvailableOfflineMarksDocument(
        account: account ?? existing?.account,
        updatedAt: now,
        marks: nextMarks
      )
      return (next, ())
    }
  }

  public func removeMark(
    itemId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      if let account, existing.account != account {
        return (nil, ())
      }
      var nextMarks = existing.marks
      guard nextMarks.removeValue(forKey: itemId) != nil else {
        return (nil, ())
      }
      let next = AvailableOfflineMarksDocument(
        account: existing.account,
        updatedAt: now,
        marks: nextMarks
      )
      return (next, ())
    }
  }

  public func replaceAll(
    _ marks: [AvailableOfflineMark],
    account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    let map = Dictionary(marks.map { ($0.itemId, $0) }, uniquingKeysWith: { _, latest in latest })
    try storage.write(
      AvailableOfflineMarksDocument(
        account: account,
        updatedAt: now,
        marks: map
      )
    )
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func clear() throws {
    try storage.clear()
  }
}
