import Foundation

/// Active Share Link summary captured from `POST /api/v1/drive/trash/impact`
/// when holding a Finder deletion for explicit User confirmation.
public struct TrashImpactShareLinkSummary: Codable, Equatable, Sendable {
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

/// Durable `trash_impact_hold` record written when deleting an item (or folder)
/// would revoke one or more unconfirmed active `Share Link`s.
public struct TrashImpactHoldRecord: Codable, Equatable, Sendable {
  public static let canonicalKind = "trash_impact_hold"

  public let kind: String
  public let holdId: String
  public let itemId: String
  public let itemKind: DriveItemKind
  public let itemName: String
  public let itemPath: String?
  public let expectedWriteEtag: String?
  public let activeShareLinks: [TrashImpactShareLinkSummary]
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
    kind: String = TrashImpactHoldRecord.canonicalKind,
    holdId: String,
    itemId: String,
    itemKind: DriveItemKind,
    itemName: String,
    itemPath: String? = nil,
    expectedWriteEtag: String? = nil,
    activeShareLinks: [TrashImpactShareLinkSummary],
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

public enum TrashHoldConfirmationAction: String, Codable, Equatable, Sendable {
  case confirmTrashAndRevokeShares = "confirm_trash_and_revoke_shares"
  case keepFile = "keep_file"
}

/// User confirmation intent written by the companion app / CLI and read/consumed
/// by the File Provider extension before executing `POST /api/v1/drive/trash`.
public struct TrashHoldConfirmationIntent: Codable, Equatable, Sendable {
  public let intentId: String
  public let holdId: String
  public let itemId: String
  public let action: TrashHoldConfirmationAction
  public let expectedWriteEtag: String?
  public let confirmedShareIds: [String]
  public let requestedAt: String
  public let requestedBy: DriveActionActor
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
    action: TrashHoldConfirmationAction,
    expectedWriteEtag: String? = nil,
    confirmedShareIds: [String],
    requestedAt: String,
    requestedBy: DriveActionActor,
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

  public func withConsumedAt(_ timestamp: String) -> TrashHoldConfirmationIntent {
    TrashHoldConfirmationIntent(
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

public struct TrashHoldDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let account: OutpostDriveAccountKey?
  public let updatedAt: String
  /// Active holds keyed strictly by `item_id` (at most one active hold per item).
  public let holds: [String: TrashImpactHoldRecord]
  /// Active confirmation intents keyed strictly by `item_id`.
  public let intents: [String: TrashHoldConfirmationIntent]

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case account
    case updatedAt = "updated_at"
    case holds
    case intents
  }

  public init(
    schemaVersion: Int = TrashHoldDocument.supportedSchemaVersion,
    account: OutpostDriveAccountKey? = nil,
    updatedAt: String,
    holds: [String: TrashImpactHoldRecord] = [:],
    intents: [String: TrashHoldConfirmationIntent] = [:]
  ) {
    self.schemaVersion = schemaVersion
    self.account = account
    self.updatedAt = updatedAt
    self.holds = holds
    self.intents = intents
  }
}

/// Cross-process atomic store for Share-Link Trash-impact holds and confirmation intents.
public final class TrashHoldStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<TrashHoldDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.trashHoldsURL,
      lockFileURL: layout.lockURL(named: "trash-holds")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<TrashHoldDocument> {
    storage.readStatus()
  }

  public func load(forAccount account: OutpostDriveAccountKey? = nil) -> TrashHoldDocument? {
    guard let doc = storage.read() else { return nil }
    if let account, doc.account != account {
      return nil
    }
    return doc
  }

  public func allHolds(forAccount account: OutpostDriveAccountKey? = nil) -> [TrashImpactHoldRecord] {
    guard let doc = load(forAccount: account) else { return [] }
    return doc.holds.values.sorted { lhs, rhs in
      let lDate = OutpostISO8601.parse(lhs.createdAt)
      let rDate = OutpostISO8601.parse(rhs.createdAt)
      if let lDate, let rDate, lDate != rDate {
        return lDate < rDate
      }
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt < rhs.createdAt
      }
      return lhs.holdId < rhs.holdId
    }
  }

  public func hold(forItemId itemId: String, forAccount account: OutpostDriveAccountKey? = nil) -> TrashImpactHoldRecord? {
    load(forAccount: account)?.holds[itemId]
  }

  /// Stores at most one active hold per `itemId` and clears any stale confirmation
  /// intent whose `holdId` no longer matches.
  public func upsertHold(
    _ hold: TrashImpactHoldRecord,
    account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let accountChanged = account != nil && existing?.account != nil && existing?.account != account
      var nextHolds = accountChanged ? [:] : (existing?.holds ?? [:])
      var nextIntents = accountChanged ? [:] : (existing?.intents ?? [:])

      nextHolds[hold.itemId] = hold
      if let existingIntent = nextIntents[hold.itemId], existingIntent.holdId != hold.holdId {
        nextIntents.removeValue(forKey: hold.itemId)
      }

      let next = TrashHoldDocument(
        account: account ?? existing?.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  public func removeHold(
    holdId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      if let account, existing.account != account {
        return (nil, ())
      }
      let matchingItemIds = existing.holds.values
        .filter { $0.holdId == holdId }
        .map(\.itemId)
      guard !matchingItemIds.isEmpty else {
        return (nil, ())
      }
      var nextHolds = existing.holds
      var nextIntents = existing.intents
      for itemId in matchingItemIds {
        nextHolds.removeValue(forKey: itemId)
        if nextIntents[itemId]?.holdId == holdId {
          nextIntents.removeValue(forKey: itemId)
        }
      }
      let next = TrashHoldDocument(
        account: existing.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  public func removeHoldForItem(
    itemId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, ()) }
      if let account, existing.account != account {
        return (nil, ())
      }
      var nextHolds = existing.holds
      var nextIntents = existing.intents
      let removedHold = nextHolds.removeValue(forKey: itemId) != nil
      let removedIntent = nextIntents.removeValue(forKey: itemId) != nil
      guard removedHold || removedIntent else {
        return (nil, ())
      }
      let next = TrashHoldDocument(
        account: existing.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  public func setConfirmationIntent(
    _ intent: TrashHoldConfirmationIntent,
    account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      let accountChanged = account != nil && existing?.account != nil && existing?.account != account
      let nextHolds = accountChanged ? [:] : (existing?.holds ?? [:])
      var nextIntents = accountChanged ? [:] : (existing?.intents ?? [:])
      nextIntents[intent.itemId] = intent
      let next = TrashHoldDocument(
        account: account ?? existing?.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      return (next, ())
    }
  }

  /// Returns an unconsumed confirmation intent for `itemId` ONLY when:
  /// - the document belongs to `account` (when specified),
  /// - `holdId` matches the active hold (when `holdId` is specified),
  /// - `expectedWriteEtag` matches exactly, AND
  /// - every currently active share ID in `activeShareIds` was explicitly confirmed
  ///   (so newly created Share Links are never revoked silently).
  public func pendingConfirmation(
    forItemId itemId: String,
    holdId: String? = nil,
    expectedWriteEtag: String?,
    activeShareIds: Set<String> = [],
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> TrashHoldConfirmationIntent? {
    guard let doc = load(forAccount: account),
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

  public func isTrashConfirmed(
    forItemId itemId: String,
    holdId: String? = nil,
    expectedWriteEtag: String?,
    activeShareIds: Set<String> = [],
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> Bool {
    guard let intent = pendingConfirmation(
      forItemId: itemId,
      holdId: holdId,
      expectedWriteEtag: expectedWriteEtag,
      activeShareIds: activeShareIds,
      forAccount: account
    ) else {
      return false
    }
    return intent.action == .confirmTrashAndRevokeShares
  }

  /// Clears an unconsumed confirmation intent matching `intentId` WITHOUT removing the
  /// underlying hold (used when a confirmed Trash API call fails definitely so the intent
  /// does not stay armed for the extension).
  @discardableResult
  public func clearConfirmationIntent(
    itemId: String,
    intentId: String,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> Bool {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, false) }
      if let account, existing.account != account {
        return (nil, false)
      }
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.consumedAt == nil,
            current.intentId == intentId else {
        return (nil, false)
      }
      nextIntents.removeValue(forKey: itemId)
      let next = TrashHoldDocument(
        account: existing.account,
        updatedAt: now,
        holds: existing.holds,
        intents: nextIntents
      )
      return (next, true)
    }
  }

  /// Atomically verifies `intentId` and `expectedWriteEtag` before consuming a confirmation
  /// intent and removing its hold, preventing a concurrent decision change from being clobbered.
  @discardableResult
  public func consumeConfirmation(
    itemId: String,
    intentId: String,
    expectedWriteEtag: String?,
    forAccount account: OutpostDriveAccountKey? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> TrashHoldConfirmationIntent? {
    try storage.updateIfNeeded { existing in
      guard let existing else { return (nil, nil) }
      if let account, existing.account != account {
        return (nil, nil)
      }
      var nextHolds = existing.holds
      var nextIntents = existing.intents
      guard let current = nextIntents[itemId],
            current.consumedAt == nil,
            current.intentId == intentId,
            current.expectedWriteEtag == expectedWriteEtag else {
        return (nil, nil)
      }
      let consumed = current.withConsumedAt(now)
      nextIntents.removeValue(forKey: itemId)
      if nextHolds[itemId]?.holdId == current.holdId {
        nextHolds.removeValue(forKey: itemId)
      }
      let next = TrashHoldDocument(
        account: existing.account,
        updatedAt: now,
        holds: nextHolds,
        intents: nextIntents
      )
      return (next, consumed)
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
