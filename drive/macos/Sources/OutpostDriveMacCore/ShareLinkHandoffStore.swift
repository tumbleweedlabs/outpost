import Foundation

public enum ShareLinkHandoffStatus: String, Codable, Equatable, Sendable {
  case pending
  case delivered
  case failed
}

/// Short-lived App Group clipboard/notification handoff written by `.appex` during
/// Finder's Copy Share Link action BEFORE waking/notifying the companion app so
/// the URL is never silently dropped when the companion app is closed.
public struct ShareLinkClipboardHandoffRecord: Codable, Equatable, Sendable {
  public let handoffId: String
  public let itemId: String
  public let itemName: String
  public let shareId: String
  public let shareUrl: String
  public let createdAt: String
  public let expiresAt: String
  public let status: ShareLinkHandoffStatus
  public let deliveredAt: String?
  public let errorMessage: String?

  public enum CodingKeys: String, CodingKey {
    case handoffId = "handoff_id"
    case itemId = "item_id"
    case itemName = "item_name"
    case shareId = "share_id"
    case shareUrl = "share_url"
    case createdAt = "created_at"
    case expiresAt = "expires_at"
    case status
    case deliveredAt = "delivered_at"
    case errorMessage = "error_message"
  }

  public init(
    handoffId: String,
    itemId: String,
    itemName: String,
    shareId: String,
    shareUrl: String,
    createdAt: String,
    expiresAt: String,
    status: ShareLinkHandoffStatus = .pending,
    deliveredAt: String? = nil,
    errorMessage: String? = nil
  ) {
    self.handoffId = handoffId
    self.itemId = itemId
    self.itemName = itemName
    self.shareId = shareId
    self.shareUrl = shareUrl
    self.createdAt = createdAt
    self.expiresAt = expiresAt
    self.status = status
    self.deliveredAt = deliveredAt
    self.errorMessage = errorMessage
  }

  public func isExpired(asOf timestamp: String) -> Bool {
    guard let expDate = OutpostISO8601.parse(expiresAt),
          let nowDate = OutpostISO8601.parse(timestamp) else {
      // Treat unparseable timestamps conservatively as expired so broken records never linger.
      return true
    }
    return expDate <= nowDate
  }

  public func markedDelivered(at timestamp: String) -> ShareLinkClipboardHandoffRecord {
    ShareLinkClipboardHandoffRecord(
      handoffId: handoffId,
      itemId: itemId,
      itemName: itemName,
      shareId: shareId,
      shareUrl: shareUrl,
      createdAt: createdAt,
      expiresAt: expiresAt,
      status: .delivered,
      deliveredAt: timestamp,
      errorMessage: nil
    )
  }

  public func markedFailed(message: String) -> ShareLinkClipboardHandoffRecord {
    ShareLinkClipboardHandoffRecord(
      handoffId: handoffId,
      itemId: itemId,
      itemName: itemName,
      shareId: shareId,
      shareUrl: shareUrl,
      createdAt: createdAt,
      expiresAt: expiresAt,
      status: .failed,
      deliveredAt: deliveredAt,
      errorMessage: message
    )
  }
}

public struct ShareLinkHandoffDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let updatedAt: String
  public let records: [ShareLinkClipboardHandoffRecord]

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case updatedAt = "updated_at"
    case records
  }

  public init(
    schemaVersion: Int = ShareLinkHandoffDocument.supportedSchemaVersion,
    updatedAt: String,
    records: [ShareLinkClipboardHandoffRecord] = []
  ) {
    self.schemaVersion = schemaVersion
    self.updatedAt = updatedAt
    self.records = records
  }
}

/// Cross-process atomic store for Copy Share Link clipboard/notification handoffs.
public final class ShareLinkHandoffStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<ShareLinkHandoffDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.shareLinkHandoffsURL,
      lockFileURL: layout.lockURL(named: "share-link-handoffs")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<ShareLinkHandoffDocument> {
    storage.readStatus()
  }

  public func load() -> ShareLinkHandoffDocument? {
    storage.read()
  }

  public func enqueue(
    _ record: ShareLinkClipboardHandoffRecord,
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.update { existing in
      var nextRecords = existing?.records ?? []
      nextRecords.removeAll { $0.handoffId == record.handoffId }
      nextRecords.append(record)
      let next = ShareLinkHandoffDocument(updatedAt: now, records: nextRecords)
      return (next, ())
    }
  }

  public func pendingRecords(asOf timestamp: String = OutpostISO8601.format()) -> [ShareLinkClipboardHandoffRecord] {
    guard let records = storage.read()?.records else { return [] }
    return records.filter { $0.status == .pending && !$0.isExpired(asOf: timestamp) }
  }

  /// Transitions `.pending -> .delivered` atomically. Returns `nil` if already
  /// delivered or failed so concurrent URL-wake and XPC-drain paths never double-deliver.
  @discardableResult
  public func markDelivered(
    handoffId: String,
    now: String = OutpostISO8601.format()
  ) throws -> ShareLinkClipboardHandoffRecord? {
    try storage.updateIfNeeded { existing in
      var records = existing?.records ?? []
      guard let idx = records.firstIndex(where: { $0.handoffId == handoffId }),
            records[idx].status == .pending else {
        return (nil, nil)
      }
      let updated = records[idx].markedDelivered(at: now)
      records[idx] = updated
      return (ShareLinkHandoffDocument(updatedAt: now, records: records), updated)
    }
  }

  /// Transitions `.pending -> .failed` atomically. Returns `nil` if already delivered or failed.
  @discardableResult
  public func markFailed(
    handoffId: String,
    errorMessage: String,
    now: String = OutpostISO8601.format()
  ) throws -> ShareLinkClipboardHandoffRecord? {
    try storage.updateIfNeeded { existing in
      var records = existing?.records ?? []
      guard let idx = records.firstIndex(where: { $0.handoffId == handoffId }),
            records[idx].status == .pending else {
        return (nil, nil)
      }
      let updated = records[idx].markedFailed(message: errorMessage)
      records[idx] = updated
      return (ShareLinkHandoffDocument(updatedAt: now, records: records), updated)
    }
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func pruneExpiredAndDelivered(
    asOf timestamp: String = OutpostISO8601.format(),
    now: String = OutpostISO8601.format()
  ) throws {
    try storage.updateIfNeeded { existing in
      guard let existing else {
        return (nil, ())
      }
      let kept = existing.records.filter {
        $0.status == .pending && !$0.isExpired(asOf: timestamp)
      }
      guard kept.count != existing.records.count else {
        return (nil, ())
      }
      return (ShareLinkHandoffDocument(updatedAt: now, records: kept), ())
    }
  }

  public func clear() throws {
    try storage.clear()
  }
}
