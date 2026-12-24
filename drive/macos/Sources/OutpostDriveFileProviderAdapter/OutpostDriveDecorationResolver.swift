import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore

/// Thread-safe per-item sync error tracker for Finder's `Sync Error` badge decoration.
/// Tracks non-conflict, non-transient item failures (e.g. quota, permanent 4xx, read-only,
/// unsupported type) and clears automatically once the item succeeds or resets.
public final class OutpostDriveSyncErrorTracker: @unchecked Sendable {
  private static let maxEntries = 4096

  private let lock = NSLock()
  private var itemErrors: [String: String] = [:]

  public init() {}

  public func recordError(forItemId itemId: String, reason: String = "sync_error") {
    guard !itemId.isEmpty, itemId != FileProviderConstants.rootIdentifier else { return }
    lock.withLock {
      if itemErrors.count >= Self.maxEntries, itemErrors[itemId] == nil {
        itemErrors.removeAll(keepingCapacity: true)
      }
      itemErrors[itemId] = reason
    }
  }

  public func clearError(forItemId itemId: String) {
    _ = lock.withLock {
      itemErrors.removeValue(forKey: itemId)
    }
  }

  public func clearAll() {
    lock.withLock {
      itemErrors.removeAll()
    }
  }

  public func erroredItemIDs() -> Set<String> {
    lock.withLock { Set(itemErrors.keys) }
  }

  public func hasError(forItemId itemId: String) -> Bool {
    lock.withLock { itemErrors[itemId] != nil }
  }
}

/// Best-effort tracker of Drive items with active `Share Link`s so Finder renders the
/// `Sharing` label category (`Shared`) without ever blocking enumeration when offline.
public final class OutpostDriveActiveShareTracker: @unchecked Sendable {
  public static let defaultTTLSeconds: TimeInterval = 30.0
  private static let maxPaginationPages = 20

  private let lock = NSLock()
  private let trashHoldStore: TrashHoldStore?
  private let ttlSeconds: TimeInterval
  private let clock: @Sendable () -> Date

  private var serverActiveItemIDs: Set<String> = []
  private var overrideGeneration: UInt64 = 0
  private var localSharedOverrides: [String: UInt64] = [:]
  private var localUnsharedOverrides: [String: UInt64] = [:]
  private var lastRefreshedAt: Date?
  private var lastRefreshedAccount: OutpostDriveAccountKey?

  public init(
    trashHoldStore: TrashHoldStore? = nil,
    ttlSeconds: TimeInterval = OutpostDriveActiveShareTracker.defaultTTLSeconds,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.trashHoldStore = trashHoldStore
    self.ttlSeconds = max(0, ttlSeconds)
    self.clock = clock
  }

  public func markItemShared(_ itemId: String) {
    guard !itemId.isEmpty, itemId != FileProviderConstants.rootIdentifier else { return }
    lock.withLock {
      overrideGeneration &+= 1
      localUnsharedOverrides.removeValue(forKey: itemId)
      localSharedOverrides[itemId] = overrideGeneration
    }
  }

  public func markItemUnshared(_ itemId: String) {
    guard !itemId.isEmpty else { return }
    lock.withLock {
      overrideGeneration &+= 1
      localSharedOverrides.removeValue(forKey: itemId)
      serverActiveItemIDs.remove(itemId)
      localUnsharedOverrides[itemId] = overrideGeneration
    }
  }

  public func replaceServerActiveItemIDs(
    _ ids: Set<String>,
    forAccount account: OutpostDriveAccountKey?,
    clearingOverridesUpToGeneration maxClearedGeneration: UInt64? = nil
  ) {
    let now = clock()
    lock.withLock {
      serverActiveItemIDs = ids
      if let maxClearedGeneration {
        localSharedOverrides = localSharedOverrides.filter { $0.value > maxClearedGeneration }
        localUnsharedOverrides = localUnsharedOverrides.filter { $0.value > maxClearedGeneration }
      } else {
        localSharedOverrides.removeAll()
        localUnsharedOverrides.removeAll()
      }
      lastRefreshedAt = now
      lastRefreshedAccount = account
    }
  }

  public func invalidateCache() {
    lock.withLock {
      lastRefreshedAt = nil
    }
  }

  public func reset() {
    lock.withLock {
      serverActiveItemIDs.removeAll()
      localSharedOverrides.removeAll()
      localUnsharedOverrides.removeAll()
      lastRefreshedAt = nil
      lastRefreshedAccount = nil
    }
  }

  /// Returns all item IDs currently known to have at least one active `Share Link`
  /// (combining server snapshot, immediate local Copy Share Link overrides, and any
  /// active `TrashHoldStore` records for the signed-in account).
  public func snapshotActiveShareItemIDs(forAccount account: OutpostDriveAccountKey?) -> Set<String> {
    var result = lock.withLock { () -> Set<String> in
      var combined: Set<String>
      if let account, let lastAccount = lastRefreshedAccount, lastAccount != account {
        combined = []
      } else {
        combined = serverActiveItemIDs
      }
      combined.formUnion(localSharedOverrides.keys)
      combined.subtract(localUnsharedOverrides.keys)
      return combined
    }

    if let holds = trashHoldStore?.allHolds(forAccount: account) {
      for hold in holds where hold.affectedShareCount > 0 || !hold.activeShareLinks.isEmpty {
        result.insert(hold.itemId)
        for link in hold.activeShareLinks {
          result.insert(link.itemId)
        }
      }
    }
    return result
  }

  /// Best-effort synchronous refresh against `GET /api/v1/shares?lifecycle=current`
  /// using the extension's authenticated HTTP client. Silently retains the last known
  /// set when offline, unauthorized, or unsupported so enumeration never fails.
  public func refreshIfNeeded(
    service: FileProviderService,
    account: OutpostDriveAccountKey?,
    force: Bool = false
  ) {
    guard let account else {
      reset()
      return
    }
    let now = clock()
    let (needsRefresh, startGeneration): (Bool, UInt64) = lock.withLock {
      let gen = overrideGeneration
      if force { return (true, gen) }
      if lastRefreshedAccount != account { return (true, gen) }
      guard let lastRefreshedAt else { return (true, gen) }
      return (now.timeIntervalSince(lastRefreshedAt) >= ttlSeconds, gen)
    }
    guard needsRefresh else { return }

    let tokenOutcome = FileProviderAuthHelper.acquireAccessToken(
      authStore: service.authStore,
      now: now,
      protocolRevision: service.protocolRevision
    )
    guard case .ready(let context) = tokenOutcome else {
      return
    }

    var collected = Set<String>()
    var cursor: String?
    var seenCursors = Set<String>()

    for _ in 0..<Self.maxPaginationPages {
      var queryItems = [
        URLQueryItem(name: "lifecycle", value: "current"),
        URLQueryItem(name: "limit", value: "200"),
      ]
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "cursor", value: cursor))
      }
      guard let base = URL(string: context.instanceUrl),
            var components = URLComponents(url: base.appendingPathComponent("api/v1/shares"), resolvingAgainstBaseURL: false) else {
        return
      }
      components.queryItems = queryItems
      guard let url = components.url else { return }

      let req = FileProviderHttpRequest(
        method: "GET",
        url: url,
        headers: [
          "Authorization": "Bearer \(context.accessToken)",
          "Accept": "application/json",
          OutpostClientProfile.drive.protocolHeaderName: String(service.protocolRevision),
        ]
      )
      guard let resp = try? service.httpClient.send(req),
            (200...299).contains(resp.statusCode),
            let page = try? JSONDecoder().decode(ActiveShareLinkListPageDTO.self, from: resp.body) else {
        return
      }

      for item in page.items {
        let status = (item.status ?? "active").lowercased()
        if status == "active", !item.itemId.isEmpty {
          collected.insert(item.itemId)
        }
      }

      if !page.hasMore {
        replaceServerActiveItemIDs(
          collected,
          forAccount: account,
          clearingOverridesUpToGeneration: startGeneration
        )
        return
      }
      guard let next = page.nextCursor?.trimmingCharacters(in: .whitespacesAndNewlines),
            !next.isEmpty,
            seenCursors.insert(next).inserted else {
        replaceServerActiveItemIDs(
          collected,
          forAccount: account,
          clearingOverridesUpToGeneration: startGeneration
        )
        return
      }
      cursor = next
    }

    replaceServerActiveItemIDs(
      collected,
      forAccount: account,
      clearingOverridesUpToGeneration: startGeneration
    )
  }
}

private struct ActiveShareLinkListPageDTO: Decodable {
  struct ShareEntry: Decodable {
    let itemId: String
    let status: String?

    enum CodingKeys: String, CodingKey {
      case itemId = "item_id"
      case status
    }
  }

  let items: [ShareEntry]
  let nextCursor: String?
  let hasMore: Bool

  enum CodingKeys: String, CodingKey {
    case items
    case nextCursor = "next_cursor"
    case hasMore = "has_more"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    items = try c.decodeIfPresent([ShareEntry].self, forKey: .items) ?? []
    nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor)
    hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
  }
}

/// Immutable per-batch snapshot of decoration states used during enumeration and item lookup.
public struct OutpostDriveDecorationSnapshot: Equatable, Sendable {
  public let conflictedItemIDs: Set<String>
  public let erroredItemIDs: Set<String>
  public let activeShareItemIDs: Set<String>

  public init(
    conflictedItemIDs: Set<String> = [],
    erroredItemIDs: Set<String> = [],
    activeShareItemIDs: Set<String> = []
  ) {
    self.conflictedItemIDs = conflictedItemIDs
    self.erroredItemIDs = erroredItemIDs
    self.activeShareItemIDs = activeShareItemIDs
  }

  public var allDecoratedItemIDs: Set<String> {
    conflictedItemIDs.union(erroredItemIDs).union(activeShareItemIDs)
  }
}

/// Resolves macOS Finder `NSFileProviderItemDecorating` identifiers with strict priority:
/// - `Badge` category (icon overlay, at most 1): (1) Conflict > (2) Sync Error.
/// - `Sharing` category (adjacent label): active `Share Link`, rendered independently so
///   it never collides with a Conflict or Sync Error badge.
public final class OutpostDriveDecorationResolver: Sendable {
  public let config: OutpostDriveMacConfig
  public let conflictHandoffStore: FileProviderConflictHandoffStore?
  public let trashHoldStore: TrashHoldStore?
  public let syncErrorTracker: OutpostDriveSyncErrorTracker
  public let activeShareTracker: OutpostDriveActiveShareTracker

  public init(
    config: OutpostDriveMacConfig,
    conflictHandoffStore: FileProviderConflictHandoffStore? = nil,
    trashHoldStore: TrashHoldStore? = nil,
    syncErrorTracker: OutpostDriveSyncErrorTracker = OutpostDriveSyncErrorTracker(),
    activeShareTracker: OutpostDriveActiveShareTracker = OutpostDriveActiveShareTracker()
  ) {
    self.config = config
    self.conflictHandoffStore = conflictHandoffStore
    self.trashHoldStore = trashHoldStore
    self.syncErrorTracker = syncErrorTracker
    self.activeShareTracker = activeShareTracker
  }

  public func snapshot(forAccount account: OutpostDriveAccountKey?) -> OutpostDriveDecorationSnapshot {
    var conflicted = Set<String>()
    if let conflictHandoffStore {
      for envelope in conflictHandoffStore.listConflictEnvelopes() {
        if let account {
          let envAccount = OutpostDriveAccountKey(
            instanceUrl: envelope.instanceUrl,
            userId: envelope.userId
          )
          guard envAccount == account else { continue }
        }
        conflicted.insert(envelope.itemId)
      }
    }
    if let holds = trashHoldStore?.allHolds(forAccount: account) {
      for hold in holds {
        conflicted.insert(hold.itemId)
      }
    }

    let errored = syncErrorTracker.erroredItemIDs()
    let shared = activeShareTracker.snapshotActiveShareItemIDs(forAccount: account)

    return OutpostDriveDecorationSnapshot(
      conflictedItemIDs: conflicted,
      erroredItemIDs: errored,
      activeShareItemIDs: shared
    )
  }

  public func decorations(
    forItemIdentifier itemIdentifier: String,
    snapshot: OutpostDriveDecorationSnapshot
  ) -> [NSFileProviderItemDecorationIdentifier] {
    guard !itemIdentifier.isEmpty,
          itemIdentifier != FileProviderConstants.rootIdentifier,
          itemIdentifier != FileProviderConstants.workingSetIdentifier else {
      return []
    }

    var result: [NSFileProviderItemDecorationIdentifier] = []

    // Category: Badge — strict priority: (1) Conflict > (2) Sync Error.
    if snapshot.conflictedItemIDs.contains(itemIdentifier) {
      result.append(NSFileProviderItemDecorationIdentifier(config.conflictDecorationIdentifier))
    } else if snapshot.erroredItemIDs.contains(itemIdentifier) {
      result.append(NSFileProviderItemDecorationIdentifier(config.syncErrorDecorationIdentifier))
    }

    // Category: Sharing — independent slot, never collides with Badge.
    if snapshot.activeShareItemIDs.contains(itemIdentifier) {
      result.append(NSFileProviderItemDecorationIdentifier(config.shareLinkDecorationIdentifier))
    }

    return result
  }

  /// Computes a compact deterministic map of `itemId -> signature` for every decorated
  /// item in `snapshot` so `.workingSet` `enumerateChanges` emits decoration transitions
  /// cleanly even when zero server item changes occurred.
  public func decorationSignatures(
    from snapshot: OutpostDriveDecorationSnapshot
  ) -> [String: String] {
    var map: [String: String] = [:]
    for itemId in snapshot.allDecoratedItemIDs {
      let decs = decorations(forItemIdentifier: itemId, snapshot: snapshot)
      if !decs.isEmpty {
        map[itemId] = decs.map(\.rawValue).joined(separator: ",")
      }
    }
    return map
  }
}

// MARK: - Bounded App Group Sync Anchor Snapshot Store (<= 500-byte NSFileProviderSyncAnchor Cap)

/// Local-state snapshot referenced by a compact 16-hex-char `snapshot_id` inside
/// `OutpostDriveSyncAnchorPayload` so `NSFileProviderSyncAnchor.rawValue` ALWAYS stays
/// well below Apple's 500-byte limit (`NSFileProviderEnumerating.h:99`) even with
/// thousands of Available Offline marks and decorated items.
public struct OutpostDriveAnchorSnapshot: Codable, Equatable, Sendable {
  public let snapshotId: String
  public let markedItemIds: [String]
  public let decoratedItemSignatures: [String: String]

  public enum CodingKeys: String, CodingKey {
    case snapshotId = "snapshot_id"
    case markedItemIds = "marked_item_ids"
    case decoratedItemSignatures = "decorated_item_signatures"
  }

  public init(
    markedItemIds: Set<String>,
    decoratedItemSignatures: [String: String]
  ) {
    let sortedMarks = markedItemIds.sorted()
    self.markedItemIds = sortedMarks
    self.decoratedItemSignatures = decoratedItemSignatures
    self.snapshotId = Self.computeSnapshotId(
      markedItemIds: sortedMarks,
      decoratedItemSignatures: decoratedItemSignatures
    )
  }

  public static func computeSnapshotId(
    markedItemIds: [String],
    decoratedItemSignatures: [String: String]
  ) -> String {
    var hasher = SHA256()
    for id in markedItemIds {
      hasher.update(data: Data("m:\(id)\n".utf8))
    }
    for key in decoratedItemSignatures.keys.sorted() {
      let sig = decoratedItemSignatures[key] ?? ""
      hasher.update(data: Data("d:\(key)=\(sig)\n".utf8))
    }
    let digest = hasher.finalize()
    return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
  }
}

private struct AnchorSnapshotsDocument: VersionedAppGroupDocument {
  static let supportedSchemaVersion = 1

  let schemaVersion: Int
  let orderedIds: [String]
  let snapshots: [String: OutpostDriveAnchorSnapshot]

  enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case orderedIds = "ordered_ids"
    case snapshots
  }

  init(
    schemaVersion: Int = AnchorSnapshotsDocument.supportedSchemaVersion,
    orderedIds: [String] = [],
    snapshots: [String: OutpostDriveAnchorSnapshot] = [:]
  ) {
    self.schemaVersion = schemaVersion
    self.orderedIds = orderedIds
    self.snapshots = snapshots
  }
}

/// Bounded ring store (keeping the most recent 16 anchor snapshots) persisted atomically
/// in the App Group container (with in-memory fallback when `layout == nil`).
public final class OutpostDriveAnchorSnapshotStore: @unchecked Sendable {
  private static let maxRetainedSnapshots = 16

  private let lock = NSLock()
  private let diskStore: AtomicAppGroupJSONStore<AnchorSnapshotsDocument>?
  private var memoryOrderedIds: [String] = []
  private var memorySnapshots: [String: OutpostDriveAnchorSnapshot] = [:]

  public init(layout: OutpostDriveAppGroupLayout?) {
    if let layout {
      self.diskStore = AtomicAppGroupJSONStore(
        fileURL: layout.rootDirectoryURL.appendingPathComponent("sync-anchor-snapshots.json", isDirectory: false),
        lockFileURL: layout.lockURL(named: "sync-anchor-snapshots")
      )
    } else {
      self.diskStore = nil
    }
  }

  @discardableResult
  public func save(
    markedItemIds: Set<String>,
    decoratedItemSignatures: [String: String]
  ) -> OutpostDriveAnchorSnapshot {
    let snapshot = OutpostDriveAnchorSnapshot(
      markedItemIds: markedItemIds,
      decoratedItemSignatures: decoratedItemSignatures
    )
    lock.withLock {
      memoryOrderedIds.removeAll { $0 == snapshot.snapshotId }
      memoryOrderedIds.append(snapshot.snapshotId)
      memorySnapshots[snapshot.snapshotId] = snapshot
      while memoryOrderedIds.count > Self.maxRetainedSnapshots {
        let evicted = memoryOrderedIds.removeFirst()
        memorySnapshots.removeValue(forKey: evicted)
      }
    }
    try? diskStore?.update { existing in
      var ids = existing?.orderedIds ?? []
      var map = existing?.snapshots ?? [:]
      ids.removeAll { $0 == snapshot.snapshotId }
      ids.append(snapshot.snapshotId)
      map[snapshot.snapshotId] = snapshot
      while ids.count > Self.maxRetainedSnapshots {
        let evicted = ids.removeFirst()
        map.removeValue(forKey: evicted)
      }
      return (AnchorSnapshotsDocument(orderedIds: ids, snapshots: map), ())
    }
    return snapshot
  }

  public func load(snapshotId: String) -> OutpostDriveAnchorSnapshot? {
    if let cached = lock.withLock({ memorySnapshots[snapshotId] }) {
      return cached
    }
    guard let doc = diskStore?.read(),
          let found = doc.snapshots[snapshotId] else {
      return nil
    }
    lock.withLock {
      memoryOrderedIds.removeAll { $0 == snapshotId }
      memoryOrderedIds.append(snapshotId)
      memorySnapshots[snapshotId] = found
      while memoryOrderedIds.count > Self.maxRetainedSnapshots {
        let evicted = memoryOrderedIds.removeFirst()
        memorySnapshots.removeValue(forKey: evicted)
      }
    }
    return found
  }
}
