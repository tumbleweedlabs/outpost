import Foundation

public enum ConflictResolutionStrategy: String, Codable, Equatable, Sendable {
  case keepMine = "keep_mine"
  case keepServer = "keep_server"
  case keepBoth = "keep_both"

  /// Whether resolving with this strategy requires the File Provider extension to
  /// return the server item with `shouldFetchContent = true` so `fileproviderd`
  /// replaces the local disk bytes with the server version cleanly.
  public var defaultShouldFetchContent: Bool {
    switch self {
    case .keepMine:
      return false
    case .keepServer, .keepBoth:
      return true
    }
  }
}

public enum ConflictResolutionIntentState: String, Codable, Equatable, Sendable {
  case pending
  case appliedByExtension = "applied_by_extension"
  case completed
  case failed
}

/// Cross-process conflict resolution intent written by the companion app / CLI and
/// observed by the File Provider extension (specifically carrying `should_fetch_content`
/// for Keep the server's and the restore step of Keep both).
public struct ConflictResolutionIntent: Codable, Equatable, Sendable {
  public let intentId: String
  public let conflictId: String
  public let itemId: String
  public let strategy: ConflictResolutionStrategy
  public let shouldFetchContent: Bool
  public let targetServerWriteEtag: String?
  public let expectedLocalContentSha256: String?
  public let conflictCopyFilename: String?
  public let state: ConflictResolutionIntentState
  public let errorMessage: String?
  public let requestedAt: String
  public let updatedAt: String
  public let requestedBy: DriveActionActor

  public enum CodingKeys: String, CodingKey {
    case intentId = "intent_id"
    case conflictId = "conflict_id"
    case itemId = "item_id"
    case strategy
    case shouldFetchContent = "should_fetch_content"
    case targetServerWriteEtag = "target_server_write_etag"
    case expectedLocalContentSha256 = "expected_local_content_sha256"
    case conflictCopyFilename = "conflict_copy_filename"
    case state
    case errorMessage = "error_message"
    case requestedAt = "requested_at"
    case updatedAt = "updated_at"
    case requestedBy = "requested_by"
  }

  public init(
    intentId: String,
    conflictId: String,
    itemId: String,
    strategy: ConflictResolutionStrategy,
    shouldFetchContent: Bool? = nil,
    targetServerWriteEtag: String? = nil,
    expectedLocalContentSha256: String? = nil,
    conflictCopyFilename: String? = nil,
    state: ConflictResolutionIntentState = .pending,
    errorMessage: String? = nil,
    requestedAt: String,
    updatedAt: String? = nil,
    requestedBy: DriveActionActor
  ) {
    self.intentId = intentId
    self.conflictId = conflictId
    self.itemId = itemId
    self.strategy = strategy
    self.shouldFetchContent = shouldFetchContent ?? strategy.defaultShouldFetchContent
    self.targetServerWriteEtag = targetServerWriteEtag
    self.expectedLocalContentSha256 = expectedLocalContentSha256?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    self.conflictCopyFilename = conflictCopyFilename
    self.state = state
    self.errorMessage = errorMessage
    self.requestedAt = requestedAt
    self.updatedAt = updatedAt ?? requestedAt
    self.requestedBy = requestedBy
  }

  public func transitioning(
    to nextState: ConflictResolutionIntentState,
    errorMessage: String? = nil,
    updatedAt: String
  ) -> ConflictResolutionIntent {
    ConflictResolutionIntent(
      intentId: intentId,
      conflictId: conflictId,
      itemId: itemId,
      strategy: strategy,
      shouldFetchContent: shouldFetchContent,
      targetServerWriteEtag: targetServerWriteEtag,
      expectedLocalContentSha256: expectedLocalContentSha256,
      conflictCopyFilename: conflictCopyFilename,
      state: nextState,
      errorMessage: errorMessage,
      requestedAt: requestedAt,
      updatedAt: updatedAt,
      requestedBy: requestedBy
    )
  }
}

public struct ConflictResolutionIntentsDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let account: OutpostDriveAccountKey?
  public let updatedAt: String
  public let intents: [String: ConflictResolutionIntent]

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case account
    case updatedAt = "updated_at"
    case intents
  }

  public init(
    schemaVersion: Int = ConflictResolutionIntentsDocument.supportedSchemaVersion,
    account: OutpostDriveAccountKey? = nil,
    updatedAt: String,
    intents: [String: ConflictResolutionIntent] = [:]
  ) {
    self.schemaVersion = schemaVersion
    self.account = account
    self.updatedAt = updatedAt
    self.intents = intents
  }
}

/// Cross-process atomic store for user conflict resolution intents.
public final class ConflictResolutionIntentStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<ConflictResolutionIntentsDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.conflictResolutionIntentsURL,
      lockFileURL: layout.lockURL(named: "conflict-resolutions")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<ConflictResolutionIntentsDocument> {
    storage.readStatus()
  }

  public func load(forAccount account: OutpostDriveAccountKey? = nil) -> ConflictResolutionIntentsDocument? {
    guard let doc = storage.read() else { return nil }
    if let account, doc.account != account {
      return nil
    }
    return doc
  }

  public func allIntents(forAccount account: OutpostDriveAccountKey? = nil) -> [ConflictResolutionIntent] {
    guard let doc = load(forAccount: account) else { return [] }
    return doc.intents.values.sorted { lhs, rhs in
      let lDate = OutpostISO8601.parse(lhs.requestedAt)
      let rDate = OutpostISO8601.parse(rhs.requestedAt)
      if let lDate, let rDate, lDate != rDate {
        return lDate < rDate
      }
      if lhs.requestedAt != rhs.requestedAt {
        return lhs.requestedAt < rhs.requestedAt
      }
      return lhs.itemId < rhs.itemId
    }
  }

  public func intent(forItemId itemId: String, forAccount account: OutpostDriveAccountKey? = nil) -> ConflictResolutionIntent? {
    load(forAccount: account)?.intents[itemId]
  }

  /// Returns `true` strictly while a `.pending` resolution intent requests
  /// `shouldFetchContent = true` for `itemId`.
  public func shouldFetchContent(forItemId itemId: String, forAccount account: OutpostDriveAccountKey? = nil) -> Bool {
    guard let intent = intent(forItemId: itemId, forAccount: account) else { return false }
    return intent.state == .pending && intent.shouldFetchContent
  }

  public func upsertIntent(
    _ intent: ConflictResolutionIntent,
    account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let accountChanged = account != nil && existing?.account != nil && existing?.account != account
      var nextIntents = accountChanged ? [:] : (existing?.intents ?? [:])
      nextIntents[intent.itemId] = intent
      let next = ConflictResolutionIntentsDocument(
        account: account ?? existing?.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  /// Transitions `.pending -> .appliedByExtension` only if `intentId` matches.
  @discardableResult
  public func markApplied(
    itemId: String,
    intentId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> ConflictResolutionIntent? {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, nil) }
      if let account, existing.account != account {
        return (nil, nil)
      }
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.intentId == intentId,
            current.state == .pending else {
        return (nil, nil)
      }
      let updated = current.transitioning(to: .appliedByExtension, updatedAt: now)
      nextIntents[itemId] = updated
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, updated)
    }
  }

  /// Transitions `.pending | .appliedByExtension -> .completed` only if `intentId` matches.
  @discardableResult
  public func markCompleted(
    itemId: String,
    intentId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> ConflictResolutionIntent? {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, nil) }
      if let account, existing.account != account {
        return (nil, nil)
      }
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.intentId == intentId,
            current.state == .pending || current.state == .appliedByExtension else {
        return (nil, nil)
      }
      let updated = current.transitioning(to: .completed, updatedAt: now)
      nextIntents[itemId] = updated
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, updated)
    }
  }

  /// Transitions `.pending | .appliedByExtension -> .failed` only if `intentId` matches.
  @discardableResult
  public func markFailed(
    itemId: String,
    intentId: String,
    errorMessage: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> ConflictResolutionIntent? {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, nil) }
      if let account, existing.account != account {
        return (nil, nil)
      }
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.intentId == intentId,
            current.state == .pending || current.state == .appliedByExtension else {
        return (nil, nil)
      }
      let updated = current.transitioning(to: .failed, errorMessage: errorMessage, updatedAt: now)
      nextIntents[itemId] = updated
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, updated)
    }
  }

  public func removeIntent(
    itemId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      if let account, existing.account != account {
        return (nil, ())
      }
      var nextIntents = existing.intents
      guard nextIntents.removeValue(forKey: itemId) != nil else {
        return (nil, ())
      }
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  public func removeIntent(
    conflictId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      if let account, existing.account != account {
        return (nil, ())
      }
      let nextIntents = existing.intents.filter { $0.value.conflictId != conflictId }
      guard nextIntents.count != existing.intents.count else {
        return (nil, ())
      }
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  public func pruneTerminalIntents(now: String = OutpostISO8601.format()) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      let active = existing.intents.filter {
        $0.value.state == .pending || $0.value.state == .appliedByExtension
      }
      guard active.count != existing.intents.count else {
        return (nil, ())
      }
      let next = ConflictResolutionIntentsDocument(
        account: existing.account,
        updatedAt: now,
        intents: active
      )
      return (next, ())
    }
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func clear() throws {
    try storage.clear()
  }
}
